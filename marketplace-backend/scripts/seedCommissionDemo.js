// Dev seed only (called by scripts/seed-dev.js): every starter category has
// 0% commission, so commission was never really exercised. This gives one
// category (Vehicle Parts › Bike) a 10% rate and places one delivered order
// in it through the real checkout and delivery-ledger services, so the
// seller ledger shows a non-zero commission entry.
const Category = require('../models/Category');
const Listing = require('../models/Listing');
const SellerOrder = require('../models/SellerOrder');
const { getPlatformSettings } = require('../services/platformSettings');
const { placeOrder } = require('../services/orderCreation');
const { consume } = require('../services/stockReservation');
const { postDeliveryLedgerEntries } = require('../services/ledger');
const { runSweep: runLedgerMaturitySweep } = require('../services/ledgerMaturity');

const DEMO_CATEGORY_SLUG = 'vehicle-parts-bike';
const DEMO_COMMISSION_BPS = 1000; // 10%
const DEMO_PRICE_CENTS = 250000; // Rs. 2,500
const DEMO_SKU = 'SEED-COMMISSION-1';
// A valid payout hold: the app refuses anything below the longest active
// return window (7 days for the seeded categories), and the schema default
// (3) is below it, which blocks saving Admin → Settings.
const DEV_PAYOUT_HOLD_DAYS = 7;

async function setDevPayoutHold() {
  const settings = await getPlatformSettings();
  settings.payoutHoldDays = DEV_PAYOUT_HOLD_DAYS;
  await settings.save();
  return DEV_PAYOUT_HOLD_DAYS;
}

async function seedCommissionDemo({ seller, customer }) {
  const category = await Category.findOneAndUpdate(
    { slug: DEMO_CATEGORY_SLUG },
    { $set: { commissionRateBps: DEMO_COMMISSION_BPS } },
    { new: true }
  );
  if (!category) throw new Error(`seedCommissionDemo: category "${DEMO_CATEGORY_SLUG}" not found — run seedCatalog first`);

  await Listing.deleteMany({ sku: DEMO_SKU });
  const listing = await Listing.create({
    seller: seller._id, categoryId: category._id, status: 'published', publishedAt: new Date(),
    stock: 20, priceCents: DEMO_PRICE_CENTS, brand: 'Apexora Demo', condition: 'new', weightGrams: 300, sku: DEMO_SKU,
    title: { en: 'Bike Brake Lever (commission demo)', si: '', ta: '' },
    description: { en: 'Seeded dev listing in a 10% commission category, so commission ledger entries can be checked.', si: '', ta: '' },
  });

  customer.addresses.push({ label: 'Home', line1: '1 Seed Street', city: 'Colombo', district: 'Colombo', phone: '0771234567', isDefault: true });
  await customer.save();
  const address = customer.addresses[customer.addresses.length - 1];

  // placeOrder refuses while online ordering is off; switch it on only for
  // this one order and put it back exactly as it was.
  const settings = await getPlatformSettings();
  const wasEnabled = settings.onlineOrderingEnabled;
  if (!wasEnabled) { settings.onlineOrderingEnabled = true; await settings.save(); }
  let placed;
  try {
    placed = await placeOrder({ customer, address, items: [{ listingId: String(listing._id), qty: 1 }], idempotencyKey: `seed-commission-demo-${Date.now()}` });
  } finally {
    if (!wasEnabled) { settings.onlineOrderingEnabled = false; await settings.save(); }
  }

  // Walk new → delivered the same way the seller's buttons do
  // (controllers/sellerOrdersController.js transitionOrder), then post the
  // delivery ledger entries through the real service.
  const sellerOrder = await SellerOrder.findOne({ order: placed.order._id, seller: seller._id });
  let from = sellerOrder.status;
  for (const to of ['confirmed', 'packed', 'shipped', 'delivered']) {
    sellerOrder.statusHistory.push({ from, to, by: null, reason: 'dev seed', at: new Date() });
    from = to;
  }
  // Back-dated past the payout hold and COD marked collected (dev seed
  // only), so the existing maturity job makes it payable straight away and
  // payouts can be tested without lowering the hold.
  const holdDays = (await getPlatformSettings()).payoutHoldDays || 0;
  const now = new Date(Date.now() - (holdDays + 1) * 24 * 60 * 60 * 1000);
  Object.assign(sellerOrder, { status: 'delivered', confirmedAt: now, packedAt: now, shippedAt: now, deliveredAt: now, courier: 'Transexpress', trackingNumber: DEMO_SKU, codMatched: true, codMatchedAt: new Date() });
  for (const item of sellerOrder.items) {
    if (item.reservationStatus === 'active') { await consume(item.listing, item.qty); item.reservationStatus = 'consumed'; }
  }
  await sellerOrder.save();
  await postDeliveryLedgerEntries(sellerOrder._id);
  await runLedgerMaturitySweep();

  return { category, listing, sellerOrder, expectedCommissionCents: Math.round((DEMO_PRICE_CENTS * DEMO_COMMISSION_BPS) / 10000) };
}

module.exports = { seedCommissionDemo, setDevPayoutHold, DEMO_CATEGORY_SLUG, DEMO_COMMISSION_BPS, DEMO_PRICE_CENTS, DEV_PAYOUT_HOLD_DAYS };
