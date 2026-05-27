// Queue read endpoints — feed the sidebar tabs in the dashboard.
//
//   GET /api/telecaller/queue/no-response
//   GET /api/telecaller/queue/drip
//   GET /api/telecaller/queue/idle
//   GET /api/telecaller/queue/dormant
//   GET /api/telecaller/queue/counts
//
// Each view is shaped to match the types in lib/types/lead.ts so the
// frontend repository layer can drop its mock fixtures without remapping.

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const IDLE_DAYS = Number(process.env.IDLE_THRESHOLD_DAYS) || 14;

export const getPipelineQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.equipment_interest    AS equipment,
         le.stage,
         le.first_call_route,
         le.assigned_to,
         le.created_at,
         le.updated_at,
         (
           SELECT COUNT(*) FROM lead_attempts la
           WHERE la.opportunity_doc_entry = le.opportunity_doc_entry
             AND la.attempt_type IN ('call','retry_call')
             AND la.outcome = 'no_response'
         ) AS failed_attempts,
         (
           SELECT MAX(la.attempted_at) FROM lead_attempts la
           WHERE la.opportunity_doc_entry = le.opportunity_doc_entry
         ) AS last_attempt_time
       FROM lead_extensions le
       WHERE le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','dormant','archived','physical_meeting_scheduled')
         AND le.dormant_since IS NULL
       ORDER BY le.updated_at DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getNoResponseQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.equipment_interest    AS equipment,
         COUNT(la.id)             AS attempts,
         MAX(la.attempted_at)     AS last_attempt
       FROM lead_extensions le
       JOIN lead_attempts la ON la.opportunity_doc_entry = le.opportunity_doc_entry
       WHERE la.attempt_type IN ('call','retry_call')
         AND le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','dormant','archived')
       GROUP BY le.opportunity_doc_entry
       HAVING attempts < 4 AND MAX(la.outcome) = 'no_response'
       ORDER BY last_attempt DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getDripQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         d.opportunity_doc_entry AS id,
         d.track,
         d.current_message_index AS messages_sent,
         d.next_message_at,
         d.last_message_sent_at  AS last_engagement,
         le.equipment_interest   AS equipment
       FROM drip_sequence_state d
       JOIN lead_extensions le ON le.opportunity_doc_entry = d.opportunity_doc_entry
       WHERE d.status = 'active'
       ORDER BY d.next_message_at ASC`,
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getIdleQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.equipment_interest    AS equipment,
         DATEDIFF(NOW(), COALESCE(MAX(la.attempted_at), le.updated_at)) AS idle_days,
         COALESCE(MAX(la.attempted_at), le.updated_at) AS last_activity
       FROM lead_extensions le
       LEFT JOIN lead_attempts la ON la.opportunity_doc_entry = le.opportunity_doc_entry
       WHERE le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','dormant','archived')
       GROUP BY le.opportunity_doc_entry
       HAVING idle_days >= ?
       ORDER BY idle_days DESC`,
      [req.user?.username || '', IDLE_DAYS],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getDormantQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         opportunity_doc_entry AS id,
         DATEDIFF(NOW(), dormant_since) AS dormant_days,
         archive_reason AS reason
       FROM lead_extensions
       WHERE dormant_since IS NOT NULL
         AND assigned_to = ?
       ORDER BY dormant_since DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQueueCounts = async (req, res) => {
  try {
    const owner = req.user?.username || '';
    const [pipeline] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE assigned_to = ? AND stage NOT IN ('won','lost','dormant','archived')`,
      [owner],
    );
    const [drip] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM drip_sequence_state WHERE status = 'active'`,
    );
    const [dormant] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE assigned_to = ? AND dormant_since IS NOT NULL`,
      [owner],
    );
    res.json({
      success: true,
      data: {
        pipeline: pipeline.n,
        drip: drip.n,
        dormant: dormant.n,
        // The remaining buckets reuse the queue queries — left at 0 here
        // until a richer counts query is needed.
        noResponse: 0,
        idle: 0,
        reactivation: 0,
        sixMonth: 0,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
