# CoBuy — REST API Contract (v1.0)

> **Shared specification for Backend (Dhruv & Shaaz) and Frontend (Debangshu).**  
> All endpoints use JSON for request and response payloads unless specified otherwise.

---

## 1. General Conventions

- **Base URL:** `http://localhost:5055`
- **Content-Type:** `application/json`
- **Authentication:** Bearer token passed in the `Authorization` header:
  ```http
  Authorization: Bearer <jwt-token>
  ```

### Standard Response Format
Every JSON response adheres to a predictable envelope:

#### Successful Response:
```json
{
  "success": true,
  "data": { ... },
  "timestamp": "2026-11-12T11:30:00.000Z"
}
```

#### Error Response:
```json
{
  "success": false,
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "Human-readable error description",
    "details": null
  },
  "timestamp": "2026-11-12T11:30:00.000Z"
}
```

### Standard HTTP Status Codes
| Status Code | Meaning | When Used |
|---|---|---|
| `200 OK` | Success | Successful `GET` or non-creating `POST`/`PATCH` |
| `201 Created` | Created | Successful record insertion (`POST`) |
| `400 Bad Request` | Client error | Schema validation failure, negative quantity, missing fields |
| `401 Unauthorized` | Auth missing | Invalid, expired, or missing JWT token |
| `403 Forbidden` | Forbidden | User lacks the required role (`restaurant_owner` or `supplier`) |
| `404 Not Found` | Not found | Requested pool, user, or order does not exist |
| `409 Conflict` | State conflict | Duplicate registration, or kitchen already ordered in this pool |
| `429 Too Many Requests` | Rate limited | Too many authentication attempts from one client (see below) |
| `500 Server Error` | Internal error | Uncaught server exception or database connectivity drop |
| `503 Service Unavail`| Unavailable | Database ping failed on `/health` check |

### Rate Limiting (authentication endpoints)

Credential endpoints are rate limited per client IP. Once a limit is hit the endpoint returns
`429 Too Many Requests` with `error.code = "RATE_LIMITED"` and the counter resets when the window ends.

| Endpoint | Limit |
|---|---|
| `POST /api/users/login` | 10 attempts per 15 minutes |
| `POST /api/users/register` | 10 accounts per hour |
| `POST /api/users/oauth/token` | 10 attempts per 15 minutes |
| `POST /api/users/refresh` | 60 refreshes per 15 minutes |

Each endpoint counts separately, so exhausting sign-in attempts does not block registration or refresh.

```json
{
  "success": false,
  "error": {
    "code": "RATE_LIMITED",
    "message": "Too many sign-in attempts. Try again in 15 minutes."
  },
  "timestamp": "2026-11-20T18:00:00.000Z"
}
```

The limits are keyed on the client IP. When the API runs behind a reverse proxy or load balancer,
set `TRUST_PROXY=1` so the real client address is used instead of the proxy's.

---

## 2. System Endpoints

### `GET /health`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Verifies server uptime and active MySQL connection pool health (`SELECT 1 / ping`).

#### Response: `200 OK` (Healthy)
```json
{
  "status": "healthy",
  "uptimeSeconds": 342,
  "timestamp": "2026-11-12T11:30:00.000Z",
  "services": {
    "apiServer": "UP",
    "database": "CONNECTED"
  }
}
```

#### Response: `503 Service Unavailable` (Degraded)
```json
{
  "status": "degraded",
  "uptimeSeconds": 342,
  "timestamp": "2026-11-12T11:30:00.000Z",
  "services": {
    "apiServer": "UP",
    "database": "DISCONNECTED"
  },
  "databaseError": "connect ECONNREFUSED 127.0.0.1:3306"
}
```

---

## 3. Authentication & User Management (Dhruv's Area)

### `POST /api/users/register`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Creates a new user in `users` and assigns one or more roles in `user_roles`. Passwords are encrypted with `bcrypt` before storage.

#### Request Body:
```json
{
  "username": "kitchen_a",
  "email": "owner@kitchena.com",
  "password": "securePassword123",
  "roles": ["restaurant_owner"]
}
```
*Note: `roles` must be an array containing `'restaurant_owner'` and/or `'supplier'`.*

#### Response: `201 Created`
```json
{
  "success": true,
  "data": {
    "userId": "b4a5f6e8-2d3c-4b5a-9e8f-1a2b3c4d5e6f",
    "username": "kitchen_a",
    "email": "owner@kitchena.com",
    "roles": ["restaurant_owner"],
    "createdAt": "2026-11-12T11:30:00.000Z"
  }
}
```

