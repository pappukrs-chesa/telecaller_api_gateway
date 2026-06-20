// Unit tests for the WhatsApp 24h care-window guard (P4.7).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isWithinCareWindow, CARE_WINDOW_HOURS } from '../src/utils/whatsappClient.js';

test('care window: now → open; >24h ago → closed; null/invalid → closed', () => {
  assert.equal(CARE_WINDOW_HOURS, 24);
  assert.equal(isWithinCareWindow(new Date()), true);
  assert.equal(isWithinCareWindow(new Date(Date.now() - 23 * 3600_000)), true);
  assert.equal(isWithinCareWindow(new Date(Date.now() - 25 * 3600_000)), false);
  assert.equal(isWithinCareWindow(null), false);
  assert.equal(isWithinCareWindow('not-a-date'), false);
});
