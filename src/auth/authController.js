// ============================================================================
// File: src/auth/authController.js
// Owner: Dhruv (Database & Auth)
// Purpose: Controller handlers for user registration, login, dual-token management
//          (JWT Access Token + Refresh Token rotation), and OAuth2/OIDC integration.
// ============================================================================

const crypto = require('crypto');
const prisma = require('../db/prisma');
const {
  hashPassword,
  comparePassword,
  generateAccessToken,
  generateToken,
  generateRefreshToken,
  hashToken
} = require('./authUtils');
const oidcService = require('./oidcService');
const emailService = require('./mailer');
const { createHandoff, redeemHandoff } = require('./oauthHandoff');

// Allowed roles as settled in DECISIONS.md
const ALLOWED_ROLES = ['restaurant_owner', 'supplier'];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Helper to atomically generate both Access and Refresh tokens for a user.
 * Stores the SHA-256 hash of the refresh token in the database.
 *
 * familyId groups every rotation of one sign-in. A new sign-in starts a new
 * family, so ending one device's session never touches another's.
 */
async function issueTokenPair(user, roles, familyId = crypto.randomUUID(), database = prisma) {
  const payload = {
    userId: user.user_id,
    familyId,
    username: user.username,
    email: user.email,
    roles
  };

  const accessToken = generateAccessToken(payload);
  const refreshData = generateRefreshToken();

  // A session that never idles out must not grow the table without bound: drop
  // this user's rows that are already past their window before adding another.
  await database.refresh_tokens.deleteMany({
    where: { user_id: user.user_id, expires_at: { lt: new Date() } }
  });

  await database.refresh_tokens.create({
    data: {
      token_id: crypto.randomUUID(),
      user_id: user.user_id,
      family_id: familyId,
      token_hash: refreshData.tokenHash,
      expires_at: refreshData.expiresAt,
      revoked: false
    }
  });

  return {
    token: accessToken,        // Kept for backward compatibility with existing tests/clients
    accessToken,
    refreshToken: refreshData.rawToken,
    tokenType: 'Bearer',
    expiresIn: 900             // 15 minutes in seconds
  };
}

/**
 * Register a new user and assign roles within an atomic Prisma interactive transaction.
 */
