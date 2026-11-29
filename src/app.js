// ============================================================================
// File: src/app.js
// Owner: Dhruv (Database & Auth)
// Purpose: Main Express application server and health-check route.
// ============================================================================

const express = require('express');
const cors = require('cors');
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

// Load environment configuration
dotenv.config();

const app = express();
// 5055 matches .env.example and avoids macOS AirPlay, which occupies 5000.
const PORT = process.env.PORT || 5055;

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

const allowedOrigins = new Set(
  [
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    ...(process.env.CORS_ORIGINS || '').split(',')
  ]
    .map(normalizeOrigin)
    .filter(Boolean)
);

app.use(cors({
  origin(origin, callback) {
    // No Origin header: same-origin navigation, curl, server-to-server.
    return callback(null, !origin || allowedOrigins.has(normalizeOrigin(origin)));
  }
}));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'client')));

// The legal and deletion pages are hash routes in the SPA, but Google's OAuth
// consent screen and the Play Store want plain URLs that resolve without
// JavaScript routing. Serving index.html here lets /privacy, /terms and
// /account-deletion work as real paths.
app.get(['/privacy', '/terms', '/account-deletion'], (req, res) => {
  res.sendFile(path.join(__dirname, 'client', 'index.html'));
});

// ----------------------------------------------------------------------------
// API Routes:
// ----------------------------------------------------------------------------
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
    responsePayload.databaseError = dbStatus.error;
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
  app.listen(PORT, () => {
    console.log(`[CoBuy Backend] Server is running on http://localhost:${PORT}`);
    console.log(`[CoBuy Backend] Health check available at http://localhost:${PORT}/health`);
  });
}

module.exports = app;