#### Error: `409 Conflict` (Duplicate username or email)
```json
{
  "success": false,
  "error": {
    "code": "DUPLICATE_USER",
    "message": "Username or email is already registered"
  }
}
```

---

### `POST /api/users/login`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Verifies password against `password_hash` using bcrypt and returns a signed JWT Bearer token.

#### Request Body:
```json
{
  "email": "owner@kitchena.com",
  "password": "securePassword123"
}
```

#### Response: `200 OK`
```json
{
  "success": true,
  "data": {
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "refreshToken": "7c8b2a3d...",
    "tokenType": "Bearer",
    "expiresIn": 900,
    "user": {
      "userId": "b4a5f6e8-2d3c-4b5a-9e8f-1a2b3c4d5e6f",
      "username": "kitchen_a",
      "email": "owner@kitchena.com",
      "roles": ["restaurant_owner"]
    }
  }
}
```

#### Error: `401 Unauthorized`
```json
{
  "success": false,
  "error": {
    "code": "INVALID_CREDENTIALS",
    "message": "Invalid email or password"
  }
}
```

---

### `POST /api/users/refresh`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Rotates the refresh token (revokes current, issues new) and provides a new 15-minute JWT Access Token.
- **Session lifetime:** sessions slide. Every rotation restarts the full refresh window (180 days idle by default, `JWT_REFRESH_EXPIRES_IN_DAYS`), so a user who keeps using CoBuy stays signed in until they call logout. Each sign-in starts its own token family, so ending one session never ends another.
- **Reuse detection:** a refresh token that has already been rotated is held by two parties. Presenting it again (outside a 30 second window that forgives two tabs refreshing at once) revokes every token in that sign-in's family and answers `REFRESH_TOKEN_REUSED`.
- **Not reuse:** a token ended by logout or by expiry answers the plain `INVALID_REFRESH_TOKEN`. `refresh_tokens.revoked_reason` records which of `rotated`, `reuse`, `logout` or `expired` applied.

#### Request Body:
```json
{
  "refreshToken": "7c8b2a3d..."
}
```

#### Response: `200 OK`
```json
{
  "success": true,
  "data": {
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "refreshToken": "8d9e0f1a...",
    "tokenType": "Bearer",
    "expiresIn": 900
  }
}
```

#### Error: `401 Unauthorized`
```json
{
  "success": false,
  "error": {
    "code": "INVALID_REFRESH_TOKEN",
    "message": "Refresh token is invalid, expired, or has been revoked"
  }
}
```

#### Error: `401 Unauthorized` (reuse detected)
```json
{
  "success": false,
  "error": {
    "code": "REFRESH_TOKEN_REUSED",
    "message": "This session token was already replaced, so the session has been ended for safety. Please sign in again."
  }
}
```
The client treats both as the end of the session: it clears the stored tokens and sends the user to sign in.

---

### `POST /api/users/logout`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None / Public
- **Description:** Revokes the specified refresh token in the database.

#### Request Body:
```json
{
  "refreshToken": "7c8b2a3d..."
}
```

#### Response: `200 OK`
```json
{
  "success": true,
  "message": "Logged out successfully. Refresh token revoked."
}
```

---

### `POST /api/users/password-reset/request`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Starts the forgot-password flow. Issues a single-use reset token (stored as a SHA-256 hash, valid for `PASSWORD_RESET_TTL_MINUTES`, default 30) and emails a link to `APP_BASE_URL/#/reset-password?token=...`. Requesting again invalidates any earlier unused link for that account.

#### Request Body:
```json
{ "email": "owner@cloudkitchen.com" }
```

#### Response: `200 OK`
The same response is returned whether or not the address belongs to an account, so the endpoint cannot be used to discover registered emails.
```json
{
  "success": true,
  "data": {
    "message": "If an account exists for that email address, a password reset link is on its way.",
    "emailSent": true
  }
}
```

`emailSent` is `false` when no provider is configured (`RESEND_API_KEY` unset). Outside production the response also carries `devResetUrl` so the flow works locally without an email account; in production the link is never returned and the missing configuration is logged instead.

#### Errors
- `400 VALIDATION_ERROR` for a malformed email address.
- `429 RATE_LIMITED` after 5 requests per hour per client (50 in development).

---

### `POST /api/users/password-reset/confirm`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Redeems a reset token once. Updates the password hash, burns the token, and revokes every refresh token for that user so sessions opened before the reset are ended.

