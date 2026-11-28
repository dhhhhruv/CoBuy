# CoBuy — Architectural & Technical Decisions Log

This document records all settled architectural, schema, and design decisions for CoBuy. It serves as the definitive reference for the team (Dhruv, Shaaz, Debangshu) and explains the technical rationale required for viva defense.

---

## 1. Database & ORM Selection
- **Database Engine:** MySQL (version 8.0+).
- **ORM / Data Access Layer:** Prisma ORM (`@prisma/client`).
- **Rationale & Viva Defense:** 
  - Prisma provides type-safe database queries, automated relational modeling, and atomic transaction handling across the core entities.
  - **Prisma & Spatial Limitation (Viva Highlight):** Prisma's schema definition language does not natively support MySQL WGS 84 spatial types (`POINT SRID 4326`) or `SPATIAL INDEX`. We represent spatial columns as `Unsupported("point")` in `schema.prisma`. For standard CRUD operations and relations, we use standard Prisma Client methods (`prisma.users`, `prisma.restaurants`, etc.); for spatial queries (`ST_Distance_Sphere`), we execute native SQL via `prisma.$queryRaw`.
  - InnoDB engine provides full ACID transaction support for concurrent micro-order quantity aggregation.

---

## 2. Schema Refinements & Keys

### 2.1. Linking SUPPLIERS to USERS
- **Decision:** Add `user_id UUID NOT NULL` as a foreign key in `SUPPLIERS` referencing `USERS(user_id)`.
- **Rationale:** The initial 8-table schema allowed users to hold the `supplier` role in `USER_ROLES`, but did not link a user account to a specific company record in `SUPPLIERS`. Without this link, a logged-in supplier could not identify which company profile and catalogue offers they manage.
- **Cardinality:** 1:1 or 1:N (one user manages a supplier profile).
- **Constraint:** `FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE RESTRICT`.

### 2.2. Single Micro-Order per Restaurant per Pool
- **Decision:** Add a composite unique constraint `UNIQUE(pool_id, restaurant_id)` on `MICRO_ORDERS`.
- **Rationale:** 
  - Restricts each cloud kitchen to exactly one contribution per buying pool.
  - Simplifies aggregation logic, status checking, and viva explanation.
  - If a restaurant needs to change their requested quantity, they update their existing micro-order rather than creating duplicate competing rows.

### 2.3. Foreign Key ON DELETE Behavior
- **Decision:** `RESTRICT` on all foreign keys across the schema, except `CASCADE` on `USER_ROLES(user_id)`.
- **Rationale:**
  - `RESTRICT` prevents accidental deletion of parent records (e.g., deleting a supplier, restaurant, product, or catalogue entry that has active pools or orders). This maintains strict referential integrity and an audit trail.
  - `CASCADE` on `USER_ROLES` ensures that if a user account is deleted, their associated role mappings are cleaned up automatically without leaving orphaned role rows.

---

## 3. Data Types & Representation

### 3.1. Currency and Quantities
- **Decision:** Use `DECIMAL(10, 2)` for all monetary values (`wallet_balance`, `price_per_unit`, `pledged_amount`) and order quantities (`min_order_qty`, `target_moq`, `current_qty`, `requested_qty`).
- **Rationale:** 
  - Floating-point types (`FLOAT`, `DOUBLE`) suffer from binary representation errors (e.g., `0.1 + 0.2 = 0.30000000000000004`).
  - `DECIMAL(10, 2)` guarantees exact fixed-point arithmetic up to 10 total digits with 2 decimal places, preventing monetary discrepancy in financial totals and micro-orders.

### 3.2. Spatial Coordinates & The 5 km Radius Rule
- **Decision:**
  - `restaurants.location_coord`: `POINT NOT NULL SRID 4326`.
  - `suppliers.warehouse_coord`: `POINT NOT NULL SRID 4326`.
  - `buying_pools.geographic_zone`: `POINT NOT NULL SRID 4326` (represents the geographic centre point of the pool).
