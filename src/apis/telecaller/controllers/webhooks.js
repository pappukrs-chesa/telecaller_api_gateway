// WhatsApp webhook handlers (Phase 1.5).
//
//   GET  /api/telecaller/webhooks/whatsapp — Meta verification challenge
//   POST /api/telecaller/webhooks/whatsapp — Inbound messages + status updates
//
// Handles two event types:
//   1. Status updates (sent → delivered → read → failed) for outbound messages
//      — On "delivered" for quotation messages: creates follow-up tasks (SOP §6)
//   2. Inbound replies to recovery/drip messages

import crypto from 'crypto';

import { followUpQueue, safeAdd } from '../../../queues/index.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '../../../utils/whatsappClient.js';
import { publishConversation } from '../../../utils/conversationEvents.js';
import { classifyInbound } from './whatsappClassifier.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
// Meta App Secret — used to verify X-Hub-Signature-256 on inbound webhook POSTs.
const APP_SECRET = process.env.WHATSAPP_APP_SECRET;

// DS.3 — verify the webhook payload really came from Meta. The endpoint is public
// (no auth), so without this a forged POST could mutate quotations.status, create
// follow-ups and exit drips. Meta signs the raw body as
// `sha256=<HMAC-SHA256(appSecret, rawBody)>` in the X-Hub-Signature-256 header.
//
// Fail-CLOSED once WHATSAPP_APP_SECRET is set (bad/missing signature → 401).
// Fail-OPEN (warn only) while the secret is unset, so the webhook keeps working
// before the secret is deployed — the check "arms" itself the moment the env var
// lands on the server.
// Warn only ONCE per process that the webhook is unauthenticated. Meta calls this endpoint
// for every inbound message AND every outbound delivery status (sent/delivered/read), so a
// single recovery/quotation/meeting send produces a burst of webhook hits — logging on each
// one floods the logs and reads like a recurring error. The posture is unchanged (still
// fail-open until WHATSAPP_APP_SECRET is set); this only quiets the repetition.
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

// Follow-up schedule: T+1, T+3, T+7, T+14 days after delivery (SOP §6)
const FOLLOW_UP_DAYS = [1, 3, 7, 14];

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Meta sends a GET to verify the webhook URL during setup.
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

