// Integration (DRY-RUN): the drip-engine processor reads due rows from
// drip_sequence_state JOIN lead_extensions (status='active' AND next_message_at<=NOW(),
// stage not terminal, not dormant, not opted-out) and ADVANCES the row ONLY when a
// touch actually goes out. We exercise the real WhatsApp send path with
// WHATSAPP_DRY_RUN='true' so nothing leaves the box (whatsappClient returns a fake
// messageId), then assert the advance-on-send behaviour against the real DB:
//   • a non-final whatsapp touch → current_message_index++ and next_message_at moved
//     forward by the track's cadence gap (status stays 'active'); a claim row is
//     written to whatsapp_messages.
//   • the final whatsapp touch → row moves to status='exited_completed' and the lead
//     is parked dormant (dormant_since stamped).
//
// We use the 6_plus_month track because its touch 0 AND touch 12 (last) are both
// 'whatsapp' channel in DRIP_CONTENT — so we hit the send/advance path, not the
// 'call' anchor path that 1_month's touch 0 would take. We do NOT seed
// drip_message_content; the engine falls back to the DRIP_CONTENT constant (also
// whatsapp for these indices), so the assertion holds regardless of table contents.
//
// IMPORTANT: WHATSAPP_DRY_RUN is set BEFORE the dynamic import — whatsappClient.js
// reads it once at module load, so it must be 'true' before the processor (and its
// import chain) is first evaluated. Assigned id range: 992200-992219.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

// --- DRY-RUN: must be set before importing the processor's send path. ---
process.env.WHATSAPP_DRY_RUN = 'true';

const TRACK = '6_plus_month';
// 6_plus_month cadence in days from entry (drip.js TRACK_CADENCE_DAYS):
// [0,14,28,42,56,70,84,98,112,126,140,154,168] → 13 touches, indices 0..12.
const CADENCE = [0, 14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168];
const LAST_INDEX = CADENCE.length - 1; // 12 (final whatsapp touch)

const ADVANCE_ID = 992200; // non-final whatsapp touch → index++ , still active
const FINAL_ID = 992201;   // final whatsapp touch → exited_completed + dormant
const IDS = [ADVANCE_ID, FINAL_ID];

let processDripMessages;

// Insert an ACTIVE drip row that is already DUE (next_message_at in the past).
const seedActiveDripDue = (oppId, index) =>
  q(
    `INSERT INTO drip_sequence_state
       (opportunity_doc_entry, track, origin_outcome, current_message_index,
        send_attempts, next_message_at, status)
     VALUES (?, ?, 'engaged_not_ready', ?, 0, DATE_SUB(NOW(), INTERVAL 1 HOUR), 'active')`,
    [oppId, TRACK, index],
  );

const dripRow = async (oppId) =>
  (await q(
    `SELECT current_message_index AS idx, status, next_message_at AS nextAt,
            last_message_sent_at AS sentAt,
            next_message_at > NOW() AS inFuture
       FROM drip_sequence_state WHERE opportunity_doc_entry = ?`,
    [oppId],
  ))[0];

const leadCol = async (oppId, col) =>
  (await q(`SELECT ${col} AS v FROM lead_extensions WHERE opportunity_doc_entry = ?`, [oppId]))[0]?.v;

const waCount = async (oppId) =>
  (await q(`SELECT COUNT(*) AS n FROM whatsapp_messages WHERE opportunity_doc_entry = ?`, [oppId]))[0].n;

before(async () => {
  // Import AFTER WHATSAPP_DRY_RUN is set so the whatsapp client picks up dry-run.
  processDripMessages = (await import('../../src/queues/processors/dripEngine.processor.js')).default;

  // A drip-eligible lead: has a whatsapp_number + phone, stage NOT in the excluded
  // terminal set, dormant_since NULL, and not opted out.
  await seedLead(ADVANCE_ID, {
    stage: 'new',
    phone: '9108337755',
    whatsapp_number: '9108337755',
    equipment_interest: 'dental chair',
    whatsapp_opted_out: 0,
  });
  await seedActiveDripDue(ADVANCE_ID, 0);

  await seedLead(FINAL_ID, {
    stage: 'new',
    phone: '9108337756',
    whatsapp_number: '9108337756',
    equipment_interest: 'x-ray unit',
    whatsapp_opted_out: 0,
  });
  await seedActiveDripDue(FINAL_ID, LAST_INDEX);
});