- **Distance Calculation:**
  ```sql
  ST_Distance_Sphere(restaurant.location_coord, buying_pool.geographic_zone) <= 5000
  ```
- **Rationale:**
  - `SRID 4326` corresponds to the WGS 84 spatial reference system (standard GPS latitude and longitude coordinates).
  - `ST_Distance_Sphere` calculates the great-circle distance between two points on an Earth sphere in metres, avoiding flat-plane Cartesian distortion.
  - Treating `geographic_zone` as the centre point defines a clear, unambiguous circular boundary (5,000 metres) for pool eligibility.

---

## 4. Authentication & Security
- **Decision:** Password hashing via `bcrypt` + Stateless authentication via JSON Web Tokens (`JWT`).
- **Rationale:**
  - `bcrypt`: Uses adaptive salt generation and configurable work factors (computational cost), defending against dictionary and rainbow table attacks. Plain passwords are never stored.
  - `JWT`: Compact, self-contained credentials passed in HTTP `Authorization: Bearer <token>` headers. Eliminates server-side session memory overhead and aligns with standard RESTful stateless design.

---

## 5. Enumerations & Allowed Domain Values

| Domain / Column | Allowed Values | Description |
|---|---|---|
| `buying_pools.status` | `'ACTIVE'`, `'FULFILLED'`, `'EXPIRED'`, `'CANCELLED'` | Pool lifecycle states |
| `micro_orders.payment_status` | `'PENDING'`, `'PAID'` | Micro-order payment status |
| `user_roles.role_name` | `'restaurant_owner'`, `'supplier'` | System authorization roles |

- **Enforcement:** Enforced at the database level via `CHECK` constraints or `VARCHAR` with validation, and validated in application request schemas.

---

## 6. Business Logic Rules (Cross-Area Alignment)
- **Pledged Amount Formula:** `pledged_amount = requested_qty * price_per_unit`.
- **Target MOQ Snapshot:** `buying_pools.target_moq` is copied from `supplier_catalogue.min_order_qty` at pool creation to preserve historical integrity even if the supplier later adjusts their catalogue minimum.
- **Unit Price Snapshot:** `buying_pools.unit_price` is copied from `supplier_catalogue.price_per_unit` at pool creation, so every kitchen in a pool pays the price it was shown. `pledged_amount` uses that snapshot, never the offer's live price.
- **Payment Gate:** `payment_status` may only become `PAID` once the pool is `FULFILLED`; an `ACTIVE`, `EXPIRED` or `CANCELLED` pool never charges a kitchen. This removes the need for a refund path for pools that never reach MOQ.
- **Current Quantity Running Total:** `buying_pools.current_qty` is maintained as a running sum updated inside an atomic transaction when micro-orders are placed, avoiding repeated `SUM()` table scans.

## 7. Relational Model & The 8 Cardinalities (Day 14 Final Specification)

CoBuy's core model consists of the 8 procurement tables specified in the project context, plus `refresh_tokens` added for rotating authentication tokens (9 tables total). Below is the exact cardinality breakdown and junction table justification for viva defense:

### 7.1. The 8 Relationships & Cardinalities
1. **`users` 1 : N `user_roles`**
   - **Participation:** Mandatory on `user_roles` (cannot exist without a user), optional on `users` (during transitional signup).
   - **Rule:** A single user can hold one or multiple roles (`restaurant_owner`, `supplier`).
   - **FK:** `user_roles.user_id` $\rightarrow$ `users.user_id` (`ON DELETE CASCADE`).

2. **`users` 1 : N `restaurants`**
   - **Participation:** Optional on `users` (only for users with `restaurant_owner` role); mandatory on `restaurants`.
   - **Rule:** A restaurant owner can register and operate multiple cloud kitchen branches under one account.
   - **FK:** `restaurants.owner_id` $\rightarrow$ `users.user_id` (`ON DELETE RESTRICT`).

