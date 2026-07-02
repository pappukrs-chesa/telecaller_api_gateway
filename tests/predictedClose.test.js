// Unit tests for the predicted-close precedence helper. Pure — `run` is stubbed to record
// the SQL + params and return a canned OkPacket, so we assert the precedence WHERE clause
// and the guard behaviour without a DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writePredictedClose, CLOSE_SOURCE_RANK } from '../src/utils/predictedClose.js';

const makeRun = (affectedRows = 1) => {
  const calls = [];
  const run = async (sql, params) => {
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    return { affectedRows };
  };
  run.calls = calls;
  return run;
};

test('ranking is drip_confirmed > manual > auto_track', () => {
  assert.ok(CLOSE_SOURCE_RANK.drip_confirmed > CLOSE_SOURCE_RANK.manual);
  assert.ok(CLOSE_SOURCE_RANK.manual > CLOSE_SOURCE_RANK.auto_track);
});

test('auto_track can only overwrite an auto_track/NULL stored source', async () => {
  const run = makeRun();
  const { wrote } = await writePredictedClose(run, 42, '2027-01-01', 'auto_track');
  assert.equal(wrote, true);
  const { sql, params } = run.calls[0];
  assert.match(sql, /predicted_close_source IN \('auto_track'\)/);
  assert.match(sql, /predicted_close_source IS NULL OR/);
  assert.deepEqual(params, ['2027-01-01', 'auto_track', 42]);
  assert.doesNotMatch(sql, /confirmed_at = NOW\(\)/); // auto_track never stamps confirmed_at
});

test('manual can overwrite auto_track + manual (not drip_confirmed)', async () => {
  const run = makeRun();
  await writePredictedClose(run, 42, '2027-01-01', 'manual');
  assert.match(run.calls[0].sql, /predicted_close_source IN \('auto_track', 'manual'\)/);
  assert.doesNotMatch(run.calls[0].sql, /confirmed_at = NOW\(\)/);
});

test('drip_confirmed overwrites everything and stamps confirmed_at', async () => {
  const run = makeRun();
  await writePredictedClose(run, 42, '2027-01-01', 'drip_confirmed');
  assert.match(run.calls[0].sql, /predicted_close_source IN \('auto_track', 'manual', 'drip_confirmed'\)/);
  assert.match(run.calls[0].sql, /predicted_close_confirmed_at = NOW\(\)/);
});

test('wrote=false (no query) on an invalid date or unknown source', async () => {
  const run = makeRun();
  assert.equal((await writePredictedClose(run, 1, 'not-a-date', 'manual')).wrote, false);
  assert.equal((await writePredictedClose(run, 1, '2027-01-01', 'bogus')).wrote, false);
  assert.equal((await writePredictedClose(run, 1, null, 'auto_track')).wrote, false);
  assert.equal(run.calls.length, 0, 'no UPDATE should run for invalid input');
});

test('wrote=false when the precedence guard matched 0 rows', async () => {
  const run = makeRun(0); // stored source outranks this write
  assert.equal((await writePredictedClose(run, 1, '2027-01-01', 'auto_track')).wrote, false);
  assert.equal(run.calls.length, 1, 'the UPDATE still ran; it just matched nothing');
});
