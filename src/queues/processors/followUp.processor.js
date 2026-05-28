// BullMQ processor: mark overdue follow-up tasks.
// Runs as a delayed job 1h after each task's due_at.
// If the task is still pending at that point, marks it overdue.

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

export default async function processFollowUpCheck(job) {
  const { quotationId, taskNumber } = job.data;
  if (!quotationId || !taskNumber) return { skipped: true };

  try {
    // Mark pending tasks as overdue if past due
    const result = await query(
      `UPDATE follow_up_tasks
       SET status = 'overdue'
       WHERE quotation_id = ? AND task_number = ? AND status = 'pending' AND due_at < NOW()`,
      [quotationId, taskNumber],
    );

    return { updated: result.affectedRows };
  } catch (err) {
    console.error('[followup-check] Error:', err.message);
    throw err;
  }
}
