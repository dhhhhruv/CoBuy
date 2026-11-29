const express = require('express');
const prisma = require('../db/prisma');
const { AppError } = require('../middleware/errorHandler');
const { readString, validatePathIds } = require('../middleware/security');
const { authenticate, requireRole } = require('../auth/authMiddleware');
const router = express.Router();

function reviewVersion(profile) {
  const fields = [profile.name, profile.email, profile.phone, profile.payee, profile.status];
  return require('crypto').createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
router.use(authenticate, requireRole(['admin']));
router.get('/', async (req, res, next) => {
  try {
    const businesses = await prisma.$queryRaw`
      SELECT 'supplier' AS kind, supplier_id AS id, company_name AS name, contact_email AS email,
        contact_phone AS phone, upi_id AS payee, verification_status AS status FROM suppliers
      UNION ALL
      SELECT 'kitchen', restaurant_id, business_name, contact_email, contact_phone, NULL, verification_status FROM restaurants
      ORDER BY name, id`;
    const reports =
      await prisma.$queryRaw`SELECT r.order_id AS orderId, r.reason, sc.supplier_id AS supplierId
      FROM order_reports r JOIN micro_orders o ON o.order_id = r.order_id
      JOIN buying_pools p ON p.pool_id = o.pool_id JOIN supplier_catalogue sc ON sc.catalogue_id = p.catalogue_id
      ORDER BY r.created_at DESC`;
    res.json({
      success: true,
      data: { businesses: businesses.map((b) => ({ ...b, version: reviewVersion(b) })), reports }
    });
  } catch (error) {
    next(error);
  }
});

router.post('/:kind/:id', validatePathIds('id'), async (req, res, next) => {
  try {
    const { kind, id } = req.params;
    const { decision, expected } = req.body;
    const note = readString(req.body.note, 'Review note', { maxLength: 400 });
    if (
      !['VERIFIED', 'SUSPENDED', 'PENDING'].includes(decision) ||
      !['supplier', 'kitchen'].includes(kind)
    ) {
      throw new AppError('Invalid review decision.', 400, 'INVALID_REVIEW');
    }
    await prisma.$transaction(async (tx) => {
      const rows =
        kind === 'supplier'
          ? await tx.$queryRaw`SELECT user_id AS owner, company_name AS name, contact_email AS email, contact_phone AS phone,
            upi_id AS payee, verification_status AS status FROM suppliers WHERE supplier_id = ${id} FOR UPDATE`
          : await tx.$queryRaw`SELECT owner_id AS owner, business_name AS name, contact_email AS email, contact_phone AS phone,
            NULL AS payee, verification_status AS status FROM restaurants WHERE restaurant_id = ${id} FOR UPDATE`;
      const profile = rows[0];
      if (!profile) throw new AppError('Business not found.', 404, 'NOT_FOUND');
      if (profile.owner === req.user.userId)
        throw new AppError('Another reviewer must review your business.', 403, 'FORBIDDEN');
      if (reviewVersion(profile) !== expected) {
        throw new AppError('Profile changed. Review the current details.', 409, 'STALE_REVIEW');
      }
      if (
        decision === 'VERIFIED' &&
        (!profile.email || !profile.phone || (kind === 'supplier' && !profile.payee))
      ) {
        throw new AppError(
          'Complete the business contacts and supplier payee before approval.',
          409,
          'INCOMPLETE_PROFILE'
        );
      }
      if (kind === 'supplier')
        await tx.suppliers.update({
          where: { supplier_id: id },
          data: { verification_status: decision }
        });
      else
        await tx.restaurants.update({
          where: { restaurant_id: id },
          data: { verification_status: decision }
        });
      await tx.$executeRaw`INSERT INTO verification_reviews (business_id,business_type,reviewer_id,decision,note,reviewed_payee)
        VALUES (${id}, ${kind}, ${req.user.userId}, ${decision}, ${note}, ${profile.payee})`;
    });
    res.json({ success: true, data: { decision } });
  } catch (error) {
    next(error);
  }
});
module.exports = router;
