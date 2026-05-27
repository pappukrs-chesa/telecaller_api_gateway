// Login controller. Follows the existing chesa pattern: md5 password hash
// in the `login` table, JWT issued with role + username.
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET || 'telecaller_dev_secret_change_me';

export const login = (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ status: 'failed', message: 'Username and password are required' });
  }

  const hashed = crypto.createHash('md5').update(password).digest('hex');
  const sql = 'SELECT id, username, password, role, full_name FROM login WHERE username = ? AND active = 1';

  req.db.telecaller.query(sql, [username], (err, results) => {
    if (err) {
      return res.status(500).json({ status: 'failed', message: 'DB error', error: err.message });
    }
    if (!results.length) {
      return res.status(404).json({ status: 'failed', message: 'User not found' });
    }
    const user = results[0];
    if (user.password !== hashed) {
      return res.status(401).json({ status: 'failed', message: 'Invalid password' });
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: '12h' },
    );

    res.json({
      status: 'success',
      token,
      user: { id: user.id, username: user.username, role: user.role, fullName: user.full_name },
    });
  });
};
