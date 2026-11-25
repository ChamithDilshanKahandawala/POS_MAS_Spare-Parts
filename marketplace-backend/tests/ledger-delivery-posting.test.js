// Pre-deploy review (seen live in dev: a "deliver" returned 500 with
// "Given transaction number N … does not match any in-progress
// transactions"). postDeliveryLedgerEntries saved the sale and commission
// entries IN PARALLEL inside one transaction, which MongoDB doesn't
// support, and it claimed the order (ledgerPostedAt) BEFORE the
// transaction. A failed transaction then left the order delivered with no
// sale or commission entry, never retried: the seller was never paid.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { wipeDatabase, Seller, SellerOrder, LedgerEntry, PlatformSettings, mongoose } = require('./helpers');
const { postDeliveryLedgerEntries } = require('../services/ledger');

let seller;

before(async () => {
  await wipeDatabase();
  await PlatformSettings.findByIdAndUpdate('platform-settings', { payoutHoldDays: 7 }, { upsert: true });
  seller = await Seller.create({ name: 'posting', slug: 'posting', legalName: 'Posting Ltd', brNumber: 'BR-posting', status: 'active' });
});
after(async () => { await mongoose.disconnect(); });

// Just the fields the posting reads (the real flow is covered by milestone7-finance).
async function deliveredOrder() {
  const _id = new mongoose.Types.ObjectId();
  await SellerOrder.collection.insertOne({
    _id, orderNumber: `POST-${_id}`, seller: seller._id, status: 'delivered', deliveredAt: new Date(), ledgerPostedAt: null,
    itemsTotalCents: 200000, items: [{ lineTotalCents: 200000, commissionRateBps: 1000 }],
  });
  return _id;
}

test('the sale and commission entries are written one at a time inside the transaction', async () => {
  const original = LedgerEntry.collection.insertOne;
  let inFlight = 0; let maxInFlight = 0;
  LedgerEntry.collection.insertOne = async function patched(...args) {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 25));
      return await original.apply(this, args);
    } finally { inFlight -= 1; }
  };
  try {
    const id = await deliveredOrder();
    await postDeliveryLedgerEntries(id);
    assert.equal(await LedgerEntry.countDocuments({ sellerOrder: id }), 2);
  } finally {
    LedgerEntry.collection.insertOne = original;
  }
  assert.equal(maxInFlight, 1, 'parallel writes inside one transaction');
});

test('a failed posting leaves the order unclaimed, so posting again creates the entries', async () => {
  const id = await deliveredOrder();
  const original = LedgerEntry.create;
  LedgerEntry.create = async () => { throw Object.assign(new Error('simulated failure'), { code: 999 }); };
  try {
    await assert.rejects(postDeliveryLedgerEntries(id), /simulated failure/);
  } finally {
    LedgerEntry.create = original;
  }
  assert.equal((await SellerOrder.findById(id).lean()).ledgerPostedAt, null, 'claim must roll back with the failed transaction');
  assert.equal(await LedgerEntry.countDocuments({ sellerOrder: id }), 0);

  await postDeliveryLedgerEntries(id);
  const types = (await LedgerEntry.find({ sellerOrder: id }).lean()).map((e) => [e.type, e.amountCents]).sort();
  assert.deepEqual(types, [['commission', -20000], ['sale', 200000]]);
  assert.ok((await SellerOrder.findById(id).lean()).ledgerPostedAt);

  // Still exactly once.
  await Promise.all([postDeliveryLedgerEntries(id), postDeliveryLedgerEntries(id)]);
  assert.equal(await LedgerEntry.countDocuments({ sellerOrder: id }), 2);
});