3. **`users` 1 : N `suppliers`**
   - **Participation:** Optional on `users` (only for users with `supplier` role); mandatory on `suppliers`.
   - **Rule:** A supplier account is owned by a verified user identity.
   - **FK:** `suppliers.user_id` $\rightarrow$ `users.user_id` (`ON DELETE RESTRICT`).

4. **`suppliers` 1 : N `supplier_catalogue`**
   - **Participation:** Optional on `suppliers` (supplier can register before listing items); mandatory on `supplier_catalogue`.
   - **Rule:** A wholesale supplier publishes multiple catalogue offers.
   - **FK:** `supplier_catalogue.supplier_id` $\rightarrow$ `suppliers.supplier_id` (`ON DELETE RESTRICT`).

5. **`products` 1 : N `supplier_catalogue`**
   - **Participation:** Optional on `products` (system catalogue products might not yet be offered by any vendor); mandatory on `supplier_catalogue`.
   - **Rule:** A base wholesale product (e.g. "Tomatoes") can be offered by many competing suppliers at different prices and MOQs.
   - **FK:** `supplier_catalogue.product_id` $\rightarrow$ `products.product_id` (`ON DELETE RESTRICT`).

6. **`supplier_catalogue` 1 : N `buying_pools`**
   - **Participation:** Optional on `supplier_catalogue`; mandatory on `buying_pools`.
   - **Rule:** An active catalogue offer can have one or multiple time-windowed buying pools launched for it over time.
   - **FK:** `buying_pools.catalogue_id` $\rightarrow$ `supplier_catalogue.catalogue_id` (`ON DELETE RESTRICT`).

7. **`buying_pools` 1 : N `micro_orders`** & **`restaurants` 1 : N `micro_orders`**
   - **Participation:** Mandatory on `micro_orders` (each micro-order must specify both a pool and a restaurant).
   - **Rule:** Resolves the Many-to-Many relationship between `buying_pools` and `restaurants`.
   - **Composite Constraint:** `UNIQUE(pool_id, restaurant_id)` enforces that a kitchen participates at most once per buying pool.

8. **`users` 1 : N `refresh_tokens`**
   - **Participation:** Optional on `users` (a user with no active session has no row); mandatory on `refresh_tokens`.
   - **Rule:** One account can hold several concurrent refresh tokens (one per device/session). Revoking one session does not sign the user out everywhere.
   - **FK:** `refresh_tokens.user_id` $\rightarrow$ `users.user_id` (`ON DELETE CASCADE`).
   - **Viva Note:** This is an authentication extension, not part of the eight-table procurement model. It stores only the SHA-256 hash of each token, never the raw token.

### 7.2. The Two Junction Tables Resolving Many-to-Many Relationships
1. **`user_roles`**: Resolves Many-to-Many between `users` and abstract system roles. Composite Primary Key `(user_id, role_name)` prevents duplicate assignments.
2. **`supplier_catalogue`**: Resolves Many-to-Many between `suppliers` and `products`. An independent primary key `catalogue_id` is used with a composite unique key `UNIQUE(supplier_id, product_id)` to ensure a supplier does not create redundant duplicate pricing records for the same base ingredient.

---

## 8. Complete Schema Constraints Table

