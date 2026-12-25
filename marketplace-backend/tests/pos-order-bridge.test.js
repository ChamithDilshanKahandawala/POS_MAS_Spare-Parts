// Apexora order bridge — marketplace side (services/posOrderBridge.js and
// everything that calls it). The POS is faked by replacing global.fetch:
// it keeps its own products, stock and web orders, honours the same
// idempotency rule as the real POS (one web order per APX order number),
// and can be told to fail the next request(s) in specific ways.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  app, request, wipeDatabase, createUser, loginFlow,
  Seller, SellerMember, User, Category, Listing, PlatformSettings, Order, SellerOrder, Notification, AuditLog, mongoose,
} = require('./helpers');
const PosOrderSync = require('../models/PosOrderSync');
const { encrypt, decrypt } = require('../services/encryption');
const bridge = require('../services/posOrderBridge');
const { runSync } = require('../services/posIntegration');
const { cancelOverdue } = require('../services/orderAutoCancel');
const { collectHealth } = require('../services/opsAlerts');

const FEED_KEY = 'feed-key-for-bridge-tests-000000000001';
const ORDERS_KEY = 'orders-key-for-bridge-tests-0000000002';
const POS_URL = 'http://fake-pos.test';
const name = (en) => ({ en, si: '', ta: '' });
const idemKey = () => `idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FUTURE = () => new Date(Date.now() + 48 * 3600e3);

// ------------------------------------------------------------- fake POS
const pos = {
  products: new Map(), // posId -> { id, sku_code, name, selling_price, stock_quantity, active, updatedAt }
  sales: new Map(), // APX number -> { status, items }
  calls: [],
  failNext: [], // queue of modes for the next requests: 'down' | 'http500' | 'http503' | 'createdThenTimeout'
  invoiceSeq: 0,
};
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

global.fetch = async (url, opts = {}) => {
  const u = new URL(url.toString());
  const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : null;
  pos.calls.push({ path: u.pathname, method, key: opts.headers?.['X-Integration-Key'], body });

  if (method === 'GET' && u.pathname === '/api/integration/products') {
    if (opts.headers?.['X-Integration-Key'] !== FEED_KEY) return reply(401, { message: 'Invalid integration key' });
    return reply(200, { products: [...pos.products.values()], total: pos.products.size, page: 1, pages: 1 });
  }

  const mode = pos.failNext.shift();
  if (mode === 'down') throw new TypeError('fetch failed');
  if (mode === 'http500') return reply(500, { code: 'server_error', message: 'boom' });
  if (mode === 'http503') return reply(503, { message: 'Integration orders API is not configured' });
  if (opts.headers?.['X-Integration-Key'] !== ORDERS_KEY) return reply(401, { message: 'Invalid integration key' });

  if (method === 'POST' && u.pathname === '/api/integration/orders') {
    const existing = pos.sales.get(body.externalOrderNumber);
    if (existing) return reply(200, { invoiceNumber: existing.invoice, saleId: existing.id, orderStatus: existing.status, duplicate: true });
    for (const item of body.items) {
      const p = pos.products.get(item.posProductId);
      if (!p) return reply(404, { code: 'product_not_found', message: 'POS product not found', posProductId: item.posProductId });
      if (p.stock_quantity < item.quantity) return reply(409, { code: 'insufficient_stock', message: `Not enough stock in the POS for ${p.sku_code}`, sku: p.sku_code });
    }
    for (const item of body.items) {
      const p = pos.products.get(item.posProductId);
      p.stock_quantity -= item.quantity;
      p.updatedAt = new Date().toISOString();
    }
    pos.invoiceSeq += 1;
    const sale = { invoice: `INV-2612-${String(pos.invoiceSeq).padStart(4, '0')}`, id: `sale${pos.invoiceSeq}`, status: 'Pending', items: body.items };
    pos.sales.set(body.externalOrderNumber, sale);
    if (mode === 'createdThenTimeout') {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    // Extra internal fields a misbehaving POS might send back — must never be stored.
    return reply(201, { invoiceNumber: sale.invoice, saleId: sale.id, orderStatus: 'Pending', duplicate: false, buying_price: 1234, total_profit: 999 });
  }

  const cancelMatch = u.pathname.match(/^\/api\/integration\/orders\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    const number = decodeURIComponent(cancelMatch[1]);
    const sale = pos.sales.get(number);
    if (!sale) return reply(404, { code: 'not_found', message: 'No POS web order for this Apexora order' });
    if (sale.status === 'Cancelled') return reply(200, { invoiceNumber: sale.invoice, saleId: sale.id, orderStatus: 'Cancelled', previousStatus: 'Cancelled', alreadyCancelled: true });
    const previousStatus = sale.status;
    sale.status = 'Cancelled';
    for (const item of sale.items) {
      const p = pos.products.get(item.posProductId);
      p.stock_quantity += item.quantity;
      p.updatedAt = new Date().toISOString();
    }
    return reply(200, { invoiceNumber: sale.invoice, saleId: sale.id, orderStatus: 'Cancelled', previousStatus, alreadyCancelled: false });
  }
  return reply(404, { message: 'Route not found' });
};

const posWrites = () => pos.calls.filter((c) => c.method !== 'GET');
const resetPosCalls = () => { pos.calls.length = 0; pos.failNext.length = 0; };
// Every test starts with an empty queue so leftover jobs from an earlier
// test can never consume this test's fake-POS failure modes.
async function resetQueue() {
  await PosOrderSync.updateMany({ status: { $in: ['pending', 'sending'] } }, { $set: { status: 'closed', closedReason: 'test reset' } });
  // Release holds earlier tests left waiting for a sync, so this test's
  // reservedQty arithmetic only sees its own order.
  await bridge.releaseHoldsAfterSync(sellerPos._id, FUTURE());
  resetPosCalls();
}

// ---------------------------------------------------------------- setup
let category;
let sellerPos;
let sellerPlain;
let tokens = {};
let addrCustomer;
let customerUser;
let listing1;
let listing2;
let listingPlain;
let posOwnerUser;
let platformOwnerUser;

function addPosProduct(id, sku, stock, priceCents) {
  pos.products.set(id, { id, sku_code: sku, name: `Part ${sku}`, brand: 'T', category: 'Engine Parts', sub_category: '', selling_price: priceCents, stock_quantity: stock, unit: 'Units', active: true, updatedAt: new Date().toISOString() });
}

before(async () => {
  await wipeDatabase();
  platformOwnerUser = await createUser({ name: 'Platform Owner', email: 'owner@bridge.test', platformRole: 'platform_owner' });
  posOwnerUser = await createUser({ name: 'Mudiyanse Owner', email: 'pos-owner@bridge.test' });
  const plainOwner = await createUser({ name: 'Plain Owner', email: 'plain-owner@bridge.test' });
  customerUser = await createUser({ name: 'Nimal Perera', email: 'customer@bridge.test' });

  category = await Category.create({ name: name('Engine Parts'), slug: 'engine-parts-bridge', depth: 0, active: true, commissionRateBps: 500 });

  sellerPos = await Seller.create({
    name: 'Mudiyanse Auto Solutions', legalName: 'Mudiyanse Ltd', brNumber: 'BR-BRIDGE', status: 'active', slug: 'mudiyanse-bridge',
    posConnection: {
      enabled: true, baseUrl: POS_URL, encryptedKey: encrypt(FEED_KEY), keyLast4: FEED_KEY.slice(-4),
      encryptedOrdersKey: encrypt(ORDERS_KEY), ordersKeyLast4: ORDERS_KEY.slice(-4), orderBridgeEnabled: true,
      lastSuccessfulSyncAt: new Date(),
    },
  });
  sellerPlain = await Seller.create({ name: 'Plain Seller', legalName: 'Plain Ltd', brNumber: 'BR-PLAIN', status: 'active', slug: 'plain-bridge' });
  await SellerMember.create({ user: posOwnerUser._id, seller: sellerPos._id, role: 'seller_owner' });
  await SellerMember.create({ user: plainOwner._id, seller: sellerPlain._id, role: 'seller_owner' });

  tokens.platformOwner = (await loginFlow('owner@bridge.test')).accessToken;
  tokens.posOwner = (await loginFlow('pos-owner@bridge.test')).accessToken;
  tokens.customer = (await loginFlow('customer@bridge.test')).accessToken;

  const c = await User.findById(customerUser._id);
  c.addresses.push({ line1: '12 Galle Road', line2: 'Flat 3', city: 'Colombo', district: 'Colombo', landmark: 'near the temple', phone: '0771111111', isDefault: true });
  await c.save();
  addrCustomer = c.addresses[0]._id.toString();

  await PlatformSettings.create({ _id: 'platform-settings', onlineOrderingEnabled: true });

  addPosProduct('665f00000000000000000001', 'BRK-001', 50, 250000);
  addPosProduct('665f00000000000000000002', 'FLT-002', 50, 75000);
  listing1 = await Listing.create({
    seller: sellerPos._id, categoryId: category._id, status: 'published', stock: 50, priceCents: 250000, posProductId: '665f00000000000000000001',
    sku: 'BRK-001', weightGrams: 500, title: name('Brake Pad'), publishedAt: new Date(),
  });
  listing2 = await Listing.create({
    seller: sellerPos._id, categoryId: category._id, status: 'published', stock: 50, priceCents: 75000, posProductId: '665f00000000000000000002',
    sku: 'FLT-002', weightGrams: 300, title: name('Oil Filter'), publishedAt: new Date(),
  });
  listingPlain = await Listing.create({
    seller: sellerPlain._id, categoryId: category._id, status: 'published', stock: 10, priceCents: 100000,
    weightGrams: 300, title: name('Plain Part'), publishedAt: new Date(),
  });
});

after(async () => {
  await mongoose.disconnect();
});

const asPosOwner = (req) => req.set('Authorization', `Bearer ${tokens.posOwner}`).set('X-Seller-Id', sellerPos._id.toString());
const asAdmin = (req) => req.set('Authorization', `Bearer ${tokens.platformOwner}`);

async function placeOrder(items) {
  await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.lastSuccessfulSyncAt': new Date() } });
  const res = await request(app).post('/api/customer/orders').set('Authorization', `Bearer ${tokens.customer}`).send({
    addressId: addrCustomer, items: items.map(([l, qty]) => ({ listingId: l._id.toString(), qty })), idempotencyKey: idemKey(),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}
const reservedOf = async (l) => (await Listing.findById(l._id).lean()).reservedQty;
const stockOf = async (l) => (await Listing.findById(l._id).lean()).stock;
const job = (soId, action = 'create') => PosOrderSync.findOne({ sellerOrder: soId, action }).lean();
const so = (soId) => SellerOrder.findById(soId).lean();

// ============================================================ queueing

test('checkout for a bridged seller queues exactly one create job with the order; a non-bridged seller\'s order queues none', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 1], [listingPlain, 1]]);
  const [posSo, plainSo] = ['Mudiyanse Auto Solutions', 'Plain Seller'].map((n) => placed.sellerOrders.find((s) => String(s.seller) === String(n === 'Plain Seller' ? sellerPlain._id : sellerPos._id)));
  assert.equal(await PosOrderSync.countDocuments({ sellerOrder: posSo._id }), 1);
  const created = await job(posSo._id);
  assert.equal(created.status, 'pending');
  assert.equal(created.orderNumber, posSo.orderNumber);
  assert.equal((await so(posSo._id)).posBridge.enabled, true);
  assert.equal((await so(posSo._id)).posBridge.state, 'queued');
  assert.equal(await PosOrderSync.countDocuments({ sellerOrder: plainSo._id }), 0);
  assert.equal((await so(plainSo._id)).posBridge.enabled, false);
  assert.equal(posWrites().length, 0, 'nothing is sent inside the request (the worker sends it)');
});

test('a checkout that is refused (not enough stock) leaves no job behind', async () => {
  await resetQueue();
  const before = await PosOrderSync.countDocuments({});
  const res = await request(app).post('/api/customer/orders').set('Authorization', `Bearer ${tokens.customer}`).send({
    addressId: addrCustomer, items: [{ listingId: listing1._id.toString(), qty: 999 }], idempotencyKey: idemKey(),
  });
  assert.notEqual(res.status, 201);
  assert.equal(await PosOrderSync.countDocuments({}), before);
});

test('with the bridge switched off, checkout queues nothing (today\'s manual flow)', async () => {
  await resetQueue();
  await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': false } });
  try {
    const placed = await placeOrder([[listing1, 1]]);
    assert.equal(await PosOrderSync.countDocuments({ sellerOrder: placed.sellerOrders[0]._id }), 0);
    assert.equal((await so(placed.sellerOrders[0]._id)).posBridge.enabled, false);
  } finally {
    await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': true } });
  }
});

// ============================================================== sending

test('the worker sends the order with the orders key and the agreed fields; the order is marked recorded; the hold is kept', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 2], [listing2, 1]]);
  const soId = placed.sellerOrders[0]._id;
  const reservedBefore = await reservedOf(listing1);

  const counts = await bridge.processQueue();
  assert.equal(counts.sent, 1);
  const call = posWrites()[0];
  assert.equal(call.path, '/api/integration/orders');
  assert.equal(call.key, ORDERS_KEY, 'the orders key, never the product-feed key');
  const order = await so(soId);
  assert.deepEqual(call.body, {
    externalOrderNumber: order.orderNumber,
    customer: { name: 'Nimal Perera', phone: '0771111111' },
    shippingAddress: '12 Galle Road, Flat 3, Colombo, Colombo (near the temple)',
    note: '',
    paymentMethod: 'COD',
    codAmountCents: order.codAmountCents,
    items: [
      { posProductId: '665f00000000000000000001', quantity: 2, unitPriceCents: 250000 },
      { posProductId: '665f00000000000000000002', quantity: 1, unitPriceCents: 75000 },
    ],
  });
  assert.equal(order.posRecorded, true);
  assert.ok(order.posRecordedAt);
  assert.equal(order.posBridge.state, 'sent');
  assert.match(order.posBridge.invoiceNumber, /^INV-/);
  assert.equal(order.posBridge.awaitingSyncRelease, true);
  assert.equal(order.items[0].reservationStatus, 'active', 'still held until a sync has read the POS stock');
  assert.equal(await reservedOf(listing1), reservedBefore);

  const stored = JSON.stringify({ order, job: await job(soId) });
  assert.equal(stored.includes('buying_price'), false, 'nothing internal from the POS answer is stored');
  assert.equal(stored.includes('total_profit'), false);
  assert.equal(stored.includes('1234'), false);
});

test('the hold is released only by a POS sync that STARTED after the POS took the stock — and only once', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing2, 3]]);
  const soId = placed.sellerOrders[0]._id;
  const reservedBefore = await reservedOf(listing2);
  await bridge.processQueue();
  const sentAt = (await so(soId)).posBridge.holdReleaseAfter;

  // A sync that started before the POS change has not read it: no release.
  assert.equal(await bridge.releaseHoldsAfterSync(sellerPos._id, new Date(sentAt.getTime() - 1000)), 0);
  assert.equal(await reservedOf(listing2), reservedBefore);

  await sleep(5);
  const run = await runSync(sellerPos._id, 'manual');
  assert.equal(run.status, 'success');
  const after = await so(soId);
  assert.equal(after.items[0].reservationStatus, 'released');
  assert.equal(after.posBridge.awaitingSyncRelease, false);
  assert.equal(await reservedOf(listing2), reservedBefore - 3);
  assert.equal(await stockOf(listing2), pos.products.get('665f00000000000000000002').stock_quantity, 'listing stock = the POS stock after the sale');

  // A second sync releases nothing more.
  await sleep(5);
  await runSync(sellerPos._id, 'manual');
  assert.equal(await reservedOf(listing2), reservedBefore - 3);
});

test('POS down / 500 / 503 → retried with backoff (1 min, then 5 min), then succeeds', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 1]]);
  const soId = placed.sellerOrders[0]._id;
  pos.failNext.push('down', 'http500', 'http503');

  const t0 = Date.now();
  await bridge.processQueue();
  let j = await job(soId);
  assert.equal(j.status, 'pending');
  assert.equal(j.attempts, 1);
  assert.equal(j.lastOutcome, 'unknown');
  assert.ok(j.nextAttemptAt.getTime() - t0 >= 59e3 && j.nextAttemptAt.getTime() - t0 < 70e3, 'first retry after ~1 minute');
  assert.equal((await so(soId)).posBridge.state, 'queued');

  await bridge.processQueue({ now: new Date(j.nextAttemptAt.getTime() + 1) });
  j = await job(soId);
  assert.equal(j.attempts, 2);
  assert.ok(j.nextAttemptAt.getTime() - Date.now() >= 4 * 60e3, 'second retry after ~5 minutes');
  await bridge.processQueue({ now: FUTURE() });
  assert.equal((await job(soId)).status, 'pending', '503 (key not set on the POS) is retried, not failed');
  await bridge.processQueue({ now: FUTURE() });
  assert.equal((await job(soId)).status, 'sent');
  assert.equal((await so(soId)).posBridge.state, 'sent');
});

test('a create that reached the POS but timed out on our side is retried safely: exactly one POS web order', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 1]]);
  const soId = placed.sellerOrders[0]._id;
  const number = (await so(soId)).orderNumber;
  const stockBefore = pos.products.get('665f00000000000000000001').stock_quantity;
  pos.failNext.push('createdThenTimeout');

  await bridge.processQueue();
  assert.equal((await job(soId)).status, 'pending');
  await bridge.processQueue({ now: FUTURE() });
  assert.equal((await job(soId)).status, 'sent');
  assert.equal([...pos.sales.keys()].filter((k) => k === number).length, 1);
  assert.equal(pos.products.get('665f00000000000000000001').stock_quantity, stockBefore - 1, 'POS stock taken once');
});

test('POS out of stock (409) → failed at once, seller owner and platform owner notified once, listed under "POS send failed", in /health', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing2, 1]]);
  const soId = placed.sellerOrders[0]._id;
  const product = pos.products.get('665f00000000000000000002');
  const realStock = product.stock_quantity;
  product.stock_quantity = 0; // the shop counter sold the last one before the sync caught up
  try {
    await bridge.processQueue();
  } finally {
    product.stock_quantity = realStock;
  }
  const j = await job(soId);
  assert.equal(j.status, 'failed');
  assert.equal(j.lastOutcome, 'refused');
  assert.equal(j.lastErrorCode, 'insufficient_stock');
  const order = await so(soId);
  assert.equal(order.posBridge.state, 'failed');
  assert.match(order.posBridge.lastError, /Not enough stock/);
  assert.equal(order.status, 'new', 'no auto-cancel (agreed): staff decide');
  assert.equal(order.posRecorded, false);

  const notes = await Notification.find({ type: 'pos.order_send_failed', title: { $regex: order.orderNumber } }).lean();
  assert.deepEqual(notes.map((n) => String(n.user)).sort(), [String(platformOwnerUser._id), String(posOwnerUser._id)].sort());

  const list = await asAdmin(request(app).get('/api/admin/orders?posBridge=failed'));
  assert.equal(list.status, 200);
  assert.ok(list.body.orders.some((o) => String(o._id) === String(soId)));
  const detail = await asAdmin(request(app).get(`/api/admin/orders/${soId}`));
  assert.equal(detail.body.posJobs[0].status, 'failed');

  const health = await collectHealth();
  assert.ok(health.posOrders.failed >= 1);
});

test('Retry (admin, audited) and Retry (seller) put a failed send back in the queue and it goes through', async () => {
  await resetQueue();
  const failed = await SellerOrder.findOne({ 'posBridge.state': 'failed' }).lean();
  const retry = await asAdmin(request(app).post(`/api/admin/orders/${failed._id}/pos-retry`)).send({});
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.order.posBridge.state, 'queued');
  assert.equal((await job(failed._id)).attempts, 0);
  assert.ok(await AuditLog.findOne({ action: 'order.pos_retry', targetId: failed._id }));
  await bridge.processQueue();
  assert.equal((await so(failed._id)).posBridge.state, 'sent');

  const again = await asAdmin(request(app).post(`/api/admin/orders/${failed._id}/pos-retry`)).send({});
  assert.equal(again.status, 409, 'nothing to retry once sent');

  // Seller side.
  const placed = await placeOrder([[listing1, 1]]);
  const soId = placed.sellerOrders[0]._id;
  pos.failNext.push('http500');
  await PosOrderSync.updateOne({ sellerOrder: soId }, { $set: { attempts: bridge.MAX_ATTEMPTS - 1 } });
  await bridge.processQueue();
  assert.equal((await job(soId)).status, 'failed', 'gives up after MAX_ATTEMPTS');
  const sellerRetry = await asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-retry`)).send({});
  assert.equal(sellerRetry.status, 200);
  await bridge.processQueue();
  assert.equal((await so(soId)).posBridge.state, 'sent');
});

