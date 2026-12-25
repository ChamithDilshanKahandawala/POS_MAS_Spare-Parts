// READ-ONLY payout / ledger integrity check. Changes nothing: it only runs
// find/aggregate queries, and connects with autoIndex/autoCreate off so not
// even an index or collection is created.
//
// Uses the same environment as the API server (NODE_ENV picks
// .env.<NODE_ENV>, then .env; MONGO_URI from the environment wins) and
// prints the database it is connected to before checking anything.
//
//   Dev:         node scripts/check-payout-integrity.js
//   Production:  NODE_ENV=production MONGO_URI='<production uri>' node scripts/check-payout-integrity.js
//
// Reports:
//   1. ledger entries marked paid with no payout/settlement record
//   2. ledger entries whose seller no longer exists
//   3. payouts whose stored net total differs from the sum of their linked entries
//      (failed payouts aren't checked: no money moved)
//   4. the payout hold setting: current value and whether it is valid
//   5. payouts debited more than once (more than one 'payout' ledger entry —
//      e.g. an old-style draft run approved by code without the fix) and
//      paid payouts with no 'payout' ledger entry at all
//   6. delivered seller orders with no 'sale' ledger entry (never paid)
// A 3, 5 or 6 problem that an owner adjustment naming the payout id (or, for
// 6, the order number) has already corrected exactly is listed as corrected
// and doesn't count as a problem.
// Exit code 0 = no problems, 1 = problems found, 2 = could not run.
const path = require('path');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

const ROOT = path.resolve(__dirname, '..');

