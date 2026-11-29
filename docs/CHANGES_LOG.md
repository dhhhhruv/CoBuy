# CoBuy — Security, Order Edit & UI Changes Log

Complete summary of all changes on branch `feat/security-and-order-fixes` for review before merging into `main`.  
All changes are **100% backward-compatible** with the existing MySQL schema (no database migrations required, no new npm dependencies).

---

## 1. Security & Bot-Resilience Hardening

### Global API Rate Limiter — `src/app.js`
- Mounted `apiLimiter` (`express-rate-limit`) on `/api` before all route handlers.
- Window: `60s`; Limit: `200` requests/min in production (`1000` in development, overridable via `API_RATE_LIMIT_MAX`).
- Returns `429 RATE_LIMITED` in CoBuy's standard JSON error envelope.
- Auth endpoints under `/api/users/*` continue to enforce their stricter per-route credential limiters on top of this.

### Throttled Stale Pool Expiration — `src/pools/poolLifecycle.js`
- `expireStalePools()` previously ran an `UPDATE buying_pools` query on every `GET /api/pools/nearby`, `/discover`, `/`, and `/:id` request.
- Added a `30s` in-process throttle (`EXPIRE_SWEEP_INTERVAL_MS = 30000`) and in-flight promise deduplication (`inFlightSweep`) so bot/read bursts cannot cause DB write amplification.
- Callers or tests passing an explicit `now` timestamp or `{ force: true }` bypass the throttle.

### Shared Product Tampering Guard — `src/catalogue/productController.js`
- Updated `updateProduct` (`PATCH /api/products/:id`) to return `409 PRODUCT_IN_USE` if any other supplier already has a `supplier_catalogue` offer referencing that product, preventing one supplier from renaming or changing the unit of another supplier's active product.

### API Cache-Control (`no-store`) — `src/middleware/security.js`, `src/app.js`
- Added `noStoreApiResponses` middleware on `/api/*` (`Cache-Control: no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`) so browsers and shared proxies never cache sensitive authenticated JSON responses.

### Bounded List Queries & Filter Validation — `src/pools/poolController.js`, `src/catalogue/catalogueController.js`, `src/pools/discoveryController.js`
- `GET /api/pools`: Added an integer `limit` query param (`1..200`, default `200`).
- `GET /api/catalogue`: Added an integer `limit` query param (`1..200`, default `200`) and validated `supplierId` / `productId` using `readIdentifier`.
- `GET /api/pools/nearby` & `/discover`: Validated `restaurantId` against `IDENTIFIER_PATTERN` (`400 INVALID_IDENTIFIER`) and added `LIMIT 200` to both raw spatial discovery queries.

### Production Health-Check Error Guard — `src/app.js`
- Updated `GET /health` so when `NODE_ENV === 'production'`, raw `dbStatus.error` internals are hidden behind `'Database unavailable'` (full details still shown in development).

### Graceful Server Shutdown — `src/app.js`
- Added `SIGTERM` / `SIGINT` handlers inside `require.main === module` to close the HTTP server and disconnect Prisma cleanly instead of aborting in-flight transactions on restart.

### Payment Reference (UPI UTR) Privacy — `src/orders/orderController.js`
- In `GET /api/orders/pool/:poolId`, masked `paymentReference` so participating kitchens cannot see other kitchens' UPI UTR bank references — only the pool's supplier and the owning kitchen see it.

### Restaurant Profile Input Bounds — `src/profiles/restaurantController.js`
- On `POST /api/restaurants`: enforced `businessName.trim().length <= 100` (preventing raw MySQL truncation `500` errors) and rejected negative, `NaN`, or oversized `walletBalance` (`400 VALIDATION_ERROR`).

---

## 2. Limited-Time Order Quantity Editing

### Backend — `src/orders/orderController.js`, `src/orders/orderRoutes.js`
- Added `PATCH /api/orders/:id` (`updateOrderQuantity`), restricted to the owning `restaurant_owner`.
- Uses `SELECT ... FOR UPDATE` row locking inside `prisma.$transaction`.
- Enforces:
  - `pool.status === 'ACTIVE'` and `order.payment_status === 'PENDING'`.
  - **15-minute grace window** after order placement (`ORDER_EDIT_WINDOW_MINUTES`, default `15`) to fix typos/misclicks.
  - **30-minute pre-expiry cutoff** (`ORDER_EDIT_EXPIRY_CUTOFF_MINUTES`, default `30`) so kitchens cannot alter quantities right before a pool closes.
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

## 4. Commit History on This Branch (for Merge Review)
1. `4e1d2ad` — Global `/api` rate limiter, `30s` pool sweep throttle, shared-product guard, `PATCH /api/orders/:id`, map search fix, UI explainer removal, initial log
2. `30376e1` — Bound `GET /api/pools` query limit to max 200 rows
3. `b1dfeb1` — Bound `GET /api/catalogue` limit and validate filter IDs
4. `99c4ccc` — Add API `no-store` cache headers and graceful shutdown
5. `4781dfa` — Update `docs/CHANGES_LOG.md`
6. `fe4669a` — Hide internal database error details on `/health` in production
7. `d6966f6` — Validate `restaurantId` and cap spatial discovery queries to 200 rows
8. `80d25da` — Hide other kitchens' UPI `paymentReference` in `GET /api/orders/pool/:poolId`
9. `5067e09` — Validate `businessName` length and reject negative `walletBalance` on restaurant creation

*(Please merge with **Create a merge commit** rather than Squash and merge to preserve individual commits.)*

---

## 5. Notes on Deferred Schema-Dependent Items (Phase 2)
- **Catalogue soft-delete for `CANCELLED` pools:** Currently blocked by `ON DELETE RESTRICT` on `buying_pools.catalogue_id`. Cleanly solved post-submission by adding an `is_active` column to `supplier_catalogue` so offers with `CANCELLED` pools can be archived without breaking historical pool records.
- **Scam / catfish prevention & contact info:** Solved in Phase 2 by adding `contact_phone` + supplier KYB verification (`PENDING` → `VERIFIED`) and routing payments through an escrow gateway (Razorpay Route / Cashfree) rather than direct supplier `upi_id` transfers.
