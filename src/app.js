// ============================================================================
// File: src/app.js
// Owner: Dhruv (Database & Auth)
// Purpose: Main Express application server and health-check route.
// ============================================================================

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const dotenv = require('dotenv');
const path = require('path');
const { testConnection } = require('./db/connection');
const prisma = require('./db/prisma');
const authRoutes = require('./auth/authRoutes');
const restaurantRoutes = require('./profiles/restaurantRoutes');
const supplierRoutes = require('./profiles/supplierRoutes');
const productRoutes = require('./catalogue/productRoutes');
const catalogueRoutes = require('./catalogue/catalogueRoutes');
const poolRoutes = require('./pools/poolRoutes');
const orderRoutes = require('./orders/orderRoutes');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { rejectUnsafePayloads, noStoreApiResponses } = require('./middleware/security');

// Load environment configuration
dotenv.config();

const app = express();
// 5055 matches .env.example and avoids macOS AirPlay, which occupies 5000.
const PORT = process.env.PORT || 5055;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Express advertises itself in every response by default; no reason to.
app.disable('x-powered-by');

// Behind a reverse proxy or load balancer, set TRUST_PROXY=1 so req.ip - and the
// auth rate limiters keyed on it - see the real client instead of the proxy.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

// ----------------------------------------------------------------------------
// Middleware Explanation (Viva Notes):
// 1. cors(): Allow-list only. The SPA is served from this same origin, so no
//    cross-origin access is needed in production. Additional trusted origins
//    must be listed explicitly in CORS_ORIGINS (comma separated).
// 2. express.json(): Built-in body parser that converts raw incoming JSON payloads
//    in the HTTP request body into accessible JavaScript objects on req.body.
// 3. express.static(): Serves Debangshu's SPA frontend from src/client.
// ----------------------------------------------------------------------------
const normalizeOrigin = (origin) => String(origin).trim().replace(/\/+$/, '').toLowerCase();

// CLIENT_URL is the canonical deployment origin; APP_BASE_URL is the app's own
// public origin (they are the same when the SPA is served by this server). Both
// accept a comma-separated list so preview and production can share a host.
const configuredOrigins = [
  process.env.CLIENT_URL,
  process.env.APP_BASE_URL,
  process.env.CORS_ORIGINS
]
  .flatMap((value) => String(value || '').split(','))
  .map((value) => value.trim())
  .filter(Boolean);

const allowedOrigins = new Set(
  [
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    ...configuredOrigins
  ]
    .map(normalizeOrigin)
    .filter(Boolean)
);

app.use(cors({
  origin(origin, callback) {
    // No Origin header: same-origin navigation, curl, server-to-server.
    return callback(null, !origin || allowedOrigins.has(normalizeOrigin(origin)));
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CoBuy-Session'],
  maxAge: 600
}));

// Secure response headers. The CSP lists exactly the third parties the UI uses
// (Leaflet from unpkg, OpenStreetMap tiles, Photon geocoding); everything else
// is same-origin. Inline scripts were moved to js/theme-init.js so script-src
// does not need 'unsafe-inline'. HSTS/upgrade-insecure-requests stay off over
// plain HTTP in development, where they would break the local preview.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://unpkg.com'],
      // theme.css imports the two UI fonts from Google Fonts.
      styleSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com', 'https://fonts.googleapis.com'],
      imgSrc: ["'self'", 'data:', 'https://*.tile.openstreetmap.fr', 'https://unpkg.com'],
      connectSrc: ["'self'", 'https://photon.komoot.io'],
      fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      ...(IS_PRODUCTION ? { upgradeInsecureRequests: [] } : {})
    }
  },
  // The SPA loads no cross-origin embeds that need COEP, and enabling it would
  // block the map tiles.
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'no-referrer' }
}));

// 100 kb is far above any real payload (the largest is a pool creation) and
// below anything that could be used to exhaust memory.
app.use(express.json({ limit: '100kb' }));

// Rejects operator-shaped payloads ({"$ne":null}), nested objects and array
// parameter pollution before any controller or query sees them.
app.use(rejectUnsafePayloads);
app.use(express.static(path.join(__dirname, 'client')));

// The legal and deletion pages are hash routes in the SPA, but Google's OAuth
// consent screen and the Play Store want plain URLs that resolve without
// JavaScript routing. Serving index.html here lets /privacy, /terms and
// /account-deletion work as real paths.
app.get(['/privacy', '/terms', '/account-deletion'], (req, res) => {
  res.sendFile(path.join(__dirname, 'client', 'index.html'));
});

// ----------------------------------------------------------------------------
// Global API Rate Limiter:
// Protects all /api/* endpoints (discovery, orders, catalogue, profiles) from
// automated scraping and bot floods. Auth routes still enforce stricter
// per-endpoint credential limits on top of this.
// ----------------------------------------------------------------------------
const apiRateLimitOverride = Number(process.env.API_RATE_LIMIT_MAX);
const apiRateLimitMax = Number.isFinite(apiRateLimitOverride) && apiRateLimitOverride > 0
  ? apiRateLimitOverride
  : (IS_PRODUCTION ? 200 : 1000);

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: apiRateLimitMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please slow down and try again shortly.'
    },
    timestamp: new Date().toISOString()
  })
});

// ----------------------------------------------------------------------------
// API Routes:
// ----------------------------------------------------------------------------
app.use('/api', noStoreApiResponses);
app.use('/api', apiLimiter);
app.use('/api/reviews', require('./profiles/reviews'));
app.use('/api/users', authRoutes);
app.use('/api/restaurants', restaurantRoutes);
app.use('/api/suppliers', supplierRoutes);
app.use('/api/products', productRoutes);
app.use('/api/catalogue', catalogueRoutes);
app.use('/api/pools', poolRoutes);
app.use('/api/orders', orderRoutes);

// ----------------------------------------------------------------------------
// Health Check Route: GET /health
// Purpose: Verifies whether the Node.js API server is running and whether
// it can successfully reach and query the MySQL database.
// ----------------------------------------------------------------------------
app.get('/health', async (req, res) => {
  const dbStatus = await testConnection();

  const responsePayload = {
    status: dbStatus.connected ? 'healthy' : 'degraded',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    services: {
      apiServer: 'UP',
      database: dbStatus.connected ? 'CONNECTED' : 'DISCONNECTED'
    }
  };

  if (!dbStatus.connected) {
    responsePayload.databaseError = IS_PRODUCTION ? 'Database unavailable' : dbStatus.error;
    // Return 503 Service Unavailable if database is unreachable
    return res.status(503).json(responsePayload);
  }

  return res.status(200).json(responsePayload);
});

// ----------------------------------------------------------------------------
// 404 Route Not Found & Global Centralized Error Handler
// ----------------------------------------------------------------------------
app.use(notFoundHandler);
app.use(errorHandler);

// Start the server if this file is executed directly
if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`[CoBuy Backend] Server is running on http://localhost:${PORT}`);
    console.log(`[CoBuy Backend] Health check available at http://localhost:${PORT}/health`);
  });

  const shutdown = (signal) => {
    console.log(`[CoBuy Backend] ${signal} received; closing HTTP server...`);
    server.close(async () => {
      try {
        await prisma.$disconnect();
      } catch (err) {
        // Ignore disconnect errors on shutdown
      }
      process.exit(0);
    });
    // Force exit if connections hang beyond 10 seconds
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;

