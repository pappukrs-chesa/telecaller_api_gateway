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

export default async function processDripMessages(job) {
  console.log('[drip-engine] Scanning for due messages...');

  const dueRows = await promiseQuery(
    `SELECT d.id, d.opportunity_doc_entry, d.track, d.current_message_index,
            le.equipment_interest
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

  for (const row of dueRows) {
    const cadence = TRACK_CADENCE_DAYS[row.track];
    if (!cadence) {
      console.warn(`[drip-engine] Unknown track ${row.track} for lead ${row.opportunity_doc_entry}`);
      continue;
    }

    const nextIndex = row.current_message_index + 1;
    const isTrackComplete = nextIndex >= cadence.length;

    // Get phone from the most recent whatsapp message or lead data
    const [phoneRow] = await promiseQuery(
      `SELECT phone FROM whatsapp_messages WHERE opportunity_doc_entry = ? ORDER BY created_at DESC LIMIT 1`,
      [row.opportunity_doc_entry],
    );

    if (phoneRow?.phone) {
      try {
        const templateName = TRACK_TEMPLATES[row.track] || 'chesa_drip_generic';
        const { messageId } = await sendWhatsAppTemplate({
          to: phoneRow.phone,
          templateName,
          variables: [row.equipment_interest || 'dental equipment', String(nextIndex)],
        });

        // Log the sent message
        await promiseQuery(
          `INSERT INTO whatsapp_messages
             (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
           VALUES (?, ?, ?, 'drip', ?, ?)`,
          [row.opportunity_doc_entry, phoneRow.phone, templateName, messageId, JSON.stringify({ track: row.track, index: nextIndex })],
        );

        sent++;
      } catch (err) {
        console.error(`[drip-engine] WhatsApp send failed for lead ${row.opportunity_doc_entry}:`, err.message);
      }
    }

    if (isTrackComplete) {
      // Track finished — exit and mark dormant
      await promiseQuery(
        `UPDATE drip_sequence_state SET status = 'exited_completed', exited_at = NOW(), exit_reason = 'Track completed'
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
           last_message_sent_at = NOW()
         WHERE id = ?`,
        [nextIndex, nextDayOffset, row.id],
      );
    }
  }

  console.log(`[drip-engine] Processed: ${sent} sent, ${completed} tracks completed`);
  return { processed: dueRows.length, sent, completed };
}
