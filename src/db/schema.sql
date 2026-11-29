-- ============================================================================
-- CoBuy Database Schema DDL
-- Database Engine: MySQL 8.0+ (InnoDB)
-- Owner: Dhruv (Database & Auth)
-- 
-- Normalization: Fully normalized to 3NF / BCNF.
-- Procurement, authentication, business reviews and order reports.
-- ============================================================================

-- 1. USERS Table
-- Stores credentials and core account information for all participants.
-- Viva Note: user_id is a UUID (CHAR(36)) instead of an auto-increment integer
-- so identifiers are globally unique and immune to sequential guessing attacks.
-- ============================================================================
CREATE TABLE IF NOT EXISTS users (
  user_id CHAR(36) NOT NULL,
  username VARCHAR(50) NOT NULL,
  email VARCHAR(100) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT pk_users PRIMARY KEY (user_id),
  CONSTRAINT uq_users_username UNIQUE (username),
  CONSTRAINT uq_users_email UNIQUE (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 2. USER_ROLES Table
-- Resolves multi-role assignments (a user can be both kitchen owner and supplier).
-- Viva Note: Storing roles here instead of a comma-separated column in USERS
-- satisfies 1NF (atomic values) and prevents update/delete anomalies.
-- Composite PK (user_id, role_name) prevents duplicate role assignments.
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_roles (
  user_id CHAR(36) NOT NULL,
  role_name VARCHAR(20) NOT NULL,

  CONSTRAINT pk_user_roles PRIMARY KEY (user_id, role_name),
  CONSTRAINT fk_user_roles_user FOREIGN KEY (user_id)
    REFERENCES users (user_id)
    ON DELETE CASCADE, -- If user is deleted, their role assignments are removed
  CONSTRAINT chk_user_roles_name CHECK (role_name IN ('restaurant_owner', 'supplier', 'admin'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 2b. REFRESH_TOKENS Table
-- Implements OAuth2 / OIDC token rotation & session management.
-- Stores cryptographically hashed refresh tokens with expiration and revocation flags.
-- ============================================================================
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  -- Every rotation of one sign-in keeps the same family_id, so a replayed
  -- (already rotated) token can be traced back and the whole session ended.
  family_id CHAR(36) NOT NULL,
  token_hash VARCHAR(255) NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  -- Millisecond precision: the rotation grace window compares this against
  -- Date.now(), and a whole-second column can round into the future.
  revoked_at TIMESTAMP(3) NULL DEFAULT NULL,
  -- Why the row was revoked: 'rotated' (replaced by a refresh), 'reuse'
  -- (leaked token replay, whole family ended), 'logout' or 'expired'.
  -- Only 'rotated' and 'reuse' are treated as reuse when the token comes back.
  revoked_reason VARCHAR(16) NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT pk_refresh_tokens PRIMARY KEY (token_id),
  CONSTRAINT uq_refresh_tokens_hash UNIQUE (token_hash),
  CONSTRAINT fk_refresh_tokens_user FOREIGN KEY (user_id)
    REFERENCES users (user_id)
    ON DELETE CASCADE,
  KEY idx_refresh_tokens_family (family_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 2c. PASSWORD_RESET_TOKENS Table
-- One-time, short-lived credentials for the "forgot password" flow.
-- Viva Note: only the SHA-256 hash of the token is stored, exactly like
-- refresh_tokens, so a database leak cannot be replayed as a reset link.
-- A row is single-use: used_at is stamped when the password is changed.
-- ============================================================================
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  token_hash VARCHAR(255) NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  used_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT pk_password_reset_tokens PRIMARY KEY (token_id),
  CONSTRAINT uq_password_reset_tokens_hash UNIQUE (token_hash),
  CONSTRAINT fk_password_reset_tokens_user FOREIGN KEY (user_id)
    REFERENCES users (user_id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 3. RESTAURANTS Table
-- Stores cloud kitchen profiles.
-- Viva Note:
-- - location_coord uses POINT with SRID 4326 (standard GPS lat/long on Earth sphere).
-- - wallet_balance uses DECIMAL(10,2) to eliminate binary floating-point rounding errors.
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurants (
  restaurant_id CHAR(36) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  business_name VARCHAR(100) NOT NULL,
  contact_email VARCHAR(100) NULL,
  contact_phone VARCHAR(24) NULL,
  verification_status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
  location_coord POINT NOT NULL SRID 4326,
  wallet_balance DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  address_text TEXT NULL,

  CONSTRAINT pk_restaurants PRIMARY KEY (restaurant_id),
  CONSTRAINT fk_restaurants_owner FOREIGN KEY (owner_id)
    REFERENCES users (user_id)
    ON DELETE RESTRICT, -- Cannot delete user if an active restaurant profile exists
  CONSTRAINT chk_restaurants_wallet CHECK (wallet_balance >= 0.00),
  SPATIAL INDEX idx_restaurants_location (location_coord)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 4. SUPPLIERS Table
-- Stores supplier company profiles.
-- Viva Note:
-- - user_id links a logged-in user to their company record (Decision 2.1).
-- - warehouse_coord uses POINT with SRID 4326 and a spatial index for fast distance calculations.
-- ============================================================================
CREATE TABLE IF NOT EXISTS suppliers (
  supplier_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  company_name VARCHAR(100) NOT NULL,
  contact_phone VARCHAR(24) NULL,
  verification_status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
  contact_email VARCHAR(100) NOT NULL,
  upi_id VARCHAR(100) NULL,          -- UPI VPA kitchens pay into, e.g. freshfoods@okicici
  warehouse_coord POINT NOT NULL SRID 4326,

  CONSTRAINT pk_suppliers PRIMARY KEY (supplier_id),
  CONSTRAINT fk_suppliers_user FOREIGN KEY (user_id)
    REFERENCES users (user_id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_suppliers_email UNIQUE (contact_email),
  SPATIAL INDEX idx_suppliers_warehouse (warehouse_coord)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 5. PRODUCTS Table
-- General product catalogue (independent of any specific supplier or price).
-- Viva Note: Price does NOT live here because different suppliers offer the same
-- product at different rates and MOQs. Keeping product definition separate satisfies 3NF.
-- ============================================================================
CREATE TABLE IF NOT EXISTS products (
  product_id CHAR(36) NOT NULL,
  creator_id CHAR(36) NULL,
  product_name VARCHAR(100) NOT NULL,
  unit_of_measure VARCHAR(20) NOT NULL, -- e.g. 'kg', 'litre', 'crate'
  category VARCHAR(50) NULL,           -- e.g. 'Vegetables', 'Dairy', 'Dry Goods'

  CONSTRAINT pk_products PRIMARY KEY (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 6. SUPPLIER_CATALOGUE Table
-- Junction table resolving Many-to-Many between SUPPLIERS and PRODUCTS.
-- Stores supplier-specific pricing and wholesale Minimum Order Quantity (MOQ).
-- Viva Note: UNIQUE(supplier_id, product_id) allows one active offer per supplier-product
-- pair while allowing suppliers to offer many products, and products to have many suppliers.
-- ============================================================================
CREATE TABLE IF NOT EXISTS supplier_catalogue (
  catalogue_id CHAR(36) NOT NULL,
  supplier_id CHAR(36) NOT NULL,
  product_id CHAR(36) NOT NULL,
  price_per_unit DECIMAL(10,2) NOT NULL,
  retired_at TIMESTAMP NULL,
  min_order_qty DECIMAL(10,2) NOT NULL,

  CONSTRAINT pk_supplier_catalogue PRIMARY KEY (catalogue_id),
  CONSTRAINT fk_catalogue_supplier FOREIGN KEY (supplier_id)
    REFERENCES suppliers (supplier_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_catalogue_product FOREIGN KEY (product_id)
    REFERENCES products (product_id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_catalogue_supplier_product UNIQUE (supplier_id, product_id),
  CONSTRAINT chk_catalogue_price CHECK (price_per_unit > 0.00),
  CONSTRAINT chk_catalogue_moq CHECK (min_order_qty > 0.00)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 7. BUYING_POOLS Table
-- Active collective purchasing pools tied to a catalogue offer.
-- Viva Note:
-- - target_moq and unit_price are snapshotted from catalogue to freeze the
--   commercial terms at pool creation; later catalogue edits cannot rewrite them.
-- - current_qty tracks aggregate weight and is updated atomically inside transactions.
-- - geographic_zone defines the centre point for 5 km proximity checks.
-- ============================================================================
CREATE TABLE IF NOT EXISTS buying_pools (
  pool_id CHAR(36) NOT NULL,
  catalogue_id CHAR(36) NOT NULL,
  geographic_zone POINT NOT NULL SRID 4326,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  current_qty DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  target_moq DECIMAL(10,2) NOT NULL,
  minimum_at_close DECIMAL(10,2) NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  expiration_time TIMESTAMP NOT NULL,

  CONSTRAINT pk_buying_pools PRIMARY KEY (pool_id),
  CONSTRAINT fk_pools_catalogue FOREIGN KEY (catalogue_id)
    REFERENCES supplier_catalogue (catalogue_id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_pools_status CHECK (status IN ('ACTIVE', 'FULFILLED', 'EXPIRED', 'CANCELLED')),
  CONSTRAINT chk_pools_current_qty CHECK (current_qty >= 0.00),
  CONSTRAINT chk_pools_target_moq CHECK (target_moq > 0.00),
  CONSTRAINT chk_pools_unit_price CHECK (unit_price > 0.00),
  SPATIAL INDEX idx_pools_zone (geographic_zone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ============================================================================
-- 8. MICRO_ORDERS Table
-- Individual restaurant contributions to a buying pool.
-- Viva Note:
-- - Resolves Many-to-Many between RESTAURANTS and BUYING_POOLS.
-- - UNIQUE(pool_id, restaurant_id) enforces exactly one micro-order per kitchen per pool (Decision 2.2).
-- - pledged_amount = requested_qty * price_per_unit.
-- - payment_status: PENDING -> SUBMITTED (kitchen paid by UPI and supplied a UTR)
--   -> PAID (supplier verified the credit). No card/UPI gateway is integrated.
-- - payment_reference stores the UPI UTR / transaction reference the kitchen submits.
-- - delivery_status tracks physical fulfillment after FULFILLED: PENDING -> DISPATCHED -> RECEIVED.
-- - paid_at / dispatched_at / received_at timestamp each transition for the tracking timeline.
-- ============================================================================
CREATE TABLE IF NOT EXISTS micro_orders (
  order_id CHAR(36) NOT NULL,
  pool_id CHAR(36) NOT NULL,
  restaurant_id CHAR(36) NOT NULL,
  requested_qty DECIMAL(10,2) NOT NULL,
  pledged_amount DECIMAL(10,2) NOT NULL,
  revision INT NOT NULL DEFAULT 0,
  issued_payee VARCHAR(100) NULL,
  issued_name VARCHAR(100) NULL,
  payment_mode VARCHAR(10) NULL DEFAULT 'LIVE',
  payment_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  payment_reference VARCHAR(64) NULL,
  delivery_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  paid_at TIMESTAMP NULL,
  dispatched_at TIMESTAMP NULL,
  received_at TIMESTAMP NULL,

  CONSTRAINT pk_micro_orders PRIMARY KEY (order_id),
  CONSTRAINT fk_orders_pool FOREIGN KEY (pool_id)
    REFERENCES buying_pools (pool_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_orders_restaurant FOREIGN KEY (restaurant_id)
    REFERENCES restaurants (restaurant_id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_orders_pool_restaurant UNIQUE (pool_id, restaurant_id),
  -- A UPI reference is unique per transfer. MySQL allow multiple NULLs here,
  -- so unpaid orders are unaffected while a submitted UTR cannot be reused.
  CONSTRAINT uq_orders_payment_reference UNIQUE (payment_reference),
  CONSTRAINT chk_orders_qty CHECK (requested_qty > 0.00),
  CONSTRAINT chk_orders_pledge CHECK (pledged_amount >= 0.00),
  CONSTRAINT chk_orders_payment_status CHECK (payment_status IN ('PENDING', 'SUBMITTED', 'PAID')),
  CONSTRAINT chk_orders_delivery_status CHECK (delivery_status IN ('PENDING', 'DISPATCHED', 'RECEIVED'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


CREATE TABLE IF NOT EXISTS verification_reviews (
  review_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  business_id CHAR(36) NOT NULL, business_type VARCHAR(12) NOT NULL,
  reviewer_id CHAR(36) NOT NULL, decision VARCHAR(12) NOT NULL, note VARCHAR(400) NOT NULL,
  reviewed_payee VARCHAR(100) NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS order_reports (
  order_id CHAR(36) PRIMARY KEY, reporter_id CHAR(36) NOT NULL,
  reason VARCHAR(400) NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_id) REFERENCES micro_orders(order_id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
