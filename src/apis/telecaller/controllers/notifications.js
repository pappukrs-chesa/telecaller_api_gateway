// In-app notifications — Phase 7.
//
// Endpoints:
//   GET    /notifications           — list for current user (paginated, newest first)
//   GET    /notifications/count     — unread count
//   PUT    /notifications/:id/read  — mark single as read
//   PUT    /notifications/read-all  — mark all as read
//
// Other controllers/processors create notifications via createNotification().

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// ── Helper: create a notification (used by other modules) ────────────
export async function createNotification(pool, { recipient, type, title, body, link }) {
  if (!recipient || !type || !title) return null;
  try {
    const result = await promiseQuery(
      pool,
      `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, ?, ?, ?, ?)`,
      [recipient, type, title, body || null, link || null],
    );
    return result.insertId;
  } catch (err) {
    console.warn('[notification] Failed to create:', err.message);
    return null;
  }
}

// ── GET /notifications ──────────────────────────────────────────────
export const getNotifications = async (req, res) => {
  const username = req.user?.username;
  if (!username) return res.status(401).json({ success: false, message: 'Not authenticated' });

  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  const offset = parseInt(req.query.offset) || 0;

  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT * FROM notifications WHERE recipient = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [username, limit, offset],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /notifications/count ────────────────────────────────────────
export const getUnreadCount = async (req, res) => {
  const username = req.user?.username;
  if (!username) return res.status(401).json({ success: false, message: 'Not authenticated' });

  try {
    const [row] = await promiseQuery(
      req.db.telecaller,
      'SELECT COUNT(*) AS count FROM notifications WHERE recipient = ? AND is_read = FALSE',
      [username],
    );
    res.json({ success: true, data: { count: row?.count || 0 } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /notifications/:id/read ─────────────────────────────────────
export const markRead = async (req, res) => {
  const nId = Number(req.params.id);
  if (!Number.isInteger(nId)) {
    return res.status(400).json({ success: false, message: 'Invalid notification id' });
  }

  try {
    const result = await promiseQuery(
      req.db.telecaller,
      'UPDATE notifications SET is_read = TRUE WHERE id = ? AND recipient = ?',
      [nId, req.user?.username],
    );
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    res.json({ success: true, message: 'Marked as read' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /notifications/read-all ─────────────────────────────────────
export const markAllRead = async (req, res) => {
  const username = req.user?.username;
  if (!username) return res.status(401).json({ success: false, message: 'Not authenticated' });

  try {
    const result = await promiseQuery(
      req.db.telecaller,
      'UPDATE notifications SET is_read = TRUE WHERE recipient = ? AND is_read = FALSE',
      [username],
    );
    res.json({ success: true, message: `Marked ${result.affectedRows} notifications as read` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
