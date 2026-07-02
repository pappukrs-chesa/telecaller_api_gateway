// Unit tests for the outcome dispatcher (P8.2). Pure logic — no DB: `tx.query`
// is stubbed to return a canned lead row for the FOR UPDATE select and record
// every other statement so we can assert the routing decision.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { routeOutcome } from '../src/apis/telecaller/controllers/routeOutcome.js';
import { enterDripForLead } from '../src/apis/telecaller/controllers/drip.js';

const makeTx = (leadRow, { fc = [], nudge = [] } = {}) => {
  const calls = [];
  return {
    calls,
    query: async (sql) => {
      const flat = sql.replace(/\s+/g, ' ').trim();
      calls.push(flat);
      if (/FROM first_contact_state/i.test(flat)) return fc;       // active campaign rows (default: none)
      if (/FROM call_nudges/i.test(flat)) return nudge;            // pending nudge rows
      if (/FROM lead_extensions .*FOR UPDATE/i.test(flat)) return [leadRow];
      return {};
    },
  };
};
const did = (tx, substr) => tx.calls.some((s) => s.includes(substr));
const lead = (over = {}) => ({ timeline: '1_month', callback_at: null, callback_retry_count: 0, ...over });

// ── Engaged ───────────────────────────────────────────────────────────────
test('engaged + not ready → drip on the timeline bucket', async () => {
  const tx = makeTx(lead({ timeline: '3_months' }));
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'engaged', readyNow: false });
  assert.equal(r.route, 'drip');
  assert.equal(r.track, '3_month');
  assert.equal(r.originOutcome, 'engaged_not_ready');
  assert.ok(did(tx, 'INSERT INTO drip_sequence_state'));
});

test('engaged + ready now → meeting (no drip)', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'engaged', readyNow: true });
  assert.equal(r.route, 'meeting_pending');
  assert.ok(!did(tx, 'INSERT INTO drip_sequence_state'));
});

test('engaged + not ready + no timeline → throws NO_TIMELINE', async () => {
  const tx = makeTx(lead({ timeline: null }));
  await assert.rejects(
    routeOutcome(tx, { oppId: 1, outcome: 'engaged', readyNow: false }),
    (e) => e.code === 'NO_TIMELINE',
  );
});

test('engaged clears a pending callback (connected callback, Amendment Gap 1)', async () => {
  const tx = makeTx(lead({ callback_at: '2026-06-21 18:30:00', callback_retry_count: 1 }));
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'engaged', readyNow: true });
  assert.equal(r.route, 'meeting_pending');
  assert.ok(did(tx, 'callback_at = NULL'));
});

// ── Not Interested (3-way split) ────────────────────────────────────────────
test('not_interested genuine_no → archived', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'not_interested', notInterestedReason: 'genuine_no' });
  assert.equal(r.route, 'archived');
  assert.ok(did(tx, "stage = 'archived'"));
});

test('not_interested timing_budget → 6-month nurture funnel + requalify flag', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'not_interested', notInterestedReason: 'timing_budget' });
  // Amendment 2 (Theme 4): timing/budget lands in the 6-month nurture funnel AND is
  // flagged for re-qualification (route renamed 'six_month_funnel'; test was stale).
  assert.equal(r.route, 'six_month_funnel');
  assert.ok(did(tx, 'reactivation_flag = TRUE'));
});

test('not_interested already_purchased → 24-month long-cycle drip', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'not_interested', notInterestedReason: 'already_purchased' });
  assert.equal(r.route, 'drip');
  assert.equal(r.track, '24_month');
  assert.ok(did(tx, 'INSERT INTO drip_sequence_state'));   // enters the real drip, not a passive park
  assert.ok(did(tx, "stage = 'six_month_funnel'"));
});

test('not_interested missing reason → throws REASON_REQUIRED', async () => {
  const tx = makeTx(lead());
  await assert.rejects(
    routeOutcome(tx, { oppId: 1, outcome: 'not_interested', notInterestedReason: null }),
    (e) => e.code === 'REASON_REQUIRED',
  );
});

// ── Call Back ───────────────────────────────────────────────────────────────
test('call_back_requested → schedules callback, resets counter', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'call_back_requested', callbackAt: '2026-06-25 18:30:00' });
  assert.equal(r.route, 'callback_scheduled');
  assert.equal(r.callbackAt, '2026-06-25 18:30:00');
  assert.ok(did(tx, 'callback_retry_count = 0'));
});

test('call_back_requested without a time → uses a default IST slot', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'call_back_requested' });
  assert.equal(r.route, 'callback_scheduled');
  assert.match(r.callbackAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

// ── No Response (normal + callback no-answer) ───────────────────────────────
test('no_response normal, attempt 4 → archived', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'no_response', attemptNumber: 4 });
  assert.equal(r.route, 'archived');
});

