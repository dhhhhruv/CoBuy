// ============================================================================
// File: tests/demo_run_test.js
// Owner: Shaaz (Aggregation Engine)
// Purpose: Day 13 end-to-end run of the context file's story:
//          Fresh Foods lists tomatoes at Rs 20/kg with a 500 kg MOQ, a pool is
//          opened, Kitchens A (200), B (150) and C (150) contribute, the pool
//          goes ACTIVE -> FULFILLED, and payments read PAID, PAID, PENDING.
// Run with: npm run test:demo
// ============================================================================

const app = require('../src/app');
const prisma = require('../src/db/prisma');
const {
  request,
  assert,
  startServer,
  registerUser,
  createRestaurant,
  createSupplier,
  createProduct,
  createOffer,
  createPool,
  placeOrder,
  uniqueSuffix
} = require('./testUtils');

const INDIRANAGAR = { lat: 12.9716, lng: 77.5946 };
const KORAMANGALA = { lat: 12.9352, lng: 77.6245 };
const HSR = { lat: 12.9121, lng: 77.6446 };
const DOMLUR = { lat: 12.9600, lng: 77.6300 };

async function run() {
  console.log('🧪 [CoBuy] Day 13 End-to-End Demo Run\n');

  const { server, baseUrl } = await startServer(app);
  const ts = uniqueSuffix();

  try {
    // ------------------------------------------------------------------
    console.log('--- 1. Supplier lists tomatoes (Fresh Foods, Rs 20/kg, 500 kg MOQ) ---');
    const supplier = await registerUser(baseUrl, {
      username: `demo_supplier_${ts}`,
      email: `demo_supplier_${ts}@example.com`,
      roles: ['supplier']
    });
    const supplierProfile = await createSupplier(baseUrl, supplier.token, {
      companyName: 'Fresh Foods',
      contactEmail: `freshfoods_${ts}@example.com`,
      upiId: 'freshfoods@okicici',
      latitude: DOMLUR.lat,
      longitude: DOMLUR.lng
    });
    assert(supplierProfile.companyName === 'Fresh Foods', 'Fresh Foods supplier profile created');

    const tomatoes = await createProduct(baseUrl, supplier.token, {
      productName: `Tomatoes Demo ${ts}`,
      unitOfMeasure: 'kg',
      category: 'Produce'
    });
    const offer = await createOffer(baseUrl, supplier.token, {
      productId: tomatoes.productId,
      pricePerUnit: 20,
      minOrderQty: 500
    });
    assert(offer.pricePerUnit === 20 && offer.minOrderQty === 500, 'Tomatoes listed at Rs 20/kg with a 500 kg MOQ');

    // ------------------------------------------------------------------
    console.log('--- 2. Pool opened for the Koramangala cluster ---');
    const pool = await createPool(baseUrl, supplier.token, {
      catalogueId: offer.catalogueId,
      latitude: KORAMANGALA.lat,
      longitude: KORAMANGALA.lng,
      durationDays: 7
    });
    assert(pool.status === 'ACTIVE' && pool.targetMoq === 500, 'Pool BP01 starts ACTIVE with a 500 kg target');

    // ------------------------------------------------------------------
    console.log('--- 3. Kitchens A, B and C contribute 200 + 150 + 150 ---');
    const kitchenSpecs = [
      { key: 'A', name: 'Kitchen A', location: INDIRANAGAR, qty: 200, payment: 'PAID' },
      { key: 'B', name: 'Kitchen B', location: KORAMANGALA, qty: 150, payment: 'PAID' },
      { key: 'C', name: 'Kitchen C', location: HSR, qty: 150, payment: 'PENDING' }
    ];

    const kitchens = {};
    const orderIds = {};

    for (const spec of kitchenSpecs) {
      const user = await registerUser(baseUrl, {
        username: `demo_kitchen_${spec.key}_${ts}`,
        email: `demo_kitchen_${spec.key}_${ts}@example.com`,
        roles: ['restaurant_owner']
      });
      const restaurant = await createRestaurant(baseUrl, user.token, {
        name: spec.name,
        latitude: spec.location.lat,
        longitude: spec.location.lng
      });
      kitchens[spec.key] = { token: user.token, restaurantId: restaurant.restaurantId };

      const order = await placeOrder(baseUrl, user.token, {
        poolId: pool.poolId,
        requestedQty: spec.qty
      });
      assert(order.status === 201, `${spec.name} pledged ${spec.qty} kg`);
      orderIds[spec.key] = order.body.data.orderId;
    }

    const detail = await request(baseUrl, 'GET', `/api/pools/${pool.poolId}`, null, kitchens.A.token);
    const state = detail.body.data;
    assert(state.currentQty === 500, 'Aggregate reaches exactly 500 kg');
    assert(state.progressPercentage === 100, 'Progress bar reads 100%');
    assert(state.status === 'FULFILLED', 'Pool moved ACTIVE -> FULFILLED');
    assert(state.orders.length === 3, 'All three micro-orders are recorded');

    // ------------------------------------------------------------------
    console.log('--- 4. Pledged amounts and payment statuses ---');
    const byKitchen = Object.fromEntries(
      state.orders.map((o) => [o.restaurantId, { qty: o.requestedQty, amount: o.pledgedAmount, status: o.paymentStatus }])
    );

    const a = byKitchen[kitchens.A.restaurantId];
    const b = byKitchen[kitchens.B.restaurantId];
    const c = byKitchen[kitchens.C.restaurantId];

    assert(a.qty === 200 && a.amount === 4000, 'Kitchen A: 200 kg -> Rs 4,000');
    assert(b.qty === 150 && b.amount === 3000, 'Kitchen B: 150 kg -> Rs 3,000');
    assert(c.qty === 150 && c.amount === 3000, 'Kitchen C: 150 kg -> Rs 3,000');
    assert([a.status, b.status, c.status].every((s) => s === 'PENDING'), 'Every new order starts PENDING');

    // Only the supplier can confirm that money arrived; a kitchen cannot mark
    // its own pledge PAID.
    const selfPaid = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.A}/payment`, {
      paymentStatus: 'PAID'
    }, kitchens.A.token);
    assert(selfPaid.status === 403 && selfPaid.body.error.code === 'FORBIDDEN', 'Kitchen cannot settle its own payment (HTTP 403)');

    for (const key of ['A', 'B']) {
      const paid = await request(baseUrl, 'PATCH', `/api/orders/${orderIds[key]}/payment`, {
        paymentStatus: 'PAID'
      }, supplier.token);
      assert(paid.status === 200 && paid.body.data.paymentStatus === 'PAID', `Supplier settles kitchen ${key}'s payment (PAID)`);
    }

    const finalDetail = await request(baseUrl, 'GET', `/api/pools/${pool.poolId}`, null, kitchens.A.token);
    const statuses = finalDetail.body.data.orders
      .map((o) => o.paymentStatus)
      .sort();

    assert(
      JSON.stringify(statuses) === JSON.stringify(['PAID', 'PAID', 'PENDING']),
      'Payments read PAID, PAID, PENDING'
    );

    // ------------------------------------------------------------------
    console.log('--- 4a. UPI payment: intent, UTR submission, supplier verification ---');
    const intent = await request(
      baseUrl,
      'POST',
      `/api/orders/${orderIds.C}/payment-intent`,
      null,
      kitchens.C.token
    );
    assert(intent.status === 200, 'Kitchen C can request a payment intent (HTTP 200)');
    assert(intent.body.data.amount === 3000, 'Intent charges exactly the pledged amount (Rs 3,000)');
    assert(intent.body.data.payeeVpa === 'freshfoods@okicici', 'Payee is the supplier UPI VPA');
    assert(
      intent.body.data.apps.some((a) => a.uri.startsWith('tez://upi/pay?')),
      'Google Pay deep link is composed by the server'
    );

    const foreignIntent = await request(
      baseUrl,
      'POST',
      `/api/orders/${orderIds.C}/payment-intent`,
      null,
      kitchens.A.token
    );
    assert(foreignIntent.status === 403, 'Another kitchen cannot request this order\'s intent (HTTP 403)');

    const unpaidDispatch = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.C}/delivery`, {
      deliveryStatus: 'DISPATCHED'
    }, supplier.token);
    assert(
      unpaidDispatch.status === 409 && unpaidDispatch.body.error.code === 'PAYMENT_REQUIRED',
      'An unpaid order cannot be dispatched (HTTP 409 PAYMENT_REQUIRED)'
    );

    const badReference = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.C}/payment`, {
      paymentStatus: 'SUBMITTED',
      paymentReference: 'abc'
    }, kitchens.C.token);
    assert(
      badReference.status === 400 && badReference.body.error.code === 'INVALID_PAYMENT_REFERENCE',
      'A malformed UTR is rejected (HTTP 400)'
    );

    const submitted = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.C}/payment`, {
      paymentStatus: 'SUBMITTED',
      paymentReference: '412345678901'
    }, kitchens.C.token);
    assert(
      submitted.status === 200 && submitted.body.data.paymentStatus === 'SUBMITTED',
      'Kitchen C submits its UTR (SUBMITTED)'
    );
    assert(
      submitted.body.data.paymentReference === '412345678901',
      'The UTR is stored on the micro-order'
    );

    const stillUnpaidDispatch = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.C}/delivery`, {
      deliveryStatus: 'DISPATCHED'
    }, supplier.token);
    assert(
      stillUnpaidDispatch.status === 409 && stillUnpaidDispatch.body.error.code === 'PAYMENT_REQUIRED',
      'SUBMITTED alone does not unlock dispatch; the supplier must verify first'
    );

    const verifiedPayment = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.C}/payment`, {
      paymentStatus: 'PAID'
    }, supplier.token);
    assert(
      verifiedPayment.status === 200 && verifiedPayment.body.data.paymentStatus === 'PAID',
      'Supplier verifies the UTR and the order becomes PAID'
    );
    assert(Boolean(verifiedPayment.body.data.paidAt), 'paidAt is stamped when the payment settles');

    // ------------------------------------------------------------------
    console.log('--- 4b. Delivery: supplier dispatch, kitchen receipt ---');
    const kitchenDispatch = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.A}/delivery`, {
      deliveryStatus: 'DISPATCHED'
    }, kitchens.A.token);
    assert(kitchenDispatch.status === 403, 'Kitchen cannot mark its own order dispatched (HTTP 403)');

    const dispatched = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.A}/delivery`, {
      deliveryStatus: 'DISPATCHED'
    }, supplier.token);
    assert(
      dispatched.status === 200 && dispatched.body.data.deliveryStatus === 'DISPATCHED',
      'Supplier marks a fulfilled order DISPATCHED'
    );

    const supplierReceipt = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.A}/delivery`, {
      deliveryStatus: 'RECEIVED'
    }, supplier.token);
    assert(supplierReceipt.status === 403, 'Supplier cannot confirm receipt for the kitchen (HTTP 403)');

    const received = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.A}/delivery`, {
      deliveryStatus: 'RECEIVED'
    }, kitchens.A.token);
    assert(
      received.status === 200 && received.body.data.deliveryStatus === 'RECEIVED',
      'Kitchen confirms receipt of the dispatched order'
    );
    assert(Boolean(dispatched.body.data.dispatchedAt), 'dispatch timestamp is recorded');
    assert(Boolean(received.body.data.receivedAt), 'receipt timestamp is recorded');

    const redispatch = await request(baseUrl, 'PATCH', `/api/orders/${orderIds.A}/delivery`, {
      deliveryStatus: 'DISPATCHED'
    }, supplier.token);
    assert(
      redispatch.status === 409 && redispatch.body.error.code === 'INVALID_DELIVERY_TRANSITION',
      'RECEIVED is terminal; re-dispatching is refused (HTTP 409)'
    );

    // ------------------------------------------------------------------
    console.log('--- 5. Both dashboards can read the same truth ---');
    const supplierView = await request(baseUrl, 'GET', `/api/orders/pool/${pool.poolId}`, null, supplier.token);
    assert(supplierView.status === 200, 'Supplier can audit orders on its own pool');
    assert(supplierView.body.data.orders.length === 3, 'Supplier sees all three contributions');
    assert(supplierView.body.data.currentQty === 500, 'Supplier sees the same 500 kg aggregate');

    const history = await request(baseUrl, 'GET', '/api/orders/my', null, kitchens.A.token);
    assert(
      history.status === 200 && history.body.data.some((o) => o.orderId === orderIds.A),
      "Kitchen A's order history contains its contribution"
    );

    console.log('\n🎉 DAY 13 END-TO-END DEMO RUN PASSED 100%!');
  } finally {
    await prisma.$disconnect();
    server.close();
  }
}

run().catch((error) => {
  console.error('❌ Demo run crashed:', error);
  process.exit(1);
});
