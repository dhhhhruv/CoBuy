// ============================================================================
// File: src/pools/poolController.js
// Owner: Shaaz (Aggregation Engine)
// Purpose: Buying-pool creation, listing and detail endpoints.
//
// Viva Note: A pool points at a supplier_catalogue row, not at a product.
// That single FK is what gives the pool its supplier, product, unit price and
// MOQ; target_moq and unit_price are copied from the offer at creation time as
// snapshots so later catalogue edits cannot rewrite an existing pool's terms.
// ============================================================================

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const prisma = require('../db/prisma');
const { AppError } = require('../middleware/errorHandler');
const { PLEDGE_RADIUS_METERS, validateCoordinates, formatPointWKT } = require('../utils/geoUtils');
const lifecycle = require('./poolLifecycle');
const discoveryController = require('./discoveryController');
const { readString, readIdentifier } = require('../middleware/security');

const DEFAULT_DURATION_DAYS = 7;
const MAX_DURATION_DAYS = 90;
// Hard ceiling for a single list response, whatever the caller asks for.
const MAX_LIST_LIMIT = 100;

function formatPoolRow(row) {
  const currentQty = Number(row.current_qty);
  const targetMoq = Number(row.target_moq);
  return {
    poolId: row.pool_id,
    status: row.status,
    product: {
      productId: row.supplier_catalogue.products.product_id,
      productName: row.supplier_catalogue.products.product_name,
      unitOfMeasure: row.supplier_catalogue.products.unit_of_measure,
      category: row.supplier_catalogue.products.category
    },
    supplier: {
      supplierId: row.supplier_catalogue.suppliers.supplier_id,
      companyName: row.supplier_catalogue.suppliers.company_name
    },
    catalogueId: row.catalogue_id,
    // Snapshot taken at pool creation, not the offer's live price.
    pricePerUnit: Number(row.unit_price),
    targetMoq,
    minimumAtClose: Number(row.minimum_at_close ?? targetMoq),
    currentQty,
    progressPercentage: lifecycle.progressPercentage(currentQty, targetMoq),
    expirationTime: row.expiration_epoch
      ? new Date(Number(row.expiration_epoch) * 1000).toISOString()
      : (row.expiration_time ? new Date(row.expiration_time).toISOString() : null),
    distanceMeters: row.distance_meters !== undefined && row.distance_meters !== null
      ? Number(row.distance_meters)
      : null,
    isEligible: row.distance_meters !== undefined && row.distance_meters !== null
      ? Number(row.distance_meters) <= PLEDGE_RADIUS_METERS
      : true
  };
}

async function attachExpirationEpochs(pools) {
  if (!pools || pools.length === 0) return;

  const ids = pools.map((p) => p.pool_id);
  const rows = await prisma.$queryRaw`
    SELECT pool_id, UNIX_TIMESTAMP(expiration_time) AS expiration_epoch
    FROM buying_pools
    WHERE pool_id IN (${Prisma.join(ids)})
  `;

  const epochs = new Map(rows.map((r) => [r.pool_id, r.expiration_epoch]));
  for (const pool of pools) {
    pool.expiration_epoch = epochs.get(pool.pool_id);
  }
}

const POOL_INCLUDE = {
  supplier_catalogue: {
    include: {
      products: true,
      suppliers: { select: { supplier_id: true, company_name: true, user_id: true, contact_phone: true, contact_email: true } }
    }
  }
};

/**
 * POST /api/pools
 * Supplier-only. Opens a new pool for one of the company's catalogue offers.
 *
 * Request: { catalogueId, latitude, longitude, durationDays? , expirationTime? }
 * unit_price is copied from the offer at creation, alongside target_moq.
 */
