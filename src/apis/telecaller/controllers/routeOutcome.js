// Outcome → route dispatcher (P1.6 + branches P1.7 callback / P1.8 not-interested /
// P1.9 no-response / P1.10 concurrency).
//
// Called inside logAttempt's transaction AFTER the attempt row is inserted. Given
// the logged call outcome plus the rep's `ready_now` / `not_interested_reason` /
// `callback_at` inputs, it moves the lead deterministically per the Lead-Journey
// flowchart and Build-Spec Amendment 1. Every path terminates in one of three
// end-states: ARCHIVED, PHYSICAL MEETING (left to the gated meeting flow), or
// RE-QUALIFICATION.
//
// `tx` is a withTransaction handle (`tx.query(sql, params) -> rows`). The lead row
// is read FOR UPDATE so the per-callback-request retry counter is concurrency-safe
// (P1.10) without a separate optimistic check.
//
// NOTE: not yet wired into logAttempt — that lands behind a default-off
// ROUTE_OUTCOMES flag once the frontend (Phase 6) sends the new fields.

import { TIMELINE_TO_TRACK, enterDripForLead } from './drip.js';
import { nextWorkingSlot, SLOTS } from '../../../utils/istClock.js';
import {
  reachFirstContact, cancelFirstContact, exhaustFirstContact, markNudgeDone,
  scheduleCallNudge, FIRST_CONTACT_CALL_LIMIT,
} from './firstContact.js';

export const NOT_INTERESTED_REASONS = ['genuine_no', 'timing_budget', 'already_purchased'];
const CALLBACK_MAX_TRIES = 2;       // Amendment Gap 2: 1-2 no-answer tries, then drip
const NO_RESPONSE_EXHAUSTED_AT = 4; // 4th no_response with no contact → archive

const mysqlDate = (m) => m.format('YYYY-MM-DD HH:mm:ss');
const defaultCallbackAt = () => mysqlDate(nextWorkingSlot(undefined, SLOTS.eveningCall));

// ARCHIVED end-state: leave every active queue (stage-filtered AND dormant-filtered).
const archiveLead = (tx, oppId, reason) =>
  tx.query(
    `UPDATE lead_extensions
        SET stage = 'archived',
            dormant_since = COALESCE(dormant_since, NOW()),
            archive_reason = ?
      WHERE opportunity_doc_entry = ?`,
    [reason, oppId],
  );

// RE-QUALIFICATION end-state marker. Amendment 2 (Theme 3): a not-interested
// timing/budget lead must actually SURFACE in the re-qualification queue — that queue
// filters on `requalify_pending = TRUE` (queues.js getRequalificationQueue), so the
// old code (which only set reactivation_flag) left these leads invisible. Set the full
// re-qual marker set: requalify_pending / requalify_reason / requalify_at, plus the
// reactivation_flag for the reactivation surface.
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

// Amendment 2 (Theme 3): "Selecting Not Interested must update the displayed route."
// The dashboard shows lead_extensions.first_call_route — stamp it so the route reflects
// the not-interested decision. Values added by migration 042 (ENUM extension).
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
  // The callback is no longer pending → drop its worklist nudge so the lead leaves
  // Calls Due (it has moved on to a meeting / drip / archive).
  await tx.query(
    `UPDATE call_nudges SET status = 'superseded'
      WHERE opportunity_doc_entry = ? AND reason = 'callback' AND status = 'pending'`,
    [oppId],
  );
};

// ONE STATE AT A TIME. A new CONTACT disposition (engaged / not-interested / callback)
// supersedes whatever flow the lead was in, so it can't linger across several queues at
// once (active drip → Nurturing, requalify_pending → Re-qualify, dormant/reactivate_by →
// Archived/Long-cycle). We stop the prior automation here; the calling branch then stamps
// ONLY its own state on the clean slate. Deliberately NOT called for no_response /
// wrong_number — a non-contact must never tear down an in-progress drip.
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

