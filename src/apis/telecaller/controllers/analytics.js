// Dashboard analytics — Phase 7 (Home Dashboard real data).
//
// GET /api/telecaller/analytics/dashboard — aggregated KPIs + chart data

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const getDashboardAnalytics = async (req, res) => {
  const username = req.user?.username || '';
  const db = req.db.telecaller;

  try {
    // Run all queries in parallel
    const [
      todayAttempts,
      weeklyAttempts,
      stageCounts,
      meetingsThisWeek,
      closuresThisMonth,
      recentActivity,
      quotationStats,
      slaBreaches,
    ] = await Promise.all([
      // Today's call stats
      promiseQuery(db, `
        SELECT
          COUNT(*) AS total_calls,
          SUM(CASE WHEN outcome != 'no_answer' AND outcome != 'phone_off' THEN 1 ELSE 0 END) AS connected,
          SUM(CASE WHEN outcome = 'no_answer' THEN 1 ELSE 0 END) AS no_answer
        FROM lead_attempts
        WHERE DATE(attempted_at) = CURDATE() AND attempted_by = ?
      `, [username]),

      // Weekly call trend (last 7 days)
      promiseQuery(db, `
        SELECT
          DATE_FORMAT(attempted_at, '%a') AS day,
          DATE(attempted_at) AS date,
          COUNT(*) AS calls,
          SUM(CASE WHEN outcome != 'no_answer' AND outcome != 'phone_off' THEN 1 ELSE 0 END) AS connected
        FROM lead_attempts
        WHERE attempted_at >= DATE_SUB(CURDATE(), INTERVAL 7 DAY) AND attempted_by = ?
        GROUP BY DATE(attempted_at)
        ORDER BY DATE(attempted_at)
      `, [username]),

      // Pipeline stage distribution
      promiseQuery(db, `
        SELECT stage, COUNT(*) AS count
        FROM lead_extensions
        WHERE assigned_to = ?
        GROUP BY stage
      `, [username]),

      // Meetings this week
      promiseQuery(db, `
        SELECT COUNT(*) AS count
        FROM meeting_records
        WHERE YEARWEEK(meeting_at) = YEARWEEK(CURDATE()) AND scheduled_by = ?
      `, [username]),

      // Closures this month
      promiseQuery(db, `
        SELECT outcome, COUNT(*) AS count
        FROM closure_records
        WHERE MONTH(closed_at) = MONTH(CURDATE()) AND YEAR(closed_at) = YEAR(CURDATE()) AND closed_by = ?
        GROUP BY outcome
      `, [username]),

      // Recent activity (last 10 actions)
      promiseQuery(db, `
        (SELECT 'call' AS type, outcome AS result, le.customer_name AS lead_name,
                la.attempted_at AS time, la.opportunity_doc_entry AS lead_id
         FROM lead_attempts la
         LEFT JOIN lead_extensions le ON le.opportunity_doc_entry = la.opportunity_doc_entry
         WHERE la.attempted_by = ?
         ORDER BY la.attempted_at DESC LIMIT 5)
        UNION ALL
        (SELECT 'meeting' AS type, meeting_type AS result, le.customer_name AS lead_name,
                mr.created_at AS time, mr.opportunity_doc_entry AS lead_id
         FROM meeting_records mr
         LEFT JOIN lead_extensions le ON le.opportunity_doc_entry = mr.opportunity_doc_entry
         WHERE mr.scheduled_by = ?
         ORDER BY mr.created_at DESC LIMIT 5)
        ORDER BY time DESC LIMIT 10
      `, [username, username]),

      // Quotation stats this month
      promiseQuery(db, `
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'sent' OR status = 'delivered' OR status = 'read' THEN 1 ELSE 0 END) AS sent,
          SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) AS \`read\`,
          COALESCE(SUM(CAST(grand_total AS DECIMAL(14,2))), 0) AS pipeline_value
        FROM quotations
        WHERE MONTH(created_at) = MONTH(CURDATE()) AND YEAR(created_at) = YEAR(CURDATE()) AND created_by = ?
      `, [username]),

      // SLA breach count
      promiseQuery(db, `
        SELECT
          SUM(sla_summary_breached) AS summary_breaches,
          SUM(sla_quote_breached) AS quote_breaches
        FROM meeting_records
        WHERE MONTH(meeting_at) = MONTH(CURDATE()) AND YEAR(meeting_at) = YEAR(CURDATE())
      `),
    ]);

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

    res.json({
      success: true,
      data: {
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
        })),
      },
    });
  } catch (err) {
    console.error('getDashboardAnalytics error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
