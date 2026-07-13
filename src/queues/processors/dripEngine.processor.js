import { TRACK_CADENCE_DAYS, projectClosure } from '../../apis/telecaller/controllers/drip.js';
import { pushCloseDateToSap } from '../../utils/sapStageSync.js';
import { sendWhatsAppTemplate } from '../../utils/whatsappClient.js';
import { databases } from '../../middleware/mysqlMiddleware.js';
import { scheduleCallNudge, SLOT_TIME, reseedFirstContact } from '../../apis/telecaller/controllers/firstContact.js';
import { DRIP_CONTENT } from '../../apis/telecaller/controllers/dripContent.js';
import { nextWorkingSlot } from '../../utils/istClock.js';
import { withTransaction } from '../../utils/withTransaction.js';
import { writePredictedClose } from '../../utils/predictedClose.js';

const pool = databases.telecaller;

const FIRST_CONTACT_AUTOMATION = process.env.FIRST_CONTACT_AUTOMATION === 'true';

const DRIP_SCAN_LIMIT = (() => {
  const n = parseInt(process.env.DRIP_SCAN_LIMIT, 10);
  return Number.isFinite(n) && n > 0 && n <= 5000 ? n : 50;
})();

const promiseQuery = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const mysqlDate = (m) => m.format('YYYY-MM-DD HH:mm:ss');

const TRACK_TEMPLATES = {
  '1_month': 'chesa_drip_1month',
  '3_month': 'chesa_drip_3month',
  '6_plus_month': 'chesa_drip_6month',
  '24_month': 'chesa_drip_24month',
};

