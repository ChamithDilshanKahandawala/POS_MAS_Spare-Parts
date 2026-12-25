// Apexora order bridge — the POS side. Creates and cancels the web orders
// the Apexora marketplace sends for the POS-linked seller (Mudiyanse Auto
// Solutions). This is the ONLY code that lets the marketplace write to the
// POS; everything else it does here is read-only (GET /api/integration/products).
//
// A bridged order is an ordinary Sale with sale_source 'online', so it shows
// on the Web orders page, in analytics and in stock exactly like a storefront
// web order. What marks it as Apexora's is its idempotency_key,
// "apexora:<marketplace order number>": the existing unique index on that
// field is what makes "one marketplace order = at most one POS sale" true,
// and controllers/saleController.js's updateOrderStatus refuses status
// changes on these sales (they are managed from the Apexora console).
//
// Stock rules are the same as controllers/saleController.js's createSale
// (an atomic "only if enough stock" decrement per line, all lines in one
// transaction) and its updateOrderStatus (a cancel puts stock back once,
// guarded by is_stock_restored). That code is not called or changed here,
// so POS billing behaves exactly as before.
const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');

const KEY_PREFIX = 'apexora:';
const ORDER_NUMBER_RE = /^APX-\d{4}-\d{5}-\d{1,3}$/;
const MAX_ITEMS = 50;
const MAX_QTY = 999;
const MAX_PRICE_CENTS = 100000000000; // Rs. 1,000,000,000 — a sanity cap, not a business rule

const TOP_LEVEL_FIELDS = ['externalOrderNumber', 'customer', 'shippingAddress', 'note', 'paymentMethod', 'codAmountCents', 'items'];
const CUSTOMER_FIELDS = ['name', 'phone'];
const ITEM_FIELDS = ['posProductId', 'quantity', 'unitPriceCents'];

class BridgeError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isText = (v, max, { required = false } = {}) => (v === undefined && !required) || (typeof v === 'string' && v.length <= max && (!required || v.trim().length > 0));

function unknownKeys(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

function invalid(message) {
  return new BridgeError(400, 'invalid_request', message);
}

// Strict input check — unknown fields are refused, not ignored, so a
// marketplace bug can never smuggle e.g. a buying price or a status in.
function validateCreateBody(body) {
  if (!isPlainObject(body)) throw invalid('Body must be a JSON object');
  const extra = unknownKeys(body, TOP_LEVEL_FIELDS);
  if (extra.length) throw invalid(`Unknown field(s): ${extra.join(', ')}`);

  const { externalOrderNumber, customer, shippingAddress, note, paymentMethod, codAmountCents, items } = body;
  if (typeof externalOrderNumber !== 'string' || !ORDER_NUMBER_RE.test(externalOrderNumber)) {
    throw invalid('externalOrderNumber must look like APX-YYMM-NNNNN-N');
  }
  if (!isPlainObject(customer)) throw invalid('customer is required');
  const extraCustomer = unknownKeys(customer, CUSTOMER_FIELDS);
  if (extraCustomer.length) throw invalid(`Unknown customer field(s): ${extraCustomer.join(', ')}`);
  if (!isText(customer.name, 100, { required: true })) throw invalid('customer.name is required (max 100 characters)');
  if (!isText(customer.phone, 30)) throw invalid('customer.phone must be text (max 30 characters)');
  if (!isText(shippingAddress, 500, { required: true })) throw invalid('shippingAddress is required (max 500 characters)');
  if (!isText(note, 1000)) throw invalid('note must be text (max 1000 characters)');
  if (paymentMethod !== undefined && paymentMethod !== 'COD') throw invalid('paymentMethod must be COD');
  if (!isInt(codAmountCents, 0, MAX_PRICE_CENTS)) throw invalid('codAmountCents must be a whole number of cents');

  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
    throw invalid(`items must have 1 to ${MAX_ITEMS} lines`);
  }
  const seen = new Set();
  items.forEach((item, i) => {
    if (!isPlainObject(item)) throw invalid(`items[${i}] must be an object`);
    const extraItem = unknownKeys(item, ITEM_FIELDS);
    if (extraItem.length) throw invalid(`Unknown field(s) in items[${i}]: ${extraItem.join(', ')}`);
    if (typeof item.posProductId !== 'string' || !mongoose.isValidObjectId(item.posProductId)) {
      throw invalid(`items[${i}].posProductId must be a POS product id`);
    }
    if (seen.has(item.posProductId)) throw invalid(`items[${i}].posProductId appears twice`);
    seen.add(item.posProductId);
    if (!isInt(item.quantity, 1, MAX_QTY)) throw invalid(`items[${i}].quantity must be a whole number from 1 to ${MAX_QTY}`);
    if (!isInt(item.unitPriceCents, 1, MAX_PRICE_CENTS)) throw invalid(`items[${i}].unitPriceCents must be a whole number of cents above 0`);
  });
}

