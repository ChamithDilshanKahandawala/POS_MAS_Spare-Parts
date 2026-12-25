const mongoose = require('mongoose');

const ACTIONS = ['create', 'cancel'];
// pending  — waiting to be sent (first try, or a retry after backoff)
// sending  — claimed by a worker; lockedUntil lets another worker take it
//            over if this one died mid-send
// sent     — the POS accepted it (create: a web order exists; cancel: it
//            is cancelled, or the POS confirmed it never had one)
// failed   — gave up (the POS refused it, or retries ran out). Needs a
//            person: Retry in the console, or (create only) record the
//            sale in the POS by hand and tick "Recorded in POS"
// closed   — deliberately not sent: the order was cancelled before the
//            create reached the POS, or the sale was recorded by hand
const STATUSES = ['pending', 'sending', 'sent', 'failed', 'closed'];
// What we know about whether the last attempt changed the POS:
//   ok       — it did (2xx)
//   refused  — it definitely did not (400/404/409: the POS rolls the whole
//              request back before answering)
//   unknown  — network error, timeout or 5xx: it may or may not have
const OUTCOMES = ['none', 'ok', 'refused', 'unknown'];

// Apexora order bridge (services/posOrderBridge.js) — one row per thing
// the marketplace has to tell a POS-linked seller's POS about. Same queue
// pattern as MessageOutbox (atomic claim, lock, backoff), kept separate
// because that model and Admin → Messages are built for email/SMS only.
const posOrderSyncSchema = new mongoose.Schema(
  {
    sellerOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'SellerOrder', required: true },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true },
    orderNumber: { type: String, required: true },
    action: { type: String, enum: ACTIONS, required: true },

    status: { type: String, enum: STATUSES, default: 'pending' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    lockedUntil: { type: Date, default: null },
    lastOutcome: { type: String, enum: OUTCOMES, default: 'none' },
    lastError: { type: String, default: '' },
    lastErrorCode: { type: String, default: '' },
    // Cancel only: how many times the POS has answered "no such order".
    // The first answer is re-checked once a few minutes later, in case a
    // create that timed out on our side is still finishing on the POS.
    notFoundChecks: { type: Number, default: 0 },
    closedReason: { type: String, default: '' },
    sentAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    // Only what the POS is allowed to send back: its invoice number and
    // sale id. Never prices, cost or profit.
    result: {
      invoiceNumber: { type: String, default: '' },
      saleId: { type: String, default: '' },
      notInPos: { type: Boolean, default: false },
    },
  },
  { timestamps: true }
);

// One create and one cancel per seller order, ever — the marketplace-side
// half of "never two POS sales for one order" (the POS's unique
// idempotency_key is the other half).
posOrderSyncSchema.index({ sellerOrder: 1, action: 1 }, { unique: true });
// The worker's claim query.
posOrderSyncSchema.index({ status: 1, nextAttemptAt: 1 });
// Ops health: failed / overdue counts.
posOrderSyncSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('PosOrderSync', posOrderSyncSchema);
module.exports.ACTIONS = ACTIONS;
module.exports.STATUSES = STATUSES;
