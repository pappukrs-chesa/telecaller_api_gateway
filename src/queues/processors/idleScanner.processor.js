// BullMQ processor: daily idle lead scanner.
// Flags leads with a sent quotation but no follow-up activity for >14 days.
// SOP Section 8: escalate idle leads to manager.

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

export default async function processIdleScan(job) {
  try {
    // Find leads with a sent quotation and no completed follow-up in last 14 days
    const idleLeads = await query(`
      SELECT DISTINCT q.opportunity_doc_entry,
             q.id AS quotation_id,
             q.sent_at,
             DATEDIFF(NOW(), COALESCE(
               (SELECT MAX(ft.completed_at) FROM follow_up_tasks ft
                WHERE ft.quotation_id = q.id AND ft.status = 'completed'),
               q.sent_at
             )) AS idle_days
      FROM quotations q
      WHERE q.status IN ('sent', 'delivered', 'read')
        AND q.is_latest = TRUE
        AND q.sent_at IS NOT NULL
        AND DATEDIFF(NOW(), COALESCE(
              (SELECT MAX(ft2.completed_at) FROM follow_up_tasks ft2
               WHERE ft2.quotation_id = q.id AND ft2.status = 'completed'),
              q.sent_at
            )) > 14
    `);

    // Mark any pending follow-ups as overdue
    for (const lead of idleLeads) {
      await query(
        `UPDATE follow_up_tasks
         SET status = 'overdue'
         WHERE quotation_id = ? AND status = 'pending' AND due_at < NOW()`,
        [lead.quotation_id],
      );
    }

    console.log(`[idle-scanner] Found ${idleLeads.length} idle leads (>14 days since last activity)`);
    return { idleCount: idleLeads.length, leads: idleLeads.map(l => l.opportunity_doc_entry) };
  } catch (err) {
    console.error('[idle-scanner] Error:', err.message);
    throw err;
  }
}