after(async () => {
  await cleanupLeads(IDS);
  await closeAll();
});

test('dry-run env is on so nothing really sends', () => {
  assert.equal(process.env.WHATSAPP_DRY_RUN, 'true');
});

test('processDripMessages returns a summary object with the expected shape', async () => {
  const summary = await processDripMessages({});
  assert.equal(typeof summary, 'object');
  assert.ok(summary !== null);
  // Engine returns { processed, sent, anchors, completed, parked } when rows were
  // due (or { processed: 0 } when none were). Either way `processed` is present.
  assert.equal(typeof summary.processed, 'number');
  // Our two due rows guarantee at least 2 processed and at least 1 whatsapp send.
  assert.ok(summary.processed >= 2, `expected processed >= 2, got ${summary.processed}`);
  assert.equal(typeof summary.sent, 'number');
  assert.ok(summary.sent >= 1, `expected sent >= 1, got ${summary.sent}`);
  // The final-touch lead contributes a completion.
  assert.equal(typeof summary.completed, 'number');
  assert.ok(summary.completed >= 1, `expected completed >= 1, got ${summary.completed}`);
});

// NOTE: the run in the previous test already processed BOTH due rows once (the
// engine scans globally each call). We assert the resulting persisted state.

test('non-final whatsapp touch advanced ONLY on a (dry-run) send: index++ and next_message_at moved forward', async () => {
  const row = await dripRow(ADVANCE_ID);
  // Sent touch 0, advanced to touch 1 — still active (track not complete).
  assert.equal(row.idx, 1, 'current_message_index should advance 0 -> 1 on send');
  assert.equal(row.status, 'active');
  // next_message_at rescheduled to the cadence gap from the touch just sent
  // (cadence[1]-cadence[0] = 14 days), i.e. firmly in the future.
  assert.equal(Number(row.inFuture), 1, 'next_message_at should be moved into the future');
  assert.notEqual(row.sentAt, null, 'last_message_sent_at should be stamped on send');
  // A claim row was written to whatsapp_messages for the touch that went out.
  assert.ok((await waCount(ADVANCE_ID)) >= 1, 'a whatsapp_messages claim row should exist');
  // The lead is NOT dormant — it is still mid-track.
  assert.equal(await leadCol(ADVANCE_ID, 'dormant_since'), null);
});

test('final whatsapp touch completed the track: status exited_completed and lead parked dormant', async () => {
  const row = await dripRow(FINAL_ID);
  // Last touch (index 12) went out → nextIndex 13 >= cadence length → complete.
  assert.equal(row.status, 'exited_completed');
  assert.equal(row.idx, LAST_INDEX + 1, 'current_message_index advances to length on completion');
  assert.notEqual(row.sentAt, null, 'last_message_sent_at should be stamped on the final send');
  // The engine parks the completed lead as dormant.
  assert.notEqual(await leadCol(FINAL_ID, 'dormant_since'), null, 'dormant_since should be stamped on completion');
  // A claim row was written for the final touch too.
  assert.ok((await waCount(FINAL_ID)) >= 1, 'a whatsapp_messages claim row should exist for the final touch');
});

test('re-running the engine does NOT advance an already-completed row (no further send)', async () => {
  const before = await dripRow(FINAL_ID);
  const beforeCount = await waCount(FINAL_ID);
  await processDripMessages({});
  const afterRow = await dripRow(FINAL_ID);
  // exited_completed is no longer status='active', so it is never re-selected.
  assert.equal(afterRow.status, 'exited_completed');
  assert.equal(afterRow.idx, before.idx, 'completed row index must not change on re-run');
  assert.equal(await waCount(FINAL_ID), beforeCount, 'no new whatsapp claim for a completed row');
});

test('the advanced (still-active) row is NOT due again, so a re-run leaves it put', async () => {
  const before = await dripRow(ADVANCE_ID);
  // It is active but next_message_at is in the future → not selected by the scan.
  assert.equal(before.status, 'active');
  assert.equal(Number(before.inFuture), 1);
  await processDripMessages({});
  const after = await dripRow(ADVANCE_ID);
  assert.equal(after.idx, before.idx, 'a not-yet-due active row must not advance');
  assert.equal(after.status, 'active');
});