#### Request Body:
```json
{ "token": "<token from the emailed link>", "password": "newpassword456" }
```

#### Response: `200 OK`
```json
{
  "success": true,
  "data": { "message": "Password updated. Sign in with your new password." }
}
```

#### Errors
- `400 VALIDATION_ERROR` for a missing token or a password under 6 characters.
- `400 INVALID_RESET_TOKEN` when the token is unknown, already used, or expired.
- `429 RATE_LIMITED` after 10 attempts per 15 minutes per client.

---

### `POST /api/users/account-deletion`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Deletes the account behind an email + password pair. Public on purpose: Google Play requires a deletion route that works when the app is uninstalled and no session exists, so this endpoint never accepts or needs a bearer token.

It erases login credentials (the row is tombstoned with a random password hash), every refresh token, unused password-reset tokens, role assignments, and the identifying fields of the business profiles (kitchen business name and address text, supplier company name, contact email and UPI id). Pledge, order, delivery and payment rows are retained in de-identified form because the other side of each pool relies on them.

Deletion is refused while the account still has something in flight.

#### Request Body:
```json
{ "email": "owner@cloudkitchen.com", "password": "currentpassword" }
```

#### Response: `200 OK`
```json
{
  "success": true,
  "data": {
    "deleted": true,
    "message": "Your account and personal details have been deleted. Order records that both sides relied on are kept without your identity."
  }
}
```

#### Errors
- `400 VALIDATION_ERROR` for a malformed email or a missing password.
- `401 INVALID_CREDENTIALS` when the email is unknown or the password is wrong. The same message is used for both so the endpoint cannot confirm which emails are registered.
- `409 ACCOUNT_HAS_ACTIVE_POOLS` when the supplier still has an `ACTIVE` pool. Close or cancel it first.
- `409 ACCOUNT_HAS_OPEN_ORDERS` when a kitchen still has orders in `PENDING` or `SUBMITTED`. Settle or cancel them first.
- `429 RATE_LIMITED` after 5 attempts per 15 minutes per client (50 in development).

---

### `GET /api/users/oauth/authorize`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Initiates OAuth2 / OpenID Connect (OIDC) authorization flow. Returns authorization URL or redirects.
- **Query Parameters:** `provider` (`google`), `role` (`restaurant_owner` / `supplier`), `redirect` (`true` / `false`).

#### Response: `200 OK`
```json
{
  "success": true,
  "data": {
    "authorizationUrl": "https://accounts.google.com/o/oauth2/v2/auth?client_id=...",
    "state": "eyJjc3JmIjo...",
    "provider": "google"
  }
}
```

---

### `GET /api/users/oauth/callback`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** OAuth2 callback receiving `code` and `state`, performing token exchange and JIT user provisioning.
- **Query Parameters:** `code` (required), `state` (required).

`state` must be a value issued by `GET /api/users/oauth/authorize` in this deployment. It is
HMAC-signed by the server and valid for 10 minutes; the role used for provisioning is taken from
the signed state, never from the callback query.

#### Error: `401 Unauthorized` (state rejected)
Returned before the authorization code is exchanged when `state` is missing, forged, tampered with or expired.

```json
{
  "success": false,
  "error": {
    "code": "INVALID_OAUTH_STATE",
    "message": "OAuth state is missing, invalid or expired. Start sign-in again."
  },
  "timestamp": "2026-11-20T18:00:00.000Z"
}
```

#### Other exchange errors
| Status | Code | When |
|---|---|---|
| `401` | `OAUTH_EXCHANGE_REJECTED` | Google rejected the authorization code |
| `403` | `OAUTH_EMAIL_NOT_VERIFIED` | Provider did not vouch for the email address |
| `503` | `OAUTH_NOT_CONFIGURED` | Google client id/secret are not set |

---

### `POST /api/users/oauth/token`
- **Owner:** Dhruv (Database & Auth)
- **Auth:** None (Public)
- **Description:** Direct authorization code exchange endpoint for SPAs.

#### Request Body:
```json
{
  "code": "4/0A...",
  "role": "restaurant_owner"
}
```

#### Response: `200 OK`
Returns `{ token, accessToken, refreshToken, tokenType, expiresIn, user }`.

#### Errors
- `401 INVALID_OAUTH_STATE` when a `state` is supplied but was not issued by this server (or has expired).
- `401 OAUTH_EXCHANGE_REJECTED`, `403 OAUTH_EMAIL_NOT_VERIFIED`, `503 OAUTH_NOT_CONFIGURED` as above.
- `429 RATE_LIMITED` after 10 attempts in 15 minutes from one client.

