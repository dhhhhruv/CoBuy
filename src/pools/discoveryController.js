// ============================================================================
// File: src/pools/discoveryController.js
// Owner: Dhruv (Database & Auth)
// Purpose: 5 km radius buying pool discovery query using MySQL ST_Distance_Sphere.
// ============================================================================

const prisma = require('../db/prisma');
const { PLEDGE_RADIUS_METERS, validateCoordinates, formatPointWKT } = require('../utils/geoUtils');
const lifecycle = require('./poolLifecycle');
const { IDENTIFIER_PATTERN } = require('../middleware/security');

// A discovery radius must be a positive, bounded number. Treating 0 or a
// negative value as "default" used to hide bad input; a 500 m floor keeps the
// query meaningful and 50 km keeps it from becoming a full table scan.
const MIN_RADIUS_METERS = 500;
const MAX_RADIUS_METERS = 50000;

/**
 * Discovers active buying pools within a specified radius (default 5,000 metres)
 * of a given restaurant location or coordinate pair.
 * Viva Note:
 * - Uses MySQL native ST_Distance_Sphere to compute spherical geodesic distance in metres.
 * - Filters for the requested status; the expiration_time > NOW() filter applies
 *   only to ACTIVE pools, so FULFILLED/EXPIRED pools stay visible after they close.
 * - Calculates progress percentage: (current_qty / target_moq) * 100.
 */
