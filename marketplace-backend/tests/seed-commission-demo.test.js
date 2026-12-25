// QA 10.2 — the dev seed's commission demo: one category at 10% and a
// delivered order in it must produce a commission ledger entry of exactly
// 10% of the sale (every starter category is 0%, so commission was never
// exercised by the seeded data).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { wipeDatabase, createUser, Seller, LedgerEntry, Category, mongoose } = require('./helpers');
const { seedCatalog } = require('../scripts/seedCatalog');
const { seedCommissionDemo, setDevPayoutHold, DEMO_CATEGORY_SLUG, DEMO_PRICE_CENTS } = require('../scripts/seedCommissionDemo');
const { PlatformSettings } = require('./helpers');

before(async () => { await wipeDatabase(); });
after(async () => { await mongoose.disconnect(); });

test('seeded delivered order in the 10% category posts sale + commission ledger entries with the right amounts', async () => {
  await seedCatalog();
  const seller = await Seller.create({ name: 'Partner Store', slug: 'partner-store-demo', legalName: 'Partner Store (Pvt) Ltd', brNumber: 'BR-DEMO', status: 'active' });
  const customer = await createUser({ name: 'Demo Customer', email: 'demo-customer@test.apexora' });

  assert.equal(await setDevPayoutHold(), 7);
  assert.equal((await PlatformSettings.findById('platform-settings').lean()).payoutHoldDays, 7, 'a valid hold (the default 3 is below the 7-day return window)');
  const demo = await seedCommissionDemo({ seller, customer });

  assert.equal((await Category.findOne({ slug: DEMO_CATEGORY_SLUG }).lean()).commissionRateBps, 1000);
  assert.equal(demo.sellerOrder.status, 'delivered');
  const entries = await LedgerEntry.find({ sellerOrder: demo.sellerOrder._id }).lean();
  const sale = entries.find((e) => e.type === 'sale');
  const commission = entries.find((e) => e.type === 'commission');
  assert.equal(sale.amountCents, DEMO_PRICE_CENTS);
  assert.equal(commission.amountCents, -25000, 'Rs. 250.00 = 10% of Rs. 2,500.00, deducted from the seller');
  assert.equal(demo.expectedCommissionCents, 25000);
  assert.equal(entries.length, 2, 'exactly one sale and one commission entry');
  assert.ok(entries.every((e) => e.status === 'payable'), 'back-dated past the hold with COD collected, so already matured');
});
