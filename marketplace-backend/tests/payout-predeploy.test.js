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
  app, request, wipeDatabase, createUser, loginFlow, Seller, LedgerEntry, Payout, PayoutRun, mongoose,
} = require('./helpers');
const { approveRun, removeSellerFromRun, markPaid, markFailed } = require('../services/payoutRuns');
const { checkPayoutIntegrity } = require('../scripts/check-payout-integrity');

let ownerToken;
let internalSeller;
let bankSeller;
let week = 0;

async function freshStepUp() {
  const start = await request(app).post('/api/admin/step-up').set('Authorization', `Bearer ${ownerToken}`).send({ password: 'TestPass123!' });
  assert.equal(start.status, 200);
  const verify = await request(app).post('/api/admin/step-up/verify').set('Authorization', `Bearer ${ownerToken}`).send({ code: start.body.debugOtpCode });
  assert.equal(verify.status, 200);
}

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
  await createUser({ name: 'Owner', email: 'predeploy-owner@test.apexora', platformRole: 'platform_owner' });
  ownerToken = (await loginFlow('predeploy-owner@test.apexora')).accessToken;
  internalSeller = await Seller.create({ name: 'Internal Store', slug: 'internal-store', legalName: 'Internal Ltd', brNumber: 'BR-INT', status: 'active', settlementMode: 'internal' });
  bankSeller = await Seller.create({
    name: 'Bank Seller', slug: 'bank-seller', legalName: 'Bank Ltd', brNumber: 'BR-BANK', status: 'active',
    bankAccount: { bankName: 'QA Bank', branch: 'Colombo', accountName: 'Bank Seller', accountNumber: '9998884444', last4: '4444', status: 'verified' },
  });
});
after(async () => { await mongoose.disconnect(); });

test('approving an old-style draft run debits an internal seller once, not twice', async () => {
  const { run, payout } = await legacyDraftWithInternalSettlement();
  const approved = await approveRun(run._id, { approvedBy: null });
  assert.ok(approved);
  const debits = await LedgerEntry.find({ payout: payout._id, type: 'payout' }).lean();
  assert.equal(debits.length, 1, 'one settlement debit');
  assert.equal(debits[0].amountCents, -300000);
  assert.ok((await Payout.findById(payout._id).lean()).paidAt, 'settlement gets its paidAt');
  const report = await checkPayoutIntegrity();
  assert.deepEqual(report.duplicateSettlements, []);
});

test('excluding an internal seller from an old-style draft run is refused and changes nothing', async () => {
  const { run, payout, entryId } = await legacyDraftWithInternalSettlement();
  await assert.rejects(removeSellerFromRun(run._id, internalSeller._id), (err) => err.statusCode === 409);
  assert.ok(await Payout.exists({ _id: payout._id }), 'settlement record kept');
  const e = await LedgerEntry.findById(entryId).lean();
  assert.equal(e.status, 'paid');
  assert.equal(String(e.payout), String(payout._id));

  const res = await request(app).delete(`/api/admin/finance/payout-runs/${run._id}/sellers/${internalSeller._id}`).set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(res.status, 409);
  assert.deepEqual((await checkPayoutIntegrity()).paidWithoutPayout, []);
});

test('a payout in a draft run can\'t be marked paid or failed', async () => {
  const { payout } = await bankPayout({ status: 'draft' });
  await assert.rejects(markPaid(payout._id, { bankReference: 'QA-DRAFT' }), (err) => err.statusCode === 409);
  await assert.rejects(markFailed(payout._id, { reason: 'QA' }), (err) => err.statusCode === 409);
  assert.equal((await Payout.findById(payout._id).lean()).status, 'in_payout');
  assert.equal(await LedgerEntry.countDocuments({ payout: payout._id, type: { $in: ['payout', 'payout_reversal'] } }), 0);

  const res = await request(app).post(`/api/admin/finance/payouts/${payout._id}/mark-paid`).set('Authorization', `Bearer ${ownerToken}`).send({ bankReference: 'QA-DRAFT' });
  assert.equal(res.status, 409);
});

test('a payout that was already paid or failed can\'t be removed from a draft run', async () => {
  for (const status of ['paid', 'failed']) {
    const { run, payout } = await bankPayout({ status: 'draft' });
    await Payout.updateOne({ _id: payout._id }, { $set: { status } }); // as left by the old code's mark-paid/failed on a draft
    await assert.rejects(removeSellerFromRun(run._id, bankSeller._id), (err) => err.statusCode === 409);
    assert.ok(await Payout.exists({ _id: payout._id }), `${status} payout kept`);
    await Payout.deleteOne({ _id: payout._id });
  }
});

test('removing a seller from a run that was approved meanwhile is refused', async () => {
  const { run, payout } = await bankPayout({ status: 'approved' });
  await assert.rejects(removeSellerFromRun(run._id, bankSeller._id), (err) => err.statusCode === 409);
  assert.ok(await Payout.exists({ _id: payout._id }));
  await markFailed(payout._id, { reason: 'QA cleanup' });
});

test('the bank export refuses a payout whose total doesn\'t match its entries', async () => {
  // A payout made before the refund fix: a -10000 return refund was claimed but not counted.
  const { run, payout } = await bankPayout({ status: 'approved', entryAmounts: [50000, -10000], netCents: 50000 });
  await freshStepUp();
  const res = await request(app).get(`/api/admin/finance/payout-runs/${run._id}/export.csv`).set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(res.status, 409, res.text);
  assert.match(res.body.message, /Bank Seller/);

  // Mark it failed: entries go back to payable and the next run pays the right amount.
  await markFailed(payout._id, { reason: 'Total did not match its entries' });
  const ok = await request(app).get(`/api/admin/finance/payout-runs/${run._id}/export.csv`).set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(ok.status, 200);
});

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
