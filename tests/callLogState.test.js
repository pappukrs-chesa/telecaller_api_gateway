// Pure unit tests for the Smart Call Log state machine (no DB).
// Source: src/utils/callLogState.js
//   callLogState(priorOutcomes) -> { locked, lockReason, allowed }
//   validateChain(outcomesInOrder) -> { ok:true } | { ok:false, conflictAttempt, conflictOutcome }
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  callLogState,
  validateChain,
  CALL_OUTCOMES,
} from '../src/utils/callLogState.js';

// The 6 canonical outcomes the source exports, in order.
const ALL_SIX = [
  'no_response',
  'wrong_number',
  'not_interested',
  'call_back_requested',
  'engaged',
  'replied',
];

// --- callLogState ----------------------------------------------------------

test('empty prior outcomes → not locked, all 6 outcomes allowed', () => {
  const s = callLogState([]);
  assert.equal(s.locked, false);
  assert.equal(s.lockReason, null);
  assert.deepEqual(s.allowed, ALL_SIX);
  // exported constant order matches what we assert against
  assert.deepEqual(CALL_OUTCOMES, ALL_SIX);
});

test('default arg (no prior outcomes passed) → not locked, all 6 allowed', () => {
  const s = callLogState();
  assert.equal(s.locked, false);
  assert.equal(s.lockReason, null);
  assert.deepEqual(s.allowed, ALL_SIX);
});

for (const reached of ['engaged', 'replied', 'call_back_requested', 'not_interested']) {
  test(`after reached outcome '${reached}' → not locked, wrong_number removed from allowed`, () => {
    const s = callLogState([reached]);
    assert.equal(s.locked, false);
    assert.equal(s.lockReason, null);
    // wrong_number is no longer selectable once provably reached
    assert.ok(!s.allowed.includes('wrong_number'), 'wrong_number must be excluded');
    // exactly the 5 non-wrong-number outcomes, in source order
    assert.deepEqual(s.allowed, ALL_SIX.filter((o) => o !== 'wrong_number'));
    assert.equal(s.allowed.length, 5);
  });
}

test("after 'wrong_number' → locked:true, allowed:[], lockReason set", () => {
  const s = callLogState(['wrong_number']);
  assert.equal(s.locked, true);
  assert.deepEqual(s.allowed, []);
  assert.equal(typeof s.lockReason, 'string');
  assert.ok(s.lockReason.length > 0, 'lockReason must be a non-empty string');
  assert.match(s.lockReason, /Wrong number/);
});

test('wrong_number takes precedence even if a reached outcome is also present', () => {
  // hasWrongNumber is checked before reached → still locked
  const s = callLogState(['engaged', 'wrong_number']);
  assert.equal(s.locked, true);
  assert.deepEqual(s.allowed, []);
  assert.equal(typeof s.lockReason, 'string');
});

test("no_response (never reached, no wrong number) → still all 6 allowed", () => {
  const s = callLogState(['no_response']);
  assert.equal(s.locked, false);
  assert.equal(s.lockReason, null);
  assert.deepEqual(s.allowed, ALL_SIX);
});

// --- validateChain ---------------------------------------------------------

test("['no_response','engaged'] → ok:true", () => {
  assert.deepEqual(validateChain(['no_response', 'engaged']), { ok: true });
});

test("['wrong_number','engaged'] → not ok, conflictAttempt 2 (calling locked after wrong_number)", () => {
  const r = validateChain(['wrong_number', 'engaged']);
  assert.equal(r.ok, false);
  assert.equal(r.conflictAttempt, 2);
  assert.equal(r.conflictOutcome, 'engaged');
});

test("['engaged','wrong_number'] → not ok (reached, so wrong_number not allowed)", () => {
  const r = validateChain(['engaged', 'wrong_number']);
  assert.equal(r.ok, false);
  assert.equal(r.conflictAttempt, 2);
  assert.equal(r.conflictOutcome, 'wrong_number');
});

test('a legal multi-step chain → { ok:true }', () => {
  // never reached, no wrong number until the reached step; each transition allowed
  assert.deepEqual(
    validateChain(['no_response', 'no_response', 'call_back_requested', 'engaged', 'replied']),
    { ok: true },
  );
});

test('empty chain and single-element chain → ok:true (no transitions to check)', () => {
  assert.deepEqual(validateChain([]), { ok: true });
  assert.deepEqual(validateChain(['wrong_number']), { ok: true });
  assert.deepEqual(validateChain(['engaged']), { ok: true });
});

test('chain that dials after a wrong_number anywhere → not ok at that point', () => {
  const r = validateChain(['no_response', 'wrong_number', 'no_response']);
  assert.equal(r.ok, false);
  assert.equal(r.conflictAttempt, 3); // index 2 -> attempt 3
  assert.equal(r.conflictOutcome, 'no_response');
});
