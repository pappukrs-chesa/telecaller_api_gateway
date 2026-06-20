// Integration: WhatsApp inbound webhook (handleInboundMessage) against the real DB.
// Each case seeds an outbound whatsapp_messages row (so the phone/context fallback
// resolves the oppId), builds a Meta-shaped inbound message, calls the exported
// handler, then asserts the durable whatsapp_inbound side-effect + lead opt-out.
//
// Routing side-effects (P4.4/5/6) are gated by WHATSAPP_INBOUND_ROUTING (left off),
// so we only assert the always-on persistence + STOP opt-out. Assigned id range:
// 992300-992319. We deliberately keep WHATSAPP_INBOUND_ROUTING unset.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { handleInboundMessage } from '../../src/apis/telecaller/controllers/webhooks.js';
import { pool, q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

// Ensure the gated routing stays OFF for this suite (STOP opt-out is always applied).
delete process.env.WHATSAPP_INBOUND_ROUTING;

const MEETING_ID = 992300;
const STOP_ID = 992301;
const DEDUP_ID = 992302;
const IDS = [MEETING_ID, STOP_ID, DEDUP_ID];

// Phones in-range (deterministic per case) so parallel suites never collide.
const MEETING_PHONE = '919200000300';
const STOP_PHONE = '919200000301';
const DEDUP_PHONE = '919200000302';
const UNMATCHED_PHONE = '919200009999'; // maps to no outbound

// wa_message_id values we create — used for explicit cleanup (the unmatched inbound
// has opportunity_doc_entry NULL, so cleanupLeads(IDS) can't reach it).
const WA_IDS = [
  'wamid.test.992300.meeting',
  'wamid.test.992301.stop',
  'wamid.test.992302.dedup',
  'wamid.test.992319.unmatched',
];

// Seed an outbound whatsapp_messages row so the phone-fallback resolves oppId.
// message_type ENUM is ('recovery','drip','manual') per migration 005.
const seedOutbound = (oppId, phone, waMsgId, messageType = 'drip') =>
  q(
    `INSERT INTO whatsapp_messages
       (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [oppId, phone, 'chesa_test_v1', messageType, waMsgId, JSON.stringify({ test: true })],
  );

const inboundRows = (waId) =>
  q('SELECT * FROM whatsapp_inbound WHERE wa_message_id = ?', [waId]);

const leadCol = async (id, col) =>
  (await q(`SELECT ${col} AS v FROM lead_extensions WHERE opportunity_doc_entry = ?`, [id]))[0]?.v;

before(async () => {
  // Clean any stray inbound rows from a prior aborted run (by our wa_message_ids).
  for (const w of WA_IDS) {
    await q('DELETE FROM whatsapp_inbound WHERE wa_message_id = ?', [w]).catch(() => {});
  }
});

after(async () => {
  for (const w of WA_IDS) {
    await q('DELETE FROM whatsapp_inbound WHERE wa_message_id = ?', [w]).catch(() => {});
  }
  await q('DELETE FROM whatsapp_inbound WHERE from_phone = ?', [UNMATCHED_PHONE]).catch(() => {});
  await cleanupLeads(IDS);
  await closeAll();
});

test('meeting-classified inbound persists with intent=meeting, matched=1, right oppId', async () => {
  await seedLead(MEETING_ID, { stage: 'new' });
  await seedOutbound(MEETING_ID, MEETING_PHONE, 'wamid.out.992300', 'drip');

  // Body containing a MEETING keyword ("demo"/"meet") → classifier returns 'meeting'.
  await handleInboundMessage(pool, {
    from: MEETING_PHONE,
    id: 'wamid.test.992300.meeting',
    text: { body: 'Yes I would like to meet for a demo' },
  });

  const rows = await inboundRows('wamid.test.992300.meeting');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].intent, 'meeting');
  assert.equal(rows[0].matched, 1);
  assert.equal(rows[0].opportunity_doc_entry, MEETING_ID);
  assert.equal(rows[0].from_phone, MEETING_PHONE);
});

test('STOP inbound opts the lead out (whatsapp_opted_out truthy + archive_reason/dormant set)', async () => {
  await seedLead(STOP_ID, { stage: 'new', whatsapp_opted_out: 0 });
  await seedOutbound(STOP_ID, STOP_PHONE, 'wamid.out.992301', 'recovery');

  await handleInboundMessage(pool, {
    from: STOP_PHONE,
    id: 'wamid.test.992301.stop',
    text: { body: 'stop' },
  });

  // The inbound itself is persisted with intent='stop', matched=1.
  const rows = await inboundRows('wamid.test.992301.stop');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].intent, 'stop');
  assert.equal(rows[0].matched, 1);

  // applyStopOptOut (always-on) — opt-out flag truthy, archive_reason + dormant set.
  // NOTE: applyStopOptOut does NOT touch lead_extensions.stage; the archive is
  // reflected via archive_reason + dormant_since (see webhooks.js applyStopOptOut).
  assert.ok(await leadCol(STOP_ID, 'whatsapp_opted_out'));
  assert.notEqual(await leadCol(STOP_ID, 'whatsapp_opted_out_at'), null);
  assert.equal(await leadCol(STOP_ID, 'archive_reason'), 'Opted out of WhatsApp (STOP)');
  assert.notEqual(await leadCol(STOP_ID, 'dormant_since'), null);
});

test('redelivery dedup: same message.id twice inserts only ONE whatsapp_inbound row', async () => {
  await seedLead(DEDUP_ID, { stage: 'new' });
  await seedOutbound(DEDUP_ID, DEDUP_PHONE, 'wamid.out.992302', 'drip');

  const msg = {
    from: DEDUP_PHONE,
    id: 'wamid.test.992302.dedup',
    text: { body: 'hello there' }, // 'vague' — intent value is irrelevant to the dedup
  };

  await handleInboundMessage(pool, msg);
  // Meta redelivery — identical wa_message_id. The ER_DUP_ENTRY early-return must
  // prevent a second insert.
  await handleInboundMessage(pool, msg);

  const rows = await inboundRows('wamid.test.992302.dedup');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].opportunity_doc_entry, DEDUP_ID);
});

test('unmatched inbound (no outbound, unknown phone) persists with matched=0 + oppId NULL', async () => {
  // No seedLead / no outbound for UNMATCHED_PHONE — nothing resolves the oppId.
  await handleInboundMessage(pool, {
    from: UNMATCHED_PHONE,
    id: 'wamid.test.992319.unmatched',
    text: { body: 'random text with no keywords' },
  });

  const rows = await inboundRows('wamid.test.992319.unmatched');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].matched, 0);
  assert.equal(rows[0].opportunity_doc_entry, null);
  assert.equal(rows[0].from_phone, UNMATCHED_PHONE);
});
