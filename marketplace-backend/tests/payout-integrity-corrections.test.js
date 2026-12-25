// Pre-deploy review — the integrity check must stop reporting a problem once
// it has been handled the way scripts/README-integrity.md says, or it fails
// forever and invites a second deduction:
//   - a pre-fix payout marked failed moved no money (its entries went back
//     to payable), so its old total is no longer a problem;
//   - an overpaid (paid) payout, or a settlement debited twice, stays a
//     problem until an adjustment naming the payout id corrects exactly the
//     difference; then it is listed as corrected and no longer fails.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  wipeDatabase, Seller, Category, LedgerEntry, Payout, PayoutRun, PlatformSettings, mongoose,
} = require('./helpers');
const { checkPayoutIntegrity } = require('../scripts/check-payout-integrity');

const name = (en) => ({ en, si: '', ta: '' });
let seller;
let run;

before(async () => {
  await wipeDatabase();
  await Category.create({ name: name('Parts'), slug: 'parts-corrections', depth: 0, active: true, returnPolicy: { returnable: true, windowDays: 7 } });
  await PlatformSettings.findByIdAndUpdate('platform-settings', { payoutHoldDays: 7 }, { upsert: true });
  seller = await Seller.create({ name: 'corr', slug: 'corr', legalName: 'Corr Ltd', brNumber: 'BR-corr', status: 'active' });
  run = await PayoutRun.create({ weekKey: 'QA-corr', periodStart: new Date(), periodEnd: new Date(), status: 'approved' });
});
after(async () => { await mongoose.disconnect(); });

// A payout made by the old code: it claimed a sale and a refunded return but
// only counted the sale, so netCents is 45,000 more than its entries.
async function preFixPayout(status) {
  const entries = await LedgerEntry.create([
    { seller: seller._id, type: 'sale', amountCents: 250000, status: 'paid' },
    { seller: seller._id, type: 'return_refund', amountCents: -50000, status: 'paid' },
    { seller: seller._id, type: 'return_commission_reversal', amountCents: 5000, status: 'paid' },
  ]);
  const payout = await Payout.create({ payoutRun: run._id, seller: seller._id, status, settlementMode: 'payout', grossSalesCents: 250000, netCents: 250000, entries: entries.map((e) => e._id) });
  await LedgerEntry.updateMany({ _id: { $in: entries.map((e) => e._id) } }, { $set: { payout: payout._id } });
  return payout;
}

const adjust = (amountCents, reason) => LedgerEntry.create({ seller: seller._id, type: 'adjustment', amountCents, status: 'payable', reason });

test('a pre-fix payout marked failed is not reported (no money moved; its entries were released)', async () => {
  const failed = await preFixPayout('failed');
  await LedgerEntry.updateMany({ payout: failed._id }, { $set: { status: 'payable' }, $unset: { payout: '' } });
  await LedgerEntry.create({ seller: seller._id, type: 'payout_reversal', amountCents: failed.netCents, payout: failed._id, status: 'paid' });

  const report = await checkPayoutIntegrity();
  assert.deepEqual(report.totalMismatches, [], JSON.stringify(report.totalMismatches));
  assert.equal(report.ok, true, JSON.stringify(report));
  await LedgerEntry.deleteMany({});
  await Payout.deleteMany({});
});

test('an overpaid payout is reported until an adjustment naming it corrects exactly the overpayment', async () => {
  const paid = await preFixPayout('paid');
  await LedgerEntry.create({ seller: seller._id, type: 'payout', amountCents: -paid.netCents, payout: paid._id, status: 'paid' });

  let report = await checkPayoutIntegrity();
  assert.deepEqual(report.totalMismatches.map((m) => m.payout), [String(paid._id)]);
  assert.equal(report.ok, false);

  // A wrong amount, or an adjustment that doesn't name the payout, doesn't count.
  await adjust(-40000, `Correction: return refund not deducted in payout ${paid._id}`);
  await adjust(-5000, 'Correction: return refund not deducted');
  report = await checkPayoutIntegrity();
  assert.deepEqual(report.totalMismatches.map((m) => m.payout), [String(paid._id)]);

  await adjust(-5000, `Correction (rest) for payout ${paid._id}`);
  report = await checkPayoutIntegrity();
  assert.deepEqual(report.totalMismatches, []);
  assert.deepEqual(report.correctedMismatches.map((m) => [m.payout, m.correctedCents]), [[String(paid._id), -45000]]);
  assert.equal(report.ok, true, JSON.stringify(report));
  await LedgerEntry.deleteMany({});
  await Payout.deleteMany({});
});

test('a settlement debited twice is reported until an adjustment naming it refunds the extra debit', async () => {
  const [credit] = await LedgerEntry.create([{ seller: seller._id, type: 'adjustment', amountCents: 300000, status: 'paid' }]);
  const settlement = await Payout.create({ payoutRun: run._id, seller: seller._id, status: 'settled_internally', settlementMode: 'internal', adjustmentsCents: 300000, netCents: 300000, entries: [credit._id] });
  await LedgerEntry.updateOne({ _id: credit._id }, { $set: { payout: settlement._id } });
  await LedgerEntry.create([
    { seller: seller._id, type: 'payout', amountCents: -300000, payout: settlement._id, status: 'paid' },
    { seller: seller._id, type: 'payout', amountCents: -300000, payout: settlement._id, status: 'paid' },
  ]);

  let report = await checkPayoutIntegrity();
  assert.deepEqual(report.duplicateSettlements.map((d) => d.payout), [String(settlement._id)]);
  assert.equal(report.ok, false);

  await adjust(300000, `Correction: settlement ${settlement._id} debited twice`);
  report = await checkPayoutIntegrity();
  assert.deepEqual(report.duplicateSettlements, []);
  assert.deepEqual(report.correctedDebits.map((d) => [d.payout, d.correctedCents]), [[String(settlement._id), 300000]]);
  assert.equal(report.ok, true, JSON.stringify(report));
});
