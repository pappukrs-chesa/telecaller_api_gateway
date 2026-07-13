import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

process.env.WHATSAPP_DRY_RUN = 'true';

const TRACK = '6_plus_month';

const CADENCE = [0, 14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168];
const LAST_INDEX = CADENCE.length - 1;

const ADVANCE_ID = 992200;
const FINAL_ID = 992201;
const IDS = [ADVANCE_ID, FINAL_ID];

let processDripMessages;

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

  processDripMessages = (await import('../../src/queues/processors/dripEngine.processor.js')).default;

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

  assert.equal(typeof summary.processed, 'number');

  assert.ok(summary.processed >= 2, `expected processed >= 2, got ${summary.processed}`);
  assert.equal(typeof summary.sent, 'number');
  assert.ok(summary.sent >= 1, `expected sent >= 1, got ${summary.sent}`);

  assert.equal(typeof summary.completed, 'number');
  assert.ok(summary.completed >= 1, `expected completed >= 1, got ${summary.completed}`);
});

test('non-final whatsapp touch advanced ONLY on a (dry-run) send: index++ and next_message_at moved forward', async () => {
  const row = await dripRow(ADVANCE_ID);

  assert.equal(row.idx, 1, 'current_message_index should advance 0 -> 1 on send');
  assert.equal(row.status, 'active');

  assert.equal(Number(row.inFuture), 1, 'next_message_at should be moved into the future');
  assert.notEqual(row.sentAt, null, 'last_message_sent_at should be stamped on send');

  assert.ok((await waCount(ADVANCE_ID)) >= 1, 'a whatsapp_messages claim row should exist');

  assert.equal(await leadCol(ADVANCE_ID, 'dormant_since'), null);
});

test('final whatsapp touch completed the track: status exited_completed and lead parked dormant', async () => {
  const row = await dripRow(FINAL_ID);

  assert.equal(row.status, 'exited_completed');
  assert.equal(row.idx, LAST_INDEX + 1, 'current_message_index advances to length on completion');
  assert.notEqual(row.sentAt, null, 'last_message_sent_at should be stamped on the final send');

  assert.notEqual(await leadCol(FINAL_ID, 'dormant_since'), null, 'dormant_since should be stamped on completion');

  assert.ok((await waCount(FINAL_ID)) >= 1, 'a whatsapp_messages claim row should exist for the final touch');
});

test('re-running the engine does NOT advance an already-completed row (no further send)', async () => {
  const before = await dripRow(FINAL_ID);
  const beforeCount = await waCount(FINAL_ID);
  await processDripMessages({});
  const afterRow = await dripRow(FINAL_ID);

  assert.equal(afterRow.status, 'exited_completed');
  assert.equal(afterRow.idx, before.idx, 'completed row index must not change on re-run');
  assert.equal(await waCount(FINAL_ID), beforeCount, 'no new whatsapp claim for a completed row');
});

test('the advanced (still-active) row is NOT due again, so a re-run leaves it put', async () => {
  const before = await dripRow(ADVANCE_ID);

  assert.equal(before.status, 'active');
  assert.equal(Number(before.inFuture), 1);
  await processDripMessages({});
  const after = await dripRow(ADVANCE_ID);
  assert.equal(after.idx, before.idx, 'a not-yet-due active row must not advance');
  assert.equal(after.status, 'active');
});
