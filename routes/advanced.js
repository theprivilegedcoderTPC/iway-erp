
'use strict';

const express = require('express');
const {
  db,
  tx,
} = require('../db');
const {
  ensureAdvancedSchema,
  writeAudit,
} = require('../db-advanced');

const router = express.Router();

const TZ = process.env.IWAY_TZ || 'Asia/Kolkata';

const today = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: TZ });

const r2 = (n) =>
  Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const r3 = (n) =>
  Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;

const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const clean = (value) =>
  value == null ? null : String(value).trim() || null;

class RouteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (message) => new RouteError(400, message);

const managerOnly = (req, res, next) => {
  if (!['admin', 'manager'].includes(req.user?.role)) {
    return next(new RouteError(403, 'Manager or admin permission required'));
  }
  next();
};

const adminOnly = (req, res, next) => {
  if (req.user?.role !== 'admin') {
    return next(new RouteError(403, 'Admin permission required'));
  }
  next();
};

const audit = async (req, action, entity, entityId, details = null) => {
  await writeAudit({
    user: req.user,
    action,
    entity,
    entityId,
    details,
    ip: req.ip || null,
  });
};

router.use(async (req, res, next) => {
  try {
    await ensureAdvancedSchema();
    next();
  } catch (error) {
    next(error);
  }
});

// ------------------------------------------------------------ HELD BILLS

router.get('/held-bills', async (req, res) => {
  const rows = await db.all(
    `SELECT h.*, c.name AS customer_name
     FROM held_bills h
     LEFT JOIN customers c ON c.id = h.customer_id
     WHERE h.user_id = ?
     ORDER BY h.updated_at DESC`,
    req.user.id
  );

  res.json(rows.map((row) => ({
    ...row,
    cart: JSON.parse(row.cart_json),
  })));
});

router.post('/held-bills', async (req, res) => {
  const body = req.body || {};
  if (!Array.isArray(body.cart)) {
    throw bad('A cart array is required');
  }

  const cartJson = JSON.stringify(body.cart);

  if (cartJson.length > 500000) {
    throw bad('Held bill is too large');
  }

  const result = await db.run(
    `INSERT INTO held_bills
      (customer_id, cart_json, notes, user_id, branch_id)
     VALUES (?, ?, ?, ?, ?)`,
    body.customer_id || null,
    cartJson,
    clean(body.notes),
    req.user.id,
    body.branch_id || null
  );

  await audit(req, 'held_bill.created', 'held_bill', result.lastInsertRowid);

  res.json({ id: result.lastInsertRowid });
});

router.put('/held-bills/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get(
    'SELECT * FROM held_bills WHERE id = ? AND user_id = ?',
    id,
    req.user.id
  );

  if (!row) {
    throw new RouteError(404, 'Held bill not found');
  }

  if (!Array.isArray(req.body?.cart)) {
    throw bad('A cart array is required');
  }

  const json = JSON.stringify(req.body.cart);

  if (json.length > 500000) {
    throw bad('Held bill is too large');
  }

  await db.run(
    `UPDATE held_bills
     SET customer_id = ?, cart_json = ?, notes = ?,
         updated_at = datetime('now')
     WHERE id = ? AND user_id = ?`,
    req.body.customer_id || null,
    json,
    clean(req.body.notes),
    id,
    req.user.id
  );

  await audit(req, 'held_bill.updated', 'held_bill', id);

  res.json({ ok: true });
});

router.delete('/held-bills/:id', async (req, res) => {
  const id = Number(req.params.id);

  const result = await db.run(
    'DELETE FROM held_bills WHERE id = ? AND user_id = ?',
    id,
    req.user.id
  );

  if (!result.changes) {
    throw new RouteError(404, 'Held bill not found');
  }

  await audit(req, 'held_bill.deleted', 'held_bill', id);

  res.json({ ok: true });
});

// ------------------------------------------------------------ SALES RETURNS

router.get('/sales-returns', managerOnly, async (req, res) => {
  const from = req.query.from || '0000-01-01';
  const to = req.query.to || '9999-12-31';

  res.json(await db.all(
    `SELECT r.*, s.invoice_no, c.name AS customer_name,
            u.name AS created_by
     FROM sales_returns r
     JOIN sales s ON s.id = r.sale_id
     LEFT JOIN customers c ON c.id = r.customer_id
     LEFT JOIN users u ON u.id = r.user_id
     WHERE r.return_date BETWEEN ? AND ?
     ORDER BY r.id DESC LIMIT 500`,
    from,
    to
  ));
});

