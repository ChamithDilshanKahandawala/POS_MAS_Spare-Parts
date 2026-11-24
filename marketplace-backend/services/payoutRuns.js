const mongoose = require('mongoose');
const PayoutRun = require('../models/PayoutRun');
const Payout = require('../models/Payout');
const LedgerEntry = require('../models/LedgerEntry');
const Seller = require('../models/Seller');
const SellerMember = require('../models/SellerMember');
const { getPlatformSettings } = require('./platformSettings');
const { notify } = require('./notifications');
const { queueMessageSafely } = require('./messaging');
const logger = require('../utils/logger');

async function ownerUserId(sellerId) {
  const owner = await SellerMember.findOne({ seller: sellerId, role: 'seller_owner', status: 'active' }).select('user').lean();
  return owner?.user || null;
}

// Standard ISO-8601 week key ("2026-W04") — the periodEnd date's week,
// computed in UTC so this never depends on the server's local timezone.
// Used as PayoutRun's unique idempotency key (Part C.1/C.7): "generating
// the same week's run twice gives one run."
function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = (d.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  d.setUTCDate(d.getUTCDate() - dayNum + 3); // nearest Thursday decides the ISO year
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const firstThursdayDayNum = (firstThursday.getUTCDay() + 6) % 7;
  const weekNum = 1 + Math.round(((d - firstThursday) / 86400000 - 3 + firstThursdayDayNum) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`;
}

// Every write that moves ledger entries between payable / in_payout / paid
// goes through one transaction together with the payout record it points
// to (rule: an entry is only ever 'paid' alongside a payout/settlement
// record it is linked to).
async function inTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    session.endSession();
  }
}

// A payout action that isn't allowed in the run's or payout's current
// state — errorHandler turns statusCode into the HTTP status.
class PayoutConflict extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 409;
  }
}

// Draft runs created before this release settled internal sellers the
// moment the draft was created: their entries are already 'paid' and the
// settlement's 'payout' ledger entry already exists.
async function isLegacySettlement(payout, session) {
  if (payout.status !== 'settled_internally') return false;
  return !!(await LedgerEntry.exists({ payout: payout._id, type: 'payout' }).session(session));
}

// Mark paid / mark failed only once the owner has approved the run (the
// console only offers them then; the API now enforces it too).
async function assertRunApprovedFor(payoutId, session) {
  const payout = await Payout.findById(payoutId).select('payoutRun').session(session).lean();
  if (!payout) return false;
  if (!(await PayoutRun.exists({ _id: payout.payoutRun, status: 'approved' }).session(session))) {
    throw new PayoutConflict('Approve the payout run before marking its payouts paid or failed.');
  }
  return true;
}

function emptyTotals() {
  return { grossSalesCents: 0, commissionCents: 0, chargesCents: 0, adjustmentsCents: 0 };
}

// Every claimed entry must count toward the payout, or the payout's net
// differs from what its entries add up to (QA: refunded returns were
// claimed and marked paid without being deducted). Return entries count
// against the line they reverse; anything else lands in adjustments.
function addEntryToTotals(totals, entry) {
  if (entry.type === 'sale' || entry.type === 'return_refund') totals.grossSalesCents += entry.amountCents;
  else if (entry.type === 'commission' || entry.type === 'return_commission_reversal') totals.commissionCents += entry.amountCents;
  else if (entry.type === 'refused_parcel_charge' || entry.type === 'delivery_fee_seller' || entry.type === 'return_shipping') totals.chargesCents += entry.amountCents;
  else totals.adjustmentsCents += entry.amountCents;
  return totals;
}

// Milestone 7 Part C.1/C.2 — the weekly (or manually-triggered) draft
// generation. Everything below runs inside ONE transaction, same
// retry-on-transient-conflict shape as services/orderCreation.js's
// placeOrder: a second concurrent call for the SAME week either (a)
// loses the PayoutRun.weekKey unique-index race and its whole
// transaction — including any LedgerEntry claims it made — rolls back
// together, satisfying "no entry in two payouts" without any extra
// locking, or (b) hits a storage-level WriteConflict on a seller's
// contested LedgerEntry rows and retries from scratch.
async function generateDraftRun({ createdBy = null, now = new Date() } = {}) {
  const weekKey = isoWeekKey(now);

  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      const run = await attemptGenerate({ weekKey, createdBy, now, session });
      await session.commitTransaction();
      return run;
    } catch (err) {
      await session.abortTransaction().catch(() => {});
      if (err.code === 11000) {
        const existing = await PayoutRun.findOne({ weekKey }).lean();
        if (existing) return existing;
      }
      const isTransient = err.hasErrorLabel?.('TransientTransactionError') || err.errorLabelSet?.has?.('TransientTransactionError') || err.code === 112;
      if (isTransient && attempt < MAX_ATTEMPTS) continue;
      throw err;
    } finally {
      session.endSession();
    }
  }
  throw new Error('Could not generate payout run after repeated transient conflicts — please try again');
}

async function attemptGenerate({ weekKey, createdBy, now, session }) {
  const settings = await getPlatformSettings();
  const periodEnd = now;
  const periodStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  // Created FIRST and inside the same transaction as everything else —
  // if this throws (another request already won this week), nothing
  // below it ever gets a chance to claim a single ledger entry.
  const [run] = await PayoutRun.create([{ weekKey, periodStart, periodEnd, status: 'draft', createdBy }], { session });

  const eligibleSellerIds = await LedgerEntry.aggregate([
    { $match: { status: 'payable' } },
    { $group: { _id: '$seller', balance: { $sum: '$amountCents' } } },
    { $match: { balance: { $gte: settings.minimumPayoutCents } } },
  ]).session(session);

  for (const { _id: sellerId } of eligibleSellerIds) {
     
    const seller = await Seller.findById(sellerId).select('settlementMode bankAccount').session(session);
     
    const payableEntries = await LedgerEntry.find({ seller: sellerId, status: 'payable' }).session(session);

    // A seller that no longer exists can't be paid: leave its entries
    // payable (never deleted), record them on the run and keep going —
    // one orphaned entry must not stop every other seller's payout.
    if (!seller) {
      const ids = payableEntries.map((e) => e._id);
      run.skipped.push({ seller: sellerId, entries: ids, reason: 'seller_not_found' });
      logger.warn('payout run: skipped payable entries, seller not found', { weekKey, sellerId: String(sellerId), entryIds: ids.map(String) });
      continue;
    }

    const totals = payableEntries.reduce(addEntryToTotals, emptyTotals());
    const netCents = totals.grossSalesCents + totals.commissionCents + totals.chargesCents + totals.adjustmentsCents;
    const entryIds = payableEntries.map((e) => e._id);

    const isInternal = seller.settlementMode === 'internal';
    const bankVerified = seller.bankAccount?.status === 'verified';

    let status;
    if (isInternal) status = 'settled_internally';
    else if (!bankVerified) status = 'blocked';
    else status = 'in_payout';

     
    const [payout] = await Payout.create([{
      payoutRun: run._id,
      seller: sellerId,
      status,
      settlementMode: seller.settlementMode,
      ...totals,
      netCents,
      entries: status === 'blocked' ? [] : entryIds,
      bankSnapshot: isInternal || !bankVerified ? undefined : {
        bankName: seller.bankAccount.bankName,
        branch: seller.bankAccount.branch,
        accountName: seller.bankAccount.accountName,
        last4: seller.bankAccount.last4,
      },
    }], { session });

    if (status === 'blocked') continue; // entries stay exactly as 'payable' — nothing claimed

    // A draft never marks anything paid: real payouts AND internal
    // settlements only claim their entries here (in_payout, linked to the
    // payout). Internal settlements are settled when the run is approved
    // (approveRun); removing a seller from the draft releases the claim.
    //
    // Claim the entries. The filter re-checking
    // status:'payable' at write time is what actually prevents "an entry
    // in two payouts" under a genuine race on a DIFFERENT week's
    // transaction reading stale data; combined with transaction snapshot
    // isolation, two concurrent runs touching the same seller can't both
    // succeed in claiming the same entries.
     
    await LedgerEntry.updateMany(
      { _id: { $in: entryIds }, status: 'payable' },
      { $set: { status: 'in_payout', payout: payout._id } },
      { session }
    );
  }

  if (run.skipped.length) await run.save({ session });
  return run;
}

async function getRunReview(runId) {
  const run = await PayoutRun.findById(runId).lean();
  if (!run) return null;
  const payouts = await Payout.find({ payoutRun: runId })
    .populate('seller', 'name displayName settlementMode')
    .sort({ netCents: -1 })
    .lean();
  return { run, payouts };
}

// Part C.3 — "The owner can remove a seller from the run (entries go
// back to payable)." Only legal while the run is still 'draft' — once
// approved the run is locked (checked by the controller before this is
// even called, same as every other owner-only action's step-up check).
// Any settlement mode: every entry the payout claimed goes back to
// 'payable' and is unlinked, so the next run picks it up; the payout is
// removed in the same transaction. Only a payout nobody has acted on yet
// can be removed: one already paid or failed, or an internal settlement
// the old code already settled, keeps its record.
const REMOVABLE_STATUSES = ['in_payout', 'settled_internally', 'blocked'];

async function removeSellerFromRun(runId, sellerId) {
  return inTransaction(async (session) => {
    // Checked as a write inside the transaction, so an approval running at
    // the same moment conflicts with this instead of both succeeding.
    const stillDraft = await PayoutRun.updateOne({ _id: runId, status: 'draft' }, { $currentDate: { updatedAt: true } }, { session });
    if (!stillDraft.matchedCount) throw new PayoutConflict('This run is already approved and locked');
    const payout = await Payout.findOne({ payoutRun: runId, seller: sellerId }).session(session);
    if (!payout) return null;
    if (!REMOVABLE_STATUSES.includes(payout.status)) {
      throw new PayoutConflict(`This payout is already marked ${payout.status} and can't be removed from the run.`);
    }
    if (await isLegacySettlement(payout, session)) {
      throw new PayoutConflict('This internal settlement was already settled when the run was created (before the update). Approve the run instead of removing the seller.');
    }
    await LedgerEntry.updateMany(
      { payout: payout._id, status: 'in_payout' },
      { $set: { status: 'payable' }, $unset: { payout: '' } },
      { session }
    );
    await Payout.deleteOne({ _id: payout._id }, { session });
    return payout;
  });
}

