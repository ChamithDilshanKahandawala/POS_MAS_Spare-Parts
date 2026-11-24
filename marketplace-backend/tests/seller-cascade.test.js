// QA re-test follow-up — the dev scripts (seed:dev, e2e seed/teardown) delete a
// seller together with every record that points at it, so no ledger entry is
// left behind for a seller that no longer exists.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  wipeDatabase, createUser, Seller, SellerMember, Listing, Category, LedgerEntry, Payout, PayoutRun, PlatformSettings, mongoose,
} = require('./helpers');
const { deleteSellersCascade, deleteOrphanedSellerRecords } = require('../scripts/lib/deleteSellersCascade');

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

test('deleting a seller in the dev scripts removes their ledger entries, payouts, empty runs, listings and memberships — and nothing of other sellers', async () => {
  const gone = await sellerWithRecords('seller-gone');
  const kept = await sellerWithRecords('seller-kept');

  const counts = await deleteSellersCascade([gone.seller._id]);
  assert.equal(counts.sellers, 1);
  assert.equal(await LedgerEntry.countDocuments({ seller: gone.seller._id }), 0);
  assert.equal(await Payout.countDocuments({ seller: gone.seller._id }), 0);
  assert.equal(await PayoutRun.countDocuments({ _id: gone.run._id }), 0, 'run left with no payouts is removed');
  assert.equal(await Listing.countDocuments({ seller: gone.seller._id }), 0);
  assert.equal(await SellerMember.countDocuments({ seller: gone.seller._id }), 0);

  assert.equal(await LedgerEntry.countDocuments({ seller: kept.seller._id }), 1, 'other sellers untouched');
  assert.equal(await Payout.countDocuments({ seller: kept.seller._id }), 1);
  assert.ok(await PayoutRun.exists({ _id: kept.run._id }));
});

test('records of an already-deleted seller are cleaned by the orphan sweep (what seed:dev runs)', async () => {
  const ghost = new mongoose.Types.ObjectId();
  await LedgerEntry.create({ seller: ghost, type: 'adjustment', amountCents: 500, status: 'payable', availableAt: new Date(), reason: 'QA' });
  await Listing.create({ seller: ghost, categoryId: category._id, status: 'draft', stock: 0, priceCents: 0, weightGrams: 1, title: name('ghost') });
  const { sellerIds } = await deleteOrphanedSellerRecords();
  assert.deepEqual(sellerIds, [String(ghost)]);
  assert.equal(await LedgerEntry.countDocuments({ seller: ghost }), 0);
  assert.equal(await Listing.countDocuments({ seller: ghost }), 0);
});
