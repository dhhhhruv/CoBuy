// ============================================================================
// File: src/profiles/restaurantRoutes.js
// Owner: Dhruv (Database & Auth)
// Purpose: Express routes for restaurant profiles.
// ============================================================================

const express = require('express');
const router = express.Router();
const { readContact } = require('./contact');
function validateContacts(req, res, next) {
  if (req.body.contactPhone !== undefined) req.body.contactPhone = readContact(req.body.contactPhone, 'phone');
  if (req.body.contactEmail !== undefined) req.body.contactEmail = readContact(req.body.contactEmail, 'email');
  next();
}
const restaurantController = require('./restaurantController');
const { authenticate, requireRole } = require('../auth/authMiddleware');
const { validatePathIds } = require('../middleware/security');

// Protected: Only authenticated restaurant owners can create or view their kitchens
router.post('/', authenticate, requireRole(['restaurant_owner']), validateContacts, restaurantController.createRestaurant);
router.get('/me', authenticate, requireRole(['restaurant_owner']), restaurantController.getMyRestaurants);

// Owner-only profile maintenance. The controller re-checks ownership.
router.patch('/:id', authenticate, requireRole(['restaurant_owner']), validatePathIds('id'), validateContacts, restaurantController.updateRestaurant);
router.delete('/:id', authenticate, requireRole(['restaurant_owner']), validatePathIds('id'), restaurantController.deleteRestaurant);

// Signed-in only: a kitchen profile carries its owner id, wallet balance and
// exact address, so it is not public. The controller returns the full record to
// the owner and a business-facing projection to everyone else.
router.get('/:id', authenticate, validatePathIds('id'), restaurantController.getRestaurantById);

module.exports = router;