| Table | Constraint Name | Type | Target Columns | Rationale / Viva Defense |
|---|---|---|---|---|
| `users` | `PRIMARY` | PK | `user_id` | Immutable UUIDv4 surrogate identifier |
| `users` | `uq_users_username` | UNIQUE | `username` | Prevents duplicate user handles |
| `users` | `uq_users_email` | UNIQUE | `email` | Guarantees single account per email address |
| `user_roles` | `PRIMARY` | Composite PK | `(user_id, role_name)` | Prevents duplicate role assignment per user |
| `user_roles` | `fk_user_roles_user` | FK | `user_id` $\rightarrow$ `users.user_id` | `ON DELETE CASCADE` cleans up roles if user is removed |
| `restaurants` | `PRIMARY` | PK | `restaurant_id` | Immutable UUIDv4 identifier |
| `restaurants` | `fk_restaurants_owner`| FK | `owner_id` $\rightarrow$ `users.user_id` | `ON DELETE RESTRICT` protects audit trail |
| `restaurants` | `idx_restaurants_location`| SPATIAL INDEX | `location_coord` | Accelerates 2D R-Tree bounding-box spatial queries |
| `suppliers` | `PRIMARY` | PK | `supplier_id` | Immutable UUIDv4 identifier |
| `suppliers` | `uq_suppliers_email` | UNIQUE | `contact_email` | Prevents duplicate supplier business registrations |
| `suppliers` | `fk_suppliers_user` | FK | `user_id` $\rightarrow$ `users.user_id` | Links vendor profile to authenticated user identity |
| `products` | `PRIMARY` | PK | `product_id` | Immutable UUIDv4 identifier |
| `supplier_catalogue` | `PRIMARY` | PK | `catalogue_id` | Surrogate key for pool referencing |
| `supplier_catalogue` | `uq_catalogue_supplier_product` | Composite UNIQUE | `(supplier_id, product_id)` | One commercial offer per product per supplier |
| `supplier_catalogue` | `chk_catalogue_price` | CHECK | `price_per_unit > 0` | Prevents zero or negative wholesale prices |
| `supplier_catalogue` | `chk_catalogue_moq` | CHECK | `min_order_qty > 0` | Prevents impossible wholesale MOQ quantities |
| `buying_pools` | `PRIMARY` | PK | `pool_id` | UUIDv4 identifier |
| `buying_pools` | `idx_pools_zone` | SPATIAL INDEX | `geographic_zone` | Accelerates spatial proximity indexing |
| `buying_pools` | `chk_pools_status` | CHECK | `status IN ('ACTIVE','FULFILLED','EXPIRED','CANCELLED')` | Enforces finite state machine domain integrity |
| `micro_orders` | `PRIMARY` | PK | `order_id` | UUIDv4 identifier |
| `micro_orders` | `uq_orders_pool_restaurant` | Composite UNIQUE | `(pool_id, restaurant_id)` | One micro-order per restaurant per buying pool |
| `micro_orders` | `chk_orders_qty` | CHECK | `requested_qty > 0` | Prevents zero or negative micro-order pledges |
| `micro_orders` | `chk_orders_payment`| CHECK | `payment_status IN ('PENDING','PAID')` | Enforces financial settlement state domain |
| `refresh_tokens` | `PRIMARY` | PK | `token_id` | UUIDv4 identifier |
| `refresh_tokens` | `uq_refresh_tokens_hash` | UNIQUE | `token_hash` | SHA-256 hashed refresh token lookup |
| `refresh_tokens` | `fk_refresh_tokens_user` | FK | `user_id` $\rightarrow$ `users.user_id` | `ON DELETE CASCADE` revokes active tokens if account is deleted |

---

## 9. Dual-Token Authentication

- **Architecture:** Dual-token model combining ephemeral JWT Access Tokens (15-minute expiration) with stateful, rotating Refresh Tokens (7-day expiration).
- **Refresh Token Storage & Security:**
  - Refresh tokens are generated as 64-character cryptographically secure random values.
  - Only the **SHA-256 hash** of the refresh token is stored in the `refresh_tokens` table. In the event of a database breach, plain refresh tokens cannot be harvested.
  - **Token Rotation:** Every `/api/users/refresh` exchange invalidates the supplied refresh token and issues a fresh pair. Replaying an old or revoked token triggers a 401 rejection.
  - **Revocation on Logout:** `/api/users/logout` flags the token as `revoked = true` in MySQL.
## 10. OAuth2 / OpenID Connect (OIDC) Integration

**Scope:**
  - Standard Authorization Code grant requesting `openid email profile` scopes.
  - Supports Google Identity Services and generic OIDC providers.
  - **Just-In-Time (JIT) Provisioning:** Users signing in via OIDC are automatically provisioned in `users` and assigned their requested role in `user_roles` within an atomic transaction.
  - **Offline / Viva Resilience (superseded):** An earlier deterministic mock OIDC mode (`/api/users/oauth/mock` and simulated callback) was removed before hosting: it let anyone mint a verified account from a caller-supplied email. OIDC now only accepts a real provider authorization code, and tests assert that mock/forged codes are rejected.

