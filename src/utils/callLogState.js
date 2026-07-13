export const CALL_OUTCOMES = [
  'no_response',
  'wrong_number',
  'not_interested',
  'call_back_requested',
  'engaged',
  'replied',
];

const REACHED_OUTCOMES = ['engaged', 'replied', 'call_back_requested', 'not_interested'];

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

    return { locked: false, lockReason: null, allowed: CALL_OUTCOMES.filter((o) => o !== 'wrong_number') };
  }

  return { locked: false, lockReason: null, allowed: [...CALL_OUTCOMES] };
}

export function validateChain(outcomesInOrder = []) {
  for (let i = 1; i < outcomesInOrder.length; i++) {
    const { locked, allowed } = callLogState(outcomesInOrder.slice(0, i));
    if (locked || !allowed.includes(outcomesInOrder[i])) {
      return { ok: false, conflictAttempt: i + 1, conflictOutcome: outcomesInOrder[i] };
    }
  }
  return { ok: true };
}
