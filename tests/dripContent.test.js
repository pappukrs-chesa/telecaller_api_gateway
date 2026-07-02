// Unit tests for the per-touch drip content plan (P3.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DRIP_CONTENT } from '../src/apis/telecaller/controllers/dripContent.js';
import { TRACK_CADENCE_DAYS } from '../src/apis/telecaller/controllers/drip.js';

test('DRIP_CONTENT is index-aligned to each cadence', () => {
  for (const track of Object.keys(TRACK_CADENCE_DAYS)) {
    assert.equal(DRIP_CONTENT[track].length, TRACK_CADENCE_DAYS[track].length, track);
  }
});

test('channel mix: 1m=4 calls, 3m=4 calls, 6m=2 calls, 24m=4 calls', () => {
  const calls = (t) => DRIP_CONTENT[t].filter((x) => x.channel === 'call').length;
  assert.equal(calls('1_month'), 4);
  assert.equal(calls('3_month'), 4);
  assert.equal(calls('6_plus_month'), 2);
  assert.equal(calls('24_month'), 4); // satisfaction, mid-cycle, replacement warm-up, re-open
});

test('24-month track ends on a call anchor (the replacement re-open → First Contact)', () => {
  const last = DRIP_CONTENT['24_month'].at(-1);
  assert.equal(last.channel, 'call');
  assert.match(last.label, /re-open/i);
});

test('whatsapp touches carry a template; call touches carry a slot', () => {
  for (const touches of Object.values(DRIP_CONTENT)) {
    for (const t of touches) {
      if (t.channel === 'whatsapp') assert.ok(t.template, 'whatsapp touch needs a template');
      else { assert.equal(t.channel, 'call'); assert.ok(t.slot, 'call touch needs a slot'); }
    }
  }
});
