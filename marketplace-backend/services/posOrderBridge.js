// Apexora order bridge — the marketplace side.
//
// THE ONE EXCEPTION to "the marketplace only reads from the POS". For a
// seller whose POS connection AND order bridge are switched on (Phase 1:
// Mudiyanse Auto Solutions only), this file — and only this file — sends
// the POS two kinds of WRITE request:
//   create: POST {baseUrl}/api/integration/orders        (new order)
//   cancel: POST {baseUrl}/api/integration/orders/:number/cancel
// using the seller's separate orders key (Seller.posConnection.
// encryptedOrdersKey, POS env INTEGRATION_ORDERS_KEY). Nothing else is ever
// sent: confirmed / packed / shipped / delivered stay in the console.
// services/posIntegration.js stays GET-only.
//
// Rules this file keeps:
// - One marketplace seller order = at most one POS web order. The POS
//   enforces it (unique idempotency_key "apexora:<order number>", so a
//   retried create answers "already created"); here, one PosOrderSync row
//   per (order, action), and a create is never retried once a cancel exists.
// - Failed sends retry with backoff; a refusal (400/404/409) or running out
//   of retries marks the job failed, notifies the seller owner and platform
//   owners once, and shows in Seller Orders / Admin → Orders with a Retry.
// - Stock: the marketplace keeps holding an order's units until a POS sync
//   that STARTED after the POS changed stock for that order has been read
//   (releaseHoldsAfterSync, called from runSync). The listing can show one
//   unit too few for a few minutes, never one too many.
// - Only the POS's invoice number and sale id are stored from its answers.
const SellerOrder = require('../models/SellerOrder');
const PosOrderSync = require('../models/PosOrderSync');
const Seller = require('../models/Seller');
const SellerMember = require('../models/SellerMember');
const Listing = require('../models/Listing');
const User = require('../models/User');
const { decrypt } = require('./encryption');
const { notify } = require('./notifications');
const { releaseActiveLines } = require('./stockReservation');
const logger = require('../utils/logger');

const BACKOFF_MS = [60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 60 * 60e3]; // then hourly
const HOURLY_MS = 60 * 60e3;
const MAX_ATTEMPTS = 28; // ≈ 24 hours of tries
const LOCK_MS = 2 * 60e3;
const FETCH_TIMEOUT_MS = 15e3;
const DEFER_MS = 30e3;
const NOT_FOUND_RECHECK_MS = 2 * 60e3;
const PAUSED_RECHECK_MS = 5 * 60e3;
const INTERVAL_MS = 30e3;
const BATCH = 25;

const REFUSED_STATUSES = new Set([400, 404, 409, 422]);

