// ============================================================================
// File: src/auth/authUtils.js
// Owner: Dhruv (Database & Auth)
// Purpose: Cryptographic utilities for password hashing, JWT access tokens,
//          cryptographically hashed refresh tokens, and OAuth2/OIDC claims.
// ============================================================================

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const dotenv = require('dotenv');

dotenv.config();

// The template used to fall back to this value; it must never sign real tokens.
const PLACEHOLDER_JWT_SECRET = 'cobuy_development_secret_key_change_in_production';

/**
 * Resolves the JWT signing secret.
 * Production fails fast on a missing/placeholder/short secret; development uses
 * a random per-process secret so a cloned repo never signs tokens with a
 * publicly known key.
 */
function resolveJwtSecret() {
  const secret = process.env.JWT_SECRET;
  const unusable = !secret || secret.length < 32 || secret === PLACEHOLDER_JWT_SECRET;

  if (!unusable) return secret;

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      '[Auth] JWT_SECRET is missing, a known placeholder, or shorter than 32 characters. ' +
      'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"'
    );
  }

  console.warn(
    '[Auth] JWT_SECRET is missing or a placeholder. Using a random per-process secret for this ' +
    'development run; tokens stop working on restart. Set JWT_SECRET in .env.'
  );
  return crypto.randomBytes(48).toString('hex');
}

const JWT_SECRET = resolveJwtSecret();
const JWT_ACCESS_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || '15m';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';
// Sessions are meant to survive between visits: the window is refreshed on every
// rotation, so a user who keeps using CoBuy never has to sign in again. Signing
// out is what ends a session; a long idle window (180 days) only reaps sessions
// that were abandoned, not ones the user chose to end.
const REFRESH_TOKEN_DAYS = parseInt(process.env.JWT_REFRESH_EXPIRES_IN_DAYS || '180', 10);
const SALT_ROUNDS = 10;

/**
 * Hashes a plaintext password using bcrypt with 10 salt rounds.
 */
async function hashPassword(password) {
  return await bcrypt.hash(password, SALT_ROUNDS);
}

/**
 * Compares a plaintext password against a stored bcrypt hash.
 */
async function comparePassword(password, hash) {
  return await bcrypt.compare(password, hash);
}

/**
 * Generates a signed short-lived JWT Access Token containing user identity and roles.
 */
function generateAccessToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_ACCESS_EXPIRES_IN });
}

/**
 * Backward compatibility wrapper for generateAccessToken.
 */
function generateToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

/**
 * Verifies and decodes a JSON Web Token.
 */
function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
}

/**
 * Hashes an opaque token using SHA-256 for secure database storage.
 */
function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Generates an opaque, cryptographically random Refresh Token and its SHA-256 hash.
 * Storing only the hash prevents token theft if the database is compromised.
 */
function generateRefreshToken(days = REFRESH_TOKEN_DAYS) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  return {
    rawToken,
    tokenHash,
    expiresAt
  };
}

/**
 * Generates a random state string for OAuth2 CSRF protection.
 */
function generateOAuthState() {
  return crypto.randomBytes(16).toString('hex');
}

// Authorization states are only accepted for this long after they were issued.
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Issues a tamper-proof OAuth state: base64url payload plus an HMAC-SHA256
 * signature. Only states the server signed itself are accepted later, so a
 * caller cannot invent a state or alter the role and nonce inside it.
 */
function signOAuthState({ csrf, role = 'restaurant_owner' }) {
  const payload = Buffer.from(JSON.stringify({
    csrf: csrf || generateOAuthState(),
    role,
    iat: Date.now()
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', JWT_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

/**
 * Verifies a state issued by signOAuthState. Returns the payload, or null when
 * the signature is wrong, the state has expired, or it is malformed.
 */
function verifyOAuthState(state) {
  if (typeof state !== 'string') return null;

  const [payload, signature] = state.split('.');
  if (!payload || !signature) return null;

  const expected = crypto.createHmac('sha256', JWT_SECRET).update(payload).digest('base64url');
  const provided = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (provided.length !== expectedBuffer.length || !crypto.timingSafeEqual(provided, expectedBuffer)) {
    return null;
  }

  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (error) {
    return null;
  }

  if (!decoded || !decoded.csrf || typeof decoded.iat !== 'number') return null;
  if (Date.now() - decoded.iat > OAUTH_STATE_TTL_MS) return null;

  return decoded;
}

module.exports = {
  hashPassword,
  comparePassword,
  generateAccessToken,
  generateToken,
  verifyToken,
  hashToken,
  generateRefreshToken,
  generateOAuthState,
  signOAuthState,
  verifyOAuthState
};