---

## 11. Pool Ownership, Overfill and Expiry (Settled Day 1, Implemented Day 12)

These close the open questions in section 2 of the 20-day plan.

### 11.1 Decision 4: who creates a buying pool
- **Decision:** A supplier opens a pool from one of its own `supplier_catalogue` offers (`POST /api/pools`). Kitchens only discover and join.
- **Rationale:** Only the supplier knows the MOQ it will serve and the cluster it can deliver to. Allowing kitchens to open pools would let a kitchen invent a target the supplier never agreed to.
- **Authorization:** `supplier` role + `supplier_catalogue.supplier_id` must belong to the authenticated user's supplier profile.

### 11.2 Decision 6: an order larger than the remaining quantity
- **Decision:** Overfill is **allowed**. The pool aggregates the full pledged quantity, transitions to `FULFILLED`, and the order response reports `overfillBy` (surplus over `target_moq`).
- **Rationale:** The MOQ is a supplier minimum, not a maximum. Rejecting a pledge because another kitchen arrived first makes the outcome timing-dependent, and the plan's own concurrency example (350 kg + 100 kg + 100 kg) requires overfill to be legal.
- **Alternative rejected:** rejecting the whole order, or partially accepting only the remainder, both add a second fulfilment concept for no business benefit.
- **Frontend contract:** `progressPercentage` is capped at 100; `overfillBy > 0` can be shown as a warning.

### 11.3 Decision 7: pool statuses and expiry
- **Statuses:** `ACTIVE`, `FULFILLED`, `EXPIRED`, `CANCELLED` (enforced by `chk_pools_status`).
- **Transitions:** only `ACTIVE -> FULFILLED | EXPIRED | CANCELLED`. The other three are terminal. Illegal transitions return `409 INVALID_STATUS_TRANSITION`.
- **Expiry:** lazy sweep, not a scheduled job. `expireStalePools()` runs before discovery, listing, pool detail and order placement, guarded by `status = 'ACTIVE'` so a fulfilled pool is never reclassified.
- **Clock rule:** all expiry comparisons use epoch seconds (`UNIX_TIMESTAMP`) against `Date.now()`, because MySQL returns `TIMESTAMP` values as local wall-clock time and Node reads the machine clock as UTC (a 5.5-hour skew on IST).

### 11.4 Decision 8: payment status (confirmation)
- `payment_status` is `PENDING -> SUBMITTED -> PAID`.
  - `SUBMITTED` — kitchen only, requires a UTR in `payment_reference`. The kitchen has paid in its own UPI app.
  - `PAID` — `paid_at` is stamped; normally the supplier after verifying the credit.
  - `PENDING` — supplier only, clears the reference for a transfer that never landed.
- `SUBMITTED` and `PAID` both require the pool to be `FULFILLED` (`409 POOL_NOT_FULFILLED` otherwise), so a pool that expires or is cancelled can never collect money.
- There is no gateway, refund or wallet movement; `wallet_balance` remains a stored figure only.

### 11.5 Decision 9: delivery status (order-level)
- `micro_orders.delivery_status` is `PENDING -> DISPATCHED -> RECEIVED`, enforced by the same kind of `CHECK` as `payment_status`, and each transition stamps `dispatched_at` / `received_at`.
- `DISPATCHED` is supplier-only, `RECEIVED` is kitchen-only, both require the pool to be `FULFILLED`, and `RECEIVED` is terminal.
- **Dispatch requires `PAID`.** `PENDING -> DISPATCHED` returns `409 PAYMENT_REQUIRED` for an unpaid order, so goods never leave against a pledge the kitchen has not settled. This is the enforcement that stops payment being optional.
- **Why order-level, not pool-level:** kitchens receive goods separately and can confirm at different times; a single pool flag would let one kitchen speak for all of them.
- **Why no separate DELIVERIES table:** the minimal model needs one state per micro-order; a delivery table only becomes necessary with partial shipments or multiple dispatch batches.

