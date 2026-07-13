export const STOP_KEYWORDS = new Set([
  'stop', 'unsubscribe', 'cancel', 'optout', 'opt out', 'opt-out',
  'stop promotions', 'no more messages', 'remove me',
]);

const ZOOM_KEYWORDS = [
  'zoom', 'online', 'video', 'virtual', 'reschedul', 'change', 'changed',
  'different', 'update my', 'new number', 'new address', 'new phone', 'new email',
  'wrong details', 'wrong number',
];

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