router.post('/sales-returns', managerOnly, async (req, res) => {
  const body = req.body || {};
  const saleId = Number(body.sale_id);
  const items = Array.isArray(body.items) ? body.items : [];

  if (!saleId || !items.length) {
    throw bad('Sale and at least one return item are required');
  }

  const refundMode = body.refund_mode || 'store_credit';

  if (!['cash', 'upi', 'card', 'store_credit', 'udhaar_adjustment'].includes(refundMode)) {
    throw bad('Invalid refund mode');
  }

  const returnId = await tx(async (t) => {
    const sale = await t.get(
      `SELECT * FROM sales WHERE id = ? AND status = 'completed'`,
      saleId
    );

    if (!sale) {
      throw new RouteError(404, 'Completed sale not found');
    }

    let returnTotal = 0;
    const prepared = [];

    for (const item of items) {
      const saleItemId = Number(item.sale_item_id);
      const qty = r3(num(item.qty));

      if (!saleItemId || qty <= 0) {
        throw bad('Each return item needs a valid sale_item_id and positive quantity');
      }

      const original = await t.get(
        `SELECT si.*, b.expiry_date
         FROM sale_items si
         LEFT JOIN batches b ON b.id = si.batch_id
         WHERE si.id = ? AND si.sale_id = ?`,
        saleItemId,
        saleId
      );

      if (!original) {
        throw bad('A returned item does not belong to this invoice');
      }

      const remaining = r3(original.qty - num(original.returned_qty));

      if (qty > remaining + 0.0005) {
        throw bad(`Return quantity exceeds remaining quantity for ${original.name}`);
      }

      const ratio = original.qty > 0 ? qty / original.qty : 0;
      const taxable = r2(original.taxable * ratio);
      const gst = r2(original.gst * ratio);
      const total = r2(original.total * ratio);

      returnTotal = r2(returnTotal + total);

      // Expired goods must not re-enter sellable stock.
      const expired = original.expiry_date && original.expiry_date < today();
      const restock = item.restock !== false && !expired;

      prepared.push({
        original,
        qty,
        taxable,
        gst,
        total,
        restock,
      });
    }

    const returnNo = `SR-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    const result = await t.run(
      `INSERT INTO sales_returns
        (sale_id, customer_id, return_no, return_date, reason,
         refund_mode, refund_amount, notes, user_id, branch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sale.id,
      sale.customer_id,
      returnNo,
      today(),
      clean(body.reason),
      refundMode,
      returnTotal,
      clean(body.notes),
      req.user.id,
      body.branch_id || null
    );

    const id = Number(result.lastInsertRowid);

    for (const item of prepared) {
      const original = item.original;

      await t.run(
        `INSERT INTO sales_return_items
          (return_id, sale_item_id, product_id, batch_id, qty,
           unit_price, taxable, gst, total, restocked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        original.id,
        original.product_id,
        original.batch_id,
        item.qty,
        original.price,
        item.taxable,
        item.gst,
        item.total,
        item.restock ? 1 : 0
      );

      await t.run(
        'UPDATE sale_items SET returned_qty = returned_qty + ? WHERE id = ?',
        item.qty,
        original.id
      );

      if (item.restock) {
        await t.run(
          `INSERT INTO batches
            (product_id, batch_no, expiry_date, qty, cost_price,
             source, source_id, created_at)
           VALUES (?, ?, ?, ?, ?, 'sales_return', ?, datetime('now'))`,
          original.product_id,
          `RET-${id}-${original.product_id}`,
          original.expiry_date,
          item.qty,
          original.cost / Math.max(original.qty, 0.0001),
          id
        );
      }
    }

    await t.run(
      'UPDATE sales SET return_total = return_total + ? WHERE id = ?',
      returnTotal,
      sale.id
    );

    if (sale.customer_id && refundMode === 'udhaar_adjustment') {
      const customer = await t.get(
        'SELECT balance FROM customers WHERE id = ?',
        sale.customer_id
      );

      const adjustment = Math.min(
        returnTotal,
        Math.max(0, num(customer?.balance))
      );

      if (adjustment > 0) {
        await t.run(
          'UPDATE customers SET balance = ROUND(balance - ?, 2) WHERE id = ?',
          adjustment,
          sale.customer_id
        );
      }
    }

    // Cash refunds are recorded as negative cash movements.
    // Non-cash refunds are recorded against their actual tender mode.
    if (['cash', 'upi', 'card'].includes(refundMode)) {
      await t.run(
        `INSERT INTO sale_payments (sale_id, mode, amount, reference_no)
         VALUES (?, ?, ?, ?)`,
        sale.id,
        `refund_${refundMode}`,
        -returnTotal,
        clean(body.reference_no)
      );
    }

    return id;
  });

  await audit(req, 'sales_return.created', 'sales_return', returnId, {
    sale_id: saleId,
    refund_mode: refundMode,
  });

  res.json(await db.get(
    'SELECT * FROM sales_returns WHERE id = ?',
    returnId
  ));
});

// ------------------------------------------------------------ PURCHASE ORDERS

router.get('/purchase-orders', managerOnly, async (req, res) => {
  const rows = await db.all(
    `SELECT po.*, s.name AS supplier_name
     FROM purchase_orders po
     JOIN suppliers s ON s.id = po.supplier_id
     ORDER BY po.id DESC LIMIT 500`
  );

  res.json(rows);
});

router.get('/purchase-orders/:id', managerOnly, async (req, res) => {
  const id = Number(req.params.id);

  const order = await db.get(
    `SELECT po.*, s.name AS supplier_name
     FROM purchase_orders po
     JOIN suppliers s ON s.id = po.supplier_id
     WHERE po.id = ?`,
    id
  );

  if (!order) {
    throw new RouteError(404, 'Purchase order not found');
  }

  order.items = await db.all(
    `SELECT poi.*, p.name AS product_name, p.unit
     FROM purchase_order_items poi
     JOIN products p ON p.id = poi.product_id
     WHERE poi.order_id = ?
     ORDER BY poi.id`,
    id
  );

  res.json(order);
});

router.post('/purchase-orders', managerOnly, async (req, res) => {
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];
  const supplierId = Number(body.supplier_id);

  if (!supplierId || !items.length) {
    throw bad('Supplier and at least one product are required');
  }

  const id = await tx(async (t) => {
    const supplier = await t.get(
      'SELECT id FROM suppliers WHERE id = ? AND active = 1',
      supplierId
    );

    if (!supplier) {
      throw bad('Supplier not found or inactive');
    }

    const orderNo = `PO-${Date.now()}`;

    const result = await t.run(
      `INSERT INTO purchase_orders
        (supplier_id, order_no, order_date, expected_date, status,
         notes, user_id, branch_id)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`,
      supplierId,
      orderNo,
      body.order_date || today(),
      body.expected_date || null,
      clean(body.notes),
      req.user.id,
      body.branch_id || null
    );

    const orderId = Number(result.lastInsertRowid);
    let subtotal = 0;

    for (const item of items) {
      const product = await t.get(
        'SELECT id FROM products WHERE id = ? AND active = 1',
        Number(item.product_id)
      );

      const qty = r3(num(item.qty));
      const cost = r2(num(item.cost));
      const gst = num(item.gst_rate);

      if (!product || qty <= 0 || cost < 0 || gst < 0 || gst > 100) {
        throw bad('Invalid product, quantity, cost or GST rate in order');
      }

      const amount = r2(qty * cost * (1 + gst / 100));
      subtotal = r2(subtotal + amount);

      await t.run(
        `INSERT INTO purchase_order_items
          (order_id, product_id, qty, cost, gst_rate, amount)
         VALUES (?, ?, ?, ?, ?, ?)`,
        orderId,
        product.id,
        qty,
        cost,
        gst,
        amount
      );
    }

    await t.run(
      'UPDATE purchase_orders SET subtotal = ?, total = ? WHERE id = ?',
      subtotal,
      subtotal,
      orderId
    );

    return orderId;
  });

  await audit(req, 'purchase_order.created', 'purchase_order', id);

  res.json(await db.get(
    'SELECT * FROM purchase_orders WHERE id = ?',
    id
  ));
});

router.put('/purchase-orders/:id', managerOnly, async (req, res) => {
  const id = Number(req.params.id);
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];

  if (!items.length) {
    throw bad('At least one order item is required');
  }

  await tx(async (t) => {
    const order = await t.get(
      'SELECT * FROM purchase_orders WHERE id = ?',
      id
    );

    if (!order) {
      throw new RouteError(404, 'Purchase order not found');
    }

    if (!['draft', 'sent'].includes(order.status)) {
      throw bad('Only draft or sent orders can be edited');
    }

    await t.run(
      `UPDATE purchase_orders
       SET expected_date = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      body.expected_date || order.expected_date,
      clean(body.notes ?? order.notes),
      id
    );

    await t.run(
      'DELETE FROM purchase_order_items WHERE order_id = ?',
      id
    );

    let total = 0;

    for (const item of items) {
      const productId = Number(item.product_id);
      const qty = r3(num(item.qty));
      const cost = r2(num(item.cost));
      const gst = num(item.gst_rate);

      if (!productId || qty <= 0 || cost < 0 || gst < 0 || gst > 100) {
        throw bad('Invalid purchase order item');
      }

      const product = await t.get(
        'SELECT id FROM products WHERE id = ? AND active = 1',
        productId
      );

      if (!product) {
        throw bad('Product not found');
      }

      const amount = r2(qty * cost * (1 + gst / 100));
      total = r2(total + amount);

      await t.run(
        `INSERT INTO purchase_order_items
          (order_id, product_id, qty, cost, gst_rate, amount)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        productId,
        qty,
        cost,
        gst,
        amount
      );
    }

    await t.run(
      'UPDATE purchase_orders SET subtotal = ?, total = ? WHERE id = ?',
      total,
      total,
      id
    );
  });

  await audit(req, 'purchase_order.updated', 'purchase_order', id);

  res.json({ ok: true });
});

router.patch('/purchase-orders/:id/status', managerOnly, async (req, res) => {
  const id = Number(req.params.id);
  const status = req.body?.status;

  if (!['draft', 'sent', 'cancelled'].includes(status)) {
    throw bad('Status must be draft, sent or cancelled');
  }

  const order = await db.get(
    'SELECT * FROM purchase_orders WHERE id = ?',
    id
  );

  if (!order) {
    throw new RouteError(404, 'Purchase order not found');
  }

  if (order.status === 'received' || order.status === 'partially_received') {
    throw bad('A received order cannot be reset or cancelled');
  }

  await db.run(
    `UPDATE purchase_orders
     SET status = ?, updated_at = datetime('now')
     WHERE id = ?`,
    status,
    id
  );

  await audit(req, 'purchase_order.status_changed', 'purchase_order', id, {
    status,
  });

  res.json({ ok: true });
});

router.get('/reorder-list', managerOnly, async (req, res) => {
  res.json(await db.all(
    `SELECT p.id AS product_id, p.name, p.sku, p.barcode,
            p.unit, p.reorder_level, p.cost_price,
            COALESCE(SUM(b.qty), 0) AS stock,
            MAX(s.id) AS latest_supplier_id
     FROM products p
     LEFT JOIN batches b ON b.product_id = p.id
     LEFT JOIN purchase_items pi ON pi.product_id = p.id
     LEFT JOIN purchases pu ON pu.id = pi.purchase_id
     LEFT JOIN suppliers s ON s.id = pu.supplier_id
     WHERE p.active = 1 AND p.reorder_level > 0
     GROUP BY p.id
     HAVING stock <= p.reorder_level
     ORDER BY p.name`
  ));
});

router.post('/purchase-orders/:id/receive', managerOnly, async (req, res) => {
  const id = Number(req.params.id);
  const body = req.body || {};
  const received = Array.isArray(body.items) ? body.items : [];

  if (!received.length) {
    throw bad('Received items are required');
  }

  const purchaseId = await tx(async (t) => {
    const order = await t.get(
      'SELECT * FROM purchase_orders WHERE id = ?',
      id
    );

    if (!order || ['cancelled', 'received'].includes(order.status)) {
      throw bad('Purchase order cannot be received');
    }

    const purchaseItems = [];
    let taxable = 0;
    let gstTotal = 0;
    let total = 0;
    let allComplete = true;

    for (const item of received) {
      const orderItem = await t.get(
        `SELECT poi.*, p.name
         FROM purchase_order_items poi
         JOIN products p ON p.id = poi.product_id
         WHERE poi.id = ? AND poi.order_id = ?`,
        Number(item.order_item_id),
        id
      );

      if (!orderItem) {
        throw bad('An item does not belong to this purchase order');
      }

      const accepted = r3(num(item.qty));
      const damaged = r3(num(item.damaged_qty));

      if (accepted < 0 || damaged < 0) {
        throw bad('Received and damaged quantities cannot be negative');
      }

      const remaining = r3(
        orderItem.qty - orderItem.received_qty - orderItem.damaged_qty
      );

      if (accepted + damaged > remaining + 0.0005) {
        throw bad(`Received quantity exceeds the outstanding quantity for ${orderItem.name}`);
      }

      const rate = num(orderItem.gst_rate);
      const lineTaxable = r2(accepted * orderItem.cost);
      const lineGst = r2(lineTaxable * rate / 100);
      const lineTotal = r2(lineTaxable + lineGst);

      if (accepted > 0) {
        const batchId = Number(
          (await t.run(
            `INSERT INTO batches
              (product_id, batch_no, expiry_date, qty, cost_price,
               source, source_id, created_at)
             VALUES (?, ?, ?, ?, ?, 'purchase_order', ?, datetime('now'))`,
            orderItem.product_id,
            clean(item.batch_no) || `PO-${id}-${orderItem.product_id}`,
            item.expiry_date || null,
            accepted,
            orderItem.cost,
            id
          )).lastInsertRowid
        );

        purchaseItems.push({
          product_id: orderItem.product_id,
          batch_id: batchId,
          qty: accepted,
          cost: orderItem.cost,
          gst_rate: rate,
          amount: lineTotal,
          taxable: lineTaxable,
          gst: lineGst,
        });
      }

      await t.run(
        `UPDATE purchase_order_items
         SET received_qty = received_qty + ?,
             damaged_qty = damaged_qty + ?
         WHERE id = ?`,
        accepted,
        damaged,
        orderItem.id
      );

      taxable = r2(taxable + lineTaxable);
      gstTotal = r2(gstTotal + lineGst);
      total = r2(total + lineTotal);

      if (accepted + damaged + orderItem.received_qty < orderItem.qty - 0.0005) {
        allComplete = false;
      }
    }

    if (!purchaseItems.length) {
      throw bad('No accepted stock was received');
    }

    const purchaseResult = await t.run(
      `INSERT INTO purchases
        (supplier_id, bill_no, date, taxable, gst, total, paid,
         notes, user_id, created_at, order_id, status, due_date)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, datetime('now'), ?, 'completed', ?)`,
      order.supplier_id,
      clean(body.bill_no) || order.order_no,
      body.date || today(),
      taxable,
      gstTotal,
      total,
      clean(body.notes),
      req.user.id,
      id,
      body.due_date || null
    );

    const newPurchaseId = Number(purchaseResult.lastInsertRowid);

    for (const item of purchaseItems) {
      await t.run(
        `INSERT INTO purchase_items
          (purchase_id, product_id, batch_id, qty, cost, gst_rate, amount,
           received_qty, cgst, sgst, igst)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newPurchaseId,
        item.product_id,
        item.batch_id,
        item.qty,
        item.cost,
        item.gst_rate,
        item.amount,
        item.qty,
        r2(item.gst / 2),
        r2(item.gst / 2),
        0
      );
    }

    const supplier = await t.get(
      'SELECT balance FROM suppliers WHERE id = ?',
      order.supplier_id
    );

    await t.run(
      'UPDATE suppliers SET balance = ROUND(balance + ?, 2) WHERE id = ?',
      total,
      order.supplier_id
    );

    const outstanding = await t.all(
      `SELECT qty, received_qty, damaged_qty
       FROM purchase_order_items WHERE order_id = ?`,
      id
    );

    const completed = outstanding.every(
      (row) => row.received_qty + row.damaged_qty >= row.qty - 0.0005
    );

    await t.run(
      `UPDATE purchase_orders
       SET status = ?, updated_at = datetime('now')
       WHERE id = ?`,
      completed ? 'received' : 'partially_received',
      id
    );

    return newPurchaseId;
  });

  await audit(req, 'purchase_order.received', 'purchase_order', id, {
    purchase_id: purchaseId,
  });

  res.json({
    ok: true,
    purchase_id: purchaseId,
    purchase: await db.get('SELECT * FROM purchases WHERE id = ?', purchaseId),
  });
});

