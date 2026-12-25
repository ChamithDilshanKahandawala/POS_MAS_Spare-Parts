// Re-encrypts every stored POS integration key with the current
// POS_KEY_ENCRYPTION_SECRET. Run after setting the new secret and moving the
// old one to POS_KEY_ENCRYPTION_SECRET_PREVIOUS; remove _PREVIOUS once this
// reports 0 remaining. Safe to re-run. See docs in README "Key rotation".
//
//   NODE_ENV=production node scripts/rotate-pos-key.js   (on the server)
//   node scripts/rotate-pos-key.js                         (dev database)
const path = require('path');
const dotenv = require('dotenv');

const NODE_ENV = process.env.NODE_ENV || 'development';
dotenv.config({ path: path.resolve(__dirname, `../.env.${NODE_ENV}`) });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const mongoose = require('mongoose');
const Seller = require('../models/Seller');
const { encrypt, decrypt, isCurrentKey } = require('../services/encryption');

async function rotatePosKeys() {
  // Both stored keys: the product-feed key and (Apexora order bridge) the
  // separate orders key. Counts are per key, not per seller.
  const FIELDS = [['encryptedKey', 'POS key'], ['encryptedOrdersKey', 'POS orders key']];
  const sellers = await Seller.find({
    $or: FIELDS.map(([f]) => ({ [`posConnection.${f}`]: { $nin: [null, ''] } })),
  }).select('+posConnection.encryptedKey +posConnection.encryptedOrdersKey name');
  let checked = 0;
  let rotated = 0;
  let failed = 0;
  for (const seller of sellers) {
    let changed = false;
    for (const [field, label] of FIELDS) {
      const stored = seller.posConnection[field];
      if (!stored) continue;
      checked += 1;
      if (isCurrentKey(stored)) continue;
      try {
        seller.posConnection[field] = encrypt(decrypt(stored));
        changed = true;
        rotated += 1;
      } catch (err) {
        failed += 1;
        console.error(`Could not re-encrypt the ${label} for ${seller.name}: ${err.message}`);
      }
    }
    if (changed) await seller.save();
  }
  return { checked, rotated, failed };
}

if (require.main === module) {
  (async () => {
    await mongoose.connect(process.env.MONGO_URI);
    const result = await rotatePosKeys();
    console.log(`POS keys: ${result.checked} checked, ${result.rotated} re-encrypted, ${result.failed} failed.`);
    await mongoose.disconnect();
    process.exit(result.failed ? 1 : 0);
  })().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { rotatePosKeys };