class BridgeSendError extends Error {
  constructor(message, { outcome = 'unknown', code = '', httpStatus = null } = {}) {
    super(message);
    this.outcome = outcome; // 'refused' | 'unknown'
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function isBridgeOn(seller) {
  return !!(seller?.posConnection?.enabled && seller.posConnection.orderBridgeEnabled);
}

function backoffFor(attempts) {
  return attempts <= BACKOFF_MS.length ? BACKOFF_MS[attempts - 1] : HOURLY_MS;
}

async function setOrderBridge(sellerOrderId, fields, { session } = {}) {
  const $set = {};
  for (const [k, v] of Object.entries(fields)) $set[`posBridge.${k}`] = v;
  await SellerOrder.updateOne({ _id: sellerOrderId }, { $set }, { session });
}

// ------------------------------------------------------------------ queueing

// Called inside the checkout transaction, right after the SellerOrder is
// created (services/orderCreation.js) — the job commits with the order or
// not at all. `seller` is the seller as loaded for checkout.
async function queueCreate(sellerOrder, seller, { session } = {}) {
  if (!isBridgeOn(seller)) return null;
  const [job] = await PosOrderSync.create([{
    sellerOrder: sellerOrder._id,
    seller: sellerOrder.seller,
    orderNumber: sellerOrder.orderNumber,
    action: 'create',
  }], { session });
  await setOrderBridge(sellerOrder._id, { enabled: true, state: 'queued', nextAttemptAt: job.nextAttemptAt }, { session });
  return job;
}

// Called by every cancel path (seller, customer, admin, auto-cancel) AFTER
// the order is saved as cancelled. Decides whether the marketplace hold can
// be released right away, and queues a POS cancel when the POS may already
// have the order. The caller releases the hold only when releaseNow is true.
async function onOrderCancelled(order) {
  if (!order.posBridge?.enabled) return { releaseNow: true };

  // Stop the create from (re)trying. Returns the job as it was BEFORE this
  // update, so we know what it had done.
  const closed = await PosOrderSync.findOneAndUpdate(
    { sellerOrder: order._id, action: 'create', status: { $in: ['pending', 'failed'] } },
    { $set: { status: 'closed', closedReason: 'Order cancelled before it reached the POS', lockedUntil: null } },
    { new: false }
  );

  if (closed) {
    const neverReachedPos = closed.attempts === 0 || closed.lastOutcome === 'refused';
    if (neverReachedPos) {
      await setOrderBridge(order._id, { state: 'not_sent', nextAttemptAt: null });
      return { releaseNow: true };
    }
    // A timed-out attempt may have created it — ask the POS to cancel; a
    // "not found" answer is re-checked once before being trusted.
  } else {
    const create = await PosOrderSync.findOne({ sellerOrder: order._id, action: 'create' }).lean();
    if (!create || create.status === 'closed') {
      // Recorded by hand in the POS (or never queued): the bridge can't
      // reach that sale, so this behaves like today's manual flow.
      return { releaseNow: true };
    }
    // 'sent' or 'sending' — the POS has it, or may in a moment.
  }

  await PosOrderSync.updateOne(
    { sellerOrder: order._id, action: 'cancel' },
    { $setOnInsert: { seller: order.seller, orderNumber: order.orderNumber, status: 'pending', nextAttemptAt: new Date() } },
    { upsert: true }
  );
  await setOrderBridge(order._id, { state: 'cancel_queued', attempts: 0, nextAttemptAt: new Date(), lastError: '', lastErrorCode: '' });
  kickWorker();
  return { releaseNow: false };
}

// --------------------------------------------------------------- sending

async function loadSellerWithKey(sellerId) {
  return Seller.findById(sellerId).select('+posConnection.encryptedOrdersKey').lean();
}

async function postToPos(seller, path, body) {
  const baseUrl = seller.posConnection?.baseUrl;
  if (!baseUrl) throw new BridgeSendError('No POS base URL configured', { code: 'not_configured' });
  if (!seller.posConnection.encryptedOrdersKey) throw new BridgeSendError('No POS orders key saved for this seller', { code: 'not_configured' });
  const key = decrypt(seller.posConnection.encryptedOrdersKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(new URL(path, baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Integration-Key': key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    throw new BridgeSendError(`Could not reach the POS: ${err.name === 'AbortError' ? 'timed out' : err.message}`, { code: 'unreachable' });
  } finally {
    clearTimeout(timer);
  }

  let json = {};
  try { json = await res.json(); } catch { /* non-JSON answer */ }
  if (res.ok) return { status: res.status, body: json };

  const message = `POS answered ${res.status}${json.message ? `: ${String(json.message).slice(0, 200)}` : ''}`;
  if (REFUSED_STATUSES.has(res.status)) {
    throw new BridgeSendError(message, { outcome: 'refused', code: json.code || `http_${res.status}`, httpStatus: res.status });
  }
  // 401 (wrong key), 429, 503 (key not set on the POS) and 5xx are
  // retried: they are fixed by someone else, not by changing the order.
  throw new BridgeSendError(message, { code: json.code || `http_${res.status}`, httpStatus: res.status });
}

function addressLine(a) {
  return [a.line1, a.line2, a.city, a.district].filter(Boolean).join(', ') + (a.landmark ? ` (${a.landmark})` : '');
}

async function buildCreateBody(order) {
  const listingIds = order.items.map((i) => i.listing);
  const listings = await Listing.find({ _id: { $in: listingIds } }).select('posProductId').lean();
  const posIdByListing = new Map(listings.map((l) => [String(l._id), l.posProductId]));

  const unlinked = order.items.filter((i) => !posIdByListing.get(String(i.listing)));
  if (unlinked.length) {
    throw new BridgeSendError(`Not linked to a POS product: ${unlinked.map((i) => i.sku || i.title?.en || String(i.listing)).join(', ')}`, { outcome: 'refused', code: 'not_linked' });
  }

  const customer = await User.findById(order.customer).select('name').lean();
  return {
    externalOrderNumber: order.orderNumber,
    customer: { name: (customer?.name || 'Apexora customer').slice(0, 100), phone: order.shippingAddress.phone || '' },
    shippingAddress: addressLine(order.shippingAddress).slice(0, 500),
    note: (order.customerNote || '').slice(0, 1000),
    paymentMethod: 'COD',
    codAmountCents: order.codAmountCents,
    items: order.items.map((i) => ({
      posProductId: posIdByListing.get(String(i.listing)),
      quantity: i.qty,
      unitPriceCents: i.unitPriceCents,
    })),
  };
}

// Puts a claimed job back without counting the attempt (waiting on
// something else, not a failure).
async function defer(job, ms, reason) {
  await PosOrderSync.updateOne({ _id: job._id }, {
    $set: { status: 'pending', lockedUntil: null, nextAttemptAt: new Date(Date.now() + ms), lastError: reason },
    $inc: { attempts: -1 },
  });
  return 'deferred';
}

async function notifyFailure(job, order, message) {
  const title = job.action === 'create'
    ? `Order ${job.orderNumber} could not be sent to the POS`
    : `Cancelling order ${job.orderNumber} in the POS failed`;
  const body = `${message}. Open the order to retry${job.action === 'create' ? ', or record it in the POS by hand and tick "Recorded in POS"' : ', or cancel it in the POS by hand'}.`;
  const owner = await SellerMember.findOne({ seller: job.seller, role: 'seller_owner', status: 'active' }).select('user').lean();
  const platformOwners = await User.find({ platformRole: 'platform_owner', isActive: true }).select('_id').lean();
  await Promise.all([
    ...(owner ? [notify({ userId: owner.user, type: 'pos.order_send_failed', title, body, link: '/seller/orders' })] : []),
    ...platformOwners.map((p) => notify({ userId: p._id, type: 'pos.order_send_failed', title, body, link: order ? `/admin/orders/${order._id}` : '/admin/orders' })),
  ]);
}

// A send that did not succeed: retry later, or give up.
async function recordFailure(job, order, err) {
  const now = new Date();
  const outOfTries = job.attempts >= MAX_ATTEMPTS;
  const giveUp = err.outcome === 'refused' || outOfTries;

  // A create must never be retried once the order has a cancel queued —
  // the cancel job takes it from here (and re-checks a "not found").
  if (job.action === 'create' && !giveUp) {
    const hasCancel = await PosOrderSync.exists({ sellerOrder: job.sellerOrder, action: 'cancel' });
    if (hasCancel) {
      await PosOrderSync.updateOne({ _id: job._id }, {
        $set: { status: 'closed', closedReason: 'Order cancelled while a send attempt was in progress', lockedUntil: null, lastOutcome: err.outcome, lastError: err.message.slice(0, 500), lastErrorCode: err.code },
      });
      return 'closed';
    }
  }

  await PosOrderSync.updateOne({ _id: job._id }, {
    $set: {
      status: giveUp ? 'failed' : 'pending',
      lockedUntil: null,
      nextAttemptAt: giveUp ? job.nextAttemptAt : new Date(now.getTime() + backoffFor(job.attempts)),
      lastOutcome: err.outcome,
      lastError: err.message.slice(0, 500),
      lastErrorCode: err.code || '',
      ...(giveUp ? { failedAt: now } : {}),
    },
  });
  await setOrderBridge(job.sellerOrder, {
    state: giveUp ? (job.action === 'create' ? 'failed' : 'cancel_failed') : (job.action === 'create' ? 'queued' : 'cancel_queued'),
    attempts: job.attempts,
    nextAttemptAt: giveUp ? null : new Date(now.getTime() + backoffFor(job.attempts)),
    lastError: err.message.slice(0, 500),
    lastErrorCode: err.code || '',
  });
  if (giveUp) {
    logger.error('pos order bridge: send failed', { orderNumber: job.orderNumber, action: job.action, code: err.code, error: err.message });
    await notifyFailure(job, order, err.message).catch((e) => logger.error('pos bridge notify failed', { error: e.message }));
    return 'failed';
  }
  return 'retry';
}

async function processCreate(job, seller, order) {
  let result;
  try {
    const body = await buildCreateBody(order);
    result = await postToPos(seller, '/api/integration/orders', body);
  } catch (err) {
    if (!(err instanceof BridgeSendError)) throw err;
    return recordFailure(job, order, err);
  }

  const now = new Date();
  const invoiceNumber = String(result.body.invoiceNumber || '');
  const saleId = String(result.body.saleId || '');
  await PosOrderSync.updateOne({ _id: job._id }, {
    $set: { status: 'sent', sentAt: now, lockedUntil: null, lastOutcome: 'ok', lastError: '', lastErrorCode: '', result: { invoiceNumber, saleId, notInPos: false } },
  });
  // The sale is now in the POS: mark it recorded (stops the "not yet
  // recorded in POS" reminder) and start waiting for a sync that has
  // read the POS's new stock before releasing the hold. The state only
  // moves to 'sent' if a cancel hasn't been queued meanwhile.
  await SellerOrder.updateOne({ _id: order._id }, {
    $set: {
      posRecorded: true,
      posRecordedAt: now,
      'posBridge.invoiceNumber': invoiceNumber,
      'posBridge.posSaleId': saleId,
      'posBridge.sentAt': now,
      'posBridge.attempts': job.attempts,
      'posBridge.nextAttemptAt': null,
      'posBridge.lastError': '',
      'posBridge.lastErrorCode': '',
      'posBridge.holdReleaseAfter': now,
      'posBridge.awaitingSyncRelease': true,
    },
  });
  await SellerOrder.updateOne({ _id: order._id, 'posBridge.state': { $in: ['queued', 'failed'] } }, { $set: { 'posBridge.state': 'sent' } });
  return 'sent';
}

async function processCancel(job, seller, order) {
  // Never overtake a create that is still in flight.
  const create = await PosOrderSync.findOne({ sellerOrder: job.sellerOrder, action: 'create' }).select('status lockedUntil').lean();
  if (create && (create.status === 'pending' || (create.status === 'sending' && create.lockedUntil > new Date()))) {
    return defer(job, DEFER_MS, 'Waiting for the create request to finish');
  }

  let result;
  try {
    result = await postToPos(seller, `/api/integration/orders/${encodeURIComponent(job.orderNumber)}/cancel`, {});
  } catch (err) {
    if (!(err instanceof BridgeSendError)) throw err;
    if (err.httpStatus === 404 && err.code === 'not_found') {
      if (job.notFoundChecks < 1) {
        await PosOrderSync.updateOne({ _id: job._id }, { $inc: { notFoundChecks: 1 } });
        return defer(job, NOT_FOUND_RECHECK_MS, 'The POS has no web order for this number yet — checking again shortly');
      }
      // Asked twice, minutes apart: the POS never had this order, so its
      // stock never changed — release the hold now.
      const now = new Date();
      await PosOrderSync.updateOne({ _id: job._id }, {
        $set: { status: 'sent', sentAt: now, lockedUntil: null, lastOutcome: 'ok', lastError: '', lastErrorCode: '', 'result.notInPos': true },
      });
      await setOrderBridge(order._id, { state: 'not_sent', nextAttemptAt: null, lastError: '', lastErrorCode: '' });
      const fresh = await SellerOrder.findById(order._id);
      await releaseActiveLines(fresh);
      return 'sent';
    }
    return recordFailure(job, order, err);
  }

  const now = new Date();
  await PosOrderSync.updateOne({ _id: job._id }, {
    $set: { status: 'sent', sentAt: now, lockedUntil: null, lastOutcome: 'ok', lastError: '', lastErrorCode: '', 'result.invoiceNumber': String(result.body.invoiceNumber || '') },
  });
  await setOrderBridge(order._id, {
    state: 'cancelled_in_pos', cancelledInPosAt: now, attempts: job.attempts, nextAttemptAt: null, lastError: '', lastErrorCode: '',
    // The POS just put stock back. Any hold still active waits for a sync
    // that has read that.
    holdReleaseAfter: now, awaitingSyncRelease: true,
  });
  return 'sent';
}

// `skip`: jobs already handled in this run — one run tries each job at
// most once, even if its next try is already due (e.g. a short deferral).
async function claimNext(now, skip = []) {
  return PosOrderSync.findOneAndUpdate(
    {
      _id: { $nin: skip },
      $or: [
        { status: 'pending', nextAttemptAt: { $lte: now } },
        { status: 'sending', lockedUntil: { $lt: now } },
      ],
    },
    { $set: { status: 'sending', lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, new: true }
  );
}

async function processJob(job) {
  const order = await SellerOrder.findById(job.sellerOrder);
  if (!order) {
    await PosOrderSync.updateOne({ _id: job._id }, { $set: { status: 'closed', closedReason: 'Seller order no longer exists', lockedUntil: null } });
    return 'closed';
  }
  const seller = await loadSellerWithKey(job.seller);
  if (!isBridgeOn(seller)) {
    // Switched off: pause (nothing is sent), don't fail.
    return defer(job, PAUSED_RECHECK_MS, 'The order bridge is switched off for this seller');
  }
  return job.action === 'create' ? processCreate(job, seller, order) : processCancel(job, seller, order);
}

async function processQueue({ now = new Date(), limit = BATCH } = {}) {
  const counts = { sent: 0, retry: 0, failed: 0, deferred: 0, closed: 0 };
  const seen = [];
  for (let i = 0; i < limit; i += 1) {
    const job = await claimNext(now, seen);
    if (!job) break;
    seen.push(job._id);
    let outcome;
    try {
      outcome = await processJob(job);
    } catch (err) {
      // A bug or a database hiccup, not a POS answer: retry later.
      logger.error('pos order bridge: job crashed', { orderNumber: job.orderNumber, action: job.action, error: err.message });
      outcome = await recordFailure(job, null, new BridgeSendError(`Internal error: ${err.message}`, { code: 'internal' }));
    }
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  return counts;
}

// ---------------------------------------------------- hold release (sync)

// Called by posIntegration.runSync after a SUCCESSFUL sync. Releases the
// holds of this seller's bridged orders whose last POS stock change
// happened before this sync started — the sync has read the POS's new
// stock, so the hold is no longer needed. Atomic per line; the flag is
// cleared only if no newer POS change arrived meanwhile.
async function releaseHoldsAfterSync(sellerId, syncStartedAt) {
  const due = await SellerOrder.find({
    seller: sellerId,
    'posBridge.awaitingSyncRelease': true,
    'posBridge.holdReleaseAfter': { $lt: syncStartedAt },
  });
  let released = 0;
  for (const order of due) {
    released += await releaseActiveLines(order);
    await SellerOrder.updateOne(
      { _id: order._id, 'posBridge.holdReleaseAfter': order.posBridge.holdReleaseAfter },
      { $set: { 'posBridge.awaitingSyncRelease': false } }
    );
  }
  return released;
}

// ---------------------------------------------------- publish guard

const UNLINKED_PUBLISH_MESSAGE = 'This store sends its orders to its POS automatically, so every live listing must be linked to a POS product. Use Import from POS to create it linked, or ask the platform team.';

// Agreed rule: while a seller's order bridge is on, a listing not linked to
// a POS product can't be published (or submitted for review, shown again,
// approved or reinstated as published). Returns the refusal message, or
// null when publishing is fine.
async function unlinkedPublishRefusal(listing, sellerDoc = null) {
  if (listing.posProductId) return null;
  const seller = sellerDoc || await Seller.findById(listing.seller).select('posConnection.enabled posConnection.orderBridgeEnabled').lean();
  return isBridgeOn(seller) ? UNLINKED_PUBLISH_MESSAGE : null;
}

// --------------------------------------------------- console actions

class BridgeActionError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// "Recorded in POS" for a bridged order: allowed only when sending has
// failed (or a pending create definitely hasn't reached the POS). Closing
// the job first means the bridge can never send this order as well.
async function closeCreateForManualRecord(order) {
  const job = await PosOrderSync.findOne({ sellerOrder: order._id, action: 'create' }).lean();
  if (!job) return;
  if (job.status === 'sent') throw new BridgeActionError(409, `Already sent to the POS automatically${job.result?.invoiceNumber ? ` (${job.result.invoiceNumber})` : ''}.`);
  if (job.status === 'sending') throw new BridgeActionError(409, 'This order is being sent to the POS right now. Try again in a minute.');
  if (job.status === 'closed') return;
  if (job.status === 'pending' && job.lastOutcome === 'unknown') {
    throw new BridgeActionError(409, 'A send attempt may already have reached the POS. Wait for the next try, or check the POS Web orders page for this order first.');
  }
  const closed = await PosOrderSync.findOneAndUpdate(
    { _id: job._id, status: { $in: ['pending', 'failed'] } },
    { $set: { status: 'closed', closedReason: 'Recorded in the POS by hand', lockedUntil: null } },
    { new: true }
  );
  if (!closed) throw new BridgeActionError(409, 'This order is being sent to the POS right now. Try again in a minute.');
  await setOrderBridge(order._id, { state: 'recorded_manually', nextAttemptAt: null });
}

// Retry button (seller owner/manager and platform staff): puts a failed
// job back in the queue with a fresh set of tries.
async function retryFailed(sellerOrderId) {
  const job = await PosOrderSync.findOneAndUpdate(
    { sellerOrder: sellerOrderId, status: 'failed' },
    { $set: { status: 'pending', attempts: 0, nextAttemptAt: new Date(), lockedUntil: null, failedAt: null, notFoundChecks: 0 } },
    { new: true, sort: { action: 1 } }
  );
  if (!job) throw new BridgeActionError(409, 'Nothing to retry: this order has no failed POS send.');
  await setOrderBridge(sellerOrderId, { state: job.action === 'create' ? 'queued' : 'cancel_queued', attempts: 0, nextAttemptAt: job.nextAttemptAt });
  kickWorker();
  return job;
}

async function jobsFor(sellerOrderId) {
  return PosOrderSync.find({ sellerOrder: sellerOrderId }).select('-__v').sort({ action: 1 }).lean();
}

// ------------------------------------------------------------ the job

let timer = null;
let running = false;
async function runOnce() {
  if (running) return;
  running = true;
  try {
    await processQueue();
  } catch (err) {
    logger.error('pos order bridge: run failed', { error: err.message });
  } finally {
    running = false;
  }
}

function kickWorker() {
  if (process.env.NODE_ENV === 'test') return;
  setTimeout(runOnce, 250).unref?.();
}

function startPosOrderBridgeJob() {
  if (timer) return;
  timer = setInterval(runOnce, INTERVAL_MS);
  timer.unref?.();
}

function stopPosOrderBridgeJob() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  isBridgeOn,
  unlinkedPublishRefusal,
  queueCreate,
  onOrderCancelled,
  processQueue,
  releaseHoldsAfterSync,
  closeCreateForManualRecord,
  retryFailed,
  jobsFor,
  kickWorker,
  startPosOrderBridgeJob,
  stopPosOrderBridgeJob,
  BridgeActionError,
  MAX_ATTEMPTS,
};
