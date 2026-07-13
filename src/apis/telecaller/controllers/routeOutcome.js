import { TIMELINE_TO_TRACK, enterDripForLead } from './drip.js';
import { nextWorkingSlot, SLOTS } from '../../../utils/istClock.js';
import {
  reachFirstContact, cancelFirstContact, exhaustFirstContact, markNudgeDone,
  scheduleCallNudge, FIRST_CONTACT_CALL_LIMIT,
} from './firstContact.js';

export const NOT_INTERESTED_REASONS = ['genuine_no', 'timing_budget', 'already_purchased'];
const CALLBACK_MAX_TRIES = 2;
const NO_RESPONSE_EXHAUSTED_AT = 4;

const mysqlDate = (m) => m.format('YYYY-MM-DD HH:mm:ss');
const defaultCallbackAt = () => mysqlDate(nextWorkingSlot(undefined, SLOTS.eveningCall));

const archiveLead = (tx, oppId, reason) =>
  tx.query(
    `UPDATE lead_extensions
        SET stage = 'archived',
            dormant_since = COALESCE(dormant_since, NOW()),
            archive_reason = ?
      WHERE opportunity_doc_entry = ?`,
    [reason, oppId],
  );

const markRequalification = (tx, oppId, reason) =>
  tx.query(
    `UPDATE lead_extensions
        SET reactivation_flag = TRUE,
            requalify_pending = TRUE,
            requalify_reason = ?,
            requalify_at = NOW(),
            archive_reason = ?
      WHERE opportunity_doc_entry = ?`,
    [reason, reason, oppId],
  );

const setRoute = (tx, oppId, route) =>
  tx.query(
    `UPDATE lead_extensions SET first_call_route = ? WHERE opportunity_doc_entry = ?`,
    [route, oppId],
  );

const clearCallback = async (tx, oppId) => {
  await tx.query(
    `UPDATE lead_extensions SET callback_at = NULL, callback_retry_count = 0 WHERE opportunity_doc_entry = ?`,
    [oppId],
  );

  await tx.query(
    `UPDATE call_nudges SET status = 'superseded'
      WHERE opportunity_doc_entry = ? AND reason = 'callback' AND status = 'pending'`,
    [oppId],
  );
};

const supersedePriorDisposition = async (tx, oppId) => {
  await tx.query(
    `UPDATE drip_sequence_state SET status = 'exited_manual', exited_at = NOW(),
        exit_reason = 'Superseded by a newer call disposition'
      WHERE opportunity_doc_entry = ? AND status = 'active'`,
    [oppId],
  );
  await tx.query(
    `UPDATE lead_extensions SET
        requalify_pending = FALSE, requalify_reason = NULL, requalify_at = NULL,
        reactivation_flag = FALSE, dormant_since = NULL, reactivate_by = NULL, archive_reason = NULL
      WHERE opportunity_doc_entry = ?`,
    [oppId],
  );
  await tx.query(
    `UPDATE call_nudges SET status = 'superseded'
      WHERE opportunity_doc_entry = ? AND reason = 'drip_anchor' AND status = 'pending'`,
    [oppId],
  );
};

