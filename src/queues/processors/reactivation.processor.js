// BullMQ processor: daily reactivation reminder scanner.
//
// SOP §8 / Spec §9.1 — "Reactivation flag: auto-moves to 6+ Month funnel."
// Scans leads in stage='six_month_funnel' whose reactivate_by date falls within
// the next 7 days and sends an in-app notification to the assigned telecaller.
//
// Idempotency: skips any lead that already has a pending reactivation_reminder
// notification created within the last 7 days to avoid duplicate pings.

import mysql from 'mysql2';

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME_TELECALLER || 'telecaller_crm',
  waitForConnections: true,
  connectionLimit: 2,
});

const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processReactivationScan(job) {
  try {
    // Find leads due for reactivation within the next 7 days
    const dueLeads = await query(`
      SELECT
        le.opportunity_doc_entry,
        le.customer_name,
        le.assigned_to,
        le.reactivate_by
      FROM lead_extensions le
      WHERE le.stage = 'six_month_funnel'
        AND le.reactivate_by IS NOT NULL
        AND le.reactivate_by BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY)
    `);

    if (dueLeads.length === 0) {
      console.log('[reactivation-scanner] No leads due for reactivation this week');
      return { notified: 0 };
    }

    let notified = 0;

    for (const lead of dueLeads) {
      const { opportunity_doc_entry, customer_name, assigned_to, reactivate_by } = lead;
      if (!assigned_to) continue;

      // Idempotency: skip if a reminder was already sent in the last 7 days
      const [existing] = await query(
        `SELECT id FROM notifications
         WHERE recipient = ?
           AND type = 'reactivation_reminder'
           AND link = ?
           AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
         LIMIT 1`,
        [assigned_to, `/leads/${opportunity_doc_entry}`],
      );
      if (existing) continue;

      const daysLeft = Math.ceil(
        (new Date(reactivate_by).getTime() - Date.now()) / (1000 * 60 * 60 * 24),
      );
      const leadLabel = customer_name || `Lead #${opportunity_doc_entry}`;
      const reactivateDate = new Date(reactivate_by).toLocaleDateString('en-IN', {
        day: 'numeric', month: 'short', year: 'numeric',
      });

      await query(
        `INSERT INTO notifications (recipient, type, title, body, link)
         VALUES (?, 'reactivation_reminder', ?, ?, ?)`,
        [
          assigned_to,
          `Reactivation due${daysLeft <= 0 ? ' today' : ` in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`}`,
          `${leadLabel} is scheduled for re-engagement on ${reactivateDate}. Review and plan your outreach.`,
          `/leads/${opportunity_doc_entry}`,
        ],
      );
      notified++;
    }

    console.log(`[reactivation-scanner] Notified telecallers for ${notified} leads (scanned ${dueLeads.length})`);
    return { scanned: dueLeads.length, notified };
  } catch (err) {
    console.error('[reactivation-scanner] Error:', err.message);
    throw err;
  }
}