### 11.6 Decision 10: UPI collection instead of a gateway
- **Decision:** the server builds a UPI intent (`POST /api/orders/:id/payment-intent`) from `suppliers.upi_id`, the order's `pledged_amount` and a generated `COBUY…` transaction reference. The UI opens `tez://`, `phonepe://`, `paytmmp://` or the generic `upi://` chooser with the amount pre-filled; the kitchen then submits the UTR, and the supplier verifies it.
- **Why not Razorpay/Stripe:** a real gateway needs KYC, a merchant account, webhooks, signature verification and a refund path — none of which can be demonstrated honestly inside this build. A spoofed “payment success” button would be worse than an explicit manual settlement.
- **Why the server composes the link:** the payee VPA and amount come from the database, never from the client, so a tampered browser cannot redirect the money.
- **Integrity model:** payment is a two-party fact (kitchen declares, supplier verifies), and dispatch is blocked until `PAID`. The UTR is the audit trail; the supplier can reopen an order as `PENDING` if the credit never arrives.
- **Limitations:** no webhook confirmation, no automatic refund, no escrow; a kitchen can submit a reference that was never paid, and the supplier is the one who rejects it. A `PAYMENT_TRANSACTIONS` table is the documented extension point.

### 11.7 Decision 11: milestone tracking, not live GPS
- Each order exposes `created_at`, `paid_at`, `dispatched_at` and `received_at`, and the kitchen UI renders a five-step timeline derived from those columns plus the pool and delivery statuses.
- **Why:** food-delivery apps feel familiar because the customer can see where an order stands. Live courier location would need a logistics provider, device GPS and a realtime feed; milestone timestamps give the same orientation with columns this schema already owns.
- **Honest label:** the UI calls it order tracking and never implies live location.

### 11.8 Defended design choices (not gaps)
- **Pledges on dead pools stay attached.** `EXPIRED`/`CANCELLED` pools keep their micro-orders as an audit trail. Deleting them would erase liability history and break the `UNIQUE(pool_id, restaurant_id)` identity. The UI labels the pool state; no payment is possible because payment requires `FULFILLED`.
- **Pools never merge across companies.** Each pool points at exactly one `supplier_catalogue` row, so price, MOQ and supplier are unambiguous. Merging suppliers would require splitting one pool's quantity across companies, which breaks the single-snapshot `unit_price` and one-supplier dispatch model.
- **A kitchen can join two pools for the same product.** `UNIQUE` is `(pool_id, restaurant_id)`, not `(product, restaurant)`. Different suppliers run competing pools; a kitchen may hedge across them. The cheapest-near-me view exists to make that choice visible.
- **One order per kitchen per pool, and pledges are final.** Edits would require decrementing `current_qty` and possibly reopening a `FULFILLED` pool, all inside the same row-lock transaction. The simpler, auditable rule is one immutable pledge; a kitchen that needs a different quantity joins a different pool.
- **Pool participation is private to its participants.** `GET /api/orders/pool/:poolId` and the `orders` array of `GET /api/pools/:id` are returned only to the pool's supplier or a kitchen that actually pledged into that pool. Before this rule, any authenticated kitchen could pass a pool id and read every participant's quantity, payment state and delivery state. Aggregate progress stays public so discovery still works.
- **Known limitations (not implemented):** notifications (email/SMS/in-app), a real payment gateway/webhooks, automated refunds or payouts, and live courier GPS. Payment and delivery are recorded state transitions, not processed money or logistics.
- **Overfill never makes a kitchen sacrifice its order.** If the MOQ is 50 crates and a kitchen needs 51, the pledge is accepted whole, the pool becomes `FULFILLED`, and the supplier fulfils 51. The MOQ is a minimum, not a cap; the alternative (trimming someone's order or rejecting the last kitchen by arrival time) makes the outcome depend on timing and silently breaks the quantity a kitchen actually needs.

---
