// ============================================================================
// File: src/orders/orderController.js
// Owner: Dhruv (Database & Auth) & Aggregation Engine
// Purpose: Micro-orders lifecycle, atomic quantity updates, payment status
//          transitions, and order history queries matching API_CONTRACT.md.
// ============================================================================

const crypto = require('crypto');
const prisma = require('../db/prisma');
const { AppError } = require('../middleware/errorHandler');
const lifecycle = require('../pools/poolLifecycle');
const { PLEDGE_RADIUS_METERS } = require('../utils/geoUtils');
const { readIdentifier } = require('../middleware/security');

// Delivery lifecycle: the supplier dispatches a fulfilled order and the kitchen
// confirms receipt. It is deliberately separate from payment_status.
const DELIVERY_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  DISPATCHED: 'DISPATCHED',
  RECEIVED: 'RECEIVED'
});
const DELIVERY_STATUS_VALUES = Object.freeze(Object.values(DELIVERY_STATUSES));

// Payment lifecycle: PENDING -> SUBMITTED (kitchen paid by UPI and recorded the
// UTR) -> PAID (supplier verified the credit). No gateway is integrated, so the
// supplier's verification is the settlement step.
const PAYMENT_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  SUBMITTED: 'SUBMITTED',
  PAID: 'PAID'
});
const PAYMENT_STATUS_VALUES = Object.freeze(Object.values(PAYMENT_STATUSES));

// UPI UTR / bank reference: 6-40 letters, digits or dashes.
const PAYMENT_REFERENCE_PATTERN = /^[A-Z0-9-]{6,40}$/;

// Upper bound for one pledge. Quantities are DECIMAL(10,2), so without a ceiling
// a single request could book five figures' worth of goods or overflow the
// column. Overfill itself is an accepted policy (Decision 6); this only stops
// absurd values that no wholesale order would ever contain.
const MAX_SINGLE_PLEDGE_QTY = Number(process.env.MAX_PLEDGE_QTY || 100000);

// A pool may overfill, but not without bound: beyond this multiple of its MOQ the
// pledge is refused as a capacity breach rather than silently inflating the pool.
const MAX_OVERFILL_MULTIPLIER = Number(process.env.POOL_MAX_OVERFILL_MULTIPLIER || 3);

// Limited-time edit window for micro-orders: lets kitchens fix typos/misclicks
// right after pledging without allowing last-minute pull-outs near pool expiry.
const ORDER_EDIT_WINDOW_MINUTES = Number(process.env.ORDER_EDIT_WINDOW_MINUTES || 15);
const ORDER_EDIT_EXPIRY_CUTOFF_MINUTES = Number(process.env.ORDER_EDIT_EXPIRY_CUTOFF_MINUTES || 30);

/**
 * Builds the UPI intent for an unpaid order. The supplier's VPA is the payee;
 * the server composes the link so the browser cannot redirect money elsewhere.
 */
function buildUpiIntent({ order, supplier, productName }) {
  const vpa = supplier.upi_id;
  const payeeName = supplier.company_name;
  const amount = Number(order.pledged_amount).toFixed(2);
  const transactionRef = `COBUY${order.order_id.replace(/-/g, '').slice(0, 10).toUpperCase()}`;
  const note = `CoBuy ${productName || 'order'}`;

  const params = new URLSearchParams({
    pa: vpa,
    pn: payeeName,
    am: amount,
    cu: 'INR',
    tn: note,
    tr: transactionRef
  }).toString();

  // App-specific schemes open the installed UPI app directly; `upi://` lets the
  // OS show its own app chooser (same behaviour Zomato/Swiggy rely on).
  const apps = [
    { id: 'gpay', label: 'Google Pay', uri: `tez://upi/pay?${params}` },
    { id: 'phonepe', label: 'PhonePe', uri: `phonepe://pay?${params}` },
    { id: 'paytm', label: 'Paytm', uri: `paytmmp://pay?${params}` },
    { id: 'any', label: 'Another UPI app', uri: `upi://pay?${params}` }
  ];

  return { vpa, payeeName, amount: Number(amount), note, transactionRef, upiUri: `upi://pay?${params}`, apps };
}

/** Shared response shape for order mutations, including tracking timestamps. */
function orderPayload(order) {
  return {
    orderId: order.order_id,
    poolId: order.pool_id,
    restaurantId: order.restaurant_id,
    requestedQty: Number(order.requested_qty),
    pledgedAmount: Number(order.pledged_amount),
    paymentStatus: order.payment_status,
    paymentReference: order.payment_reference || null,
    deliveryStatus: order.delivery_status,
    createdAt: order.created_at,
    paidAt: order.paid_at || null,
    dispatchedAt: order.dispatched_at || null,
    receivedAt: order.received_at || null
  };
}

