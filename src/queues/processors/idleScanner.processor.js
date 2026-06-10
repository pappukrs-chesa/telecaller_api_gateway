// BullMQ processor: daily idle lead scanner + manager escalation.
// Flags leads with a sent quotation but no follow-up activity for >14 days,
// marks their pending follow-ups overdue, and ESCALATES each idle lead to the
// managers/admins (SOP §8 — "no lead may remain idle beyond 14 days") plus a
// nudge to the assigned rep. Idempotent: a lead is escalated at most once per
// 14-day window.

import { databases } from '../../middleware/mysqlMiddleware.js';

// Use the shared, correctly-configured pool (mysqlMiddleware loads dotenv +
// uses DB_PASSWORD). The previous own-pool used DB_PASS/localhost and failed
// to connect at runtime, silently disabling this cron.
const pool = databases.telecaller;

const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const getManagers = async () =>
  (await query("SELECT username FROM login WHERE role IN ('manager','admin') AND active = 1"))
    .map((r) => r.username);

export default async function processIdleScan(job) {
  try {
    // Idle = latest sent quotation, no completed follow-up, >14 days since the
    // last activity. Join lead_extensions for the owner + customer name.
    const idleLeads = await query(`
      SELECT DISTINCT q.opportunity_doc_entry,
             q.id AS quotation_id,
             q.sent_at,
             le.assigned_to,
             le.customer_name,
             DATEDIFF(NOW(), COALESCE(
               (SELECT MAX(ft.completed_at) FROM follow_up_tasks ft
                WHERE ft.quotation_id = q.id AND ft.status = 'completed'),
               q.sent_at
             )) AS idle_days
      FROM quotations q
      JOIN lead_extensions le ON le.opportunity_doc_entry = q.opportunity_doc_entry
      WHERE q.status IN ('sent', 'delivered', 'read')
        AND q.is_latest = TRUE
        AND q.sent_at IS NOT NULL
        AND DATEDIFF(NOW(), COALESCE(
              (SELECT MAX(ft2.completed_at) FROM follow_up_tasks ft2
               WHERE ft2.quotation_id = q.id AND ft2.status = 'completed'),
              q.sent_at
            )) > 14
    `);

    // Mark any pending, past-due follow-ups as overdue.
    for (const lead of idleLeads) {
      await query(
        `UPDATE follow_up_tasks
         SET status = 'overdue'
         WHERE quotation_id = ? AND status = 'pending' AND due_at < NOW()`,
        [lead.quotation_id],
      );
    }

    // Escalate to managers/admins (SOP §8). Idempotent per lead within 14 days.
    const managers = await getManagers();
    let escalated = 0;
    for (const lead of idleLeads) {
      const link = `/leads/${lead.opportunity_doc_entry}`;
      const [already] = await query(
        `SELECT id FROM notifications
         WHERE type = 'idle_lead_escalation' AND link = ?
           AND created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY)
         LIMIT 1`,
        [link],
      );
      if (already) continue;

      const label = lead.customer_name || `Lead #${lead.opportunity_doc_entry}`;
      const title = `Idle lead needs attention (${lead.idle_days}d)`;
      const body =
        `${label} has had no activity for ${lead.idle_days} days since the quotation was sent — ` +
        `assigned to ${lead.assigned_to || 'unassigned'}. Please follow up or reassign.`;

      for (const mgr of managers) {
        await query(
          `INSERT INTO notifications (recipient, type, title, body, link)
           VALUES (?, 'idle_lead_escalation', ?, ?, ?)`,
          [mgr, title, body, link],
        );
      }
      // Nudge the assigned rep too (if any).
      if (lead.assigned_to) {
        await query(
          `INSERT INTO notifications (recipient, type, title, body, link)
           VALUES (?, 'idle_lead_nudge', ?, ?, ?)`,
          [
            lead.assigned_to,
            `Your lead is idle (${lead.idle_days}d)`,
            `${label} has been idle ${lead.idle_days} days — escalated to your manager. Please follow up.`,
            link,
          ],
        );
      }
      escalated++;
    }

    console.log(`[idle-scanner] ${idleLeads.length} idle lead(s); escalated ${escalated} to ${managers.length} manager(s)`);
    return { idleCount: idleLeads.length, escalated, managers: managers.length, leads: idleLeads.map((l) => l.opportunity_doc_entry) };
  } catch (err) {
    console.error('[idle-scanner] Error:', err.message);
    throw err;
  }
}
