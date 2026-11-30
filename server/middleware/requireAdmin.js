export function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Access token required. Please log in.' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privileges required.' });
  }
  return next();
}

export default requireAdmin;
