// First-contact automation (Phase 2). The flowchart opens every lead with an
// automated FIRST CONTACT campaign: "6 touches / 12 days · 4 call attempts".
//
// Data ops (all transaction-aware via a withTransaction `tx`):
//   - seedFirstContact      — start the campaign (worker materialises the touches)
//   - materializeAndAdvance — worker step: drop the current touch, schedule the next
//   - scheduleCallNudge     — put a call on the rep's Calls-Due worklist
//   - reachFirstContact     — a contact was made → end the campaign (reach-cancel)
//   - cancelFirstContact    — the lead left first contact another way
// The repeatable worker that calls materializeAndAdvance is firstContact.processor.js.

import { nextWorkingSlot, toIST, SLOTS } from '../../../utils/istClock.js';

// 6 touches over 12 days; the 4 'call' touches are the spec's "4 call attempts",
// the 2 'whatsapp' touches are opening creatives (deferred until template
// approval + go-live, Phase 9). Call slots alternate morning/evening.
export const FIRST_CONTACT_TOUCHES = [
  { day: 0,  channel: 'call',     slot: 'morning' },
  { day: 1,  channel: 'whatsapp', slot: 'creative_am' },
  { day: 3,  channel: 'call',     slot: 'evening' },
  { day: 6,  channel: 'whatsapp', slot: 'creative_pm' },
  { day: 9,  channel: 'call',     slot: 'morning' },
  { day: 12, channel: 'call',     slot: 'evening' },
];
export const FIRST_CONTACT_CALL_LIMIT = 4;

// Named slot → IST 'HH:mm'.
export const SLOT_TIME = {
  morning:     SLOTS.morningCall,      // 11:00
  evening:     SLOTS.eveningCall,      // 18:30
  creative_am: SLOTS.morningCreative,  // 09:30
  creative_pm: SLOTS.afternoonCreative // 15:00
};

const mysqlDate = (m) => m.format('YYYY-MM-DD HH:mm:ss');
// call_nudges.slot only accepts morning/evening/absolute.
const callSlot = (slot) => (slot === 'morning' || slot === 'evening' ? slot : 'absolute');

/**
 * Put a pending call on the worklist. Idempotent per (opp, reason, touch_index):
 * any existing pending nudge for the same key is superseded first, so worker
 * re-runs don't pile up — but distinct first-contact touches each get their own
 * nudge (NULL-safe match handles callbacks with no touch_index).
 */
