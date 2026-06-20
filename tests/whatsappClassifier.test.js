// Unit tests for the WhatsApp inbound classifier (P4.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { classifyInbound } from '../src/apis/telecaller/controllers/whatsappClassifier.js';

test('stop keywords → stop', () => {
  for (const s of ['STOP', ' Unsubscribe ', 'stop promotions', 'remove me']) {
    assert.equal(classifyInbound(s), 'stop', s);
  }
});

test('meeting intents → meeting', () => {
  for (const s of ['I want to meet', 'can you visit us', 'book a demo', 'I am interested, when can you come']) {
    assert.equal(classifyInbound(s), 'meeting', s);
  }
});

test('changed-details / zoom → zoom', () => {
  for (const s of ['can we do a zoom call', "let's do it online", 'I changed my number', 'please update my address', 'reschedule please']) {
    assert.equal(classifyInbound(s), 'zoom', s);
  }
});

test('zoom precedence over meeting (change a meeting → zoom)', () => {
  assert.equal(classifyInbound('I want to change my meeting to zoom'), 'zoom');
});

test('unclear / empty → vague', () => {
  for (const s of ['ok', 'hmm', 'yes', '', '👍', '???']) {
    assert.equal(classifyInbound(s), 'vague', JSON.stringify(s));
  }
});
