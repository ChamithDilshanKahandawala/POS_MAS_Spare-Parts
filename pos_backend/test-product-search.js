// Regression test for POS product search by SKU (QA 13.2: a hyphenated SKU
// such as DEV-TOYS-30 found nothing). Dev database only (loadDevEnv refuses
// anything else). Needs the dev server running:
//   NODE_ENV=development node server.js   (port 5001)
//   node test-product-search.js
const mongoose = require('mongoose');
require('./scripts/lib/loadDevEnv')();

const API = `http://localhost:${process.env.PORT || 5001}/api`;
let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
};

async function search(path) {
  const res = await fetch(`${API}${path}`);
  const body = await res.json();
  return { status: res.status, skus: (body.products || []).map((p) => p.sku_code) };
}

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  const Product = require('./models/Product');
  // Any active product whose SKU has a hyphen (the dev seed's are DEV-XXXX-NN).
  const product = await Product.findOne({ is_active: true, sku_code: /^[A-Z0-9]+-[A-Z0-9]+-[A-Z0-9]+$/ }).lean();
  await mongoose.disconnect();
  if (!product) throw new Error('Need an active product with a hyphenated SKU in the dev database (run npm run seed:dev -- --yes)');

  const sku = product.sku_code; // e.g. DEV-TOYS-30
  const partial = sku.split('-').slice(1).join('-'); // e.g. TOYS-30
  const firstWord = product.name.split(/\s+/)[0];

  for (const [label, q] of [['full SKU', sku], ['lower-case SKU', sku.toLowerCase()], ['partial SKU', partial]]) {
    const r = await search(`/products/search?q=${encodeURIComponent(q)}`);
    check(r.status === 200 && r.skus.includes(sku), `search by ${label} "${q}" finds ${sku}`, `${r.skus.length} result(s): ${r.skus.slice(0, 3).join(', ')}`);
  }
  const exact = await search(`/products/search?q=${encodeURIComponent(sku)}`);
  check(exact.skus[0] === sku, 'exact SKU match ranks first', `first: ${exact.skus[0]}`);

  const byName = await search(`/products/search?q=${encodeURIComponent(firstWord)}`);
  check(byName.skus.includes(sku), `search by name "${firstWord}" still finds ${sku}`, `${byName.skus.length} result(s)`);

  const list = await search(`/products?search=${encodeURIComponent(sku)}`);
  check(list.skus.includes(sku), 'Inventory list search (/products?search=) finds the SKU too', `${list.skus.length} result(s)`);

  console.log(failures ? `${failures} check(s) failed.` : 'All checks passed.');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('❌', err.message);
  process.exit(1);
});
