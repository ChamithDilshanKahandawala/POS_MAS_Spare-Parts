const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const { getFiscalMonthRange } = require('../utils/fiscalDate');
const { getColomboMidnightUTC, parseAsColomboRangeStart, parseAsColomboRangeEnd } = require('../utils/colomboDate');
const { clampLimit } = require('../utils/pagination');

// WebOrdersPage/WhatsAppOrdersPage now paginate at 1000/page; SalesHistoryPage uses 50.
const MAX_SALES_LIMIT = 1000;

// Lets a handler bail out mid-transaction with the same status code the
// old code used to send directly via res.status(...).json(...).
class RequestError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}



const formatColomboTime = (dateInput) => {
  const d = dateInput ? new Date(dateInput) : new Date();
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).format(d).replace('T', ' ');
};

// Removes profit/cost fields that only admins/super_admins should see. Shared
// by getSales, getSaleById, and getSaleReceipt so staff-visible sale data
// stays consistent across all three endpoints.
const stripProfitFields = (sale) => {
  delete sale.total_profit;
  delete sale.total_cost;
  if (sale.items) {
    sale.items = sale.items.map(item => {
      delete item.buying_price;
      delete item.line_profit;
      return item;
    });
  }
  return sale;
};

const formatReceiptData = (sale) => {
  const data = sale.toObject ? sale.toObject() : sale;
  const shouldKickDrawer = data.payment_method === 'Cash';
  const change = shouldKickDrawer ? Math.max(0, (data.paid_amount || 0) - (data.total_amount || 0)) : 0;
  
  return {
    ...data,
    createdAt: formatColomboTime(data.createdAt),
    change
  };
};

