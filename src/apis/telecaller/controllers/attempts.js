// POST /api/telecaller/leads/:id/attempt
// Track1 §7 no-response state machine. Inserts the attempt row, then if this
// is attempt 4 with outcome=no_response signals the caller to fire the
// recovery WhatsApp template via the dedicated endpoint.

import { enumValidationError } from '../../../utils/dbErrors.js';
import { pushAttemptActivity } from '../../../utils/sapActivitySync.js';
import { callLogState, validateChain } from '../../../utils/callLogState.js';
import { withTransaction } from '../../../utils/withTransaction.js';
import { routeOutcome, NOT_INTERESTED_REASONS } from './routeOutcome.js';
import { deriveAutoClose } from './drip.js';
import { writePredictedClose } from '../../../utils/predictedClose.js';
import { markNudgeDone, scheduleCallNudge, reachFirstContact } from './firstContact.js';
import { pushStageToSap, pushPredictedClosingDate, pushCloseDateToSap } from '../../../utils/sapStageSync.js';

// Outcome→route dispatcher is gated OFF by default. It requires new request
// fields (ready_now, not_interested_reason, callback_at) the frontend doesn't
// send yet (Phase 6), so it stays inert — logAttempt behaves exactly as before —
// until ROUTE_OUTCOMES=true is set on the server.
const ROUTE_OUTCOMES = process.env.ROUTE_OUTCOMES === 'true';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Allowed values for the lead_attempts ENUM columns (migrations/002).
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
  // Predicted closing date (Amendment 1 made it mandatory on every attempt; Amendment 2
  // Theme 4 RELAXES that for "not interested"). A not-interested lead is conceptually
  // closing-out, so we must NOT force a date on it — only the timing/budget path may
  // carry one, and even then it's optional. For every OTHER outcome the date stays
  // mandatory. Whenever a date IS supplied it must be 'YYYY-MM-DD'.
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

  // When routing is enabled, not_interested must carry a reason (drives the 3-way
  // split). Validate early for a clean 422 before we open a transaction.
  if (ROUTE_OUTCOMES && outcome === 'not_interested' && !NOT_INTERESTED_REASONS.includes(not_interested_reason)) {
    return res.status(422).json({
      success: false, error: 'reason_required',
      message: 'not_interested_reason is required (genuine_no | timing_budget | already_purchased)',
    });
  }

  try {
    // One state at a time: a PARKED / CLOSED lead has already left the active funnel
    // (already-purchased 24-month re-touch, genuine-no archive, exhausted no-response,
    // or a won/lost closure — all set dormant_since or a terminal stage). Logging a new
    // disposition on it would create conflicting state, so reject it — the lead must be
    // REACTIVATED first. This is the "intelligent" guard: you can't re-dispose a lead
    // that's parked until its window is over / it's reactivated.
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

    // Pull the prior call dispositions in order — they drive both the
    // attempt_number and the disposition state machine (which outcomes are
    // even legal next). Only "call"/"retry_call" rows carry a real disposition.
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

    // Insert the attempt and (when routing is enabled) dispatch the lead in ONE
    // transaction, so a routing failure can never leave a half-moved lead. With
    // ROUTE_OUTCOMES off this is just a single-statement transaction and the
    // not_interested_reason column stays NULL — behaviour identical to before.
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
          // Pre-go-live (routing gated off): routeOutcome — which normally closes the
          // worklist nudge — doesn't run, so logging a call would leave the lead stuck
          // in Calls Due forever. Clear the pending call nudge(s) here so the lead drops
          // off the worklist the moment the rep logs the call. (When ROUTE_OUTCOMES is
          // on, routeOutcome handles this itself and this branch is skipped.)
          const pending = await tx.query(
            `SELECT id FROM call_nudges
               WHERE opportunity_doc_entry = ? AND status = 'pending'
                 AND reason IN ('first_contact','callback','drip_anchor')
               ORDER BY scheduled_at ASC`,
            [oppId],
          );
          for (const n of pending) await markNudgeDone(tx, n.id, insertId);

          // A CONTACT was made (or the lead is being dispositioned), so the automated
          // first-contact campaign should stop scheduling more calls — otherwise its
          // worker keeps re-surfacing an engaged / nurtured / not-interested lead in
          // Calls Due. (no_response keeps the campaign alive so retries continue;
          // wrong_number locks calling via the call-state machine instead.)
          if (['engaged', 'call_back_requested', 'not_interested', 'replied'].includes(outcome)) {
            await reachFirstContact(tx, oppId, `first contact reached: ${outcome}`);
          }

          // Callback requested → put the NEXT call on the rep's worklist at the requested
          // time. Calls Due reads call_nudges (not lead_extensions.callback_at), so without
          // this the lead silently vanished from the worklist. (When ROUTE_OUTCOMES is on,
          // routeOutcome schedules the callback nudge itself — see its callback paths.)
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
      throw err; // handled by the outer catch (enum/500)
    }

    // P3.6 — sync the routed terminal stage to SAP (non-blocking, post-commit).
    // enterDripForLead doesn't push SAP itself, so the dispatcher's drip entries
    // sync their six_month_funnel stage here too.
    if (routeResult) {
      // Amendment 2: timing/budget now returns route 'six_month_funnel' (it entered the
      // 6-month nurture drip and the stage was set in routeOutcome); mirror that stage
      // to SAP. 'drip' (engaged-not-ready / callback-exhausted) also lands in the funnel.
      if (routeResult.route === 'drip' || routeResult.route === 'six_month_funnel') pushStageToSap(oppId, 'six_month_funnel');
      else if (routeResult.route === 'archived') pushStageToSap(oppId, 'archived');
      else if (routeResult.route === 'requalification') pushStageToSap(oppId, 'requalification');
    }

    // Mirror the call into SAP as a Conversation Activity on the opportunity —
    // LIVE and stage-linked, the moment the call is logged (Amendment 2: direct
    // push, no deferred sync). We AWAIT it so the activity is created in SAP before
    // we respond, and surface the result to the UI as `sapActivity`. It remains
    // non-fatal: the lead_attempts row is already committed, so a flaky Ashva login
    // can never lose the call record — it just reports synced:false. Only real
    // calls become Conversation activities (skip whatsapp_recovery rows).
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
        // Sub-outcome the rep picked — spelled out in the SAP activity content. These come
        // straight off the request (the FE always sends them), so the disposition detail
        // reaches SAP even while ROUTE_OUTCOMES is still gated off. `route` is the resolved
        // route once routing is armed.
        readyNow: !!ready_now,
        notInterestedReason: not_interested_reason || null,
        callbackAt: callback_at || null,
        route: routeResult?.route ?? null,
      });
    } catch (e) {
      console.warn('[sap-activity] skip (lookup failed):', e.message);
      sapActivity = { synced: false, error: e.message };
    }

    // Predicted closing date — VALIDATED from the drip, not left to manual guesswork
    // (predicted-close provenance). Decide the SOURCE of the date:
    //   • drip_confirmed — an engaged call logged after the customer replied on WhatsApp:
    //     the timing is confirmed by the conversation, so lock it (highest trust).
    //   • manual        — the rep explicitly OVERRODE the auto value on this call log.
    //   • auto_track    — the rep confirmed the projection (or didn't touch it): re-derive
    //     the PRECISE date from the track server-side, so a rough client estimate can't
    //     degrade the drip's projection.
    // writePredictedClose is precedence-guarded (drip_confirmed > manual > auto_track), so a
    // weaker source never clobbers a stronger one — e.g. the engine's per-touch auto_track
    // re-projection can't overwrite a date the customer confirmed. not_interested carries no
    // date (unchanged); already_purchased still gets an auto_track date via the 24-month drip.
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
          // auto_track → the gated drip push; manual/drip_confirmed → the ungated rep-entered
          // push (preserves the pre-existing per-source SAP push semantics).
          predictedCloseSynced = predictedCloseSource === 'auto_track'
            ? await pushCloseDateToSap(oppId, finalPredictedDate)
            : await pushPredictedClosingDate(oppId, finalPredictedDate);
        } else {
          // A stronger source already holds the date — report what actually stands.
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
        // Live SAP Conversation-Activity push result (null for non-call rows).
        sapActivity,
      },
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