/**
 * @param {object} tx  withTransaction handle (tx.query)
 * @param {object} ctx { oppId, outcome, attemptNumber, readyNow, notInterestedReason, callbackAt }
 * @returns {Promise<{route: string}>} a summary of the routing decision
 */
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
  // For CONTACT-MADE outcomes (engaged), a timeline is expected — qualification
  // gathers it, so a missing one is a real "go qualify first" signal (NO_TIMELINE).
  const needTrack = () => {
    if (!track) {
      const e = new Error(`Lead ${oppId} has no timeline bucket — cannot enter a drip`);
      e.code = 'NO_TIMELINE';
      throw e;
    }
    return track;
  };
  // For UNREACHABLE outcomes (no-response / callback-exhausted) we must NOT demand
  // qualification — the lead never answered, so there's no one to qualify. Fall back
  // to the long-cycle nurture track instead of hard-failing the log.
  const trackOrDefault = () => track || '6_plus_month';

  // ── First-contact completion (P2.5/P2.6/P2.7) ────────────────────────────
  // If this disposition completes an active FIRST CONTACT call, close the
  // worklist nudge and advance/close the campaign before normal routing.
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
    if (pending[0]) await markNudgeDone(tx, pending[0].id, attemptId); // P2.6

    if (outcome === 'no_response') {
      // P2.7 — count the attempt; the 4th no-contact ends the campaign → ARCHIVED.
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
      // Number is bad — end first contact; the wrong_number branch handles recovery.
      await cancelFirstContact(tx, oppId, 'wrong number');
    } else {
      // engaged / not_interested / call_back_requested / replied — a contact (P2.5).
      await reachFirstContact(tx, oppId, `first contact reached: ${outcome}`);
    }
  }

  switch (outcome) {
    case 'engaged': {
      // A connected callback is just a normal call (Amendment Gap 1): clear the
      // callback state, then route exactly like any Engaged call.
      if (hasPendingCallback) await clearCallback(tx, oppId);
      await supersedePriorDisposition(tx, oppId); // re-engaged → drop any prior drip/park/requal
      if (readyNow) return { route: 'meeting_pending' }; // → 6/6 gate + meeting flow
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
      // Supersede any prior flow (drip / re-qual / park) so this not-interested decision
      // is the lead's ONLY state — the sub-branch below stamps its own on a clean slate.
      await supersedePriorDisposition(tx, oppId);
      if (notInterestedReason === 'genuine_no') {
        await setRoute(tx, oppId, 'not_interested');
        await archiveLead(tx, oppId, 'Not interested — genuine no / wrong fit');
        return { route: 'archived', reason: notInterestedReason };
      }
      if (notInterestedReason === 'timing_budget') {
        // Amendment 2 (Theme 4): timing/budget is NOT a dead end — it lands in the
        // 6-month nurture funnel AND is flagged for re-qualification, so it appears in
        // the Overview drip view and the re-qual queue. Enter the 6_plus_month drip
        // first, then stamp the visible stage/route AFTER (enterDripForLead sets
        // first_call_route='drip_info', so the 'nurture' stamp must come last).
        await markRequalification(tx, oppId, 'Not interested — timing/budget; 6-month nurture');
        await enterDripForLead(tx, oppId, '6_plus_month', 'requalification');
        await tx.query(
          `UPDATE lead_extensions SET stage = 'six_month_funnel' WHERE opportunity_doc_entry = ?`,
          [oppId],
        );
        await setRoute(tx, oppId, 'nurture');
        return { route: 'six_month_funnel', reason: notInterestedReason };
      }
      // Already purchased → 24-month LONG-CYCLE nurture drip. This used to PARK the lead
      // dormant for 24 months with nothing running (scheduleReTouch), so a mid-cycle reply
      // had no sequence to run. Now it enters the real '24_month' drip (light retention
      // touches across two years); the drip engine re-seeds FIRST CONTACT when the track
      // completes at term (flowchart: already-purchased → 24-month re-touch → FIRST
      // CONTACT). enterDripForLead sets first_call_route='drip_info', so stamp the visible
      // stage + 'nurture' route AFTER, exactly like the timing_budget branch above.
      await enterDripForLead(tx, oppId, '24_month', 'already_purchased');
      await tx.query(
        `UPDATE lead_extensions SET stage = 'six_month_funnel' WHERE opportunity_doc_entry = ?`,
        [oppId],
      );
      await setRoute(tx, oppId, 'nurture');
      return { route: 'drip', track: '24_month', reason: notInterestedReason };
    }

    case 'call_back_requested': {
      // A NEW callback request always starts a fresh count (Amendment Gap 2).
      await supersedePriorDisposition(tx, oppId); // re-engaged → drop any prior drip/park/requal
      const at = callbackAt || defaultCallbackAt();
      await tx.query(
        `UPDATE lead_extensions SET callback_at = ?, callback_retry_count = 0 WHERE opportunity_doc_entry = ?`,
        [at, oppId],
      );
      // Put the callback on the rep's worklist so it surfaces in Calls Due at `at`.
      await scheduleCallNudge(tx, { oppId, reason: 'callback', scheduledAt: at, slot: 'absolute', assignedTo: null });
      return { route: 'callback_scheduled', callbackAt: at };
    }

    case 'no_response': {
      if (hasPendingCallback) {
        // Callback no-answer (Amendment Gap 2): bounded retries, then drip on the
        // EXISTING bucket — never a fresh callback loop, so the path terminates.
        const tries = (lead.callback_retry_count || 0) + 1;
        if (tries < CALLBACK_MAX_TRIES) {
          const retryAt = defaultCallbackAt();
          await tx.query(
            `UPDATE lead_extensions SET callback_retry_count = ?, callback_at = ? WHERE opportunity_doc_entry = ?`,
            [tries, retryAt, oppId],
          );
          // Re-surface the callback in Calls Due at the next attempt time.
          await scheduleCallNudge(tx, { oppId, reason: 'callback', scheduledAt: retryAt, slot: 'absolute', assignedTo: null });
          return { route: 'callback_retry', tries };
        }
        // Unreachable on callbacks → nurture, never block on a missing timeline.
        const cbTrack = trackOrDefault();
        await enterDripForLead(tx, oppId, cbTrack, 'callback_exhausted');
        await clearCallback(tx, oppId);
        return { route: 'drip', track: cbTrack, originOutcome: 'callback_exhausted' };
      }
      // Normal no-response: keep trying until exhausted, then archive.
      if (attemptNumber >= NO_RESPONSE_EXHAUSTED_AT) {
        await archiveLead(tx, oppId, 'No response — attempts exhausted');
        return { route: 'archived' };
      }
      return { route: 'retry', attemptNumber };
    }

    case 'wrong_number':
      // P5.3/P5.6 — start the 7-day alt-channel recovery clock. Recovery (a
      // corrected number) re-seeds FIRST CONTACT; the timeout scanner archives if
      // not recovered within 7 days.
      await tx.query(`UPDATE lead_extensions SET wrong_number_at = NOW() WHERE opportunity_doc_entry = ?`, [oppId]);
      return { route: 'wrong_number' };

    case 'replied':
      // 'Replied' is a WhatsApp-inbound concept handled by the webhook classifier;
      // as a call disposition it is a no-op.
      return { route: 'noop', outcome };

    default:
      return { route: 'noop', outcome };
  }
};
