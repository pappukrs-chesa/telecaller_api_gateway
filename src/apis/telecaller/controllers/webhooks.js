import crypto from 'crypto';

import { followUpQueue, safeAdd } from '../../../queues/index.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '../../../utils/whatsappClient.js';
import { publishConversation } from '../../../utils/conversationEvents.js';
import { classifyInbound } from './whatsappClassifier.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;

const APP_SECRET = process.env.WHATSAPP_APP_SECRET;

let warnedNoAppSecret = false;
export const verifyWhatsappSignature = (req, res, next) => {
  if (!APP_SECRET) {
    if (!warnedNoAppSecret) {
      warnedNoAppSecret = true;
      console.warn('[whatsapp-webhook] WHATSAPP_APP_SECRET not set — signature check DISABLED (webhook is UNAUTHENTICATED). Expected pre-go-live; set WHATSAPP_APP_SECRET to arm HMAC verification. (logged once per restart)');
    }
    return next();
  }
  const signature = req.get('x-hub-signature-256') || '';
  const raw = req.rawBody;
  if (!raw || !raw.length || !signature.startsWith('sha256=')) {
    console.warn('[whatsapp-webhook] Rejected: missing raw body or X-Hub-Signature-256 header');
    return res.sendStatus(401);
  }
  const expected = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');
  const sig = Buffer.from(signature);
  const exp = Buffer.from(expected);
  if (sig.length !== exp.length || !crypto.timingSafeEqual(sig, exp)) {
    console.warn('[whatsapp-webhook] Rejected: X-Hub-Signature-256 mismatch');
    return res.sendStatus(401);
  }
  return next();
};

const FOLLOW_UP_DAYS = [1, 3, 7, 14];

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const whatsappWebhookVerify = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('[whatsapp-webhook] Verification successful');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
};

export const whatsappWebhookHandler = async (req, res) => {

  res.sendStatus(200);

  try {
    const body = req.body;
    if (body?.object !== 'whatsapp_business_account') return;

    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value = change.value || {};

        const statuses = value.statuses || [];
        for (const status of statuses) {
          await handleStatusUpdate(req.db.telecaller, status);
        }

        const messages = value.messages || [];
        for (const message of messages) {
          await handleInboundMessage(req.db.telecaller, message);
        }
      }
    }
  } catch (err) {

    console.error('[whatsapp-webhook] Processing error:', err.message);
  }
};

async function handleStatusUpdate(pool, status) {
  const { id: messageId, status: newStatus, timestamp } = status;
  if (!messageId || !newStatus) return;

  const statusColumn = {
    sent: 'sent_at',
    delivered: 'delivered_at',
    read: 'read_at',
    failed: null,
  }[newStatus];

  if (statusColumn) {
    const ts = timestamp ? new Date(Number(timestamp) * 1000) : new Date();
    await promiseQuery(
      pool,
      `UPDATE whatsapp_messages SET ${statusColumn} = ? WHERE whatsapp_message_id = ?`,
      [ts, messageId],
    ).catch(err => console.warn('[whatsapp-webhook] Status update failed:', err.message));

    const quotationStatusMap = { delivered: 'delivered', read: 'read' };
    const qStatus = quotationStatusMap[newStatus];
    if (qStatus) {
      await promiseQuery(
        pool,
        `UPDATE quotations SET status = ?, ${statusColumn} = ? WHERE wa_message_id = ? AND status != 'accepted' AND status != 'rejected'`,
        [qStatus, ts, messageId],
      ).catch(err => console.warn('[whatsapp-webhook] Quotation status update failed:', err.message));
    }
  }

  if (newStatus === 'delivered') {
    await createFollowUpsOnDelivery(pool, messageId).catch(err =>
      console.error('[whatsapp-webhook] Follow-up creation failed:', err.message),
    );
  }

  if (newStatus === 'failed') {
    console.warn(`[whatsapp-webhook] Message ${messageId} delivery failed`);

    await promiseQuery(
      pool,
      `UPDATE quotations SET status = 'failed' WHERE wa_message_id = ? AND status = 'sent'`,
      [messageId],
    ).catch(err => console.warn('[whatsapp-webhook] Quotation fail update error:', err.message));
  }
}

