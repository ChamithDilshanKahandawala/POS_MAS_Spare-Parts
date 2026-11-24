// Pre-deploy review (2026-11-24) regressions for payout runs:
//   1. Draft runs created by the OLD code (before this release) already
//      settled internal sellers at creation time: entries 'paid' and a
//      'payout' ledger entry. Approving such a run must not debit the
//      seller a second time; excluding the seller must not leave paid
//      entries pointing at a deleted settlement.
//   2. Mark paid / mark failed only for a payout in an APPROVED run, and a
//      payout someone already acted on can't be removed from a draft.
//   3. The bank export refuses payouts whose total doesn't match their
//      ledger entries (payouts made before the refund fix).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  wipeDatabase, Seller, LedgerEntry, Payout, PayoutRun, mongoose,
} = require('./helpers');
const { checkPayoutIntegrity } = require('../scripts/check-payout-integrity');

let internalSeller;
let bankSeller;
let week = 0;

const entry = (seller, amountCents, extra = {}) => ({ seller, type: 'adjustment', amountCents, status: 'payable', availableAt: new Date(), reason: 'QA', ...extra });

// Exactly what the old generateDraftRun wrote for an internal seller.
async function legacyDraftWithInternalSettlement() {
  week += 1;
  const run = await PayoutRun.create({ weekKey: `LEGACY-${week}`, periodStart: new Date(), periodEnd: new Date(), status: 'draft' });
  const [e] = await LedgerEntry.create([entry(internalSeller._id, 300000)]);
  const payout = await Payout.create({
    payoutRun: run._id, seller: internalSeller._id, status: 'settled_internally', settlementMode: 'internal',
    adjustmentsCents: 300000, netCents: 300000, entries: [e._id],
  });
  await LedgerEntry.updateOne({ _id: e._id }, { $set: { status: 'paid', payout: payout._id } });
  await LedgerEntry.create([{ seller: internalSeller._id, type: 'payout', amountCents: -300000, payout: payout._id, status: 'paid', availableAt: new Date(), reason: 'Settled internally' }]);
  return { run, payout, entryId: e._id };
}

// A new-style bank payout: entries claimed (in_payout) and linked.
async function bankPayout({ status = 'draft', netCents, entryAmounts = [50000] } = {}) {
  week += 1;
  const run = await PayoutRun.create({ weekKey: `BANK-${week}`, periodStart: new Date(), periodEnd: new Date(), status });
  const entries = await LedgerEntry.create(entryAmounts.map((a) => entry(bankSeller._id, a)));
  const sum = entryAmounts.reduce((n, a) => n + a, 0);
  const payout = await Payout.create({
    payoutRun: run._id, seller: bankSeller._id, status: 'in_payout', settlementMode: 'payout',
    adjustmentsCents: sum, netCents: netCents ?? sum, entries: entries.map((x) => x._id),
    bankSnapshot: { bankName: 'QA Bank', branch: 'Colombo', accountName: 'Bank Seller', last4: '4444' },
  });
  await LedgerEntry.updateMany({ _id: { $in: entries.map((x) => x._id) } }, { $set: { status: 'in_payout', payout: payout._id } });
  return { run, payout };
}

before(async () => {
  await wipeDatabase();
  internalSeller = await Seller.create({ name: 'Internal Store', slug: 'internal-store', legalName: 'Internal Ltd', brNumber: 'BR-INT', status: 'active', settlementMode: 'internal' });
  bankSeller = await Seller.create({
    name: 'Bank Seller', slug: 'bank-seller', legalName: 'Bank Ltd', brNumber: 'BR-BANK', status: 'active',
    bankAccount: { bankName: 'QA Bank', branch: 'Colombo', accountName: 'Bank Seller', accountNumber: '9998884444', last4: '4444', status: 'verified' },
  });
});
after(async () => { await mongoose.disconnect(); });

test('the integrity check reports a settlement debited twice and a paid payout with no debit', async () => {
  const { payout } = await legacyDraftWithInternalSettlement();
  await LedgerEntry.create([{ seller: internalSeller._id, type: 'payout', amountCents: -300000, payout: payout._id, status: 'paid', availableAt: new Date(), reason: 'Settled internally' }]);
  const { payout: paidNoDebit } = await bankPayout({ status: 'approved' });
  await Payout.updateOne({ _id: paidNoDebit._id }, { $set: { status: 'paid' } });

  const report = await checkPayoutIntegrity();
  assert.equal(report.ok, false);
  const dup = report.duplicateSettlements.find((d) => d.payout === String(payout._id));
  assert.ok(dup, JSON.stringify(report.duplicateSettlements));
  assert.equal(dup.payoutEntries, 2);
  assert.equal(dup.extraDebitCents, -300000);
  assert.ok(report.duplicateSettlements.find((d) => d.payout === String(paidNoDebit._id) && d.payoutEntries === 0));
});
