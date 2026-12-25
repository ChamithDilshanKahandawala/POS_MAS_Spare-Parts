// Regression test for the Apexora order bridge's POS write routes:
//   POST /api/integration/orders
//   POST /api/integration/orders/:externalOrderNumber/cancel
// (routes/integrationRoutes.js, services/integrationOrders.js,
// middleware/integrationOrdersAuth.js). Runs only against the isolated
// storefront_dev database (loadDevEnv()'s guard refuses production). Every
// product and sale it creates is tagged (BRIDGETEST SKUs, APX-9912-* order
// numbers) and deleted again at the start and end.
// Run with: node test-integration-orders.js
const { spawn } = require('child_process');
const mongoose = require('mongoose');
require('./scripts/lib/loadDevEnv')();

const DEV_MONGO_URI = process.env.MONGO_URI;
const FEED_KEY = 'feed-key-for-bridge-test-0000000000000001';
const ORDERS_KEY = 'orders-key-for-bridge-test-000000000000002';
const PORT = 5096;
const api = (p, opts) => fetch(`http://localhost:${PORT}/api${p}`, opts);
const post = (p, body, key = ORDERS_KEY) => api(p, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Integration-Key': key } : {}) },
  body: JSON.stringify(body),
});

function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), MONGO_URI: DEV_MONGO_URI, NODE_ENV: 'development', GOOGLE_CLIENT_ID: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Server did not start:\n' + out)); }, 15000);
    (async () => {
      for (let i = 0; i < 70; i += 1) {
        try { if ((await fetch(`http://localhost:${PORT}/api/health`)).ok) { clearTimeout(timeout); resolve(child); return; } } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      clearTimeout(timeout); child.kill(); reject(new Error('Server did not become healthy:\n' + out));
    })();
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
    setTimeout(resolve, 2000);
  });
}

const findings = [];
let passed = 0;
function report(label, ok, detail) {
  console.log(`${ok ? '🟢 OK' : '🔴 FAIL'} — ${label}${detail && !ok ? '\n    ' + detail : ''}`);
  if (ok) passed += 1; else findings.push(label);
}

let conn;
let Product;
let Sale;
async function openDb() {
  conn = await mongoose.createConnection(DEV_MONGO_URI).asPromise();
  Product = conn.model('Product', require('./models/Product').schema);
  Sale = conn.model('Sale', require('./models/Sale').schema);
}

async function cleanup() {
  await Sale.deleteMany({ idempotency_key: { $regex: /^apexora:APX-9912-/ } });
  await Product.deleteMany({ sku_code: { $regex: /^BRIDGETEST/ } });
}

async function seedProducts() {
  return Product.insertMany([
    { sku_code: 'BRIDGETEST-A', name: 'Bridge Test Brake Pad', brand: 'T', category: 'Toys', sub_category: 'Test', buying_price: 1000, selling_price: 2500, stock_quantity: 10, unit: 'Units', is_active: true },
    { sku_code: 'BRIDGETEST-B', name: 'Bridge Test Oil Filter', brand: 'T', category: 'Toys', sub_category: 'Test', buying_price: 300, selling_price: 750, stock_quantity: 1, unit: 'Units', is_active: true },
    { sku_code: 'BRIDGETEST-OFF', name: 'Bridge Test Inactive', brand: 'T', category: 'Toys', sub_category: 'Test', buying_price: 300, selling_price: 750, stock_quantity: 5, unit: 'Units', is_active: false },
  ]);
}

const stockOf = async (id) => (await Product.findById(id).lean()).stock_quantity;

function order(number, items, extra = {}) {
  return {
    externalOrderNumber: number,
    customer: { name: 'Bridge Test Customer', phone: '0771234567' },
    shippingAddress: '12 Test Road, Kandy, Kandy',
    note: 'Call before delivery',
    paymentMethod: 'COD',
    codAmountCents: 650000,
    items,
    ...extra,
  };
}

const INTERNAL_FIELDS = ['buying_price', 'total_profit', 'total_cost', 'line_profit', 'cashier', 'cashier_name', 'items', 'customer_phone'];