async function createFollowUpsOnDelivery(pool, waMessageId) {

  const [msg] = await promiseQuery(
    pool,
    `SELECT opportunity_doc_entry, message_type, payload
     FROM whatsapp_messages WHERE whatsapp_message_id = ? LIMIT 1`,
    [waMessageId],
  );
  if (!msg || msg.message_type !== 'quotation') return;

  let quotationId;
  try {
    const parsed = typeof msg.payload === 'string' ? JSON.parse(msg.payload) : msg.payload;
    quotationId = parsed?.quotationId;
  } catch { return; }
  if (!quotationId) return;

  const [existing] = await promiseQuery(
    pool,
    'SELECT COUNT(*) AS cnt FROM follow_up_tasks WHERE quotation_id = ?',
    [quotationId],
  );
  if (existing.cnt > 0) return;

  const [quotation] = await promiseQuery(
    pool,
    'SELECT created_by FROM quotations WHERE id = ?',
    [quotationId],
  );
  const assignedTo = quotation?.created_by || 'unknown';

  const now = Date.now();
  for (let i = 0; i < FOLLOW_UP_DAYS.length; i++) {
    const dueMs = now + FOLLOW_UP_DAYS[i] * 86_400_000;
    const taskNumber = i + 1;

    await promiseQuery(
      pool,
      `INSERT INTO follow_up_tasks
         (opportunity_doc_entry, quotation_id, task_number, due_at, assigned_to)
       VALUES (?, ?, ?, FROM_UNIXTIME(? / 1000), ?)`,
      [msg.opportunity_doc_entry, quotationId, taskNumber, dueMs, assignedTo],
    );

    await safeAdd(followUpQueue, 'followup-check', {
      opportunityDocEntry: msg.opportunity_doc_entry,
      quotationId,
      taskNumber,
    }, {
      delay: (dueMs - now) + 3600_000,
      removeOnComplete: true,
    });
  }

  console.log(`[whatsapp-webhook] Created ${FOLLOW_UP_DAYS.length} follow-ups for quotation ${quotationId} (delivered)`);
}

const extractInboundText = (message) =>
  message?.text?.body
  || message?.button?.text
  || message?.interactive?.button_reply?.title
  || message?.interactive?.list_reply?.title
  || '';

const MAX_INBOUND_REPROMPTS = 2;

const INBOUND_ROUTING = process.env.WHATSAPP_INBOUND_ROUTING === 'true';

const ownerOf = async (pool, oppId) => {
  const [r] = await promiseQuery(pool, `SELECT assigned_to FROM lead_extensions WHERE opportunity_doc_entry = ?`, [oppId]);
  return r?.assigned_to || 'unassigned';
};
const notify = (pool, recipient, type, title, body, link) =>
  promiseQuery(pool, `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, ?, ?, ?, ?)`, [recipient, type, title, body, link])
    .catch((e) => console.warn('[whatsapp-webhook] notify failed:', e.message));

async function applyStopOptOut(pool, oppId) {
  await promiseQuery(
    pool,
    `UPDATE lead_extensions
        SET whatsapp_opted_out = TRUE, whatsapp_opted_out_at = NOW(),
            dormant_since = COALESCE(dormant_since, NOW()), archive_reason = 'Opted out of WhatsApp (STOP)'
      WHERE opportunity_doc_entry = ?`,
    [oppId],
  );
  await promiseQuery(
    pool,
    `UPDATE drip_sequence_state SET status = 'exited_manual', exited_at = NOW(), exit_reason = 'opted_out (STOP)'
      WHERE opportunity_doc_entry = ? AND status = 'active'`,
    [oppId],
  );
  pushStageToSap(oppId, 'archived');
}

