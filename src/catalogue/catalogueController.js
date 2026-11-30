// ============================================================================
// File: src/catalogue/catalogueController.js
// Owner: Shaaz (Aggregation Engine)
// Purpose: CRUD for SUPPLIER_CATALOGUE - the junction table that turns a
//          supplier/product many-to-many relationship into one commercial
//          offer per supplier per product (price_per_unit, min_order_qty).
// ============================================================================

const crypto = require('crypto');
const prisma = require('../db/prisma');
const { AppError } = require('../middleware/errorHandler');
const { readIdentifier } = require('../middleware/security');

function formatOffer(offer) {
  return {
    catalogueId: offer.catalogue_id,
    supplierId: offer.supplier_id,
    supplierName: offer.suppliers ? offer.suppliers.company_name : undefined,
    productId: offer.product_id,
    productName: offer.products ? offer.products.product_name : undefined,
    unitOfMeasure: offer.products ? offer.products.unit_of_measure : undefined,
    category: offer.products ? offer.products.category : undefined,
    pricePerUnit: Number(offer.price_per_unit),
    minOrderQty: Number(offer.min_order_qty)
  };
}

const INCLUDE_RELATIONS = {
  products: true,
  suppliers: { select: { company_name: true } }
};

// Hard ceiling for a single list response, whatever the caller asks for.
const MAX_LIST_LIMIT = 100;

/**
 * Resolves the SUPPLIER row owned by the logged-in user (Decision 2.1).
 * Prevents a supplier from reading or editing another company's offers.
 */
async function resolveOwnedSupplier(req) {
  const supplier = await prisma.suppliers.findFirst({
    where: { user_id: req.user.userId }
  });

  if (!supplier) {
    throw new AppError(
      'No supplier profile is linked to this account. Create a supplier profile first.',
      404,
      'SUPPLIER_PROFILE_REQUIRED'
    );
  }
  return supplier;
}

function parsePositiveDecimal(value, fieldName) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AppError(`${fieldName} must be a positive number`, 400, 'VALIDATION_ERROR');
  }
  return Number(parsed.toFixed(2));
}

/**
 * GET /api/catalogue
 * Public list of every supplier offer. Optional filters: supplierId, productId.
 */
