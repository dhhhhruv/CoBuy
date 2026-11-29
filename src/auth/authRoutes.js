// ============================================================================
// File: src/auth/authRoutes.js
// Owner: Dhruv (Database & Auth)
// Purpose: Router definitions for user registration, login, token rotation,
//          and OAuth2/OIDC federated identity.
// ============================================================================

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const authController = require('./authController');
const { authenticate } = require('./authMiddleware');

/**
 * Per-route limiter: each credential endpoint counts separately, so a burst of
 * failed sign-ins cannot lock the same client out of registration or refresh.
 */
function limiter({ windowMs, max, message }) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({
      success: false,
      error: { code: 'RATE_LIMITED', message },
      timestamp: new Date().toISOString()
    })
  });
}

// Production keeps the strict brute-force limits. Development raises them so a
// local demo that signs in and out of the five seeded accounts from one machine
// is not locked out; AUTH_RATE_LIMIT_MAX overrides both (set it in production).
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

function credentialLimit(productionMax, developmentMax) {
  const override = Number(process.env.AUTH_RATE_LIMIT_MAX);
  if (Number.isFinite(override) && override > 0) return override;
  return IS_PRODUCTION ? productionMax : developmentMax;
}

const loginLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  max: credentialLimit(10, 100),
  message: 'Too many sign-in attempts. Try again in 15 minutes.'
});
const registerLimiter = limiter({
  windowMs: 60 * 60 * 1000,
  max: credentialLimit(10, 100),
  message: 'Too many accounts created from this address. Try again later.'
});
const oauthTokenLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  max: credentialLimit(10, 100),
  message: 'Too many sign-in attempts. Try again in 15 minutes.'
});
const refreshLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  max: credentialLimit(60, 600),
  message: 'Too many token refreshes. Try again shortly.'
});
// Reset requests send email, so they are capped per hour per address to keep an
// attacker from using the endpoint as a mail cannon (or burning the quota).
const passwordResetRequestLimiter = limiter({
  windowMs: 60 * 60 * 1000,
  max: credentialLimit(5, 50),
  message: 'Too many password reset requests. Try again in an hour.'
});
const passwordResetConfirmLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  max: credentialLimit(10, 100),
  message: 'Too many password reset attempts. Try again in 15 minutes.'
});
// Account deletion guesses at a password without a session, so it is capped
// exactly like sign-in.
const accountDeletionLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  max: credentialLimit(5, 50),
  message: 'Too many account deletion attempts. Try again in 15 minutes.'
});

router.use(require('./browserSession'));

// 1. Standard Authentication Routes
router.post('/register', registerLimiter, authController.register);
router.post('/login', loginLimiter, authController.login);
router.post('/refresh', refreshLimiter, authController.refresh);
router.post('/logout', authController.logout);

// 1b. Password reset (forgot password) - public, token-based
router.post(
  '/password-reset/request',
  passwordResetRequestLimiter,
  authController.requestPasswordReset
);
router.post(
  '/password-reset/confirm',
  passwordResetConfirmLimiter,
  authController.resetPassword
);

// 1c. Account deletion - public, because a locked-out or uninstalled user still
// has the right to delete (Play Store requirement). Proven with email + password.
router.post('/account-deletion', accountDeletionLimiter, authController.deleteAccount);

// Sign-in initiation mints a signed state, so it is capped like the other
// credential endpoints instead of being free to hammer.
const oauthAuthorizeLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  max: credentialLimit(30, 300),
  message: 'Too many sign-in attempts. Try again in 15 minutes.'
});

// 2. OAuth2 / OpenID Connect (OIDC) Routes
router.get('/oauth/authorize', oauthAuthorizeLimiter, authController.oauthAuthorize);
router.get('/oauth/callback', authController.oauthCallback);
router.post('/oauth/token', oauthTokenLimiter, authController.oauthToken);
// Browser sign-in redirects land in the SPA with a one-time code, never tokens.
router.post('/oauth/handoff', oauthTokenLimiter, authController.oauthHandoffExchange);

// 3. Protected token verification route
router.get('/me', authenticate, authController.getMe);

module.exports = router;
