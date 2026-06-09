// Dashboard analytics — Phase 7 (Home Dashboard real data).
//
// GET /api/telecaller/analytics/dashboard — aggregated KPIs + chart data
//
// Manager / admin roles see team-wide data (no user filter) plus a
// per-telecaller breakdown.  Telecallers see only their own data.

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const getDashboardAnalytics = async (req, res) => {
  const username = req.user?.username || '';
  const role = req.user?.role || '';
  const db = req.db.telecaller;

  // Managers & admins see all users; telecallers see only themselves
  const isTeamView = role === 'manager' || role === 'admin';

  // Build WHERE fragments: empty for team view, user-filtered otherwise
  const userFilter = isTeamView ? '' : 'AND attempted_by = ?';
  const userFilterAssigned = isTeamView ? '' : 'AND assigned_to = ?';
  const userFilterScheduled = isTeamView ? '' : 'AND scheduled_by = ?';
  const userFilterClosed = isTeamView ? '' : 'AND closed_by = ?';
  const userFilterCreated = isTeamView ? '' : 'AND created_by = ?';

  const userParam = isTeamView ? [] : [username];

  try {
    // Run all queries in parallel
    const queries = [
      // 0: Today's call stats
      promiseQuery(db, `
        SELECT
          COUNT(*) AS total_calls,
          SUM(CASE WHEN outcome != 'no_answer' AND outcome != 'phone_off' THEN 1 ELSE 0 END) AS connected,
          SUM(CASE WHEN outcome = 'no_answer' THEN 1 ELSE 0 END) AS no_answer
        FROM lead_attempts
        WHERE DATE(attempted_at) = CURDATE() ${userFilter}
      `, [...userParam]),

      // 1: Weekly call trend (last 7 days)
      promiseQuery(db, `
        SELECT
          DATE_FORMAT(attempted_at, '%a') AS day,
          DATE(attempted_at) AS date,
          COUNT(*) AS calls,
          SUM(CASE WHEN outcome != 'no_answer' AND outcome != 'phone_off' THEN 1 ELSE 0 END) AS connected
        FROM lead_attempts
        WHERE attempted_at >= DATE_SUB(CURDATE(), INTERVAL 7 DAY) ${userFilter}
        GROUP BY DATE(attempted_at), DATE_FORMAT(attempted_at, '%a')
        ORDER BY DATE(attempted_at)
      `, [...userParam]),

      // 2: Pipeline stage distribution
      promiseQuery(db, `
        SELECT stage, COUNT(*) AS count
        FROM lead_extensions
        WHERE 1=1 ${userFilterAssigned}
        GROUP BY stage
      `, [...userParam]),

      // 3: Meetings this week
      promiseQuery(db, `
        SELECT COUNT(*) AS count
        FROM meeting_records
        WHERE YEARWEEK(meeting_at) = YEARWEEK(CURDATE()) ${userFilterScheduled}
      `, [...userParam]),

      // 4: Closures this month
      promiseQuery(db, `
        SELECT outcome, COUNT(*) AS count
        FROM closure_records
        WHERE MONTH(closed_at) = MONTH(CURDATE()) AND YEAR(closed_at) = YEAR(CURDATE()) ${userFilterClosed}
        GROUP BY outcome
      `, [...userParam]),

      // 5: Recent activity (last 10 actions)
      promiseQuery(db, `
        (SELECT 'call' AS type, outcome AS result, le.customer_name AS lead_name,
                la.attempted_at AS time, la.opportunity_doc_entry AS lead_id,
                la.attempted_by AS actor
         FROM lead_attempts la
         LEFT JOIN lead_extensions le ON le.opportunity_doc_entry = la.opportunity_doc_entry
         WHERE 1=1 ${userFilter.replace('attempted_by', 'la.attempted_by')}
         ORDER BY la.attempted_at DESC LIMIT 5)
        UNION ALL
        (SELECT 'meeting' AS type, meeting_type AS result, le.customer_name AS lead_name,
                mr.created_at AS time, mr.opportunity_doc_entry AS lead_id,
                mr.scheduled_by AS actor
         FROM meeting_records mr
         LEFT JOIN lead_extensions le ON le.opportunity_doc_entry = mr.opportunity_doc_entry
         WHERE 1=1 ${userFilterScheduled.replace('scheduled_by', 'mr.scheduled_by')}
         ORDER BY mr.created_at DESC LIMIT 5)
        ORDER BY time DESC LIMIT 10
      `, [...userParam, ...userParam]),

      // 6: Quotation stats this month
      promiseQuery(db, `
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'sent' OR status = 'delivered' OR status = 'read' THEN 1 ELSE 0 END) AS sent,
          SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) AS \`read\`,
          COALESCE(SUM(CAST(grand_total AS DECIMAL(14,2))), 0) AS pipeline_value
        FROM quotations
        WHERE MONTH(created_at) = MONTH(CURDATE()) AND YEAR(created_at) = YEAR(CURDATE()) ${userFilterCreated}
      `, [...userParam]),

      // 7: SLA breach count (already team-wide, no user filter needed)
      promiseQuery(db, `
        SELECT
          SUM(sla_summary_breached) AS summary_breaches,
          SUM(sla_quote_breached) AS quote_breaches
        FROM meeting_records
        WHERE MONTH(meeting_at) = MONTH(CURDATE()) AND YEAR(meeting_at) = YEAR(CURDATE())
      `),
    ];

    // 8: Team breakdown — only for manager/admin
    if (isTeamView) {
      queries.push(
        // Per-telecaller stats this month
        promiseQuery(db, `
          SELECT
            le.assigned_to AS username,
            COUNT(DISTINCT le.opportunity_doc_entry) AS total_leads,
            COALESCE(MAX(att.calls_today), 0) AS calls_today,
            COALESCE(MAX(att.connected_today), 0) AS connected_today,
            COALESCE(MAX(mtg.meetings_week), 0) AS meetings_week,
            COALESCE(MAX(cls.won), 0) AS won,
            COALESCE(MAX(cls.lost), 0) AS lost
          FROM lead_extensions le
          LEFT JOIN (
            SELECT attempted_by,
              COUNT(*) AS calls_today,
              SUM(CASE WHEN outcome != 'no_answer' AND outcome != 'phone_off' THEN 1 ELSE 0 END) AS connected_today
            FROM lead_attempts
            WHERE DATE(attempted_at) = CURDATE()
            GROUP BY attempted_by
          ) att ON att.attempted_by = le.assigned_to
          LEFT JOIN (
            SELECT scheduled_by, COUNT(*) AS meetings_week
            FROM meeting_records
            WHERE YEARWEEK(meeting_at) = YEARWEEK(CURDATE())
            GROUP BY scheduled_by
          ) mtg ON mtg.scheduled_by = le.assigned_to
          LEFT JOIN (
            SELECT closed_by,
              SUM(CASE WHEN outcome = 'won' THEN 1 ELSE 0 END) AS won,
              SUM(CASE WHEN outcome = 'lost' THEN 1 ELSE 0 END) AS lost
            FROM closure_records
            WHERE MONTH(closed_at) = MONTH(CURDATE()) AND YEAR(closed_at) = YEAR(CURDATE())
            GROUP BY closed_by
          ) cls ON cls.closed_by = le.assigned_to
          GROUP BY le.assigned_to
          ORDER BY calls_today DESC
        `),
      );
    }

    const results = await Promise.all(queries);

    const [
      todayAttempts,
      weeklyAttempts,
      stageCounts,
      meetingsThisWeek,
      closuresThisMonth,
      recentActivity,
      quotationStats,
      slaBreaches,
    ] = results;

    const teamBreakdownRows = isTeamView ? results[8] : [];

    const today = todayAttempts[0] || { total_calls: 0, connected: 0, no_answer: 0 };
    const meetings = meetingsThisWeek[0]?.count || 0;
    const won = closuresThisMonth.find(r => r.outcome === 'won')?.count || 0;
    const lost = closuresThisMonth.find(r => r.outcome === 'lost')?.count || 0;
    const quotes = quotationStats[0] || { total: 0, sent: 0, read: 0, pipeline_value: 0 };
    const sla = slaBreaches[0] || { summary_breaches: 0, quote_breaches: 0 };

    // Build stage distribution for pie chart
    const stageMap = {};
    for (const row of stageCounts) stageMap[row.stage] = row.count;
    const totalLeads = stageCounts.reduce((s, r) => s + r.count, 0);

    const payload = {
      today: {
        totalCalls: Number(today.total_calls),
        connected: Number(today.connected),
        noAnswer: Number(today.no_answer),
        meetings,
        conversions: won,
      },
      weekly: weeklyAttempts.map(r => ({
        day: r.day,
        calls: Number(r.calls),
        connected: Number(r.connected),
      })),
      pipeline: {
        stages: stageMap,
        total: totalLeads,
      },
      quotations: {
        total: Number(quotes.total),
        sent: Number(quotes.sent),
        read: Number(quotes.read),
        pipelineValue: Number(quotes.pipeline_value),
      },
      closures: { won, lost },
      sla: {
        summaryBreaches: Number(sla.summary_breaches) || 0,
        quoteBreaches: Number(sla.quote_breaches) || 0,
      },
      recentActivity: recentActivity.map(r => ({
        type: r.type,
        result: r.result,
        leadName: r.lead_name || `Lead #${r.lead_id}`,
        leadId: r.lead_id,
        time: r.time,
        ...(isTeamView ? { actor: r.actor } : {}),
      })),
    };

    // Add team breakdown for managers
    if (isTeamView) {
      payload.teamBreakdown = teamBreakdownRows.map(r => ({
        username: r.username,
        totalLeads: Number(r.total_leads),
        callsToday: Number(r.calls_today),
        connectedToday: Number(r.connected_today),
        meetingsWeek: Number(r.meetings_week),
        won: Number(r.won),
        lost: Number(r.lost),
      }));
    }

    res.json({ success: true, data: payload });
  } catch (err) {
    console.error('getDashboardAnalytics error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
