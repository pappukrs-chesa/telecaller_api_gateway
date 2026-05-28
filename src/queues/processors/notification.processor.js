// BullMQ processor: create in-app notifications.
// Jobs are enqueued by other controllers/processors when events happen.
// Job data: { recipient, type, title, body, link }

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
