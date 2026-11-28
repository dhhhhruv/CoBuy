// ============================================================================
// File: src/auth/oauthHandoff.js
// Purpose: Short-lived, single-use handoff codes for browser OAuth sign-in.
//
// Why this exists: the OAuth callback runs as a top-level browser navigation, so
// the server cannot hand JSON tokens straight back to the SPA. Putting access or
// refresh tokens in the redirect URL would leak them into history and logs, so
// the callback stores the token pair behind a random code (60 s, single use) and
// the SPA redeems it with a same-origin POST. Codes live in process memory: a
// multi-instance deployment needs a shared store instead (documented limitation).
// ============================================================================

const crypto = require('crypto');

const TTL_MS = 60 * 1000;
const MAX_PENDING = 500;
const pending = new Map();

function prune(now) {
  for (const [code, entry] of pending) {
    if (entry.expiresAt <= now) pending.delete(code);
  }
  while (pending.size >= MAX_PENDING) {
    pending.delete(pending.keys().next().value);
  }
}

function createHandoff(payload) {
  const now = Date.now();
  prune(now);
  const code = crypto.randomBytes(24).toString('hex');
  pending.set(code, { payload, expiresAt: now + TTL_MS });
  return code;
}

/** Redeems a code exactly once. Returns null when unknown, used or expired. */
function redeemHandoff(code) {
  if (!code || typeof code !== 'string') return null;
  const entry = pending.get(code);
  if (!entry) return null;
  pending.delete(code);
  if (entry.expiresAt <= Date.now()) return null;
  return entry.payload;
}

module.exports = { createHandoff, redeemHandoff, TTL_MS };