---

### ~~`POST /api/users/oauth/mock`~~ — removed
- **Owner:** Dhruv (Database & Auth)
- **Auth:** N/A
- **Description:** Removed for security. This public endpoint minted a verified account for any
  caller-supplied email address. It now returns `404 NOT_FOUND`.

OIDC sign-in only succeeds with a real authorization code exchanged against Google; mock and
forged codes are rejected (`401 OAUTH_EXCHANGE_REJECTED`). If the Google client is not configured
(or still holds a placeholder such as `mock-google-client-id`), `/api/users/oauth/authorize` and
the exchange endpoints return `503 OAUTH_NOT_CONFIGURED` with a message naming the problem.

For localhost the `redirect_uri` is derived from `PORT`
(`http://localhost:<PORT>/api/users/oauth/callback`) so it always matches the running server; that
exact URI must be registered as an authorised redirect URI for the Google client. A non-loopback
`OAUTH_GOOGLE_REDIRECT_URI` is still honoured for deployments.

## 4. Product & Catalogue Management (Shaaz's Area)

### `GET /api/products`
- **Owner:** Shaaz (Aggregation Engine)
- **Auth:** Optional / Public
- **Description:** Returns the general list of wholesale ingredients available on CoBuy.

#### Response: `200 OK`
```json
{
  "success": true,
  "data": [
    {
      "productId": "p001-uuid",
      "productName": "Tomatoes",
      "unitOfMeasure": "kg",
      "category": "Produce"
    },
    {
      "productId": "p002-uuid",
      "productName": "Onions",
      "unitOfMeasure": "kg",
      "category": "Produce"
    },
    {
      "productId": "p003-uuid",
      "productName": "Cooking Oil",
      "unitOfMeasure": "litre",
      "category": "Oils"
    }
  ]
}
```

### `POST /api/products` · `PATCH /api/products/:id` · `DELETE /api/products/:id`
- **Owner:** Shaaz (Aggregation Engine)
- **Auth:** Required (`supplier`)
- **Description:** Supplies the writable side of the shared PRODUCTS catalogue. Creating a product that already exists by `(product_name, unit_of_measure)` returns `200` with the existing row. Product names are global: a name already used with a different unit returns `409 PRODUCT_NAME_TAKEN`, so the catalogue cannot split into near-duplicates such as "Tomato" and "Tomatoes". PATCH applies the same name check. Deletion is refused with `409 PRODUCT_IN_USE` while any catalogue offer references it.
- **Body (POST):** `{ "productName": "Tomatoes", "unitOfMeasure": "kg", "category": "Produce" }`
- **Body (PATCH):** any of `productName`, `unitOfMeasure`, `category`.
- **Length limits (both POST and PATCH):** `productName` ≤ 100, `unitOfMeasure` ≤ 20, `category` ≤ 50 characters. Exceeding a column width returns `400 VALIDATION_ERROR`; the API never lets MySQL truncation surface as a 500.

---

## 4b. Supplier Catalogue Offers (Shaaz's Area)

### `GET /api/catalogue`
- **Auth:** None (Public)
- **Description:** Lists every supplier offer, cheapest first. Optional filters: `supplierId`, `productId`.

```json
{
  "success": true,
  "data": [
    {
      "catalogueId": "c01-uuid",
      "supplierId": "s01-uuid",
      "supplierName": "Fresh Foods",
      "productId": "p01-uuid",
      "productName": "Tomatoes",
      "unitOfMeasure": "kg",
      "category": "Produce",
      "pricePerUnit": 20.00,
      "minOrderQty": 500.00
    }
  ]
}
```

### `GET /api/catalogue/me`
- **Auth:** Required (`supplier`) — returns only the authenticated company's offers.

### `POST /api/catalogue`
- **Auth:** Required (`supplier`)
- **Body:** `{ "productId": "p01-uuid", "pricePerUnit": 20.00, "minOrderQty": 500.00 }`
- **Description:** Publishes one commercial offer for a base product.

#### Error: `409 Conflict` (duplicate supplier/product offer)
```json
{ "success": false, "error": { "code": "DUPLICATE_CATALOGUE_OFFER", "message": "Your company already has an offer for this product. Update the existing offer instead." } }
```

### `PATCH /api/catalogue/:id`
- **Auth:** Required (`supplier`, owner of the offer)
- **Body:** any of `pricePerUnit`, `minOrderQty`.
- **Note:** existing pools keep their `target_moq` and `unit_price` snapshots; editing an offer never rewrites a pool already in flight.

