// ============================================================================
// File: tests/e2e_test.js
// Purpose: Days 6-8 end-to-end smoke test (profiles, role guard, 5 km discovery).
//
// Viva Note: this file used to print statuses and always exit 0, which meant a
// broken endpoint still produced a green run. Every step now asserts the status
// AND the payload, and any failure sets a non-zero exit code.
// Run with: node tests/e2e_test.js
// ============================================================================

const app = require('../src/app');
const prisma = require('../src/db/prisma');
const http = require('http');
const crypto = require('crypto');

const PORT = 5002;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
  console.log(`  ✓ PASSED: ${message}`);
}

const server = app.listen(PORT, async () => {
  let exitCode = 0;

  try {
    const call = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port: PORT,
        path,
        method,
        headers: {
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers
        }
      }, (res) => {
        let raw = '';
        res.on('data', chunk => raw += chunk);
        res.on('end', () => {
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch (error) { parsed = null; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });

    const post = (path, body, headers) => call('POST', path, body, headers);
    const get = (path, headers) => call('GET', path, undefined, headers);

    // ------------------------------------------------------------------
    console.log('--- 1. Register a kitchen owner and a supplier ---');
    const ts = Date.now();
    const kitchenUser = {
      username: 'kitchen_' + ts,
      email: 'kitchen_' + ts + '@example.com',
      password: 'password123',
      roles: ['restaurant_owner']
    };
    const supplierUser = {
      username: 'supplier_' + ts,
      email: 'supplier_' + ts + '@example.com',
      password: 'password123',
      roles: ['supplier']
    };

    const regKitchen = await post('/api/users/register', kitchenUser);
    const regSupplier = await post('/api/users/register', supplierUser);
    assert(regKitchen.status === 201, `Kitchen registration returns 201 (got ${regKitchen.status})`);
    assert(regSupplier.status === 201, `Supplier registration returns 201 (got ${regSupplier.status})`);

    const loginKitchen = await post('/api/users/login', { email: kitchenUser.email, password: kitchenUser.password });
    const loginSupplier = await post('/api/users/login', { email: supplierUser.email, password: supplierUser.password });
    assert(loginKitchen.status === 200 && Boolean(loginKitchen.body?.data?.token), 'Kitchen login returns an access token');
    assert(loginSupplier.status === 200 && Boolean(loginSupplier.body?.data?.token), 'Supplier login returns an access token');

    const kitchenToken = loginKitchen.body.data.token;
    const supplierToken = loginSupplier.body.data.token;

    // ------------------------------------------------------------------
    console.log('--- 2. Create the kitchen profile (Day 6) ---');
    const restaurantRes = await post('/api/restaurants', {
      businessName: 'Kitchen A Cloud Kitchen',
      latitude: 12.9716,
      longitude: 77.5946,
      walletBalance: 5000.00,
      addressText: '100ft Road, Indiranagar'
    }, { Authorization: 'Bearer ' + kitchenToken });

    assert(restaurantRes.status === 201, `Restaurant profile created (got ${restaurantRes.status})`);
    assert(Boolean(restaurantRes.body.data.restaurantId), 'Restaurant response includes its id');
    const restaurantId = restaurantRes.body.data.restaurantId;

    // ------------------------------------------------------------------
    console.log('--- 3. Role guard: a supplier cannot create a restaurant ---');
    const forbiddenRes = await post('/api/restaurants', {
      businessName: 'Fake Kitchen',
      latitude: 12.9716,
      longitude: 77.5946
    }, { Authorization: 'Bearer ' + supplierToken });

    assert(forbiddenRes.status === 403, `Supplier blocked from /api/restaurants (got ${forbiddenRes.status})`);
    assert(forbiddenRes.body?.error?.code === 'FORBIDDEN', 'Blocked request reports FORBIDDEN');

    // ------------------------------------------------------------------
    console.log('--- 4. Create the supplier profile (Day 6) ---');
    const supplierRes = await post('/api/suppliers', {
      companyName: 'Fresh Foods Wholesale',
      contactEmail: 'contact@freshfoods' + ts + '.com',
      latitude: 12.9600,
      longitude: 77.6300
    }, { Authorization: 'Bearer ' + supplierToken });

    assert(supplierRes.status === 201, `Supplier profile created (got ${supplierRes.status})`);
    const supplierId = supplierRes.body.data.supplierId;
    assert(supplierRes.body.data.companyName === 'Fresh Foods Wholesale', 'Supplier response echoes the company name');

    // ------------------------------------------------------------------
    console.log('--- 5. Seed a product, offer and pool for discovery ---');
    const productId = crypto.randomUUID();
    const catalogueId = crypto.randomUUID();
    const poolId = crypto.randomUUID();

    await prisma.products.create({
      data: {
        product_id: productId,
        product_name: 'Tomatoes',
        unit_of_measure: 'kg',
        category: 'Produce'
      }
    });

    await prisma.supplier_catalogue.create({
      data: {
        catalogue_id: catalogueId,
        supplier_id: supplierId,
        product_id: productId,
        price_per_unit: 20.00,
        min_order_qty: 500.00
      }
    });

    // Koramangala (12.9352, 77.6245) is ~4.5 km from Indiranagar: inside 5 km.
    await prisma.$executeRaw`
      INSERT INTO buying_pools (pool_id, catalogue_id, geographic_zone, status, current_qty, target_moq, unit_price, expiration_time)
      VALUES (${poolId}, ${catalogueId}, ST_GeomFromText('POINT(77.6245 12.9352)', 4326), 'ACTIVE', 350.00, 500.00, 20.00, DATE_ADD(NOW(), INTERVAL 7 DAY))
    `;

    // ------------------------------------------------------------------
    console.log('--- 6. Discovery within 5 km (Day 8) ---');
    const discoveryRes = await get('/api/pools/discover?restaurantId=' + restaurantId, {
      Authorization: 'Bearer ' + kitchenToken
    });

    assert(discoveryRes.status === 200, `Discovery returns 200 (got ${discoveryRes.status})`);
    assert(Array.isArray(discoveryRes.body.data) && discoveryRes.body.data.length > 0, 'Discovery finds the seeded pool');

    const discovered = discoveryRes.body.data.find((pool) => pool.poolId === poolId);
    assert(Boolean(discovered), 'Seeded pool is present in the discovery result');
    assert(discovered.product.productName === 'Tomatoes', 'Discovered pool reports the product name');
    assert(discovered.supplier.companyName === 'Fresh Foods Wholesale', 'Discovered pool reports the supplier');
    assert(discovered.distanceMeters > 0 && discovered.distanceMeters <= 5000, `Distance is inside 5 km (${discovered.distanceMeters} m)`);
    assert(discovered.isEligible === true, 'Pool within 5 km is eligible for pledging');
    assert(discovered.progressPercentage === 70, `Progress is 350/500 = 70% (got ${discovered.progressPercentage})`);

    // ------------------------------------------------------------------
    console.log('--- 7. 5 km filter from ~20 km away (Whitefield) ---');
    const farDiscoveryRes = await get('/api/pools/discover?latitude=12.9698&longitude=77.7499&radius=5000');
    assert(farDiscoveryRes.status === 200, `Far discovery returns 200 (got ${farDiscoveryRes.status})`);
    assert(
      !farDiscoveryRes.body.data.some((pool) => pool.poolId === poolId),
      'Pool outside the radius is excluded'
    );

    // ------------------------------------------------------------------
    console.log('--- 7b. The same aliases work on GET /api/pools ---');
    const aliasRes = await get(`/api/pools?lat=12.9716&lng=77.5946&radius=5000`);
    assert(aliasRes.status === 200, `GET /api/pools?lat=&lng= returns 200 (got ${aliasRes.status})`);
    assert(aliasRes.body.data.some((pool) => pool.poolId === poolId), 'lat/lng aliases are honoured on /api/pools');

    const badRadiusRes = await get('/api/pools/nearby?lat=12.9716&lng=77.5946&radius=-100');
    assert(badRadiusRes.status === 400 && badRadiusRes.body.error.code === 'INVALID_RADIUS', 'Negative radius is rejected with 400 INVALID_RADIUS');

    const badStatusRes = await get('/api/pools/nearby?lat=12.9716&lng=77.5946&status=NOT_A_STATUS');
    assert(badStatusRes.status === 400 && badStatusRes.body.error.code === 'INVALID_STATUS', 'Unknown discovery status is rejected with 400 INVALID_STATUS');

    // ------------------------------------------------------------------
    console.log('--- 8. Profile read endpoints ---');
    const myRestRes = await get('/api/restaurants/me', { Authorization: 'Bearer ' + kitchenToken });
    assert(myRestRes.status === 200 && myRestRes.body.data.length === 1, 'GET /api/restaurants/me returns the created kitchen');

    const mySuppRes = await get('/api/suppliers/me', { Authorization: 'Bearer ' + supplierToken });
    assert(mySuppRes.status === 200, `GET /api/suppliers/me returns 200 (got ${mySuppRes.status})`);
    assert(mySuppRes.body.data.companyName === 'Fresh Foods Wholesale', 'GET /api/suppliers/me returns the company');

    console.log('\n✅ DAYS 6, 7 & 8 ASSERTION SUITE PASSED');
  } catch (err) {
    exitCode = 1;
    console.error('\n❌ DAYS 6, 7 & 8 ASSERTION SUITE FAILED');
    console.error(err.message);
  } finally {
    await prisma.$disconnect();
    server.close(() => {
      process.exit(exitCode);
    });
  }
});
