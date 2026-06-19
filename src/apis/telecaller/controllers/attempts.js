// POST /api/telecaller/leads/:id/attempt
// Track1 §7 no-response state machine. Inserts the attempt row, then if this
// is attempt 4 with outcome=no_response signals the caller to fire the
// recovery WhatsApp template via the dedicated endpoint.

import { enumValidationError } from '../../../utils/dbErrors.js';
import { pushAttemptActivity } from '../../../utils/sapActivitySync.js';
import { callLogState, validateChain } from '../../../utils/callLogState.js';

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
    // Pull the prior call dispositions in order — they drive both the
    // attempt_number and the disposition state machine (which outcomes are
    // even legal next). Only "call"/"retry_call" rows carry a real disposition.
    const priorRows = await promiseQuery(
      req.db.telecaller,
      `SELECT outcome FROM lead_attempts
       WHERE opportunity_doc_entry = ? AND attempt_type IN ('call','retry_call')
       ORDER BY attempt_number ASC, id ASC`,
      [oppId],
    );
    const priorOutcomes = priorRows.map((r) => r.outcome);
    const nextNumber = priorOutcomes.length + 1;
    const type = attempt_type || 'call';
    const isCallTypeEarly = type === 'call' || type === 'retry_call';

    // Enforce the call-disposition state machine server-side (the UI mirrors it,
    // but never trust the client). Only applies to real call attempts.
    if (isCallTypeEarly) {
      const { locked, lockReason, allowed } = callLogState(priorOutcomes);
      if (locked) {
        return res.status(409).json({ success: false, error: 'call_locked', message: lockReason });
      }
      if (!allowed.includes(outcome)) {
        return res.status(422).json({
          success: false,
          error: 'illegal_outcome',
          message: `"${outcome}" isn't a valid outcome here given the call history. Allowed: ${allowed.join(', ')}.`,
        });
      }
    }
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

// PATCH /api/telecaller/leads/:id/attempts/:attemptId
// Correct a mis-logged FIRST call attempt (and only the first). Industry call
// logs are append-only; the one allowance is fixing an initial misclick. To
// keep the history honest:
//   - only Attempt #1 (the earliest call/retry_call row) is editable;
//   - the new outcome is chain-validated — it's rejected if it would contradict
//     a later, immutable attempt (e.g. setting #1 to "wrong number" when #2 is
//     "engaged");
//   - the row is stamped edited_at / edited_by for audit.
export const editFirstAttempt = async (req, res) => {
  const oppId = Number(req.params.id);
  const attemptId = Number(req.params.attemptId);
  const { outcome, notes } = req.body || {};

  if (!Number.isInteger(oppId) || !Number.isInteger(attemptId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id or attempt id' });
  }
  if (!outcome || !VALID_OUTCOMES.includes(outcome)) {
    return res.status(422).json({
      success: false, error: 'invalid_field_value',
      message: `Invalid outcome "${outcome}". Expected one of: ${VALID_OUTCOMES.join(', ')}`,
    });
  }

  try {
    // Load all call dispositions in order so we can (a) confirm the target is
    // Attempt #1 and (b) re-validate the whole chain with the new outcome.
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT id, attempt_number, outcome FROM lead_attempts
       WHERE opportunity_doc_entry = ? AND attempt_type IN ('call','retry_call')
       ORDER BY attempt_number ASC, id ASC`,
      [oppId],
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'No call attempts found for this lead' });
    }
    const first = rows[0];
    if (first.id !== attemptId) {
      return res.status(403).json({
        success: false,
        error: 'not_first_attempt',
        message: 'Only the first attempt can be corrected. Later attempts are read-only.',
      });
    }

    // Rebuild the chain with Attempt #1 replaced; make sure no later attempt
    // becomes illegal under the disposition rules.
    const newChain = rows.map((r, i) => (i === 0 ? outcome : r.outcome));
    const result = validateChain(newChain);
    if (!result.ok) {
      return res.status(409).json({
        success: false,
        error: 'chain_conflict',
        message:
          `Can't set Attempt #1 to "${outcome}" — it conflicts with Attempt #${result.conflictAttempt} ` +
          `("${result.conflictOutcome}"). Correct or remove the later attempts first.`,
      });
    }

    const editedBy = req.user?.username || 'unknown';
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_attempts
          SET outcome = ?, notes = ?, edited_at = NOW(), edited_by = ?
        WHERE id = ?`,
      [outcome, notes ?? null, editedBy, attemptId],
    );

    res.json({
      success: true,
      message: 'Attempt #1 corrected',
      data: { id: attemptId, outcome, notes: notes ?? null },
    });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('editFirstAttempt error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