test('switching the bridge off pauses queued sends (nothing sent, not failed); switching it on sends them', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 1]]);
  const soId = placed.sellerOrders[0]._id;
  await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': false } });
  try {
    await bridge.processQueue();
    const j = await job(soId);
    assert.equal(j.status, 'pending');
    assert.equal(j.attempts, 0);
    assert.equal(posWrites().length, 0);
  } finally {
    await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': true } });
  }
  await bridge.processQueue({ now: FUTURE() });
  assert.equal((await job(soId)).status, 'sent');
});

// ============================================================ cancelling

test('cancel before the create was ever sent: nothing goes to the POS, the hold is released at once', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 2]]);
  const soId = placed.sellerOrders[0]._id;
  const reservedBefore = await reservedOf(listing1);
  const res = await asPosOwner(request(app).post(`/api/seller/orders/${soId}/transition`)).send({ action: 'cancel', reason: 'Customer called' });
  assert.equal(res.status, 200);
  assert.equal((await job(soId)).status, 'closed');
  assert.equal(await job(soId, 'cancel'), null);
  assert.equal((await so(soId)).posBridge.state, 'not_sent');
  assert.equal(await reservedOf(listing1), reservedBefore - 2);
  await bridge.processQueue({ now: FUTURE() });
  assert.equal(posWrites().length, 0);
});

