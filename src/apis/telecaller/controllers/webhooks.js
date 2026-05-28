// WhatsApp webhook handlers (Phase 1.5).
//
//   GET  /api/telecaller/webhooks/whatsapp — Meta verification challenge
//   POST /api/telecaller/webhooks/whatsapp — Inbound messages + status updates
//
// Handles two event types:
//   1. Status updates (sent → delivered → read → failed) for outbound messages
//   2. Inbound replies to recovery/drip messages

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;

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

  if (newStatus === 'failed') {
    console.warn(`[whatsapp-webhook] Message ${messageId} delivery failed`);
  }
}

async function handleInboundMessage(pool, message) {
  const from = message.from; // phone number
  if (!from) return;

  // Look up the most recent outbound message to this phone
  const [recent] = await promiseQuery(
    pool,
    `SELECT opportunity_doc_entry, message_type, whatsapp_message_id
     FROM whatsapp_messages
     WHERE phone = ? ORDER BY created_at DESC LIMIT 1`,
    [from],
  );
  if (!recent) {
    console.log(`[whatsapp-webhook] Inbound from ${from} — no matching outbound found`);
    return;
  }

  const { opportunity_doc_entry: oppId, message_type: msgType } = recent;
  console.log(`[whatsapp-webhook] Reply from ${from} for lead ${oppId} (${msgType})`);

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
