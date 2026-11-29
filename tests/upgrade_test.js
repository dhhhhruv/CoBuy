const db = require('mysql2/promise');
const migrate = require('../src/db/migrate');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

(async () => {
  const name = 'cobuy_upgrade_' + randomUUID().replaceAll('-', '');
  const legacy = execFileSync('git', ['show', 'c2a8741:src/db/schema.sql'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8'
  });
  const c = await db.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.MIGRATION_DB_USER || process.env.DB_USER || 'root',
    password: process.env.MIGRATION_DB_PASSWORD || process.env.DB_PASSWORD || '',
    multipleStatements: true,
    dateStrings: true
  });
  await c.query('CREATE DATABASE ??', [name]);
  try {
    process.env.DB_NAME = name;
    delete process.env.PROVISION_APP_USER;
    await c.query(legacy.replaceAll('cobuy_db', name));
    await c.query(`INSERT INTO users(user_id,username,email,password_hash) VALUES ('k','legacy_k','k@example.invalid','hash'),('s','legacy_s','s@example.invalid','hash');
      INSERT INTO user_roles VALUES ('k','restaurant_owner'),('s','supplier');
      INSERT INTO restaurants(restaurant_id,owner_id,business_name,location_coord) VALUES ('r','k','Kitchen',ST_GeomFromText('POINT(1 1)',4326));
      INSERT INTO suppliers(supplier_id,user_id,company_name,contact_email,warehouse_coord) VALUES ('s','s','Shop','shop@example.invalid',ST_GeomFromText('POINT(1 1)',4326));
      INSERT INTO products VALUES ('p','Old product','kg','demo');
      INSERT INTO supplier_catalogue VALUES ('c','s','p',3.50,500);
      INSERT INTO buying_pools VALUES ('b','c',ST_GeomFromText('POINT(1 1)',4326),'CANCELLED',2,500,3.50,NOW());
      INSERT INTO micro_orders(order_id,pool_id,restaurant_id,requested_qty,pledged_amount) VALUES ('o','b','r',2,7);
      INSERT INTO refresh_tokens(token_id,user_id,family_id,token_hash,expires_at) VALUES ('t','k','f','hash',NOW());
      INSERT INTO password_reset_tokens(token_id,user_id,token_hash,expires_at) VALUES ('pw','k','other',NOW());`);
    const [tables] = await c.query('SHOW TABLES');
    const queries = [];
    for (const row of tables) {
      const name = Object.values(row)[0];
      const [cols] = await c.query('SHOW COLUMNS FROM ??', [name]);
      queries.push(
        c.format('SELECT ?? FROM ?? ORDER BY 1,2', [cols.map((col) => col.Field), name])
      );
    }
    const snapshot = async () => Promise.all(queries.map(async (sql) => (await c.query(sql))[0]));
    const before = await snapshot();
    await migrate();
    await migrate();
    assert.deepEqual(await snapshot(), before);
    console.log(
      'All ten original tables retained all original column values after two migrations.'
    );
    const [[legacyOrder]] = await c.query(
      "SELECT payment_mode FROM micro_orders WHERE order_id='o'"
    );
    assert.equal(legacyOrder.payment_mode, 'LIVE');
  } finally {
    await c.query('DROP DATABASE ??', [name]);
    await c.end();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
