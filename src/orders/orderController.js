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

function parseQuantity(requestedQty) {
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
  return Math.round(rawQty * 100) / 100;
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
    await lifecycle.expireStalePools(prisma, undefined, { force: true });

    // 1. Validation
    const qty = parseQuantity(requestedQty);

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
    const pledgedAmount = pool.unit_price.times(qty).toFixed(2);
    if (Number(pledgedAmount) > 99999999.99) throw new AppError('Pledge amount exceeds the supported range.', 400, 'INVALID_QUANTITY');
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
      if (newQty > targetMoq * MAX_OVERFILL_MULTIPLIER || newQty > 99999999.99) {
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
          payment_status: 'PENDING',
          payment_mode: collectionMode()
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
    await lifecycle.expireStalePools(prisma, undefined, { force: true });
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
                  select: { company_name: true, contact_email: true, contact_phone: true }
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
        fulfillmentState: o.fulfillment_state || 'PENDING_PLEDGE',
        poolCurrentQty: Number(o.buying_pools?.current_qty || 0),
        poolTargetMoq: Number(o.buying_pools?.target_moq || 0),
        poolExpirationTime: o.buying_pools?.expiration_time || null,
        revision: o.revision,
        editUntil: new Date(Math.min(o.created_at.getTime() + 15 * 60000, o.buying_pools.expiration_time.getTime() - 30 * 60000)).toISOString(),
        paymentMode: o.payment_mode || (o.payment_status !== 'PENDING' ? 'LIVE' : collectionMode()),
        supplierContactEmail: cat?.suppliers?.contact_email,
        supplierContactPhone: cat?.suppliers?.contact_phone,
        createdAt: o.created_at,
        // Buyer-facing closure hint (Option 1): when the pool is terminal and not
        // fulfilled, surface an explicit reason and a pre-fillable redirect so the
        // buyer does not have to re-enter their demand from scratch.
        ...(o.buying_pools?.status !== 'ACTIVE' && o.buying_pools?.status !== 'FULFILLED'
          ? {
              poolClosedReason: o.buying_pools?.status === 'CANCELLED'
                ? 'Pool was withdrawn before fulfilment.'
                : 'Pool closed before reaching its minimum and expired.',
              redirect: o.buying_pools?.supplier_catalogue
                ? {
                    product: {
                      productId: o.buying_pools.supplier_catalogue.products.product_id,
                      productName: o.buying_pools.supplier_catalogue.products.product_name,
                      unitOfMeasure: o.buying_pools.supplier_catalogue.products.unit_of_measure
                    },
                    supplierId: o.buying_pools.supplier_catalogue.supplier_id,
                    suggestedRadiusMeters: 5000
                  }
                : undefined
            }
          : {})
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
    await lifecycle.expireStalePools(prisma, undefined, { force: true });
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
    let kitchenIds;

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
      kitchenIds = [...ownRestaurantIds];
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
      where: { pool_id: poolId, ...(kitchenIds ? { restaurant_id: { in: kitchenIds } } : {}) },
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
function collectionMode() {
  return process.env.PAYMENT_MODE === 'live' ? 'LIVE' : 'DEMO';
}

// Lock the order and both businesses while binding the payment instructions.
// A later profile edit can suspend collection but cannot change an issued payee.
async function issueInstructions(tx, id, userId) {
  const [row] = await tx.$queryRaw`SELECT o.*, r.owner_id, r.verification_status AS kitchen_status,
    p.status AS pool_status, s.company_name, s.upi_id, s.verification_status AS supplier_status, pr.product_name
    FROM micro_orders o JOIN restaurants r ON r.restaurant_id = o.restaurant_id
    JOIN buying_pools p ON p.pool_id = o.pool_id JOIN supplier_catalogue sc ON sc.catalogue_id = p.catalogue_id
    JOIN suppliers s ON s.supplier_id = sc.supplier_id JOIN products pr ON pr.product_id = sc.product_id
    WHERE o.order_id = ${id} FOR UPDATE`;
  if (!row || row.owner_id !== userId) throw new AppError('Order unavailable.', row ? 403 : 404, 'ORDER_UNAVAILABLE');
  if (row.pool_status !== 'FULFILLED') throw new AppError('Payment opens when the pool fulfils.', 409, 'POOL_NOT_FULFILLED');
  if (row.payment_status !== 'PENDING') throw new AppError('Payment is already recorded.', 409, 'PAYMENT_RECORDED');
  const mode = row.payment_mode || collectionMode();
  if ([row.supplier_status, row.kitchen_status].includes('SUSPENDED')) throw new AppError('Collections are suspended.', 409, 'COLLECTION_SUSPENDED');
  if (mode === 'LIVE' && (collectionMode() !== 'LIVE' || row.supplier_status !== 'VERIFIED' || row.kitchen_status !== 'VERIFIED' || !row.upi_id)) {
    throw new AppError('Live payments require two verified businesses and an approved payee.', 409, 'VERIFICATION_REQUIRED');
  }
  if (mode === 'LIVE' && row.issued_payee && row.issued_payee !== row.upi_id) {
    throw new AppError('The payee has changed. Contact the supplier for reconciliation.', 409, 'PAYEE_CHANGED');
  }
  const name = row.issued_name || row.company_name;
  const payee = mode === 'LIVE' ? row.issued_payee || row.upi_id : null;
  await tx.micro_orders.update({ where: { order_id: id }, data: { payment_mode: mode, issued_name: name, issued_payee: payee } });
  const intent = mode === 'LIVE' ? buildUpiIntent({ order: row, supplier: { company_name: name, upi_id: payee }, productName: row.product_name }) : null;
  return { orderId: id, mode, amount: Number(row.pledged_amount), currency: 'INR', payeeName: name, payeeVpa: payee,
    note: intent?.note, transactionRef: intent?.transactionRef, upiUri: intent?.upiUri ?? null, apps: intent?.apps || [],
    currentStatus: row.payment_status, paymentReference: row.payment_reference };
}

async function createPaymentIntent(req, res, next) {
  try {
    await lifecycle.expireStalePools(prisma, undefined, { force: true });
    const data = await prisma.$transaction(tx => issueInstructions(tx, req.params.id, req.user.userId));
    res.json({ success: true, data });
  } catch (error) { next(error); }
}

/**
 * PATCH /api/orders/:id/payment
 * Payment transitions: PENDING -> SUBMITTED (kitchen, with UTR) -> PAID
 * (supplier verification). Only the kitchen owner or the pool supplier can act.
 */
async function updatePaymentStatus(req, res, next) {
  try {
    await lifecycle.expireStalePools(prisma, undefined, { force: true });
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

      const simulate = req.body.simulate === true;
      if (simulate && (order.payment_mode || collectionMode()) !== 'DEMO') {
        throw new AppError('Live orders require a bank reference.', 400, 'INVALID_PAYMENT_REFERENCE');
      }
      const reference = simulate ? 'DEMO-' + id.replace(/-/g, '').toUpperCase() : String(paymentReference || '').trim().toUpperCase();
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

    if (order.delivery_status !== 'PENDING' && normalizedStatus !== order.payment_status) {
      throw new AppError('A dispatched order cannot change payment state.', 409, 'ORDER_DISPATCHED');
    }
    if (normalizedStatus === 'SUBMITTED' && order.payment_status !== 'PENDING') throw new AppError('Payment already recorded.', 409, 'PAYMENT_RECORDED');
    const mode = order.payment_mode || (order.payment_status === 'PENDING' ? collectionMode() : 'LIVE');
    if (normalizedStatus === 'PAID' && mode === 'LIVE' && order.payment_status === 'PENDING') {
      throw new AppError('A submitted transfer is required before confirmation.', 409, 'REFERENCE_REQUIRED');
    }
    let updated;
    try {
      updated = await prisma.$transaction(async tx => {
        if (normalizedStatus === 'SUBMITTED') {
          await issueInstructions(tx, id, req.user.userId);
        }
        const changed = await tx.micro_orders.updateMany({
          where: { order_id: id, payment_status: order.payment_status, delivery_status: order.delivery_status },
          data: { ...data, payment_mode: mode }
        });
        if (!changed.count) throw new AppError('Order changed. Refresh and retry.', 409, 'ORDER_CHANGED');
        return tx.micro_orders.findUnique({ where: { order_id: id } });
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
    await lifecycle.expireStalePools(prisma, undefined, { force: true });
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

    const changed = await prisma.micro_orders.updateMany({
      where: { order_id: id, delivery_status: current, payment_status: order.payment_status }, data
    });
    if (!changed.count) throw new AppError('Order changed. Refresh and retry.', 409, 'ORDER_CHANGED');
    const updated = await prisma.micro_orders.findUnique({ where: { order_id: id } });

    return res.status(200).json({
      success: true,
      data: orderPayload(updated),
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    next(err);
  }
}

async function editQuantity(req, res, next) {
  try {
    const qty = parseQuantity(req.body.requestedQty);
    const expected = req.body.revision;
    if (!Number.isSafeInteger(expected) || expected < 0) throw new AppError('Refresh the order before editing.', 400, 'REVISION_REQUIRED');
    const id = req.params.id;
    const target = await prisma.micro_orders.findFirst({
      where: { order_id: id, restaurants: { owner_id: req.user.userId } }, select: { pool_id: true }
    });
    if (!target) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
    const result = await prisma.$transaction(async tx => {
      const [pool] = await tx.$queryRaw`SELECT status, current_qty, target_moq, unit_price,
        UNIX_TIMESTAMP(expiration_time) AS closes FROM buying_pools WHERE pool_id = ${target.pool_id} FOR UPDATE`;
      const [order] = await tx.$queryRaw`SELECT mo.requested_qty, mo.revision,
        UNIX_TIMESTAMP(mo.created_at) AS placed, UNIX_TIMESTAMP() AS now_sec
        FROM micro_orders mo JOIN restaurants r ON r.restaurant_id = mo.restaurant_id
        WHERE mo.order_id = ${id} AND r.owner_id = ${req.user.userId} FOR UPDATE`;
      if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
      if (pool.status !== 'ACTIVE' || Number(order.now_sec) >= Math.min(Number(pool.closes) - 1800, Number(order.placed) + 900)) {
        throw new AppError('The pledge is now final.', 409, 'PLEDGE_LOCKED');
      }
      if (order.revision !== expected) throw new AppError('This pledge changed. Refresh before editing.', 409, 'STALE_PLEDGE');
      const total = pool.current_qty.minus(order.requested_qty).plus(qty);
      const amount = pool.unit_price.times(qty).toDecimalPlaces(2);
      if (total.gt(pool.target_moq.times(MAX_OVERFILL_MULTIPLIER)) || total.gt(99999999.99) || amount.gt(99999999.99)) {
        throw new AppError('Quantity exceeds the pool capacity.', 409, 'POOL_CAPACITY_EXCEEDED');
      }
      await tx.micro_orders.update({ where: { order_id: id }, data: { requested_qty: qty, pledged_amount: amount, revision: { increment: 1 } } });
      const status = lifecycle.statusForQuantity(total, pool.target_moq);
      await tx.buying_pools.update({ where: { pool_id: target.pool_id }, data: { current_qty: total, status } });
      return { orderId: id, requestedQty: qty, pledgedAmount: Number(amount), poolStatus: status, revision: expected + 1 };
    });
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
}

async function reportOrder(req, res, next) {
  try {
    const reason = require('../middleware/security').readString(req.body.reason, 'Report', { maxLength: 400 });
    const id = req.params.id;
    const order = await prisma.micro_orders.findFirst({ where: { order_id: id, restaurants: { owner_id: req.user.userId } } });
    if (!order) throw new AppError('Order unavailable.', 404, 'ORDER_NOT_FOUND');
    await prisma.$executeRaw`INSERT INTO order_reports (order_id, reporter_id, reason)
      VALUES (${id}, ${req.user.userId}, ${reason}) ON DUPLICATE KEY UPDATE reason = VALUES(reason)`;
    res.json({ success: true, data: { reported: true } });
  } catch (error) { next(error); }
}

module.exports = {
  reportOrder,
  editQuantity,
  placeOrder,
  getMyOrders,
  getPoolOrders,
  createPaymentIntent,
  updatePaymentStatus,
  updateDeliveryStatus
};
