# CoBuy — Security, Order Edit & UI Changes Log

Summary of changes prepared for review before submission. All changes are backward-compatible with the existing MySQL schema (no database migrations required).

---

## 1. Security & Bot-Resilience Hardening

### Global API Rate Limiter — `src/app.js`
- Mounted `apiLimiter` (`express-rate-limit`) on `/api` before all route handlers.
- Window: 60 seconds; Limit: `200` requests/min in production (`1000` in development, overridable via `API_RATE_LIMIT_MAX`).
- Returns `429 RATE_LIMITED` in CoBuy's standard JSON error envelope.
- Auth endpoints under `/api/users/*` continue to enforce their stricter per-route credential limiters on top of this.

### Throttled Stale Pool Expiration — `src/pools/poolLifecycle.js`
- `expireStalePools()` previously ran an `UPDATE buying_pools` query on every `GET /api/pools/nearby` / `/discover` / `/` / `/:id` request.
- Added a 30-second in-process throttle (`EXPIRE_SWEEP_INTERVAL_MS = 30000`) and in-flight promise deduplication (`inFlightSweep`) so bot/read bursts cannot cause DB write amplification.
- Callers or tests passing an explicit `now` timestamp or `{ force: true }` bypass the throttle.

### Shared Product Tampering Guard — `src/catalogue/productController.js`
- Updated `updateProduct` (`PATCH /api/products/:id`) to return `409 PRODUCT_IN_USE` if any other supplier already has a `supplier_catalogue` offer referencing that product, preventing one supplier from renaming or changing the unit of another supplier's active product.

### API Cache-Control (`no-store`) — `src/middleware/security.js`, `src/app.js`
- Added `noStoreApiResponses` middleware on `/api/*` (`Cache-Control: no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`) so browsers and shared proxies never cache sensitive authenticated JSON responses.

### Bounded Pool Listing — `src/pools/poolController.js`
- Added an integer `limit` query parameter (`1..200`, default `200`) to `GET /api/pools` so unauthenticated or bot requests cannot trigger unbounded table dumps.

### Graceful Server Shutdown — `src/app.js`
- Added `SIGTERM` / `SIGINT` handlers to close the HTTP server and disconnect Prisma cleanly instead of aborting in-flight transactions on restart.

---

## 2. Limited-Time Order Quantity Editing

### Backend — `src/orders/orderController.js`, `src/orders/orderRoutes.js`
- Added `PATCH /api/orders/:id` (`updateOrderQuantity`), restricted to the owning `restaurant_owner`.
- Uses `SELECT ... FOR UPDATE` row locking inside `prisma.$transaction`.
- Enforces:
  - `pool.status === 'ACTIVE'` and `order.payment_status === 'PENDING'`.
  - **15-minute grace window** after order placement (`ORDER_EDIT_WINDOW_MINUTES`, default `15`) to fix typos/misclicks.
  - **30-minute pre-expiry cutoff** (`ORDER_EDIT_EXPIRY_CUTOFF_MINUTES`, default `30`) so kitchens cannot drop or alter quantities right before a pool closes.
- Atomically updates `micro_orders.requested_qty`, `pledged_amount`, and `buying_pools.current_qty`, and transitions the pool to `FULFILLED` if the new total meets `target_moq`.
- Added `poolExpirationTime` to `GET /api/orders/my` so the frontend knows when the pre-expiry cutoff applies.

### Frontend — `src/client/js/api/client.js`, `src/client/js/pages/OrdersPage.js`
- Added `api.updateOrderQuantity(orderId, requestedQty)` and passed `poolExpirationTime` through `normalizeOrder()`.
- Added an **Edit Qty** button on eligible active orders within the 15-minute window and outside the 30-minute pre-expiry cutoff.

---

## 3. Map & UI Fixes

### Map Search Place-Name Accuracy — `src/client/js/components/LocationPicker.js`
- Added `props.locality`, `props.suburb`, and `props.county` to `featureLabel()` so Indian neighborhood/locality names are preserved.
- Added `skipNextReverseLookup` so selecting a search result is no longer overwritten 400 ms later by `Photon /reverse` firing on `map.on('moveend')`.

### Removed Redundant UI Explainer Cards
- Removed the *"How the radius filter works"*, *"How payment works"*, and *"How CoBuy Group Buying Works"* cards from:
  - `src/client/js/pages/PoolDiscoveryPage.js`
  - `src/client/js/pages/OrdersPage.js`
  - `src/client/js/pages/RestaurantDashboardPage.js`

---

## 4. Notes on Deferred Schema-Dependent Items
- **Catalogue soft-delete for `CANCELLED` pools:** Currently blocked by `ON DELETE RESTRICT` on `buying_pools.catalogue_id`. Cleanly solved post-submission by adding an `is_active` column to `supplier_catalogue` so offers with `CANCELLED` pools can be archived without breaking historical pool records.
- **Scam / catfish prevention & contact info:** Solved in Phase 2 by adding `contact_phone` + supplier KYB verification (`PENDING` → `VERIFIED`) and routing payments through an escrow gateway (Razorpay Route / Cashfree) rather than direct supplier `upi_id` transfers.
