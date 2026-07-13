import { databases } from '../../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;

const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processNotification(job) {
  const { recipient, type, title, body, link } = job.data;
  if (!recipient || !type || !title) return { skipped: true };

  try {
    const result = await query(
      'INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, ?, ?, ?, ?)',
      [recipient, type, title, body || null, link || null],
    );
    return { notificationId: result.insertId };
  } catch (err) {
    console.error('[notification-processor] Error:', err.message);
    throw err;
  }
}