export const routeOutcome = async (tx, ctx) => {
  const {
    oppId, outcome, attemptNumber = 0, attemptId = null,
    readyNow = false, notInterestedReason = null, callbackAt = null,
  } = ctx;

  const rows = await tx.query(
    `SELECT timeline, callback_at, callback_retry_count
       FROM lead_extensions WHERE opportunity_doc_entry = ? FOR UPDATE`,
    [oppId],
  );
  const lead = rows[0] || {};
  const track = TIMELINE_TO_TRACK[lead.timeline];
  const hasPendingCallback = lead.callback_at != null;

  const needTrack = () => {
    if (!track) {
      const e = new Error(`Lead ${oppId} has no timeline bucket — cannot enter a drip`);
      e.code = 'NO_TIMELINE';
      throw e;
    }
    return track;
  };

  const trackOrDefault = () => track || '6_plus_month';

  const fcRows = await tx.query(
    `SELECT call_attempts_used FROM first_contact_state
      WHERE opportunity_doc_entry = ? AND status = 'active' FOR UPDATE`,
    [oppId],
  );
  const fc = fcRows[0] || null;
  if (fc) {
    const pending = await tx.query(
      `SELECT id FROM call_nudges
        WHERE opportunity_doc_entry = ? AND reason = 'first_contact' AND status = 'pending'
        ORDER BY scheduled_at ASC LIMIT 1`,
      [oppId],
    );
    if (pending[0]) await markNudgeDone(tx, pending[0].id, attemptId);

    if (outcome === 'no_response') {

      const used = (fc.call_attempts_used || 0) + 1;
      await tx.query(
        `UPDATE first_contact_state SET call_attempts_used = ? WHERE opportunity_doc_entry = ?`,
        [used, oppId],
      );
      if (used >= FIRST_CONTACT_CALL_LIMIT) {
        await exhaustFirstContact(tx, oppId, 'all first-contact attempts done');
        await archiveLead(tx, oppId, 'First contact — all attempts done, no response');
        return { route: 'archived', reason: 'first_contact_exhausted' };
      }
      return { route: 'first_contact_retry', callAttemptsUsed: used };
    }
    if (outcome === 'wrong_number') {

      await cancelFirstContact(tx, oppId, 'wrong number');
    } else {

      await reachFirstContact(tx, oppId, `first contact reached: ${outcome}`);
    }
  }

  switch (outcome) {
    case 'engaged': {

      if (hasPendingCallback) await clearCallback(tx, oppId);
      await supersedePriorDisposition(tx, oppId);
      if (readyNow) return { route: 'meeting_pending' };
      await enterDripForLead(tx, oppId, needTrack(), 'engaged_not_ready');
      return { route: 'drip', track, originOutcome: 'engaged_not_ready' };
    }

    case 'not_interested': {
      if (hasPendingCallback) await clearCallback(tx, oppId);
      if (!NOT_INTERESTED_REASONS.includes(notInterestedReason)) {
        const e = new Error('not_interested_reason is required (genuine_no | timing_budget | already_purchased)');
        e.code = 'REASON_REQUIRED';
        throw e;
      }

      await supersedePriorDisposition(tx, oppId);
      if (notInterestedReason === 'genuine_no') {
        await setRoute(tx, oppId, 'not_interested');
        await archiveLead(tx, oppId, 'Not interested — genuine no / wrong fit');
        return { route: 'archived', reason: notInterestedReason };
      }
      if (notInterestedReason === 'timing_budget') {

        await markRequalification(tx, oppId, 'Not interested — timing/budget; 6-month nurture');
        await enterDripForLead(tx, oppId, '6_plus_month', 'requalification');
        await tx.query(
          `UPDATE lead_extensions SET stage = 'six_month_funnel' WHERE opportunity_doc_entry = ?`,
          [oppId],
        );
        await setRoute(tx, oppId, 'nurture');
        return { route: 'six_month_funnel', reason: notInterestedReason };
      }

      await enterDripForLead(tx, oppId, '24_month', 'already_purchased');
      await tx.query(
        `UPDATE lead_extensions SET stage = 'six_month_funnel' WHERE opportunity_doc_entry = ?`,
        [oppId],
      );
      await setRoute(tx, oppId, 'nurture');
      return { route: 'drip', track: '24_month', reason: notInterestedReason };
    }

    case 'call_back_requested': {

      await supersedePriorDisposition(tx, oppId);
      const at = callbackAt || defaultCallbackAt();
      await tx.query(
        `UPDATE lead_extensions SET callback_at = ?, callback_retry_count = 0 WHERE opportunity_doc_entry = ?`,
        [at, oppId],
      );

      await scheduleCallNudge(tx, { oppId, reason: 'callback', scheduledAt: at, slot: 'absolute', assignedTo: null });
      return { route: 'callback_scheduled', callbackAt: at };
    }

    case 'no_response': {
      if (hasPendingCallback) {

        const tries = (lead.callback_retry_count || 0) + 1;
        if (tries < CALLBACK_MAX_TRIES) {
          const retryAt = defaultCallbackAt();
          await tx.query(
            `UPDATE lead_extensions SET callback_retry_count = ?, callback_at = ? WHERE opportunity_doc_entry = ?`,
            [tries, retryAt, oppId],
          );

          await scheduleCallNudge(tx, { oppId, reason: 'callback', scheduledAt: retryAt, slot: 'absolute', assignedTo: null });
          return { route: 'callback_retry', tries };
        }

        const cbTrack = trackOrDefault();
        await enterDripForLead(tx, oppId, cbTrack, 'callback_exhausted');
        await clearCallback(tx, oppId);
        return { route: 'drip', track: cbTrack, originOutcome: 'callback_exhausted' };
      }

      if (attemptNumber >= NO_RESPONSE_EXHAUSTED_AT) {
        await archiveLead(tx, oppId, 'No response — attempts exhausted');
        return { route: 'archived' };
      }
      return { route: 'retry', attemptNumber };
    }

    case 'wrong_number':

      await tx.query(`UPDATE lead_extensions SET wrong_number_at = NOW() WHERE opportunity_doc_entry = ?`, [oppId]);
      return { route: 'wrong_number' };

    case 'replied':

      return { route: 'noop', outcome };

    default:
      return { route: 'noop', outcome };
  }
};
