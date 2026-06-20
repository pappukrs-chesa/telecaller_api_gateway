// P2 — integration: the first-contact campaign lifecycle against the real DB.
// Mirrors routeOutcome.integration.test.js: seed a lead, run the tx-aware
// firstContact controllers inside a real BEGIN…COMMIT, then assert the MySQL
// side-effects (first_contact_state row + call_nudges worklist). All firstContact
// functions take a withTransaction `tx` handle (tx.query), so each case wraps the
// call in withTransaction(pool, …). Assigned id range: 992400-992419.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '../../src/utils/withTransaction.js';
import {
  FIRST_CONTACT_TOUCHES,
  FIRST_CONTACT_CALL_LIMIT,
  seedFirstContact,
  materializeAndAdvance,
  scheduleCallNudge,
  reachFirstContact,
  cancelFirstContact,
  exhaustFirstContact,
} from '../../src/apis/telecaller/controllers/firstContact.js';
import { pool, q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

const IDS = [992400, 992401, 992402, 992403, 992404, 992405];

const fcState = async (id) =>
  (await q('SELECT * FROM first_contact_state WHERE opportunity_doc_entry = ?', [id]))[0];
const nudges = (id) =>
  q('SELECT * FROM call_nudges WHERE opportunity_doc_entry = ? ORDER BY id', [id]);

after(async () => { await cleanupLeads(IDS); await closeAll(); });

test('FIRST_CONTACT constants match the spec (6 touches / 4 call attempts)', () => {
  // Sanity-check the exported shape the rest of the suite relies on.
  assert.equal(FIRST_CONTACT_CALL_LIMIT, 4);
  assert.equal(FIRST_CONTACT_TOUCHES.length, 6);
  assert.equal(FIRST_CONTACT_TOUCHES.filter((t) => t.channel === 'call').length, 4);
  assert.equal(FIRST_CONTACT_TOUCHES[0].channel, 'call'); // touch 0 is a call
});

test('seedFirstContact creates an active state row at touch 0', async () => {
  const ID = 992400;
  await seedLead(ID);
  const res = await withTransaction(pool, (tx) => seedFirstContact(tx, ID));
  assert.equal(res.seeded, true);
  assert.ok(res.nextTouchAt, 'returns the scheduled next_touch_at');

  const row = await fcState(ID);
  assert.ok(row, 'a first_contact_state row exists');
  assert.equal(row.status, 'active');
  assert.equal(row.current_touch_index, 0);
  assert.equal(row.call_attempts_used, 0);
  assert.notEqual(row.next_touch_at, null);
  assert.equal(row.ended_at, null);

  // Idempotent: a second seed is a no-op (campaign already exists).
  const again = await withTransaction(pool, (tx) => seedFirstContact(tx, ID));
  assert.equal(again.seeded, false);
});

test('materializeAndAdvance schedules the touch-0 call nudge and advances the index', async () => {
  const ID = 992401;
  await seedLead(ID);
  await withTransaction(pool, (tx) => seedFirstContact(tx, ID));
  const before = await fcState(ID);

  const res = await withTransaction(pool, (tx) =>
    materializeAndAdvance(tx, {
      oppId: ID,
      currentIndex: 0,
      dueAt: before.next_touch_at,
      assignedTo: 'tester',
    }),
  );
  // Touch 0 is a call → action 'call_scheduled', advanced to touch 1.
  assert.equal(res.action, 'call_scheduled');
  assert.equal(res.nextIndex, 1);

  const ns = await nudges(ID);
  assert.equal(ns.length, 1, 'exactly one nudge materialised');
  const n = ns[0];
  assert.equal(n.reason, 'first_contact');
  assert.equal(n.status, 'pending');
  assert.equal(n.touch_index, 0);
  assert.equal(n.slot, 'morning'); // touch 0 slot is morning → callSlot('morning')
  assert.equal(n.assigned_to, 'tester');
  assert.notEqual(n.scheduled_at, null);

  const after = await fcState(ID);
  assert.equal(after.current_touch_index, 1, 'campaign advanced to the next touch');
  assert.notEqual(after.next_touch_at, null, 'next touch is scheduled');
  assert.equal(after.status, 'active');
});

test('scheduleCallNudge supersedes a prior pending nudge for the same touch (idempotent)', async () => {
  const ID = 992402;
  await seedLead(ID);
  await withTransaction(pool, async (tx) => {
    await scheduleCallNudge(tx, {
      oppId: ID, reason: 'first_contact', touchIndex: 0,
      scheduledAt: '2026-07-01 11:00:00', slot: 'morning', assignedTo: 'tester',
    });
    await scheduleCallNudge(tx, {
      oppId: ID, reason: 'first_contact', touchIndex: 0,
      scheduledAt: '2026-07-02 11:00:00', slot: 'morning', assignedTo: 'tester',
    });
  });
  const ns = await nudges(ID);
  assert.equal(ns.length, 2, 'old + new row both persist');
  const statuses = ns.map((n) => n.status).sort();
  assert.deepEqual(statuses, ['pending', 'superseded']);
});

test('reachFirstContact ends the campaign reached and cancels pending first_contact nudges', async () => {
  const ID = 992403;
  await seedLead(ID);
  await withTransaction(pool, async (tx) => {
    await seedFirstContact(tx, ID);
    const row = await tx.query(
      'SELECT next_touch_at FROM first_contact_state WHERE opportunity_doc_entry = ?', [ID]);
    await materializeAndAdvance(tx, {
      oppId: ID, currentIndex: 0, dueAt: row[0].next_touch_at, assignedTo: 'tester',
    });
  });
  // Precondition: a pending first_contact nudge exists.
  assert.equal((await nudges(ID)).filter((n) => n.status === 'pending').length, 1);

  await withTransaction(pool, (tx) => reachFirstContact(tx, ID, 'engaged on call'));

  const row = await fcState(ID);
  assert.equal(row.status, 'reached');
  assert.notEqual(row.ended_at, null);
  assert.equal(row.end_reason, 'engaged on call');

  const pending = (await nudges(ID)).filter((n) => n.status === 'pending');
  assert.equal(pending.length, 0, 'pending first_contact nudge cancelled');
  assert.equal((await nudges(ID)).some((n) => n.status === 'cancelled'), true);
});

test('exhaustFirstContact ends the campaign exhausted; call_attempts_used reaches the limit', async () => {
  const ID = 992404;
  await seedLead(ID);
  await withTransaction(pool, (tx) => seedFirstContact(tx, ID));

  // Bump call_attempts_used one disposition at a time toward FIRST_CONTACT_CALL_LIMIT.
  for (let i = 0; i < FIRST_CONTACT_CALL_LIMIT; i++) {
    await withTransaction(pool, (tx) =>
      tx.query(
        `UPDATE first_contact_state SET call_attempts_used = call_attempts_used + 1
           WHERE opportunity_doc_entry = ?`,
        [ID],
      ),
    );
  }
  let row = await fcState(ID);
  assert.equal(row.call_attempts_used, FIRST_CONTACT_CALL_LIMIT);
  assert.equal(row.status, 'active', 'still active until exhausted is called');

  await withTransaction(pool, (tx) => exhaustFirstContact(tx, ID, 'all attempts done'));
  row = await fcState(ID);
  assert.equal(row.status, 'exhausted');
  assert.notEqual(row.ended_at, null);
  assert.equal(row.end_reason, 'all attempts done');
});

test('cancelFirstContact ends the campaign cancelled (lead left first contact another way)', async () => {
  const ID = 992405;
  await seedLead(ID);
  await withTransaction(pool, (tx) => seedFirstContact(tx, ID));

  await withTransaction(pool, (tx) => cancelFirstContact(tx, ID, 'wrong number unrecovered'));
  const row = await fcState(ID);
  assert.equal(row.status, 'cancelled');
  assert.notEqual(row.ended_at, null);
  assert.equal(row.end_reason, 'wrong number unrecovered');
});