// ------------------------------------------------------------ SUPPLIER RETURNS

router.get('/supplier-returns', managerOnly, async (req, res) => {
  res.json(await db.all(
    `SELECT sr.*, s.name AS supplier_name
     FROM supplier_returns sr
     JOIN suppliers s ON s.id = sr.supplier_id
     ORDER BY sr.id DESC LIMIT 500`
  ));
});

router.post('/supplier-returns', managerOnly, async (req, res) => {
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];

  if (!items.length) {
    throw bad('At least one supplier return item is required');
  }

  const id = await tx(async (t) => {
    let supplierId = null;
    let purchaseId = null;
    let total = 0;
    const prepared = [];

    for (const item of items) {
      const purchaseItem = await t.get(
        `SELECT pi.*, p.supplier_id, b.qty AS batch_qty,
                b.cost_price AS batch_cost
         FROM purchase_items pi
         JOIN purchases p ON p.id = pi.purchase_id
         JOIN batches b ON b.id = pi.batch_id
         WHERE pi.id = ?`,
        Number(item.purchase_item_id)
      );

      if (!purchaseItem) {
        throw bad('Purchase item or its stock batch was not found');
      }

      if (supplierId && supplierId !== purchaseItem.supplier_id) {
        throw bad('A supplier return can contain items from only one supplier');
      }

      if (purchaseId && purchaseId !== purchaseItem.purchase_id) {
        throw bad('A supplier return can contain items from only one purchase invoice');
      }

      supplierId = purchaseItem.supplier_id;
      purchaseId = purchaseItem.purchase_id;

      const qty = r3(num(item.qty));
      const alreadyReturned = num(purchaseItem.returned_qty);

      if (qty <= 0 || qty > purchaseItem.qty - alreadyReturned + 0.0005) {
        throw bad('Supplier return quantity exceeds the remaining purchased quantity');
      }

      if (qty > purchaseItem.batch_qty + 0.0005) {
        throw bad('Cannot return stock that is no longer available in its original batch');
      }

      const cost = num(purchaseItem.cost);
      const amount = r2(qty * cost * (1 + num(purchaseItem.gst_rate) / 100));

      total = r2(total + amount);

      prepared.push({
        purchaseItem,
        qty,
        cost,
        amount,
      });
    }

    const returnNo = `SUPRET-${Date.now()}`;

    const result = await t.run(
      `INSERT INTO supplier_returns
        (supplier_id, purchase_id, return_no, return_date,
         reason, total, notes, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      supplierId,
      purchaseId,
      returnNo,
      today(),
      clean(body.reason),
      total,
      clean(body.notes),
      req.user.id
    );

    const returnId = Number(result.lastInsertRowid);

    for (const item of prepared) {
      await t.run(
        'UPDATE batches SET qty = qty - ? WHERE id = ?',
        item.qty,
        item.purchaseItem.batch_id
      );

      await t.run(
        'UPDATE purchase_items SET returned_qty = returned_qty + ? WHERE id = ?',
        item.qty,
        item.purchaseItem.id
      );

      await t.run(
        `INSERT INTO supplier_return_items
          (return_id, purchase_item_id, product_id, batch_id, qty, cost, amount)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        returnId,
        item.purchaseItem.id,
        item.purchaseItem.product_id,
        item.purchaseItem.batch_id,
        item.qty,
        item.cost,
        item.amount
      );
    }

    await t.run(
      'UPDATE suppliers SET balance = ROUND(balance - ?, 2) WHERE id = ?',
      total,
      supplierId
    );

    return returnId;
  });

  await audit(req, 'supplier_return.created', 'supplier_return', id);

  res.json(await db.get(
    'SELECT * FROM supplier_returns WHERE id = ?',
    id
  ));
});

