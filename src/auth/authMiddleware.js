// ============================================================================
// File: src/auth/authMiddleware.js
// Owner: Dhruv (Database & Auth)
// Purpose: Express middleware for JWT authentication and role-based access control.
// ============================================================================

const { verifyToken } = require('./authUtils');

const prisma = require('../db/prisma');

async function resolveIdentity(token) {
  let decoded;
  try { decoded = verifyToken(token); } catch { return null; }
  if (typeof decoded?.userId !== 'string' || !decoded.userId) return null;
  const user = await prisma.users.findUnique({
    where: { user_id: decoded.userId },
    select: { username: true, email: true, user_roles: true, refresh_tokens: {
      where: { revoked: false, expires_at: { gt: new Date() }, ...(decoded.familyId ? { family_id: decoded.familyId } : {}) },
      take: 1, select: { token_id: true }
    } }
  });
  if (!user?.refresh_tokens.length || !user.user_roles.length) return null;
  return { userId: decoded.userId, username: user.username, email: user.email, roles: user.user_roles.map(row => row.role_name) };
}
async function authenticate(req, res, next) {
  try {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    req.user = match ? await resolveIdentity(match[1].trim()) : null;
    if (req.user) return next();
    res.status(401).json({ success: false, error: { code: match ? 'INVALID_TOKEN' : 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
  } catch (error) { next(error); }
}

/**
 * Returns true if the authenticated user holds the platform admin role.
 */
function isAdmin(user) {
  return Boolean(user && Array.isArray(user.roles) && user.roles.includes('admin'));
}

/**
 * Role-Based Access Control (RBAC) Guard:
 * Viva Note on Authentication vs Authorization:
 * - Authentication verifies WHO you are (via JWT verification in authenticate()).
 * - Authorization verifies WHAT you are permitted to do (via requireRole()).
 * - Administrative actions require an explicit admin role guard.
 *
 * @param {string[]} allowedRoles - List of roles permitted to access this endpoint
 */
function requireRole(allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !req.user.roles) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: User roles could not be verified'
        },
        timestamp: new Date().toISOString()
      });
    }

    const hasPermission = req.user.roles.some(role => allowedRoles.includes(role));

    if (!hasPermission) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: `Access denied: Requires one of the following roles: [${allowedRoles.join(', ')}]`
        },
        timestamp: new Date().toISOString()
      });
    }

    return next();
  };
}

/**
 * Optional Authentication:
 * If Authorization header is present, decodes user into req.user.
 * If not present, proceeds without failing.
 */
async function optionalAuthenticate(req, res, next) {
  try {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    req.user = match ? await resolveIdentity(match[1].trim()) : null;
    next();
  } catch (error) { next(error); }
}

module.exports = {
  authenticate,
  requireRole,
  optionalAuthenticate,
  isAdmin
};

