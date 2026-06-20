// WhatsApp inbound classifier (P4.2). Pure, keyword/rule-based — categorises an
// inbound reply into one of the four intents the flowchart routes on:
//   stop    — opt-out (always honoured)
//   meeting — wants a physical meeting → PHYSICAL MEETING handoff
//   zoom    — changed details / wants Zoom → RE-QUALIFICATION
//   vague   — unclear → bounded re-prompt
// Precedence: stop > zoom > meeting > vague, so "change my zoom meeting" → zoom.

export const STOP_KEYWORDS = new Set([
  'stop', 'unsubscribe', 'cancel', 'optout', 'opt out', 'opt-out',
  'stop promotions', 'no more messages', 'remove me',
]);

// "Changed details / Zoom" — anything signalling a change or an online preference.
const ZOOM_KEYWORDS = [
  'zoom', 'online', 'video', 'virtual', 'reschedul', 'change', 'changed',
  'different', 'update my', 'new number', 'new address', 'new phone', 'new email',
  'wrong details', 'wrong number',
];

// Wants to proceed / meet in person. Bare "yes" is intentionally NOT here — a
// context-free "yes" stays vague and gets a clarifying re-prompt.
const MEETING_KEYWORDS = [
  'meet', 'visit', 'come over', 'demo', 'appointment', 'schedule', 'book a',
  'interested', 'proceed', 'ready to', 'call me', 'in person', 'when can',
];

export const classifyInbound = (text) => {
  const norm = String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!norm) return 'vague';
  if (STOP_KEYWORDS.has(norm)) return 'stop';
  const has = (list) => list.some((k) => norm.includes(k));
  if (has(ZOOM_KEYWORDS)) return 'zoom';
  if (has(MEETING_KEYWORDS)) return 'meeting';
  return 'vague';
};
