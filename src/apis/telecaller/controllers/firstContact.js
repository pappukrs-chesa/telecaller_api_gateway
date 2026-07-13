import { nextWorkingSlot, toIST, SLOTS } from '../../../utils/istClock.js';

export const FIRST_CONTACT_TOUCHES = [
  { day: 0,  channel: 'call',     slot: 'morning' },
  { day: 1,  channel: 'whatsapp', slot: 'creative_am' },
  { day: 3,  channel: 'call',     slot: 'evening' },
  { day: 6,  channel: 'whatsapp', slot: 'creative_pm' },
  { day: 9,  channel: 'call',     slot: 'morning' },
  { day: 12, channel: 'call',     slot: 'evening' },
];
export const FIRST_CONTACT_CALL_LIMIT = 4;

export const SLOT_TIME = {
  morning:     SLOTS.morningCall,
  evening:     SLOTS.eveningCall,
  creative_am: SLOTS.morningCreative,
  creative_pm: SLOTS.afternoonCreative
};

const mysqlDate = (m) => m.format('YYYY-MM-DD HH:mm:ss');

const callSlot = (slot) => (slot === 'morning' || slot === 'evening' ? slot : 'absolute');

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

export const reachFirstContact = (tx, oppId, reason = 'contact made') =>
  endFirstContact(tx, oppId, 'reached', reason);

export const cancelFirstContact = (tx, oppId, reason = 'left first contact') =>
  endFirstContact(tx, oppId, 'cancelled', reason);

export const exhaustFirstContact = (tx, oppId, reason = 'all attempts done') =>
  endFirstContact(tx, oppId, 'exhausted', reason);

export const markNudgeDone = (tx, nudgeId, attemptId = null) =>
  tx.query(
    `UPDATE call_nudges SET status = 'done', source_attempt_id = ?, done_at = NOW() WHERE id = ?`,
    [attemptId, nudgeId],
  );