// Locks the run. Internal settlements are settled here (no bank transfer):
// their claimed entries become 'paid' together with the 'payout' ledger
// entry and paidAt on the settlement record, in the same transaction.
async function approveRun(runId, { approvedBy }) {
  return inTransaction(async (session) => {
    const run = await PayoutRun.findOneAndUpdate(
      { _id: runId, status: 'draft' },
      { $set: { status: 'approved', approvedBy, approvedAt: new Date() } },
      { new: true, session }
    );
    if (!run) return null; // already approved (or missing) — controller turns that into a 409/404
    const internal = await Payout.find({ payoutRun: run._id, status: 'settled_internally' }).session(session);
    for (const p of internal) {
      // An old-style draft already wrote this settlement's debit: never write a second one.
      const legacy = await isLegacySettlement(p, session);
      await LedgerEntry.updateMany(
        { payout: p._id, status: 'in_payout' },
        { $set: { status: 'paid' } },
        { session }
      );
      if (!legacy) {
        await LedgerEntry.create([{
          seller: p.seller, type: 'payout', amountCents: -p.netCents, payout: p._id,
          status: 'paid', availableAt: run.approvedAt, reason: 'Settled internally',
        }], { session });
      }
      if (!p.paidAt) {
        p.paidAt = run.approvedAt;
        await p.save({ session });
      }
    }
    return run;
  });
}