async function sentOrder(items = [[listing1, 1]]) {
  const placed = await placeOrder(items);
  const soId = placed.sellerOrders[0]._id;
  await bridge.processQueue();
  assert.equal((await so(soId)).posBridge.state, 'sent');
  resetPosCalls();
  return { soId, placed };
}

for (const [label, cancel] of [
  ['seller', (soId) => asPosOwner(request(app).post(`/api/seller/orders/${soId}/transition`)).send({ action: 'cancel', reason: 'Out of stock' })],
  ['admin', (soId) => asAdmin(request(app).post(`/api/admin/orders/${soId}/cancel`)).send({ reason: 'Fraud check' })],
  ['customer', async (soId) => {
    const order = await Order.findById((await so(soId)).order).lean();
    return request(app).post(`/api/customer/orders/${order.orderNumber}/cancel`).set('Authorization', `Bearer ${tokens.customer}`).send({});
  }],
  ['auto-cancel job', async (soId) => {
    await SellerOrder.updateOne({ _id: soId }, { $set: { autoCancelAt: new Date(Date.now() - 1000) } });
    await cancelOverdue();
    return { status: 200 };
  }],
]) {
  test(`${label} cancel after the order reached the POS → one POS cancel; the hold waits for a later sync`, async () => {
    await resetQueue();
    const { soId } = await sentOrder();
    const reservedBefore = await reservedOf(listing1);
    const posStockBefore = pos.products.get('665f00000000000000000001').stock_quantity;

    const res = await cancel(soId);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await so(soId)).status, 'cancelled');
    assert.equal((await job(soId, 'cancel')).status, 'pending');
    assert.equal((await so(soId)).posBridge.state, 'cancel_queued');
    assert.equal(await reservedOf(listing1), reservedBefore, 'hold kept: the POS has not put the stock back yet');

    await bridge.processQueue();
    const cancels = posWrites().filter((c) => c.path.endsWith('/cancel'));
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].key, ORDERS_KEY);
    assert.equal((await job(soId, 'cancel')).status, 'sent');
    assert.equal((await so(soId)).posBridge.state, 'cancelled_in_pos');
    assert.equal(pos.products.get('665f00000000000000000001').stock_quantity, posStockBefore + 1);

    await sleep(5);
    await runSync(sellerPos._id, 'manual');
    assert.equal(await reservedOf(listing1), reservedBefore - 1, 'released by the sync after the POS cancel');
    assert.equal((await so(soId)).items[0].reservationStatus, 'released');

    // Cancelling twice never sends a second cancel.
    await bridge.processQueue({ now: FUTURE() });
    assert.equal(posWrites().filter((c) => c.path.endsWith('/cancel')).length, 1);
  });
}

