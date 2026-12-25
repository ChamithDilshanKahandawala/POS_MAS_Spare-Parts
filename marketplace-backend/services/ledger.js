const mongoose = require('mongoose');
const SellerOrder = require('../models/SellerOrder');
const LedgerEntry = require('../models/LedgerEntry');
const { getPlatformSettings } = require('./platformSettings');

// Round-half-up, applied exactly once to the WHOLE order's commission
// (never per line) — per the Milestone 7 Part A.2 spec. Math.round()
// already rounds half-up for any non-negative input (ties go to
// +Infinity), and a commission magnitude is always non-negative here
// (it's computed from positive line totals and a non-negative bps rate),
// so this is just Math.round with a name that says why.
function roundHalfUp(n) {
  return Math.round(n);
}

// Milestone 7 Part A.2 — called the moment a seller order's status
// becomes 'delivered', from both places that can make that transition
// (controllers/sellerOrdersController.js's transitionOrder and
// controllers/adminOrdersController.js's moveOrderOn). Creates exactly
// one 'sale' + one 'commission' LedgerEntry, both on_hold until
// deliveredAt + holdDays.
//
// "Exactly once" has two independent layers of defense:
//   1. An atomic claim (findOneAndUpdate filtered on ledgerPostedAt being
//      still null), made INSIDE the same transaction as the entries: only
//      the transaction that wins the claim creates them, and a transaction
//      that fails rolls the claim back with it, so a retry (or a later
//      call) can still post. (Claiming outside the transaction left an
//      order delivered with no entries when the transaction failed.)
//   2. LedgerEntry's own unique index on {sellerOrder, type} for
//      sale/commission — a DB-level backstop per the spec's explicit
//      ask, in case this function is ever called from a third place that
//      doesn't go through the claim (it never is today, but the index
//      doesn't rely on that staying true).
async function postDeliveryLedgerEntries(sellerOrderId) {
  const settings = await getPlatformSettings();
  const holdMs = (settings.payoutHoldDays || 0) * 24 * 60 * 60 * 1000;

  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      const claimed = await SellerOrder.findOneAndUpdate(
        { _id: sellerOrderId, ledgerPostedAt: null },
        { $set: { ledgerPostedAt: new Date() } },
        { new: true, session }
      );
      if (!claimed) { // already posted (or no such order) — nothing to do
        await session.abortTransaction();
        return;
      }
      const availableAt = new Date((claimed.deliveredAt || new Date()).getTime() + holdMs);

      // Commission is computed across every line (each can carry a different
      // commissionRateBps — a category override or a seller-specific
      // override both snapshot onto the line at order time), summed as exact
      // fractional cents, and rounded ONCE at the end — never per line, which
      // would let per-line rounding drift away from "exactly
      // round(itemsTotal × rate)" for a mixed-rate cart.
      const rawCommission = claimed.items.reduce(
        (sum, item) => sum + (item.lineTotalCents * item.commissionRateBps) / 10000,
        0
      );
      const commissionCents = roundHalfUp(rawCommission);

      // ordered: one write at a time — a transaction can't run two
      // operations in parallel (Mongoose's create() is parallel by default).
      await LedgerEntry.create([
        {
          seller: claimed.seller,
          type: 'sale',
          amountCents: claimed.itemsTotalCents,
          sellerOrder: claimed._id,
          status: 'on_hold',
          availableAt,
        },
        {
          seller: claimed.seller,
          type: 'commission',
          amountCents: -commissionCents,
          sellerOrder: claimed._id,
          status: 'on_hold',
          availableAt,
        },
      ], { session, ordered: true });
      await session.commitTransaction();
      return;
    } catch (err) {
      await session.abortTransaction().catch(() => {});
      if (err.code === 11000) return; // another caller already posted this order — fine
      const isTransient = err.hasErrorLabel?.('TransientTransactionError') || err.errorLabelSet?.has?.('TransientTransactionError')
        || err.hasErrorLabel?.('UnknownTransactionCommitResult') || err.code === 112 || err.code === 251;
      // Safe to retry from the top even after an unknown commit result: the
      // claim is part of the transaction, so a commit that did land makes the
      // retry a no-op.
      if (isTransient && attempt < MAX_ATTEMPTS) continue;
      throw err;
    } finally {
      session.endSession();
    }
  }
}

module.exports = { postDeliveryLedgerEntries, roundHalfUp };
