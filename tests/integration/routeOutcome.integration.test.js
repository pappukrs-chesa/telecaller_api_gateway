// P8.3 — integration: routeOutcome disposition leaves against the real DB. Each leaf
// seeds a lead, runs the dispatcher inside a real transaction, and asserts BOTH the
// returned route AND the MySQL side-effect (the unit test in tests/routeOutcome.test.js
// asserts the routing logic with a tx stub; this proves the writes actually land). No
// first_contact_state is seeded, so the FC-completion block is skipped (that is P8.7).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '../../src/utils/withTransaction.js';
import { routeOutcome } from '../../src/apis/telecaller/controllers/routeOutcome.js';
import { pool, q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

const ID = 992001;
const run = (ctx) => withTransaction(pool, (tx) => routeOutcome(tx, { oppId: ID, ...ctx }));
const leadCol = async (col) => (await q(`SELECT ${col} AS v FROM lead_extensions WHERE opportunity_doc_entry = ?`, [ID]))[0]?.v;
const dripRows = () => q('SELECT track, status, origin_outcome FROM drip_sequence_state WHERE opportunity_doc_entry = ?', [ID]);

after(async () => { await cleanupLeads([ID]); await closeAll(); });

test('engaged + ready_now → meeting_pending, no drip created', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'engaged', readyNow: true });
  assert.equal(r.route, 'meeting_pending');
  assert.equal((await dripRows()).length, 0);
});

test('engaged + not ready → drip on the timeline track', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'engaged', readyNow: false });
  assert.equal(r.route, 'drip');
  const d = await dripRows();
  assert.equal(d[0].status, 'active');
  assert.equal(d[0].track, '1_month');
  assert.equal(d[0].origin_outcome, 'engaged_not_ready');
});

test('not_interested genuine_no → archived', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'not_interested', notInterestedReason: 'genuine_no' });
  assert.equal(r.route, 'archived');
  assert.equal(await leadCol('stage'), 'archived');
});

test('not_interested timing_budget → 6-month nurture funnel + requalify flag (not archived)', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'not_interested', notInterestedReason: 'timing_budget' });
  // Amendment 2 (Theme 4): route renamed 'six_month_funnel' (test was stale).
  assert.equal(r.route, 'six_month_funnel');
  assert.equal(await leadCol('reactivation_flag'), 1);
  assert.notEqual(await leadCol('stage'), 'archived');
});

test('not_interested already_purchased → 24-month long-cycle drip (active, not parked)', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'not_interested', notInterestedReason: 'already_purchased' });
  assert.equal(r.route, 'drip');
  assert.equal(r.track, '24_month');
  const d = await dripRows();
  assert.equal(d[0].track, '24_month');
  assert.equal(d[0].status, 'active');
  assert.equal(d[0].origin_outcome, 'already_purchased');
  assert.equal(await leadCol('stage'), 'six_month_funnel');
  // Actively nurtured, so NOT parked dormant/reactivate_by (enterDripForLead clears them).
  assert.equal(await leadCol('reactivate_by'), null);
});

test('not_interested without a reason → throws, txn rolls back (stage untouched)', async () => {
  await seedLead(ID, { timeline: '1_month' });
  await assert.rejects(() => run({ outcome: 'not_interested' }), /reason is required/i);
  assert.equal(await leadCol('stage'), 'new');
});

test('call_back_requested → callback scheduled, retry count reset', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'call_back_requested', callbackAt: '2026-07-01 18:30:00' });
  assert.equal(r.route, 'callback_scheduled');
  assert.notEqual(await leadCol('callback_at'), null);
  assert.equal(await leadCol('callback_retry_count'), 0);
});

test('no_response, 4th attempt, no callback → archived', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'no_response', attemptNumber: 4 });
  assert.equal(r.route, 'archived');
  assert.equal(await leadCol('stage'), 'archived');
});

test('no_response, early attempt → retry (no archive)', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'no_response', attemptNumber: 2 });
  assert.equal(r.route, 'retry');
  assert.equal(await leadCol('stage'), 'new');
});

test('wrong_number → recovery clock stamped', async () => {
  await seedLead(ID, { timeline: '1_month' });
  const r = await run({ outcome: 'wrong_number' });
  assert.equal(r.route, 'wrong_number');
  assert.notEqual(await leadCol('wrong_number_at'), null);
});

test('callback no-answer: 1st miss retries, 2nd miss exhausts → drip + clears callback', async () => {
  await seedLead(ID, { timeline: '1_month', callback_at: '2026-07-01 18:30:00', callback_retry_count: 0 });
  let r = await run({ outcome: 'no_response' });
  assert.equal(r.route, 'callback_retry');
  assert.equal(r.tries, 1);
  assert.equal(await leadCol('callback_retry_count'), 1);

  r = await run({ outcome: 'no_response' });
  assert.equal(r.route, 'drip');
  assert.equal((await dripRows())[0].origin_outcome, 'callback_exhausted');
  assert.equal(await leadCol('callback_at'), null);
});
