// Drip Engine processor (Phase 1.4).
//
// Scans drip_sequence_state for rows where next_message_at <= NOW() and
// status = 'active'. For each, sends the WhatsApp template and advances
// the message index. When the track is complete, marks status = exited_completed
// and moves the lead to dormant.
//
// Designed to run as a BullMQ repeatable job (every 5 minutes).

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

// Gate the term re-seed the same way the retouch scanner does (P5.4). When off, a
// completed 24-month track still re-opens the lead (stage='new') for a manual re-touch.
const FIRST_CONTACT_AUTOMATION = process.env.FIRST_CONTACT_AUTOMATION === 'true';

// P9.8 — per-tick scan ceiling. Default 50 (×every-5-min = 14,400/day). Raise via
// DRIP_SCAN_LIMIT to drain a large backfilled base faster at go-live. Coerced to a
// bounded positive integer since it is interpolated into the LIMIT clause.
const DRIP_SCAN_LIMIT = (() => {
  const n = parseInt(process.env.DRIP_SCAN_LIMIT, 10);
  return Number.isFinite(n) && n > 0 && n <= 5000 ? n : 50;
})();

const promiseQuery = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const mysqlDate = (m) => m.format('YYYY-MM-DD HH:mm:ss');

// Template name per track — these must be pre-approved in Meta Business Manager.
const TRACK_TEMPLATES = {
  '1_month': 'chesa_drip_1month',
  '3_month': 'chesa_drip_3month',
  '6_plus_month': 'chesa_drip_6month',
  '24_month': 'chesa_drip_24month',
};

// The LEAD-side effect of a finished drip track, run INSIDE the completion transaction.
//   • 24_month (already-purchased long cycle) → the replacement window has arrived, so
//     re-open the lead (flowchart: already-purchased → 24-month re-touch → FIRST CONTACT),
//     mirroring retouch.processor.js. First Contact is re-seeded AFTER commit (best-effort,
//     gated by FIRST_CONTACT_AUTOMATION); the re-open (stage='new') always runs.
//   • every other track → nothing engaged over the nurture window, so park it dormant.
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

// Finish a drip track ATOMICALLY. The status-flip and the lead-side effect run in ONE
// transaction, so a partial failure can't leave the drip row terminal while the lead is
// never re-opened/parked. The status-flip is guarded with `AND status='active'`: if a
// concurrent actor already terminated the row — e.g. the webhook flips it to
// 'exited_replied' on an inbound reply mid-tick — affectedRows is 0, so we DON'T clobber
// that terminal state and DON'T apply the effect (no spurious re-open/re-seed of a lead
// that actually just engaged). Returns true only if THIS call completed the track.
const completeTrack = async (rowId, oppId, track, finalIndex) => {
  const completed = await withTransaction(pool, async (tx) => {
    const done = await tx.query(
      `UPDATE drip_sequence_state
          SET current_message_index = ?, status = 'exited_completed', exited_at = NOW(),
              exit_reason = 'Track completed', last_message_sent_at = NOW(), send_attempts = 0
        WHERE id = ? AND status = 'active'`,
      [finalIndex, rowId],
    );
    if (!done.affectedRows) return false; // concurrently terminated (replied/opted-out) — leave it
    await applyCompletionEffect(tx, oppId, track);
    return true;
  });
  // Best-effort First Contact re-seed AFTER commit — its failure must never undo the re-open.
  if (completed && track === '24_month' && FIRST_CONTACT_AUTOMATION) {
    await withTransaction(pool, (tx) => reseedFirstContact(tx, oppId))
      .catch((e) => console.warn(`[drip-engine] 24-month reseed skipped for lead ${oppId}:`, e.message));
  }
  return completed;
};

// D0.3 — after this many consecutive failed sends (missing/invalid number, Meta
// error) a drip row is parked as 'exited_manual' for manual review, instead of
// being retried every tick forever or — as the old code did — silently advanced
// and archived having sent nothing.
const MAX_SEND_ATTEMPTS = 5;

export default async function processDripMessages(job) {
  console.log('[drip-engine] Scanning for due messages...');

  const dueRows = await promiseQuery(
    // D0.5 — never message a lead that has left the active funnel. closure.js
    // writes stage='closed_won'/'closed_lost'; the engine must skip those (and
    // already-archived/dormant leads) even if an exit was missed upstream.
    // D0.8 — oldest-due first so a backlog of >50 rows can't starve the same leads.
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

    // D0.7 — current_message_index is the index of the NEXT touch to send (0 on
    // entry, before anything is sent). The old code sent cadence[current+1],
    // which silently skipped cadence[0] (the Day-0 "first message now") and
    // delivered one fewer touch than the track defines. We now send
    // cadence[sendIndex] and advance to sendIndex+1.
    const sendIndex = row.current_message_index;
    if (sendIndex >= cadence.length) {
      // Defensive: index already past the last touch — close the track out
      // without sending (rare; guards against a corrupt/legacy index value).
      if (await completeTrack(row.id, row.opportunity_doc_entry, row.track, sendIndex)) completed++;
      continue;
    }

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
    // P3.2 — per-touch content + channel. Read the drip_message_content table,
    // falling back to the DRIP_CONTENT constant so the channel plan survives an
    // unseeded table. 'call' touches materialise a drip-anchor call_nudge; only
    // 'whatsapp' touches send a template.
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
      // Call-led touch — put a drip-anchor call on the rep's worklist (no WhatsApp).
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
      // WhatsApp touch — claim BEFORE sending so a re-tick can't double-send. The
      // UNIQUE(opp,drip_track,drip_index) makes the claim idempotent: a duplicate
      // means this touch already went out → advance without re-sending. On send
      // failure the claim is rolled back so the bounded retry can re-attempt.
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
        advance = true; // touch already sent on a prior tick — advance, don't re-send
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
      // No phone, claim error, or send failure → bounded retry, leaving
      // current_message_index alone so the SAME touch retries next tick. At the
      // cap, park the lead as 'exited_manual' (visible for review) rather than
      // wedging forever or silently archiving.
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

    // Send succeeded — reset the failure counter and advance to the next touch
    // (or complete the track once the final touch has gone out).
    const nextIndex = sendIndex + 1;
    if (nextIndex >= cadence.length) {
      if (await completeTrack(row.id, row.opportunity_doc_entry, row.track, nextIndex)) completed++;
    } else {
      // Schedule the next touch at its cadence gap from the one just sent.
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
      // Issue 4 — re-project the closure date from the newly-scheduled next touch so the
      // predicted close stays fresh as the schedule slips. Write it to MySQL (source
      // 'auto_track', precedence-guarded so a manual/customer-confirmed date is never
      // clobbered) AND push to SAP (gated by SAP_SYNC_CLOSE_DATE).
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
