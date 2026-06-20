// IST clock helper (DS.5).
//
// Every scheduled action in the telecaller routing model is expressed in Indian
// Standard Time — fixed call/creative slots, skip-Sunday, alternate-slot, etc.
// Nothing in the codebase pinned a timezone before this, so "11:00 IST" silently
// resolved to the host OS timezone.
//
// India observes NO daylight saving, so IST is a constant UTC+05:30. That lets us
// pin the offset with the already-installed `moment` (via .utcOffset(330)) instead
// of pulling in moment-timezone + its tz database. If India ever adopted DST this
// would need moment-timezone('Asia/Kolkata') — flagged here so it's not a silent trap.

import moment from 'moment';

export const IST_OFFSET_MINUTES = 330; // +05:30, fixed

// Named slots from the routing spec (24h IST).
export const SLOTS = {
  morningCall: '11:00',
  eveningCall: '18:30',
  morningCreative: '09:30',
  afternoonCreative: '15:00',
};

// Public-holiday calendar (P9.2). nextBusinessDay()/nextWorkingSlot() skip these in
// addition to Sundays, so no automated call/creative ever lands on a holiday.
//
// Seeded with India's three NATIONAL fixed-date holidays (same date every year —
// certain) for 2026-2027. Movable festivals (Diwali, Holi, Eid, regional holidays)
// and any company-specific closures vary year to year and MUST be added by ops here
// before each year. Extra dates can also be injected via the HOLIDAY_DATES env var
// (comma-separated 'YYYY-MM-DD') without a code change.
const FIXED_NATIONAL_HOLIDAYS = [
  '2026-01-26', '2026-08-15', '2026-10-02', // Republic Day · Independence Day · Gandhi Jayanti
  '2027-01-26', '2027-08-15', '2027-10-02',
];
const ENV_HOLIDAYS = (process.env.HOLIDAY_DATES || '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));

export const HOLIDAYS = new Set([...FIXED_NATIONAL_HOLIDAYS, ...ENV_HOLIDAYS]);

/** A moment for `input` (default: now) pinned to IST. */
export const toIST = (input) => moment(input).utcOffset(IST_OFFSET_MINUTES);

/** Current moment in IST. */
export const nowIST = () => toIST(undefined);

/** True if the IST date falls on a Sunday. */
export const isSunday = (input) => toIST(input).day() === 0;

/** True if the IST date is a configured public holiday. */
export const isHoliday = (input) => HOLIDAYS.has(toIST(input).format('YYYY-MM-DD'));

/** True if the IST date is a working day (not Sunday, not a holiday). */
export const isWorkingDay = (input) => !isSunday(input) && !isHoliday(input);

/**
 * The IST date of `input` (default: today) at slot `hhmm` ('HH:mm'). Returns a
 * moment; does not mutate the input.
 */
export const atSlot = (input, hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return toIST(input).hours(h).minutes(m).seconds(0).milliseconds(0);
};

/**
 * The next working day after `input` (default: today), skipping Sundays and
 * holidays. Returns a moment at the same time-of-day as `input`.
 */
export const nextBusinessDay = (input) => {
  const d = toIST(input).add(1, 'day');
  while (!isWorkingDay(d)) d.add(1, 'day');
  return d;
};

/**
 * The next occurrence of slot `hhmm` that is strictly in the future of `from`
 * (default: now) AND on a working day. Rolls a past-time or a Sunday/holiday
 * forward to the next working day's slot.
 */
export const nextWorkingSlot = (from, hhmm) => {
  const ref = toIST(from);
  let slot = atSlot(ref, hhmm);
  while (slot.isSameOrBefore(ref) || !isWorkingDay(slot)) {
    slot = atSlot(slot.clone().add(1, 'day'), hhmm);
  }
  return slot;
};

/**
 * Toggle between the morning and evening CALL slots (cadence alternation). Given
 * the last slot used, returns the other one; defaults to the morning call.
 */
export const alternateSlot = (lastSlot) =>
  lastSlot === SLOTS.morningCall ? SLOTS.eveningCall : SLOTS.morningCall;
