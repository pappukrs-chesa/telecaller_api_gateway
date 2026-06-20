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
export const verifyWhatsappSignature = (req, res, next) => {
  if (!APP_SECRET) {
    console.warn('[whatsapp-webhook] WHATSAPP_APP_SECRET not set — signature check DISABLED (webhook is UNAUTHENTICATED)');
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

// Conservative exact-match opt-out set (avoids archiving "please don't stop the
// updates"). Covers Meta's "Stop promotions" marketing-opt-out button too.
const STOP_KEYWORDS = new Set([
  'stop', 'unsubscribe', 'cancel', 'optout', 'opt out', 'opt-out',
  'stop promotions', 'no more messages', 'remove me',
]);
const isStopMessage = (message) =>
  STOP_KEYWORDS.has(extractInboundText(message).trim().toLowerCase().replace(/\s+/g, ' '));

async function handleInboundMessage(pool, message) {
  const from = message.from; // phone number
  if (!from) return;

  // Look up the most recent outbound message to this phone.
  // (whatsapp_messages timestamps the send as sent_at — there is no created_at
  // column, so the old ORDER BY created_at threw and inbound replies matched
  // nothing — D0.1.)
  const [recent] = await promiseQuery(
    pool,
    `SELECT opportunity_doc_entry, message_type, whatsapp_message_id
     FROM whatsapp_messages
     WHERE phone = ? ORDER BY sent_at DESC LIMIT 1`,
    [from],
  );
  if (!recent) {
    console.log(`[whatsapp-webhook] Inbound from ${from} — no matching outbound found`);
    return;
  }

  const { opportunity_doc_entry: oppId, message_type: msgType } = recent;
  console.log(`[whatsapp-webhook] Reply from ${from} for lead ${oppId} (${msgType})`);

  // DS.4 — opt-out wins over everything and must run BEFORE the drip/recovery
  // branches. A "STOP" suppresses future messaging and archives the lead; the old
  // code's drip branch would otherwise mark it 'exited_replied' (an engaged
  // signal — the wrong terminal).
  if (isStopMessage(message)) {
    await promiseQuery(
      pool,
      `UPDATE lead_extensions
          SET whatsapp_opted_out = TRUE, whatsapp_opted_out_at = NOW(),
              dormant_since = COALESCE(dormant_since, NOW()),
              archive_reason = 'Opted out of WhatsApp (STOP)'
        WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    await promiseQuery(
      pool,
      `UPDATE drip_sequence_state
          SET status = 'exited_manual', exited_at = NOW(), exit_reason = 'opted_out (STOP)'
        WHERE opportunity_doc_entry = ? AND status = 'active'`,
      [oppId],
    );
    console.log(`[whatsapp-webhook] STOP from ${from}: opted out + archived lead ${oppId}`);
    return;
  }

  if (msgType === 'recovery') {
    // Reply to recovery → clear dormancy potential, re-open for contact
    await promiseQuery(
      pool,
      `UPDATE lead_extensions SET dormant_since = NULL, archive_reason = NULL
       WHERE opportunity_doc_entry = ? AND dormant_since IS NOT NULL`,
      [oppId],
    );
    console.log(`[whatsapp-webhook] Recovery reply: cleared dormancy for lead ${oppId}`);
  }

  if (msgType === 'drip') {
    // Reply to drip → exit drip with 'exited_replied' status
    await promiseQuery(
      pool,
      `UPDATE drip_sequence_state SET status = 'exited_replied', exited_at = NOW(), exit_reason = 'Customer replied via WhatsApp'
       WHERE opportunity_doc_entry = ? AND status = 'active'`,
      [oppId],
    );
    console.log(`[whatsapp-webhook] Drip reply: exited drip for lead ${oppId}`);
  }
}
