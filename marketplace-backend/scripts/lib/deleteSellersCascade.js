// Dev scripts only (seed-dev.js, e2e-seed.js, e2e-teardown.js): delete
// sellers together with every record that points at them, so no ledger
// entry, payout or order is left behind for a seller that no longer exists
// (QA re-test: leftover payable entries crashed payout-run creation).
// The app itself never hard-deletes a seller (admins close/suspend them).
const Seller = require('../../models/Seller');
const SellerMember = require('../../models/SellerMember');
const Invite = require('../../models/Invite');
const Listing = require('../../models/Listing');
const Media = require('../../models/Media');
const LedgerEntry = require('../../models/LedgerEntry');
const Payout = require('../../models/Payout');
const PayoutRun = require('../../models/PayoutRun');
const Order = require('../../models/Order');
const SellerOrder = require('../../models/SellerOrder');
const ReturnRequest = require('../../models/ReturnRequest');
const CodRemittanceRow = require('../../models/CodRemittanceRow');
const SellerDailyStats = require('../../models/SellerDailyStats');
const PosSyncRun = require('../../models/PosSyncRun');
const PosOrderSync = require('../../models/PosOrderSync');
const { deleteFile } = require('../../services/storage');

async function deleteSellersCascade(sellerIds) {
  const ids = [...new Set(sellerIds.map(String))];
  if (!ids.length) return {};
  const counts = {};
  const del = async (name, model, filter) => { counts[name] = (await model.deleteMany(filter)).deletedCount; };

  const sellerOrders = await SellerOrder.find({ seller: { $in: ids } }).select('_id order').lean();
  const soIds = sellerOrders.map((s) => s._id);
  const orderIds = [...new Set(sellerOrders.map((s) => String(s.order)))];

  const returns = await ReturnRequest.find({ $or: [{ seller: { $in: ids } }, { sellerOrder: { $in: soIds } }] }).select('photos').lean();
  await Promise.all(returns.flatMap((r) => (r.photos || []).map((p) => deleteFile(p.path).catch(() => {}))));
  await del('returnRequests', ReturnRequest, { $or: [{ seller: { $in: ids } }, { sellerOrder: { $in: soIds } }] });
  await del('codRemittanceRows', CodRemittanceRow, { sellerOrder: { $in: soIds } });
  await del('ledgerEntries', LedgerEntry, { seller: { $in: ids } });

  const payouts = await Payout.find({ seller: { $in: ids } }).select('payoutRun').lean();
  await del('payouts', Payout, { seller: { $in: ids } });
  const runIds = [...new Set(payouts.map((p) => String(p.payoutRun)))];
  const emptyRuns = [];
  for (const runId of runIds) if (!(await Payout.exists({ payoutRun: runId }))) emptyRuns.push(runId);
  await del('emptyPayoutRuns', PayoutRun, { _id: { $in: emptyRuns } });

  await del('sellerOrders', SellerOrder, { seller: { $in: ids } });
  const orphanOrders = [];
  for (const orderId of orderIds) if (!(await SellerOrder.exists({ order: orderId }))) orphanOrders.push(orderId);
  await del('orders', Order, { _id: { $in: orphanOrders } });

  const media = await Media.find({ seller: { $in: ids } }).select('variants').lean();
  await Promise.all(media.flatMap((m) => Object.values(m.variants || {}).flatMap((v) => [v.webp, v.jpg])).map((f) => deleteFile(f).catch(() => {})));
  await del('media', Media, { seller: { $in: ids } });
  await del('listings', Listing, { seller: { $in: ids } });
  await del('sellerDailyStats', SellerDailyStats, { seller: { $in: ids } });
  await del('posSyncRuns', PosSyncRun, { seller: { $in: ids } });
  await del('posOrderSyncs', PosOrderSync, { seller: { $in: ids } }); // Apexora order bridge queue
  await del('invites', Invite, { seller: { $in: ids } });
  await del('sellerMembers', SellerMember, { seller: { $in: ids } });
  await del('sellers', Seller, { _id: { $in: ids } });
  return counts;
}

// Records whose seller is already gone (left by older seeds/teardowns
// before this existed): the same cascade for those seller ids.
async function deleteOrphanedSellerRecords() {
  const referenced = new Set();
  for (const model of [LedgerEntry, Payout, Listing, SellerOrder, Media, SellerMember]) {
    (await model.distinct('seller')).forEach((id) => id && referenced.add(String(id)));
  }
  const existing = new Set((await Seller.find({ _id: { $in: [...referenced] } }).select('_id').lean()).map((s) => String(s._id)));
  const missing = [...referenced].filter((id) => !existing.has(id));
  return { sellerIds: missing, counts: await deleteSellersCascade(missing) };
}

module.exports = { deleteSellersCascade, deleteOrphanedSellerRecords };