// POST /api/sales  - Create a new sale
const createSale = async (req, res) => {
  const session = await mongoose.startSession();
  const { idempotencyKey } = req.body;
  let createdSale;
  let stockUpdates;
  let isDuplicate = false;

  try {
    // Fast path: a prior request with this same key already committed a
    // sale (e.g. the network dropped the first response before the client
    // saw it, and the client retried) — return that sale instead of
    // creating a second one.
    if (idempotencyKey) {
      const existing = await Sale.findOne({ idempotency_key: idempotencyKey });
      if (existing) {
        createdSale = existing;
        isDuplicate = true;
      }
    }

    if (!isDuplicate) await session.withTransaction(async () => {
      const { items, total_discount, payment_method, customer_name, customer_phone,customer_details, notes, sale_source, shipping_address, shipping_cost_charged, actual_shipping_cost, tracking_number, cod_amount, paid_amount, koko_charge, koko_percentage } = req.body;

      // Customer-sourced orders (the public storefront checkout) must never
      // trust pricing, fulfillment-status, or payment fields straight from
      // the request body — see the customer-privilege-escalation audit.
      // Every line below only takes effect when req.user.role === 'customer';
      // staff/admin/super_admin requests (POS sales, WhatsApp orders logged
      // by staff, etc.) read the exact same raw values as before.
      const isCustomerOrder = req.user.role === 'customer';
      const safeTrackingNumber = isCustomerOrder ? '' : tracking_number;
      const safePaymentMethod = isCustomerOrder ? 'Cash' : payment_method;
      const safeCodAmount = isCustomerOrder ? 0 : cod_amount;
      const safePaidAmount = isCustomerOrder ? 0 : paid_amount;
      const safeTotalDiscount = isCustomerOrder ? 0 : total_discount;
      // The storefront always sends 'online' — a customer sending 'shop' or
      // 'whatsapp' instead would skip straight to order_status 'Delivered'
      // on their own order (see the order_status branch below), bypassing
      // the Pending/Shipped funnel staff use to track real courier dispatch.
      const safeSaleSource = isCustomerOrder ? 'online' : sale_source;
      // Neither field is ever shown to or settable by a real storefront
      // customer (CheckoutPage.jsx sends neither) — only a raw API caller
      // would send them. Both feed directly into total_profit below, so an
      // unguarded value let a customer silently inject arbitrary (incl.
      // negative) profit/cost into their own order's stored record — see
      // the customer-privilege-escalation audit.
      const safeShippingCostCharged = isCustomerOrder ? 0 : shipping_cost_charged;
      const safeActualShippingCost = isCustomerOrder ? 0 : actual_shipping_cost;
      const safeKokoCharge = isCustomerOrder ? 0 : koko_charge;
      const safeKokoPercentage = isCustomerOrder ? 0 : koko_percentage;

      if (!items || items.length === 0) {
        throw new RequestError(400, 'No items in cart');
      }

      if (safeTrackingNumber && safeTrackingNumber.trim() !== '') {
        const existingSale = await Sale.findOne({ tracking_number: safeTrackingNumber.trim() }).session(session);
        if (existingSale) {
          throw new RequestError(400, 'Tracking number already exists for another order');
        }
      }

      let subtotal = 0;
      let total_cost = 0;
      const saleItems = [];
      stockUpdates = []; // collect real-time stock changes

      for (const item of items) {
        const product = await Product.findById(item.product_id).session(session);
        if (!product) throw new RequestError(404, `Product not found: ${item.product_id}`);

        // Atomic check-and-decrement: only succeeds if enough stock remains at
        // the moment of the write, so two concurrent sales can never both pass.
        const updatedProduct = await Product.findOneAndUpdate(
          { _id: item.product_id, stock_quantity: { $gte: item.quantity } },
          { $inc: { stock_quantity: -item.quantity } },
          { new: true, session }
        );
        if (!updatedProduct) throw new RequestError(400, `Insufficient stock for: ${product.name}`);

        const lineDiscount = isCustomerOrder ? 0 : (item.discount || 0);
        const effectivePrice = product.selling_price - lineDiscount;
        const line_total = effectivePrice * item.quantity;
        const line_profit = (effectivePrice - product.buying_price) * item.quantity;

        subtotal += product.selling_price * item.quantity;
        total_cost += product.buying_price * item.quantity;

        saleItems.push({
          product: product._id,
          product_name: product.name,
          sku_code: product.sku_code,
          quantity: item.quantity,
          buying_price: product.buying_price,
          selling_price: product.selling_price,
          discount: lineDiscount,
          line_total,
          line_profit,
        });

        // Track new stock level for real-time broadcast
        stockUpdates.push({
          productId: updatedProduct._id.toString(),
          newQuantity: updatedProduct.stock_quantity,
        });
      }

      const itemsTotalAfterItemDiscounts = saleItems.reduce((acc, i) => acc + i.line_total, 0);

      const billDiscount = safeTotalDiscount || 0;
      const shipping_charged = Number(safeShippingCostCharged) || 0;
      const actual_shipping = Number(safeActualShippingCost) || 0;

      const finalTotal = itemsTotalAfterItemDiscounts - billDiscount;
      const finalProfit = saleItems.reduce((acc, i) => acc + i.line_profit, 0) - billDiscount + shipping_charged - actual_shipping;

      // WhatsApp orders are handed over right at billing time — the tracking
      // number is added for reference, not because it's awaiting courier
      // dispatch — so mark them Delivered once a tracking number is given.
      // Online orders keep the original Shipped/Pending flow since those do
      // go through actual courier dispatch tracking.
      let order_status;
      if (safeSaleSource === 'whatsapp') {
        order_status = safeTrackingNumber ? 'Delivered' : 'Pending';
      } else if (safeSaleSource === 'online') {
        order_status = safeTrackingNumber ? 'Shipped' : 'Pending';
      } else {
        order_status = 'Delivered';
      }

      const [sale] = await Sale.create([{
        items: saleItems,
        subtotal,
        total_discount: billDiscount,
        shipping_cost_charged: shipping_charged,
        actual_shipping_cost: actual_shipping,
        cod_amount: Number(safeCodAmount) || 0,
        paid_amount: Number(safePaidAmount) || 0,
        koko_charge: Number(safeKokoCharge) || 0,
        koko_percentage: Number(safeKokoPercentage) || 0,
        total_amount: finalTotal,
        total_cost,
        total_profit: finalProfit,
        payment_method: safePaymentMethod || 'Cash',
        sale_source: safeSaleSource || 'shop',
        customer_name: customer_name || (req.user.role === 'customer' ? req.user.name : 'Walk-in Customer'),
        customer_phone: customer_phone || '',
        customer_details: customer_details || '',
        customer: req.user.role === 'customer' ? req.user._id : undefined,
        order_status,
        shipping_address: shipping_address || '',
        cashier: req.user.role !== 'customer' ? req.user._id : undefined,
        cashier_name: req.user.role !== 'customer' ? req.user.name : undefined,
        shop: req.user.shop || 'Main Branch',
        notes: notes || '',
        tracking_number: safeTrackingNumber || '',
        idempotency_key: idempotencyKey || undefined,
      }], { session });

      if (req.user.role === 'customer') {
        const User = require('../models/User');
        await User.findByIdAndUpdate(req.user._id, { $push: { orderHistory: sale._id } }, { session });
      }

      createdSale = sale;
    });

    // Emit Socket.io events only after the transaction has committed, and
    // only for a real new sale — a duplicate no-op made no stock change and
    // was already broadcast when the original request committed.
    if (!isDuplicate) {
      const io = req.app.get('io');
      if (io) {
        // Always broadcast stock changes so storefront updates in real-time
        io.emit('stock_updated', stockUpdates);

        // Notify POS dashboard of new online orders. Scoped to the 'staff'
        // room (see server.js) so customer/anonymous sockets never receive
        // it, and still strip profit/cost fields for the staff who do.
        if (createdSale.sale_source === 'online') {
          io.to('staff').emit('new_web_order', stripProfitFields(createdSale.toObject()));
        }
      }
    }

    const receiptData = formatReceiptData(createdSale);
    if (req.user && (req.user.role !== 'admin' && req.user.role !== 'super_admin')) {
      stripProfitFields(receiptData);
    }

    // A duplicate is a successful no-op, not a new resource — 200, not 201.
    res.status(isDuplicate ? 200 : 201).json(receiptData);
  } catch (err) {
    // Two concurrent requests with the same brand-new key can both pass the
    // fast-path check above before either commits. The unique index on
    // idempotency_key then rejects the second insert — treat that the same
    // way as the fast path: return the sale the first request created
    // instead of erroring the second one out.
    if (err.code === 11000 && err.keyPattern?.idempotency_key) {
      const existing = await Sale.findOne({ idempotency_key: idempotencyKey });
      if (existing) {
        const receiptData = formatReceiptData(existing);
        if (req.user && (req.user.role !== 'admin' && req.user.role !== 'super_admin')) {
          stripProfitFields(receiptData);
        }
        return res.status(200).json(receiptData);
      }
    }
    res.status(err.statusCode || 500).json({ message: err.message });
  } finally {
    session.endSession();
  }
};