const applyCompletionEffect = async (tx, oppId, track) => {
  if (track === '24_month') {
    await tx.query(
      `UPDATE lead_extensions
          SET dormant_since = NULL, archive_reason = NULL, reactivate_by = NULL,
              reactivation_flag = FALSE, stage = 'new'
        WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    return;
  }
  await tx.query(
    `UPDATE lead_extensions SET dormant_since = NOW(), archive_reason = 'Drip track completed without engagement'
       WHERE opportunity_doc_entry = ? AND dormant_since IS NULL`,
    [oppId],
  );
};

const completeTrack = async (rowId, oppId, track, finalIndex) => {
  const completed = await withTransaction(pool, async (tx) => {
    const done = await tx.query(
      `UPDATE drip_sequence_state
          SET current_message_index = ?, status = 'exited_completed', exited_at = NOW(),
              exit_reason = 'Track completed', last_message_sent_at = NOW(), send_attempts = 0
        WHERE id = ? AND status = 'active'`,
      [finalIndex, rowId],
    );
    if (!done.affectedRows) return false;
    await applyCompletionEffect(tx, oppId, track);
    return true;
  });

  if (completed && track === '24_month' && FIRST_CONTACT_AUTOMATION) {
    await withTransaction(pool, (tx) => reseedFirstContact(tx, oppId))
      .catch((e) => console.warn(`[drip-engine] 24-month reseed skipped for lead ${oppId}:`, e.message));
  }
  return completed;
};

const MAX_SEND_ATTEMPTS = 5;

export default async function processDripMessages(job) {
  console.log('[drip-engine] Scanning for due messages...');

  const dueRows = await promiseQuery(

    `SELECT d.id, d.opportunity_doc_entry, d.track, d.current_message_index, d.send_attempts,
            le.equipment_interest, le.whatsapp_number, le.phone, le.assigned_to
     FROM drip_sequence_state d
     JOIN lead_extensions le ON le.opportunity_doc_entry = d.opportunity_doc_entry
     WHERE d.status = 'active' AND d.next_message_at <= NOW()
       AND le.stage NOT IN ('closed_won','closed_lost','won','lost','dormant','archived')
       AND le.dormant_since IS NULL
       AND COALESCE(le.whatsapp_opted_out, 0) = 0
     ORDER BY d.next_message_at ASC
     LIMIT ${DRIP_SCAN_LIMIT}`,
  );

  if (!dueRows.length) {
    console.log('[drip-engine] No messages due');
    return { processed: 0 };
  }

  let sent = 0;
  let completed = 0;
  let parked = 0;
  let anchors = 0;

  for (const row of dueRows) {
    const cadence = TRACK_CADENCE_DAYS[row.track];
    if (!cadence) {
      console.warn(`[drip-engine] Unknown track ${row.track} for lead ${row.opportunity_doc_entry}`);
      continue;
    }

    const sendIndex = row.current_message_index;
    if (sendIndex >= cadence.length) {

      if (await completeTrack(row.id, row.opportunity_doc_entry, row.track, sendIndex)) completed++;
      continue;
    }

    let phone = row.whatsapp_number || row.phone || null;
    if (!phone) {
      const [phoneRow] = await promiseQuery(
        `SELECT phone FROM whatsapp_messages WHERE opportunity_doc_entry = ? ORDER BY sent_at DESC LIMIT 1`,
        [row.opportunity_doc_entry],
      );
      phone = phoneRow?.phone || null;
    }

    const [contentRow] = await promiseQuery(
      `SELECT channel, template_name, call_slot FROM drip_message_content WHERE track = ? AND touch_index = ?`,
      [row.track, sendIndex],
    );
    const fallback = DRIP_CONTENT[row.track]?.[sendIndex];
    const channel = contentRow?.channel || fallback?.channel || 'whatsapp';
    const templateName = contentRow?.template_name || fallback?.template || TRACK_TEMPLATES[row.track] || 'chesa_drip_generic';
    const callSlotName = contentRow?.call_slot || fallback?.slot || 'morning';

    let advance = false;
    let countSent = false;

    if (channel === 'call') {

      try {
        const at = mysqlDate(nextWorkingSlot(undefined, SLOT_TIME[callSlotName] || SLOT_TIME.morning));
        await scheduleCallNudge({ query: promiseQuery }, {
          oppId: row.opportunity_doc_entry, reason: 'drip_anchor', touchIndex: sendIndex,
          scheduledAt: at, slot: callSlotName === 'evening' ? 'evening' : 'morning', assignedTo: row.assigned_to,
        });
        advance = true;
        anchors++;
      } catch (err) {
        console.error(`[drip-engine] drip call anchor failed for lead ${row.opportunity_doc_entry}:`, err.message);
      }
    } else if (phone) {

      let claimId = null;
      let alreadySent = false;
      try {
        const claim = await promiseQuery(
          `INSERT INTO whatsapp_messages
             (opportunity_doc_entry, phone, template_name, message_type, drip_track, drip_index, payload)
           VALUES (?, ?, ?, 'drip', ?, ?, ?)`,
          [row.opportunity_doc_entry, phone, templateName, row.track, sendIndex, JSON.stringify({ track: row.track, index: sendIndex })],
        );
        claimId = claim.insertId;
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') alreadySent = true;
        else console.error(`[drip-engine] claim failed for lead ${row.opportunity_doc_entry}:`, err.message);
      }

      if (alreadySent) {
        advance = true;
      } else if (claimId) {
        try {
          const { messageId } = await sendWhatsAppTemplate({
            to: phone,
            templateName,
            variables: [row.equipment_interest || 'dental equipment', String(sendIndex)],
          });
          await promiseQuery(`UPDATE whatsapp_messages SET whatsapp_message_id = ? WHERE id = ?`, [messageId, claimId]);
          advance = true;
          countSent = true;
        } catch (err) {
          console.error(`[drip-engine] WhatsApp send failed for lead ${row.opportunity_doc_entry}:`, err.message);
          await promiseQuery(`DELETE FROM whatsapp_messages WHERE id = ?`, [claimId]).catch(() => {});
        }
      }
    }
    if (countSent) sent++;

    if (!advance) {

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

    const nextIndex = sendIndex + 1;
    if (nextIndex >= cadence.length) {
      if (await completeTrack(row.id, row.opportunity_doc_entry, row.track, nextIndex)) completed++;
    } else {

      const nextDayOffset = cadence[nextIndex] - cadence[sendIndex];
      await promiseQuery(
        `UPDATE drip_sequence_state SET
           current_message_index = ?,
           next_message_at = DATE_ADD(NOW(), INTERVAL ? DAY),
           last_message_sent_at = NOW(),
           send_attempts = 0
         WHERE id = ?`,
        [nextIndex, nextDayOffset, row.id],
      );

      const nextAt = new Date(Date.now() + nextDayOffset * 86_400_000);
      const projection = projectClosure(row.track, null, nextIndex, nextAt);
      if (projection) {
        const ymd = projection.projectedCompletionAt.slice(0, 10);
        const { wrote } = await writePredictedClose(promiseQuery, row.opportunity_doc_entry, ymd, 'auto_track');
        if (wrote) pushCloseDateToSap(row.opportunity_doc_entry, ymd);
      }
    }
  }

  console.log(`[drip-engine] Processed: ${sent} sent, ${anchors} call anchors, ${completed} completed, ${parked} parked`);
  return { processed: dueRows.length, sent, anchors, completed, parked };
}