async function checkPayoutIntegrity() {
  const LedgerEntry = require('../models/LedgerEntry');
  const Payout = require('../models/Payout');
  const Seller = require('../models/Seller');
  const PlatformSettings = require('../models/PlatformSettings');
  const { getLongestActiveReturnWindowDays } = require('../services/categoryRules');

  // 1. paid without a payout/settlement record
  const paid = await LedgerEntry.find({ status: 'paid' }).select('_id seller type amountCents payout').lean();
  const payoutIds = [...new Set(paid.filter((e) => e.payout).map((e) => String(e.payout)))];
  const existingPayouts = new Set((await Payout.find({ _id: { $in: payoutIds } }).select('_id').lean()).map((p) => String(p._id)));
  const paidWithoutPayout = paid.filter((e) => !e.payout || !existingPayouts.has(String(e.payout)));

  // 2. entries whose seller no longer exists
  const sellerIds = (await LedgerEntry.distinct('seller')).map(String);
  const existingSellers = new Set((await Seller.find({ _id: { $in: sellerIds } }).select('_id').lean()).map((s) => String(s._id)));
  const missingSellers = sellerIds.filter((id) => !existingSellers.has(id));
  const orphanEntries = missingSellers.length
    ? await LedgerEntry.find({ seller: { $in: missingSellers } }).select('_id seller type status amountCents').lean()
    : [];

  // Corrections already made (README-integrity.md): owner adjustments whose
  // reason names the payout id, summed per seller + payout.
  const corrections = new Map();
  const adjustments = await LedgerEntry.find({ type: 'adjustment', reason: { $regex: '[0-9a-fA-F]{24}' } }).select('seller amountCents reason').lean();
  for (const a of adjustments) {
    for (const id of new Set((a.reason.match(/[0-9a-fA-F]{24}/g) || []).map((s) => s.toLowerCase()))) {
      const key = `${a.seller}:${id}`;
      corrections.set(key, (corrections.get(key) || 0) + a.amountCents);
    }
  }
  const correctedBy = (seller, payoutId) => corrections.get(`${seller}:${String(payoutId).toLowerCase()}`) || 0;

  // 3. payout totals vs their linked entries. Not checked: blocked payouts
  // (claim no entries, by design) and failed ones (no money moved; their
  // entries went back to payable and a later run paid them). A paid or
  // internally settled one counts as corrected once its adjustments equal
  // the difference; one still waiting (in_payout) must be marked failed.
  const payouts = await Payout.find({ status: { $nin: ['blocked', 'failed'] } }).select('_id seller status netCents entries').lean();
  const totalMismatches = [];
  const correctedMismatches = [];
  for (const p of payouts) {
    const entries = await LedgerEntry.find({ _id: { $in: p.entries } }).select('amountCents').lean();
    const sum = entries.reduce((n, e) => n + e.amountCents, 0);
    if (sum !== p.netCents || entries.length !== p.entries.length) {
      const row = { payout: String(p._id), seller: String(p.seller), status: p.status, netCents: p.netCents, linkedSumCents: sum, linkedEntries: entries.length, listedEntries: p.entries.length };
      const correctedCents = correctedBy(p.seller, p._id);
      const settled = p.status === 'paid' || p.status === 'settled_internally';
      if (settled && entries.length === p.entries.length && correctedCents === sum - p.netCents) correctedMismatches.push({ ...row, correctedCents });
      else totalMismatches.push(correctedCents ? { ...row, correctedCents, correctionNeededCents: sum - p.netCents } : row);
    }
  }

  // 5. one settlement debit per payout: a 'paid' payout (and an internal
  // settlement once its run is approved) has exactly one 'payout' entry
  const debitRows = await LedgerEntry.aggregate([
    { $match: { type: 'payout' } },
    { $group: { _id: '$payout', n: { $sum: 1 }, sumCents: { $sum: '$amountCents' } } },
  ]);
  const debitsByPayout = new Map(debitRows.map((r) => [String(r._id), r]));
  const debitProblems = [];
  for (const r of debitRows) {
    if (r._id && r.n > 1) {
      const p = await Payout.findById(r._id).select('seller status netCents').lean();
      debitProblems.push({ payout: String(r._id), seller: p ? String(p.seller) : null, status: p?.status || 'missing', netCents: p?.netCents ?? null, payoutEntries: r.n, debitedCents: r.sumCents, extraDebitCents: p ? r.sumCents + p.netCents : null });
    }
  }
  const paidPayouts = await Payout.find({ status: 'paid' }).select('_id seller status netCents').lean();
  for (const p of paidPayouts) {
    if (!debitsByPayout.has(String(p._id))) {
      debitProblems.push({ payout: String(p._id), seller: String(p.seller), status: p.status, netCents: p.netCents, payoutEntries: 0, debitedCents: 0, extraDebitCents: p.netCents });
    }
  }
  // Corrected once adjustments naming the payout cancel the extra (or missing) debit exactly.
  const duplicateSettlements = [];
  const correctedDebits = [];
  for (const row of debitProblems) {
    const correctedCents = row.seller ? correctedBy(row.seller, row.payout) : 0;
    if (row.extraDebitCents !== null && correctedCents === -row.extraDebitCents) correctedDebits.push({ ...row, correctedCents });
    else duplicateSettlements.push(correctedCents ? { ...row, correctedCents, correctionNeededCents: row.extraDebitCents === null ? null : -row.extraDebitCents } : row);
  }

  // 6. delivered seller orders with no 'sale' ledger entry: the seller is
  // never paid for them (before 5de63f0 a failed delivery posting left the
  // order claimed with no entries). Corrected once owner adjustments whose
  // reason names the order number (or id) credit exactly sale − commission.
  const SellerOrder = require('../models/SellerOrder');
  const unpostedRows = await SellerOrder.aggregate([
    { $match: { status: 'delivered' } },
    { $lookup: { from: LedgerEntry.collection.name, let: { so: '$_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$sellerOrder', '$$so'] }, { $eq: ['$type', 'sale'] }] } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: 'sale' } },
    { $match: { sale: { $size: 0 } } },
    { $project: { orderNumber: 1, seller: 1, deliveredAt: 1, ledgerPostedAt: 1, itemsTotalCents: 1, items: { lineTotalCents: 1, commissionRateBps: 1 } } },
  ]);
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unpostedSellers = [...new Set(unpostedRows.map((o) => String(o.seller)))];
  const sellerAdjustments = unpostedSellers.length
    ? await LedgerEntry.find({ type: 'adjustment', seller: { $in: unpostedSellers } }).select('seller amountCents reason').lean()
    : [];
  const unpostedDeliveries = [];
  const correctedDeliveries = [];
  for (const o of unpostedRows) {
    const commissionCents = Math.round((o.items || []).reduce((n, i) => n + ((i.lineTotalCents || 0) * (i.commissionRateBps || 0)) / 10000, 0));
    const expectedNetCents = (o.itemsTotalCents || 0) - commissionCents;
    const names = [o.orderNumber, String(o._id)].filter(Boolean).map((s) => new RegExp(`(^|[^\\w-])${escapeRe(s)}($|[^\\w-])`, 'i'));
    const correctedCents = sellerAdjustments
      .filter((a) => String(a.seller) === String(o.seller) && names.some((re) => re.test(a.reason || '')))
      .reduce((n, a) => n + a.amountCents, 0);
    const row = { sellerOrder: String(o._id), orderNumber: o.orderNumber, seller: String(o.seller), deliveredAt: o.deliveredAt, ledgerPostedAt: o.ledgerPostedAt, expectedNetCents };
    if (correctedCents === expectedNetCents && expectedNetCents !== 0) correctedDeliveries.push({ ...row, correctedCents });
    else unpostedDeliveries.push(correctedCents ? { ...row, correctedCents } : row);
  }

  // 4. payout hold (read straight from the document: getPlatformSettings() could create it)
  const stored = await PlatformSettings.findById('platform-settings').select('payoutHoldDays').lean();
  const holdDays = stored && typeof stored.payoutHoldDays === 'number' ? stored.payoutHoldDays : 3; // schema default
  const { maxWindowDays, category } = await getLongestActiveReturnWindowDays();
  const isProduction = process.env.NODE_ENV === 'production';
  let holdValid = true; let holdNote = '';
  if (holdDays === 0) { holdValid = !isProduction; holdNote = isProduction ? '0 is not allowed outside development/test' : '0 (development/test only)'; }
  else if (holdDays < maxWindowDays) { holdValid = false; holdNote = `below the longest active return window (${maxWindowDays} days, "${category?.name?.en || 'a category'}") — Admin → Settings saves will be refused until it is raised`; }
  const payoutHold = { value: holdDays, stored: !!stored, minimumDays: maxWindowDays, valid: holdValid, note: holdNote };

  return {
    paidWithoutPayout: paidWithoutPayout.map((e) => ({ entry: String(e._id), seller: String(e.seller), type: e.type, amountCents: e.amountCents, payout: e.payout ? String(e.payout) : null })),
    orphanEntries: orphanEntries.map((e) => ({ entry: String(e._id), seller: String(e.seller), type: e.type, status: e.status, amountCents: e.amountCents })),
    totalMismatches,
    correctedMismatches,
    duplicateSettlements,
    correctedDebits,
    payoutHold,
    unpostedDeliveries,
    correctedDeliveries,
    ok: !paidWithoutPayout.length && !orphanEntries.length && !totalMismatches.length && !duplicateSettlements.length && holdValid && !unpostedDeliveries.length,
  };
}

