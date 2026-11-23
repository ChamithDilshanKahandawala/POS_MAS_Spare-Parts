// Smoke test for a POS shop sale and its receipt, against the dev database
// only (loadDevEnv refuses anything else). Needs the dev server running:
//   NODE_ENV=development node server.js   (port 5001)
//   node test-sale.js
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
require('./scripts/lib/loadDevEnv')();

const API = `http://localhost:${process.env.PORT || 5001}/api`;
let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
};

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  const Product = require('./models/Product');
  const User = require('./models/User');
  const product = await Product.findOne({ stock_quantity: { $gt: 0 }, is_active: true });
  const staff = await User.findOne({ role: { $in: ['staff', 'admin', 'super_admin'] }, isActive: true });
  await mongoose.disconnect();
  if (!product || !staff) throw new Error('Need an in-stock product and an active staff/admin user in the dev database');

  const token = jwt.sign({ id: String(staff._id) }, process.env.JWT_SECRET, { expiresIn: '10m' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const res = await fetch(`${API}/sales`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      items: [{ product_id: product._id, quantity: 1, discount: 0 }],
      total_discount: 0,
      payment_method: 'Cash',
      sale_source: 'shop',
      customer_name: 'Test Sale',
      paid_amount: product.selling_price + 500,
    }),
  });
  const sale = await res.json();
  check(res.status === 201, 'sale created', `status ${res.status}${sale.message ? `: ${sale.message}` : ''}`);
  check(sale.change === 500, 'change is calculated', `change ${sale.change}`);

  const receiptRes = await fetch(`${API}/sales/${sale._id}/receipt`, { headers });
  const receipt = await receiptRes.json();
  check(receiptRes.status === 200, 'receipt loads', `status ${receiptRes.status}`);
  check(String(receipt._id || receipt.sale?._id) === String(sale._id), 'receipt is for this sale');

  console.log(failures ? `${failures} check(s) failed.` : 'All checks passed.');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('❌', err.message);
  process.exit(1);
});
