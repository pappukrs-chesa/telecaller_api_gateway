// POST /api/telecaller/leads/:id/attempt
// Track1 §7 no-response state machine. Inserts the attempt row, then if this
// is attempt 4 with outcome=no_response signals the caller to fire the
// recovery WhatsApp template via the dedicated endpoint.

import { enumValidationError } from '../../../utils/dbErrors.js';
import { pushAttemptActivity } from '../../../utils/sapActivitySync.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Allowed values for the lead_attempts ENUM columns (migrations/002).
const VALID_OUTCOMES = ['no_response', 'wrong_number', 'not_interested', 'call_back_requested', 'engaged', 'replied'];
const VALID_ATTEMPT_TYPES = ['call', 'whatsapp_recovery', 'retry_call'];

export const logAttempt = async (req, res) => {
  const oppId = Number(req.params.id);
  const { outcome, notes, attempt_type } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  if (!outcome) {
    return res.status(400).json({ success: false, message: 'outcome is required' });
  }
  // Validate ENUM values up front → clean 422 instead of a raw MySQL 500.
  if (!VALID_OUTCOMES.includes(outcome)) {
    return res.status(422).json({
      success: false, error: 'invalid_field_value',
      message: `Invalid outcome "${outcome}". Expected one of: ${VALID_OUTCOMES.join(', ')}`,
    });
  }
  if (attempt_type && !VALID_ATTEMPT_TYPES.includes(attempt_type)) {
    return res.status(422).json({
      success: false, error: 'invalid_field_value',
      message: `Invalid attempt_type "${attempt_type}". Expected one of: ${VALID_ATTEMPT_TYPES.join(', ')}`,
    });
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
    // Only call/retry_call rows carry a call-sequence number. Non-call rows
    // (e.g. whatsapp_recovery) get 0 so they don't share/duplicate a call's
    // attempt_number (which previously made the value ambiguous per lead).
    const isCallType = type === 'call' || type === 'retry_call';
    const attemptNumber = isCallType ? nextNumber : 0;

    const attemptedBy = req.user?.username || 'unknown';
    const insertResult = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO lead_attempts
         (opportunity_doc_entry, attempt_type, attempt_number, outcome, attempted_by, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [oppId, type, attemptNumber, outcome, attemptedBy, notes || null],
    );

    // Mirror the call into SAP as a Phone Call Activity on the opportunity.
    // Fire-and-forget: a flaky SAP/Ashva login must never block the committed
    // MySQL write. No-ops unless SAP_PUSH_CALL_ACTIVITIES=true. Only real calls
    // become Phone Call activities (skip whatsapp_recovery rows).
    if (isCallType) try {
      const ext = await promiseQuery(
        req.db.telecaller,
        `SELECT customer_card_code FROM lead_extensions WHERE opportunity_doc_entry = ?`,
        [oppId],
      );
      pushAttemptActivity({
        db: req.db.telecaller,
        attemptId: insertResult.insertId,
        oppId,
        cardCode: ext[0]?.customer_card_code,
        attemptNumber,
        outcome,
        notes,
        attemptedBy,
      }).catch(() => {});
    } catch (e) {
      console.warn('[sap-activity] skip (lookup failed):', e.message);
    }

    const triggerRecovery = type === 'call' && outcome === 'no_response' && nextNumber >= 4;

    res.status(201).json({
      success: true,
      message: 'Attempt logged',
      data: { attemptNumber: isCallType ? nextNumber : null, triggerRecovery },
    });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('logAttempt error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