// Part C.5 — the ONLY place a full bank account number is ever read for
// payout purposes; always fetched live from Seller (never from
// Payout.bankSnapshot, which only ever holds last4), and only for an
// approved run's still-in_payout (real, non-internal, non-blocked)
// payouts. Caller (controllers/adminPayoutController.js) gates this
// behind requireFreshStepUp and writes the audit entry — this function
// itself does neither, so it can't accidentally be called from
// somewhere that skips that.
async function buildBankExportRows(runId) {
  const payouts = await Payout.find({ payoutRun: runId, status: 'in_payout' })
    .populate({ path: 'seller', select: '+bankAccount.accountNumber name displayName' })
    .lean();
  return payouts.map((p) => ({
    seller: p.seller.displayName || p.seller.name,
    bankName: p.seller.bankAccount.bankName,
    branch: p.seller.bankAccount.branch,
    accountName: p.seller.bankAccount.accountName,
    accountNumber: p.seller.bankAccount.accountNumber,
    amountCents: p.netCents,
    reference: `Apexora payout ${String(p._id)}`,
  }));
}

// The run's bank-transfer payouts whose stored total isn't the sum of
// their ledger entries — payouts generated before the refunded-return fix
// claimed return entries without deducting them. Exporting one would
// transfer the wrong amount, so the export refuses until each is marked
// failed (its entries go back to payable and the next run recalculates).
async function payoutsNotMatchingEntries(runId) {
  const payouts = await Payout.find({ payoutRun: runId, status: 'in_payout' })
    .populate('seller', 'name displayName')
    .lean();
  const mismatched = [];
  for (const p of payouts) {
    const [row] = await LedgerEntry.aggregate([
      { $match: { _id: { $in: p.entries } } },
      { $group: { _id: null, sum: { $sum: '$amountCents' }, n: { $sum: 1 } } },
    ]);
    const sum = row?.sum || 0;
    if (sum !== p.netCents || (row?.n || 0) !== p.entries.length) {
      mismatched.push({ payoutId: p._id, seller: p.seller?.displayName || p.seller?.name || String(p.seller), netCents: p.netCents, entriesSumCents: sum });
    }
  }
  return mismatched;
}

