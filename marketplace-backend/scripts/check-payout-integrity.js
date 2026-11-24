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
//   4. the payout hold setting: current value and whether it is valid
//   5. payouts debited more than once (more than one 'payout' ledger entry —
//      e.g. an old-style draft run approved by code without the fix) and
//      paid payouts with no 'payout' ledger entry at all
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

  // 3. payout totals vs their linked entries (blocked payouts claim no entries, by design)
  const payouts = await Payout.find({ status: { $ne: 'blocked' } }).select('_id seller status netCents entries').lean();
  const totalMismatches = [];
  for (const p of payouts) {
    const entries = await LedgerEntry.find({ _id: { $in: p.entries } }).select('amountCents').lean();
    const sum = entries.reduce((n, e) => n + e.amountCents, 0);
    if (sum !== p.netCents || entries.length !== p.entries.length) {
      totalMismatches.push({ payout: String(p._id), seller: String(p.seller), status: p.status, netCents: p.netCents, linkedSumCents: sum, linkedEntries: entries.length, listedEntries: p.entries.length });
    }
  }

  // 5. one settlement debit per payout: a 'paid' payout (and an internal
  // settlement once its run is approved) has exactly one 'payout' entry
  const debitRows = await LedgerEntry.aggregate([
    { $match: { type: 'payout' } },
    { $group: { _id: '$payout', n: { $sum: 1 }, sumCents: { $sum: '$amountCents' } } },
  ]);
  const debitsByPayout = new Map(debitRows.map((r) => [String(r._id), r]));
  const duplicateSettlements = [];
  for (const r of debitRows) {
    if (r._id && r.n > 1) {
      const p = await Payout.findById(r._id).select('seller status netCents').lean();
      duplicateSettlements.push({ payout: String(r._id), seller: p ? String(p.seller) : null, status: p?.status || 'missing', netCents: p?.netCents ?? null, payoutEntries: r.n, debitedCents: r.sumCents, extraDebitCents: p ? r.sumCents + p.netCents : null });
    }
  }
  const paidPayouts = await Payout.find({ status: 'paid' }).select('_id seller status netCents').lean();
  for (const p of paidPayouts) {
    if (!debitsByPayout.has(String(p._id))) {
      duplicateSettlements.push({ payout: String(p._id), seller: String(p.seller), status: p.status, netCents: p.netCents, payoutEntries: 0, debitedCents: 0, extraDebitCents: p.netCents });
    }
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
    duplicateSettlements,
    payoutHold,
    ok: !paidWithoutPayout.length && !orphanEntries.length && !totalMismatches.length && !duplicateSettlements.length && holdValid,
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
  section('3. payouts whose total does not match their linked entries', r.totalMismatches);
  const h = r.payoutHold;
  console.log(`\n${h.valid ? '✅' : '❌'} 4. payout hold: ${h.value} day(s)${h.stored ? '' : ' (not stored — schema default)'}; minimum allowed: ${h.minimumDays}; ${h.valid ? 'valid' : `NOT valid — ${h.note}`}`);
  section('5. payouts with no settlement debit or more than one (extraDebitCents < 0 = debited too much)', r.duplicateSettlements);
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
