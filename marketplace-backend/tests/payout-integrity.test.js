// QA re-test follow-up — scripts/check-payout-integrity.js (read-only) finds
// paid entries without a payout, entries of deleted sellers, payout totals that
// don't match their entries, and an invalid payout hold.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  wipeDatabase, createUser, Seller, SellerMember, Listing, Category, LedgerEntry, Payout, PayoutRun, PlatformSettings, mongoose,
} = require('./helpers');
const { checkPayoutIntegrity } = require('../scripts/check-payout-integrity');

let category;
const name = (en) => ({ en, si: '', ta: '' });

async function sellerWithRecords(slug) {
  const seller = await Seller.create({ name: slug, slug, legalName: `${slug} Ltd`, brNumber: `BR-${slug}`, status: 'active' });
  const owner = await createUser({ name: `${slug} owner`, email: `${slug}@test.apexora` });
  await SellerMember.create({ user: owner._id, seller: seller._id, role: 'seller_owner' });
  await Listing.create({ seller: seller._id, categoryId: category._id, status: 'published', stock: 1, priceCents: 1000, weightGrams: 1, title: name(slug) });
  const run = await PayoutRun.create({ weekKey: `QA-${slug}`, periodStart: new Date(), periodEnd: new Date() });
  const [sale] = await LedgerEntry.create([{ seller: seller._id, type: 'adjustment', amountCents: 10000, status: 'payable', availableAt: new Date(), reason: 'QA' }]);
  const payout = await Payout.create({ payoutRun: run._id, seller: seller._id, status: 'paid', settlementMode: 'payout', netCents: 10000, adjustmentsCents: 10000, entries: [sale._id] });
  await LedgerEntry.updateOne({ _id: sale._id }, { $set: { status: 'paid', payout: payout._id } });
  return { seller, run, payout };
}

before(async () => {
  await wipeDatabase();
  category = await Category.create({ name: name('Parts'), slug: 'parts-integrity', depth: 0, active: true, returnPolicy: { returnable: true, windowDays: 7 } });
});
after(async () => { await mongoose.disconnect(); });

test('the integrity check finds each kind of problem, and reports none on clean data', async () => {
  await PlatformSettings.findByIdAndUpdate('platform-settings', { payoutHoldDays: 7 }, { upsert: true });
  let report = await checkPayoutIntegrity();
  assert.equal(report.ok, true, JSON.stringify(report));

  const { seller } = await sellerWithRecords('seller-check');
  const ghost = new mongoose.Types.ObjectId();
  const [paidNoPayout] = await LedgerEntry.create([{ seller: seller._id, type: 'adjustment', amountCents: 100, status: 'paid', availableAt: new Date(), reason: 'QA' }]);
  const [orphan] = await LedgerEntry.create([{ seller: ghost, type: 'adjustment', amountCents: 100, status: 'payable', availableAt: new Date(), reason: 'QA' }]);
  const bad = await Payout.findOne({ seller: seller._id });
  await Payout.updateOne({ _id: bad._id }, { $set: { netCents: 99999 } });
  await PlatformSettings.updateOne({ _id: 'platform-settings' }, { $set: { payoutHoldDays: 3 } });

  report = await checkPayoutIntegrity();
  assert.equal(report.ok, false);
  assert.deepEqual(report.paidWithoutPayout.map((x) => x.entry), [String(paidNoPayout._id)]);
  assert.deepEqual(report.orphanEntries.map((x) => x.entry), [String(orphan._id)]);
  assert.deepEqual(report.totalMismatches.map((x) => x.payout), [String(bad._id)]);
  assert.equal(report.payoutHold.value, 3);
  assert.equal(report.payoutHold.minimumDays, 7);
  assert.equal(report.payoutHold.valid, false);

  // read-only: nothing it reported was changed
  assert.ok(await LedgerEntry.exists({ _id: orphan._id }));
  assert.equal((await Payout.findById(bad._id).lean()).netCents, 99999);
});
