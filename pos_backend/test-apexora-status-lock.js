// Regression test for the one change to existing POS code made by the
// Apexora order bridge: PUT /api/sales/:id/status (controllers/
// saleController.js's updateOrderStatus) refuses a sale whose
// idempotency_key starts with "apexora:" with 409, and every other sale
// behaves exactly as before. Runs only against storefront_dev
// (loadDevEnv()'s guard). Everything it creates is tagged LOCKTEST /
// APX-9913-* and deleted at the start and end.
// Run with: node test-apexora-status-lock.js
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
require('./scripts/lib/loadDevEnv')();

const DEV_MONGO_URI = process.env.MONGO_URI;
const ORDERS_KEY = 'orders-key-for-lock-test-0000000000000003';
const PORT = 5097;
const api = (p, opts) => fetch(`http://localhost:${PORT}/api${p}`, opts);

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
let User;
async function openDb() {
  conn = await mongoose.createConnection(DEV_MONGO_URI).asPromise();
  Product = conn.model('Product', require('./models/Product').schema);
  Sale = conn.model('Sale', require('./models/Sale').schema);
  User = conn.model('LockTestUser', new mongoose.Schema({
    name: String, email: String, password: String, role: String, status: String, isActive: Boolean, shop: String,
  }, { collection: 'users' }));
}

async function cleanup() {
  const products = await Product.find({ sku_code: { $regex: /^LOCKTEST/ } }).select('_id').lean();
  await Sale.deleteMany({ $or: [{ idempotency_key: { $regex: /^apexora:APX-9913-/ } }, { 'items.product': { $in: products.map((p) => p._id) } }] });
  await Product.deleteMany({ sku_code: { $regex: /^LOCKTEST/ } });
  await User.deleteMany({ email: { $regex: /^locktest-.*@example\.com$/ } });
}

