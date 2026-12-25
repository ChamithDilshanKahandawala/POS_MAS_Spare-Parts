// Pre-deploy review — before fix 5de63f0 a failed delivery posting could leave
// a delivered order with no sale/commission entry (the seller is never paid
// for it). Production may already have such orders, so the read-only
// integrity check lists them (check 6) until an adjustment naming the order
// credits the seller exactly what the entries would have.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { wipeDatabase, Seller, SellerOrder, LedgerEntry, Category, PlatformSettings, mongoose } = require('./helpers');
const { checkPayoutIntegrity } = require('../scripts/check-payout-integrity');
const { postDeliveryLedgerEntries } = require('../services/ledger');

const name = (en) => ({ en, si: '', ta: '' });
let seller;

before(async () => {
  await wipeDatabase();
  await Category.create({ name: name('Parts'), slug: 'parts-unposted', depth: 0, active: true, returnPolicy: { returnable: true, windowDays: 7 } });
  await PlatformSettings.findByIdAndUpdate('platform-settings', { payoutHoldDays: 7 }, { upsert: true });
  seller = await Seller.create({ name: 'unposted', slug: 'unposted', legalName: 'Unposted Ltd', brNumber: 'BR-unposted', status: 'active' });
});
after(async () => { await mongoose.disconnect(); });

async function sellerOrder(orderNumber, status) {
  const _id = new mongoose.Types.ObjectId();
  await SellerOrder.collection.insertOne({
    _id, orderNumber, seller: seller._id, status, deliveredAt: status === 'delivered' ? new Date() : null,
    ledgerPostedAt: status === 'delivered' ? new Date() : null, // claimed by the old code, entries never written
    itemsTotalCents: 200000, items: [{ lineTotalCents: 200000, commissionRateBps: 1000 }],
  });
  return _id;
}

test('delivered orders without a sale entry are reported until corrected; posted and undelivered ones are not', async () => {
  const unposted = await sellerOrder('APX-0001-00001-1', 'delivered');
  const posted = await sellerOrder('APX-0001-00002-1', 'delivered');
  await SellerOrder.updateOne({ _id: posted }, { $set: { ledgerPostedAt: null } });
  await postDeliveryLedgerEntries(posted);
  await sellerOrder('APX-0001-00003-1', 'shipped');

  let report = await checkPayoutIntegrity();
  assert.deepEqual(report.unpostedDeliveries.map((o) => [o.orderNumber, o.expectedNetCents]), [['APX-0001-00001-1', 180000]]);
  assert.equal(report.ok, false);

  await LedgerEntry.create({ seller: seller._id, type: 'adjustment', amountCents: 100000, status: 'payable', reason: 'Correction: ledger entries missing for order APX-0001-00001-1 (part)' });
  report = await checkPayoutIntegrity();
  assert.equal(report.unpostedDeliveries.length, 1, 'a partial credit is not a correction');

  await LedgerEntry.create({ seller: seller._id, type: 'adjustment', amountCents: 80000, status: 'payable', reason: 'Correction: ledger entries missing for order APX-0001-00001-1 (rest)' });
  report = await checkPayoutIntegrity();
  assert.deepEqual(report.unpostedDeliveries, []);
  assert.deepEqual(report.correctedDeliveries.map((o) => [String(o.sellerOrder), o.correctedCents]), [[String(unposted), 180000]]);
  assert.equal(report.ok, true, JSON.stringify(report));
});
