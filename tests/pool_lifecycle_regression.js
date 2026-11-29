const assert = require('node:assert/strict');
const app = require('../src/app');
const prisma = require('../src/db/prisma');
const {
  startServer,
  request,
  registerUser,
  createSupplier,
  createRestaurant,
  createProduct,
  createOffer,
  uniqueSuffix
} = require('./testUtils');

async function run() {
  const { server, baseUrl } = await startServer(app);
  const suffix = uniqueSuffix();
  const coordinates = { latitude: 12.97, longitude: 77.59 };
  const call = (actor, method, path, body = null) =>
    request(baseUrl, method, '/api' + path, body, actor?.token);
  const account = (name, role) =>
    registerUser(baseUrl, {
      username: name + suffix,
      email: name + suffix + '@example.invalid',
      roles: [role]
    });
  function check(response, status) {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body.data;
  }
  try {
    const supplier = await account('supplier', 'supplier');
    const other = await account('other', 'supplier');
    const alice = await account('alice', 'restaurant_owner');
    const bob = await account('bob', 'restaurant_owner');
    const reviewer = await account('review', 'restaurant_owner');
    const shop = await createSupplier(baseUrl, supplier.token, {
      companyName: 'Shop',
      contactEmail: 'shop' + suffix + '@example.invalid',
      upiId: 'fixture@bank',
      ...coordinates
    });
    const kitchen = await createRestaurant(baseUrl, alice.token, { name: 'A', ...coordinates });
    await createRestaurant(baseUrl, bob.token, { name: 'B', ...coordinates });
    const product = await createProduct(baseUrl, supplier.token, { productName: 'Test ' + suffix });
    const terms = { productId: product.productId, pricePerUnit: 3, minOrderQty: 100 };
    const offer = await createOffer(baseUrl, supplier.token, terms);
    const makePool = async (minimumAtClose = null) =>
      check(
        await call(supplier, 'POST', '/pools', {
          catalogueId: offer.catalogueId,
          minimumAtClose,
          ...coordinates
        }),
        201
      );
    const pledge = async (actor, pool, requestedQty) =>
      check(await call(actor, 'POST', '/orders', { poolId: pool.poolId, requestedQty }), 201);
    const poolPath = (p) => '/pools/' + p.poolId;
    const orderPath = (o, action) => '/orders/' + o.orderId + '/' + action;
    const close = (pool) =>
      prisma.$executeRaw`UPDATE buying_pools SET expiration_time=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE pool_id=${pool.poolId}`;
    const before = process.env.PAYMENT_MODE;
    process.env.PAYMENT_MODE = 'demo';
    const flexible = await makePool(95);
    check(await call(other, 'DELETE', '/catalogue/' + offer.catalogueId), 404);
    check(await call(supplier, 'DELETE', '/catalogue/' + offer.catalogueId), 409);
    const a = await pledge(alice, flexible, 45);
    const b = await pledge(bob, flexible, 48);
    check(
      await call(bob, 'PATCH', orderPath(a, 'quantity'), { requestedQty: 47, revision: 0 }),
      404
    );
    const edits = await Promise.all(
      [47, 48].map((requestedQty) =>
        call(alice, 'PATCH', orderPath(a, 'quantity'), { requestedQty, revision: 0 })
      )
    );
    assert.deepEqual(edits.map((r) => r.status).sort(), [200, 409]);
    const accepted = edits.find((r) => r.status === 200).body.data;
    const details = check(await call(alice, 'GET', poolPath(flexible)), 200);
    assert.equal(details.currentQty, accepted.requestedQty + 48);
    assert.deepEqual(
      details.orders.map((o) => o.orderId),
      [a.orderId]
    );
    assert.deepEqual(
      check(await call(bob, 'GET', '/orders/pool/' + flexible.poolId), 200).orders.map(
        (o) => o.orderId
      ),
      [b.orderId]
    );
    assert.equal(check(await call(supplier, 'GET', poolPath(flexible)), 200).orders.length, 2);
    await close(flexible);
    const history = check(await call(alice, 'GET', '/orders/my'), 200);
    assert.equal(history.find((o) => o.orderId === a.orderId).poolStatus, 'FULFILLED');
    const demo = check(await call(alice, 'POST', orderPath(a, 'payment-intent')), 200);
    assert.equal(demo.mode, 'DEMO');
    assert.equal(demo.upiUri, null);
    check(
      await call(alice, 'PATCH', orderPath(a, 'quantity'), { requestedQty: 49, revision: 1 }),
      409
    );
    const strict = await makePool();
    const missed = await pledge(alice, strict, 99.99);
    await close(strict);
    check(await call(alice, 'POST', orderPath(missed, 'payment-intent')), 409);
    assert.equal(check(await call(alice, 'GET', poolPath(strict)), 200).status, 'EXPIRED');
    const locked = await makePool();
    const early = await pledge(alice, locked, 1);
    await prisma.$executeRaw`UPDATE micro_orders SET created_at=DATE_SUB(NOW(),INTERVAL 16 MINUTE) WHERE order_id=${early.orderId}`;
    check(
      await call(alice, 'PATCH', orderPath(early, 'quantity'), { requestedQty: 2, revision: 0 }),
      409
    );
    const late = await pledge(bob, locked, 2);
    await prisma.$executeRaw`UPDATE buying_pools SET expiration_time=DATE_ADD(NOW(),INTERVAL 29 MINUTE) WHERE pool_id=${locked.poolId}`;
    check(
      await call(bob, 'PATCH', orderPath(late, 'quantity'), { requestedQty: 3, revision: 0 }),
      409
    );
    check(await call(supplier, 'POST', poolPath(locked) + '/cancel'), 200);
    check(await call(supplier, 'DELETE', '/catalogue/' + offer.catalogueId), 200);
    assert.ok(
      !check(await call(null, 'GET', '/catalogue'), 200).some(
        (o) => o.catalogueId === offer.catalogueId
      )
    );
    assert.equal(check(await call(alice, 'GET', poolPath(locked)), 200).status, 'CANCELLED');
    check(
      await call(supplier, 'POST', '/pools', { catalogueId: offer.catalogueId, ...coordinates }),
      404
    );
    const relisted = await createOffer(baseUrl, supplier.token, { ...terms, pricePerUnit: 5 });
    assert.equal(relisted.pricePerUnit, 5);
    assert.equal(check(await call(alice, 'GET', poolPath(locked)), 200).pricePerUnit, 3);
    check(await call(supplier, 'GET', '/reviews'), 403);
    await prisma.user_roles.create({ data: { user_id: reviewer.userId, role_name: 'admin' } });
    const ownReviewerKitchen = await createRestaurant(baseUrl, reviewer.token, {
      name: 'Reviewer',
      ...coordinates
    });
    const ownProfile = check(await call(reviewer, 'GET', '/reviews'), 200).businesses.find(
      (b) => b.id === ownReviewerKitchen.restaurantId
    );
    check(
      await call(reviewer, 'POST', '/reviews/kitchen/' + ownProfile.id, {
        expected: ownProfile.version,
        decision: 'SUSPENDED',
        note: 'Self-review'
      }),
      403
    );
    check(await call(reviewer, 'POST', '/catalogue', terms), 403);
    const email = 'alice' + suffix + '@example.invalid';
    check(
      await call(alice, 'PATCH', '/restaurants/' + kitchen.restaurantId, {
        contactEmail: email,
        contactPhone: '+919876543212'
      }),
      200
    );
    check(
      await call(supplier, 'PATCH', '/suppliers/' + shop.supplierId, {
        contactPhone: '+919876543211'
      }),
      200
    );
    const review = async (kind, id, decision) => {
      const list = check(await call(reviewer, 'GET', '/reviews'), 200);
      const expected = list.businesses.find((b) => b.id === id && b.kind === kind);
      return check(
        await call(reviewer, 'POST', '/reviews/' + kind + '/' + id, {
          expected: expected.version,
          decision,
          note: 'Independent fixture check'
        }),
        200
      );
    };
    process.env.PAYMENT_MODE = 'live';
    const live = await makePool();
    const liveOrder = await pledge(alice, live, 100);
    check(await call(alice, 'POST', orderPath(liveOrder, 'payment-intent')), 409);
    await review('supplier', shop.supplierId, 'VERIFIED');
    await review('kitchen', kitchen.restaurantId, 'VERIFIED');
    const intent = check(await call(alice, 'POST', orderPath(liveOrder, 'payment-intent')), 200);
    assert.equal(intent.payeeVpa, 'fixture@bank');
    assert.equal(intent.mode, 'LIVE');
    check(await call(bob, 'POST', orderPath(liveOrder, 'report'), { reason: 'Test' }), 404);
    check(
      await call(alice, 'POST', orderPath(liveOrder, 'report'), { reason: 'Delivery missing' }),
      200
    );
    assert.ok(
      check(await call(reviewer, 'GET', '/reviews'), 200).reports.some(
        (r) => r.orderId === liveOrder.orderId
      )
    );
    await review('supplier', shop.supplierId, 'SUSPENDED');
    check(await call(alice, 'POST', orderPath(liveOrder, 'payment-intent')), 409);
    check(
      await call(supplier, 'PATCH', '/suppliers/' + shop.supplierId, { upiId: 'changed@bank' }),
      200
    );
    await review('supplier', shop.supplierId, 'VERIFIED');
    check(await call(alice, 'POST', orderPath(liveOrder, 'payment-intent')), 409);
    const stored = await prisma.micro_orders.findUnique({ where: { order_id: liveOrder.orderId } });
    assert.equal(stored.issued_payee, 'fixture@bank');
    if (before === undefined) delete process.env.PAYMENT_MODE;
    else process.env.PAYMENT_MODE = before;
    console.log(
      'Passed catalogue history, closing minimum, edit races and locks, privacy, verification, payment and dispute checks.'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await prisma.$disconnect();
    await require('../src/db/connection').pool.end();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
