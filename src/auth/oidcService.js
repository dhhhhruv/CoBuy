// ============================================================================
// File: src/auth/oidcService.js
// Owner: Dhruv (Database & Auth)
// Purpose: OAuth2 & OpenID Connect (OIDC) service handling provider endpoints,
//          authorization URLs, token exchange, and userinfo retrieval.
// ============================================================================

const crypto = require('crypto');
const { signOAuthState, verifyOAuthState } = require('./authUtils');

// Default provider configuration (Google OIDC endpoints)
const GOOGLE_CONFIG = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
  scopes: ['openid', 'email', 'profile']
};

const DEFAULT_PORT = 5055;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
// Values copied from .env.example or made up for a demo. Google answers these
// with 401 invalid_client, so they are treated as "not configured" instead.
const PLACEHOLDER_PATTERN = /^(mock|test|demo|dummy|fake|placeholder|change-?me|your[_-]|<)/i;

function readClientId() {
  const value = (process.env.OAUTH_GOOGLE_CLIENT_ID || '').trim();
  if (!value || PLACEHOLDER_PATTERN.test(value)) return null;
  return value;
}

function isLoopbackUrl(url) {
  try {
    return LOOPBACK_HOSTS.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The redirect URI must match the port the API is actually listening on,
 * otherwise Google rejects the sign-in. Loopback URIs are therefore derived
 * from PORT instead of being read from a value that can drift; a deployed
 * (non-loopback) origin may still be supplied explicitly.
 */
function getRedirectUri() {
  const configured = (process.env.OAUTH_GOOGLE_REDIRECT_URI || '').trim();
  if (configured && !isLoopbackUrl(configured)) {
    return configured;
  }
  return `http://localhost:${process.env.PORT || DEFAULT_PORT}/api/users/oauth/callback`;
}

function notConfiguredError() {
  const placeholder = (process.env.OAUTH_GOOGLE_CLIENT_ID || '').trim();
  const message = placeholder
    ? `Google OAuth is not configured: OAUTH_GOOGLE_CLIENT_ID is a placeholder ("${placeholder}"). Create an OAuth 2.0 Web application client in Google Cloud Console, then set the real client id and secret.`
    : 'Google OAuth is not configured: set OAUTH_GOOGLE_CLIENT_ID and OAUTH_GOOGLE_CLIENT_SECRET before using OIDC sign-in.';
  const err = new Error(message);
  err.code = 'OAUTH_NOT_CONFIGURED';
  return err;
}

/**
 * Builds the OAuth2 / OIDC authorization URL for redirection.
 *
 * @param {object} params
 * @param {string} params.provider - 'google' or custom
 * @param {string} params.role - Selected system role ('restaurant_owner' or 'supplier')
 * @param {string} params.redirectUri - Callback URL
 * @returns {object} { authorizationUrl, state }
 */
function getAuthorizationUrl({
  provider = 'google',
  role = 'restaurant_owner',
  redirectUri = getRedirectUri()
}) {
  const clientId = readClientId();
  if (!clientId) {
    throw notConfiguredError();
  }

  // The state carries the selected role and a random nonce, signed by this server.
  const state = signOAuthState({ role });

  const queryParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_CONFIG.scopes.join(' '),
    state,
    access_type: 'offline',
    prompt: 'consent'
  });

  return {
    authorizationUrl: `${GOOGLE_CONFIG.authUrl}?${queryParams.toString()}`,
    state,
    provider
  };
}

/**
 * Parses and validates the state parameter from OAuth2 callback.
 * Valid means the server issued it, its signature matches, and it has not expired.
 */
function parseOAuthState(stateString) {
  const decoded = verifyOAuthState(stateString);
  if (!decoded) {
    return {
      valid: false,
      role: 'restaurant_owner',
      csrf: null
    };
  }

  return {
    valid: true,
    role: decoded.role || 'restaurant_owner',
    csrf: decoded.csrf
  };
}

/**
 * Exchanges an authorization code for OIDC identity.
 *
 * Security note: this only ever trusts the provider. There is no mock mode and
 * no simulated fallback — an invalid code, a missing provider configuration or
 * an unverified email fails closed instead of minting a verified identity.
 *
 * @param {string} code - Authorization code from callback
 * @param {string} redirectUri - Must match the redirect_uri used in authorize
 * @returns {Promise<object>} Identity profile: { email, name, sub, provider }
 */
async function exchangeCodeForProfile(code, redirectUri = getRedirectUri()) {
  if (!code || typeof code !== 'string') {
    throw new Error('Authorization code is required');
  }

  const clientId = readClientId();
  const clientSecret = (process.env.OAUTH_GOOGLE_CLIENT_SECRET || '').trim();

  if (!clientId || !clientSecret || PLACEHOLDER_PATTERN.test(clientSecret)) {
    throw notConfiguredError();
  }

  const tokenRes = await fetch(GOOGLE_CONFIG.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    })
  });

  if (!tokenRes.ok) {
    const err = new Error(`OIDC token exchange rejected the authorization code (HTTP ${tokenRes.status})`);
    err.code = 'INVALID_GRANT';
    throw err;
  }

  const tokenData = await tokenRes.json();
  const accessToken = tokenData.access_token;

  // Fetch verified claims from the UserInfo endpoint
  const userinfoRes = await fetch(GOOGLE_CONFIG.userinfoUrl, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!userinfoRes.ok) {
    throw new Error('Failed to fetch OIDC userinfo');
  }

  const profile = await userinfoRes.json();
  if (!profile.email) {
    throw new Error('OIDC userinfo did not include an email address');
  }
  if (profile.email_verified !== true) {
    const err = new Error('OIDC provider did not verify this email address');
    err.code = 'EMAIL_NOT_VERIFIED';
    throw err;
  }

  return {
    email: profile.email,
    name: profile.name || profile.email.split('@')[0],
    sub: profile.sub,
    provider: 'google'
  };
}

module.exports = {
  GOOGLE_CONFIG,
  getRedirectUri,
  getAuthorizationUrl,
  parseOAuthState,
  exchangeCodeForProfile
};