async function main() {
  await openDb();
  await cleanup();

  console.log('========== Part 0: INTEGRATION_ORDERS_KEY not set -> 503 ==========');
  {
    const server = await startServer({ INTEGRATION_API_KEY: FEED_KEY, INTEGRATION_ORDERS_KEY: '' });
    try {
      const res = await post('/integration/orders', order('APX-9912-00001-1', []));
      report('create without INTEGRATION_ORDERS_KEY -> 503', res.status === 503, `got ${res.status}`);
      const res2 = await post('/integration/orders/APX-9912-00001-1/cancel', {});
      report('cancel without INTEGRATION_ORDERS_KEY -> 503', res2.status === 503, `got ${res2.status}`);
      const feed = await api('/integration/products?limit=1', { headers: { 'X-Integration-Key': FEED_KEY } });
      report('product feed still works with only INTEGRATION_API_KEY set', feed.status === 200, `got ${feed.status}`);
    } finally {
      await stopServer(server);
    }
  }

  const [pA, pB, pOff] = await seedProducts();
  const server = await startServer({ INTEGRATION_API_KEY: FEED_KEY, INTEGRATION_ORDERS_KEY: ORDERS_KEY });

  try {
    console.log('\n========== Part 1: keys ==========');
    {
      const body = order('APX-9912-00002-1', [{ posProductId: String(pA._id), quantity: 1, unitPriceCents: 250000 }]);
      const noKey = await post('/integration/orders', body, null);
      report('no key -> 401', noKey.status === 401, `got ${noKey.status}`);
      const wrong = await post('/integration/orders', body, 'definitely-the-wrong-key');
      report('wrong key -> 401', wrong.status === 401, `got ${wrong.status}`);
      const feedKey = await post('/integration/orders', body, FEED_KEY);
      report('the product-feed key cannot create orders -> 401', feedKey.status === 401, `got ${feedKey.status}`);
      const ordersKeyOnFeed = await api('/integration/products?limit=1', { headers: { 'X-Integration-Key': ORDERS_KEY } });
      report('the orders key cannot read the product feed -> 401', ordersKeyOnFeed.status === 401, `got ${ordersKeyOnFeed.status}`);
      report('nothing was created by refused requests', (await Sale.countDocuments({ idempotency_key: 'apexora:APX-9912-00002-1' })) === 0);
      report('stock untouched by refused requests', (await stockOf(pA._id)) === 10);
    }

    console.log('\n========== Part 2: create ==========');
    const number = 'APX-9912-00003-1';
    const body = order(number, [{ posProductId: String(pA._id), quantity: 2, unitPriceCents: 240000 }]);
    {
      const res = await post('/integration/orders', body);
      const json = await res.json();
      report('create -> 201', res.status === 201, `got ${res.status} ${JSON.stringify(json)}`);
      report('response has invoice number, sale id, Pending, duplicate:false',
        /^INV-\d{4}-\d{4,}$/.test(json.invoiceNumber) && json.saleId && json.orderStatus === 'Pending' && json.duplicate === false, JSON.stringify(json));
      const leaked = INTERNAL_FIELDS.filter((f) => JSON.stringify(json).includes(`"${f}"`));
      report('response carries no buying price, profit, cost or other internal fields', leaked.length === 0, `leaked: ${leaked.join(', ')}`);
      report('response has exactly the 4 agreed fields', Object.keys(json).sort().join(',') === 'duplicate,invoiceNumber,orderStatus,saleId', Object.keys(json).join(','));
      report('POS stock taken off once (10 -> 8)', (await stockOf(pA._id)) === 8, `stock ${await stockOf(pA._id)}`);

      const sale = await Sale.findOne({ idempotency_key: `apexora:${number}` }).lean();
      report('sale saved as an online / Pending / COD web order',
        sale && sale.sale_source === 'online' && sale.order_status === 'Pending' && sale.payment_method === 'COD', JSON.stringify(sale && { s: sale.sale_source, o: sale.order_status, p: sale.payment_method }));
      report('selling price = marketplace price (Rs. 2400), not the POS price (Rs. 2500)', sale.items[0].selling_price === 2400 && sale.total_amount === 4800, `${sale.items[0].selling_price} / ${sale.total_amount}`);
      report('profit uses the POS buying price: (2400 - 1000) x 2 = 2800', sale.total_profit === 2800 && sale.total_cost === 2000, `${sale.total_profit} / ${sale.total_cost}`);
      report('cod_amount includes the delivery fee (6500), shipping_cost_charged = 0', sale.cod_amount === 6500 && sale.shipping_cost_charged === 0, `${sale.cod_amount} / ${sale.shipping_cost_charged}`);
      report('customer, address, cashier name and note are stored',
        sale.customer_name === 'Bridge Test Customer' && sale.customer_phone === '0771234567' && sale.shipping_address.startsWith('12 Test Road')
        && sale.cashier_name === 'Apexora' && sale.notes.includes(number) && sale.notes.includes('Call before delivery'), JSON.stringify({ n: sale.notes, c: sale.cashier_name }));
      report('the order is listed for staff like any web order (sale_source online)',
        (await Sale.countDocuments({ sale_source: 'online', idempotency_key: `apexora:${number}` })) === 1);
    }
    {
      const res = await post('/integration/orders', body);
      const json = await res.json();
      report('same order number again -> 200 duplicate:true', res.status === 200 && json.duplicate === true, `got ${res.status} ${JSON.stringify(json)}`);
      report('still exactly one POS sale for the order', (await Sale.countDocuments({ idempotency_key: `apexora:${number}` })) === 1);
      report('stock not taken off a second time (still 8)', (await stockOf(pA._id)) === 8, `stock ${await stockOf(pA._id)}`);
    }
    {
      const racing = order('APX-9912-00004-1', [{ posProductId: String(pA._id), quantity: 1, unitPriceCents: 250000 }]);
      const results = await Promise.all(Array.from({ length: 5 }, () => post('/integration/orders', racing)));
      const statuses = results.map((r) => r.status).sort();
      const count = await Sale.countDocuments({ idempotency_key: 'apexora:APX-9912-00004-1' });
      report('5 concurrent sends of one order -> exactly one sale', count === 1, `sales ${count}, statuses ${statuses}`);
      report('5 concurrent sends: all answered 200/201, stock taken once (8 -> 7)',
        statuses.every((s) => s === 200 || s === 201) && (await stockOf(pA._id)) === 7, `statuses ${statuses}, stock ${await stockOf(pA._id)}`);
    }

    console.log('\n========== Part 3: refusals leave nothing behind ==========');
    {
      const res = await post('/integration/orders', order('APX-9912-00005-1', [
        { posProductId: String(pA._id), quantity: 1, unitPriceCents: 250000 },
        { posProductId: String(pB._id), quantity: 2, unitPriceCents: 75000 },
      ]));
      const json = await res.json();
      report('not enough stock on line 2 -> 409 insufficient_stock with the SKU', res.status === 409 && json.code === 'insufficient_stock' && json.sku === 'BRIDGETEST-B', `got ${res.status} ${JSON.stringify(json)}`);
      report('no sale saved', (await Sale.countDocuments({ idempotency_key: 'apexora:APX-9912-00005-1' })) === 0);
      report('line 1 stock rolled back too (still 7), line 2 unchanged (1)', (await stockOf(pA._id)) === 7 && (await stockOf(pB._id)) === 1);
    }
    {
      const res = await post('/integration/orders', order('APX-9912-00006-1', [{ posProductId: String(new mongoose.Types.ObjectId()), quantity: 1, unitPriceCents: 100 }]));
      const json = await res.json();
      report('unknown POS product -> 404 product_not_found', res.status === 404 && json.code === 'product_not_found', `got ${res.status} ${JSON.stringify(json)}`);
    }
    {
      const res = await post('/integration/orders', order('APX-9912-00007-1', [{ posProductId: String(pOff._id), quantity: 1, unitPriceCents: 100 }]));
      const json = await res.json();
      report('inactive POS product -> 409 product_inactive, stock unchanged', res.status === 409 && json.code === 'product_inactive' && (await stockOf(pOff._id)) === 5, `got ${res.status} ${JSON.stringify(json)}`);
    }
    const good = [{ posProductId: String(pA._id), quantity: 1, unitPriceCents: 100 }];
    const invalidCases = [
      ['unknown top-level field (buying_price)', order('APX-9912-00008-1', good, { buying_price: 1 })],
      ['unknown item field (discount)', order('APX-9912-00008-1', [{ ...good[0], discount: 5 }])],
      ['bad order number', order('ORDER-1', good)],
      ['no items', order('APX-9912-00008-1', [])],
      ['51 items', order('APX-9912-00008-1', Array.from({ length: 51 }, () => ({ posProductId: String(new mongoose.Types.ObjectId()), quantity: 1, unitPriceCents: 1 })))],
      ['fractional quantity', order('APX-9912-00008-1', [{ ...good[0], quantity: 1.5 }])],
      ['zero quantity', order('APX-9912-00008-1', [{ ...good[0], quantity: 0 }])],
      ['negative price', order('APX-9912-00008-1', [{ ...good[0], unitPriceCents: -100 }])],
      ['fractional cents', order('APX-9912-00008-1', [{ ...good[0], unitPriceCents: 199.5 }])],
      ['same product twice', order('APX-9912-00008-1', [good[0], good[0]])],
      ['not a product id', order('APX-9912-00008-1', [{ ...good[0], posProductId: 'abc' }])],
      ['payment method other than COD', order('APX-9912-00008-1', good, { paymentMethod: 'Cash' })],
      ['missing customer name', order('APX-9912-00008-1', good, { customer: { name: '  ', phone: '' } })],
      ['missing address', order('APX-9912-00008-1', good, { shippingAddress: '' })],
      ['fractional COD amount', order('APX-9912-00008-1', good, { codAmountCents: 10.5 })],
    ];
    for (const [label, b] of invalidCases) {
      const res = await post('/integration/orders', b);
      const json = await res.json().catch(() => ({}));
      report(`400 invalid_request: ${label}`, res.status === 400 && json.code === 'invalid_request', `got ${res.status} ${JSON.stringify(json)}`);
    }
    report('no sale saved for any invalid request', (await Sale.countDocuments({ idempotency_key: 'apexora:APX-9912-00008-1' })) === 0);
    report('stock unchanged by invalid requests (still 7)', (await stockOf(pA._id)) === 7);

    console.log('\n========== Part 4: cancel ==========');
    {
      const res = await post(`/integration/orders/${number}/cancel`, {});
      const json = await res.json();
      report('cancel -> 200, Cancelled, previousStatus Pending', res.status === 200 && json.orderStatus === 'Cancelled' && json.previousStatus === 'Pending' && json.alreadyCancelled === false, `got ${res.status} ${JSON.stringify(json)}`);
      report('stock put back once (7 -> 9)', (await stockOf(pA._id)) === 9, `stock ${await stockOf(pA._id)}`);
      const sale = await Sale.findOne({ idempotency_key: `apexora:${number}` }).lean();
      report('sale is Cancelled with is_stock_restored', sale.order_status === 'Cancelled' && sale.is_stock_restored === true);
      const leaked = INTERNAL_FIELDS.filter((f) => JSON.stringify(json).includes(`"${f}"`));
      report('cancel response carries no internal fields', leaked.length === 0, `leaked: ${leaked.join(', ')}`);
    }
    {
      const res = await post(`/integration/orders/${number}/cancel`, {});
      const json = await res.json();
      report('second cancel -> 200 alreadyCancelled:true', res.status === 200 && json.alreadyCancelled === true, `got ${res.status} ${JSON.stringify(json)}`);
      report('stock not put back twice (still 9)', (await stockOf(pA._id)) === 9);
    }
    {
      const results = await Promise.all(Array.from({ length: 5 }, () => post('/integration/orders/APX-9912-00004-1/cancel', {})));
      const bodies = await Promise.all(results.map((r) => r.json()));
      const realCancels = bodies.filter((b) => b.alreadyCancelled === false).length;
      report('5 concurrent cancels -> stock put back exactly once (9 -> 10)', (await stockOf(pA._id)) === 10 && realCancels === 1, `stock ${await stockOf(pA._id)}, real cancels ${realCancels}, statuses ${results.map((r) => r.status)}`);
    }
    {
      const res = await post('/integration/orders/APX-9912-09999-1/cancel', {});
      const json = await res.json();
      report('cancel of an unknown order -> 404 not_found', res.status === 404 && json.code === 'not_found', `got ${res.status} ${JSON.stringify(json)}`);
      const bad = await post('/integration/orders/INV-2612-0001/cancel', {});
      report('cancel by a non-APX number (e.g. a POS invoice) -> 400', bad.status === 400, `got ${bad.status}`);
    }
    {
      const noKey = await post(`/integration/orders/${number}/cancel`, {}, null);
      const feedKey = await post(`/integration/orders/${number}/cancel`, {}, FEED_KEY);
      report('cancel without the orders key -> 401 (no key and feed key)', noKey.status === 401 && feedKey.status === 401, `${noKey.status} / ${feedKey.status}`);
    }
    {
      // A storefront (non-Apexora) web order can never be reached through
      // the bridge: its idempotency_key is a client UUID, never "apexora:…".
      const storefront = await Sale.create({
        items: [{ product: pA._id, product_name: 'x', sku_code: 'BRIDGETEST-A', quantity: 1, buying_price: 1000, selling_price: 2500, line_total: 2500, line_profit: 1500 }],
        invoice_number: `BRIDGETEST-${Date.now()}`, subtotal: 2500, total_amount: 2500, total_cost: 1000, total_profit: 1500, sale_source: 'online', order_status: 'Pending',
        idempotency_key: `bridge-test-storefront-${Date.now()}`, notes: 'BRIDGETEST storefront sale',
      });
      const res = await post(`/integration/orders/${encodeURIComponent(storefront.idempotency_key)}/cancel`, {});
      const after = await Sale.findById(storefront._id).lean();
      report('a storefront web order cannot be cancelled through the bridge', res.status === 400 && after.order_status === 'Pending', `got ${res.status}, status ${after.order_status}`);
      await Sale.deleteOne({ _id: storefront._id });
    }
  } finally {
    await stopServer(server);
    await cleanup();
    await conn.close();
  }

  console.log(`\n${findings.length === 0 ? '✅' : '❌'} ${passed} passed, ${findings.length} failed`);
  if (findings.length) {
    findings.forEach((f) => console.log(`   - ${f}`));
    process.exit(1);
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error(err);
  try { await cleanup(); await conn?.close(); } catch { /* ignore */ }
  process.exit(1);
});

