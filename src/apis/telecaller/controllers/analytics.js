// Dashboard analytics — Phase 7 (Home Dashboard real data).
//
// GET /api/telecaller/analytics/dashboard — aggregated KPIs + chart data
// GET /api/telecaller/analytics/flow-oversight — manager flow-oversight (P7.3/P7.4/P7.5)
// GET /api/telecaller/reports/reconciliation — live orphan list (P7.1)
//
// Manager / admin roles see team-wide data (no user filter) plus a
// per-telecaller breakdown.  Telecallers see only their own data.

import { getLatestTick } from '../../../utils/engineMetrics.js';
import { findOrphans } from '../../../queues/processors/reconciliation.processor.js';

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
          SUM(CASE WHEN outcome != 'no_response' THEN 1 ELSE 0 END) AS connected,
          SUM(CASE WHEN outcome = 'no_response' THEN 1 ELSE 0 END) AS no_answer
        FROM lead_attempts
        WHERE DATE(attempted_at) = CURDATE() ${userFilter}
      `, [...userParam]),

      // 1: Weekly call trend (last 7 days)
      promiseQuery(db, `
        SELECT
          DATE_FORMAT(attempted_at, '%a') AS day,
          DATE(attempted_at) AS date,
          COUNT(*) AS calls,
          SUM(CASE WHEN outcome != 'no_response' THEN 1 ELSE 0 END) AS connected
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
              SUM(CASE WHEN outcome != 'no_response' THEN 1 ELSE 0 END) AS connected_today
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

// P7.3/P7.4/P7.5 — manager flow-oversight. Team-wide aggregations across every branch and
// end-state of the lead journey: disposition distribution, callback exhaustion, first-contact
// health, inbound-by-intent + opt-out, archived/re-qual volume, nudge health, drip state, the
// unmatched-inbound list, and live engine health (last drip tick + last reconciliation).
// Route-gated to manager/admin (requireRole) — this is team-wide data with no owner filter.
export const getFlowOversight = async (req, res) => {
  const db = req.db.telecaller;
  try {
    const [
      dispositions, callbacks, firstContact, inboundIntent, inboundTotals,
      endStates, nudges, drip, unmatchedInbound, leadTotal,
    ] = await Promise.all([
      // Disposition distribution over the last 30 days (all 6 outcomes)
      promiseQuery(db, `SELECT outcome, COUNT(*) AS count FROM lead_attempts
                        WHERE attempted_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY outcome`),
      // Callback exhaustion — pending callbacks + those at the retry cap
      promiseQuery(db, `SELECT
                          SUM(callback_at IS NOT NULL) AS pending,
                          SUM(callback_retry_count >= 2) AS exhausted
                        FROM lead_extensions`),
      // First-contact campaign health
      promiseQuery(db, `SELECT status, COUNT(*) AS count FROM first_contact_state GROUP BY status`),
      // Inbound by classifier intent (last 30 days)
      promiseQuery(db, `SELECT intent, COUNT(*) AS count FROM whatsapp_inbound
                        WHERE received_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY intent`),
      promiseQuery(db, `SELECT COUNT(*) AS total, SUM(matched = 1) AS matched, SUM(matched = 0) AS unmatched
                        FROM whatsapp_inbound WHERE received_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`),
      // End-state volumes
      promiseQuery(db, `SELECT
                          SUM(stage = 'archived') AS archived,
                          SUM(dormant_since IS NOT NULL) AS dormant,
                          SUM(COALESCE(requalify_pending,0) = 1) AS requal_pending,
                          SUM(COALESCE(whatsapp_opted_out,0) = 1) AS opted_out
                        FROM lead_extensions`),
      // Call-nudge health (pending + overdue)
      promiseQuery(db, `SELECT
                          SUM(status = 'pending') AS pending,
                          SUM(status = 'pending' AND scheduled_at < NOW()) AS overdue
                        FROM call_nudges`),
      // Drip state
      promiseQuery(db, `SELECT
                          SUM(status = 'active') AS active,
                          SUM(status = 'exited_manual') AS parked
                        FROM drip_sequence_state`),
      // Unmatched-inbound list (P7.4) — uses idx_unmatched(matched, received_at)
      promiseQuery(db, `SELECT id, from_phone, body, intent, received_at FROM whatsapp_inbound
                        WHERE matched = 0 ORDER BY received_at DESC LIMIT 20`),
      promiseQuery(db, `SELECT COUNT(*) AS total FROM lead_extensions`),
    ]);

    const dripTick = await getLatestTick(db, 'drip').catch(() => null);
    const reconTick = await getLatestTick(db, 'reconciliation').catch(() => null);
    const staleMin = (t) => (t?.ran_at ? Math.round((Date.now() - new Date(t.ran_at).getTime()) / 60000) : null);

    const fcMap = {}; for (const r of firstContact) fcMap[r.status] = Number(r.count);
    const inMap = {}; for (const r of inboundIntent) inMap[r.intent || 'unknown'] = Number(r.count);
    const cb = callbacks[0] || {}, es = endStates[0] || {}, nd = nudges[0] || {}, dr = drip[0] || {}, it = inboundTotals[0] || {};

    res.json({
      success: true,
      data: {
        dispositions: dispositions.map(r => ({ outcome: r.outcome, count: Number(r.count) })),
        callbacks: { pending: Number(cb.pending || 0), exhausted: Number(cb.exhausted || 0) },
        firstContact: {
          active: fcMap.active || 0, reached: fcMap.reached || 0,
          exhausted: fcMap.exhausted || 0, cancelled: fcMap.cancelled || 0,
        },
        inbound: {
          byIntent: { stop: inMap.stop || 0, meeting: inMap.meeting || 0, zoom: inMap.zoom || 0, vague: inMap.vague || 0 },
          total: Number(it.total || 0), matched: Number(it.matched || 0), unmatched: Number(it.unmatched || 0),
        },
        endStates: {
          archived: Number(es.archived || 0), dormant: Number(es.dormant || 0),
          requalPending: Number(es.requal_pending || 0), optedOut: Number(es.opted_out || 0),
          totalLeads: Number(leadTotal[0]?.total || 0),
        },
        nudges: { pending: Number(nd.pending || 0), overdue: Number(nd.overdue || 0) },
        drip: { active: Number(dr.active || 0), parked: Number(dr.parked || 0) },
        unmatchedInbound: unmatchedInbound.map(r => ({
          id: r.id, fromPhone: r.from_phone, body: r.body, intent: r.intent, receivedAt: r.received_at,
        })),
        engine: {
          drip: dripTick ? {
            ranAt: dripTick.ran_at, processed: Number(dripTick.processed), sent: Number(dripTick.sent),
            parked: Number(dripTick.parked), staleMinutes: staleMin(dripTick),
          } : null,
          reconciliation: reconTick ? {
            ranAt: reconTick.ran_at, orphans: Number(reconTick.processed), staleMinutes: staleMin(reconTick),
          } : null,
        },
      },
    });
  } catch (err) {
    console.error('getFlowOversight error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// P7.1 — live orphan reconciliation report (on-demand). Reuses the exact orphan
// predicate the daily scanner uses (findOrphans). Route-gated to manager/admin.
export const getReconciliation = async (req, res) => {
  try {
    const orphans = await findOrphans(req.db.telecaller, 200);
    res.json({
      success: true,
      data: {
        count: orphans.length,
        orphans: orphans.map(o => ({
          id: o.id, name: o.customer_name || `Lead #${o.id}`,
          assignedTo: o.assigned_to, stage: o.stage, updatedAt: o.updated_at,
        })),
      },
    });
  } catch (err) {
    console.error('getReconciliation error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
