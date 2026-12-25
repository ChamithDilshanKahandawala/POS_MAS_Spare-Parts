const crypto = require('crypto');

// Protects the two WRITE routes in routes/integrationRoutes.js
// (POST /api/integration/orders and .../orders/:externalOrderNumber/cancel),
// which the Apexora marketplace's order bridge calls to create and cancel
// web orders. Deliberately a SEPARATE key from INTEGRATION_API_KEY (the
// read-only product feed's key, middleware/integrationAuth.js): a leaked
// feed key can read prices and stock but can never create a sale.
//
// Same rules as integrationAuth.js: no key configured means the routes
// are off (503), never open; the header is the same X-Integration-Key;
// the comparison is timing-safe.
const integrationOrdersAuth = (req, res, next) => {
  const configuredKey = process.env.INTEGRATION_ORDERS_KEY;
  if (!configuredKey) {
    return res.status(503).json({ message: 'Integration orders API is not configured' });
  }

  const providedKey = req.headers['x-integration-key'];
  if (!providedKey) {
    return res.status(401).json({ message: 'Missing X-Integration-Key header' });
  }

  const provided = Buffer.from(String(providedKey));
  const configured = Buffer.from(configuredKey);
  const matches = provided.length === configured.length && crypto.timingSafeEqual(provided, configured);
  if (!matches) {
    return res.status(401).json({ message: 'Invalid integration key' });
  }

  return next();
};

module.exports = integrationOrdersAuth;