test('cancel while a timed-out create may have reached the POS: the create is never retried; the POS is asked to cancel; "not found" is re-checked once before the hold is released', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 1]]);
  const soId = placed.sellerOrders[0]._id;
  const reservedBefore = await reservedOf(listing1);
  pos.failNext.push('down'); // first attempt: outcome unknown, nothing created
  await bridge.processQueue();
  assert.equal((await job(soId)).lastOutcome, 'unknown');

  await asPosOwner(request(app).post(`/api/seller/orders/${soId}/transition`)).send({ action: 'cancel', reason: 'Changed mind' });
  assert.equal((await job(soId)).status, 'closed', 'create stopped');
  assert.equal((await job(soId, 'cancel')).status, 'pending');
  assert.equal(await reservedOf(listing1), reservedBefore, 'hold kept until we know');

  resetPosCalls();
  await bridge.processQueue({ now: FUTURE() });
  assert.equal(posWrites().filter((c) => c.path === '/api/integration/orders').length, 0, 'the create is never sent again');
  let c = await job(soId, 'cancel');
  assert.equal(c.status, 'pending', 'first "not found" is re-checked later');
  assert.equal(c.notFoundChecks, 1);
  assert.equal(await reservedOf(listing1), reservedBefore);

  await bridge.processQueue({ now: FUTURE() });
  c = await job(soId, 'cancel');
  assert.equal(c.status, 'sent');
  assert.equal(c.result.notInPos, true);
  assert.equal((await so(soId)).posBridge.state, 'not_sent');
  assert.equal(await reservedOf(listing1), reservedBefore - 1, 'the POS never had it: released now');
});