async function listCatalogue(req, res, next) {
  try {
    const { supplierId, productId, limit } = req.query;

    // Clamped ceiling so ?limit=999999 cannot be looped to dump the table.
    let take = MAX_LIST_LIMIT;
    if (limit !== undefined && String(limit).trim() !== '') {
      const parsedLimit = Number(limit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        throw new AppError('limit must be a positive integer', 400, 'VALIDATION_ERROR');
      }
      take = Math.min(parsedLimit, MAX_LIST_LIMIT);
    }

    const where = { retired_at: null };
    if (supplierId !== undefined && String(supplierId).trim() !== '') {
      where.supplier_id = readIdentifier(String(supplierId), 'supplierId');
    }
    if (productId !== undefined && String(productId).trim() !== '') {
      where.product_id = readIdentifier(String(productId), 'productId');
    }

    const offers = await prisma.supplier_catalogue.findMany({
      where,
      include: INCLUDE_RELATIONS,
      orderBy: { price_per_unit: 'asc' },
      take
    });

    return res.status(200).json({
      success: true,
      data: offers.map(formatOffer),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * GET /api/catalogue/me
 * Supplier-only: the authenticated company's own offers.
 */
async function getMyCatalogue(req, res, next) {
  try {
    const supplier = await resolveOwnedSupplier(req);

    const offers = await prisma.supplier_catalogue.findMany({
      where: { supplier_id: supplier.supplier_id, retired_at: null },
      include: INCLUDE_RELATIONS,
      orderBy: { price_per_unit: 'asc' }
    });

    return res.status(200).json({
      success: true,
      data: offers.map(formatOffer),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/catalogue
 * Supplier-only: publishes a commercial offer for a base product.
 * Enforces UNIQUE(supplier_id, product_id) with an explicit 409 message so the
 * UI can tell the supplier to edit the existing offer instead of duplicating it.
 */
async function createOffer(req, res, next) {
  try {
    const supplier = await resolveOwnedSupplier(req);
    const { productId, pricePerUnit, minOrderQty } = req.body;

    if (!productId) {
      throw new AppError('productId is required', 400, 'VALIDATION_ERROR');
    }

    const price = parsePositiveDecimal(pricePerUnit, 'pricePerUnit');
    const moq = parsePositiveDecimal(minOrderQty, 'minOrderQty');

    const product = await prisma.products.findUnique({ where: { product_id: productId } });
    if (!product) {
      throw new AppError('Product not found in the shared catalogue', 404, 'PRODUCT_NOT_FOUND');
    }

    const duplicate = await prisma.supplier_catalogue.findUnique({
      where: {
        supplier_id_product_id: {
          supplier_id: supplier.supplier_id,
          product_id: productId
        }
      }
    });

    if (duplicate?.retired_at) {
      const restored = await prisma.supplier_catalogue.updateMany({
        where: { catalogue_id: duplicate.catalogue_id, retired_at: { not: null } },
        data: { retired_at: null, price_per_unit: price, min_order_qty: moq }
      });
      if (restored.count) {
        const offer = await prisma.supplier_catalogue.findUnique({ where: { catalogue_id: duplicate.catalogue_id }, include: INCLUDE_RELATIONS });
        return res.status(201).json({ success: true, data: formatOffer(offer) });
      }
    }
    if (duplicate) {
      throw new AppError(
        'Your company already has an offer for this product. Update the existing offer instead.',
        409,
        'DUPLICATE_CATALOGUE_OFFER'
      );
    }

    const created = await prisma.supplier_catalogue.create({
      data: {
        catalogue_id: crypto.randomUUID(),
        supplier_id: supplier.supplier_id,
        product_id: productId,
        price_per_unit: price,
        min_order_qty: moq
      },
      include: INCLUDE_RELATIONS
    });

    return res.status(201).json({
      success: true,
      data: formatOffer(created),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * PATCH /api/catalogue/:id
 * Supplier-only: changes price and/or MOQ on an offer the company owns.
 * Existing pools keep their own target_moq snapshot (Decision 6.2), so editing
 * an offer never rewrites the history of pools already created from it.
 */
async function updateOffer(req, res, next) {
  try {
    const supplier = await resolveOwnedSupplier(req);
    const { id } = req.params;
    const { pricePerUnit, minOrderQty } = req.body;

    const offer = await prisma.supplier_catalogue.findUnique({
      where: { catalogue_id: id },
      include: INCLUDE_RELATIONS
    });

    if (!offer || offer.retired_at) {
      throw new AppError('Catalogue offer not found', 404, 'CATALOGUE_OFFER_NOT_FOUND');
    }
    if (offer.supplier_id !== supplier.supplier_id) {
      throw new AppError('You can only edit your own catalogue offers', 403, 'FORBIDDEN');
    }

    const data = {};
    if (pricePerUnit !== undefined) data.price_per_unit = parsePositiveDecimal(pricePerUnit, 'pricePerUnit');
    if (minOrderQty !== undefined) data.min_order_qty = parsePositiveDecimal(minOrderQty, 'minOrderQty');

    if (Object.keys(data).length === 0) {
      throw new AppError('Supply pricePerUnit and/or minOrderQty', 400, 'VALIDATION_ERROR');
    }

    const updated = await prisma.supplier_catalogue.update({
      where: { catalogue_id: id, retired_at: null },
      data,
      include: INCLUDE_RELATIONS
    });

    return res.status(200).json({
      success: true,
      data: formatOffer(updated),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * DELETE /api/catalogue/:id
 * Supplier-only. Refused while buying pools reference the offer, because
 * buying_pools.catalogue_id uses ON DELETE RESTRICT.
 */
async function deleteOffer(req, res, next) {
  try {
    const supplier = await resolveOwnedSupplier(req);
    const { id } = req.params;

    const offer = await prisma.supplier_catalogue.findUnique({ where: { catalogue_id: id } });
    if (!offer) {
      throw new AppError('Catalogue offer not found', 404, 'CATALOGUE_OFFER_NOT_FOUND');
    }
    if (offer.supplier_id !== supplier.supplier_id) {
      throw new AppError('You can only delete your own catalogue offers', 403, 'FORBIDDEN');
    }

    await require('../pools/poolLifecycle').expireStalePools(prisma);
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT catalogue_id FROM supplier_catalogue WHERE catalogue_id = ${id} FOR UPDATE`;
      const active = await tx.buying_pools.findFirst({ where: { catalogue_id: id, status: 'ACTIVE' } });
      if (active) throw new AppError('Close active pool ' + active.pool_id + ' before removing this offer.', 409, 'CATALOGUE_OFFER_IN_USE');
      const history = await tx.buying_pools.count({ where: { catalogue_id: id } });
      if (history) await tx.supplier_catalogue.update({ where: { catalogue_id: id }, data: { retired_at: new Date() } });
      else await tx.supplier_catalogue.deleteMany({ where: { catalogue_id: id } });
    });

    return res.status(200).json({
      success: true,
      data: { catalogueId: id, deleted: true },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  listCatalogue,
  getMyCatalogue,
  createOffer,
  updateOffer,
  deleteOffer,
  formatOffer
};