// Only what the marketplace needs back. Never buying price, cost, profit,
// cashier or anything else internal to the POS.
function publicResult(sale, { duplicate = false } = {}) {
  return {
    invoiceNumber: sale.invoice_number,
    saleId: String(sale._id),
    orderStatus: sale.order_status,
    duplicate,
  };
}

// Same stripping as saleController.js's stripProfitFields, for the socket
// payload staff receive (the 'staff' room never needs profit either).
function forStaffSocket(sale) {
  const data = sale.toObject ? sale.toObject() : { ...sale };
  delete data.total_profit;
  delete data.total_cost;
  data.items = (data.items || []).map((item) => {
    const copy = { ...item };
    delete copy.buying_price;
    delete copy.line_profit;
    return copy;
  });
  return data;
}

async function findByOrderNumber(externalOrderNumber, session) {
  return Sale.findOne({ idempotency_key: KEY_PREFIX + externalOrderNumber }).session(session || null);
}

// POST /api/integration/orders
async function createIntegrationOrder(body, { io } = {}) {
  validateCreateBody(body);
  const idempotencyKey = KEY_PREFIX + body.externalOrderNumber;

  const existing = await Sale.findOne({ idempotency_key: idempotencyKey });
  if (existing) return { status: 200, body: publicResult(existing, { duplicate: true }) };

  const session = await mongoose.startSession();
  let sale;
  const stockUpdates = [];
  try {
    await session.withTransaction(async () => {
      stockUpdates.length = 0;
      const saleItems = [];
      let subtotal = 0;
      let totalCost = 0;
      let totalProfit = 0;

      for (const item of body.items) {
        const product = await Product.findById(item.posProductId).session(session);
        if (!product) {
          throw new BridgeError(404, 'product_not_found', 'POS product not found', { posProductId: item.posProductId });
        }
        if (product.is_active === false) {
          throw new BridgeError(409, 'product_inactive', `POS product ${product.sku_code} is inactive`, { posProductId: item.posProductId, sku: product.sku_code });
        }

        const updated = await Product.findOneAndUpdate(
          { _id: product._id, stock_quantity: { $gte: item.quantity } },
          { $inc: { stock_quantity: -item.quantity } },
          { new: true, session }
        );
        if (!updated) {
          throw new BridgeError(409, 'insufficient_stock', `Not enough stock in the POS for ${product.sku_code}`, { posProductId: item.posProductId, sku: product.sku_code });
        }

        // The price the customer actually pays on the marketplace (agreed:
        // analytics at the marketplace price). Profit uses the POS's own
        // buying price, exactly as a storefront web order does.
        const sellingPrice = item.unitPriceCents / 100;
        const lineTotal = sellingPrice * item.quantity;
        const lineProfit = (sellingPrice - product.buying_price) * item.quantity;
        subtotal += lineTotal;
        totalCost += product.buying_price * item.quantity;
        totalProfit += lineProfit;

        saleItems.push({
          product: product._id,
          product_name: product.name,
          sku_code: product.sku_code,
          quantity: item.quantity,
          buying_price: product.buying_price,
          selling_price: sellingPrice,
          discount: 0,
          line_total: lineTotal,
          line_profit: lineProfit,
        });
        stockUpdates.push({ productId: updated._id.toString(), newQuantity: updated.stock_quantity });
      }

      const noteLines = [`Apexora order ${body.externalOrderNumber}`];
      if (body.note && body.note.trim()) noteLines.push(`Customer note: ${body.note.trim()}`);

      [sale] = await Sale.create([{
        items: saleItems,
        subtotal,
        total_discount: 0,
        // Agreed: the delivery fee is in cod_amount (what the courier
        // collects) but not in shipping_cost_charged, so POS profit is not
        // inflated by a fee the marketplace handles.
        shipping_cost_charged: 0,
        actual_shipping_cost: 0,
        cod_amount: body.codAmountCents / 100,
        paid_amount: 0,
        total_amount: subtotal,
        total_cost: totalCost,
        total_profit: totalProfit,
        payment_method: 'COD',
        sale_source: 'online',
        order_status: 'Pending',
        customer_name: body.customer.name.trim(),
        customer_phone: (body.customer.phone || '').trim(),
        shipping_address: body.shippingAddress.trim(),
        cashier_name: 'Apexora',
        notes: noteLines.join('\n'),
        idempotency_key: idempotencyKey,
      }], { session });
    });
  } catch (err) {
    // Two concurrent sends of the same marketplace order: the unique index
    // on idempotency_key lets only one commit. The loser returns the
    // winner's sale, the same way createSale handles it.
    if (err.code === 11000 && err.keyPattern?.idempotency_key) {
      const raced = await Sale.findOne({ idempotency_key: idempotencyKey });
      if (raced) return { status: 200, body: publicResult(raced, { duplicate: true }) };
    }
    throw err;
  } finally {
    session.endSession();
  }

  if (io) {
    io.emit('stock_updated', stockUpdates);
    io.to('staff').emit('new_web_order', forStaffSocket(sale));
  }
  return { status: 201, body: publicResult(sale) };
}

