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
const { createHandoff, redeemHandoff } = require('./oauthHandoff');

// Allowed roles as settled in DECISIONS.md
const ALLOWED_ROLES = ['restaurant_owner', 'supplier'];

/**
 * Helper to atomically generate both Access and Refresh tokens for a user.
 * Stores the SHA-256 hash of the refresh token in the database.
 *
 * familyId groups every rotation of one sign-in. A new sign-in starts a new
 * family, so ending one device's session never touches another's.
 */
async function issueTokenPair(user, roles, familyId = crypto.randomUUID()) {
  const payload = {
    userId: user.user_id,
    username: user.username,
    email: user.email,
    roles
  };

  const accessToken = generateAccessToken(payload);
  const refreshData = generateRefreshToken();

  // A session that never idles out must not grow the table without bound: drop
  // this user's rows that are already past their window before adding another.
  await prisma.refresh_tokens.deleteMany({
    where: { user_id: user.user_id, expires_at: { lt: new Date() } }
  });

  await prisma.refresh_tokens.create({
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
      const revokedAt = storedToken.revoked_at ? new Date(storedToken.revoked_at).getTime() : 0;
      const benignRace = revokedAt > 0 && now.getTime() - revokedAt < reuseGraceMs();

      if (benignRace) return rejectInvalid();

      await prisma.refresh_tokens.updateMany({
        where: { family_id: storedToken.family_id, revoked: false },
        data: { revoked: true, revoked_at: now }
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
        data: { revoked: true, revoked_at: now }
      });
      return rejectInvalid();
    }

    // Claim the token atomically: only one concurrent request can rotate it, so
    // two parallel refreshes cannot both mint a live token from one chain.
    const claimed = await prisma.refresh_tokens.updateMany({
      where: { token_id: storedToken.token_id, revoked: false },
      data: { revoked: true, revoked_at: now }
    });

    if (claimed.count === 0) return rejectInvalid();

    const user = storedToken.users;
    const roles = user.user_roles.map(r => r.role_name);

    // Same family, fresh window: this is the rotation that keeps the user signed in.
    const newTokens = await issueTokenPair(user, roles, storedToken.family_id);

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
        data: { revoked: true, revoked_at: new Date() }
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

module.exports = {
  register,
  login,
  refresh,
  logout,
  oauthAuthorize,
  oauthCallback,
  oauthHandoffExchange,
  oauthToken,
  getMe
};
