// Pure unit tests for the IST clock helper (DS.5). NO DB.
// Run: node --test --test-force-exit tests/istClock.test.js
//
// All inputs are FIXED ISO strings so the assertions are deterministic regardless
// of the host clock/timezone. Where a test depends on a date being a Sunday or a
// weekday, we VERIFY that with toIST(...).day() inside the test instead of trusting
// a belief about the calendar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IST_OFFSET_MINUTES,
  SLOTS,
  HOLIDAYS,
  toIST,
  isSunday,
  isHoliday,
  isWorkingDay,
  atSlot,
  nextBusinessDay,
  nextWorkingSlot,
  alternateSlot,
} from '../src/utils/istClock.js';

// A known Sunday and a known weekday in IST (verified below, not assumed).
const SUNDAY = '2026-06-21T08:00:00Z';   // expected Sun 13:30 IST
const MONDAY = '2026-06-22T08:00:00Z';   // expected Mon 13:30 IST

test('IST_OFFSET_MINUTES is 330 (+05:30, fixed)', () => {
  assert.equal(IST_OFFSET_MINUTES, 330);
});

test('SLOTS holds the four named routing slots', () => {
  assert.deepEqual(SLOTS, {
    morningCall: '11:00',
    eveningCall: '18:30',
    morningCreative: '09:30',
    afternoonCreative: '15:00',
  });
});

test('HOLIDAYS holds the fixed national holidays; isHoliday matches them only', () => {
  // P9.2 — HOLIDAYS is seeded with India's 3 fixed-date national holidays (2026-2027).
  assert.ok(HOLIDAYS instanceof Set);
  assert.ok(HOLIDAYS.has('2026-01-26')); // Republic Day
  assert.ok(HOLIDAYS.has('2026-08-15')); // Independence Day
  assert.ok(HOLIDAYS.has('2026-10-02')); // Gandhi Jayanti
  assert.equal(isHoliday('2026-08-15T06:00:00Z'), true); // 11:30 IST on Independence Day
  assert.equal(isHoliday(MONDAY), false);                // ordinary Monday
  assert.equal(isHoliday('2026-07-01T00:00:00Z'), false);
});

test('toIST pins the moment to +05:30', () => {
  const m = toIST(MONDAY);
  assert.equal(m.utcOffset(), 330);
  // 08:00Z + 05:30 = 13:30 IST
  assert.equal(m.format('HH:mm'), '13:30');
  assert.equal(m.format('Z'), '+05:30');
});

test('our fixed dates really are a Sunday and a weekday (verified via toIST)', () => {
  assert.equal(toIST(SUNDAY).day(), 0, 'SUNDAY must be day 0');
  assert.notEqual(toIST(MONDAY).day(), 0, 'MONDAY must not be a Sunday');
});

test('isSunday / isWorkingDay agree with the verified weekday', () => {
  assert.equal(isSunday(SUNDAY), true);
  assert.equal(isSunday(MONDAY), false);
  // No holidays configured, so working-day == not-Sunday.
  assert.equal(isWorkingDay(SUNDAY), false);
  assert.equal(isWorkingDay(MONDAY), true);
});

test('atSlot sets the given HH:mm (and zeroes seconds/ms) without mutating input weekday', () => {
  const m = atSlot(MONDAY, '11:00');
  assert.equal(m.format('HH:mm'), '11:00');
  assert.equal(m.seconds(), 0);
  assert.equal(m.milliseconds(), 0);
  // Still the same IST calendar day / weekday.
  assert.equal(m.format('YYYY-MM-DD'), toIST(MONDAY).format('YYYY-MM-DD'));
  // A different slot.
  assert.equal(atSlot(MONDAY, '18:30').format('HH:mm'), '18:30');
  assert.equal(atSlot(MONDAY, SLOTS.morningCreative).format('HH:mm'), '09:30');
});

test('nextBusinessDay is always a working day, never Sunday, and strictly after input', () => {
  // From a Saturday-or-any weekday, the next day landing rule must skip Sunday.
  for (const input of [SUNDAY, MONDAY, '2026-06-20T08:00:00Z' /* Sat */, '2026-06-19T08:00:00Z' /* Fri */]) {
    const ref = toIST(input);
    const nbd = nextBusinessDay(input);
    assert.equal(isWorkingDay(nbd), true, `nextBusinessDay(${input}) must be a working day`);
    assert.notEqual(nbd.day(), 0, `nextBusinessDay(${input}) must not be Sunday`);
    assert.ok(nbd.isAfter(ref), `nextBusinessDay(${input}) must be strictly after input`);
    // Preserves time-of-day.
    assert.equal(nbd.format('HH:mm'), ref.format('HH:mm'));
  }
});

test('nextBusinessDay from a Saturday skips Sunday to Monday', () => {
  const sat = '2026-06-20T08:00:00Z';
  assert.notEqual(toIST(sat).day(), 0); // it's a Saturday, not Sunday
  const nbd = nextBusinessDay(sat);
  assert.equal(nbd.day(), 1, 'should land on Monday, skipping Sunday');
});

test('nextWorkingSlot is strictly after `from`, on a working day, at the right HH:mm', () => {
  // `from` BEFORE the slot on a working day -> same day, that slot.
  const earlyMon = '2026-06-22T03:00:00Z'; // 08:30 IST Monday, before 11:00
  const ref = toIST(earlyMon);
  const s = nextWorkingSlot(earlyMon, SLOTS.morningCall);
  assert.ok(s.isAfter(ref), 'must be strictly after from');
  assert.equal(isWorkingDay(s), true);
  assert.equal(s.format('HH:mm'), '11:00');
  assert.equal(s.format('YYYY-MM-DD'), ref.format('YYYY-MM-DD'), 'same working day when slot still ahead');
});

test('nextWorkingSlot rolls a PAST time forward to the next working day', () => {
  // 13:30 IST Monday is AFTER 11:00 -> must roll to the next working day's 11:00.
  const lateMon = MONDAY; // 13:30 IST Monday
  const ref = toIST(lateMon);
  assert.ok(ref.format('HH:mm') > '11:00', 'precondition: from is past the slot');
  const s = nextWorkingSlot(lateMon, SLOTS.morningCall);
  assert.ok(s.isAfter(ref));
  assert.equal(isWorkingDay(s), true);
  assert.equal(s.format('HH:mm'), '11:00');
  assert.ok(s.format('YYYY-MM-DD') > ref.format('YYYY-MM-DD'), 'rolled to a later day');
});

test('nextWorkingSlot rolls a Sunday forward to a working day', () => {
  // Even an early-Sunday-time slot is on Sunday -> not a working day -> roll forward.
  const earlySun = '2026-06-21T01:00:00Z'; // 06:30 IST Sunday, before 11:00
  assert.equal(toIST(earlySun).day(), 0, 'precondition: Sunday');
  const s = nextWorkingSlot(earlySun, SLOTS.morningCall);
  assert.notEqual(s.day(), 0, 'result must not be Sunday');
  assert.equal(isWorkingDay(s), true);
  assert.equal(s.format('HH:mm'), '11:00');
  assert.ok(s.isAfter(toIST(earlySun)));
});

test('alternateSlot toggles morning <-> evening call', () => {
  assert.equal(alternateSlot(SLOTS.morningCall), SLOTS.eveningCall);
  assert.equal(alternateSlot(SLOTS.eveningCall), SLOTS.morningCall);
  // Anything not the morning call (incl. undefined) defaults to the morning call.
  assert.equal(alternateSlot(undefined), SLOTS.morningCall);
  assert.equal(alternateSlot('whatever'), SLOTS.morningCall);
});