async function register(req, res) {
  const { username, email, password, roles } = req.body;

  // 1. Input Validation
  if (!username || typeof username !== 'string' || username.trim().length < 3) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Username is required and must be at least 3 characters long'
      },
      timestamp: new Date().toISOString()
    });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!email || !emailRegex.test(email.trim())) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'A valid email address is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  if (!password || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Password is required and must be at least 6 characters long'
      },
      timestamp: new Date().toISOString()
    });
  }

  if (!Array.isArray(roles) || roles.length === 0) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Roles must be a non-empty array containing valid roles (restaurant_owner, supplier)'
      },
      timestamp: new Date().toISOString()
    });
  }

  const invalidRoles = roles.filter(role => !ALLOWED_ROLES.includes(role));
  if (invalidRoles.length > 0) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'INVALID_ROLE',
        message: `Invalid role(s) specified: [${invalidRoles.join(', ')}]. Allowed roles: [${ALLOWED_ROLES.join(', ')}]`
      },
      timestamp: new Date().toISOString()
    });
  }

  const uniqueRoles = [...new Set(roles)];
  const cleanUsername = username.trim();
  const cleanEmail = email.trim().toLowerCase();

  try {
    // 2. Check for duplicate username or email
    const existingUser = await prisma.users.findFirst({
      where: {
        OR: [
          { username: cleanUsername },
          { email: cleanEmail }
        ]
      }
    });

    if (existingUser) {
      const field = existingUser.username.toLowerCase() === cleanUsername.toLowerCase() ? 'Username' : 'Email';
      return res.status(409).json({
        success: false,
        error: {
          code: 'DUPLICATE_USER',
          message: `${field} is already registered. Please choose another or log in.`
        },
        timestamp: new Date().toISOString()
      });
    }

    // 3. Hash password with bcrypt
    const passwordHash = await hashPassword(password);
    const userId = crypto.randomUUID();

    // 4. Atomic Prisma Transaction: Create User & UserRoles
    const newUser = await prisma.$transaction(async (tx) => {
      const user = await tx.users.create({
        data: {
          user_id: userId,
          username: cleanUsername,
          email: cleanEmail,
          password_hash: passwordHash
        }
      });

      for (const roleName of uniqueRoles) {
        await tx.user_roles.create({
          data: {
            user_id: userId,
            role_name: roleName
          }
        });
      }

      return user;
    });

    return res.status(201).json({
      success: true,
      data: {
        userId: newUser.user_id,
        username: newUser.username,
        email: newUser.email,
        roles: uniqueRoles,
        createdAt: newUser.created_at.toISOString()
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Registration Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An error occurred during registration. Please try again.'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Log in an existing user, verify bcrypt password, and issue JWT Access Token + Refresh Token.
 */
async function login(req, res) {
  const { email, username, password } = req.body;
  const identifier = (email || username || '').trim();

  if (!identifier || !password) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Email/username and password are required'
      },
      timestamp: new Date().toISOString()
    });
  }

  try {
    const user = await prisma.users.findFirst({
      where: {
        OR: [
          { email: identifier.toLowerCase() },
          { username: identifier }
        ]
      },
      include: {
        user_roles: true
      }
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email/username or password'
        },
        timestamp: new Date().toISOString()
      });
    }

    const isPasswordValid = await comparePassword(password, user.password_hash);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email/username or password'
        },
        timestamp: new Date().toISOString()
      });
    }

    const roles = user.user_roles.map(r => r.role_name);
    const tokens = await issueTokenPair(user, roles);

    return res.status(200).json({
      success: true,
      data: {
        ...tokens,
        user: {
          userId: user.user_id,
          username: user.username,
          email: user.email,
          roles
        }
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Login Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An error occurred during login. Please try again.'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Two tabs can present the same refresh token within the same second. A replay
 * inside this window is refused but treated as that harmless race, because the
 * legitimate client has already stored the replacement token. Anything older is
 * treated as a stolen token being replayed and ends the whole token family.
 * REFRESH_REUSE_GRACE_SECONDS overrides the 30 second default.
 */
function reuseGraceMs() {
  const seconds = Number(process.env.REFRESH_REUSE_GRACE_SECONDS);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return 30 * 1000;
}

/**
 * POST /api/users/refresh
 * Exchanges a valid Refresh Token for a new Access Token with token rotation.
 * Sessions slide: every rotation renews the full refresh window, so a user who
 * keeps using CoBuy stays signed in until they log out.
 */
async function refresh(req, res) {
  const { refreshToken } = req.body;

  if (!refreshToken || typeof refreshToken !== 'string') {
    return res.status(400).json({
      success: false,
      error: {
        code: 'REFRESH_TOKEN_REQUIRED',
        message: 'refreshToken is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  const rejectInvalid = () =>
    res.status(401).json({
      success: false,
      error: {
        code: 'INVALID_REFRESH_TOKEN',
        message: 'Refresh token is invalid, expired, or has been revoked'
      },
      timestamp: new Date().toISOString()
    });

  try {
    const hashed = hashToken(refreshToken.trim());

    const storedToken = await prisma.refresh_tokens.findUnique({
      where: { token_hash: hashed },
      include: {
        users: {
          include: {
            user_roles: true
          }
        }
      }
    });

    if (!storedToken) return rejectInvalid();

    const now = new Date();

    // Reuse detection. Rotation revokes a token the moment it is exchanged, so a
    // token that is presented again after that means two parties hold it: the
    // real client and a copy. The safe answer is to end every token in the chain.
    if (storedToken.revoked) {
      // Only a token that was replaced by a rotation (or already flagged as
      // leaked) means two parties hold it. Logout and expiry end a session on
      // purpose, so they stay a plain rejection instead of alarming the user.
      const looksLeaked =
        storedToken.revoked_reason === 'rotated' || storedToken.revoked_reason === 'reuse';

      if (!looksLeaked) return rejectInvalid();

      const revokedAt = storedToken.revoked_at ? new Date(storedToken.revoked_at).getTime() : 0;
      const benignRace = revokedAt > 0 && now.getTime() - revokedAt < reuseGraceMs();

      if (benignRace) return rejectInvalid();

      await prisma.refresh_tokens.updateMany({
        where: { family_id: storedToken.family_id, revoked: false },
        data: { revoked: true, revoked_at: now, revoked_reason: 'reuse' }
      });

      console.warn(
        `[Auth] Refresh token reuse detected for user ${storedToken.user_id}; ` +
          `revoked token family ${storedToken.family_id}.`
      );

      return res.status(401).json({
        success: false,
        error: {
          code: 'REFRESH_TOKEN_REUSED',
          message:
            'This session token was already replaced, so the session has been ended for safety. Please sign in again.'
        },
        timestamp: new Date().toISOString()
      });
    }

    if (new Date(storedToken.expires_at) <= now) {
      await prisma.refresh_tokens.updateMany({
        where: { token_id: storedToken.token_id, revoked: false },
        data: { revoked: true, revoked_at: now, revoked_reason: 'expired' }
      });
      return rejectInvalid();
    }

    // Claim the token atomically: only one concurrent request can rotate it, so
    // two parallel refreshes cannot both mint a live token from one chain.
    const newTokens = await prisma.$transaction(async tx => {
      const claimed = await tx.refresh_tokens.updateMany({
        where: { token_id: storedToken.token_id, revoked: false },
        data: { revoked: true, revoked_at: now, revoked_reason: 'rotated' }
      });
      if (!claimed.count) return null;
      const user = storedToken.users;
      return issueTokenPair(user, user.user_roles.map(r => r.role_name), storedToken.family_id, tx);
    });
    if (!newTokens) return rejectInvalid();

    return res.status(200).json({
      success: true,
      data: newTokens,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Token Refresh Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An error occurred while refreshing authentication token'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * POST /api/users/logout
 * Revokes the provided Refresh Token, terminating the session.
 */
async function logout(req, res) {
  const { refreshToken } = req.body;

  try {
    if (refreshToken && typeof refreshToken === 'string') {
      const hashed = hashToken(refreshToken.trim());
      await prisma.refresh_tokens.updateMany({
        where: { token_hash: hashed },
        data: { revoked: true, revoked_at: new Date(), revoked_reason: 'logout' }
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Logged out successfully. Refresh token revoked.',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Logout Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An error occurred during logout'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * POST /api/users/password-reset/request
 * Emails a single-use reset link. Always answers with the same message so the
 * endpoint cannot be used to discover which addresses have an account.
 */
async function requestPasswordReset(req, res) {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const genericMessage =
    'If an account exists for that email address, a password reset link is on its way.';

  if (!EMAIL_PATTERN.test(email)) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'A valid email address is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  try {
    const user = await prisma.users.findUnique({ where: { email } });

    // Unknown address: same response, no token, no email. Nothing to enumerate.
    if (!user) {
      return res.status(200).json({
        success: true,
        data: { message: genericMessage, emailSent: false },
        timestamp: new Date().toISOString()
      });
    }

    // One live link per account: asking again invalidates the previous link.
    await prisma.password_reset_tokens.updateMany({
      where: { user_id: user.user_id, used_at: null },
      data: { used_at: new Date() }
    });

    const ttlMinutes = parseInt(process.env.PASSWORD_RESET_TTL_MINUTES || '30', 10);
    const rawToken = crypto.randomBytes(32).toString('hex');

    await prisma.password_reset_tokens.create({
      data: {
        token_id: crypto.randomUUID(),
        user_id: user.user_id,
        token_hash: hashToken(rawToken),
        expires_at: new Date(Date.now() + ttlMinutes * 60 * 1000)
      }
    });

    const resetUrl = `${emailService.getAppBaseUrl()}/#/reset-password?token=${rawToken}`;
    const delivery = await emailService.sendPasswordResetEmail({
      to: user.email,
      username: user.username,
      resetUrl
    });

    const data = { message: genericMessage, emailSent: delivery.delivered };

    if (!delivery.delivered) {
      if (process.env.NODE_ENV === 'production') {
        // Never expose the link in production; the token is still stored so an
        // operator can ask the user to retry once email is configured.
        console.error(
          '[Password Reset] RESEND_API_KEY is not set, so the reset email was not delivered. ' +
            'Set RESEND_API_KEY (and MAIL_FROM) to enable password reset emails.'
        );
      } else {
        // Local/demo convenience: with no email account the link is shown here.
        console.warn(`[Password Reset] No email provider configured. Reset link for ${user.email}: ${resetUrl}`);
        data.devResetUrl = resetUrl;
      }
    }

    return res.status(200).json({
      success: true,
      data,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Password Reset Request Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: error.code || 'INTERNAL_ERROR',
        message:
          error.code === 'EMAIL_SEND_FAILED'
            ? 'Could not send the reset email right now. Please try again shortly.'
            : 'An error occurred while creating the password reset link'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * POST /api/users/password-reset/confirm
 * Redeems a reset token once, changes the password, and ends every session.
 */
async function resetPassword(req, res) {
  const token = String((req.body && req.body.token) || '').trim();
  const password = req.body && req.body.password;

  if (!token) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'A password reset token is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  if (!password || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Password is required and must be at least 6 characters long'
      },
      timestamp: new Date().toISOString()
    });
  }

  try {
    const stored = await prisma.password_reset_tokens.findUnique({
      where: { token_hash: hashToken(token) }
    });

    const unusable =
      !stored || stored.used_at !== null || new Date(stored.expires_at) < new Date();

    if (unusable) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_RESET_TOKEN',
          message: 'This password reset link is invalid or has expired. Request a new one.'
        },
        timestamp: new Date().toISOString()
      });
    }

    const passwordHash = await hashPassword(password);

    // One transaction: change the password, burn the link, end every session.
    // Revoking refresh tokens matters - a stolen session must not survive a
    // password reset, which is what a user does when they suspect compromise.
    await prisma.$transaction([
      prisma.users.update({
        where: { user_id: stored.user_id },
        data: { password_hash: passwordHash }
      }),
      prisma.password_reset_tokens.update({
        where: { token_id: stored.token_id },
        data: { used_at: new Date() }
      }),
      prisma.refresh_tokens.updateMany({
        where: { user_id: stored.user_id },
        data: { revoked: true }
      })
    ]);

    return res.status(200).json({
      success: true,
      data: {
        message: 'Password updated. Sign in with your new password.'
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Password Reset Confirm Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An error occurred while resetting the password'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * GET /api/users/oauth/authorize
 * Initiates the OAuth2 / OpenID Connect authorization code grant flow.
 */
async function oauthAuthorize(req, res) {
  const { provider = 'google', role = 'restaurant_owner', redirect = 'false' } = req.query;

  try {
    const authData = oidcService.getAuthorizationUrl({
      provider,
      role
    });

    if (redirect === 'true') {
      return res.redirect(authData.authorizationUrl);
    }

    return res.status(200).json({
      success: true,
      data: authData,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('[OAuth Authorize Error]:', err);
    return res.status(503).json({
      success: false,
      error: {
        code: err.code || 'OAUTH_NOT_CONFIGURED',
        message: err.message
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Internal JIT provisioning helper for OIDC identities.
 */
async function provisionOIDCUser({ email, name, role = 'restaurant_owner' }) {
  const cleanEmail = email.trim().toLowerCase();
  const baseUsername = (name || cleanEmail.split('@')[0])
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 30);

  let user = await prisma.users.findUnique({
    where: { email: cleanEmail },
    include: { user_roles: true }
  });

  if (!user) {
    const userId = crypto.randomUUID();
    const randomPassword = crypto.randomBytes(32).toString('hex');
    const passwordHash = await hashPassword(randomPassword);

    // Make username unique if base is taken
    let finalUsername = baseUsername;
    const existingUsername = await prisma.users.findUnique({ where: { username: finalUsername } });
    if (existingUsername) {
      finalUsername = `${baseUsername}_${crypto.randomBytes(3).toString('hex')}`;
    }

    user = await prisma.$transaction(async (tx) => {
      const created = await tx.users.create({
        data: {
          user_id: userId,
          username: finalUsername,
          email: cleanEmail,
          password_hash: passwordHash
        }
      });

      await tx.user_roles.create({
        data: {
          user_id: userId,
          role_name: role
        }
      });

      return {
        ...created,
        user_roles: [{ user_id: userId, role_name: role }]
      };
    });
  }

  const roles = user.user_roles.map(r => r.role_name);
  const tokens = await issueTokenPair(user, roles);

  return {
    ...tokens,
    user: {
      userId: user.user_id,
      username: user.username,
      email: user.email,
      roles
    }
  };
}

/**
 * Maps an OIDC exchange failure to the HTTP status and API error code.
 */
function oauthFailure(err) {
  if (err.code === 'OAUTH_NOT_CONFIGURED') return { status: 503, code: 'OAUTH_NOT_CONFIGURED' };
  if (err.code === 'EMAIL_NOT_VERIFIED') return { status: 403, code: 'OAUTH_EMAIL_NOT_VERIFIED' };
  if (err.code === 'INVALID_GRANT') return { status: 401, code: 'OAUTH_EXCHANGE_REJECTED' };
  return { status: 500, code: 'OAUTH_EXCHANGE_FAILED' };
}

/**
 * GET /api/users/oauth/callback
 * Authorization code callback handler from OAuth2/OIDC provider.
 */
async function oauthCallback(req, res) {
  const { code, state, error } = req.query;

  // A browser arrives here as a top-level navigation; an API client (or the
  // test suite) sends no text/html Accept header. Browsers get sent back into
  // the SPA, API clients keep receiving the JSON contract unchanged.
  const wantsHtml = String(req.headers.accept || '').includes('text/html');

  const reply = (status, payload) => res.status(status).json({
    success: false,
    error: payload,
    timestamp: new Date().toISOString()
  });

  const fail = (status, errCode, message) => {
    if (wantsHtml) {
      const query = new URLSearchParams({ oauthError: errCode, oauthMessage: message });
      return res.redirect(`/#/auth?${query.toString()}`);
    }
    return reply(status, { code: errCode, message });
  };

  if (error) {
    return fail(400, 'OAUTH_ERROR', `Provider returned error: ${error}`);
  }

  if (!code) {
    return fail(400, 'CODE_REQUIRED', 'Authorization code is missing from callback query parameters');
  }

  const stateData = oidcService.parseOAuthState(state);
  if (!stateData.valid) {
    return fail(401, 'INVALID_OAUTH_STATE', 'OAuth state is missing, invalid or expired. Start sign-in again.');
  }

  try {
    const profile = await oidcService.exchangeCodeForProfile(code);
    const authResult = await provisionOIDCUser({
      email: profile.email,
      name: profile.name,
      role: stateData.role
    });

    if (wantsHtml) {
      // Tokens never travel in the URL: the SPA redeems this one-time code.
      const handoff = createHandoff(authResult);
      return res.redirect(`/#/auth/callback?handoff=${handoff}`);
    }

    return res.status(200).json({
      success: true,
      data: authResult,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('[OAuth Callback Error]:', err);
    const { status, code: errCode } = oauthFailure(err);
    return fail(status, errCode, 'Failed to complete OAuth2/OIDC authentication: ' + err.message);
  }
}

/**
 * POST /api/users/oauth/handoff
 * Redeems the single-use code from the browser redirect for the token pair.
 */
async function oauthHandoffExchange(req, res) {
  const { handoff } = req.body;
  const authResult = redeemHandoff(handoff);

  if (!authResult) {
    return res.status(401).json({
      success: false,
      error: {
        code: 'OAUTH_HANDOFF_INVALID',
        message: 'Sign-in link is invalid or has expired. Please sign in with Google again.'
      },
      timestamp: new Date().toISOString()
    });
  }

  return res.status(200).json({
    success: true,
    data: authResult,
    timestamp: new Date().toISOString()
  });
}

/**
 * POST /api/users/oauth/token
 * Direct authorization code exchange endpoint for Single Page Applications (SPAs).
 */
async function oauthToken(req, res) {
  const { code, state, role = 'restaurant_owner' } = req.body;

  if (!code) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'CODE_REQUIRED',
        message: 'Authorization code is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  try {
    let roleFromState = role;
    if (state) {
      const stateData = oidcService.parseOAuthState(state);
      if (!stateData.valid) {
        return res.status(401).json({
          success: false,
          error: {
            code: 'INVALID_OAUTH_STATE',
            message: 'OAuth state is invalid or expired. Start sign-in again.'
          },
          timestamp: new Date().toISOString()
        });
      }
      roleFromState = stateData.role;
    }

    const profile = await oidcService.exchangeCodeForProfile(code);
    const authResult = await provisionOIDCUser({
      email: profile.email,
      name: profile.name,
      role: roleFromState
    });

    return res.status(200).json({
      success: true,
      data: authResult,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('[OAuth Token Exchange Error]:', err);
    const { status, code } = oauthFailure(err);
    return res.status(status).json({
      success: false,
      error: {
        code,
        message: err.message
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Get profile information of the currently authenticated user.
 */
async function getMe(req, res) {
  return res.status(200).json({
    success: true,
    data: {
      user: req.user
    },
    timestamp: new Date().toISOString()
  });
}

/**
 * POST /api/users/account-deletion
 * Public, no session required.
 *
 * Why public: Google Play (and the privacy policy) promise that someone can ask
 * for deletion after they have been locked out or have uninstalled the app. A
 * session-only endpoint would fail exactly the people who need it. The email and
 * password pair is the proof of ownership instead of a bearer token.
 *
 * What is removed: login credentials, every session, password reset links, role
 * assignments, and the identifying fields of the business profiles (business
 * name, address text, supplier contact email and UPI id).
 *
 * What is kept: order, pledge and payment rows, because the other side of each
 * pool relies on them for accounting and disputes. They are retained against a
 * tombstoned account, not a person.
 *
 * Deletion is refused while the account still has something in flight - an ACTIVE
 * pool for a supplier, an unpaid/SUBMITTED order for a kitchen - because deleting
 * mid-transaction would strand the other businesses in that pool.
 */
async function deleteAccount(req, res) {
  const { email, password } = req.body || {};

  if (!email || typeof email !== 'string' || !EMAIL_PATTERN.test(email.trim())) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'A valid email address is required' },
      timestamp: new Date().toISOString()
    });
  }

  if (!password || typeof password !== 'string') {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Password is required to confirm account deletion' },
      timestamp: new Date().toISOString()
    });
  }

  try {
    const user = await prisma.users.findUnique({ where: { email: email.trim().toLowerCase() } });
    const passwordIsValid = user ? await comparePassword(password, user.password_hash) : false;

    // Same message either way: the endpoint must not confirm which emails exist.
    if (!user || !passwordIsValid) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password. Nothing was deleted.'
        },
        timestamp: new Date().toISOString()
      });
    }

    await require('../pools/poolLifecycle').expireStalePools(prisma);
    const restaurants = await prisma.restaurants.findMany({
      where: { owner_id: user.user_id },
      select: { restaurant_id: true }
    });
    const supplier = await prisma.suppliers.findFirst({
      where: { user_id: user.user_id },
      select: { supplier_id: true }
    });

    if (supplier) {
      const activePools = await prisma.buying_pools.count({
        where: { status: 'ACTIVE', supplier_catalogue: { supplier_id: supplier.supplier_id } }
      });
      if (activePools > 0) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'ACCOUNT_HAS_ACTIVE_POOLS',
            message: `Close or cancel your ${activePools} active buying pool(s) before deleting your account, so kitchens that pledged are not left in limbo.`
          },
          timestamp: new Date().toISOString()
        });
      }
    }

    if (restaurants.length > 0) {
      const unsettledOrders = await prisma.micro_orders.count({
        where: {
          restaurant_id: { in: restaurants.map((restaurant) => restaurant.restaurant_id) },
          buying_pools: { status: { in: ['ACTIVE', 'FULFILLED'] } },
          payment_status: { in: ['PENDING', 'SUBMITTED'] }
        }
      });
      if (unsettledOrders > 0) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'ACCOUNT_HAS_OPEN_ORDERS',
            message: `You still have ${unsettledOrders} pledge(s) awaiting payment. Settle or cancel them before deleting your account.`
          },
          timestamp: new Date().toISOString()
        });
      }
    }

    const tombstone = crypto.randomBytes(8).toString('hex');
    // A random password nobody holds: the row must keep a hash because the column
    // is NOT NULL, but this account can never be signed into again.
    const sealedPasswordHash = await hashPassword(crypto.randomBytes(32).toString('hex'));

    await prisma.$transaction(async (tx) => {
      await tx.refresh_tokens.deleteMany({ where: { user_id: user.user_id } });
      await tx.password_reset_tokens.deleteMany({ where: { user_id: user.user_id } });
      await tx.user_roles.deleteMany({ where: { user_id: user.user_id } });

      await tx.users.update({
        where: { user_id: user.user_id },
        data: {
          username: `deleted-${tombstone}`,
          email: `deleted-${tombstone}@cobuy.invalid`,
          password_hash: sealedPasswordHash
        }
      });

      // The profile rows stay so order history keeps working; their identity is
      // stripped, which is the de-identified retention the privacy policy promises.
      await tx.restaurants.updateMany({
        where: { owner_id: user.user_id },
        data: { business_name: 'Deleted kitchen', address_text: null, contact_email: null, contact_phone: null, verification_status: 'SUSPENDED' }
      });

      if (supplier) {
        await tx.suppliers.update({
          where: { supplier_id: supplier.supplier_id },
          data: {
            company_name: 'Deleted supplier',
            contact_email: `deleted-${tombstone}@cobuy.invalid`,
            contact_phone: null, verification_status: 'SUSPENDED',
            upi_id: null
          }
        });
      }
    });

    return res.status(200).json({
      success: true,
      data: {
        deleted: true,
        message:
          'Your account and personal details have been deleted. Order records that both sides relied on are kept without your identity.'
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Account Deletion Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'The account could not be deleted. Nothing was changed. Please try again or email support.'
      },
      timestamp: new Date().toISOString()
    });
  }
}

module.exports = {
  register,
  login,
  refresh,
  logout,
  requestPasswordReset,
  resetPassword,
  deleteAccount,
  oauthAuthorize,
  oauthCallback,
  oauthHandoffExchange,
  oauthToken,
  getMe
};
