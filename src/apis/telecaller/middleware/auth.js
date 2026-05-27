import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET || 'telecaller_dev_secret_change_me';

// JWT auth — mirrors the finance module's auth.js so the merge keeps a single
// pattern. Frontend stores token in localStorage and attaches it as
// Authorization: Bearer <token>.
const telecallerAuth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ status: 'failed', message: 'Access denied. No token provided.' });
  }
  const token = authHeader.split(' ')[1];
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ status: 'failed', message: 'Invalid or expired token.' });
  }
};

export default telecallerAuth;