async function discoverNearbyPools(req, res) {
  const { restaurantId, latitude, longitude, lat, lng, radius, status = 'ACTIVE' } = req.query;

  // /api/pools and /api/pools/discover are also called with the contract's
  // short aliases; normalise them here rather than only in the /nearby wrapper.
  const queryLatitude = latitude !== undefined ? latitude : lat;
  const queryLongitude = longitude !== undefined ? longitude : lng;

  let maxRadiusMeters = PLEDGE_RADIUS_METERS;
  if (radius !== undefined && String(radius).trim() !== '') {
    const parsedRadius = Number(radius);
    if (!Number.isFinite(parsedRadius) || parsedRadius < MIN_RADIUS_METERS || parsedRadius > MAX_RADIUS_METERS) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_RADIUS',
          message: `radius must be between ${MIN_RADIUS_METERS} and ${MAX_RADIUS_METERS} metres`
        },
        timestamp: new Date().toISOString()
      });
    }
    maxRadiusMeters = parsedRadius;
  }

  const targetStatus = typeof status === 'string' ? status.toUpperCase() : 'ACTIVE';
  if (!lifecycle.POOL_STATUS_VALUES.includes(targetStatus)) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'INVALID_STATUS',
        message: `status must be one of: ${lifecycle.POOL_STATUS_VALUES.join(', ')}`
      },
      timestamp: new Date().toISOString()
    });
  }

  try {
    // Expiry policy (Decision 7): lazily close stale pools when reading them.
    await lifecycle.expireStalePools(prisma);

    // Expiry is compared as epoch seconds so the result is independent of the
    // MySQL session timezone (TIMESTAMP columns are read back as local
    // wall-clock time, which JS would otherwise misinterpret as UTC).
    const nowEpochSeconds = Math.floor(Date.now() / 1000);
    let pools = [];

    // Mode 1: Discovery based on an existing restaurant ID
    if (restaurantId) {
      if (!IDENTIFIER_PATTERN.test(String(restaurantId))) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_IDENTIFIER',
            message: 'restaurantId is not a valid identifier'
          },
          timestamp: new Date().toISOString()
        });
      }
      pools = await prisma.$queryRaw`
        SELECT 
          bp.pool_id AS poolId,
          bp.status,
          bp.current_qty AS currentQty,
          bp.target_moq AS targetMoq,
          COALESCE(bp.minimum_at_close, bp.target_moq) AS minimumAtClose,
          UNIX_TIMESTAMP(bp.expiration_time) AS expirationEpoch,
          ST_X(bp.geographic_zone) AS poolLongitude,
          ST_Y(bp.geographic_zone) AS poolLatitude,
          ROUND(ST_Distance_Sphere(r.location_coord, bp.geographic_zone), 1) AS distanceMeters,
          p.product_id AS productId,
          p.product_name AS productName,
          p.unit_of_measure AS unitOfMeasure,
          p.category,
          s.supplier_id AS supplierId,
          s.company_name AS companyName,
          sc.catalogue_id AS catalogueId,
          bp.unit_price AS pricePerUnit,
          sc.min_order_qty AS minOrderQty
        FROM buying_pools bp
        JOIN supplier_catalogue sc ON bp.catalogue_id = sc.catalogue_id
        JOIN products p ON sc.product_id = p.product_id
        JOIN suppliers s ON sc.supplier_id = s.supplier_id
        JOIN restaurants r ON r.restaurant_id = ${restaurantId}
        WHERE bp.status = ${targetStatus}
          AND (${targetStatus} <> 'ACTIVE' OR UNIX_TIMESTAMP(bp.expiration_time) > ${nowEpochSeconds})
          AND ST_Distance_Sphere(r.location_coord, bp.geographic_zone) <= ${maxRadiusMeters}
        ORDER BY distanceMeters ASC
        LIMIT 200
      `;
    } 
    // Mode 2: Discovery based on arbitrary GPS coordinates
    else if (queryLatitude !== undefined && queryLongitude !== undefined) {
      const coordCheck = validateCoordinates(queryLatitude, queryLongitude);
      if (!coordCheck.valid) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_COORDINATES',
            message: coordCheck.error
          },
          timestamp: new Date().toISOString()
        });
      }

      const pointWkt = formatPointWKT(coordCheck.lng, coordCheck.lat);

      pools = await prisma.$queryRaw`
        SELECT 
          bp.pool_id AS poolId,
          bp.status,
          bp.current_qty AS currentQty,
          bp.target_moq AS targetMoq,
          COALESCE(bp.minimum_at_close, bp.target_moq) AS minimumAtClose,
          UNIX_TIMESTAMP(bp.expiration_time) AS expirationEpoch,
          ST_X(bp.geographic_zone) AS poolLongitude,
          ST_Y(bp.geographic_zone) AS poolLatitude,
          ROUND(ST_Distance_Sphere(ST_GeomFromText(${pointWkt}, 4326), bp.geographic_zone), 1) AS distanceMeters,
          p.product_id AS productId,
          p.product_name AS productName,
          p.unit_of_measure AS unitOfMeasure,
          p.category,
          s.supplier_id AS supplierId,
          s.company_name AS companyName,
          sc.catalogue_id AS catalogueId,
          bp.unit_price AS pricePerUnit,
          sc.min_order_qty AS minOrderQty
        FROM buying_pools bp
        JOIN supplier_catalogue sc ON bp.catalogue_id = sc.catalogue_id
        JOIN products p ON sc.product_id = p.product_id
        JOIN suppliers s ON sc.supplier_id = s.supplier_id
        WHERE bp.status = ${targetStatus}
          AND (${targetStatus} <> 'ACTIVE' OR UNIX_TIMESTAMP(bp.expiration_time) > ${nowEpochSeconds})
          AND ST_Distance_Sphere(ST_GeomFromText(${pointWkt}, 4326), bp.geographic_zone) <= ${maxRadiusMeters}
        ORDER BY distanceMeters ASC
        LIMIT 200
      `;
    } 
    // Mode 3: If no coordinates or restaurantId provided, check if user is a logged-in restaurant owner
    else if (req.user && req.user.userId) {
      const userRestaurants = await prisma.restaurants.findMany({
        where: { owner_id: req.user.userId },
        select: { restaurant_id: true }
      });

      if (userRestaurants.length === 0) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'RESTAURANT_REQUIRED',
            message: 'No restaurant profile found for current user. Please provide restaurantId or latitude/longitude coordinates.'
          },
          timestamp: new Date().toISOString()
        });
      }

      // Discover for user's primary restaurant
      const defaultRestaurantId = userRestaurants[0].restaurant_id;
      pools = await prisma.$queryRaw`
        SELECT 
          bp.pool_id AS poolId,
          bp.status,
          bp.current_qty AS currentQty,
          bp.target_moq AS targetMoq,
          COALESCE(bp.minimum_at_close, bp.target_moq) AS minimumAtClose,
          UNIX_TIMESTAMP(bp.expiration_time) AS expirationEpoch,
          ST_X(bp.geographic_zone) AS poolLongitude,
          ST_Y(bp.geographic_zone) AS poolLatitude,
          ROUND(ST_Distance_Sphere(r.location_coord, bp.geographic_zone), 1) AS distanceMeters,
          p.product_id AS productId,
          p.product_name AS productName,
          p.unit_of_measure AS unitOfMeasure,
          p.category,
          s.supplier_id AS supplierId,
          s.company_name AS companyName,
          sc.catalogue_id AS catalogueId,
          bp.unit_price AS pricePerUnit,
          sc.min_order_qty AS minOrderQty
        FROM buying_pools bp
        JOIN supplier_catalogue sc ON bp.catalogue_id = sc.catalogue_id
        JOIN products p ON sc.product_id = p.product_id
        JOIN suppliers s ON sc.supplier_id = s.supplier_id
        JOIN restaurants r ON r.restaurant_id = ${defaultRestaurantId}
        WHERE bp.status = ${targetStatus}
          AND (${targetStatus} <> 'ACTIVE' OR UNIX_TIMESTAMP(bp.expiration_time) > ${nowEpochSeconds})
          AND ST_Distance_Sphere(r.location_coord, bp.geographic_zone) <= ${maxRadiusMeters}
        ORDER BY distanceMeters ASC
      `;
    } else {
      return res.status(400).json({
        success: false,
        error: {
          code: 'MISSING_PARAMETERS',
          message: 'Please provide either restaurantId or both latitude and longitude query parameters'
        },
        timestamp: new Date().toISOString()
      });
    }

    // Format results to adhere strictly to API_CONTRACT.md
    const formatted = pools.map(row => {
      const currentQty = Number(row.currentQty);
      const targetMoq = Number(row.targetMoq);

      return {
        poolId: row.poolId,
        status: row.status,
        product: {
          productId: row.productId,
          productName: row.productName,
          unitOfMeasure: row.unitOfMeasure,
          category: row.category
        },
        supplier: {
          supplierId: row.supplierId,
          companyName: row.companyName
        },
        pricePerUnit: Number(row.pricePerUnit),
        targetMoq,
        minimumAtClose: Number(row.minimumAtClose),
        currentQty,
        progressPercentage: lifecycle.progressPercentage(currentQty, targetMoq),
        expirationTime: row.expirationEpoch ? new Date(Number(row.expirationEpoch) * 1000).toISOString() : null,
        distanceMeters: Number(row.distanceMeters),
        // Eligibility is the pledge rule (5 km), not the browsing radius: a
        // kitchen may widen the view to 10 km but still cannot pledge outside 5.
        isEligible: Number(row.distanceMeters) <= PLEDGE_RADIUS_METERS
      };
    });

    return res.status(200).json({
      success: true,
      data: formatted,
      meta: {
        totalPoolsFound: formatted.length,
        searchRadiusMeters: maxRadiusMeters
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Pool Discovery Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An error occurred while discovering nearby pools',
        details: error.message
      },
      timestamp: new Date().toISOString()
    });
  }
}

module.exports = {
  discoverNearbyPools
};