// Main webhook handler — processes status updates and inbound messages.
export const whatsappWebhookHandler = async (req, res) => {
  // Always respond 200 quickly to avoid Meta retries.
  res.sendStatus(200);

  try {
    const body = req.body;
    if (body?.object !== 'whatsapp_business_account') return;

    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value = change.value || {};

        // ── Status updates (outbound message tracking) ──────────────
        const statuses = value.statuses || [];
        for (const status of statuses) {
          await handleStatusUpdate(req.db.telecaller, status);
        }

        // ── Inbound messages (replies to recovery/drip) ─────────────
        const messages = value.messages || [];
        for (const message of messages) {
          await handleInboundMessage(req.db.telecaller, message);
        }
      }
    }
  } catch (err) {
    // Log but don't crash — we already sent 200.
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

  // Update whatsapp_messages log
  if (statusColumn) {
    const ts = timestamp ? new Date(Number(timestamp) * 1000) : new Date();
    await promiseQuery(
      pool,
      `UPDATE whatsapp_messages SET ${statusColumn} = ? WHERE whatsapp_message_id = ?`,
      [ts, messageId],
    ).catch(err => console.warn('[whatsapp-webhook] Status update failed:', err.message));

    // Also update quotations table if this message is linked to a quotation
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

  // ── Follow-up creation on quotation delivery (SOP §6) ──────────
  // "Follow-Up Protocol — Triggered only after quotation is delivered."
  if (newStatus === 'delivered') {
    await createFollowUpsOnDelivery(pool, messageId).catch(err =>
      console.error('[whatsapp-webhook] Follow-up creation failed:', err.message),
    );
  }

  if (newStatus === 'failed') {
    console.warn(`[whatsapp-webhook] Message ${messageId} delivery failed`);
    // Mark quotation as failed so frontend can show retry button
    await promiseQuery(
      pool,
      `UPDATE quotations SET status = 'failed' WHERE wa_message_id = ? AND status = 'sent'`,
      [messageId],
    ).catch(err => console.warn('[whatsapp-webhook] Quotation fail update error:', err.message));
  }
}

/**
 * When a quotation WhatsApp message reaches "delivered", create the 4
 * follow-up tasks (T+1, T+3, T+7, T+14 days). This is the SOP-mandated
 * trigger point — NOT at send time.
 */
async function createFollowUpsOnDelivery(pool, waMessageId) {
  // Find the quotation message
  const [msg] = await promiseQuery(
    pool,
    `SELECT opportunity_doc_entry, message_type, payload
     FROM whatsapp_messages WHERE whatsapp_message_id = ? LIMIT 1`,
    [waMessageId],
  );
  if (!msg || msg.message_type !== 'quotation') return; // Only for quotation messages

  let quotationId;
  try {
    const parsed = typeof msg.payload === 'string' ? JSON.parse(msg.payload) : msg.payload;
    quotationId = parsed?.quotationId;
  } catch { return; }
  if (!quotationId) return;

  // Check if follow-ups already exist for this quotation (idempotency)
  const [existing] = await promiseQuery(
    pool,
    'SELECT COUNT(*) AS cnt FROM follow_up_tasks WHERE quotation_id = ?',
    [quotationId],
  );
  if (existing.cnt > 0) return; // Already created

  // Look up the assigned telecaller/salesperson from the quotation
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

    // Enqueue BullMQ delayed job for overdue detection (1h after due)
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

// DS.4 — pull the human-readable text out of any inbound message shape (plain
// text, a tappable button, or an interactive reply) so we can spot an opt-out.
const extractInboundText = (message) =>
  message?.text?.body
  || message?.button?.text
  || message?.interactive?.button_reply?.title
  || message?.interactive?.list_reply?.title
  || '';

// P4.6 — re-prompt a vague reply at most this many times, then hand to the rep.
const MAX_INBOUND_REPROMPTS = 2;
// P4.4/P4.5/P4.6 routing is gated until the server arms it (after the webhook
// signature is enforced via WHATSAPP_APP_SECRET). STOP opt-out is always honoured.
const INBOUND_ROUTING = process.env.WHATSAPP_INBOUND_ROUTING === 'true';

const ownerOf = async (pool, oppId) => {
  const [r] = await promiseQuery(pool, `SELECT assigned_to FROM lead_extensions WHERE opportunity_doc_entry = ?`, [oppId]);
  return r?.assigned_to || 'unassigned';
};
const notify = (pool, recipient, type, title, body, link) =>
  promiseQuery(pool, `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, ?, ?, ?, ?)`, [recipient, type, title, body, link])
    .catch((e) => console.warn('[whatsapp-webhook] notify failed:', e.message));

// STOP opt-out is protective and ALWAYS honoured (even when routing is gated off):
// opt the lead out of WhatsApp, archive it, exit any active drip, and mirror the
// archive to SAP. Shared by the inbound webhook and the manual reclassify endpoint.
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
  pushStageToSap(oppId, 'archived'); // P5.7 — mirror the opt-out archive to SAP
}

export async function handleInboundMessage(pool, message) {
  const from = message.from; // phone number
  if (!from) return;

  const waId = message.id || null;
  const contextId = message.context?.id || null;
  const text = extractInboundText(message);
  const intent = classifyInbound(text);

  // P4.3 — match the exact message replied to (context.id) first, else fall back
  // to the most-recent outbound to this phone (ordered by sent_at — D0.1).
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
  // Last resort — match by the LEAD's own stored number. A customer can reply to a
  // message we never logged in whatsapp_messages, or message us first (before any
  // outbound) — e.g. an unprompted "Please call me Monday at 3pm". Match the inbound
  // to whichever lead owns this phone (last-10 digits, ignoring +country-code) so the
  // reply lands in that lead's Replies thread instead of falling to "unmatched".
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

  // P4.0/P4.9 — persist every inbound; UNIQUE wa_message_id dedups Meta
  // redeliveries. P4.8 — unmatched inbound (oppId NULL) is still kept for the
  // reconciliation report.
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
  // P7.4 — one structured, greppable signal per inbound (matched + unmatched) so
  // inbound-by-intent counters and the unmatched-inbound log have a parseable source
  // in addition to the durable whatsapp_inbound table. Emitted only after a successful
  // (non-duplicate) INSERT so Meta redeliveries don't double-count.
  console.log('[wa-inbound]', JSON.stringify({ evt: 'inbound', intent, matched: oppId != null ? 1 : 0, oppId, from }));

  if (oppId == null) {
    console.log(`[whatsapp-webhook] inbound from ${from} unmatched — persisted for reconciliation`);
    return;
  }

  console.log(`[whatsapp-webhook] Reply from ${from} for lead ${oppId} (${msgType}) intent=${intent}`);

  // P4.7 — open/refresh the 24h customer-care window for this lead.
  await promiseQuery(
    pool,
    `UPDATE lead_extensions SET last_inbound_at = NOW() WHERE opportunity_doc_entry = ?`,
    [oppId],
  );

  // Live-push to the owning rep's dashboard (SSE) so the chat + awaiting-reply badge
  // update the instant the reply lands — no manual refresh. Best-effort: resolve the owner
  // inside its own try so a DB hiccup here can never abort the rest of the webhook batch.
  let inboundOwner = 'unassigned';
  try { inboundOwner = await ownerOf(pool, oppId); } catch (e) { console.warn('[whatsapp-webhook] ownerOf (SSE) failed:', e.message); }
  publishConversation({ oppId, assignedTo: inboundOwner, direction: 'inbound', intent });

  // STOP always wins — opt-out + archive, even when routing is off (protective).
  if (intent === 'stop') {
    await applyStopOptOut(pool, oppId);
    console.log(`[whatsapp-webhook] STOP from ${from}: opted out + archived lead ${oppId}`);
    return;
  }

  // Recovery reply → clear dormancy (existing, always-on).
  if (msgType === 'recovery') {
    await promiseQuery(
      pool,
      `UPDATE lead_extensions SET dormant_since = NULL, archive_reason = NULL
        WHERE opportunity_doc_entry = ? AND dormant_since IS NOT NULL`,
      [oppId],
    );
    console.log(`[whatsapp-webhook] Recovery reply: cleared dormancy for lead ${oppId}`);
  }

  // Drip reply → exit the drip (existing, always-on).
  if (msgType === 'drip') {
    await promiseQuery(
      pool,
      `UPDATE drip_sequence_state SET status = 'exited_replied', exited_at = NOW(), exit_reason = 'Customer replied via WhatsApp'
        WHERE opportunity_doc_entry = ? AND status = 'active'`,
      [oppId],
    );
  }

  // P4.4/P4.5/P4.6 — classifier routing, gated until WHATSAPP_INBOUND_ROUTING is on.
  if (INBOUND_ROUTING) {
    await routeInbound(pool, oppId, intent, from);
  }
}

// Route a classified inbound reply (gated). A reply is a contact, so it ends any
// active first-contact campaign; then the intent drives a notification / re-qual /
// re-prompt. The state-changing terminal actions (book the meeting, re-qualify with
// a fresh capture) are the rep's, surfaced via notifications.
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
    // Changed details / Zoom → RE-QUALIFICATION work item (P5.2). Fresh timeline+budget
    // capture is the rep's action (Amendment Gap 3); requalify_pending surfaces it.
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
    // P4.6 — bounded re-prompt (count includes this reply), then hand to the rep.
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
      // P7.4 — re-prompt cap hit (structured signal for the reliability counter).
      console.log('[wa-inbound]', JSON.stringify({ evt: 'reprompt_cap_hit', oppId, vagueCount: c.n }));
      await notify(pool, owner, 'whatsapp_unclear',
        `WhatsApp: unclear replies — lead #${oppId}`,
        `Customer ${from} sent ${c.n} unclear replies after re-prompts. Please follow up.`,
        `/leads/${oppId}`);
    }
  }
}

