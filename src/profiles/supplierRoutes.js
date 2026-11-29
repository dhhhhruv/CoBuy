// ============================================================================
// File: src/profiles/supplierRoutes.js
// Owner: Dhruv (Database & Auth)
// Purpose: Express routes for supplier company profiles.
// ============================================================================

const express = require('express');
const router = express.Router();
const { readContact } = require('./contact');
function validateContacts(req, res, next) {
  if (req.body.contactPhone !== undefined) req.body.contactPhone = readContact(req.body.contactPhone, 'phone');
  next();
}
const supplierController = require('./supplierController');
const { authenticate, requireRole } = require('../auth/authMiddleware');
const { validatePathIds } = require('../middleware/security');

// Protected: Only authenticated suppliers can create or manage their company profile
router.post('/', authenticate, requireRole(['supplier']), validateContacts, supplierController.createSupplier);
router.get('/me', authenticate, requireRole(['supplier']), supplierController.getMySupplier);

// Owner-only profile maintenance. The controller re-checks ownership.
router.patch('/:id', authenticate, requireRole(['supplier']), validatePathIds('id'), validateContacts, supplierController.updateSupplier);
router.delete('/:id', authenticate, requireRole(['supplier']), validatePathIds('id'), supplierController.deleteSupplier);

// Signed-in only: the company contact email is not public. The controller hides
// it from everyone except the owning supplier.
router.get('/:id', authenticate, validatePathIds('id'), supplierController.getSupplierById);

module.exports = router;