export async function handleInboundMessage(pool, message) {
  const from = message.from;
  if (!from) return;

  const waId = message.id || null;
  const contextId = message.context?.id || null;
  const text = extractInboundText(message);
  const intent = classifyInbound(text);

  let oppId = null;
  let msgType = null;
  if (contextId) {
    const [ctx] = await promiseQuery(
      pool,
      `SELECT opportunity_doc_entry, message_type FROM whatsapp_messages WHERE whatsapp_message_id = ? LIMIT 1`,
      [contextId],
    );
    if (ctx) { oppId = ctx.opportunity_doc_entry; msgType = ctx.message_type; }
  }
  if (oppId == null) {
    const [recent] = await promiseQuery(
      pool,
      `SELECT opportunity_doc_entry, message_type FROM whatsapp_messages WHERE phone = ? ORDER BY sent_at DESC LIMIT 1`,
      [from],
    );
    if (recent) { oppId = recent.opportunity_doc_entry; msgType = recent.message_type; }
  }

  if (oppId == null) {
    const last10 = String(from).replace(/\D/g, '').slice(-10);
    if (last10.length === 10) {
      const like = `%${last10}`;
      const [byPhone] = await promiseQuery(
        pool,
        `SELECT opportunity_doc_entry FROM lead_extensions
          WHERE phone LIKE ? OR whatsapp_number LIKE ?
          ORDER BY updated_at DESC LIMIT 1`,
        [like, like],
      );
      if (byPhone) { oppId = byPhone.opportunity_doc_entry; msgType = null; }
    }
  }

  try {
    await promiseQuery(
      pool,
      `INSERT INTO whatsapp_inbound
         (wa_message_id, from_phone, context_message_id, opportunity_doc_entry, body, intent, matched)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [waId, from, contextId, oppId, text, intent, oppId != null ? 1 : 0],
    );
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      console.log(`[whatsapp-webhook] duplicate inbound ${waId} — skipping`);
      return;
    }
    throw err;
  }

  console.log('[wa-inbound]', JSON.stringify({ evt: 'inbound', intent, matched: oppId != null ? 1 : 0, oppId, from }));

  if (oppId == null) {
    console.log(`[whatsapp-webhook] inbound from ${from} unmatched — persisted for reconciliation`);
    return;
  }

  console.log(`[whatsapp-webhook] Reply from ${from} for lead ${oppId} (${msgType}) intent=${intent}`);

  await promiseQuery(
    pool,
    `UPDATE lead_extensions SET last_inbound_at = NOW() WHERE opportunity_doc_entry = ?`,
    [oppId],
  );

  let inboundOwner = 'unassigned';
  try { inboundOwner = await ownerOf(pool, oppId); } catch (e) { console.warn('[whatsapp-webhook] ownerOf (SSE) failed:', e.message); }
  publishConversation({ oppId, assignedTo: inboundOwner, direction: 'inbound', intent });

  if (intent === 'stop') {
    await applyStopOptOut(pool, oppId);
    console.log(`[whatsapp-webhook] STOP from ${from}: opted out + archived lead ${oppId}`);
    return;
  }

  if (msgType === 'recovery') {
    await promiseQuery(
      pool,
      `UPDATE lead_extensions SET dormant_since = NULL, archive_reason = NULL
        WHERE opportunity_doc_entry = ? AND dormant_since IS NOT NULL`,
      [oppId],
    );
    console.log(`[whatsapp-webhook] Recovery reply: cleared dormancy for lead ${oppId}`);
  }

  if (msgType === 'drip') {
    await promiseQuery(
      pool,
      `UPDATE drip_sequence_state SET status = 'exited_replied', exited_at = NOW(), exit_reason = 'Customer replied via WhatsApp'
        WHERE opportunity_doc_entry = ? AND status = 'active'`,
      [oppId],
    );
  }

  if (INBOUND_ROUTING) {
    await routeInbound(pool, oppId, intent, from);
  }
}

async function routeInbound(pool, oppId, intent, from) {
  await promiseQuery(
    pool,
    `UPDATE first_contact_state SET status = 'reached', ended_at = NOW(), end_reason = 'WhatsApp reply'
      WHERE opportunity_doc_entry = ? AND status = 'active'`,
    [oppId],
  );
  await promiseQuery(
    pool,
    `UPDATE call_nudges SET status = 'cancelled'
      WHERE opportunity_doc_entry = ? AND reason = 'first_contact' AND status = 'pending'`,
    [oppId],
  );

  const owner = await ownerOf(pool, oppId);

  if (intent === 'meeting') {
    await notify(pool, owner, 'whatsapp_meeting_request',
      `WhatsApp: wants a meeting — lead #${oppId}`,
      `Customer ${from} replied wanting a physical meeting. Schedule the meeting handoff.`,
      `/leads/${oppId}`);
  } else if (intent === 'zoom') {

    await promiseQuery(
      pool,
      `UPDATE lead_extensions
          SET requalify_pending = TRUE, requalify_reason = 'WhatsApp: changed details / Zoom',
              requalify_at = NOW(), reactivation_flag = TRUE
        WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    await notify(pool, owner, 'whatsapp_requalify',
      `WhatsApp: re-qualify — lead #${oppId}`,
      `Customer ${from} replied with changed details / wants Zoom. Re-qualify with a fresh capture.`,
      `/leads/${oppId}`);
  } else if (intent === 'vague') {

    const [c] = await promiseQuery(
      pool,
      `SELECT COUNT(*) AS n FROM whatsapp_inbound WHERE opportunity_doc_entry = ? AND intent = 'vague'`,
      [oppId],
    );
    if (c.n <= MAX_INBOUND_REPROMPTS) {
      await sendWhatsAppTemplate({ to: from, templateName: 'chesa_clarify', variables: [] })
        .catch((e) => console.warn('[whatsapp-webhook] re-prompt send failed:', e.message));
      console.log(`[whatsapp-webhook] vague reply (${c.n}) — re-prompted lead ${oppId}`);
    } else {

      console.log('[wa-inbound]', JSON.stringify({ evt: 'reprompt_cap_hit', oppId, vagueCount: c.n }));
      await notify(pool, owner, 'whatsapp_unclear',
        `WhatsApp: unclear replies — lead #${oppId}`,
        `Customer ${from} sent ${c.n} unclear replies after re-prompts. Please follow up.`,
        `/leads/${oppId}`);
    }
  }
}

