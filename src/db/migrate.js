const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config();

// One connection owns the advisory lock. Each additive DDL operation can be
// retried independently because MySQL commits DDL even if a later step fails.
async function runMigration({ reset = false } = {}) {
  const database = process.env.DB_NAME || 'cobuy_db';
  if (!/^[A-Za-z0-9_]{1,50}$/.test(database)) throw new Error('Invalid DB_NAME');
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.MIGRATION_DB_USER || process.env.DB_USER || 'root',
    password: process.env.MIGRATION_DB_PASSWORD || process.env.DB_PASSWORD || '',
    multipleStatements: true
  });
  try {
    const [[lock]] = await connection.query('SELECT GET_LOCK(?, 30) AS acquired', [
      'cobuy:' + database
    ]);
    if (lock.acquired !== 1) throw new Error('Another migration is running');
    await connection.query(
      'CREATE DATABASE IF NOT EXISTS ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
      [database]
    );
    await connection.query('USE ??', [database]);
    if (reset) {
      if (process.env.NODE_ENV === 'production' || process.env.CONFIRM_RESET_DB !== database) {
        throw new Error(
          'Reset requires a non-production database and CONFIRM_RESET_DB matching DB_NAME'
        );
      }
      for (const table of [
        'order_reports',
        'verification_reviews',
        'password_reset_tokens',
        'refresh_tokens',
        'micro_orders',
        'buying_pools',
        'supplier_catalogue',
        'products',
        'restaurants',
        'suppliers',
        'user_roles',
        'users'
      ]) {
        await connection.query('DROP TABLE IF EXISTS ??', [table]);
      }
    }
    await connection.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    const additions = {
      products: { creator_id: 'CHAR(36) NULL' },
      restaurants: {
        contact_email: 'VARCHAR(100) NULL',
        contact_phone: 'VARCHAR(24) NULL',
        verification_status: "VARCHAR(12) NOT NULL DEFAULT 'PENDING'"
      },
      suppliers: {
        contact_phone: 'VARCHAR(24) NULL',
        verification_status: "VARCHAR(12) NOT NULL DEFAULT 'PENDING'"
      },
      supplier_catalogue: { retired_at: 'TIMESTAMP NULL' },
      buying_pools: { minimum_at_close: 'DECIMAL(10,2) NULL' },
      micro_orders: {
        revision: 'INT NOT NULL DEFAULT 0',
        issued_payee: 'VARCHAR(100) NULL',
        issued_name: 'VARCHAR(100) NULL',
        payment_mode: "VARCHAR(10) NULL DEFAULT 'LIVE'"
      }
    };
    for (const [table, columns] of Object.entries(additions)) {
      const [existing] = await connection.query('SHOW COLUMNS FROM ??', [table]);
      for (const [column, definition] of Object.entries(columns)) {
        if (!existing.some((row) => row.Field === column)) {
          await connection.query('ALTER TABLE ?? ADD COLUMN ?? ' + definition, [table, column]);
        }
      }
    }
    if (process.env.PROVISION_APP_USER === '1') {
      const password = process.env.APP_DB_PASSWORD;
      if (!password || !/^[a-zA-Z0-9]{24,128}$/.test(password))
        throw new Error('APP_DB_PASSWORD must contain 24–128 letters or digits.');
      await connection.query("CREATE USER IF NOT EXISTS 'cobuy_app'@'%' IDENTIFIED BY ?", [
        password
      ]);
      // An existing installation owns this account. Check the configured
      // credential before granting access; never overwrite another password.
      const runtime = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT || 3306),
        user: 'cobuy_app',
        password
      });
      await runtime.end();
      await connection.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ??.* TO 'cobuy_app'@'%'", [
        database
      ]);
    }
    console.log('CoBuy schema is up to date.');
  } finally {
    await connection.end();
  }
}
if (require.main === module)
  runMigration().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = runMigration;