### `DELETE /api/catalogue/:id`
- **Auth:** Required (`supplier`, owner of the offer)
A supplier can remove an offer once all its pools have closed. An active pool returns `409 CATALOGUE_OFFER_IN_USE`. Removing an offer with history hides it from active listings. Relisting the product preserves the original pool prices and order history.

---

## 5. Buying Pools & 5 km Discovery (Shaaz's Area)

### `GET /api/pools`
- **Owner:** Shaaz (Aggregation Engine)
- **Auth:** Optional (required for restaurant-tailored proximity)
- **Query Parameters:**
  - `latitude` (optional, float): Cloud kitchen GPS latitude
  - `longitude` (optional, float): Cloud kitchen GPS longitude
  - `radius` (optional, default: `5200` metres — the 5 km cluster plus a 200 m GPS-accuracy buffer): Maximum distance
  - `status` (optional, default: `ACTIVE`): Filter by pool status (`ACTIVE`, `FULFILLED`, `EXPIRED`, `CANCELLED`)

#### Query Example:
`GET /api/pools?latitude=12.9716&longitude=77.5946&radius=5000&status=ACTIVE`

#### Response: `200 OK`
```json
{
  "success": true,
  "data": [
    {
      "poolId": "bp01-uuid",
      "status": "ACTIVE",
      "product": {
        "productId": "p001-uuid",
        "productName": "Tomatoes",
        "unitOfMeasure": "kg"
      },
      "supplier": {
        "supplierId": "s001-uuid",
        "companyName": "Fresh Foods"
      },
      "pricePerUnit": 20.00,
      "targetMoq": 500.00,
      "currentQty": 350.00,
      "progressPercentage": 70.0,
      "expirationTime": "2026-11-20T18:00:00.000Z",
      "distanceMeters": 2140.5,
      "isEligible": true
    }
  ]
}
```

### `GET /api/pools/nearby`
- **Auth:** Optional
- **Description:** Contract alias for `/api/pools/discover`. Accepts `lat`/`lng` (normalised to `latitude`/`longitude`) plus optional `radius` (metres, default `5200`) and `status` (default `ACTIVE`). The same aliases work directly on `GET /api/pools`.
- **Validation:** `radius` must be between `500` and `50000` metres (`400 INVALID_RADIUS`); `status` must be one of `ACTIVE`, `FULFILLED`, `EXPIRED`, `CANCELLED` (`400 INVALID_STATUS`). A `0` or negative radius is rejected rather than silently defaulted.
- **`isEligible`** reflects the pledge cluster rule, not the browsing radius: a kitchen may browse 10 km but can only pledge within 5.2 km (the 5 km cluster plus a 200 m GPS buffer, `PLEDGE_RADIUS_METERS` in `src/utils/geoUtils.js`).

---

### `POST /api/pools`
- **Owner:** Shaaz (Aggregation Engine)
- **Auth:** Required (`supplier`)
- **Description:** Opens a buying pool from one of the supplier's own catalogue offers. `target_moq` and `unit_price` are snapshotted from `min_order_qty` and `price_per_unit`; `current_qty` starts at `0`; `status` starts `ACTIVE`. Later catalogue edits never change a pool already in flight.

#### Request Body:
```json
{
  "catalogueId": "c01-uuid",
  "latitude": 12.9352,
  "longitude": 77.6245,
  "durationDays": 7
}
```
`expirationTime` (ISO timestamp) may be sent instead of `durationDays`.

#### Response: `201 Created`
```json
{
  "success": true,
  "data": {
    "poolId": "bp01-uuid",
    "catalogueId": "c01-uuid",
    "status": "ACTIVE",
    "targetMoq": 500.00,
    "currentQty": 0,
    "pricePerUnit": 20.00,
    "progressPercentage": 0,
    "geographicZone": { "latitude": 12.9352, "longitude": 77.6245 },
    "expirationTime": "2026-11-26T06:10:00.000Z"
  }
}
```

#### Errors: `403 FORBIDDEN` (not the offer owner), `404 CATALOGUE_OFFER_NOT_FOUND`, `400 VALIDATION_ERROR`.

---

### `GET /api/pools`
- **Auth:** Optional
- **Query Parameters:** `status`, `supplierId`, `catalogueId`. Location parameters (`restaurantId`, or `latitude`+`longitude`, or `lat`+`lng`) switch the response to distance-aware discovery.
- **Description:** Lists pools with stitched product, supplier, price, progress and expiry. Expired `ACTIVE` pools are closed before the read.

