// Unit tests for first-contact campaign data ops (P8.7 partial). Stubbed tx.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FIRST_CONTACT_TOUCHES, FIRST_CONTACT_CALL_LIMIT,
  seedFirstContact, scheduleCallNudge, materializeAndAdvance,
  reachFirstContact, cancelFirstContact, markNudgeDone,
} from '../src/apis/telecaller/controllers/firstContact.js';

const makeTx = (firstContactRows = []) => {
  const calls = [];
  return {
    calls,
    query: async (sql, params = []) => {
      const flat = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: flat, params });
      if (/SELECT .* FROM first_contact_state/i.test(flat)) return firstContactRows;
      return {};
    },
  };
};
const did = (tx, substr) => tx.calls.some((c) => c.sql.includes(substr));
const callWith = (tx, substr) => tx.calls.find((c) => c.sql.includes(substr));

test('cadence: 6 touches, 4 calls, spans 12 days', () => {
  assert.equal(FIRST_CONTACT_TOUCHES.length, 6);
  assert.equal(FIRST_CONTACT_TOUCHES.filter((t) => t.channel === 'call').length, 4);
  assert.equal(FIRST_CONTACT_TOUCHES.at(-1).day, 12);
  assert.equal(FIRST_CONTACT_CALL_LIMIT, 4);
});

test('seedFirstContact (new) creates state only — worker materialises touches', async () => {
  const tx = makeTx([]); // not yet seeded
  const r = await seedFirstContact(tx, 1);
  assert.equal(r.seeded, true);
  assert.ok(did(tx, 'INSERT INTO first_contact_state'));
  assert.ok(!did(tx, 'INSERT INTO call_nudges'));
});

test('seedFirstContact (already seeded) is a no-op', async () => {
  const tx = makeTx([{ opportunity_doc_entry: 1 }]);
  const r = await seedFirstContact(tx, 1);
  assert.equal(r.seeded, false);
  assert.ok(!did(tx, 'INSERT INTO first_contact_state'));
});

test('scheduleCallNudge supersedes any prior pending (same key) then inserts', async () => {
  const tx = makeTx();
  await scheduleCallNudge(tx, { oppId: 1, reason: 'callback', scheduledAt: '2026-06-22 18:30:00', slot: 'evening' });
  assert.ok(did(tx, "status = 'superseded'"));
  assert.ok(did(tx, 'INSERT INTO call_nudges'));
});

test('materializeAndAdvance touch 0 (call) → nudge + advance to 1', async () => {
  const tx = makeTx();
  const r = await materializeAndAdvance(tx, { oppId: 1, currentIndex: 0, dueAt: '2026-06-20 11:00:00', assignedTo: 'tester', lastSlot: null });
  assert.equal(r.action, 'call_scheduled');
  assert.equal(r.nextIndex, 1);
  assert.match(r.nextTouchAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const ins = callWith(tx, 'INSERT INTO call_nudges');
  assert.ok(ins && ins.params.includes('first_contact'));
  assert.ok(did(tx, 'UPDATE first_contact_state'));
});

test('materializeAndAdvance touch 1 (whatsapp) → no nudge, advance to 2', async () => {
  const tx = makeTx();
  const r = await materializeAndAdvance(tx, { oppId: 1, currentIndex: 1, dueAt: '2026-06-22 09:30:00', lastSlot: 'morning' });
  assert.equal(r.action, 'creative');
  assert.equal(r.nextIndex, 2);
  assert.ok(!did(tx, 'INSERT INTO call_nudges'));
  assert.ok(did(tx, 'UPDATE first_contact_state'));
});

test('materializeAndAdvance past the last touch → stops scheduling', async () => {
  const tx = makeTx();
  const r = await materializeAndAdvance(tx, { oppId: 1, currentIndex: 6, dueAt: '2026-07-02 11:00:00' });
  assert.equal(r.action, 'done_scheduling');
  assert.ok(did(tx, 'next_touch_at = NULL'));
});

test('reachFirstContact ends campaign as reached + cancels nudges', async () => {
  const tx = makeTx();
  await reachFirstContact(tx, 1, 'engaged');
  const upd = callWith(tx, 'UPDATE first_contact_state');
  assert.equal(upd.params[0], 'reached');
  assert.ok(did(tx, 'UPDATE call_nudges'));
});

test('cancelFirstContact ends campaign as cancelled + cancels nudges', async () => {
  const tx = makeTx();
  await cancelFirstContact(tx, 1, 'wrong number');
  const upd = callWith(tx, 'UPDATE first_contact_state');
  assert.equal(upd.params[0], 'cancelled');
  assert.ok(did(tx, 'UPDATE call_nudges'));
});

test('markNudgeDone marks the nudge done with the resolving attempt id', async () => {
  const tx = makeTx();
  await markNudgeDone(tx, 99, 5);
  const c = callWith(tx, 'UPDATE call_nudges');
  assert.ok(c.sql.includes("status = 'done'"));
  assert.deepEqual(c.params, [5, 99]);
});