// ------------------------------------------------------------ EXPENSES

router.get('/expenses', managerOnly, async (req, res) => {
  const from = req.query.from || '0000-01-01';
  const to = req.query.to || '9999-12-31';

  res.json(await db.all(
    `SELECT e.*, u.name AS created_by
     FROM expenses e
     LEFT JOIN users u ON u.id = e.user_id
     WHERE e.expense_date BETWEEN ? AND ?
     ORDER BY e.expense_date DESC, e.id DESC`,
    from,
    to
  ));
});

router.post('/expenses', managerOnly, async (req, res) => {
  const body = req.body || {};
  const amount = r2(num(body.amount));

  if (!clean(body.category) || amount <= 0) {
    throw bad('Expense category and a positive amount are required');
  }

  const result = await db.run(
    `INSERT INTO expenses
      (expense_date, category, description, amount, payment_mode,
       reference_no, branch_id, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    body.expense_date || today(),
    clean(body.category),
    clean(body.description),
    amount,
    body.payment_mode || 'cash',
    clean(body.reference_no),
    body.branch_id || null,
    req.user.id
  );

  await audit(req, 'expense.created', 'expense', result.lastInsertRowid);

  res.json({ id: result.lastInsertRowid });
});

router.put('/expenses/:id', managerOnly, async (req, res) => {
  const id = Number(req.params.id);
  const body = req.body || {};
  const existing = await db.get('SELECT * FROM expenses WHERE id = ?', id);

  if (!existing) {
    throw new RouteError(404, 'Expense not found');
  }

  const amount = r2(num(body.amount ?? existing.amount));

  if (amount <= 0) {
    throw bad('Expense amount must be positive');
  }

  await db.run(
    `UPDATE expenses
     SET expense_date = ?, category = ?, description = ?,
         amount = ?, payment_mode = ?, reference_no = ?,
         updated_at = datetime('now')
     WHERE id = ?`,
    body.expense_date || existing.expense_date,
    clean(body.category ?? existing.category),
    clean(body.description ?? existing.description),
    amount,
    body.payment_mode || existing.payment_mode,
    clean(body.reference_no ?? existing.reference_no),
    id
  );

  await audit(req, 'expense.updated', 'expense', id);

  res.json({ ok: true });
});

router.delete('/expenses/:id', managerOnly, async (req, res) => {
  const id = Number(req.params.id);

  const existing = await db.get('SELECT id FROM expenses WHERE id = ?', id);

  if (!existing) {
    throw new RouteError(404, 'Expense not found');
  }

  await db.run('DELETE FROM expenses WHERE id = ?', id);

  await audit(req, 'expense.deleted', 'expense', id);

  res.json({ ok: true });
});

router.get('/reports/expenses', managerOnly, async (req, res) => {
  const from = req.query.from || today().slice(0, 8) + '01';
  const to = req.query.to || today();

  const rows = await db.all(
    `SELECT category, SUM(amount) AS total, COUNT(*) AS entries
     FROM expenses
     WHERE expense_date BETWEEN ? AND ?
     GROUP BY category
     ORDER BY total DESC`,
    from,
    to
  );

  const total = r2(rows.reduce((sum, row) => sum + num(row.total), 0));

  res.json({ from, to, rows, total });
});

router.get('/reports/net-profit', managerOnly, async (req, res) => {
  const from = req.query.from || today().slice(0, 8) + '01';
  const to = req.query.to || today();

  const [sales, expenses] = await Promise.all([
    db.get(
      `SELECT
         COALESCE(SUM(total - COALESCE(return_total, 0)), 0) AS net_sales,
         COALESCE(SUM(cogs), 0) AS cogs
       FROM sales
       WHERE date BETWEEN ? AND ? AND status = 'completed'`,
      from,
      to
    ),
    db.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM expenses
       WHERE expense_date BETWEEN ? AND ?`,
      from,
      to
    ),
  ]);

  const grossProfit = r2(
    num(sales.net_sales) - num(sales.cogs)
  );

  res.json({
    from,
    to,
    net_sales: r2(sales.net_sales),
    cogs: r2(sales.cogs),
    gross_profit: grossProfit,
    expenses: r2(expenses.total),
    net_profit: r2(grossProfit - num(expenses.total)),
  });
});

