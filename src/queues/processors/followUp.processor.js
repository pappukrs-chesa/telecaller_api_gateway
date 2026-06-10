// BullMQ processor: mark overdue follow-up tasks.
// Runs as a delayed job 1h after each task's due_at.
// If the task is still pending at that point, marks it overdue.

import { databases } from '../../middleware/mysqlMiddleware.js';

// Shared, correctly-configured pool (the previous own-pool used DB_PASS/localhost
// and failed to connect at runtime, silently disabling this cron).
const pool = databases.telecaller;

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
