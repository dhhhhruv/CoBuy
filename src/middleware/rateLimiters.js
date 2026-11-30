// ============================================================================
// File: src/middleware/rateLimiters.js
// Owner: Dhruv (Database & Auth)
// Purpose: Anti-flooding, brute-force and loop-DoS guards shared by the API.
//
// Viva Note: three independent knobs matter for a public API under attack:
//   1. Throughput  - how many requests an IP may make per window (rate limit).
//   2. Pace        - how fast cheap requests are answered (slow down), so a
//                    tight `while true; curl` loop burns wall-clock time
//                    instead of CPU and database connections.
//   3. Duplication - identical submissions inside a cooldown window are the
//                    signature of a retry loop, not of a human double-click.
// Limits are keyed on req.ip, which is why app.js must set 'trust proxy' when
// the process sits behind Nginx: otherwise every user shares the proxy's IP
// and one attack locks the entire site out.
// ============================================================================

const rateLimit = require('express-rate-limit');
const slowDown = require('express-slow-down');

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

/** Reads a positive integer from the environment, falling back when unset. */
function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// --- Tunables ---------------------------------------------------------------
// Global API budget. Production default (200 / 15 min) trims automated
// scraping; development keeps a higher ceiling so test suites and a manual demo
// from one machine are not throttled. RATE_LIMIT_MAX overrides both.
const RATE_LIMIT_MAX = positiveInt(process.env.RATE_LIMIT_MAX, IS_PRODUCTION ? 200 : 1000);
const RATE_LIMIT_WINDOW_MS = positiveInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);

// Credential endpoints (sign-in, register, refresh, reset): strict, because
// each request can verify a password guess or send an email.
const AUTH_RATE_LIMIT_MAX = positiveInt(process.env.AUTH_RATE_LIMIT_MAX, IS_PRODUCTION ? 15 : 200);
const AUTH_RATE_LIMIT_WINDOW_MS = positiveInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);

// Mutations (POST/PUT/PATCH/DELETE): tighter burst limit, since each write
// opens a transaction and can contend for row locks.
const WRITE_RATE_LIMIT_MAX = positiveInt(process.env.WRITE_RATE_LIMIT_MAX, IS_PRODUCTION ? 20 : 120);
const WRITE_RATE_LIMIT_WINDOW_MS = positiveInt(process.env.WRITE_RATE_LIMIT_WINDOW_MS, 60 * 1000);

// Slowdown: after this many requests inside one minute, each further request
// waits an extra slice (bounded), so loops drain their own clock.
const SLOW_DOWN_AFTER = positiveInt(process.env.API_SLOW_DOWN_AFTER, 60);
const SLOW_DOWN_DELAY_MS = positiveInt(process.env.API_SLOW_DOWN_DELAY_MS, 250);
const SLOW_DOWN_MAX_MS = positiveInt(process.env.API_SLOW_DOWN_MAX_MS, 3000);
const SLOW_DOWN_WINDOW_MS = positiveInt(process.env.API_SLOW_DOWN_WINDOW_MS, 60 * 1000);

// Duplicate-submission cooldown (orders and pool creation).
const BURST_GUARD_MS = positiveInt(process.env.ORDER_BURST_GUARD_MS, 2000);

// --- Response shape ---------------------------------------------------------
/** Uniform 429 body, matching the error envelope used by every controller. */
function sendRateLimited(res, message) {
  return res.status(429).json({
    success: false,
    error: { code: 'RATE_LIMITED', message },
    timestamp: new Date().toISOString()
  });
}

/** Options shared by every limiter so headers and bodies stay consistent. */
function baseOptions() {
  return {
    standardHeaders: true,
    legacyHeaders: false,
    // In-memory store: per-process. A multi-instance deployment needs a shared
    // store (e.g. Redis) so the budget is global rather than per replica.
    validate: { xForwardedForHeader: false }
  };
}