---

### `GET /api/pools/:id`
- **Auth:** Optional
- **Query Parameters:** `lat`+`lng` / `latitude`+`longitude` (optional viewer position, returns `distanceMeters` and `isEligible` for the 5 km rule).
- **Description:** Full pool detail: product, supplier, price, `targetMoq`, `currentQty`, `progressPercentage`, `expirationTime`, `participantCount`, and `orders`.
- **Order visibility:** `orders` is populated only for the pool's supplier or a kitchen that has pledged into this pool. Anonymous callers and non-participating kitchens get `orders: []` with the aggregate progress intact, so pool ids cannot be used to enumerate other businesses.
- **Error:** `404 POOL_NOT_FOUND`, `400 INVALID_COORDINATES`.

---

### `POST /api/pools/:id/cancel`
- **Auth:** Required (`supplier`, owner of the pool's offer)
- **Description:** Withdraws an `ACTIVE` pool before it fulfils. The pool moves to `CANCELLED`, which is terminal: no further pledges, payments or transitions.
- **Response: `200 OK`** — the updated pool object (`poolId`, `status: "CANCELLED"`, product, supplier, price, quantities).
- **Errors:** `403 FORBIDDEN` (not your pool), `404 POOL_NOT_FOUND`, `409 INVALID_POOL_STATUS` (the pool is already `FULFILLED`, `EXPIRED` or `CANCELLED`).

---

## 6. Micro-Orders & Concurrency Aggregation (Shaaz's Area)

### `POST /api/orders`
- **Owner:** Shaaz (Aggregation Engine)
- **Auth:** Required (`restaurant_owner`)
- **Description:** Places a micro-order into an `ACTIVE` pool within a database transaction.
  - Inserts into `micro_orders`.
  - Atomically updates `buying_pools.current_qty = current_qty + requested_qty`.
  - Calculates `pledged_amount = requested_qty * price_per_unit`.
  - Sets `payment_status = 'PENDING'`.
  - Automatically flips `buying_pools.status` from `ACTIVE` to `FULFILLED` if `current_qty >= target_moq`.
  - `requestedQty` must be > 0 (`400 INVALID_QUANTITY`) and carry at most 2 decimal places, matching `DECIMAL(10,2)`; the value is rounded once so `current_qty` can never drift from `SUM(requested_qty)`.

#### Request Body:
```json
{
  "poolId": "bp01-uuid",
  "restaurantId": "r001-uuid",
  "requestedQty": 150.00
}
```

#### Response: `201 Created`
```json
{
  "success": true,
  "data": {
    "orderId": "ord-003-uuid",
    "poolId": "bp01-uuid",
    "restaurantId": "r001-uuid",
    "requestedQty": 150.00,
    "pledgedAmount": 3000.00,
    "paymentStatus": "PENDING",
    "createdAt": "2026-11-12T11:35:00.000Z",
    "poolStatus": "FULFILLED",
    "poolCurrentQty": 500.00,
    "poolTargetMoq": 500.00,
    "overfillBy": 0.00
  }
}
```

> **Overfill (Decision 6):** a pledge larger than the remaining quantity is accepted. The pool aggregates the full amount, becomes `FULFILLED`, and `overfillBy` reports the surplus over `target_moq` (`0.00` when the pledge fits or lands exactly on target).

#### Error: `409 Conflict` (Duplicate Order)
```json
{
  "success": false,
  "error": {
    "code": "ALREADY_ORDERED",
    "message": "This restaurant has already placed an order in this buying pool"
  }
}
```

#### Error: `409 Conflict` (Pool Not Accepting Orders)
```json
{
  "success": false,
  "error": {
    "code": "INVALID_POOL_STATUS",
    "message": "Cannot place order: Pool is FULFILLED"
  }
}
```

#### Error: `400 Bad Request` (Invalid Quantity, Expired Pool or Distance)
Codes: `INVALID_QUANTITY`, `POOL_EXPIRED`, `CLUSTER_PROXIMITY_EXCEEDED`.

---

### `GET /api/orders/pool/:poolId`
- **Auth:** Required.
- **Description:** The micro-order list for one pool (kitchen names, quantities, payment and delivery state), used by the supplier's pool view.
- **Authorization:** the pool's supplier, or a kitchen that has pledged into that pool. A `restaurant_owner` who never joined receives `403 FORBIDDEN`.

---

### `POST /api/orders/:id/payment-intent`
- **Auth:** Required — only the kitchen that owns the order (`403 FORBIDDEN` otherwise).
- **Body:** none.
- **Rule:** The pool must be `FULFILLED` (`409 POOL_NOT_FULFILLED`) and the order not already `PAID` (`409 ALREADY_PAID`). The supplier must have a UPI ID on its profile (`409 SUPPLIER_UPI_MISSING`).
- **Description:** Returns the payee and a ready-to-open UPI link for the order's exact pledged amount. The browser never composes the payee: the server builds it from `suppliers.upi_id`.

```json
{
  "success": true,
  "data": {
    "orderId": "f1111111-...",
    "amount": 3000,
    "currency": "INR",
    "payeeName": "Fresh Foods",
    "payeeVpa": "freshfoods@okicici",
    "note": "CoBuy Tomatoes",
    "transactionRef": "COBUYF111111111",
    "upiUri": "upi://pay?pa=freshfoods%40okicici&pn=Fresh+Foods&am=3000.00&cu=INR&tn=CoBuy+Tomatoes&tr=COBUYF111111111",
    "apps": [
      { "id": "gpay", "label": "Google Pay", "uri": "tez://upi/pay?..." },
      { "id": "phonepe", "label": "PhonePe", "uri": "phonepe://pay?..." },
      { "id": "paytm", "label": "Paytm", "uri": "paytmmp://pay?..." },
      { "id": "any", "label": "Another UPI app", "uri": "upi://pay?..." }
    ],
    "currentStatus": "PENDING",
    "paymentReference": null
  }
}
```

---

### `PATCH /api/orders/:id/quantity`

The owning kitchen submits `requestedQty` and the `revision` from its order history. A successful edit increments the revision. The server closes editing 15 minutes after placement, 30 minutes before expiry, or when the pool closes, whichever comes first. A stale revision or closed window returns 409.

A new pool may include `minimumAtClose`, a positive quantity at or below its target MOQ. At the deadline a pool fulfils if its recorded total meets that published minimum. Omission keeps the original strict MOQ.

### Business reviews and payment modes

A reviewer with the explicitly assigned admin role can read `GET /api/reviews` and submit a decision at `POST /api/reviews/:kind/:id` with `expected` (the displayed version), `decision`, and `note`. The owning kitchen can report an order at `POST /api/orders/:id/report` with a `reason`. Supplier and kitchen contact details are available on their orders.

New orders default to demo mode. A demo intent contains no transfer link. The kitchen can submit `{"paymentStatus":"SUBMITTED","simulate":true}`. Live payment requires verified counterparties and binds the issued payee to the order. Only the supplying business sees all orders in its pool. Kitchens receive their own order details and aggregate pool progress.

### `PATCH /api/orders/:id/payment`
- **Auth:** Required — the kitchen that owns the order or the supplier that owns the pool.
- **Body:** `{ "paymentStatus": "SUBMITTED", "paymentReference": "412345678901" }` (accepted values: `PENDING`, `SUBMITTED`, `PAID`).
- **Rule:** `SUBMITTED` and `PAID` may only be recorded once the pool is `FULFILLED`. While the pool is `ACTIVE`, `EXPIRED` or `CANCELLED`, no money changes hands, so a pool that dies never needs a refund.
- **Actor rules:**
  - `SUBMITTED` — kitchen only, and `paymentReference` is required (6–40 letters, digits or dashes; stored uppercase). This is the kitchen declaring “I paid in my UPI app”.
  - `PAID` — records `paid_at`; normally the supplier after checking the credit, or either party for a cash/bank settlement.
  - `PENDING` — supplier only; clears `paid_at` and `payment_reference` when a UTR never credited.

#### Error: `409 Conflict` (dispatch before payment)
`PATCH /api/orders/:id/delivery { "deliveryStatus": "DISPATCHED" }` returns this until the order is `PAID`:
```json
{
  "success": false,
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "This order is PENDING. A kitchen must be paid up before its goods are dispatched."
  }
}
```

#### Error: `400 Bad Request` (bad reference)
Code: `INVALID_PAYMENT_REFERENCE` (missing or malformed UTR on `SUBMITTED`).

#### Error: `409 Conflict` (reference already used)
Code: `PAYMENT_REFERENCE_IN_USE` — the same UTR is already recorded against another order. One bank transfer settles exactly one order, so a reference cannot be reused. Enforced by `uq_orders_payment_reference`, with a read check first so the message is readable.

#### Error: `409 Conflict` (Pool not fulfilled)
```json
{
  "success": false,
  "error": {
    "code": "POOL_NOT_FULFILLED",
    "message": "Payment can only be recorded once the pool is FULFILLED (this pool is ACTIVE)"
  }
}
```

#### Error: `400 Bad Request`
Code: `INVALID_PAYMENT_STATUS` (value other than `PENDING` / `PAID`).

---

### `PATCH /api/orders/:id/delivery`
- **Auth:** Required.
- **Body:** `{ "deliveryStatus": "DISPATCHED" }` (accepted values: `PENDING`, `DISPATCHED`, `RECEIVED`).
- **Rule:** Delivery is recorded only after the pool is `FULFILLED`, and it follows one direction:
  - `PENDING -> DISPATCHED`: the pool's supplier only.
  - `DISPATCHED -> RECEIVED`: the kitchen that placed the order only.
  - `RECEIVED` is terminal. Repeating the current status is an idempotent `200`.
- **Description:** `FULFILLED` proves the MOQ was collected, not that goods arrived; this endpoint closes that gap without a logistics module.

#### Error: `409 Conflict` (wrong order or transition)
```json
{
  "success": false,
  "error": {
    "code": "INVALID_DELIVERY_TRANSITION",
    "message": "Invalid delivery transition: PENDING -> RECEIVED"
  }
}
```
Codes: `INVALID_POOL_STATUS` (pool not `FULFILLED`), `INVALID_DELIVERY_TRANSITION`, `PAYMENT_REQUIRED` (dispatch of an unpaid order), `403 FORBIDDEN` (wrong actor).

#### Error: `400 Bad Request`
Code: `INVALID_DELIVERY_STATUS` (value outside the three states).

---

## 7. Roadmap Endpoints (Subsequent Days)

| Method | Endpoint | Owner | Description | Status |
|---|---|---|---|---|
| `POST` | `/api/restaurants` | Dhruv | Create cloud kitchen profile with location | Implemented |
| `GET` | `/api/restaurants/me` | Dhruv | Get current user's kitchen profile | Implemented |
| `PATCH` | `/api/restaurants/:id` | Dhruv | Update own kitchen profile / location | Implemented |
| `DELETE` | `/api/restaurants/:id` | Dhruv | Delete own unused kitchen profile | Implemented |
| `POST` | `/api/suppliers` | Dhruv | Create supplier company profile | Implemented |
| `PATCH` | `/api/suppliers/:id` | Dhruv | Update own company profile / warehouse | Implemented |
| `DELETE` | `/api/suppliers/:id` | Dhruv | Delete own supplier profile without offers | Implemented |
| `GET` | `/api/products` | Shaaz | List base products | Implemented |
| `POST` | `/api/products` | Shaaz | Add a base product definition | Implemented |
| `GET` | `/api/catalogue` | Shaaz | List supplier offers | Implemented |
| `GET` | `/api/catalogue/me` | Shaaz | Supplier's own offers | Implemented |
| `POST` | `/api/catalogue` | Shaaz | Add supplier product offer with price & MOQ | Implemented |
| `PATCH` | `/api/catalogue/:id` | Shaaz | Update an offer's price / MOQ | Implemented |
| `DELETE` | `/api/catalogue/:id` | Shaaz | Delete an unused offer | Implemented |
| `POST` | `/api/pools` | Shaaz | Open a new buying pool for a catalogue offer | Implemented |
| `GET` | `/api/pools` | Shaaz | List pools with filters | Implemented |
| `GET` | `/api/pools/:id` | Shaaz | Pool detail with its micro-orders | Implemented |
| `POST` | `/api/pools/:id/cancel` | Shaaz | Supplier withdraws an ACTIVE pool | Implemented |
| `GET` | `/api/pools/nearby` | Dhruv | Contract alias for 5 km discovery | Implemented |
| `GET` | `/api/orders/my-orders` | Dhruv | Restaurant's micro-order history | Implemented |
| `POST` | `/api/orders/:id/payment-intent` | Dhruv | UPI payee details and app deep links for one order | Implemented |
| `PATCH`| `/api/orders/:id/payment`| Dhruv | Payment state (`PENDING` $\rightarrow$ `SUBMITTED` $\rightarrow$ `PAID`) | Implemented |
| `PATCH`| `/api/orders/:id/delivery`| Dhruv | Supplier dispatch (PAID only), kitchen receipt confirmation | Implemented |
| `POST` | `/api/users/oauth/handoff` | Dhruv | Redeem the one-time code from a browser Google sign-in | Implemented |