async function createPool(req, res, next) {
  try {
    const { latitude, longitude, durationDays, expirationTime } = req.body;
    const catalogueId = readIdentifier(req.body.catalogueId, 'catalogueId');

    const coordCheck = validateCoordinates(latitude, longitude);
    if (!coordCheck.valid) {
      throw new AppError(coordCheck.error, 400, 'INVALID_COORDINATES');
    }

    // Expiry: explicit timestamp wins, otherwise a bounded day duration.
    let expiresAt;
    if (expirationTime) {
      expiresAt = new Date(expirationTime);
      if (Number.isNaN(expiresAt.getTime())) {
        throw new AppError('expirationTime must be a valid ISO timestamp', 400, 'VALIDATION_ERROR');
      }
    } else {
      const days = durationDays === undefined ? DEFAULT_DURATION_DAYS : Number(durationDays);
      if (!Number.isFinite(days) || days <= 0 || days > MAX_DURATION_DAYS) {
        throw new AppError(
          `durationDays must be between 1 and ${MAX_DURATION_DAYS}`,
          400,
          'VALIDATION_ERROR'
        );
      }
      expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    }

    if (expiresAt.getTime() <= Date.now()) {
      throw new AppError('A pool cannot be created with a past expiry time', 400, 'VALIDATION_ERROR');
    }

    const supplier = await prisma.suppliers.findFirst({ where: { user_id: req.user.userId } });
    if (!supplier) {
      throw new AppError(
        'No supplier profile is linked to this account. Create a supplier profile first.',
        404,
        'SUPPLIER_PROFILE_REQUIRED'
      );
    }

    const minimum = req.body.minimumAtClose == null ? null : Number(req.body.minimumAtClose);
    const poolId = crypto.randomUUID();
    const offer = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT catalogue_id FROM supplier_catalogue WHERE catalogue_id = ${catalogueId} FOR UPDATE`;
      const offer = await tx.supplier_catalogue.findUnique({
        where: { catalogue_id: catalogueId },
        include: { products: true }
      });

      if (!offer || offer.retired_at) {
        throw new AppError('Catalogue offer not found', 404, 'CATALOGUE_OFFER_NOT_FOUND');
      }
      if (offer.supplier_id !== supplier.supplier_id) {
        throw new AppError('You can only create pools from your own catalogue offers', 403, 'FORBIDDEN');
      }


      const pointWkt = formatPointWKT(coordCheck.lng, coordCheck.lat);

      if (minimum !== null && (!Number.isFinite(minimum) || minimum <= 0 || minimum > Number(offer.min_order_qty) || !/^\d+(\.\d{1,2})?$/.test(String(req.body.minimumAtClose)))) {
        throw new AppError('Closing minimum must be positive, no greater than the MOQ, with up to two decimals.', 400, 'INVALID_MINIMUM');
      }
      // FROM_UNIXTIME keeps the stored instant exact regardless of the MySQL
      // session timezone (a raw Date parameter would be reinterpreted locally).
      const expiresAtEpoch = Math.floor(expiresAt.getTime() / 1000);

      await tx.$executeRaw`
        INSERT INTO buying_pools (pool_id, catalogue_id, geographic_zone, status, current_qty, target_moq, unit_price, minimum_at_close, expiration_time)
        VALUES (${poolId}, ${catalogueId}, ST_GeomFromText(${pointWkt}, 4326), 'ACTIVE', 0.00, ${offer.min_order_qty}, ${offer.price_per_unit}, ${minimum}, FROM_UNIXTIME(${expiresAtEpoch}))
      `;
      return offer;
    });

    return res.status(201).json({
      success: true,
      data: {
        poolId,
        catalogueId,
        status: lifecycle.POOL_STATUSES.ACTIVE,
        product: {
          productId: offer.products.product_id,
          productName: offer.products.product_name,
          unitOfMeasure: offer.products.unit_of_measure
        },
        supplier: {
          supplierId: supplier.supplier_id,
          companyName: supplier.company_name
        },
        // Snapshots, not live reads: later catalogue edits do not change this pool.
        pricePerUnit: Number(offer.price_per_unit),
        targetMoq: Number(offer.min_order_qty),
        minimumAtClose: minimum ?? Number(offer.min_order_qty),
        currentQty: 0,
        progressPercentage: 0,
        geographicZone: { latitude: coordCheck.lat, longitude: coordCheck.lng },
        expirationTime: expiresAt.toISOString()
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * GET /api/pools
 * Public listing with optional filters: status, supplierId, catalogueId.
 * When restaurantId or latitude+longitude are supplied, distance becomes part
 * of the response and the 5 km rule applies (delegated to discovery).
 */
async function listPools(req, res, next) {
  try {
    const hasLocation =
      req.query.restaurantId !== undefined ||
      (req.query.latitude !== undefined && req.query.longitude !== undefined) ||
      (req.query.lat !== undefined && req.query.lng !== undefined);

    if (hasLocation) {
      return discoveryController.discoverNearbyPools(req, res);
    }

    // Expiry policy: sweep stale ACTIVE pools before reading them.
    await lifecycle.expireStalePools(prisma);

    // Filters are typed and bounded here rather than handed to Prisma as-is;
    // parameter pollution turns query values into arrays, which would otherwise
    // reach the ORM as an unexpected shape.
    const statusParam = readString(req.query.status, 'status', { required: false, maxLength: 20 });
    const supplierIdParam = req.query.supplierId === undefined
      ? undefined
      : readIdentifier(req.query.supplierId, 'supplierId');
    const catalogueIdParam = req.query.catalogueId === undefined
      ? undefined
      : readIdentifier(req.query.catalogueId, 'catalogueId');

    const where = {};

    if (statusParam) {
      const normalized = statusParam.toUpperCase();
      if (!lifecycle.POOL_STATUS_VALUES.includes(normalized)) {
        throw new AppError(
          `status must be one of: ${lifecycle.POOL_STATUS_VALUES.join(', ')}`,
          400,
          'INVALID_STATUS'
        );
      }
      where.status = normalized;
    }
    if (catalogueIdParam) where.catalogue_id = catalogueIdParam;
    if (supplierIdParam) {
      where.supplier_catalogue = { supplier_id: supplierIdParam };
    }

    // Pagination is clamped, not merely validated: a bot looping
    // ?limit=999999 must not be able to dump the table on every iteration.
    const limitRaw = req.query.limit;
    let take = MAX_LIST_LIMIT;
    if (limitRaw !== undefined && String(limitRaw).trim() !== '') {
      const parsedLimit = Number(limitRaw);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        throw new AppError('limit must be a positive integer', 400, 'VALIDATION_ERROR');
      }
      take = Math.min(parsedLimit, MAX_LIST_LIMIT);
    }

    const pools = await prisma.buying_pools.findMany({
      where,
      include: POOL_INCLUDE,
      orderBy: { expiration_time: 'asc' },
      take
    });

    await attachExpirationEpochs(pools);

    return res.status(200).json({
      success: true,
      data: pools.map(formatPoolRow),
      meta: { totalPoolsFound: pools.length },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * GET /api/pools/:id
 * Full pool detail plus the micro-orders that make up its running total.
 */
async function getPoolById(req, res, next) {
  try {
    const { id } = req.params;

    // A single-pool read must always reflect the current lifecycle, so it opts
    // out of the 30s sweep throttle that shields the list endpoints from bots.
    await lifecycle.expireStalePools(prisma, undefined, { force: true });

    const pool = await prisma.buying_pools.findUnique({
      where: { pool_id: id },
      include: {
        ...POOL_INCLUDE,
        micro_orders: {
          include: {
            restaurants: { select: { restaurant_id: true, owner_id: true, business_name: true, contact_email: true, contact_phone: true } }
          },
          orderBy: { created_at: 'asc' }
        }
      }
    });

    if (!pool) {
      throw new AppError('Buying pool not found', 404, 'POOL_NOT_FOUND');
    }

    await attachExpirationEpochs([pool]);

    // Optional viewer position, so the detail view can show "4.5 km away" and
    // disable pledging outside the 5 km zone before the order is attempted.
    const queryLatitude = req.query.latitude !== undefined ? req.query.latitude : req.query.lat;
    const queryLongitude = req.query.longitude !== undefined ? req.query.longitude : req.query.lng;
    let distanceMeters = null;

    if (queryLatitude !== undefined && queryLongitude !== undefined) {
      const coordCheck = validateCoordinates(queryLatitude, queryLongitude);
      if (!coordCheck.valid) {
        throw new AppError(coordCheck.error, 400, 'INVALID_COORDINATES');
      }
      const pointWkt = formatPointWKT(coordCheck.lng, coordCheck.lat);
      const rows = await prisma.$queryRaw`
        SELECT ROUND(ST_Distance_Sphere(ST_GeomFromText(${pointWkt}, 4326), geographic_zone), 1) AS distanceMeters
        FROM buying_pools
        WHERE pool_id = ${id}
      `;
      distanceMeters = rows.length > 0 ? Number(rows[0].distanceMeters) : null;
    }

    // Micro-orders name the other kitchens and expose their payment and
    // delivery state. Only the pool's supplier and kitchens that actually
    // pledged may read them; everyone else still sees the aggregate progress.
    const ownsPool = req.user?.userId === pool.supplier_catalogue.suppliers.user_id;
    const visible = pool.micro_orders.filter(order => ownsPool || order.restaurants.owner_id === req.user?.userId);
    const orders = visible.map((o) => ({
        orderId: o.order_id,
        restaurantId: o.restaurant_id,
        restaurantName: o.restaurants ? o.restaurants.business_name : undefined,
        kitchenContactEmail: o.restaurants.contact_email,
        kitchenContactPhone: o.restaurants.contact_phone,
        requestedQty: Number(o.requested_qty),
        pledgedAmount: Number(o.pledged_amount),
        paymentStatus: o.payment_status,
        paymentMode: o.payment_mode || 'LIVE',
        paymentReference: o.payment_reference || null,
        deliveryStatus: o.delivery_status,
        createdAt: o.created_at,
        paidAt: o.paid_at || null,
        dispatchedAt: o.dispatched_at || null,
        receivedAt: o.received_at || null
      }));

    return res.status(200).json({
      success: true,
      data: {
        ...formatPoolRow({ ...pool, distance_meters: distanceMeters }),
        // Business contact, but still not something anonymous crawlers should
        // harvest; signed-in users get it for the pool they are looking at.
        supplierContactPhone: ownsPool || visible.length ? pool.supplier_catalogue.suppliers.contact_phone : null,
        supplierContactEmail: ownsPool || visible.length ? pool.supplier_catalogue.suppliers.contact_email : null,
        participantCount: pool.micro_orders.length,
        orders
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/pools/:id/cancel
 * Supplier-only. Withdraws an ACTIVE pool before it fulfils.
 * FULFILLED/EXPIRED pools cannot be cancelled; CANCELLED is terminal.
 */
async function cancelPool(req, res, next) {
  try {
    const { id } = req.params;

    await lifecycle.expireStalePools(prisma);

    const supplier = await prisma.suppliers.findFirst({ where: { user_id: req.user.userId } });
    if (!supplier) {
      throw new AppError(
        'No supplier profile is linked to this account. Create a supplier profile first.',
        404,
        'SUPPLIER_PROFILE_REQUIRED'
      );
    }

    const pool = await prisma.buying_pools.findUnique({
      where: { pool_id: id },
      include: POOL_INCLUDE
    });

    if (!pool) {
      throw new AppError('Buying pool not found', 404, 'POOL_NOT_FOUND');
    }
    if (pool.supplier_catalogue.supplier_id !== supplier.supplier_id) {
      throw new AppError('You can only cancel your own pools', 403, 'FORBIDDEN');
    }
    if (pool.status !== lifecycle.POOL_STATUSES.ACTIVE) {
      throw new AppError(
        `Only ACTIVE pools can be cancelled (this pool is ${pool.status})`,
        409,
        'INVALID_POOL_STATUS'
      );
    }

    lifecycle.assertTransition(pool.status, lifecycle.POOL_STATUSES.CANCELLED);

    const changed = await prisma.$executeRaw`UPDATE buying_pools SET status = 'CANCELLED'
      WHERE pool_id = ${id} AND status = 'ACTIVE' AND expiration_time > CURRENT_TIMESTAMP`;
    if (!changed) throw new AppError('Pool has already closed.', 409, 'INVALID_POOL_STATUS');

    // Mark every buyer's pledge in this pool as explicitly dead so they see a
    // clear closure (POOL_CANCELLED) instead of a silent PENDING that will never
    // be fulfilled. Payment/delivery will still refuse via POOL_NOT_FULFILLED,
    // but the order now carries a human-readable fulfillment state.
    await prisma.$executeRaw`
      UPDATE micro_orders
      SET fulfillment_state = 'POOL_CANCELLED'
      WHERE pool_id = ${id} AND fulfillment_state = 'PENDING_PLEDGE'
    `;

    const updated = await prisma.buying_pools.findUnique({ where: { pool_id: id }, include: POOL_INCLUDE });

    await attachExpirationEpochs([updated]);

    return res.status(200).json({
      success: true,
      data: formatPoolRow(updated),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  createPool,
  cancelPool,
  listPools,
  getPoolById,
  formatPoolRow
};