test('a cancel never overtakes a create that is still being sent', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing1, 1]]);
  const soId = placed.sellerOrders[0]._id;
  // Simulate a worker in the middle of sending the create.
  await PosOrderSync.updateOne({ sellerOrder: soId, action: 'create' }, { $set: { status: 'sending', attempts: 1, lockedUntil: new Date(Date.now() + 60e3) } });
  await asPosOwner(request(app).post(`/api/seller/orders/${soId}/transition`)).send({ action: 'cancel', reason: 'x' });
  assert.equal((await job(soId, 'cancel')).status, 'pending');

  await bridge.processQueue();
  assert.equal(posWrites().length, 0, 'cancel deferred while the create is in flight');
  const c = await job(soId, 'cancel');
  assert.equal(c.attempts, 0, 'a deferral is not counted as an attempt');
  assert.ok(c.nextAttemptAt > new Date());
});

// =========================================================== manual record

test('"Recorded in POS" is refused for a bridged order already sent, or one whose last try may have reached the POS', async () => {
  await resetQueue();
  const { soId } = await sentOrder();
  await SellerOrder.updateOne({ _id: soId }, { $set: { posRecorded: false } }); // force past the generic check
  const res = await asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-recorded`)).send({});
  assert.equal(res.status, 409);
  assert.match(res.body.message, /Already sent to the POS automatically/);

  const placed = await placeOrder([[listing1, 1]]);
  const soId2 = placed.sellerOrders[0]._id;
  pos.failNext.push('down');
  await bridge.processQueue();
  const res2 = await asPosOwner(request(app).post(`/api/seller/orders/${soId2}/pos-recorded`)).send({});
  assert.equal(res2.status, 409);
  assert.match(res2.body.message, /may already have reached the POS/);
});

test('"Recorded in POS" after a failed send closes the job (the bridge never sends it) and releases the hold once, even with two clicks at once', async () => {
  await resetQueue();
  const placed = await placeOrder([[listing2, 2]]);
  const soId = placed.sellerOrders[0]._id;
  const reservedBefore = await reservedOf(listing2);
  const product = pos.products.get('665f00000000000000000002');
  const realStock = product.stock_quantity;
  product.stock_quantity = 0;
  try { await bridge.processQueue(); } finally { product.stock_quantity = realStock; }
  assert.equal((await job(soId)).status, 'failed');

  const [a, b] = await Promise.all([
    asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-recorded`)).send({}),
    asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-recorded`)).send({}),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal((await job(soId)).status, 'closed');
  assert.equal((await so(soId)).posBridge.state, 'recorded_manually');
  assert.equal(await reservedOf(listing2), reservedBefore - 2, 'released exactly once');

  resetPosCalls();
  await bridge.processQueue({ now: FUTURE() });
  assert.equal(posWrites().length, 0, 'never sent after being recorded by hand');
  const retry = await asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-retry`)).send({});
  assert.equal(retry.status, 409, 'and cannot be retried');
});

