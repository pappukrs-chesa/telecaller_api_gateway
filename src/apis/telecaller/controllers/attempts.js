// POST /api/telecaller/leads/:id/attempt
// Track1 §7 no-response state machine. Inserts the attempt row, then if this
// is attempt 4 with outcome=no_response signals the caller to fire the
// recovery WhatsApp template via the dedicated endpoint.

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const logAttempt = async (req, res) => {
  const oppId = Number(req.params.id);
  const { outcome, notes, attempt_type } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  if (!outcome) {
    return res.status(400).json({ success: false, message: 'outcome is required' });
  }

  try {
    // attempt_number is derived from existing rows so the client doesn't have
    // to track it. Counts only the "call" + "retry_call" types.
    const counts = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_attempts
       WHERE opportunity_doc_entry = ? AND attempt_type IN ('call','retry_call')`,
      [oppId],
    );
    const nextNumber = (counts[0]?.n || 0) + 1;
    const type = attempt_type || 'call';

    await promiseQuery(
      req.db.telecaller,
      `INSERT INTO lead_attempts
         (opportunity_doc_entry, attempt_type, attempt_number, outcome, attempted_by, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [oppId, type, nextNumber, outcome, req.user?.username || 'unknown', notes || null],
    );

    const triggerRecovery = type === 'call' && outcome === 'no_response' && nextNumber >= 4;

    res.status(201).json({
      success: true,
      message: 'Attempt logged',
      data: { attemptNumber: nextNumber, triggerRecovery },
    });
  } catch (err) {
    console.error('logAttempt error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