async function createUser(role) {
  const email = `locktest-${role}-${Date.now()}@example.com`;
  const password = 'LockTest123!';
  await User.create({ name: `Lock Test ${role}`, email, password: await bcrypt.hash(password, 10), role, status: 'active', isActive: true, shop: 'Main Branch' });
  const res = await api('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const body = await res.json();
  if (!body.token) throw new Error(`login failed for ${role}: ${JSON.stringify(body)}`);
  return body.token;
}

const stockOf = async (id) => (await Product.findById(id).lean()).stock_quantity;

async function main() {
  await openDb();
  await cleanup();
  const [product] = await Product.insertMany([
    { sku_code: 'LOCKTEST-A', name: 'Lock Test Part', brand: 'T', category: 'Toys', sub_category: 'Test', buying_price: 100, selling_price: 300, stock_quantity: 20, unit: 'Units', is_active: true },
  ]);

  const server = await startServer({ INTEGRATION_ORDERS_KEY: ORDERS_KEY });
  try {
    const staffToken = await createUser('staff');
    const adminToken = await createUser('admin');
    const auth = (t) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${t}` });
    const setStatus = (id, body, token = staffToken) => api(`/sales/${id}/status`, { method: 'PUT', headers: auth(token), body: JSON.stringify(body) });

    // An Apexora web order, created through the bridge route.
    const created = await api('/integration/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Integration-Key': ORDERS_KEY },
      body: JSON.stringify({
        externalOrderNumber: 'APX-9913-00001-1', customer: { name: 'Lock Test', phone: '0770000000' },
        shippingAddress: 'Somewhere, Colombo', codAmountCents: 30000,
        items: [{ posProductId: String(product._id), quantity: 1, unitPriceCents: 30000 }],
      }),
    }).then((r) => r.json());
    const apexoraId = created.saleId;
    report('setup: Apexora web order created (stock 20 -> 19)', !!apexoraId && (await stockOf(product._id)) === 19, JSON.stringify(created));

    // An ordinary storefront-style web order, created the normal way by staff.
    const normal = await api('/sales', {
      method: 'POST', headers: auth(adminToken),
      body: JSON.stringify({ items: [{ product_id: String(product._id), quantity: 2 }], sale_source: 'online', customer_name: 'Normal Web Order', idempotencyKey: `locktest-${Date.now()}` }),
    }).then((r) => r.json());
    report('setup: normal web order created (stock 19 -> 17)', !!normal._id && (await stockOf(product._id)) === 17, JSON.stringify(normal).slice(0, 200));

    console.log('\n========== Apexora order: every status change refused ==========');
    for (const status of ['Processing', 'Shipped', 'Delivered', 'Cancelled', 'Returned', 'Pending']) {
      const res = await setStatus(apexoraId, { order_status: status, tracking_number: status === 'Shipped' ? 'LOCKTEST-TRK-1' : undefined });
      const json = await res.json();
      report(`staff → ${status}: 409 with "Apexora console" message`, res.status === 409 && /Apexora console/.test(json.message), `got ${res.status} ${JSON.stringify(json)}`);
    }
    {
      const res = await setStatus(apexoraId, { order_status: 'Cancelled' }, adminToken);
      report('admin → Cancelled is refused too (409)', res.status === 409, `got ${res.status}`);
      const sale = await Sale.findById(apexoraId).lean();
      report('Apexora sale untouched: still Pending, stock not restored, no tracking number',
        sale.order_status === 'Pending' && sale.is_stock_restored === false && !sale.tracking_number, JSON.stringify({ s: sale.order_status, r: sale.is_stock_restored, t: sale.tracking_number }));
      report('stock unchanged by refused changes (still 17)', (await stockOf(product._id)) === 17, `stock ${await stockOf(product._id)}`);
    }

    console.log('\n========== Every other sale: exactly as before ==========');
    {
      const res = await setStatus(normal._id, { order_status: 'Processing' });
      report('normal web order → Processing: 200', res.status === 200 && (await res.json()).order_status === 'Processing', `got ${res.status}`);
    }
    {
      const res = await setStatus(normal._id, { order_status: 'Shipped', tracking_number: `LOCKTEST-TRK-${Date.now()}` });
      report('normal web order → Shipped with tracking: 200', res.status === 200, `got ${res.status}`);
    }
    {
      const res = await setStatus(normal._id, { order_status: 'Cancelled' });
      report('normal web order → Cancelled: 200 and stock put back (17 -> 19)', res.status === 200 && (await stockOf(product._id)) === 19, `got ${res.status}, stock ${await stockOf(product._id)}`);
    }
    {
      const res = await setStatus(normal._id, { order_status: 'Pending' });
      report('normal web order → back to Pending: 200 and stock taken again (19 -> 17)', res.status === 200 && (await stockOf(product._id)) === 17, `got ${res.status}, stock ${await stockOf(product._id)}`);
    }
    {
      const res = await setStatus(normal._id, {});
      report('missing status still answers 400 "Missing status"', res.status === 400 && (await res.json()).message === 'Missing status', `got ${res.status}`);
    }
    {
      const res = await setStatus(new mongoose.Types.ObjectId(), { order_status: 'Processing' });
      report('unknown sale id still answers 404 "Sale not found"', res.status === 404 && (await res.json()).message === 'Sale not found', `got ${res.status}`);
    }
    {
      const res = await setStatus('not-an-id', { order_status: 'Processing' });
      report('invalid id is not reported as an Apexora order (not 409)', res.status !== 409, `got ${res.status}`);
    }
    {
      const res = await api(`/sales/${normal._id}/status`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order_status: 'Processing' }) });
      report('no login still answers 401 (auth runs before the guard)', res.status === 401, `got ${res.status}`);
    }
    {
      const res = await api(`/sales/${apexoraId}`, { headers: auth(staffToken) });
      const json = await res.json();
      report('Apexora sale still readable by staff with idempotency_key (for the badge), no profit fields',
        res.status === 200 && json.idempotency_key === 'apexora:APX-9913-00001-1' && json.total_profit === undefined, `got ${res.status}`);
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
