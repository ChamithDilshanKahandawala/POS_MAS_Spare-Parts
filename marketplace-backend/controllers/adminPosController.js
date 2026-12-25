// Milestone 4 Part B — admin side: enabling/disabling a seller's POS
// connection and viewing its sync history. Only this controller ever
// calls encrypt() on a raw integration key; the key itself is never
// echoed back in the response or written into an audit entry — only
// keyLast4 is, same pattern as Seller.bankAccount's last4.
const Seller = require('../models/Seller');
const PosSyncRun = require('../models/PosSyncRun');
const Listing = require('../models/Listing');
const { encrypt } = require('../services/encryption');
const { logAction } = require('../services/auditLog');

function serializeConnection(seller) {
  const conn = seller.posConnection || {};
  return {
    enabled: !!conn.enabled,
    baseUrl: conn.baseUrl || '',
    keyLast4: conn.keyLast4 || '',
    lastSuccessfulSyncAt: conn.lastSuccessfulSyncAt || null,
    consecutiveFailures: conn.consecutiveFailures || 0,
    // Apexora order bridge — the orders key is never echoed, only its
    // last 4 characters, same as the feed key.
    ordersKeyLast4: conn.ordersKeyLast4 || '',
    orderBridgeEnabled: !!conn.orderBridgeEnabled,
  };
}

const UNLINKED_SAMPLE = 20;

// GET /api/admin/sellers/:id/pos — read-only status + last 20 sync runs.
const getPosStatus = async (req, res) => {
  const seller = await Seller.findById(req.params.id).lean();
  if (!seller) return res.status(404).json({ message: 'Seller not found' });

  const runs = await PosSyncRun.find({ seller: seller._id }).sort({ startedAt: -1 }).limit(20).lean();
  res.json({ posConnection: serializeConnection(seller), runs });
};

// PATCH /api/admin/sellers/:id/pos — owner only. `integrationKey` is
// optional: a call that only flips `enabled` or changes `baseUrl` leaves
// whatever key is already stored untouched.
const updatePosConnection = async (req, res) => {
  const { enabled, baseUrl, integrationKey, ordersKey, orderBridgeEnabled, reason } = req.body;
  const seller = await Seller.findById(req.params.id).select('+posConnection.encryptedOrdersKey');
  if (!seller) return res.status(404).json({ message: 'Seller not found' });

  const before = serializeConnection(seller);

  if (integrationKey && ordersKey && integrationKey === ordersKey) {
    return res.status(400).json({ message: 'The orders key must be different from the product-feed key.' });
  }

  if (baseUrl !== undefined) seller.posConnection.baseUrl = baseUrl;
  if (integrationKey) {
    seller.posConnection.encryptedKey = encrypt(integrationKey);
    seller.posConnection.keyLast4 = integrationKey.slice(-4);
  }
  // Apexora order bridge — the separate write key (POS INTEGRATION_ORDERS_KEY).
  if (ordersKey) {
    seller.posConnection.encryptedOrdersKey = encrypt(ordersKey);
    seller.posConnection.ordersKeyLast4 = ordersKey.slice(-4);
  }
  if (enabled !== undefined) seller.posConnection.enabled = enabled;

  // Turning the bridge ON needs a working connection, an orders key, and
  // no published listing that isn't linked to a POS product (its orders
  // could never reach the POS). Turning it OFF is always allowed: queued
  // sends pause, and the manual "Recorded in POS" flow applies again.
  if (orderBridgeEnabled === true && !seller.posConnection.orderBridgeEnabled) {
    if (!seller.posConnection.enabled) {
      return res.status(409).json({ message: 'Turn on the POS connection before the order bridge.' });
    }
    if (!seller.posConnection.encryptedOrdersKey) {
      return res.status(409).json({ message: 'Save the POS orders key before turning on the order bridge.' });
    }
    const unlinkedFilter = { seller: seller._id, status: 'published', posProductId: { $exists: false } };
    const unlinkedCount = await Listing.countDocuments(unlinkedFilter);
    if (unlinkedCount > 0) {
      const sample = await Listing.find(unlinkedFilter).select('title sku').limit(UNLINKED_SAMPLE).lean();
      return res.status(409).json({
        message: `${unlinkedCount} published listing(s) are not linked to a POS product. Link them (Import from POS) or hide them first.`,
        unlinkedListings: sample.map((l) => ({ id: l._id, title: l.title?.en || '', sku: l.sku || '' })),
      });
    }
  }
  if (orderBridgeEnabled !== undefined) seller.posConnection.orderBridgeEnabled = orderBridgeEnabled;
  await seller.save();

  const after = serializeConnection(seller);

  await logAction({
    actor: req.user,
    actorRole: req.user.platformRole,
    action: 'seller.pos.update',
    targetType: 'Seller',
    targetId: seller._id,
    before,
    after,
    summary: `${req.user.name} ${enabled === true ? 'enabled' : enabled === false ? 'disabled' : 'updated'} the POS connection for ${seller.name}`
      + `${orderBridgeEnabled === true && !before.orderBridgeEnabled ? ' and turned the order bridge ON' : ''}`
      + `${orderBridgeEnabled === false && before.orderBridgeEnabled ? ' and turned the order bridge OFF' : ''}`
      + `${ordersKey ? ' (orders key saved)' : ''}. Reason: ${reason}`,
  });

  res.json({ posConnection: after });
};

module.exports = { getPosStatus, updatePosConnection };
