// Drip Engine processor (Phase 1.4).
//
// Scans drip_sequence_state for rows where next_message_at <= NOW() and
// status = 'active'. For each, sends the WhatsApp template and advances
// the message index. When the track is complete, marks status = exited_completed
// and moves the lead to dormant.
//
// Designed to run as a BullMQ repeatable job (every 5 minutes).

import { TRACK_CADENCE_DAYS } from '../../apis/telecaller/controllers/drip.js';
import { sendWhatsAppTemplate } from '../../utils/whatsappClient.js';
import { databases } from '../../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;

const promiseQuery = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Template name per track — these must be pre-approved in Meta Business Manager.
const TRACK_TEMPLATES = {
  '1_month': 'chesa_drip_1month',
  '3_month': 'chesa_drip_3month',
  '6_plus_month': 'chesa_drip_6month',
};

// D0.3 — after this many consecutive failed sends (missing/invalid number, Meta
// error) a drip row is parked as 'exited_manual' for manual review, instead of
// being retried every tick forever or — as the old code did — silently advanced
// and archived having sent nothing.
const MAX_SEND_ATTEMPTS = 5;

export default async function processDripMessages(job) {
  console.log('[drip-engine] Scanning for due messages...');

  const dueRows = await promiseQuery(
    `SELECT d.id, d.opportunity_doc_entry, d.track, d.current_message_index, d.send_attempts,
            le.equipment_interest, le.whatsapp_number, le.phone
     FROM drip_sequence_state d
     JOIN lead_extensions le ON le.opportunity_doc_entry = d.opportunity_doc_entry
     WHERE d.status = 'active' AND d.next_message_at <= NOW()
     LIMIT 50`,
  );

  if (!dueRows.length) {
    console.log('[drip-engine] No messages due');
    return { processed: 0 };
  }

  let sent = 0;
  let completed = 0;
  let parked = 0;

  for (const row of dueRows) {
    const cadence = TRACK_CADENCE_DAYS[row.track];
    if (!cadence) {
      console.warn(`[drip-engine] Unknown track ${row.track} for lead ${row.opportunity_doc_entry}`);
      continue;
    }

    const nextIndex = row.current_message_index + 1;
    const isTrackComplete = nextIndex >= cadence.length;

    // D0.2 — resolve a recipient. Prefer the contact captured on the lead: the
    // common Engaged→drip lead has never been messaged, so it has no
    // whatsapp_messages row. Fall back to the most recent outbound number
    // (ordered by sent_at — the table has no created_at column, D0.1).
    let phone = row.whatsapp_number || row.phone || null;
    if (!phone) {
      const [phoneRow] = await promiseQuery(
        `SELECT phone FROM whatsapp_messages WHERE opportunity_doc_entry = ? ORDER BY sent_at DESC LIMIT 1`,
        [row.opportunity_doc_entry],
      );
      phone = phoneRow?.phone || null;
    }

    // D0.3 — advance the track ONLY when a message actually goes out. The old
    // code ran the advance/complete block unconditionally, so a missing phone or
    // a Meta error still advanced the index and eventually archived a lead that
    // received nothing. Here a send must succeed first; failures are retried for
    // a bounded number of ticks, then the lead is parked for manual review.
    const templateName = TRACK_TEMPLATES[row.track] || 'chesa_drip_generic';
    let sendOk = false;
    try {
      if (!phone) {
        const err = new Error('No recipient phone on lead or WhatsApp history');
        err.code = 'INVALID_RECIPIENT';
        throw err;
      }
      const { messageId } = await sendWhatsAppTemplate({
        to: phone,
        templateName,
        variables: [row.equipment_interest || 'dental equipment', String(nextIndex)],
      });

      // Log the sent message
      await promiseQuery(
        `INSERT INTO whatsapp_messages
           (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
         VALUES (?, ?, ?, 'drip', ?, ?)`,
        [row.opportunity_doc_entry, phone, templateName, messageId, JSON.stringify({ track: row.track, index: nextIndex })],
      );

      sendOk = true;
      sent++;
    } catch (err) {
      console.error(`[drip-engine] WhatsApp send failed for lead ${row.opportunity_doc_entry}:`, err.message);
    }

    if (!sendOk) {
      // Bounded retry: count the failure and leave current_message_index alone so
      // the SAME touch is retried next tick. Once the cap is hit, park the lead as
      // 'exited_manual' (visible for manual review) rather than wedging forever or
      // silently archiving.
      const attempts = (row.send_attempts || 0) + 1;
      if (attempts >= MAX_SEND_ATTEMPTS) {
        await promiseQuery(
          `UPDATE drip_sequence_state
             SET status = 'exited_manual', exited_at = NOW(), exit_reason = ?, send_attempts = ?
           WHERE id = ?`,
          [`needs_attention: send failed ${attempts}x (${templateName})`, attempts, row.id],
        );
        parked++;
      } else {
        await promiseQuery(
          `UPDATE drip_sequence_state SET send_attempts = ? WHERE id = ?`,
          [attempts, row.id],
        );
      }
      continue;
    }

    // Send succeeded — reset the failure counter and advance / complete the track.
    if (isTrackComplete) {
      // Track finished — exit and mark dormant
      await promiseQuery(
        `UPDATE drip_sequence_state
           SET status = 'exited_completed', exited_at = NOW(), exit_reason = 'Track completed',
               last_message_sent_at = NOW(), send_attempts = 0
         WHERE id = ?`,
        [row.id],
      );
      await promiseQuery(
        `UPDATE lead_extensions SET dormant_since = NOW(), archive_reason = 'Drip track completed without engagement'
         WHERE opportunity_doc_entry = ? AND dormant_since IS NULL`,
        [row.opportunity_doc_entry],
      );
      completed++;
    } else {
      // Advance index and schedule next message
      const nextDayOffset = cadence[nextIndex] - cadence[row.current_message_index];
      await promiseQuery(
        `UPDATE drip_sequence_state SET
           current_message_index = ?,
           next_message_at = DATE_ADD(NOW(), INTERVAL ? DAY),
           last_message_sent_at = NOW(),
           send_attempts = 0
         WHERE id = ?`,
        [nextIndex, nextDayOffset, row.id],
      );
    }
  }

  console.log(`[drip-engine] Processed: ${sent} sent, ${completed} completed, ${parked} parked`);
  return { processed: dueRows.length, sent, completed, parked };
}
