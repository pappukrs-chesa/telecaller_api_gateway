import moment from 'moment';

export const IST_OFFSET_MINUTES = 330;

export const SLOTS = {
  morningCall: '11:00',
  eveningCall: '18:30',
  morningCreative: '09:30',
  afternoonCreative: '15:00',
};

const FIXED_NATIONAL_HOLIDAYS = [
  '2026-01-26', '2026-08-15', '2026-10-02',
  '2027-01-26', '2027-08-15', '2027-10-02',
];
const ENV_HOLIDAYS = (process.env.HOLIDAY_DATES || '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));

export const HOLIDAYS = new Set([...FIXED_NATIONAL_HOLIDAYS, ...ENV_HOLIDAYS]);

export const toIST = (input) => moment(input).utcOffset(IST_OFFSET_MINUTES);

export const nowIST = () => toIST(undefined);

export const isSunday = (input) => toIST(input).day() === 0;

export const isHoliday = (input) => HOLIDAYS.has(toIST(input).format('YYYY-MM-DD'));

export const isWorkingDay = (input) => !isSunday(input) && !isHoliday(input);

export const atSlot = (input, hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return toIST(input).hours(h).minutes(m).seconds(0).milliseconds(0);
};

export const nextBusinessDay = (input) => {
  const d = toIST(input).add(1, 'day');
  while (!isWorkingDay(d)) d.add(1, 'day');
  return d;
};

export const nextWorkingSlot = (from, hhmm) => {
  const ref = toIST(from);
  let slot = atSlot(ref, hhmm);
  while (slot.isSameOrBefore(ref) || !isWorkingDay(slot)) {
    slot = atSlot(slot.clone().add(1, 'day'), hhmm);
  }
  return slot;
};

export const alternateSlot = (lastSlot) =>
  lastSlot === SLOTS.morningCall ? SLOTS.eveningCall : SLOTS.morningCall;