/**
 * POST /api/orders
 * Places a micro-order into an ACTIVE pool atomically inside an InnoDB transaction.
 * Enforces:
 *  - Restaurant ownership authentication
 *  - 5 km cluster proximity check
 *  - Single order per restaurant per pool constraint
 *  - Atomic quantity increment and automatic FULFILLED status flip
 */
async function placeOrder(req, res, next) {
  try {
    const body = req.body || {};
    const { requestedQty } = body;

    // Ids arrive in the body here, so they are re-validated as identifiers: an
    // object such as {"$ne": null} must never reach a Prisma filter, and an
    // unparseable id is a 400 rather than a 500.
    const poolId = readIdentifier(body.poolId, 'poolId');
    const restaurantId = body.restaurantId === undefined || body.restaurantId === null || body.restaurantId === ''
      ? undefined
      : readIdentifier(body.restaurantId, 'restaurantId');

    // Expiry policy (Decision 7): lazily close stale pools before ordering.
    await lifecycle.expireStalePools(prisma);

    // 1. Validation
    if (requestedQty === undefined || requestedQty === null || requestedQty === '') {
      throw new AppError('poolId and requestedQty are required', 400, 'INVALID_INPUT');
    }

    // Number(true) is 1 and Number([5]) is 5; only an actual number or a numeric
    // string is a quantity.
    if (typeof requestedQty !== 'number' && typeof requestedQty !== 'string') {
      throw new AppError('requestedQty must be a number', 400, 'INVALID_QUANTITY');
    }

    const rawQty = typeof requestedQty === 'string' ? Number(requestedQty.trim()) : requestedQty;
    if (!Number.isFinite(rawQty) || rawQty <= 0) {
      throw new AppError('requestedQty must be a positive number', 400, 'INVALID_QUANTITY');
    }

    if (rawQty > MAX_SINGLE_PLEDGE_QTY) {
      throw new AppError(
        `A single pledge cannot exceed ${MAX_SINGLE_PLEDGE_QTY} units.`,
        400,
        'QUANTITY_TOO_LARGE'
      );
    }

    // DECIMAL(10,2) is the storage contract. Rejecting sub-cent precision keeps
    // current_qty identical to SUM(requested_qty) instead of silently rounding
    // one value and not the other.
    if (Math.abs(rawQty * 100 - Math.round(rawQty * 100)) > 1e-9) {
      throw new AppError('requestedQty supports at most 2 decimal places', 400, 'INVALID_QUANTITY');
    }
    const qty = Math.round(rawQty * 100) / 100;

    // 2. Resolve Restaurant
    let targetRestaurant = null;
    if (restaurantId) {
      targetRestaurant = await prisma.restaurants.findFirst({
        where: { restaurant_id: restaurantId, owner_id: req.user.userId }
      });
    } else {
      targetRestaurant = await prisma.restaurants.findFirst({
        where: { owner_id: req.user.userId }
      });
    }

    if (!targetRestaurant) {
      throw new AppError(
        'Restaurant profile not found or does not belong to the authenticated owner. Create a restaurant profile first.',
        404,
        'RESTAURANT_NOT_FOUND'
      );
    }

    // 3. Check duplicate order constraint (UNIQUE(pool_id, restaurant_id))
    const existingOrder = await prisma.micro_orders.findUnique({
      where: {
        pool_id_restaurant_id: {
          pool_id: poolId,
          restaurant_id: targetRestaurant.restaurant_id
        }
      }
    });

    if (existingOrder) {
      throw new AppError(
        'This restaurant has already placed an order in this buying pool.',
        409,
        'ALREADY_ORDERED'
      );
    }

    // 4. Fetch Pool and verify 5km distance and ACTIVE status
    const poolCheck = await prisma.$queryRaw`
      SELECT 
        p.pool_id,
        p.status,
        p.current_qty,
        p.target_moq,
        p.expiration_time,
        UNIX_TIMESTAMP(p.expiration_time) AS expiration_epoch,
        p.unit_price,
        c.min_order_qty,
        ST_Distance_Sphere(r.location_coord, p.geographic_zone) AS distance_meters
      FROM buying_pools p
      JOIN supplier_catalogue c ON p.catalogue_id = c.catalogue_id
      JOIN restaurants r ON r.restaurant_id = ${targetRestaurant.restaurant_id}
      WHERE p.pool_id = ${poolId}
    `;

    if (!poolCheck || poolCheck.length === 0) {
      throw new AppError('Buying pool not found', 404, 'POOL_NOT_FOUND');
    }

    const pool = poolCheck[0];

    if (pool.status !== 'ACTIVE') {
      // 409: the request is valid, but conflicts with the pool's current state.
      throw new AppError(`Cannot place order: Pool is ${pool.status}`, 409, 'INVALID_POOL_STATUS');
    }

    // Compare epoch seconds computed by MySQL with the Node clock. Comparing
    // JS-parsed timestamps would be wrong when the DB session timezone differs
    // from UTC (MySQL returns local wall-clock time for TIMESTAMP columns).
    const nowEpochSeconds = Math.floor(Date.now() / 1000);
    if (Number(pool.expiration_epoch) <= nowEpochSeconds) {
      throw new AppError('Cannot place order: Buying pool has expired', 400, 'POOL_EXPIRED');
    }

    // 5 km cluster rule plus the 200 m GPS buffer (see geoUtils).
    if (Number(pool.distance_meters) > PLEDGE_RADIUS_METERS) {
      throw new AppError(
        `Restaurant is ${(Number(pool.distance_meters) / 1000).toFixed(1)} km from the pool zone (maximum ${(PLEDGE_RADIUS_METERS / 1000).toFixed(1)} km allowed).`,
        400,
        'CLUSTER_PROXIMITY_EXCEEDED'
      );
    }

    // 5. Execute Atomic Transaction
    // unit_price is the pool's frozen snapshot, so a catalogue edit mid-pledge
    // cannot change what this kitchen is charged.
    const unitPrice = Number(pool.unit_price);
    const pledgedAmount = (qty * unitPrice).toFixed(2);
    const orderId = crypto.randomUUID();

    const result = await prisma.$transaction(async (tx) => {
      // Pessimistic row lock: SELECT ... FOR UPDATE serializes every order that
      // targets this pool. Without it, two kitchens could both read 350 kg and
      // both write 450 kg, losing one contribution (the lost-update anomaly).
      const lockedRows = await tx.$queryRaw`
        SELECT pool_id, status, current_qty, target_moq, expiration_time,
               UNIX_TIMESTAMP(expiration_time) AS expiration_epoch
        FROM buying_pools
        WHERE pool_id = ${poolId}
        FOR UPDATE
      `;

      if (!lockedRows || lockedRows.length === 0) {
        throw new AppError('Buying pool not found', 404, 'POOL_NOT_FOUND');
      }

      const locked = lockedRows[0];

      // Re-validate against the locked row, not the earlier unlocked read.
      if (locked.status !== lifecycle.POOL_STATUSES.ACTIVE) {
        throw new AppError(`Cannot place order: Pool is ${locked.status}`, 409, 'INVALID_POOL_STATUS');
      }
      if (Number(locked.expiration_epoch) <= Math.floor(Date.now() / 1000)) {
        throw new AppError('Cannot place order: Buying pool has expired', 400, 'POOL_EXPIRED');
      }

      const currentQty = Number(locked.current_qty);
      const targetMoq = Number(locked.target_moq);
      const newQty = Number((currentQty + qty).toFixed(2));

      // Capacity ceiling, checked against the locked row so concurrent pledges
      // cannot collectively cross it.
      if (newQty > targetMoq * MAX_OVERFILL_MULTIPLIER) {
        throw new AppError(
          `This pledge would take the pool to ${newQty} against an MOQ of ${targetMoq}; ` +
          `the maximum this pool can hold is ${(targetMoq * MAX_OVERFILL_MULTIPLIER).toFixed(2)}.`,
          409,
          'POOL_CAPACITY_EXCEEDED'
        );
      }

      const newStatus = lifecycle.statusForQuantity(newQty, targetMoq);

      // ACTIVE -> FULFILLED is the only transition ordering may cause.
      if (newStatus !== locked.status) {
        lifecycle.assertTransition(locked.status, newStatus);
      }

      // Create micro-order
      const createdOrder = await tx.micro_orders.create({
        data: {
          order_id: orderId,
          pool_id: poolId,
          restaurant_id: targetRestaurant.restaurant_id,
          requested_qty: qty,
          pledged_amount: pledgedAmount,
          payment_status: 'PENDING'
        }
      });

      // Persist the locked read + delta, inside the same transaction.
      await tx.buying_pools.update({
        where: { pool_id: poolId },
        data: {
          current_qty: newQty,
          status: newStatus
        }
      });

      return {
        createdOrder,
        poolStatus: newStatus,
        poolCurrentQty: newQty.toFixed(2),
        poolTargetMoq: targetMoq.toFixed(2),
        overfillBy: lifecycle.overfillBy(qty, currentQty, targetMoq)
      };
    });

    return res.status(201).json({
      success: true,
      data: {
        orderId: result.createdOrder.order_id,
        poolId: result.createdOrder.pool_id,
        restaurantId: result.createdOrder.restaurant_id,
        requestedQty: Number(result.createdOrder.requested_qty),
        pledgedAmount: Number(result.createdOrder.pledged_amount),
        paymentStatus: result.createdOrder.payment_status,
        poolStatus: result.poolStatus,
        poolCurrentQty: Number(result.poolCurrentQty),
        poolTargetMoq: Number(result.poolTargetMoq),
        // Overfill policy (Decision 6): overfill is accepted and reported.
        overfillBy: result.overfillBy,
        createdAt: result.createdOrder.created_at
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    // A concurrent duplicate can slip past the pre-check; the DB unique key is
    // the final arbiter, so translate it into the contract's 409 code.
    if (err && err.code === 'P2002') {
      return next(new AppError(
        'This restaurant has already placed an order in this buying pool.',
        409,
        'ALREADY_ORDERED'
      ));
    }
    next(err);
  }
}

/**
 * GET /api/orders/my
 * Order history for the authenticated restaurant owner.
 */
async function getMyOrders(req, res, next) {
  try {
    const restaurants = await prisma.restaurants.findMany({
      where: { owner_id: req.user.userId },
      select: { restaurant_id: true }
    });

    const restaurantIds = restaurants.map((r) => r.restaurant_id);
    if (restaurantIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        timestamp: new Date().toISOString()
      });
    }

    const orders = await prisma.micro_orders.findMany({
      where: {
        restaurant_id: { in: restaurantIds }
      },
      include: {
        restaurants: {
          select: { business_name: true, address_text: true }
        },
        buying_pools: {
          include: {
            supplier_catalogue: {
              include: {
                products: true,
                suppliers: {
                  select: { company_name: true, contact_email: true }
                }
              }
            }
          }
        }
      },
      orderBy: { created_at: 'desc' }
    });

    const formatted = orders.map((o) => {
      const cat = o.buying_pools?.supplier_catalogue;
      return {
        orderId: o.order_id,
        poolId: o.pool_id,
        restaurantId: o.restaurant_id,
        restaurantName: o.restaurants?.business_name,
        productName: cat?.products?.product_name || 'Wholesale Produce',
        unitOfMeasure: cat?.products?.unit_of_measure || 'kg',
        supplierName: cat?.suppliers?.company_name || 'Wholesale Partner',
        requestedQty: Number(o.requested_qty),
        pricePerUnit: Number(o.buying_pools?.unit_price || 0),
        pledgedAmount: Number(o.pledged_amount),
        paymentStatus: o.payment_status,
        paymentReference: o.payment_reference || null,
        deliveryStatus: o.delivery_status,
        paidAt: o.paid_at || null,
        dispatchedAt: o.dispatched_at || null,
        receivedAt: o.received_at || null,
        poolStatus: o.buying_pools?.status,
        poolCurrentQty: Number(o.buying_pools?.current_qty || 0),
        poolTargetMoq: Number(o.buying_pools?.target_moq || 0),
        poolExpirationTime: o.buying_pools?.expiration_time || null,
        createdAt: o.created_at
      };
    });

    return res.status(200).json({
      success: true,
      data: formatted,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/orders/pool/:poolId
 * View all micro-orders placed in a specific pool.
 * Allowed for the supplier who owns the pool or participating restaurant owners.
 */
async function getPoolOrders(req, res, next) {
  try {
    const { poolId } = req.params;

    const pool = await prisma.buying_pools.findUnique({
      where: { pool_id: poolId },
      include: {
        supplier_catalogue: {
          include: {
            suppliers: true,
            products: true
          }
        }
      }
    });

    if (!pool) {
      throw new AppError('Buying pool not found', 404, 'POOL_NOT_FOUND');
    }

    // Authorization: the pool's supplier, or a kitchen that actually pledged
    // into this pool. Holding the restaurant_owner role on its own is not
    // enough - otherwise any kitchen could enumerate another pool's
    // participants, quantities and payment/delivery statuses by guessing an id.
    let allowed = false;
    let isPoolSupplier = false;
    let ownRestaurantIds = new Set();

    if (req.user.roles.includes('supplier')) {
      const supplierProfile = await prisma.suppliers.findFirst({
        where: { user_id: req.user.userId }
      });
      isPoolSupplier = Boolean(supplierProfile) && supplierProfile.supplier_id === pool.supplier_catalogue.supplier_id;
      allowed = isPoolSupplier;
    }

    if (!allowed) {
      const ownRestaurants = await prisma.restaurants.findMany({
        where: { owner_id: req.user.userId },
        select: { restaurant_id: true }
      });
      ownRestaurantIds = new Set(ownRestaurants.map((r) => r.restaurant_id));
      if (ownRestaurants.length > 0) {
        const participation = await prisma.micro_orders.findFirst({
          where: {
            pool_id: poolId,
            restaurant_id: { in: ownRestaurants.map((r) => r.restaurant_id) }
          },
          select: { order_id: true }
        });
        allowed = Boolean(participation);
      }
    }

    if (!allowed) {
      throw new AppError(
        'You can only view orders for a pool you supply or have pledged into.',
        403,
        'FORBIDDEN'
      );
    }

    const orders = await prisma.micro_orders.findMany({
      where: { pool_id: poolId },
      include: {
        restaurants: {
          select: { business_name: true, address_text: true }
        }
      },
      orderBy: { created_at: 'asc' }
    });

    const formatted = orders.map((o) => {
      const canSeePaymentRef = isPoolSupplier || ownRestaurantIds.has(o.restaurant_id);
      return {
        orderId: o.order_id,
        poolId: o.pool_id,
        restaurantId: o.restaurant_id,
        restaurantName: o.restaurants?.business_name,
        requestedQty: Number(o.requested_qty),
        pledgedAmount: Number(o.pledged_amount),
        paymentStatus: o.payment_status,
        paymentReference: canSeePaymentRef ? (o.payment_reference || null) : null,
        deliveryStatus: o.delivery_status,
        createdAt: o.created_at,
        paidAt: o.paid_at || null,
        dispatchedAt: o.dispatched_at || null,
        receivedAt: o.received_at || null
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        poolId,
        productName: pool.supplier_catalogue.products.product_name,
        targetMoq: Number(pool.target_moq),
        currentQty: Number(pool.current_qty),
        poolStatus: pool.status,
        orders: formatted
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/orders/:id/payment-intent
 * Kitchen-only. Returns the supplier's UPI payee details and ready-to-open
 * app deep links for this order's exact amount. Nothing is charged here: the
 * kitchen pays in its own UPI app and then submits the UTR.
 */
async function createPaymentIntent(req, res, next) {
  try {
    const { id } = req.params;

    const order = await prisma.micro_orders.findUnique({
      where: { order_id: id },
      include: {
        restaurants: true,
        buying_pools: {
          include: {
            supplier_catalogue: {
              include: { suppliers: true, products: true }
            }
          }
        }
      }
    });

    if (!order) {
      throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    }
    if (order.restaurants.owner_id !== req.user.userId) {
      throw new AppError('Only the kitchen that placed this order can start its payment.', 403, 'FORBIDDEN');
    }

    const pool = order.buying_pools;
    if (pool.status !== lifecycle.POOL_STATUSES.FULFILLED) {
      throw new AppError(
        `Payment unlocks once the pool reaches its MOQ (this pool is ${pool.status})`,
        409,
        'POOL_NOT_FULFILLED'
      );
    }
    if (order.payment_status === PAYMENT_STATUSES.PAID) {
      throw new AppError('This order is already paid.', 409, 'ALREADY_PAID');
    }

    const supplier = pool.supplier_catalogue.suppliers;
    if (!supplier.upi_id) {
      throw new AppError(
        'This supplier has not added a UPI ID yet, so no payment can be collected. Ask them to add it under Supplier Profile.',
        409,
        'SUPPLIER_UPI_MISSING'
      );
    }

    const intent = buildUpiIntent({
      order,
      supplier,
      productName: pool.supplier_catalogue.products?.product_name
    });

    return res.status(200).json({
      success: true,
      data: {
        orderId: order.order_id,
        amount: intent.amount,
        currency: 'INR',
        payeeName: intent.payeeName,
        payeeVpa: intent.vpa,
        note: intent.note,
        transactionRef: intent.transactionRef,
        upiUri: intent.upiUri,
        apps: intent.apps,
        currentStatus: order.payment_status,
        paymentReference: order.payment_reference || null
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/orders/:id/payment
 * Payment transitions: PENDING -> SUBMITTED (kitchen, with UTR) -> PAID
 * (supplier verification). Only the kitchen owner or the pool supplier can act.
 */
async function updatePaymentStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { paymentStatus, paymentReference } = req.body;

    if (!paymentStatus) {
      throw new AppError('paymentStatus is required', 400, 'INVALID_INPUT');
    }

    if (!PAYMENT_STATUS_VALUES.includes(String(paymentStatus).toUpperCase())) {
      throw new AppError(
        `paymentStatus must be one of: ${PAYMENT_STATUS_VALUES.join(', ')}`,
        400,
        'INVALID_PAYMENT_STATUS'
      );
    }

    const normalizedStatus = String(paymentStatus).toUpperCase();

    const order = await prisma.micro_orders.findUnique({
      where: { order_id: id },
      include: {
        restaurants: true,
        buying_pools: {
          include: {
            supplier_catalogue: {
              include: { suppliers: true }
            }
          }
        }
      }
    });

    if (!order) {
      throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    }

    // Verify permission: user must be the restaurant owner or the supplier
    const isOwner = order.restaurants.owner_id === req.user.userId;
    const isSupplier = order.buying_pools.supplier_catalogue.suppliers.user_id === req.user.userId;

    if (!isOwner && !isSupplier) {
      throw new AppError('You are not authorized to update payment status for this order.', 403, 'FORBIDDEN');
    }

    // Money only moves once the pool has cleared its MOQ. Before that the
    // pledge can still expire with no refund path, so payment is refused.
    if (normalizedStatus !== 'PENDING' && order.buying_pools.status !== lifecycle.POOL_STATUSES.FULFILLED) {
      throw new AppError(
        `Payment can only be recorded once the pool is FULFILLED (this pool is ${order.buying_pools.status})`,
        409,
        'POOL_NOT_FULFILLED'
      );
    }

    const data = { payment_status: normalizedStatus };

    if (normalizedStatus === PAYMENT_STATUSES.SUBMITTED) {
      // Only the paying kitchen declares a transfer; the supplier verifies it.
      if (!isOwner) {
        throw new AppError('Only the kitchen that placed the order can submit a payment reference.', 403, 'FORBIDDEN');
      }

      const reference = String(paymentReference || '').trim().toUpperCase();
      if (!PAYMENT_REFERENCE_PATTERN.test(reference)) {
        throw new AppError(
          'Enter the UPI reference (UTR) from your payment app: 6-40 letters, digits or dashes.',
          400,
          'INVALID_PAYMENT_REFERENCE'
        );
      }

      // One transfer, one order. Reusing a UTR (by mistake or on purpose) would
      // let a single payment mark two orders as settled.
      const referenceTaken = await prisma.micro_orders.findFirst({
        where: { payment_reference: reference, order_id: { not: id } },
        select: { order_id: true }
      });
      if (referenceTaken) {
        throw new AppError(
          'That UPI reference is already recorded against another order. Check the UTR in your payment app.',
          409,
          'PAYMENT_REFERENCE_IN_USE'
        );
      }

      data.payment_reference = reference;
    }

    if (normalizedStatus === PAYMENT_STATUSES.PAID) {
      // The supplier is the party who sees the money arrive: they settle in cash
      // or verify the UTR. A kitchen marking its own pledge PAID would unlock
      // dispatch without any transfer, so this transition is supplier-only.
      if (!isSupplier) {
        throw new AppError(
          'Only the pool supplier can confirm that a payment arrived. Submit the UPI reference instead.',
          403,
          'FORBIDDEN'
        );
      }
      data.paid_at = order.paid_at || new Date();
    }

    if (normalizedStatus === PAYMENT_STATUSES.PENDING) {
      // Supplier-only reversal: e.g. a UTR that never credited.
      if (!isSupplier) {
        throw new AppError('Only the pool supplier can reopen an order as unpaid.', 403, 'FORBIDDEN');
      }
      data.paid_at = null;
      data.payment_reference = null;
    }

    let updated;
    try {
      updated = await prisma.micro_orders.update({
        where: { order_id: id },
        data
      });
    } catch (err) {
      // Two kitchens submitting the same UTR at the same moment both pass the
      // check above; the unique index decides, and the loser gets a clear 409.
      if (err.code === 'P2002') {
        throw new AppError(
          'That UPI reference is already recorded against another order. Check the UTR in your payment app.',
          409,
          'PAYMENT_REFERENCE_IN_USE'
        );
      }
      throw err;
    }

    return res.status(200).json({
      success: true,
      data: orderPayload(updated),
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/orders/:id/delivery
 * Records physical fulfillment after the pool is FULFILLED.
 *  - PENDING -> DISPATCHED: only the pool's supplier.
 *  - DISPATCHED -> RECEIVED: only the kitchen that placed the order.
 * RECEIVED is terminal; there is no undo.
 */
async function updateDeliveryStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { deliveryStatus } = req.body;

    if (!deliveryStatus) {
      throw new AppError('deliveryStatus is required', 400, 'INVALID_INPUT');
    }

    const normalizedStatus = String(deliveryStatus).toUpperCase();
    if (!DELIVERY_STATUS_VALUES.includes(normalizedStatus)) {
      throw new AppError(
        `deliveryStatus must be one of: ${DELIVERY_STATUS_VALUES.join(', ')}`,
        400,
        'INVALID_DELIVERY_STATUS'
      );
    }

    const order = await prisma.micro_orders.findUnique({
      where: { order_id: id },
      include: {
        restaurants: true,
        buying_pools: {
          include: {
            supplier_catalogue: {
              include: { suppliers: true }
            }
          }
        }
      }
    });

    if (!order) {
      throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    }

    const isOwner = order.restaurants.owner_id === req.user.userId;
    const isSupplier = order.buying_pools.supplier_catalogue.suppliers.user_id === req.user.userId;

    if (!isOwner && !isSupplier) {
      throw new AppError('You are not authorized to update delivery for this order.', 403, 'FORBIDDEN');
    }

    // Delivery only makes sense for a pool that actually cleared its MOQ.
    if (order.buying_pools.status !== lifecycle.POOL_STATUSES.FULFILLED) {
      throw new AppError(
        `Delivery can only be recorded once the pool is FULFILLED (this pool is ${order.buying_pools.status})`,
        409,
        'INVALID_POOL_STATUS'
      );
    }

    const current = order.delivery_status;
    if (normalizedStatus === current) {
      return res.status(200).json({
        success: true,
        data: orderPayload(order),
        timestamp: new Date().toISOString()
      });
    }

    if (normalizedStatus === DELIVERY_STATUSES.DISPATCHED) {
      if (!isSupplier) {
        throw new AppError('Only the pool supplier can mark an order dispatched.', 403, 'FORBIDDEN');
      }
      if (current !== DELIVERY_STATUSES.PENDING) {
        throw new AppError(
          `Invalid delivery transition: ${current} -> ${normalizedStatus}`,
          409,
          'INVALID_DELIVERY_TRANSITION'
        );
      }
      // Unpaid goods do not leave the warehouse: the kitchen's money is what
      // makes the pledge real, so dispatch is refused until payment is PAID.
      if (order.payment_status !== PAYMENT_STATUSES.PAID) {
        throw new AppError(
          `This order is ${order.payment_status}. A kitchen must be paid up before its goods are dispatched.`,
          409,
          'PAYMENT_REQUIRED'
        );
      }
    }

    if (normalizedStatus === DELIVERY_STATUSES.RECEIVED) {
      if (!isOwner) {
        throw new AppError('Only the kitchen that placed the order can confirm receipt.', 403, 'FORBIDDEN');
      }
      if (current !== DELIVERY_STATUSES.DISPATCHED) {
        throw new AppError(
          `Invalid delivery transition: ${current} -> ${normalizedStatus}`,
          409,
          'INVALID_DELIVERY_TRANSITION'
        );
      }
    }

    const data = { delivery_status: normalizedStatus };
    if (normalizedStatus === DELIVERY_STATUSES.DISPATCHED) {
      data.dispatched_at = order.dispatched_at || new Date();
    }
    if (normalizedStatus === DELIVERY_STATUSES.RECEIVED) {
      data.received_at = new Date();
    }

    const updated = await prisma.micro_orders.update({
      where: { order_id: id },
      data
    });

    return res.status(200).json({
      success: true,
      data: orderPayload(updated),
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/orders/:id
 * Allows the owning restaurant to adjust its pledged quantity for a limited
 * grace window after placing the order (default 15 minutes), provided the pool
 * is still ACTIVE, payment is PENDING, and pool expiry is at least 30 minutes away.
 */
async function updateOrderQuantity(req, res, next) {
  try {
    const { id } = req.params;
    const { requestedQty } = req.body || {};

    if (requestedQty === undefined || requestedQty === null || requestedQty === '') {
      throw new AppError('requestedQty is required', 400, 'INVALID_INPUT');
    }
    if (typeof requestedQty !== 'number' && typeof requestedQty !== 'string') {
      throw new AppError('requestedQty must be a number', 400, 'INVALID_QUANTITY');
    }
    const rawQty = typeof requestedQty === 'string' ? Number(requestedQty.trim()) : requestedQty;
    if (!Number.isFinite(rawQty) || rawQty <= 0) {
      throw new AppError('requestedQty must be a positive number', 400, 'INVALID_QUANTITY');
    }
    if (rawQty > MAX_SINGLE_PLEDGE_QTY) {
      throw new AppError(
        `A single pledge cannot exceed ${MAX_SINGLE_PLEDGE_QTY} units.`,
        400,
        'QUANTITY_TOO_LARGE'
      );
    }
    if (Math.abs(rawQty * 100 - Math.round(rawQty * 100)) > 1e-9) {
      throw new AppError('requestedQty supports at most 2 decimal places', 400, 'INVALID_QUANTITY');
    }
    const qty = Math.round(rawQty * 100) / 100;

    const existing = await prisma.micro_orders.findUnique({
      where: { order_id: id },
      include: {
        restaurants: { select: { owner_id: true } }
      }
    });

    if (!existing) {
      throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    }
    if (existing.restaurants.owner_id !== req.user.userId) {
      throw new AppError('You can only edit your own orders', 403, 'FORBIDDEN');
    }

    const result = await prisma.$transaction(async (tx) => {
      const lockedPools = await tx.$queryRaw`
        SELECT pool_id, status, current_qty, target_moq, unit_price,
               UNIX_TIMESTAMP(expiration_time) AS expiration_epoch
        FROM buying_pools
        WHERE pool_id = ${existing.pool_id}
        FOR UPDATE
      `;

      if (!lockedPools || lockedPools.length === 0) {
        throw new AppError('Buying pool not found', 404, 'POOL_NOT_FOUND');
      }
      const lockedPool = lockedPools[0];

      const orderRows = await tx.$queryRaw`
        SELECT order_id, requested_qty, payment_status,
               UNIX_TIMESTAMP(created_at) AS created_epoch
        FROM micro_orders
        WHERE order_id = ${id}
        FOR UPDATE
      `;
      if (!orderRows || orderRows.length === 0) {
        throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
      }
      const lockedOrder = orderRows[0];

      if (lockedPool.status !== lifecycle.POOL_STATUSES.ACTIVE) {
        throw new AppError(`Cannot edit order: Pool is ${lockedPool.status}`, 409, 'INVALID_POOL_STATUS');
      }
      if (lockedOrder.payment_status !== PAYMENT_STATUSES.PENDING) {
        throw new AppError('Cannot edit order after payment has been submitted', 409, 'INVALID_PAYMENT_STATUS');
      }

      const nowEpoch = Math.floor(Date.now() / 1000);
      const expirationEpoch = Number(lockedPool.expiration_epoch);
      if (expirationEpoch <= nowEpoch) {
        throw new AppError('Cannot edit order: Buying pool has expired', 400, 'POOL_EXPIRED');
      }

      const elapsedSeconds = nowEpoch - Number(lockedOrder.created_epoch);
      if (elapsedSeconds > ORDER_EDIT_WINDOW_MINUTES * 60) {
        throw new AppError(
          `Pledged quantities can only be edited within ${ORDER_EDIT_WINDOW_MINUTES} minutes of placing the order.`,
          409,
          'EDIT_WINDOW_EXPIRED'
        );
      }

      const secondsUntilExpiry = expirationEpoch - nowEpoch;
      if (secondsUntilExpiry < ORDER_EDIT_EXPIRY_CUTOFF_MINUTES * 60) {
        throw new AppError(
          `Quantities cannot be edited within ${ORDER_EDIT_EXPIRY_CUTOFF_MINUTES} minutes of pool expiration.`,
          409,
          'EDIT_CUTOFF_PASSED'
        );
      }

      const oldQty = Number(lockedOrder.requested_qty);
      const currentPoolQty = Number(lockedPool.current_qty);
      const targetMoq = Number(lockedPool.target_moq);
      const newPoolQty = Number((currentPoolQty - oldQty + qty).toFixed(2));

      if (newPoolQty > targetMoq * MAX_OVERFILL_MULTIPLIER) {
        throw new AppError(
          `This pledge would take the pool to ${newPoolQty} against an MOQ of ${targetMoq}; ` +
          `the maximum this pool can hold is ${(targetMoq * MAX_OVERFILL_MULTIPLIER).toFixed(2)}.`,
          409,
          'POOL_CAPACITY_EXCEEDED'
        );
      }

      const newStatus = lifecycle.statusForQuantity(newPoolQty, targetMoq);
      if (newStatus !== lockedPool.status) {
        lifecycle.assertTransition(lockedPool.status, newStatus);
      }

      const newPledgedAmount = (qty * Number(lockedPool.unit_price)).toFixed(2);

      const updatedOrder = await tx.micro_orders.update({
        where: { order_id: id },
        data: {
          requested_qty: qty,
          pledged_amount: newPledgedAmount
        }
      });

      await tx.buying_pools.update({
        where: { pool_id: existing.pool_id },
        data: {
          current_qty: newPoolQty,
          status: newStatus
        }
      });

      return {
        updatedOrder,
        poolStatus: newStatus,
        poolCurrentQty: newPoolQty.toFixed(2),
        poolTargetMoq: targetMoq.toFixed(2)
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        ...orderPayload(result.updatedOrder),
        poolStatus: result.poolStatus,
        poolCurrentQty: Number(result.poolCurrentQty),
        poolTargetMoq: Number(result.poolTargetMoq)
      },
      message: `Order quantity updated to ${qty}.`,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  placeOrder,
  updateOrderQuantity,
  getMyOrders,
  getPoolOrders,
  createPaymentIntent,
  updatePaymentStatus,
  updateDeliveryStatus
};
