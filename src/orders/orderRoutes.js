// ============================================================================
// File: src/orders/orderRoutes.js
// Owner: Dhruv (Database & Auth) & Aggregation Engine
// Purpose: Express router for micro-orders, order history, and payment updates.
// ============================================================================

const express = require('express');
const { authenticate, requireRole } = require('../auth/authMiddleware');
const { validatePathIds } = require('../middleware/security');
const { burstGuard } = require('../middleware/rateLimiters');
const {
  placeOrder,
  editQuantity,
  reportOrder,
  getMyOrders,
  getPoolOrders,
  createPaymentIntent,
  updatePaymentStatus,
  updateDeliveryStatus
} = require('./orderController');

const router = express.Router();

// POST /api/orders — Place atomic micro-order (restaurant owners only).
// burstGuard rejects the same payload twice inside a 2s cooldown, so a retry
// loop or double-click cannot race two transactions at the pool row.
router.post('/', authenticate, requireRole(['restaurant_owner']), burstGuard(), placeOrder);

// GET /api/orders/my — Restaurant owner's micro-order history
router.get('/my', authenticate, requireRole(['restaurant_owner']), getMyOrders);

// Alternative path alias matching contract: GET /api/orders/my-orders
router.get('/my-orders', authenticate, requireRole(['restaurant_owner']), getMyOrders);

// GET /api/orders/pool/:poolId — View all orders in a pool
router.get('/pool/:poolId', authenticate, validatePathIds('poolId'), getPoolOrders);

// POST /api/orders/:id/payment-intent — UPI payee details + app deep links
router.post('/:id/payment-intent', authenticate, requireRole(['restaurant_owner']), validatePathIds('id'), createPaymentIntent);

// PATCH /api/orders/:id/payment — PENDING -> SUBMITTED (kitchen) -> PAID (supplier)
router.patch('/:id/payment', authenticate, validatePathIds('id'), updatePaymentStatus);

// PATCH /api/orders/:id/delivery — Supplier dispatches, kitchen confirms receipt
router.patch('/:id/delivery', authenticate, validatePathIds('id'), updateDeliveryStatus);

router.post('/:id/report', authenticate, requireRole(['restaurant_owner']), validatePathIds('id'), reportOrder);
router.patch('/:id/quantity', authenticate, requireRole(['restaurant_owner']), validatePathIds('id'), editQuantity);
module.exports = router;