function printReport(r) {
  const section = (title, rows) => {
    console.log(`\n${rows.length ? '❌' : '✅'} ${title}: ${rows.length}`);
    rows.slice(0, 50).forEach((row) => console.log(`   ${JSON.stringify(row)}`));
    if (rows.length > 50) console.log(`   … and ${rows.length - 50} more`);
  };
  section('1. ledger entries marked paid with no payout/settlement record', r.paidWithoutPayout);
  section('2. ledger entries whose seller no longer exists', r.orphanEntries);
  const corrected = (rows) => {
    if (!rows.length) return;
    console.log(`   ℹ️  already corrected by an adjustment naming the payout (not a problem): ${rows.length}`);
    rows.slice(0, 50).forEach((row) => console.log(`      ${JSON.stringify(row)}`));
  };
  section('3. payouts whose total does not match their linked entries', r.totalMismatches);
  corrected(r.correctedMismatches);
  const h = r.payoutHold;
  console.log(`\n${h.valid ? '✅' : '❌'} 4. payout hold: ${h.value} day(s)${h.stored ? '' : ' (not stored — schema default)'}; minimum allowed: ${h.minimumDays}; ${h.valid ? 'valid' : `NOT valid — ${h.note}`}`);
  section('5. payouts with no settlement debit or more than one (extraDebitCents < 0 = debited too much)', r.duplicateSettlements);
  corrected(r.correctedDebits);
  section('6. delivered orders with no sale ledger entry (the seller is not paid for them)', r.unpostedDeliveries);
  corrected(r.correctedDeliveries);
  console.log(`\n${r.ok ? 'No problems found.' : 'Problems found (see above).'}`);
}

async function main() {
  const NODE_ENV = process.env.NODE_ENV || 'development';
  dotenv.config({ path: path.join(ROOT, `.env.${NODE_ENV}`) });
  dotenv.config({ path: path.join(ROOT, '.env') });
  const { FORBIDDEN_DB_NAMES, getDbNameFromUri } = require('../config/db');
  const uri = process.env.MONGO_URI;
  const dbName = getDbNameFromUri(uri);
  if (!uri || !dbName) throw new Error('MONGO_URI with a database name is required');
  if (FORBIDDEN_DB_NAMES.includes(dbName)) throw new Error(`Refusing: "${dbName}" belongs to the POS system`);
  const host = (uri.match(/@([^/?]+)/) || uri.match(/\/\/([^/?]+)/) || [])[1] || '?';
  console.log(`Payout integrity check (READ-ONLY) — NODE_ENV=${NODE_ENV}, database "${dbName}" on ${host}`);

  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const report = await checkPayoutIntegrity();
    printReport(report);
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => { console.error('❌ Could not run the check:', err.message); process.exit(2); });
}

module.exports = { checkPayoutIntegrity };
