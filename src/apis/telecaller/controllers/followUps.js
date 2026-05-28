// Follow-up task management — Phase 5 (SOP Section 8).
//
// Endpoints:
//   GET  /leads/:id/follow-ups       — list follow-up tasks for a lead
//   GET  /follow-ups/pending         — all pending/overdue for current user
//   PUT  /follow-ups/:id/complete    — mark complete (requires objection_type + next_action_date)

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const VALID_OBJECTION_TYPES = ['price', 'timing', 'competitor', 'features', 'budget', 'other'];

// ── GET /leads/:id/follow-ups ────────────────────────────────────────
export const getLeadFollowUps = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  try {
    const tasks = await promiseQuery(
      req.db.telecaller,
      `SELECT ft.*, q.quote_number, q.grand_total
       FROM follow_up_tasks ft
       LEFT JOIN quotations q ON q.id = ft.quotation_id
       WHERE ft.opportunity_doc_entry = ?
       ORDER BY ft.due_at ASC`,
      [oppId],
    );

    // Mark overdue tasks
    const now = new Date();
    for (const t of tasks) {
      if (t.status === 'pending' && new Date(t.due_at) < now) {
        t.status = 'overdue';
      }
    }

    res.json({ success: true, data: tasks });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /follow-ups/pending ──────────────────────────────────────────
export const getPendingFollowUps = async (req, res) => {
  const username = req.user?.username;
  if (!username) {
    return res.status(401).json({ success: false, message: 'Not authenticated' });
  }

  try {
    const tasks = await promiseQuery(
      req.db.telecaller,
      `SELECT ft.*, q.quote_number, q.grand_total,
              le.customer_name, le.equipment_interest
       FROM follow_up_tasks ft
       LEFT JOIN quotations q ON q.id = ft.quotation_id
       LEFT JOIN lead_extensions le ON le.opportunity_doc_entry = ft.opportunity_doc_entry
       WHERE ft.assigned_to = ? AND ft.status IN ('pending', 'overdue')
       ORDER BY ft.due_at ASC`,
      [username],
    );

    const now = new Date();
    for (const t of tasks) {
      if (t.status === 'pending' && new Date(t.due_at) < now) {
        t.status = 'overdue';
      }
    }

    res.json({ success: true, data: tasks });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /follow-ups/:id/complete ─────────────────────────────────────
export const completeFollowUp = async (req, res) => {
  const taskId = Number(req.params.id);
  if (!Number.isInteger(taskId)) {
    return res.status(400).json({ success: false, message: 'Invalid task id' });
  }

  const { objectionType, nextActionDate, notes } = req.body || {};

  if (!objectionType || !VALID_OBJECTION_TYPES.includes(objectionType)) {
    return res.status(422).json({
      success: false,
      message: `objectionType is required — one of: ${VALID_OBJECTION_TYPES.join(', ')}`,
    });
  }
  if (!nextActionDate) {
    return res.status(422).json({
      success: false,
      message: 'nextActionDate is required (YYYY-MM-DD)',
    });
  }

  try {
    const [task] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM follow_up_tasks WHERE id = ?',
      [taskId],
    );
    if (!task) {
      return res.status(404).json({ success: false, message: 'Follow-up task not found' });
    }
    if (task.status === 'completed') {
      return res.status(409).json({ success: false, message: 'Task already completed' });
    }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE follow_up_tasks
       SET status = 'completed',
           objection_type = ?,
           next_action_date = ?,
           notes = ?,
           completed_at = NOW(),
           completed_by = ?
       WHERE id = ?`,
      [objectionType, nextActionDate, notes || null, req.user?.username || 'unknown', taskId],
    );

    res.json({
      success: true,
      message: 'Follow-up completed',
      data: { taskId, objectionType, nextActionDate },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