export const scheduleCallNudge = async (tx, { oppId, reason, touchIndex = null, scheduledAt, slot = null, assignedTo = null }) => {
  await tx.query(
    `UPDATE call_nudges SET status = 'superseded'
      WHERE opportunity_doc_entry = ? AND reason = ? AND (touch_index <=> ?) AND status = 'pending'`,
    [oppId, reason, touchIndex],
  );
  await tx.query(
    `INSERT INTO call_nudges
       (opportunity_doc_entry, reason, touch_index, scheduled_at, slot, assigned_to, status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    [oppId, reason, touchIndex, scheduledAt, slot, assignedTo],
  );
};

/**
 * Start the first-contact campaign for a lead. State-only — the worker
 * materialises every touch (including touch 0) at its scheduled time. No-ops if a
 * campaign already exists (idempotent; safe from both createLead and verifyPhone).
 */
export const seedFirstContact = async (tx, oppId) => {
  const existing = await tx.query(
    `SELECT opportunity_doc_entry FROM first_contact_state WHERE opportunity_doc_entry = ?`,
    [oppId],
  );
  if (existing.length) return { seeded: false };

  const touch0 = FIRST_CONTACT_TOUCHES[0];
  const nextTouchAt = mysqlDate(nextWorkingSlot(undefined, SLOT_TIME[touch0.slot]));
  await tx.query(
    `INSERT INTO first_contact_state
       (opportunity_doc_entry, current_touch_index, call_attempts_used, next_touch_at, status)
     VALUES (?, 0, 0, ?, 'active')`,
    [oppId, nextTouchAt],
  );
  return { seeded: true, nextTouchAt };
};

/**
 * Re-start the first-contact campaign for a re-surfaced lead (wrong-number
 * recovery P5.3, 24-month re-touch P5.4). Unlike seedFirstContact, this RESETS an
 * existing campaign back to active / touch 0.
 */
export const reseedFirstContact = async (tx, oppId) => {
  const touch0 = FIRST_CONTACT_TOUCHES[0];
  const nextTouchAt = mysqlDate(nextWorkingSlot(undefined, SLOT_TIME[touch0.slot]));
  await tx.query(
    `INSERT INTO first_contact_state
       (opportunity_doc_entry, current_touch_index, call_attempts_used, next_touch_at, status)
     VALUES (?, 0, 0, ?, 'active')
     ON DUPLICATE KEY UPDATE
       current_touch_index = 0, call_attempts_used = 0, next_touch_at = VALUES(next_touch_at),
       status = 'active', started_at = NOW(), ended_at = NULL, end_reason = NULL, last_slot = NULL`,
    [oppId, nextTouchAt],
  );
  return { reseeded: true, nextTouchAt };
};

/**
 * Worker step: materialise the touch at `currentIndex` (call → nudge; whatsapp →
 * deferred creative) then advance the campaign to the next touch. When there are
 * no touches left, stops scheduling (next_touch_at = NULL) — the campaign then
 * ends via reach-cancel or the 4-call exhaustion check on disposition.
 */
export const materializeAndAdvance = async (tx, { oppId, currentIndex, dueAt, assignedTo = null, lastSlot = null }) => {
  const touch = FIRST_CONTACT_TOUCHES[currentIndex];
  if (!touch) {
    await tx.query(
      `UPDATE first_contact_state SET next_touch_at = NULL WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    return { action: 'done_scheduling' };
  }

  if (touch.channel === 'call') {
    await scheduleCallNudge(tx, {
      oppId, reason: 'first_contact', touchIndex: currentIndex,
      scheduledAt: dueAt, slot: callSlot(touch.slot), assignedTo,
    });
  } else {
    // WhatsApp creative — deferred until template approval + go-live (Phase 9).
    console.log(`[first-contact] creative touch ${currentIndex} for lead ${oppId} (deferred)`);
  }

  const nextIndex = currentIndex + 1;
  const nextTouch = FIRST_CONTACT_TOUCHES[nextIndex];
  const newLastSlot = touch.channel === 'call' ? touch.slot : lastSlot;

  if (!nextTouch) {
    await tx.query(
      `UPDATE first_contact_state SET current_touch_index = ?, next_touch_at = NULL, last_slot = ? WHERE opportunity_doc_entry = ?`,
      [nextIndex, newLastSlot, oppId],
    );
    return { action: touch.channel === 'call' ? 'call_scheduled' : 'creative', nextIndex, nextTouchAt: null };
  }

  const gapDays = nextTouch.day - touch.day;
  const nextTouchAt = mysqlDate(nextWorkingSlot(toIST(dueAt).add(gapDays, 'days'), SLOT_TIME[nextTouch.slot]));
  await tx.query(
    `UPDATE first_contact_state SET current_touch_index = ?, next_touch_at = ?, last_slot = ? WHERE opportunity_doc_entry = ?`,
    [nextIndex, nextTouchAt, newLastSlot, oppId],
  );
  return { action: touch.channel === 'call' ? 'call_scheduled' : 'creative', nextIndex, nextTouchAt };
};

// End the active campaign and cancel any pending first-contact nudges.
const endFirstContact = async (tx, oppId, status, reason) => {
  await tx.query(
    `UPDATE first_contact_state SET status = ?, ended_at = NOW(), end_reason = ?
      WHERE opportunity_doc_entry = ? AND status = 'active'`,
    [status, reason, oppId],
  );
  await tx.query(
    `UPDATE call_nudges SET status = 'cancelled'
      WHERE opportunity_doc_entry = ? AND reason = 'first_contact' AND status = 'pending'`,
    [oppId],
  );
};

// A contact was made (engaged / not-interested / callback / replied) → stop the campaign.
export const reachFirstContact = (tx, oppId, reason = 'contact made') =>
  endFirstContact(tx, oppId, 'reached', reason);

// The lead left first contact another way (e.g. wrong number unrecovered).
export const cancelFirstContact = (tx, oppId, reason = 'left first contact') =>
  endFirstContact(tx, oppId, 'cancelled', reason);

// All FIRST_CONTACT_CALL_LIMIT call attempts used with no contact → end exhausted
// (the flowchart's "all attempts done → ARCHIVED"; the archive itself is the caller's).
export const exhaustFirstContact = (tx, oppId, reason = 'all attempts done') =>
  endFirstContact(tx, oppId, 'exhausted', reason);

// Mark a worklist nudge completed, linking the attempt that resolved it (P2.6).
export const markNudgeDone = (tx, nudgeId, attemptId = null) =>
  tx.query(
    `UPDATE call_nudges SET status = 'done', source_attempt_id = ?, done_at = NOW() WHERE id = ?`,
    [attemptId, nudgeId],
  );