// ------------------------------------------------------------ CASH CLOSING

async function calculateExpectedCash(date, userId, branchId) {
  const sales = await db.all(
    `SELECT sp.mode, SUM(sp.amount) AS amount
     FROM sale_payments sp
     JOIN sales s ON s.id = sp.sale_id
     WHERE s.date = ? AND s.user_id = ? AND s.status = 'completed'
       AND (? IS NULL OR s.branch_id = ?)
     GROUP BY sp.mode`,
    date,
    userId,
    branchId ?? null,
    branchId ?? null
  );

  let cash = 0;

  for (const row of sales) {
    if (row.mode === 'cash') {
      cash += num(row.amount);
    }
  }

  // Legacy invoices predate split tender records.
  const legacy = await db.get(
    `SELECT COALESCE(SUM(paid), 0) AS amount
     FROM sales
     WHERE date = ? AND user_id = ? AND status = 'completed'
       AND payment_mode = 'cash'
       AND id NOT IN (SELECT DISTINCT sale_id FROM sale_payments)
       AND (? IS NULL OR branch_id = ?)`,
    date,
    userId,
    branchId ?? null,
    branchId ?? null
  );

  cash += num(legacy.amount);

  const cashPayments = await db.get(
    `SELECT COALESCE(SUM(amount), 0) AS amount
     FROM payments
     WHERE date = ? AND user_id = ? AND mode = 'cash'
       AND party_type = 'customer'`,
    date,
    userId
  );

  const cashRefunds = await db.get(
    `SELECT COALESCE(SUM(-amount), 0) AS amount
     FROM sale_payments sp
     JOIN sales s ON s.id = sp.sale_id
     WHERE s.date = ? AND s.user_id = ?
       AND sp.mode = 'refund_cash'
       AND (? IS NULL OR s.branch_id = ?)`,
    date,
    userId,
    branchId ?? null,
    branchId ?? null
  );

  const expenses = await db.get(
    `SELECT COALESCE(SUM(amount), 0) AS amount
     FROM expenses
     WHERE expense_date = ? AND user_id = ?
       AND payment_mode = 'cash'
       AND (? IS NULL OR branch_id = ?)`,
    date,
    userId,
    branchId ?? null,
    branchId ?? null
  );

  return r2(
    cash +
    num(cashPayments.amount) -
    num(cashRefunds.amount) -
    num(expenses.amount)
  );
}

