import { enumValidationError } from '../../../utils/dbErrors.js';
import { pushAttemptActivity } from '../../../utils/sapActivitySync.js';
import { callLogState, validateChain } from '../../../utils/callLogState.js';
import { withTransaction } from '../../../utils/withTransaction.js';
import { routeOutcome, NOT_INTERESTED_REASONS } from './routeOutcome.js';
import { deriveAutoClose } from './drip.js';
import { writePredictedClose } from '../../../utils/predictedClose.js';
import { markNudgeDone, scheduleCallNudge, reachFirstContact } from './firstContact.js';
import { pushStageToSap, pushPredictedClosingDate, pushCloseDateToSap } from '../../../utils/sapStageSync.js';

const ROUTE_OUTCOMES = process.env.ROUTE_OUTCOMES === 'true';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const VALID_OUTCOMES = ['no_response', 'wrong_number', 'not_interested', 'call_back_requested', 'engaged', 'replied'];
const VALID_ATTEMPT_TYPES = ['call', 'whatsapp_recovery', 'retry_call'];

export const logAttempt = async (req, res) => {
  const oppId = Number(req.params.id);
  const { outcome, notes, attempt_type, ready_now, not_interested_reason, callback_at, predicted_closing_date, predicted_close_source } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  if (!outcome) {
    return res.status(400).json({ success: false, message: 'outcome is required' });
  }

  const isNotInterested = outcome === 'not_interested';
  const hasDate = !!predicted_closing_date;
  if (hasDate && !/^\d{4}-\d{2}-\d{2}$/.test(predicted_closing_date)) {
    return res.status(422).json({
      success: false, error: 'invalid_field_value',
      message: 'predicted_closing_date must be YYYY-MM-DD.',
    });
  }
  if (!isNotInterested && !hasDate) {
    return res.status(422).json({
      success: false, error: 'predicted_closing_date_required',
      message: 'A predicted closing date (YYYY-MM-DD) is required for this outcome.',
    });
  }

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

  if (ROUTE_OUTCOMES && outcome === 'not_interested' && !NOT_INTERESTED_REASONS.includes(not_interested_reason)) {
    return res.status(422).json({
      success: false, error: 'reason_required',
      message: 'not_interested_reason is required (genuine_no | timing_budget | already_purchased)',
    });
  }

  try {

    const [leadState] = await promiseQuery(
      req.db.telecaller,
      `SELECT stage, dormant_since, reactivate_by, archive_reason, last_inbound_at
         FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
      [oppId],
    );
    if (!leadState) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
    const TERMINAL_STAGES = ['archived', 'closed_won', 'closed_lost', 'won', 'lost'];
    const isParked = leadState.dormant_since != null || TERMINAL_STAGES.includes(leadState.stage);
    if (isParked) {
      const reTouch = leadState.reactivate_by
        ? ` It is parked for re-touch on ${String(leadState.reactivate_by).slice(0, 10)}.`
        : '';
      return res.status(409).json({
        success: false,
        error: 'lead_parked',
        message:
          `This lead is ${leadState.stage === 'archived' || leadState.dormant_since ? 'parked/archived' : 'closed'}` +
          `${leadState.archive_reason ? ` (${leadState.archive_reason})` : ''}.${reTouch}` +
          ` Reactivate it before logging a new call — a lead can only hold one state at a time.`,
      });
    }

    const priorRows = await promiseQuery(
      req.db.telecaller,
      `SELECT outcome FROM lead_attempts
       WHERE opportunity_doc_entry = ? AND attempt_type IN ('call','retry_call')
         AND superseded_at IS NULL
       ORDER BY attempt_number ASC, id ASC`,
      [oppId],
    );
    const priorOutcomes = priorRows.map((r) => r.outcome);
    const nextNumber = priorOutcomes.length + 1;
    const type = attempt_type || 'call';
    const isCallTypeEarly = type === 'call' || type === 'retry_call';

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

    const isCallType = type === 'call' || type === 'retry_call';
    const attemptNumber = isCallType ? nextNumber : 0;

    const attemptedBy = req.user?.username || 'unknown';

    let insertId;
    let routeResult = null;
    try {
      await withTransaction(req.db.telecaller, async (tx) => {
        const ins = await tx.query(
          `INSERT INTO lead_attempts
             (opportunity_doc_entry, attempt_type, attempt_number, outcome, not_interested_reason, attempted_by, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            oppId, type, attemptNumber, outcome,
            ROUTE_OUTCOMES && outcome === 'not_interested' ? not_interested_reason : null,
            attemptedBy, notes || null,
          ],
        );
        insertId = ins.insertId;
        if (ROUTE_OUTCOMES) {
          routeResult = await routeOutcome(tx, {
            oppId, outcome, attemptNumber: nextNumber, attemptId: insertId,
            readyNow: !!ready_now,
            notInterestedReason: not_interested_reason || null,
            callbackAt: callback_at || null,
          });
        } else {

          const pending = await tx.query(
            `SELECT id FROM call_nudges
               WHERE opportunity_doc_entry = ? AND status = 'pending'
                 AND reason IN ('first_contact','callback','drip_anchor')
               ORDER BY scheduled_at ASC`,
            [oppId],
          );
          for (const n of pending) await markNudgeDone(tx, n.id, insertId);

          if (['engaged', 'call_back_requested', 'not_interested', 'replied'].includes(outcome)) {
            await reachFirstContact(tx, oppId, `first contact reached: ${outcome}`);
          }

          if (outcome === 'call_back_requested') {
            await scheduleCallNudge(tx, {
              oppId,
              reason: 'callback',
              scheduledAt: callback_at || new Date(),
              slot: 'absolute',
              assignedTo: attemptedBy,
            });
          }
        }
      });
    } catch (err) {
      if (err.code === 'NO_TIMELINE') {
        return res.status(422).json({
          success: false, error: 'timeline_required',
          message: 'Capture the lead timeline (qualification) before routing this outcome.',
        });
      }
      if (err.code === 'REASON_REQUIRED') {
        return res.status(422).json({ success: false, error: 'reason_required', message: err.message });
      }
      throw err;
    }

    if (routeResult) {

      if (routeResult.route === 'drip' || routeResult.route === 'six_month_funnel') pushStageToSap(oppId, 'six_month_funnel');
      else if (routeResult.route === 'archived') pushStageToSap(oppId, 'archived');
      else if (routeResult.route === 'requalification') pushStageToSap(oppId, 'requalification');
    }

    let sapActivity = null;
    if (isCallType) try {
      const ext = await promiseQuery(
        req.db.telecaller,
        `SELECT customer_card_code FROM lead_extensions WHERE opportunity_doc_entry = ?`,
        [oppId],
      );
      sapActivity = await pushAttemptActivity({
        db: req.db.telecaller,
        attemptId: insertId,
        oppId,
        cardCode: ext[0]?.customer_card_code,
        attemptNumber,
        outcome,
        notes,
        attemptedBy,

        readyNow: !!ready_now,
        notInterestedReason: not_interested_reason || null,
        callbackAt: callback_at || null,
        route: routeResult?.route ?? null,
      });
    } catch (e) {
      console.warn('[sap-activity] skip (lookup failed):', e.message);
      sapActivity = { synced: false, error: e.message };
    }

    let predictedCloseSynced = null;
    let predictedCloseSource = null;
    let finalPredictedDate = null;
    if (!isNotInterested) {
      const run = (sql, params) => promiseQuery(req.db.telecaller, sql, params);
      const repliedDuringDrip = outcome === 'engaged' && leadState.last_inbound_at != null;
      if (repliedDuringDrip) {
        predictedCloseSource = 'drip_confirmed';
        finalPredictedDate = predicted_closing_date || (await deriveAutoClose(run, oppId));
      } else if (predicted_close_source === 'manual' && hasDate) {
        predictedCloseSource = 'manual';
        finalPredictedDate = predicted_closing_date;
      } else {
        predictedCloseSource = 'auto_track';
        finalPredictedDate = (await deriveAutoClose(run, oppId)) || predicted_closing_date;
      }
      if (finalPredictedDate) {
        const { wrote } = await writePredictedClose(run, oppId, finalPredictedDate, predictedCloseSource);
        if (wrote) {

          predictedCloseSynced = predictedCloseSource === 'auto_track'
            ? await pushCloseDateToSap(oppId, finalPredictedDate)
            : await pushPredictedClosingDate(oppId, finalPredictedDate);
        } else {

          predictedCloseSource = null;
        }
      }
    }

    const triggerRecovery = type === 'call' && outcome === 'no_response' && nextNumber >= 4;

    res.status(201).json({
      success: true,
      message: 'Attempt logged',
      data: {
        attemptNumber: isCallType ? nextNumber : null,
        triggerRecovery,
        route: routeResult?.route ?? null,
        predictedClosingDate: finalPredictedDate ?? predicted_closing_date ?? null,
        predictedCloseSource,
        predictedCloseSynced,

        sapActivity,
      },
    });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('logAttempt error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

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

    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT id, attempt_number, outcome FROM lead_attempts
       WHERE opportunity_doc_entry = ? AND attempt_type IN ('call','retry_call')
         AND superseded_at IS NULL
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