const VALID_INTENTS = new Set(['stop', 'meeting', 'zoom', 'vague']);

export const reclassifyInbound = async (req, res) => {
  const oppId = Number(req.params.id);
  const { inboundId, intent } = req.body || {};
  if (!Number.isFinite(oppId)) return res.status(400).json({ success: false, message: 'Bad lead id' });
  if (!VALID_INTENTS.has(intent)) return res.status(400).json({ success: false, message: 'intent must be stop|meeting|zoom|vague' });

  const pool = req.db.telecaller;
  try {

    const [row] = await promiseQuery(
      pool,
      `SELECT id, opportunity_doc_entry, from_phone, intent FROM whatsapp_inbound WHERE id = ? LIMIT 1`,
      [Number(inboundId)],
    );
    if (!row) return res.status(404).json({ success: false, message: 'Inbound message not found' });
    if (Number(row.opportunity_doc_entry) !== oppId) {
      return res.status(409).json({ success: false, message: 'Inbound message belongs to a different lead' });
    }
    if (row.intent === intent) {
      return res.json({ success: true, intent, unchanged: true });
    }

    await promiseQuery(pool, `UPDATE whatsapp_inbound SET intent = ? WHERE id = ?`, [intent, row.id]);
    console.log(`[whatsapp-webhook] reclassify inbound ${row.id} (lead ${oppId}) ${row.intent} → ${intent} by ${req.user?.username || '?'}`);

    if (intent === 'stop') {
      await applyStopOptOut(pool, oppId);
    } else if (INBOUND_ROUTING) {
      await routeInbound(pool, oppId, intent, row.from_phone);
    }

    return res.json({ success: true, intent });
  } catch (err) {
    console.error('[whatsapp-webhook] reclassify failed:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const ackInboundReplies = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isFinite(oppId)) return res.status(400).json({ success: false, message: 'Bad lead id' });
  try {
    const result = await promiseQuery(
      req.db.telecaller,
      `UPDATE whatsapp_inbound SET acknowledged_at = NOW()
       WHERE opportunity_doc_entry = ? AND acknowledged_at IS NULL`,
      [oppId],
    );
    return res.json({ success: true, acknowledged: result.affectedRows || 0 });
  } catch (err) {
    console.error('[whatsapp-webhook] ack replies failed:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const sendReply = async (req, res) => {
  const oppId = Number(req.params.id);
  const text = String(req.body?.text ?? '').trim();
  if (!Number.isFinite(oppId)) return res.status(400).json({ success: false, message: 'Bad lead id' });
  if (!text) return res.status(400).json({ success: false, message: 'Message text is required' });
  if (text.length > 4096) return res.status(400).json({ success: false, message: 'Message too long (max 4096 characters)' });

  const pool = req.db.telecaller;
  try {
    const [lead] = await promiseQuery(
      pool,
      `SELECT phone, whatsapp_number, last_inbound_at, whatsapp_opted_out, assigned_to
         FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
      [oppId],
    );
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    if (lead.whatsapp_opted_out) {
      return res.status(409).json({ success: false, code: 'OPTED_OUT', message: 'Customer opted out of WhatsApp — cannot send.' });
    }
    const to = lead.whatsapp_number || lead.phone;
    if (!to) return res.status(400).json({ success: false, code: 'NO_PHONE', message: 'No phone number on file for this lead.' });

    const [winRow] = await promiseQuery(
      pool,
      `SELECT MAX(received_at) AS last_in FROM whatsapp_inbound WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    const lastInboundAt = winRow?.last_in || lead.last_inbound_at || null;

    let result;
    try {
      result = await sendWhatsAppText({ to, body: text, lastInboundAt });
    } catch (e) {
      if (e.code === 'WINDOW_CLOSED') {
        return res.status(409).json({ success: false, code: 'WINDOW_CLOSED', message: 'Outside the 24h reply window — the customer must message again before you can send free text.' });
      }
      if (e.code === 'INVALID_RECIPIENT') {
        return res.status(400).json({ success: false, code: 'INVALID_RECIPIENT', message: 'The phone number on file is invalid.' });
      }
      throw e;
    }

    await promiseQuery(
      pool,
      `INSERT INTO whatsapp_messages
         (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
       VALUES (?, ?, 'manual_reply', 'manual', ?, ?)`,
      [oppId, to, result.messageId || null, JSON.stringify({ text, sentBy: req.user?.username || null })],
    );

    await promiseQuery(
      pool,
      `UPDATE whatsapp_inbound SET acknowledged_at = NOW() WHERE opportunity_doc_entry = ? AND acknowledged_at IS NULL`,
      [oppId],
    ).catch((e) => console.warn('[whatsapp-webhook] ack-on-reply failed:', e.message));

    publishConversation({ oppId, assignedTo: lead.assigned_to || req.user?.username || null, direction: 'outbound' });

    console.log(`[whatsapp-webhook] manual reply to lead ${oppId} by ${req.user?.username || '?'}${result.dryRun ? ' (dry-run)' : ''}`);
    return res.json({ success: true, data: { messageId: result.messageId || null, dryRun: !!result.dryRun, text } });
  } catch (err) {
    console.error('[whatsapp-webhook] sendReply failed:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};