// POST /api/integration/orders/:externalOrderNumber/cancel
async function cancelIntegrationOrder(externalOrderNumber, { io } = {}) {
  if (typeof externalOrderNumber !== 'string' || !ORDER_NUMBER_RE.test(externalOrderNumber)) {
    throw invalid('Order number must look like APX-YYMM-NNNNN-N');
  }

  const existing = await findByOrderNumber(externalOrderNumber);
  if (!existing) throw new BridgeError(404, 'not_found', 'No POS web order for this Apexora order');
  if (existing.order_status === 'Cancelled') {
    return { status: 200, body: { ...publicResult(existing), previousStatus: 'Cancelled', alreadyCancelled: true } };
  }

  const session = await mongoose.startSession();
  let sale;
  let previousStatus;
  let alreadyCancelled = false;
  const stockUpdates = [];
  try {
    await session.withTransaction(async () => {
      stockUpdates.length = 0;
      alreadyCancelled = false;
      const current = await findByOrderNumber(externalOrderNumber, session);
      if (!current) throw new BridgeError(404, 'not_found', 'No POS web order for this Apexora order');
      previousStatus = current.order_status;
      if (current.order_status === 'Cancelled') {
        alreadyCancelled = true;
        sale = current;
        return;
      }

      // Claim first: only one of two concurrent cancels can flip the status,
      // so stock is restored at most once.
      const claimed = await Sale.findOneAndUpdate(
        { _id: current._id, order_status: { $ne: 'Cancelled' } },
        { $set: { order_status: 'Cancelled', is_stock_restored: true } },
        { new: true, session }
      );
      if (!claimed) {
        alreadyCancelled = true;
        sale = current;
        return;
      }

      // Same rule as updateOrderStatus: put stock back only if it hasn't
      // been put back already (a Returned sale already restored it).
      if (!current.is_stock_restored) {
        for (const item of current.items) {
          const product = await Product.findByIdAndUpdate(item.product, { $inc: { stock_quantity: item.quantity } }, { new: true, session });
          if (product) stockUpdates.push({ productId: product._id.toString(), newQuantity: product.stock_quantity });
        }
      }
      sale = claimed;
    });
  } finally {
    session.endSession();
  }

  if (io && !alreadyCancelled) {
    if (stockUpdates.length) io.emit('stock_updated', stockUpdates);
    // The existing event the POS app listens for to reload the Web orders
    // page. App.jsx shows a "cancelled" toast instead of "New Web Order!"
    // when the sale it carries is Cancelled.
    io.to('staff').emit('new_web_order', forStaffSocket(sale));
  }
  return { status: 200, body: { ...publicResult(sale), previousStatus, alreadyCancelled } };
}

module.exports = {
  createIntegrationOrder,
  cancelIntegrationOrder,
  BridgeError,
  KEY_PREFIX,
};
