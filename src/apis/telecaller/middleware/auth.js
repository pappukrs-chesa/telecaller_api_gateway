import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET || 'telecaller_dev_secret_change_me';

// JWT auth — mirrors the finance module's auth.js so the merge keeps a single
// pattern. Frontend stores token in localStorage and attaches it as
// Authorization: Bearer <token>.
const telecallerAuth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ status: 'failed', success: false, message: 'Access denied. No token provided.' });
  }
  const token = authHeader.split(' ')[1];
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ status: 'failed', success: false, message: 'Invalid or expired token.' });
  }
};

// Role-based access control. Usage:
//   router.post('/some-route', requireRole('manager', 'admin'), handler)
//   router.get('/sales-only', requireRole('salesperson'), handler)
//
// Must be chained AFTER telecallerAuth so req.user is populated.
export const requireRole = (...allowed) => (req, res, next) => {
  const role = req.user?.role;
  if (!role || !allowed.includes(role)) {
    return res.status(403).json({
      success: false,
      error: 'insufficient_role',
      message: `This action requires one of: ${allowed.join(', ')}. Your role: ${role || 'none'}`,
    });
  }
  next();
};

export default telecallerAuth;
