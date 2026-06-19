// Smart Call Log — the call-disposition state machine.
//
// Given the chronological list of prior call outcomes for a lead, decide which
// outcomes are valid for the NEXT attempt. This is the single source of truth;
// the frontend mirrors the same rules in lib/call-log-state.ts (keep them in
// sync) and the backend enforces them so a crafted request can't bypass the UI.
//
// Rules (confirmed with the team — "industry best practice" dispositions):
//   1. Wrong number is a DEAD CONTACT. Once logged, calling is locked — you
//      can't reach an invalid number. Recovery = correct Attempt #1 or fix the
//      phone. (So wrong_number never coexists with a real conversation.)
//   2. Once you've actually REACHED the lead (engaged / replied / call-back /
//      not-interested), "wrong number" is no longer selectable — you provably
//      reached them.
//   3. Otherwise (never reached, no wrong number yet) any outcome is possible.

export const CALL_OUTCOMES = [
  'no_response',
  'wrong_number',
  'not_interested',
  'call_back_requested',
  'engaged',
  'replied',
];

// Outcomes that mean a human was actually reached / a conversation happened.
// (no_response and wrong_number are NOT contact — nobody was reached.)
const REACHED_OUTCOMES = ['engaged', 'replied', 'call_back_requested', 'not_interested'];

/**
 * @param {string[]} priorOutcomes  chronological outcomes of prior CALL attempts
 * @returns {{ locked: boolean, lockReason: string|null, allowed: string[] }}
 */
export function callLogState(priorOutcomes = []) {
  const hasWrongNumber = priorOutcomes.includes('wrong_number');
  const reached = priorOutcomes.some((o) => REACHED_OUTCOMES.includes(o));

  if (hasWrongNumber) {
    return {
      locked: true,
      lockReason:
        'This number was marked “Wrong number”. Correct Attempt #1 or update the lead’s phone number to continue calling.',
      allowed: [],
    };
  }
  if (reached) {
    // Reached the lead at least once → it can't be a wrong number.
    return { locked: false, lockReason: null, allowed: CALL_OUTCOMES.filter((o) => o !== 'wrong_number') };
  }
  // Never reached, no wrong number yet → next dial could be anything.
  return { locked: false, lockReason: null, allowed: [...CALL_OUTCOMES] };
}

/**
 * Validate that a full chronological chain of outcomes is internally legal —
 * each attempt must be an allowed transition from the ones before it. Used when
 * EDITING Attempt #1: we rebuild the chain with the new first outcome and make
 * sure none of the later (immutable) attempts is now contradicted.
 *
 * @param {string[]} outcomesInOrder chronological outcomes (index 0 = Attempt #1)
 * @returns {{ ok: true } | { ok: false, conflictAttempt: number, conflictOutcome: string }}
 */
export function validateChain(outcomesInOrder = []) {
  for (let i = 1; i < outcomesInOrder.length; i++) {
    const { locked, allowed } = callLogState(outcomesInOrder.slice(0, i));
    if (locked || !allowed.includes(outcomesInOrder[i])) {
      return { ok: false, conflictAttempt: i + 1, conflictOutcome: outcomesInOrder[i] };
    }
  }
  return { ok: true };
}