// P6.14 — manual classifier override. A rep corrects the auto-classified intent of
// an inbound reply (e.g. a "vague" that was really a meeting request). Authenticated
// route (POST /leads/:id/reclassify) — so unlike the public webhook, the routing
// side-effects fire as soon as routing is armed; STOP opt-out is always honoured.
const VALID_INTENTS = new Set(['stop', 'meeting', 'zoom', 'vague']);

export const reclassifyInbound = async (req, res) => {
  const oppId = Number(req.params.id);
  const { inboundId, intent } = req.body || {};
  if (!Number.isFinite(oppId)) return res.status(400).json({ success: false, message: 'Bad lead id' });
  if (!VALID_INTENTS.has(intent)) return res.status(400).json({ success: false, message: 'intent must be stop|meeting|zoom|vague' });

  const pool = req.db.telecaller;
  try {
    // The inbound row must exist and belong to this lead.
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

    // STOP is protective — always apply. Other intents route only when armed.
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

// Issue 3 — mark a lead's inbound replies as read. Called when the rep opens the
// lead's Replies tab; clears the "Replied" unread badge across the queues by
// stamping acknowledged_at on every still-unread inbound for the opportunity.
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

// Two-way reply — the rep types a free-text WhatsApp message to the customer from the
// lead's Replies thread (POST /leads/:id/replies/send). Meta only permits free-text
// within 24h of the customer's last inbound (the "customer-care window") — that guard
// lives in sendWhatsAppText, surfaced here as a 409 WINDOW_CLOSED so the UI can disable
// the composer. The send is logged to whatsapp_messages as a 'manual' row so it threads
// into the conversation and (being newer than the inbound) clears the lead's
// awaiting-reply count. Opt-out is protective — blocked outright.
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

    // 24h-window basis = the lead's most-recent ACTUAL inbound, not the denormalized
    // last_inbound_at column (which can be stale/null — e.g. phone-matched backfill rows
    // never refreshed it). This keeps the gate honest even when the column lags.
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

    // Thread it into the conversation (text lives in payload — whatsapp_messages has no
    // body column; quotation/drip/recovery rows carry their template name instead).
    await promiseQuery(
      pool,
      `INSERT INTO whatsapp_messages
         (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
       VALUES (?, ?, 'manual_reply', 'manual', ?, ?)`,
      [oppId, to, result.messageId || null, JSON.stringify({ text, sentBy: req.user?.username || null })],
    );
    // Replying implies the rep has read the thread — clear the unread badge too.
    await promiseQuery(
      pool,
      `UPDATE whatsapp_inbound SET acknowledged_at = NOW() WHERE opportunity_doc_entry = ? AND acknowledged_at IS NULL`,
      [oppId],
    ).catch((e) => console.warn('[whatsapp-webhook] ack-on-reply failed:', e.message));

    // Live-push so the chat thread re-renders the sent bubble + the awaiting-reply badge
    // clears instantly across the rep's open tabs.
    publishConversation({ oppId, assignedTo: lead.assigned_to || req.user?.username || null, direction: 'outbound' });

    console.log(`[whatsapp-webhook] manual reply to lead ${oppId} by ${req.user?.username || '?'}${result.dryRun ? ' (dry-run)' : ''}`);
    return res.json({ success: true, data: { messageId: result.messageId || null, dryRun: !!result.dryRun, text } });
  } catch (err) {
    console.error('[whatsapp-webhook] sendReply failed:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};