router.get('/cash-closing/expected', managerOnly, async (req, res) => {
  const date = req.query.date || today();
  const userId = req.query.user_id ? Number(req.query.user_id) : req.user.id;
  const branchId = req.query.branch_id ? Number(req.query.branch_id) : null;

  const expected = await calculateExpectedCash(date, userId, branchId);

  res.json({ date, user_id: userId, branch_id: branchId, expected_cash: expected });
});

router.post('/cash-closing', async (req, res) => {
  const body = req.body || {};
  const date = body.closing_date || today();
  const branchId = body.branch_id ? Number(body.branch_id) : null;
  const opening = r2(num(body.opening_cash));
  const counted = r2(num(body.counted_cash));

  if (opening < 0 || counted < 0) {
    throw bad('Opening and counted cash cannot be negative');
  }

  const expectedMovements = await calculateExpectedCash(
    date,
    req.user.id,
    branchId
  );

  const expected = r2(opening + expectedMovements);
  const difference = r2(counted - expected);

  const result = await tx(async (t) => {
    const existing = await t.get(
      `SELECT id FROM cash_closings
       WHERE closing_date = ? AND user_id = ?
         AND branch_id IS ?`,
      date,
      req.user.id,
      branchId
    );

    if (existing) {
      await t.run(
        `UPDATE cash_closings
         SET opening_cash = ?, expected_cash = ?, counted_cash = ?,
             difference = ?, notes = ?
         WHERE id = ?`,
        opening,
        expected,
        counted,
        difference,
        clean(body.notes),
        existing.id
      );

      return existing.id;
    }

    const inserted = await t.run(
      `INSERT INTO cash_closings
        (closing_date, user_id, branch_id, opening_cash,
         expected_cash, counted_cash, difference, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      date,
      req.user.id,
      branchId,
      opening,
      expected,
      counted,
      difference,
      clean(body.notes)
    );

    return inserted.lastInsertRowid;
  });

  await audit(req, 'cash_closing.saved', 'cash_closing', result, {
    date,
    expected,
    counted,
    difference,
  });

  res.json({
    id: result,
    date,
    opening_cash: opening,
    expected_cash: expected,
    counted_cash: counted,
    difference,
  });
});

router.get('/cash-closings', managerOnly, async (req, res) => {
  const from = req.query.from || '0000-01-01';
  const to = req.query.to || '9999-12-31';

  res.json(await db.all(
    `SELECT cc.*, u.name AS cashier
     FROM cash_closings cc
     JOIN users u ON u.id = cc.user_id
     WHERE cc.closing_date BETWEEN ? AND ?
     ORDER BY cc.closing_date DESC, cc.id DESC`,
    from,
    to
  ));
});

// ------------------------------------------------------------ AUDIT LOGS

router.get('/audit-logs', adminOnly, async (req, res) => {
  const limit = Math.min(
    500,
    Math.max(1, Number(req.query.limit) || 100)
  );

  res.json(await db.all(
    `SELECT * FROM audit_logs
     ORDER BY id DESC LIMIT ?`,
    limit
  ));
});

// ------------------------------------------------------------ SUPPLIER DUES

router.get('/supplier-dues', managerOnly, async (req, res) => {
  res.json(await db.all(
    `SELECT s.id, s.name, s.phone, s.balance,
            s.payment_terms_days,
            SUM(CASE WHEN p.total > p.paid
                     THEN p.total - p.paid ELSE 0 END) AS invoice_due
     FROM suppliers s
     LEFT JOIN purchases p ON p.supplier_id = s.id
     WHERE s.active = 1
     GROUP BY s.id
     HAVING s.balance > 0
     ORDER BY s.balance DESC`
  ));
});

// ------------------------------------------------------------ SUPPLIER PRICE HISTORY

router.get('/supplier-price-history/:productId', managerOnly, async (req, res) => {
  const productId = Number(req.params.productId);

  res.json(await db.all(
    `SELECT pi.id AS purchase_item_id, pi.cost, pi.qty,
            p.date, p.bill_no, s.id AS supplier_id, s.name AS supplier_name
     FROM purchase_items pi
     JOIN purchases p ON p.id = pi.purchase_id
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE pi.product_id = ?
     ORDER BY p.date DESC, pi.id DESC
     LIMIT 200`,
    productId
  ));
});

module.exports = router;