test('atomic line release: a cancel racing the sync\'s release frees the hold exactly once', async () => {
  await resetQueue();
  const { soId } = await sentOrder([[listing1, 3]]);
  const reservedBefore = await reservedOf(listing1);
  const order = await SellerOrder.findById(soId);
  const { releaseActiveLines } = require('../services/stockReservation');
  const results = await Promise.all([
    releaseActiveLines(order),
    releaseActiveLines(await SellerOrder.findById(soId)),
    bridge.releaseHoldsAfterSync(sellerPos._id, FUTURE()),
  ]);
  assert.equal(results.reduce((a, b) => a + b, 0), 1);
  assert.equal(await reservedOf(listing1), reservedBefore - 3);
});

test('a non-bridged POS seller order still uses the plain manual flow (regression)', async () => {
  await resetQueue();
  await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': false } });
  try {
    const placed = await placeOrder([[listing1, 1]]);
    const soId = placed.sellerOrders[0]._id;
    const reservedBefore = await reservedOf(listing1);
    const res = await asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-recorded`)).send({});
    assert.equal(res.status, 200);
    assert.equal(res.body.order.posRecorded, true);
    assert.equal(res.body.order.items[0].reservationStatus, 'released');
    assert.equal(await reservedOf(listing1), reservedBefore - 1);
    const again = await asPosOwner(request(app).post(`/api/seller/orders/${soId}/pos-recorded`)).send({});
    assert.equal(again.status, 409);
  } finally {
    await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': true } });
  }
});

// ======================================================== publish guard

test('while the bridge is on, an unlinked listing cannot be published (show, approve, reinstate) or bought; with it off, it can', async () => {
  const mk = (status) => Listing.create({
    seller: sellerPos._id, categoryId: category._id, status, stock: 5, priceCents: 1000, weightGrams: 100, title: name(`Unlinked ${status}`),
  });
  const hidden = await mk('hidden');
  const inReview = await mk('in_review');
  const suspended = await mk('suspended');

  const show = await asPosOwner(request(app).post(`/api/seller/listings/${hidden._id}/show`)).send({});
  assert.equal(show.status, 409);
  assert.match(show.body.message, /linked to a POS product/);
  const approve = await asAdmin(request(app).post(`/api/admin/listings/${inReview._id}/approve`)).send({});
  assert.equal(approve.status, 409);
  const reinstate = await asAdmin(request(app).post(`/api/admin/listings/${suspended._id}/reinstate`)).send({ to: 'published' });
  assert.equal(reinstate.status, 409);
  const reinstateHidden = await asAdmin(request(app).post(`/api/admin/listings/${suspended._id}/reinstate`)).send({ to: 'hidden' });
  assert.equal(reinstateHidden.status, 200, 'reinstating as hidden is fine');
  assert.equal((await Listing.findById(inReview._id).lean()).status, 'in_review');
  assert.notEqual(await bridge.unlinkedPublishRefusal(await Listing.findById(hidden._id).lean()), null, 'submit uses the same check');
  assert.equal(await bridge.unlinkedPublishRefusal(await Listing.findById(listing1._id).lean()), null, 'a linked listing is fine');

  // Published before the bridge was switched on → can't be bought.
  const legacy = await Listing.create({ seller: sellerPos._id, categoryId: category._id, status: 'published', stock: 5, priceCents: 1000, weightGrams: 100, title: name('Legacy unlinked'), publishedAt: new Date() });
  const buy = await request(app).post('/api/customer/orders').set('Authorization', `Bearer ${tokens.customer}`).send({
    addressId: addrCustomer, items: [{ listingId: legacy._id.toString(), qty: 1 }], idempotencyKey: idemKey(),
  });
  assert.notEqual(buy.status, 201);

  await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': false } });
  try {
    const showOff = await asPosOwner(request(app).post(`/api/seller/listings/${hidden._id}/show`)).send({});
    assert.equal(showOff.status, 200, 'bridge off: unchanged behaviour');
  } finally {
    await Seller.updateOne({ _id: sellerPos._id }, { $set: { 'posConnection.orderBridgeEnabled': true } });
    await Listing.deleteMany({ _id: { $in: [hidden._id, inReview._id, suspended._id, legacy._id] } });
  }
});

// ====================================================== admin settings

test('admin saves the orders key (encrypted, only last 4 shown, never echoed or audited) and can only switch the bridge on when it is safe', async () => {
  const seller = await Seller.create({
    name: 'Second POS Seller', legalName: 'S2', brNumber: 'BR-S2', status: 'active', slug: 'second-pos',
    posConnection: { enabled: true, baseUrl: POS_URL, encryptedKey: encrypt(FEED_KEY), keyLast4: FEED_KEY.slice(-4) },
  });
  const patch = (body) => asAdmin(request(app).patch(`/api/admin/sellers/${seller._id}/pos`)).send({ reason: 'Phase 1 launch', ...body });

  const noKey = await patch({ orderBridgeEnabled: true });
  assert.equal(noKey.status, 409);
  assert.match(noKey.body.message, /orders key/);

  const same = await patch({ integrationKey: 'same-key-for-both-0000001', ordersKey: 'same-key-for-both-0000001' });
  assert.equal(same.status, 400);

  const tooShort = await patch({ ordersKey: 'short' });
  assert.equal(tooShort.status, 400);

  const NEW_ORDERS_KEY = 'second-orders-key-abcdefgh-7777';
  const saved = await patch({ ordersKey: NEW_ORDERS_KEY });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.posConnection.ordersKeyLast4, '7777');
  assert.equal(saved.body.posConnection.orderBridgeEnabled, false);
  assert.equal(JSON.stringify(saved.body).includes(NEW_ORDERS_KEY), false);
  const stored = await Seller.findById(seller._id).select('+posConnection.encryptedOrdersKey').lean();
  assert.notEqual(stored.posConnection.encryptedOrdersKey, NEW_ORDERS_KEY);
  assert.equal(decrypt(stored.posConnection.encryptedOrdersKey), NEW_ORDERS_KEY);
  const audits = await AuditLog.find({ targetId: seller._id }).lean();
  assert.equal(JSON.stringify(audits).includes(NEW_ORDERS_KEY), false);

  const unlinked = await Listing.create({ seller: seller._id, categoryId: category._id, status: 'published', stock: 1, priceCents: 100, weightGrams: 1, title: name('Not linked'), sku: 'NL-1', publishedAt: new Date() });
  const blocked = await patch({ orderBridgeEnabled: true });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.unlinkedListings.length, 1);
  assert.equal(blocked.body.unlinkedListings[0].sku, 'NL-1');

  await Listing.updateOne({ _id: unlinked._id }, { $set: { status: 'hidden' } });
  const on = await patch({ orderBridgeEnabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.posConnection.orderBridgeEnabled, true);
  assert.ok(await AuditLog.findOne({ targetId: seller._id, summary: { $regex: 'turned the order bridge ON' } }));

  const off = await patch({ orderBridgeEnabled: false });
  assert.equal(off.status, 200, 'switching off is always allowed');
  assert.ok(await AuditLog.findOne({ targetId: seller._id, summary: { $regex: 'turned the order bridge OFF' } }));

  const sellerView = await asAdmin(request(app).get(`/api/admin/sellers/${seller._id}/pos`));
  assert.equal(sellerView.body.posConnection.ordersKeyLast4, '7777');
});

test('a platform_staff (not owner) cannot change the orders key or the switch', async () => {
  await createUser({ name: 'Staff', email: 'staff@bridge.test', platformRole: 'platform_staff' });
  const staffToken = (await loginFlow('staff@bridge.test')).accessToken;
  const res = await request(app).patch(`/api/admin/sellers/${sellerPos._id}/pos`).set('Authorization', `Bearer ${staffToken}`)
    .send({ orderBridgeEnabled: false, reason: 'x' });
  assert.equal(res.status, 403);
});

// ========================================================= sync cursor

test('sync fix: the next sync reads from this sync\'s START minus 2 minutes; "last synced" stays the finish time; sync is still GET-only', async () => {
  resetPosCalls();
  const t0 = Date.now();
  await sleep(5);
  const run = await runSync(sellerPos._id, 'manual');
  assert.equal(run.status, 'success');
  const s = await Seller.findById(sellerPos._id).lean();
  const cursor = s.posConnection.syncCursorAt.getTime();
  assert.ok(cursor <= t0 + 10 - 2 * 60e3 + 1000 && cursor >= t0 - 2 * 60e3, `cursor ${new Date(cursor).toISOString()} should be ~start − 2 min`);
  assert.ok(s.posConnection.lastSuccessfulSyncAt.getTime() >= cursor + 2 * 60e3 - 50, 'last synced = finish time');

  resetPosCalls();
  await runSync(sellerPos._id, 'manual');
  assert.equal(pos.calls.every((c) => c.method === 'GET'), true, 'the product sync never writes to the POS');
  // Check the real query string the next sync sends.
  const urls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { urls.push(url.toString()); return realFetch(url, opts); };
  try {
    await runSync(sellerPos._id, 'manual');
  } finally {
    global.fetch = realFetch;
  }
  const since = new URL(urls[0]).searchParams.get('updatedSince');
  const prev = await Seller.findById(sellerPos._id).lean();
  assert.ok(since, 'updatedSince sent');
  assert.ok(new Date(since).getTime() < prev.posConnection.lastSuccessfulSyncAt.getTime() - 60e3, 'asks from before the previous sync finished');
});
