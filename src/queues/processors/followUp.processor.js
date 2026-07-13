import { databases } from '../../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;

const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processFollowUpCheck(job) {
  const { quotationId, taskNumber } = job.data;
  if (!quotationId || !taskNumber) return { skipped: true };

  try {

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
