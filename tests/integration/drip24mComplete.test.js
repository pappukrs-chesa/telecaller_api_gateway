// Integration (DRY-RUN): the 24-month "already purchased" long-cycle drip is unlike the
// other tracks at COMPLETION. When 1/3/6-month tracks finish, the engine parks the lead
// dormant. When the 24_month track finishes, the replacement window has arrived, so the
// engine RE-OPENS the lead (stage='new', clears dormant/reactivate_by) and re-seeds FIRST
// CONTACT (flowchart: already-purchased → 24-month re-touch → FIRST CONTACT), gated by
// FIRST_CONTACT_AUTOMATION. This proves that hand-off against the real DB.
//
// The final 24_month touch (index 15) is a 'call' anchor, so the engine drops a drip-anchor
// call_nudge (no WhatsApp) then completes the track. We set BOTH env flags BEFORE importing
// the processor (each is read once at module load): WHATSAPP_DRY_RUN so nothing leaves the
// box, and FIRST_CONTACT_AUTOMATION so the term re-seed actually runs. Assigned id: 992230.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

process.env.WHATSAPP_DRY_RUN = 'true';
process.env.FIRST_CONTACT_AUTOMATION = 'true';

const ID = 992230;
const TRACK = '24_month';
// 24_month cadence (drip.js): 16 touches, indices 0..15; index 15 (final) is the re-open call.
const FINAL_INDEX = 15;

let processDripMessages;

const seedActiveDripDue = (oppId, index) =>
  q(
    `INSERT INTO drip_sequence_state
       (opportunity_doc_entry, track, origin_outcome, current_message_index,
        send_attempts, next_message_at, status)
     VALUES (?, ?, 'already_purchased', ?, 0, DATE_SUB(NOW(), INTERVAL 1 HOUR), 'active')`,
    [oppId, TRACK, index],
  );

const dripRow = async (oppId) =>
  (await q(`SELECT current_message_index AS idx, status FROM drip_sequence_state WHERE opportunity_doc_entry = ?`, [oppId]))[0];
const leadCol = async (oppId, col) =>
  (await q(`SELECT ${col} AS v FROM lead_extensions WHERE opportunity_doc_entry = ?`, [oppId]))[0]?.v;
const fcRow = async (oppId) =>
  (await q(`SELECT status FROM first_contact_state WHERE opportunity_doc_entry = ?`, [oppId]))[0];
const anchorCount = async (oppId) =>
  (await q(`SELECT COUNT(*) AS n FROM call_nudges WHERE opportunity_doc_entry = ? AND reason = 'drip_anchor'`, [oppId]))[0].n;

before(async () => {
  processDripMessages = (await import('../../src/queues/processors/dripEngine.processor.js')).default;
  // Actively-nurtured long-cycle lead: NOT dormant, non-terminal stage, not opted out.
  await seedLead(ID, {
    stage: 'six_month_funnel',
    phone: '9108330024',
    whatsapp_number: '9108330024',
    equipment_interest: 'dental chair',
    whatsapp_opted_out: 0,
  });
  await seedActiveDripDue(ID, FINAL_INDEX);
  await processDripMessages({});
});

after(async () => { await cleanupLeads([ID]); await closeAll(); });

test('final 24_month touch completes the track (exited_completed)', async () => {
  const row = await dripRow(ID);
  assert.equal(row.status, 'exited_completed');
  assert.equal(row.idx, FINAL_INDEX + 1, 'index advances to length on completion');
});

test('completion RE-OPENS the lead instead of parking it dormant', async () => {
  assert.equal(await leadCol(ID, 'stage'), 'new', 'stage reset to new for re-acquisition');
  assert.equal(await leadCol(ID, 'dormant_since'), null, 'NOT parked dormant (unlike other tracks)');
  assert.equal(await leadCol(ID, 'reactivate_by'), null, 'no re-touch park date');
});

test('completion re-seeds FIRST CONTACT (gated by FIRST_CONTACT_AUTOMATION)', async () => {
  const fc = await fcRow(ID);
  assert.ok(fc, 'a first_contact_state row exists');
  assert.equal(fc.status, 'active', 'first contact re-seeded active');
});

test('the final call touch dropped a drip-anchor call nudge', async () => {
  assert.ok((await anchorCount(ID)) >= 1, 'a drip_anchor call_nudge was created for the re-open call');
});
