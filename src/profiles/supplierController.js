// ============================================================================
// File: src/profiles/supplierController.js
// Owner: Dhruv (Database & Auth)
// Purpose: Supplier company profile CRUD operations using Prisma ORM.
// ============================================================================

const crypto = require('crypto');
const prisma = require('../db/prisma');
const { validateCoordinates, formatPointWKT } = require('../utils/geoUtils');

// UPI VPA, e.g. freshfoods@okicici. Kept deliberately strict: the server builds
// payment links from this value, so it must be a single well-formed address.
const UPI_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}@[a-zA-Z]{2,32}$/;

/** Returns { valid, value?, error? } for an optional UPI ID. */
function normalizeUpiId(upiId) {
  if (upiId === undefined || upiId === null || String(upiId).trim() === '') {
    return { valid: true, value: null };
  }
  const value = String(upiId).trim().toLowerCase();
  if (!UPI_ID_PATTERN.test(value)) {
    return { valid: false, error: 'UPI ID must look like name@bank, e.g. freshfoods@okicici' };
  }
  return { valid: true, value };
}

/**
 * Create a new supplier company profile.
 * Viva Note: user_id is automatically linked to req.user.userId (Decision 2.1).
 */
async function createSupplier(req, res) {
  const { companyName, contactEmail, upiId, latitude, longitude } = req.body;

  if (!companyName || typeof companyName !== 'string' || companyName.trim().length === 0) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Company name is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!contactEmail || !emailRegex.test(contactEmail.trim())) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'A valid contact email is required'
      },
      timestamp: new Date().toISOString()
    });
  }

  const coordCheck = validateCoordinates(latitude, longitude);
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

  const upiCheck = normalizeUpiId(upiId);
  if (!upiCheck.valid) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_UPI_ID', message: upiCheck.error },
      timestamp: new Date().toISOString()
    });
  }

  const cleanName = companyName.trim();
  const cleanEmail = contactEmail.trim().toLowerCase();
  const supplierId = crypto.randomUUID();
  const pointWkt = formatPointWKT(coordCheck.lng, coordCheck.lat);

  try {
    // Check if supplier contact email is already registered
    const existing = await prisma.suppliers.findFirst({
      where: { contact_email: cleanEmail }
    });

    if (existing) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'DUPLICATE_EMAIL',
          message: 'Contact email is already registered to another supplier company'
        },
        timestamp: new Date().toISOString()
      });
    }

    await prisma.$executeRaw`
      INSERT INTO suppliers (supplier_id, user_id, company_name, contact_email, upi_id, contact_phone, warehouse_coord)
      VALUES (${supplierId}, ${req.user.userId}, ${cleanName}, ${cleanEmail}, ${upiCheck.value}, ${req.body.contactPhone ?? null}, ST_GeomFromText(${pointWkt}, 4326))
    `;

    return res.status(201).json({
      success: true,
      data: {
        supplierId,
        userId: req.user.userId,
        companyName: cleanName,
        contactEmail: cleanEmail,
        contactPhone: req.body.contactPhone ?? null,
        verificationStatus: 'PENDING',
        upiId: upiCheck.value,
        warehouseLocation: {
          latitude: coordCheck.lat,
          longitude: coordCheck.lng
        }
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Create Supplier Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to create supplier profile',
        details: error.message
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Get supplier profile linked to the logged-in supplier user.
 */
async function getMySupplier(req, res) {
  try {
    const rows = await prisma.$queryRaw`
      SELECT 
        supplier_id AS supplierId,
        user_id AS userId,
        company_name AS companyName,
        contact_email AS contactEmail,
        upi_id AS upiId, contact_phone AS contactPhone, verification_status AS verificationStatus,
        ST_X(warehouse_coord) AS longitude,
        ST_Y(warehouse_coord) AS latitude
      FROM suppliers
      WHERE user_id = ${req.user.userId}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: {
          code: 'PROFILE_NOT_FOUND',
          message: 'No supplier company profile found for this user account'
        },
        timestamp: new Date().toISOString()
      });
    }

    const s = rows[0];
    return res.status(200).json({
      success: true,
      data: {
        supplierId: s.supplierId,
        userId: s.userId,
        companyName: s.companyName,
        contactEmail: s.contactEmail,
        upiId: s.upiId || null, contactPhone: s.contactPhone, verificationStatus: s.verificationStatus,
        warehouseLocation: {
          latitude: Number(s.latitude),
          longitude: Number(s.longitude)
        }
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Get My Supplier Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to retrieve supplier profile'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Get public details of any supplier by ID.
 */
async function getSupplierById(req, res) {
  const { id } = req.params;

  try {
    const rows = await prisma.$queryRaw`
      SELECT
        supplier_id AS supplierId,
        user_id AS userId,
        company_name AS companyName,
        contact_email AS contactEmail,
        ST_X(warehouse_coord) AS longitude,
        ST_Y(warehouse_coord) AS latitude
      FROM suppliers
      WHERE supplier_id = ${id}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: {
          code: 'SUPPLIER_NOT_FOUND',
          message: `Supplier with ID '${id}' was not found`
        },
        timestamp: new Date().toISOString()
      });
    }

    const s = rows[0];
    const isOwner = s.userId === req.user.userId;

    return res.status(200).json({
      success: true,
      data: {
        supplierId: s.supplierId,
        companyName: s.companyName,
        // The company's contact mailbox is personal data; only the owning
        // supplier reads it back from this endpoint. Buyers get it through the
        // pool they are actually part of.
        ...(isOwner ? { contactEmail: s.contactEmail } : {}),
        warehouseLocation: {
          latitude: Number(s.latitude),
          longitude: Number(s.longitude)
        }
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[Get Supplier By ID Error]:', error);
    return res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to retrieve supplier profile'
      },
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * PATCH /api/suppliers/:id
 * Owner-only partial update of the company profile and warehouse coordinate.
 */
async function updateSupplier(req, res, next) {
  const { id } = req.params;
  const { companyName, contactEmail, upiId, latitude, longitude } = req.body;

  try {
    const existing = await prisma.suppliers.findUnique({ where: { supplier_id: id } });
    if (!existing) {
      return res.status(404).json({
        success: false,
        error: { code: 'SUPPLIER_NOT_FOUND', message: `Supplier with ID '${id}' was not found` },
        timestamp: new Date().toISOString()
      });
    }
    if (existing.user_id !== req.user.userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You can only edit your own supplier company.' },
        timestamp: new Date().toISOString()
      });
    }

    const data = {};

    if (companyName !== undefined) {
      if (typeof companyName !== 'string' || companyName.trim().length === 0) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'Company name cannot be empty' },
          timestamp: new Date().toISOString()
        });
      }
      data.company_name = companyName.trim();
    }

    if (contactEmail !== undefined) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (typeof contactEmail !== 'string' || !emailRegex.test(contactEmail.trim())) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'A valid contact email is required' },
          timestamp: new Date().toISOString()
        });
      }
      data.contact_email = contactEmail.trim().toLowerCase();
    }

    if (req.body.contactPhone !== undefined) data.contact_phone = req.body.contactPhone;
    if (upiId !== undefined) {
      const upiCheck = normalizeUpiId(upiId);
      if (!upiCheck.valid) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_UPI_ID', message: upiCheck.error },
          timestamp: new Date().toISOString()
        });
      }
      data.upi_id = upiCheck.value;
    }

    const hasLat = latitude !== undefined;
    const hasLng = longitude !== undefined;
    if (hasLat !== hasLng) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_COORDINATES', message: 'Supply both latitude and longitude, or neither.' },
        timestamp: new Date().toISOString()
      });
    }
    let coords = null;
    if (hasLat && hasLng) {
      const coordCheck = validateCoordinates(latitude, longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_COORDINATES', message: coordCheck.error },
          timestamp: new Date().toISOString()
        });
      }
      coords = coordCheck;
    }

    if (Object.keys(data).length === 0 && !coords) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'No updatable fields supplied' },
        timestamp: new Date().toISOString()
      });
    }

    if (Object.keys(data).length > 0) {
      const identityChanged = ['company_name', 'upi_id', 'contact_email', 'contact_phone'].some(key => key in data && data[key] !== existing[key]);
      if (identityChanged && existing.verification_status !== 'SUSPENDED') data.verification_status = 'PENDING';
      const changed = await prisma.suppliers.updateMany({
        where: { supplier_id: id, verification_status: existing.verification_status, company_name: existing.company_name, upi_id: existing.upi_id, contact_email: existing.contact_email, contact_phone: existing.contact_phone }, data
      });
      if (!changed.count) return res.status(409).json({ error: { code: 'PROFILE_CHANGED', message: 'Profile changed. Reload and try again.' } });
    }

    if (coords) {
      const pointWkt = formatPointWKT(coords.lng, coords.lat);
      await prisma.$executeRaw`
        UPDATE suppliers
        SET warehouse_coord = ST_GeomFromText(${pointWkt}, 4326)
        WHERE supplier_id = ${id}
      `;
    }

    const rows = await prisma.$queryRaw`
      SELECT
        supplier_id AS supplierId,
        user_id AS userId,
        company_name AS companyName,
        contact_email AS contactEmail,
        upi_id AS upiId, contact_phone AS contactPhone, verification_status AS verificationStatus,
        ST_X(warehouse_coord) AS longitude,
        ST_Y(warehouse_coord) AS latitude
      FROM suppliers
      WHERE supplier_id = ${id}
      LIMIT 1
    `;
    const s = rows[0];

    return res.status(200).json({
      success: true,
      data: {
        supplierId: s.supplierId,
        userId: s.userId,
        companyName: s.companyName,
        contactEmail: s.contactEmail,
        upiId: s.upiId || null, contactPhone: s.contactPhone, verificationStatus: s.verificationStatus,
        warehouseLocation: { latitude: Number(s.latitude), longitude: Number(s.longitude) }
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    if (error && error.code === 'P2002') {
      return res.status(409).json({
        success: false,
        error: { code: 'DUPLICATE_EMAIL', message: 'That contact email already belongs to another supplier.' },
        timestamp: new Date().toISOString()
      });
    }
    return next(error);
  }
}

/**
 * DELETE /api/suppliers/:id
 * Owner-only. Refused with 409 while catalogue offers reference the company
 * (fk_catalogue_supplier is ON DELETE RESTRICT).
 */
async function deleteSupplier(req, res, next) {
  const { id } = req.params;

  try {
    const existing = await prisma.suppliers.findUnique({ where: { supplier_id: id } });
    if (!existing) {
      return res.status(404).json({
        success: false,
        error: { code: 'SUPPLIER_NOT_FOUND', message: `Supplier with ID '${id}' was not found` },
        timestamp: new Date().toISOString()
      });
    }
    if (existing.user_id !== req.user.userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You can only delete your own supplier company.' },
        timestamp: new Date().toISOString()
      });
    }

    const offerCount = await prisma.supplier_catalogue.count({ where: { supplier_id: id } });
    if (offerCount > 0) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'SUPPLIER_IN_USE',
          message: `Cannot delete company: ${offerCount} catalogue offer(s) still belong to it.`
        },
        timestamp: new Date().toISOString()
      });
    }

    await prisma.suppliers.delete({ where: { supplier_id: id } });

    return res.status(200).json({
      success: true,
      data: { supplierId: id, deleted: true },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    if (error && error.code === 'P2003') {
      return res.status(409).json({
        success: false,
        error: { code: 'SUPPLIER_IN_USE', message: 'This company is still referenced by catalogue offers.' },
        timestamp: new Date().toISOString()
      });
    }
    return next(error);
  }
}

module.exports = {
  createSupplier,
  getMySupplier,
  getSupplierById,
  updateSupplier,
  deleteSupplier
};

