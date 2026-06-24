// P7.1 — orphaned-leads reconciliation (termination proof). Daily scan for leads that
// are NOT terminal yet have fallen out of EVERY active workflow: no active drip, no
// pending call_nudge, no scheduled callback, no pending follow-up, not re-qual-pending.
// Such a lead would otherwise sit forever with nothing scheduled to touch it again — the
// flowchart guarantees every lead ends in a terminal state, so an orphan is a process
// leak. Each orphan raises a notification (idempotent within a week) so a human re-engages.
//
// Terminal (NOT an orphan): stage IN (closed_won/closed_lost/archived) OR dormant OR
// opted-out. A drip row parked as 'exited_manual' counts as terminal-pending (the lead is
// deliberately held), so it is NOT an orphan — hence the drip test covers status IN
// ('active','exited_manual').
//
// Amendment 2 (decision #1) note: `le.stage` is now the MySQL last-known cache of the
// SAP-native stage (kept fresh by write-through on every dashboard stage change). This
// daily background scan reads the cache deliberately — a live per-lead SAP read across
// hundreds of rows is not viable, and terminal states (closed/archived) are exactly
// what write-through mirrors to the cache. This is an accepted eventual-consistency
// boundary; worst case is one idempotent (weekly-deduped) notification.

import { databases } from '../../middleware/mysqlMiddleware.js';
import { recordTick } from '../../utils/engineMetrics.js';

const pool = databases.telecaller;
const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// The orphan predicate, factored out so the on-demand reconciliation endpoint
// (GET /reports/reconciliation) reuses the exact same definition as the daily scan.
// `p` is any mysql pool (req.db.telecaller for the endpoint, the module pool for the scan).
export function findOrphans(p, limit = 200) {
  return new Promise((resolve, reject) => {
    p.query(
      `SELECT le.opportunity_doc_entry AS id, le.customer_name, le.assigned_to, le.stage, le.updated_at
         FROM lead_extensions le
        WHERE le.stage NOT IN ('closed_won','closed_lost','archived','won','lost','dormant')
          AND le.dormant_since IS NULL
          AND COALESCE(le.whatsapp_opted_out, 0) = 0
          AND COALESCE(le.requalify_pending, 0) = 0
          AND le.callback_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM drip_sequence_state d
             WHERE d.opportunity_doc_entry = le.opportunity_doc_entry
               AND d.status IN ('active','exited_manual')
          )
          AND NOT EXISTS (
            SELECT 1 FROM call_nudges cn
             WHERE cn.opportunity_doc_entry = le.opportunity_doc_entry
               AND cn.status = 'pending'
          )
          AND NOT EXISTS (
            SELECT 1 FROM follow_up_tasks ft
             WHERE ft.opportunity_doc_entry = le.opportunity_doc_entry
               AND ft.status = 'pending'
          )
        ORDER BY le.updated_at ASC
        LIMIT ?`,
      [limit],
      (err, rows) => (err ? reject(err) : resolve(rows)),
    );
  });
}

const getManagers = async () =>
  (await query(`SELECT username FROM login WHERE role IN ('manager','admin') AND active = 1`)).map((r) => r.username);

export default async function processReconciliation(job) {
  try {
    const orphans = await findOrphans(pool, 200);
    let notified = 0;

    if (orphans.length) {
      const managers = await getManagers();
      for (const o of orphans) {
        const link = `/leads/${o.id}`;
        // Idempotency — don't re-raise the same orphan within a week.
        const [already] = await query(
          `SELECT id FROM notifications
             WHERE type = 'orphan_lead' AND link = ?
               AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) LIMIT 1`,
          [link],
        );
        if (already) continue;

        const title = `Orphaned lead #${o.id} — nothing scheduled`;
        const body = `${o.customer_name || `Lead #${o.id}`} is non-terminal (stage ${o.stage}) but has no active drip, callback, nudge, follow-up or re-qual. Re-engage or close it.`;
        // Notify the owning rep (who dropped it) and escalate to managers for visibility.
        const recipients = new Set([...(o.assigned_to ? [o.assigned_to] : []), ...managers]);
        for (const recipient of recipients) {
          await query(
            `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, 'orphan_lead', ?, ?, ?)`,
            [recipient, title, body, link],
          );
        }
        notified++;
      }
    }

    const result = { processed: orphans.length, orphans: orphans.length, notified };
    console.log(`[reconciliation] scanned ${orphans.length} orphan(s), ${notified} newly notified`);
    await recordTick('reconciliation', result);
    return result;
  } catch (err) {
    console.error('[reconciliation] scan failed:', err.message);
    await recordTick('reconciliation', { processed: 0, orphans: 0, notified: 0, error: err.message });
    throw err;
  }
}