// Part C.6 — success path. Entries -> 'paid', a 'payout' ledger entry
// records the actual debit, seller notified.
async function markPaid(payoutId, { bankReference, paidDate }) {
  const payout = await inTransaction(async (session) => {
    if (!(await assertRunApprovedFor(payoutId, session))) return null;
    const p = await Payout.findOneAndUpdate(
      { _id: payoutId, status: 'in_payout' },
      { $set: { status: 'paid', paidAt: paidDate || new Date(), paidReference: bankReference } },
      { new: true, session }
    );
    if (!p) return null;
    await LedgerEntry.updateMany(
      { payout: p._id, status: 'in_payout' },
      { $set: { status: 'paid' } },
      { session }
    );
    await LedgerEntry.create([{
      seller: p.seller, type: 'payout', amountCents: -p.netCents, payout: p._id,
      status: 'paid', availableAt: p.paidAt, reason: `Paid — ref ${bankReference}`,
    }], { session });
    return p;
  });
  if (!payout) return null;

  const ownerId = await ownerUserId(payout.seller);
  if (ownerId) {
    await notify({
      userId: ownerId,
      type: 'payout.paid',
      title: `Payout of Rs. ${(payout.netCents / 100).toFixed(2)} sent`,
      body: `Bank reference: ${bankReference}`,
      link: '/seller/finance',
    });
    await queueMessageSafely({ userId: ownerId, template: 'payout.paid', vars: { amount: (payout.netCents / 100).toFixed(2), reference: bankReference } });
  }
  return payout;
}

// Part C.6 — failure path. The attempted transfer never landed, so the
// earmarked entries go back to 'payable' (free to be swept into the
// NEXT run) and a 'payout_reversal' entry records that this attempt
// didn't go through.
async function markFailed(payoutId, { reason }) {
  const payout = await inTransaction(async (session) => {
    if (!(await assertRunApprovedFor(payoutId, session))) return null;
    const p = await Payout.findOneAndUpdate(
      { _id: payoutId, status: 'in_payout' },
      { $set: { status: 'failed', failedAt: new Date(), failedReason: reason } },
      { new: true, session }
    );
    if (!p) return null;
    await LedgerEntry.updateMany(
      { payout: p._id, status: 'in_payout' },
      { $set: { status: 'payable' }, $unset: { payout: '' } },
      { session }
    );
    await LedgerEntry.create([{
      seller: p.seller, type: 'payout_reversal', amountCents: p.netCents, payout: p._id,
      status: 'paid', availableAt: new Date(), reason: `Payout failed: ${reason}`,
    }], { session });
    return p;
  });
  if (!payout) return null;

  const ownerId = await ownerUserId(payout.seller);
  if (ownerId) {
    await notify({
      userId: ownerId,
      type: 'payout.failed',
      title: `A payout of Rs. ${(payout.netCents / 100).toFixed(2)} failed`,
      body: reason,
      link: '/seller/finance',
    });
    await queueMessageSafely({ userId: ownerId, template: 'payout.failed', vars: { amount: (payout.netCents / 100).toFixed(2), reason } });
  }
  return payout;
}

// Part C.1 — "Weekly on platform setting payoutDayOfWeek, a job creates
// a DRAFT payout run." Checked once a day (same shape as every other
// scheduled job in this project — see orderAutoCancel.js/
// posRecordedReminder.js for why none of these use a real cron
// dependency); on a day that isn't the configured one this is a no-op.
// Safe to fire more than once on the matching day (a restart, say) —
// generateDraftRun()'s own weekKey uniqueness makes a second call that
// same week a harmless no-op that returns the already-existing run.
const JOB_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let jobTimer = null;

async function checkAndGenerateWeeklyRun() {
  const settings = await getPlatformSettings();
  if (new Date().getDay() !== settings.payoutDayOfWeek) return;
  const run = await generateDraftRun();
  console.log(`[payoutRuns] weekly job: draft run ${run.weekKey} ready`);
}

function startPayoutRunJob() {
  if (jobTimer) return;
  jobTimer = setInterval(() => {
    checkAndGenerateWeeklyRun().catch((err) => {
      console.error('[payoutRuns] weekly job failed:', err.message);
      require('./opsAlerts').reportJobFailure('payout-run', err);
    });
  }, JOB_CHECK_INTERVAL_MS);
  jobTimer.unref?.();
}

function stopPayoutRunJob() {
  if (jobTimer) clearInterval(jobTimer);
  jobTimer = null;
}

module.exports = {
  isoWeekKey, generateDraftRun, getRunReview, removeSellerFromRun,
  approveRun, buildBankExportRows, payoutsNotMatchingEntries, markPaid, markFailed, PayoutConflict,
  startPayoutRunJob, stopPayoutRunJob, checkAndGenerateWeeklyRun,
};