test('no_response normal, attempt 2 → retry', async () => {
  const tx = makeTx(lead());
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'no_response', attemptNumber: 2 });
  assert.equal(r.route, 'retry');
});

test('callback no-answer, count 0 → callback_retry (tries 1), no drip', async () => {
  const tx = makeTx(lead({ callback_at: '2026-06-21 18:30:00', callback_retry_count: 0 }));
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'no_response', attemptNumber: 2 });
  assert.equal(r.route, 'callback_retry');
  assert.equal(r.tries, 1);
  assert.ok(!did(tx, 'INSERT INTO drip_sequence_state'));
});

test('callback no-answer exhausted (count 1) → drip callback_exhausted + clears callback', async () => {
  const tx = makeTx(lead({ timeline: '6_plus_months', callback_at: '2026-06-21 18:30:00', callback_retry_count: 1 }));
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'no_response', attemptNumber: 3 });
  assert.equal(r.route, 'drip');
  assert.equal(r.track, '6_plus_month');
  assert.equal(r.originOutcome, 'callback_exhausted');
  assert.ok(did(tx, 'INSERT INTO drip_sequence_state'));
  assert.ok(did(tx, 'callback_at = NULL'));
});

// ── Wrong number / Replied ──────────────────────────────────────────────────
test('wrong_number → wrong_number; replied → noop', async () => {
  const t1 = makeTx(lead());
  assert.equal((await routeOutcome(t1, { oppId: 1, outcome: 'wrong_number' })).route, 'wrong_number');
  const t2 = makeTx(lead());
  assert.equal((await routeOutcome(t2, { oppId: 1, outcome: 'replied' })).route, 'noop');
});

// ── First-contact completion (P2.5/P2.6/P2.7) ───────────────────────────────
test('first-contact no_response (used 0) → retry, marks nudge done, counts attempt', async () => {
  const tx = makeTx(lead(), { fc: [{ call_attempts_used: 0 }], nudge: [{ id: 99 }] });
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'no_response', attemptNumber: 1, attemptId: 5 });
  assert.equal(r.route, 'first_contact_retry');
  assert.equal(r.callAttemptsUsed, 1);
  assert.ok(did(tx, "status = 'done'"));                               // nudge completed
  assert.ok(did(tx, 'UPDATE first_contact_state SET call_attempts_used'));
});

test('first-contact no_response (used 3) → 4th attempt exhausts → archived', async () => {
  const tx = makeTx(lead(), { fc: [{ call_attempts_used: 3 }], nudge: [{ id: 99 }] });
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'no_response', attemptNumber: 4, attemptId: 6 });
  assert.equal(r.route, 'archived');
  assert.equal(r.reason, 'first_contact_exhausted');
  assert.ok(did(tx, "stage = 'archived'"));
});

test('first-contact engaged (reached) → ends campaign + routes drip', async () => {
  const tx = makeTx(lead({ timeline: '3_months' }), { fc: [{ call_attempts_used: 1 }], nudge: [{ id: 99 }] });
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'engaged', readyNow: false, attemptId: 7 });
  assert.equal(r.route, 'drip');
  assert.ok(did(tx, 'UPDATE first_contact_state'));   // reachFirstContact
  assert.ok(did(tx, 'INSERT INTO drip_sequence_state'));
});

test('first-contact wrong_number → cancels campaign + wrong_number route', async () => {
  const tx = makeTx(lead(), { fc: [{ call_attempts_used: 1 }], nudge: [{ id: 99 }] });
  const r = await routeOutcome(tx, { oppId: 1, outcome: 'wrong_number', attemptId: 8 });
  assert.equal(r.route, 'wrong_number');
  assert.ok(did(tx, 'UPDATE first_contact_state'));   // cancelFirstContact
});

// ── enterDripForLead directly ───────────────────────────────────────────────
test('enterDripForLead rejects an invalid track', async () => {
  const tx = makeTx({});
  await assert.rejects(enterDripForLead(tx, 1, 'bogus', 'engaged_not_ready'), (e) => e.code === 'INVALID_TRACK');
});

test('enterDripForLead snapshots history, inserts state + sets first_call_route', async () => {
  const tx = makeTx({});
  await enterDripForLead(tx, 1, '1_month', 'callback_exhausted');
  assert.ok(did(tx, 'INSERT INTO drip_sequence_history'));   // P3.5 re-entry snapshot
  assert.ok(did(tx, 'INSERT INTO drip_sequence_state'));
  assert.ok(did(tx, "first_call_route = 'drip_info'"));
});
