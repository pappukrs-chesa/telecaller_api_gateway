// Integration: predicted-close provenance against the real staging DB.
//   • enterDripForLead AUTO-SETS the predicted close from the track (source=auto_track).
//   • writePredictedClose enforces precedence drip_confirmed > manual > auto_track, so a
//     weaker source can never clobber a stronger one.
//   • deriveAutoClose projects a date from the active drip (precise) or the timeline bucket.
// SAP pushes are gated/off in the test env, so nothing leaves the box. Assigned ids: 992240-1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';
import { withTransaction } from '../../src/utils/withTransaction.js';
import { enterDripForLead, deriveAutoClose } from '../../src/apis/telecaller/controllers/drip.js';
import { writePredictedClose } from '../../src/utils/predictedClose.js';

const DRIP_ID = 992240;   // enters a 3-month drip → auto_track, then walk the precedence ladder
const TL_ID = 992241;     // timeline only, no drip → deriveAutoClose falls back to the bucket
const run = (sql, params) => q(sql, params);
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const readClose = async (id) =>
  (await q(
    `SELECT DATE_FORMAT(predicted_closing_date,'%Y-%m-%d') AS date,
            predicted_close_source AS source,
            predicted_close_confirmed_at AS confirmedAt
       FROM lead_extensions WHERE opportunity_doc_entry = ?`,
    [id],
  ))[0];

before(async () => {
  await seedLead(DRIP_ID, { timeline: '3_months' });
  await seedLead(TL_ID, { timeline: '6_plus_months' });
});
after(async () => { await cleanupLeads([DRIP_ID, TL_ID]); await closeAll(); });

test('enterDripForLead auto-SETS the predicted close (source=auto_track)', async () => {
  await withTransaction(pool, (tx) => enterDripForLead(tx, DRIP_ID, '3_month', 'engaged_not_ready'));
  const c = await readClose(DRIP_ID);
  assert.match(c.date, YMD, 'a predicted close was auto-set');
  assert.equal(c.source, 'auto_track');
  assert.equal(c.confirmedAt, null, 'auto_track does not stamp confirmed_at');
});

test('auto_track overwrites auto_track; manual overrides auto_track', async () => {
  const a = await writePredictedClose(run, DRIP_ID, '2099-01-01', 'auto_track');
  assert.equal(a.wrote, true, 'auto over auto is allowed');
  const m = await writePredictedClose(run, DRIP_ID, '2027-05-05', 'manual');
  assert.equal(m.wrote, true);
  const c = await readClose(DRIP_ID);
  assert.equal(c.date, '2027-05-05');
  assert.equal(c.source, 'manual');
});

test('auto_track CANNOT clobber a manual date (precedence guard)', async () => {
  const r = await writePredictedClose(run, DRIP_ID, '2099-12-31', 'auto_track');
  assert.equal(r.wrote, false);
  const c = await readClose(DRIP_ID);
  assert.equal(c.date, '2027-05-05', 'manual date survived the auto re-projection');
  assert.equal(c.source, 'manual');
});

test('drip_confirmed overrides manual and stamps confirmed_at', async () => {
  const r = await writePredictedClose(run, DRIP_ID, '2028-06-06', 'drip_confirmed');
  assert.equal(r.wrote, true);
  const c = await readClose(DRIP_ID);
  assert.equal(c.date, '2028-06-06');
  assert.equal(c.source, 'drip_confirmed');
  assert.notEqual(c.confirmedAt, null, 'confirmed_at stamped on customer confirmation');
});

test('nothing (manual or auto) can clobber a drip_confirmed date', async () => {
  assert.equal((await writePredictedClose(run, DRIP_ID, '2030-01-01', 'manual')).wrote, false);
  assert.equal((await writePredictedClose(run, DRIP_ID, '2031-01-01', 'auto_track')).wrote, false);
  const c = await readClose(DRIP_ID);
  assert.equal(c.date, '2028-06-06', 'customer-confirmed date is locked');
  assert.equal(c.source, 'drip_confirmed');
});

test('deriveAutoClose projects from the active drip (precise)', async () => {
  const date = await deriveAutoClose(run, DRIP_ID); // DRIP_ID has an active 3-month drip
  assert.match(String(date), YMD);
});

test('deriveAutoClose falls back to the timeline bucket when no drip', async () => {
  const date = await deriveAutoClose(run, TL_ID); // timeline 6_plus_months, no drip
  assert.match(String(date), YMD);
});