// GET /api/sales
const getSales = async (req, res) => {
  try {
    const { page = 1, limit = 20, from, to, payment_method, sale_source, order_status, money_received } = req.query;
    const query = {};

    if (from || to) {
      query.createdAt = {};
      if (from) query.createdAt.$gte = parseAsColomboRangeStart(from);
      if (to) query.createdAt.$lte = parseAsColomboRangeEnd(to);
    }
    if (payment_method) query.payment_method = payment_method;
    if (sale_source) query.sale_source = sale_source;
    if (order_status) query.order_status = order_status;
    if (money_received !== undefined) query.money_received = money_received === 'true';

    const safeLimit = clampLimit(limit, 20, MAX_SALES_LIMIT);
    const total = await Sale.countDocuments(query);
    const rawSales = await Sale.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * safeLimit)
      .limit(safeLimit)
      .lean();

    const sales = rawSales.map(sale => {
      if (req.user && (req.user.role !== 'admin' && req.user.role !== 'super_admin')) {
        stripProfitFields(sale);
      }
      return sale;
    });

    res.json({ sales, total, page: Number(page), pages: Math.ceil(total / safeLimit) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET /api/sales/whatsapp/summary
// Period-wide totals and status counts for the WhatsApp Orders page,
// independent of getSales' pagination — so "Net Profit" and the status tab
// badges always reflect every matching order, not just whichever page of
// up to MAX_SALES_LIMIT happens to be loaded.
const ORDER_STATUSES = ['Pending', 'Processing', 'Shipped', 'Delivered', 'Cancelled', 'Returned'];
const getWhatsappOrdersSummary = async (req, res) => {
  try {
    const { from, to } = req.query;
    const query = { sale_source: 'whatsapp' };
    if (from || to) {
      query.createdAt = {};
      if (from) query.createdAt.$gte = parseAsColomboRangeStart(from);
      if (to) query.createdAt.$lte = parseAsColomboRangeEnd(to);
    }

    const [result] = await Sale.aggregate([
      { $match: query },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                total_revenue: { $sum: '$total_amount' },
                total_profit: { $sum: '$total_profit' },
                total_orders: { $sum: 1 },
              },
            },
          ],
          returnLoss: [
            { $match: { order_status: 'Returned' } },
            {
              $group: {
                _id: null,
                totalReturnLoss: { $sum: '$total_profit' },
                totalDeliveryLoss: { $sum: '$actual_shipping_cost' },
              },
            },
          ],
          statusCounts: [{ $group: { _id: '$order_status', count: { $sum: 1 } } }],
          moneyReceivedCount: [
            { $match: { order_status: 'Delivered', money_received: true } },
            { $count: 'count' },
          ],
          onlinePayments: [
            { $match: { payment_method: 'Online' } },
            { $group: { _id: null, total: { $sum: '$total_amount' } } },
          ],
        },
      },
    ]);

    const totals = result.totals[0] || { total_revenue: 0, total_profit: 0, total_orders: 0 };
    const loss = result.returnLoss[0] || { totalReturnLoss: 0, totalDeliveryLoss: 0 };

    const statusCounts = { All: totals.total_orders };
    for (const s of ORDER_STATUSES) statusCounts[s] = 0;
    for (const row of result.statusCounts) {
      const status = row._id || 'Pending';
      if (statusCounts[status] !== undefined) statusCounts[status] = row.count;
    }
    statusCounts.MoneyReceived = result.moneyReceivedCount[0]?.count || 0;

    // Revenue (total_amount) isn't treated as sensitive elsewhere in this
    // codebase — only profit/cost is (see stripProfitFields) — so it's
    // visible to any staff role.
    const responseData = {
      statusCounts,
      totalRevenue: totals.total_revenue,
      totalOnlinePayments: result.onlinePayments[0]?.total || 0,
    };
    if (req.user && (req.user.role === 'admin' || req.user.role === 'super_admin')) {
      responseData.totalProfit = totals.total_profit;
      responseData.totalReturnLoss = loss.totalReturnLoss;
      responseData.totalDeliveryLoss = loss.totalDeliveryLoss;
      responseData.netProfit = totals.total_profit - loss.totalReturnLoss - loss.totalDeliveryLoss;
    }

    res.json(responseData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET /api/sales/my-orders
const getMyOrders = async (req, res) => {
  try {
    const rawSales = await Sale.find({ customer: req.user._id })
      .sort({ createdAt: -1 })
      .lean();

    const orders = rawSales.map(sale => {
      delete sale.total_profit;
      delete sale.total_cost;
      if (sale.items) {
        sale.items = sale.items.map(item => {
          delete item.buying_price;
          delete item.line_profit;
          return item;
        });
      }
      return sale;
    });

    res.json(orders);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET /api/sales/my-orders/:id — a single order for the order-success page.
// Deliberately separate from getSaleById (staffOnly, full POS fields) —
// this is customer-facing: protect only (no role check needed, since the
// query itself is scoped to req.user._id and a staff account's own user id
// never matches a sale's `customer` field), a strict customer-safe field
// projection (no buying_price/line_profit/total_cost/total_profit/cashier/
// cashier_name/shop/notes/idempotency_key/cod_amount/paid_amount/
// money_received/koko_charge/koko_percentage/actual_shipping_cost), and a
// 404 (never 403) for both "doesn't exist" and "exists but isn't yours" —
// otherwise the response itself would let someone probe which order ids
// are real. Also validates the id shape before querying, unlike
// getProductById elsewhere in this codebase, which lets an invalid
// ObjectId reach Mongoose and throw a CastError into a raw 500.
const getMyOrderById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const sale = await Sale.findOne({ _id: req.params.id, customer: req.user._id }).lean();
    if (!sale) return res.status(404).json({ message: 'Order not found' });

    res.json({
      _id: sale._id,
      invoice_number: sale.invoice_number,
      items: (sale.items || []).map(({ product, product_name, sku_code, quantity, selling_price, discount, line_total }) => (
        { product, product_name, sku_code, quantity, selling_price, discount, line_total }
      )),
      subtotal: sale.subtotal,
      total_discount: sale.total_discount,
      shipping_cost_charged: sale.shipping_cost_charged,
      total_amount: sale.total_amount,
      payment_method: sale.payment_method,
      sale_source: sale.sale_source,
      customer_name: sale.customer_name,
      customer_phone: sale.customer_phone,
      shipping_address: sale.shipping_address,
      order_status: sale.order_status,
      tracking_number: sale.tracking_number,
      createdAt: sale.createdAt,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET /api/sales/:id
const getSaleById = async (req, res) => {
  try {
    const rawSale = await Sale.findById(req.params.id).lean();
    if (!rawSale) return res.status(404).json({ message: 'Sale not found' });
    
    if (req.user && (req.user.role !== 'admin' && req.user.role !== 'super_admin')) {
      stripProfitFields(rawSale);
    }

    res.json(rawSale);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET /api/sales/:id/receipt
const getSaleReceipt = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ message: 'Sale not found' });

    const receiptData = formatReceiptData(sale);
    if (req.user && (req.user.role !== 'admin' && req.user.role !== 'super_admin')) {
      stripProfitFields(receiptData);
    }

    res.json(receiptData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// PUT /api/sales/:id/status
const updateOrderStatus = async (req, res) => {
  // Apexora order bridge: a web order created by the Apexora marketplace
  // (idempotency_key "apexora:<order number>", see services/integrationOrders.js)
  // is managed from the Apexora console, so its status can't be changed
  // here. Every other sale goes on exactly as before; an invalid id skips
  // this check and gets the same response it always did.
  if (mongoose.isValidObjectId(req.params.id)) {
    try {
      const target = await Sale.findById(req.params.id).select('idempotency_key').lean();
      if (target?.idempotency_key?.startsWith('apexora:')) {
        return res.status(409).json({ message: 'This is an Apexora order. Manage its status in the Apexora console.' });
      }
    } catch (err) {
      return res.status(500).json({ message: err.message });
    }
  }

  const session = await mongoose.startSession();
  let sale;
  const stockUpdates = [];

  try {
    await session.withTransaction(async () => {
      const { order_status, tracking_number, money_received } = req.body;
      if (!order_status) throw new RequestError(400, 'Missing status');

      if (tracking_number && tracking_number.trim() !== '') {
        const existingSale = await Sale.findOne({ tracking_number: tracking_number.trim(), _id: { $ne: req.params.id } }).session(session);
        if (existingSale) {
          throw new RequestError(400, 'Tracking number already exists for another order');
        }
      }

      const updateData = { order_status };
      if (tracking_number !== undefined) updateData.tracking_number = tracking_number;
      if (money_received !== undefined) updateData.money_received = Boolean(money_received);

      const oldSale = await Sale.findById(req.params.id).session(session);
      if (!oldSale) throw new RequestError(404, 'Sale not found');

      const isRevertedStatus = order_status === 'Cancelled' || order_status === 'Returned';

      if (isRevertedStatus && !oldSale.is_stock_restored) {
        for (const item of oldSale.items) {
          const product = await Product.findByIdAndUpdate(item.product, { $inc: { stock_quantity: item.quantity } }, { new: true, session });
          if (product) stockUpdates.push({ productId: product._id, newQuantity: product.stock_quantity });
        }
        updateData.is_stock_restored = true;
      } else if (!isRevertedStatus && oldSale.is_stock_restored) {
        for (const item of oldSale.items) {
          const product = await Product.findOneAndUpdate(
            { _id: item.product, stock_quantity: { $gte: item.quantity } },
            { $inc: { stock_quantity: -item.quantity } },
            { new: true, session }
          );
          if (!product) throw new RequestError(400, `Insufficient stock to re-apply: ${item.product_name}`);
          stockUpdates.push({ productId: product._id, newQuantity: product.stock_quantity });
        }
        updateData.is_stock_restored = false;
      }

      sale = await Sale.findByIdAndUpdate(req.params.id, updateData, { new: true, session });
    });

    if (stockUpdates.length > 0) {
      const io = req.app.get('io');
      if (io) io.emit('stock_updated', stockUpdates);
    }

    res.json(sale);
  } catch (err) {
    res.status(err.statusCode || 500).json({ message: err.message });
  } finally {
    session.endSession();
  }
};

// PUT /api/sales/:id/details  (Admin / Super Admin only — edit order info & payment method)
const EDITABLE_ORDER_DETAIL_FIELDS = [
  'customer_name', 'customer_phone', 'customer_details',
  'shipping_address', 'payment_method', 'cod_amount', 'notes',
];
const updateOrderDetails = async (req, res) => {
  try {
    const updateData = {};
    for (const field of EDITABLE_ORDER_DETAIL_FIELDS) {
      if (req.body[field] !== undefined) updateData[field] = req.body[field];
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    if (updateData.cod_amount !== undefined) updateData.cod_amount = Number(updateData.cod_amount) || 0;

    const sale = await Sale.findByIdAndUpdate(req.params.id, updateData, { new: true, runValidators: true });
    if (!sale) return res.status(404).json({ message: 'Sale not found' });

    res.json(sale);
  } catch (err) {
    if (err.name === 'ValidationError') {
      return res.status(400).json({ message: err.message });
    }
    res.status(500).json({ message: err.message });
  }
};

// GET /api/sales/analytics/summary  (daily | weekly | monthly | yearly)
const getAnalytics = async (req, res) => {
  try {
    const { period, sale_source, from, to } = req.query;
    const now = new Date();
    let startDate;
    let endDate;
    let groupFormat;
    let groupLabel;

    if (period === 'custom' && (from || to)) {
      // Custom date range selected by the user
      startDate = from ? new Date(from) : new Date('2020-01-01');
      if (to) {
        endDate = new Date(to);
        endDate.setHours(23, 59, 59, 999);
      }
      // Choose grouping granularity based on range length
      const daySpan = endDate ? (endDate - startDate) / (1000 * 60 * 60 * 24) : 9999;
      if (daySpan <= 2) {
        groupFormat = '%H:00';
        groupLabel = 'Hour';
      } else if (daySpan <= 62) {
        groupFormat = '%Y-%m-%d';
        groupLabel = 'Day';
      } else {
        groupFormat = '%Y-%m';
        groupLabel = 'Month';
      }
    } else if (period === 'weekly') {
      startDate = new Date(now);
      startDate.setDate(now.getDate() - 7);
      groupFormat = '%Y-%m-%d';
      groupLabel = 'Day';
    } else if (period === 'monthly') {
      // Fiscal month runs from the 11th of one month to the 10th of the next month.
      const fiscalRange = getFiscalMonthRange(now);
      startDate = fiscalRange.start;
      endDate = fiscalRange.end;
      groupFormat = '%Y-%m-%d';
      groupLabel = 'Day';
    } else if (period === 'yearly') {
      startDate = new Date(now.getFullYear(), 0, 1); // Jan 1 current year
      groupFormat = '%Y-%m';
      groupLabel = 'Month';
    } else if (period === 'alltime') {
      startDate = new Date('2020-01-01');
      groupFormat = '%Y-%m';
      groupLabel = 'Month';
    } else {
      // daily (today) — midnight in Asia/Colombo, not the server's own
      // timezone (Railway runs its containers in UTC, ~5.5h off).
      startDate = getColomboMidnightUTC(now);
      groupFormat = '%H:00';
      groupLabel = 'Hour';
    }

    const matchStage = {
      createdAt: { $gte: startDate },
      order_status: { $nin: ['Cancelled', 'Returned'] }
    };
    if (endDate) {
      matchStage.createdAt.$lte = endDate;
    }
    if (sale_source && sale_source !== 'all') {
      matchStage.sale_source = sale_source;
    }

    
    // Summary totals
    const result = await Sale.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: null,
          total_revenue: { $sum: '$total_amount' },
          total_profit: { $sum: '$total_profit' },
          total_cost: { $sum: '$total_cost' },
          total_transactions: { $sum: 1 },
          avg_transaction: { $avg: '$total_amount' },
          total_discount: { $sum: '$total_discount' },
        },
      },
    ]);
    // Time-series chart data
    const chartData = await Sale.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: { $dateToString: { format: groupFormat, date: '$createdAt', timezone: 'Asia/Colombo' } },
          revenue: { $sum: '$total_amount' },
          profit: { $sum: '$total_profit' },
          cost: { $sum: '$total_cost' },
          transactions: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]);
    // Category-wise breakdown
    const categoryData = await Sale.aggregate([
      { $match: matchStage },
      { $unwind: '$items' },
      {
        $lookup: {
          from: 'products',
          localField: 'items.product',
          foreignField: '_id',
          as: 'productInfo',
        },
      },
      { $unwind: { path: '$productInfo', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: '$productInfo.category',
          revenue: { $sum: '$items.line_total' },
          profit: { $sum: '$items.line_profit' },
          quantity: { $sum: '$items.quantity' },
        },
      },
      { $sort: { revenue: -1 } },
    ]);

    // Top selling products
    const topProducts = await Sale.aggregate([
      { $match: matchStage },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.product_name',
          quantity: { $sum: '$items.quantity' },
          revenue: { $sum: '$items.line_total' },
          profit: { $sum: '$items.line_profit' },
        },
      },
      { $sort: { quantity: -1 } },
      { $limit: 10 },
    ]);

    // Payment method breakdown
    const paymentData = await Sale.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$payment_method',
          count: { $sum: 1 },
          revenue: { $sum: '$total_amount' },
        },
      },
      { $sort: { revenue: -1 } },
    ]);

    const responseData = {
      summary: result[0] || {
        total_revenue: 0, total_profit: 0, total_cost: 0,
        total_transactions: 0, avg_transaction: 0, total_discount: 0,
      },
      chartData,
      categoryData,
      topProducts,
      paymentData,
      period,
      startDate,
      groupLabel,
    };

    if (req.user && (req.user.role !== 'admin' && req.user.role !== 'super_admin')) {
      delete responseData.summary.total_profit;
      delete responseData.summary.total_cost;
      
      responseData.chartData = responseData.chartData.map(d => {
        delete d.profit;
        delete d.cost;
        return d;
      });
      
      responseData.categoryData = responseData.categoryData.map(d => {
        delete d.profit;
        return d;
      });
      
      responseData.topProducts = responseData.topProducts.map(d => {
        delete d.profit;
        return d;
      });
    }

    res.json(responseData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// DELETE /api/sales/:id (Super Admin only)
const deleteSale = async (req, res) => {
  const session = await mongoose.startSession();
  const stockUpdates = [];
  let sale;

  try {
    await session.withTransaction(async () => {
      sale = await Sale.findById(req.params.id).session(session);
      if (!sale) throw new RequestError(404, 'Sale not found');

      // Restore stock if not already restored
      if (!sale.is_stock_restored) {
        for (const item of sale.items) {
          const product = await Product.findByIdAndUpdate(item.product, { $inc: { stock_quantity: item.quantity } }, { new: true, session });
          if (product) stockUpdates.push({ productId: product._id, newQuantity: product.stock_quantity });
        }
      }

      await Sale.findByIdAndDelete(req.params.id).session(session);

      if (sale.customer) {
        const User = require('../models/User');
        await User.findByIdAndUpdate(sale.customer, { $pull: { orderHistory: sale._id } }, { session });
      }
    });

    if (stockUpdates.length > 0) {
      const io = req.app.get('io');
      if (io) io.emit('stock_updated', stockUpdates);
    }

    res.json({ message: 'Sale deleted and stock restored' });
  } catch (err) {
    res.status(err.statusCode || 500).json({ message: err.message });
  } finally {
    session.endSession();
  }
};

module.exports = { createSale,  getSales,
  getWhatsappOrdersSummary,
  getMyOrders,
  getMyOrderById,
  getSaleById,
  getSaleReceipt,
  updateOrderStatus,
  updateOrderDetails,
  getAnalytics,
  deleteSale,
};