// --- 1. Global API limiter (/api/*) ----------------------------------------
const apiLimiter = rateLimit({
  ...baseOptions(),
  windowMs: RATE_LIMIT_WINDOW_MS,
  limit: RATE_LIMIT_MAX,
  handler: (req, res) =>
    sendRateLimited(res, 'Too many requests. Please slow down and try again shortly.')
});

// --- 2. Strict auth limiter (/api/users/*, the auth router) ----------------
// /me and the OAuth callback are skipped: the SPA calls them on every load and
// they cost one indexed read, while the credential routes are the brute-force
// surface this cap exists for.
const authLimiter = rateLimit({
  ...baseOptions(),
  windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
  limit: AUTH_RATE_LIMIT_MAX,
  skip: (req) =>
    req.method === 'GET' && (req.path === '/me' || req.path === '/oauth/callback'),
  handler: (req, res) =>
    sendRateLimited(res, 'Too many authentication attempts. Try again in 15 minutes.')
});

// --- 3. Write / mutation limiter -------------------------------------------
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const writeRateLimiter = rateLimit({
  ...baseOptions(),
  windowMs: WRITE_RATE_LIMIT_WINDOW_MS,
  limit: WRITE_RATE_LIMIT_MAX,
  skip: (req) => !WRITE_METHODS.has(req.method),
  // Mounted at app level the limiter runs before authenticate, so this is the
  // client IP in practice; the req.user branch applies if it is later mounted
  // after authentication. Keying on the IP is deliberate: a script can rotate
  // tokens, but not its address.
  keyGenerator: (req) => req.user?.userId || req.ip,
  handler: (req, res) =>
    sendRateLimited(res, 'Too many changes in a short time. Please wait a moment and retry.')
});

// --- 4. Progressive slowdown (/api/*) --------------------------------------
// Delay, not rejection: ordinary browsing is untouched, while a loop that
// ignores Retry-After pays an increasing penalty per request.
const apiSlowDown = slowDown({
  windowMs: SLOW_DOWN_WINDOW_MS,
  delayAfter: SLOW_DOWN_AFTER,
  delayMs: () => SLOW_DOWN_DELAY_MS,
  maxDelayMs: SLOW_DOWN_MAX_MS,
  validate: { delayMs: false }
});

// --- 5. Duplicate-burst guard ----------------------------------------------
/**
 * Rejects an identical submission (same user/IP, same route, same body) inside
 * a short cooldown. Mount after `authenticate` so the key includes the user.
 *
 * A bounded Map is enough: entries expire by timestamp and the table is
 * compacted opportunistically, so a flood cannot grow it without bound.
 */
function burstGuard({ windowMs = BURST_GUARD_MS, message = 'This request was just submitted. Please wait a moment.' } = {}) {
  const seen = new Map();
  const MAX_ENTRIES = 5000;

  return (req, res, next) => {
    const now = Date.now();

    if (seen.size >= MAX_ENTRIES) {
      for (const [key, at] of seen) {
        if (now - at > windowMs) seen.delete(key);
      }
      // Still full of live entries: drop the oldest insertion.
      if (seen.size >= MAX_ENTRIES) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
    }

    const body = JSON.stringify(req.body || {});
    const key = `${req.user?.userId || req.ip}|${req.baseUrl}${req.path}|${body}`;
    const lastSeen = seen.get(key);

    if (lastSeen !== undefined && now - lastSeen < windowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - lastSeen)) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: { code: 'DUPLICATE_SUBMISSION', message },
        timestamp: new Date().toISOString()
      });
    }

    seen.set(key, now);
    return next();
  };
}

module.exports = {
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  AUTH_RATE_LIMIT_MAX,
  WRITE_RATE_LIMIT_MAX,
  apiLimiter,
  authLimiter,
  writeRateLimiter,
  apiSlowDown,
  burstGuard,
  sendRateLimited
};
