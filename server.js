
'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');

const {
  db,
  tx,
  ready,
  hashPassword,
  verifyPassword,
  getSettings,
  BACKUP_TABLES,
} = require('./db');

const {
  ensureAdvancedSchema,
  ADVANCED_BACKUP_TABLES,
} = require('./db-advanced');

const advancedRouter = require('./routes/advanced');

const app = express();

app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ----------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (msg) => new HttpError(400, msg);

const r2 = (x) =>
  Math.round((Number(x) + Number.EPSILON) * 100) / 100;

const r3 = (x) =>
  Math.round((Number(x) + Number.EPSILON) * 1000) / 1000;

const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

const TZ = process.env.IWAY_TZ || 'Asia/Kolkata';

const today = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: TZ });

const nowStr = () =>
  new Date().toLocaleString('sv-SE', { timeZone: TZ });

const isDate = (s) =>
  typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

const addDays = (dateStr, days) => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const clean = (s) =>
  s === undefined || s === null
    ? null
    : String(s).trim() || null;

const isUnique = (e) =>
  /UNIQUE|constraint/i.test(String(e && e.message));

// ----------------------------------------------------------------
// Database initialization
// ----------------------------------------------------------------

// Initialize the original database and additive advanced migrations
// before processing API requests.
app.use('/api', async (req, res, next) => {
  try {
    await ready();
    await ensureAdvancedSchema();
    next();
  } catch (error) {
    next(error);
  }
});

// ----------------------------------------------------------------
// Authentication
// ----------------------------------------------------------------

async function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;

  if (!token) {
    throw new HttpError(401, 'Please log in');
  }

  const row = await db.get(
    `SELECT u.id, u.username, u.name, u.role
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND u.active = 1`,
    token
  );

  if (!row) {
    throw new HttpError(401, 'Session expired, please log in again');
  }

  req.user = row;
  req.token = token;

  next();
}

const need = (...roles) => (req, res, next) =>
  roles.includes(req.user.role)
    ? next()
    : next(new HttpError(403, 'You do not have permission to do this'));

const MGR = need('admin', 'manager');
const ADMIN = need('admin');

// This counter is per server instance. It is not a substitute for
// a distributed rate limiter in a multi-instance deployment.
const loginAttempts = new Map();

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};

  const key =
    req.ip + '|' + String(username || '').toLowerCase();

  const a = loginAttempts.get(key);

  if (
    a &&
    a.count >= 8 &&
    Date.now() - a.last < 5 * 60 * 1000
  ) {
    throw new HttpError(
      429,
      'Too many attempts. Try again in a few minutes.'
    );
  }

  const u = await db.get(
    'SELECT * FROM users WHERE username = ? AND active = 1',
    String(username || '').trim()
  );

  if (
    !u ||
    !verifyPassword(String(password || ''), u.password_hash)
  ) {
    loginAttempts.set(key, {
      count: (a?.count || 0) + 1,
      last: Date.now(),
    });

    throw new HttpError(401, 'Wrong username or password');
  }

  loginAttempts.delete(key);

  const token = crypto.randomBytes(32).toString('hex');

  await db.run(
    `INSERT INTO sessions (token, user_id, created_at)
     VALUES (?, ?, datetime('now'))`,
    token,
    u.id
  );

  db.run(
    "DELETE FROM sessions WHERE created_at < datetime('now','-14 days')"
  ).catch(() => {});

  res.json({
    token,
    user: {
      id: u.id,
      username: u.username,
      name: u.name,
      role: u.role,
    },
  });
});

// Everything below this middleware requires authentication.
app.use('/api', (req, res, next) =>
  req.path === '/login' ? next() : auth(req, res, next)
);

// ----------------------------------------------------------------
// User session
// ----------------------------------------------------------------

app.post('/api/logout', async (req, res) => {
  await db.run(
    'DELETE FROM sessions WHERE token = ?',
    req.token
  );

  res.json({ ok: true });
});

app.get('/api/me', async (req, res) => {
  res.json({
    user: req.user,
    settings: await getSettings(),
  });
});

app.post('/api/me/password', async (req, res) => {
  const { old_password, new_password } = req.body || {};

  if (!new_password || String(new_password).length < 6) {
    throw bad('New password must be at least 6 characters');
  }

  const u = await db.get(
    'SELECT * FROM users WHERE id = ?',
    req.user.id
  );

  if (
    !verifyPassword(
      String(old_password || ''),
      u.password_hash
    )
  ) {
    throw bad('Old password is wrong');
  }

  await db.run(
    'UPDATE users SET password_hash = ? WHERE id = ?',
    hashPassword(String(new_password)),
    u.id
  );

  res.json({ ok: true });
});

// ----------------------------------------------------------------
// Settings and users
// ----------------------------------------------------------------

app.get('/api/settings', async (req, res) => {
  res.json(await getSettings());
});

app.put('/api/settings', ADMIN, async (req, res) => {
  await tx(async (t) => {
    for (const [k, v] of Object.entries(req.body || {})) {
      await t.run(
        `INSERT INTO settings (key, value)
         VALUES (?, ?)
         ON CONFLICT(key)
         DO UPDATE SET value = excluded.value`,
        k,
        String(v ?? '')
      );
    }
  });

  res.json(await getSettings());
});

app.get('/api/users', ADMIN, async (req, res) => {
  res.json(
    await db.all(
      `SELECT id, username, name, role, active
       FROM users
       ORDER BY id`
    )
  );
});

app.post('/api/users', ADMIN, async (req, res) => {
  const { username, name, password, role } = req.body || {};

  if (!username || !name || !password) {
    throw bad('Username, name and password are required');
  }

  if (String(password).length < 6) {
    throw bad('Password must be at least 6 characters');
  }

  if (!['admin', 'manager', 'cashier'].includes(role)) {
    throw bad('Role must be admin, manager or cashier');
  }

  try {
    const r = await db.run(
      `INSERT INTO users (username, name, password_hash, role)
       VALUES (?, ?, ?, ?)`,
      String(username).trim(),
      String(name).trim(),
      hashPassword(String(password)),
      role
    );

    res.json({ id: r.lastInsertRowid });
  } catch (e) {
    if (isUnique(e)) {
      throw bad('That username already exists');
    }

    throw e;
  }
});

app.put('/api/users/:id', ADMIN, async (req, res) => {
  const id = Number(req.params.id);

  const u = await db.get(
    'SELECT * FROM users WHERE id = ?',
    id
  );

  if (!u) {
    throw new HttpError(404, 'User not found');
  }

  const { name, role, active, password } = req.body || {};

  if (
    id === req.user.id &&
    (
      active === 0 ||
      active === false ||
      (role && role !== 'admin')
    )
  ) {
    throw bad('You cannot deactivate or demote your own account');
  }

  if (password) {
    if (String(password).length < 6) {
      throw bad('Password must be at least 6 characters');
    }

    await db.run(
      'UPDATE users SET password_hash = ? WHERE id = ?',
      hashPassword(String(password)),
      id
    );

    await db.run(
      'DELETE FROM sessions WHERE user_id = ?',
      id
    );
  }

  await db.run(
    `UPDATE users
     SET name = ?, role = ?, active = ?
     WHERE id = ?`,
    name ?? u.name,
    role ?? u.role,
    active === undefined ? u.active : (active ? 1 : 0),
    id
  );

  res.json({ ok: true });
});

// ----------------------------------------------------------------
// Categories
// ----------------------------------------------------------------

app.get('/api/categories', async (req, res) => {
  res.json(
    await db.all(
      'SELECT * FROM categories ORDER BY name'
    )
  );
});

app.post('/api/categories', MGR, async (req, res) => {
  const name = clean(req.body?.name);

  if (!name) {
    throw bad('Category name is required');
  }

  try {
    const result = await db.run(
      'INSERT INTO categories (name) VALUES (?)',
      name
    );

    res.json({ id: result.lastInsertRowid });
  } catch (e) {
    if (isUnique(e)) {
      throw bad('Category already exists');
    }

    throw e;
  }
});

// ----------------------------------------------------------------
// Stock helpers
// ----------------------------------------------------------------

async function stockOf(x, productId) {
  const result = await x.get(
    `SELECT COALESCE(SUM(qty), 0) AS q
     FROM batches
     WHERE product_id = ?`,
    productId
  );

  return r3(result.q);
}

async function addBatch(
  x,
  productId,
  batchNo,
  expiry,
  qty,
  cost,
  source,
  sourceId
) {
  const result = await x.run(
    `INSERT INTO batches
      (product_id, batch_no, expiry_date, qty,
       cost_price, source, source_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    productId,
    batchNo || null,
    expiry || null,
    r3(qty),
    r2(cost),
    source,
    sourceId || null,
    nowStr()
  );

  return result.lastInsertRowid;
}

// First-expiry-first-out stock deduction.
async function deductFEFO(
  x,
  productId,
  qty,
  { skipExpired = true } = {}
) {
  qty = r3(qty);

  const rows = await x.all(
    `SELECT *
     FROM batches
     WHERE product_id = ?
       AND qty > 0.0005
       AND (? = 0 OR expiry_date IS NULL OR expiry_date >= ?)
     ORDER BY expiry_date IS NULL, expiry_date, id`,
    productId,
    skipExpired ? 1 : 0,
    today()
  );

  const available = r3(
    rows.reduce((sum, batch) => sum + batch.qty, 0)
  );

  if (available + 0.0005 < qty) {
    const p = await x.get(
      'SELECT name, unit FROM products WHERE id = ?',
      productId
    );

    throw bad(
      `Not enough stock for ${p.name}: need ${qty} ${p.unit}, ` +
      `available ${available} ${p.unit}` +
      (skipExpired ? ' (expired batches are excluded)' : '')
    );
  }

  const out = [];
  let left = qty;

  for (const batch of rows) {
    if (left <= 0.0005) break;

    const take = r3(Math.min(batch.qty, left));

    await x.run(
      'UPDATE batches SET qty = ? WHERE id = ?',
      r3(batch.qty - take),
      batch.id
    );

    out.push({
      batch_id: batch.id,
      qty: take,
      cost: batch.cost_price,
    });

    left = r3(left - take);
  }

  return out;
}

// ----------------------------------------------------------------
// Products
// ----------------------------------------------------------------

const PRODUCT_SELECT = `
  SELECT p.*,
    c.name AS category,
    COALESCE(
      (SELECT SUM(qty)
       FROM batches b
       WHERE b.product_id = p.id),
      0
    ) AS stock,
    (
      SELECT MIN(expiry_date)
      FROM batches b
      WHERE b.product_id = p.id
        AND b.qty > 0
        AND expiry_date IS NOT NULL
    ) AS next_expiry
  FROM products p
  LEFT JOIN categories c ON c.id = p.category_id
`;

app.get('/api/products', async (req, res) => {
  const {
    q,
    category_id,
    type,
    low,
    active,
    limit,
  } = req.query;

  const where = [];
  const args = [];

  if (active !== 'all') {
    where.push('p.active = 1');
  }

  if (q) {
    where.push(
      '(p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ?)'
    );

    const like = `%${String(q).trim()}%`;
    args.push(like, like, like);
  }

  if (category_id) {
    where.push('p.category_id = ?');
    args.push(Number(category_id));
  }

  if (type) {
    where.push('p.type = ?');
    args.push(type);
  }

  let rows = await db.all(
    PRODUCT_SELECT +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY p.name',
    ...args
  );

  if (low === '1') {
    rows = rows.filter(
      (p) => p.stock <= p.reorder_level
    );
  }

  if (limit) {
    rows = rows.slice(0, Number(limit));
  }

  res.json(
    rows.map((p) => ({
      ...p,
      stock: r3(p.stock),
    }))
  );
});

app.get('/api/products/barcode/:code', async (req, res) => {
  const p = await db.get(
    PRODUCT_SELECT +
      ` WHERE p.active = 1
        AND (p.barcode = ? OR p.sku = ?)
        LIMIT 1`,
    req.params.code,
    req.params.code
  );

  if (!p) {
    throw new HttpError(404, 'No product with that barcode');
  }

  res.json({
    ...p,
    stock: r3(p.stock),
  });
});

app.get('/api/products/:id', async (req, res) => {
  const p = await db.get(
    PRODUCT_SELECT + ' WHERE p.id = ?',
    Number(req.params.id)
  );

  if (!p) {
    throw new HttpError(404, 'Product not found');
  }

  p.batches = await db.all(
    `SELECT *
     FROM batches
     WHERE product_id = ? AND qty > 0
     ORDER BY expiry_date IS NULL, expiry_date, id`,
    p.id
  );

  res.json(p);
});

function productFields(b, existing = {}) {
  const name = clean(b.name ?? existing.name);

  if (!name) {
    throw bad('Product name is required');
  }

  const type = b.type ?? existing.type ?? 'trading';

  if (!['trading', 'raw', 'finished'].includes(type)) {
    throw bad('Type must be trading, raw or finished');
  }

  const gst = num(
    b.gst_rate ?? existing.gst_rate,
    0
  );

  if (![0, 0.25, 3, 5, 12, 18, 28].includes(gst)) {
    throw bad(
      'GST rate must be one of 0, 0.25, 3, 5, 12, 18, 28'
    );
  }

  const mrp = num(b.mrp ?? existing.mrp, 0);
  const sale = num(
    b.sale_price ?? existing.sale_price,
    0
  );

  if (mrp < 0 || sale < 0) {
    throw bad('Prices cannot be negative');
  }

  if (mrp && sale > mrp + 0.001) {
    throw bad('Selling price cannot be higher than MRP');
  }

  return {
    sku: clean(b.sku ?? existing.sku),
    barcode: clean(b.barcode ?? existing.barcode),
    name,
    type,
    category_id: b.category_id
      ? Number(b.category_id)
      : (existing.category_id ?? null),
    unit: clean(b.unit ?? existing.unit) || 'pcs',
    hsn: clean(b.hsn ?? existing.hsn),
    gst_rate: gst,
    mrp,
    sale_price: sale,
    cost_price: num(
      b.cost_price ?? existing.cost_price,
      0
    ),
    reorder_level: num(
      b.reorder_level ?? existing.reorder_level,
      0
    ),
    track_expiry:
      (b.track_expiry ?? existing.track_expiry ?? 1)
        ? 1
        : 0,
    active:
      (b.active ?? existing.active ?? 1)
        ? 1
        : 0,
  };
}

const PRODUCT_COLS = [
  'sku',
  'barcode',
  'name',
  'type',
  'category_id',
  'unit',
  'hsn',
  'gst_rate',
  'mrp',
  'sale_price',
  'cost_price',
  'reorder_level',
  'track_expiry',
  'active',
];

app.post('/api/products', MGR, async (req, res) => {
  const b = req.body || {};
  const f = productFields(b);

  const id = await tx(async (t) => {
    let productId;

    try {
      productId = (
        await t.run(
          `INSERT INTO products
            (${PRODUCT_COLS.join(',')}, created_at)
           VALUES
            (${PRODUCT_COLS.map(() => '?').join(',')}, ?)`,
          ...PRODUCT_COLS.map((c) => f[c]),
          nowStr()
        )
      ).lastInsertRowid;
    } catch (e) {
      if (isUnique(e)) {
        throw bad('That SKU is already used by another product');
      }

      throw e;
    }

    if (!f.sku) {
      await t.run(
        'UPDATE products SET sku = ? WHERE id = ?',
        'P' + String(productId).padStart(5, '0'),
        productId
      );
    }

    const openingQty = num(b.opening_qty, 0);

    if (openingQty > 0) {
      await addBatch(
        t,
        productId,
        clean(b.opening_batch) || 'OPEN',
        isDate(b.opening_expiry)
          ? b.opening_expiry
          : null,
        openingQty,
        f.cost_price,
        'opening'
      );
    }

    return productId;
  });

  res.json({ id });
});

app.put('/api/products/:id', MGR, async (req, res) => {
  const id = Number(req.params.id);

  const p = await db.get(
    'SELECT * FROM products WHERE id = ?',
    id
  );

  if (!p) {
    throw new HttpError(404, 'Product not found');
  }

  const f = productFields(req.body || {}, p);

  try {
    await db.run(
      `UPDATE products
       SET ${PRODUCT_COLS.map((c) => c + ' = ?').join(', ')}
       WHERE id = ?`,
      ...PRODUCT_COLS.map((c) => f[c]),
      id
    );
  } catch (e) {
    if (isUnique(e)) {
      throw bad('That SKU is already used by another product');
    }

    throw e;
  }

  res.json({ ok: true });
});

// ----------------------------------------------------------------
// Suppliers and customers
// ----------------------------------------------------------------

function partyRoutes(table, base, writeGuard) {
  app.get(`/api/${base}`, async (req, res) => {
    const q = req.query.q
      ? `%${req.query.q}%`
      : null;

    res.json(
      q
        ? await db.all(
            `SELECT *
             FROM ${table}
             WHERE active = 1
               AND (name LIKE ? OR phone LIKE ?)
             ORDER BY name`,
            q,
            q
          )
        : await db.all(
            `SELECT *
             FROM ${table}
             WHERE active = 1
             ORDER BY name`
          )
    );
  });

  app.post(`/api/${base}`, writeGuard, async (req, res) => {
    const b = req.body || {};
    const name = clean(b.name);

    if (!name) {
      throw bad('Name is required');
    }

    const phone = clean(b.phone);

    if (phone && !/^[0-9+\-\s]{7,15}$/.test(phone)) {
      throw bad('Phone number looks invalid');
    }

    const result =
      table === 'suppliers'
        ? await db.run(
            `INSERT INTO suppliers
              (name, phone, gstin, address)
             VALUES (?, ?, ?, ?)`,
            name,
            phone,
            clean(b.gstin),
            clean(b.address)
          )
        : await db.run(
            `INSERT INTO customers
              (name, phone, address)
             VALUES (?, ?, ?)`,
            name,
            phone,
            clean(b.address)
          );

    res.json({ id: result.lastInsertRowid });
  });

  app.put(`/api/${base}/:id`, writeGuard, async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};

    const row = await db.get(
      `SELECT * FROM ${table} WHERE id = ?`,
      id
    );

    if (!row) {
      throw new HttpError(404, 'Not found');
    }

    const name = clean(b.name ?? row.name);

    if (!name) {
      throw bad('Name is required');
    }

    const active =
      b.active === undefined
        ? row.active
        : (b.active ? 1 : 0);

    if (table === 'suppliers') {
      await db.run(
        `UPDATE suppliers
         SET name = ?, phone = ?, gstin = ?,
             address = ?, active = ?
         WHERE id = ?`,
        name,
        clean(b.phone ?? row.phone),
        clean(b.gstin ?? row.gstin),
        clean(b.address ?? row.address),
        active,
        id
      );
    } else {
      await db.run(
        `UPDATE customers
         SET name = ?, phone = ?, address = ?, active = ?
         WHERE id = ?`,
        name,
        clean(b.phone ?? row.phone),
        clean(b.address ?? row.address),
        active,
        id
      );
    }

    res.json({ ok: true });
  });

  app.get(`/api/${base}/:id/ledger`, async (req, res) => {
    const id = Number(req.params.id);

    const party = await db.get(
      `SELECT * FROM ${table} WHERE id = ?`,
      id
    );

    if (!party) {
      throw new HttpError(404, 'Not found');
    }

    const type =
      table === 'suppliers'
        ? 'supplier'
        : 'customer';

    const docs =
      table === 'suppliers'
        ? await db.all(
            `SELECT id, date, 'Purchase' AS kind,
                    COALESCE(bill_no, '#' || id) AS ref,
                    total AS amount, paid
             FROM purchases
             WHERE supplier_id = ?`,
            id
          )
        : await db.all(
            `SELECT id, date, 'Sale' AS kind,
                    invoice_no AS ref, total AS amount, paid
             FROM sales
             WHERE customer_id = ?
               AND status = 'completed'`,
            id
          );

    const pays = await db.all(
      `SELECT id, date, 'Payment' AS kind,
              COALESCE(notes, mode) AS ref,
              amount, 0 AS paid
       FROM payments
       WHERE party_type = ? AND party_id = ?`,
      type,
      id
    );

    const entries = [...docs, ...pays].sort(
      (a, b) =>
        (b.date + String(b.id)).localeCompare(
          a.date + String(a.id)
        )
    );

    res.json({ party, entries });
  });
}

partyRoutes('suppliers', 'suppliers', MGR);

// Cashiers may add customers at the counter.
partyRoutes(
  'customers',
  'customers',
  (req, res, next) => next()
);

// ----------------------------------------------------------------
// Customer and supplier payments
// ----------------------------------------------------------------

app.post('/api/payments', async (req, res) => {
  const {
    party_type,
    party_id,
    amount,
    mode,
    notes,
  } = req.body || {};

  const date = isDate(req.body?.date)
    ? req.body.date
    : today();

  if (!['customer', 'supplier'].includes(party_type)) {
    throw bad('party_type must be customer or supplier');
  }

  if (
    party_type === 'supplier' &&
    req.user.role === 'cashier'
  ) {
    throw new HttpError(
      403,
      'You do not have permission to do this'
    );
  }

  const amt = r2(num(amount));

  if (amt <= 0) {
    throw bad('Amount must be greater than zero');
  }

  const table =
    party_type === 'customer'
      ? 'customers'
      : 'suppliers';

  const balance = await tx(async (t) => {
    const party = await t.get(
      `SELECT * FROM ${table} WHERE id = ?`,
      Number(party_id)
    );

    if (!party) {
      throw new HttpError(404, 'Party not found');
    }

    if (amt > party.balance + 0.005) {
      throw bad(
        `Amount is more than the outstanding balance (${r2(party.balance)})`
      );
    }

    await t.run(
      `INSERT INTO payments
        (party_type, party_id, amount, mode, date, notes, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      party_type,
      party.id,
      amt,
      mode || 'cash',
      date,
      clean(notes),
      req.user.id
    );

    await t.run(
      `UPDATE ${table}
       SET balance = ROUND(balance - ?, 2)
       WHERE id = ?`,
      amt,
      party.id
    );

    return r2(party.balance - amt);
  });

  res.json({ ok: true, balance });
});

// ----------------------------------------------------------------
// Purchases
// ----------------------------------------------------------------

app.post('/api/purchases', MGR, async (req, res) => {
  const b = req.body || {};

  const date = isDate(b.date)
    ? b.date
    : today();

  const items = Array.isArray(b.items)
    ? b.items
    : [];

  if (!items.length) {
    throw bad('Add at least one item');
  }

  const id = await tx(async (t) => {
    const supplier = b.supplier_id
      ? await t.get(
          'SELECT * FROM suppliers WHERE id = ?',
          Number(b.supplier_id)
        )
      : null;

    if (b.supplier_id && !supplier) {
      throw bad('Supplier not found');
    }

    const purchaseId = (
      await t.run(
        `INSERT INTO purchases
          (supplier_id, bill_no, date, notes, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        supplier?.id ?? null,
        clean(b.bill_no),
        date,
        clean(b.notes),
        req.user.id,
        nowStr()
      )
    ).lastInsertRowid;

    let taxable = 0;
    let total = 0;

    for (const it of items) {
      const p = await t.get(
        'SELECT * FROM products WHERE id = ?',
        Number(it.product_id)
      );

      if (!p) {
        throw bad('Product not found in items');
      }

      const qty = r3(num(it.qty));
      const cost = r2(num(it.cost));

      if (qty <= 0) {
        throw bad(
          `Quantity for ${p.name} must be greater than zero`
        );
      }

      if (cost < 0) {
        throw bad(`Cost for ${p.name} cannot be negative`);
      }

      const rate =
        it.gst_rate === undefined || it.gst_rate === ''
          ? p.gst_rate
          : num(it.gst_rate);

      const expiry = isDate(it.expiry_date)
        ? it.expiry_date
        : null;

      if (expiry && expiry < date) {
        throw bad(
          `${p.name}: expiry date is before the purchase date`
        );
      }

      const batchId = await addBatch(
        t,
        p.id,
        clean(it.batch_no) || `B${purchaseId}-${p.id}`,
        expiry,
        qty,
        cost,
        'purchase',
        purchaseId
      );

      const amount = r2(
        qty * cost * (1 + rate / 100)
      );

      await t.run(
        `INSERT INTO purchase_items
          (purchase_id, product_id, batch_id,
           qty, cost, gst_rate, amount)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        purchaseId,
        p.id,
        batchId,
        qty,
        cost,
        rate,
        amount
      );

      taxable += r2(qty * cost);
      total += amount;

      await t.run(
        `UPDATE products
         SET cost_price = ?,
             mrp = COALESCE(?, mrp),
             sale_price = COALESCE(?, sale_price)
         WHERE id = ?`,
        cost,
        it.mrp ? num(it.mrp) : null,
        it.sale_price ? num(it.sale_price) : null,
        p.id
      );
    }

    taxable = r2(taxable);
    total = r2(total);

    const paid = Math.min(
      total,
      r2(num(b.paid, 0))
    );

    if (paid < 0) {
      throw bad('Paid amount cannot be negative');
    }

    if (total - paid > 0.005 && !supplier) {
      throw bad(
        'Select a supplier to keep the unpaid balance on credit'
      );
    }

    await t.run(
      `UPDATE purchases
       SET taxable = ?, gst = ?, total = ?, paid = ?
       WHERE id = ?`,
      taxable,
      r2(total - taxable),
      total,
      paid,
      purchaseId
    );

    if (supplier) {
      await t.run(
        `UPDATE suppliers
         SET balance = ROUND(balance + ?, 2)
         WHERE id = ?`,
        r2(total - paid),
        supplier.id
      );
    }

    return purchaseId;
  });

  res.json({ id });
});

app.get('/api/purchases', MGR, async (req, res) => {
  const { from, to } = req.query;

  res.json(
    await db.all(
      `SELECT p.*, s.name AS supplier
       FROM purchases p
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       WHERE p.date BETWEEN ? AND ?
       ORDER BY p.date DESC, p.id DESC
       LIMIT 500`,
      from || '0000-01-01',
      to || '9999-12-31'
    )
  );
});

app.get('/api/purchases/:id', MGR, async (req, res) => {
  const p = await db.get(
    `SELECT p.*, s.name AS supplier
     FROM purchases p
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE p.id = ?`,
    Number(req.params.id)
  );

  if (!p) {
    throw new HttpError(404, 'Purchase not found');
  }

  p.items = await db.all(
    `SELECT i.*, pr.name, pr.unit,
            b.batch_no, b.expiry_date
     FROM purchase_items i
     JOIN products pr ON pr.id = i.product_id
     LEFT JOIN batches b ON b.id = i.batch_id
     WHERE i.purchase_id = ?`,
    p.id
  );

  res.json(p);
});

// ----------------------------------------------------------------
// Sales / POS
// ----------------------------------------------------------------

async function getInvoice(id) {
  const s = await db.get(
    `SELECT s.*,
            c.name AS customer_name,
            c.phone AS customer_phone,
            u.name AS cashier
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     LEFT JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`,
    id
  );

  if (!s) {
    return null;
  }

  s.items = await db.all(
    `SELECT product_id, name, unit, hsn, gst_rate,
            price, SUM(qty) qty, SUM(taxable) taxable,
            SUM(gst) gst, SUM(total) total
     FROM sale_items
     WHERE sale_id = ?
     GROUP BY product_id, price, gst_rate
     ORDER BY MIN(id)`,
    id
  );

  s.due = r2(s.total - s.paid);
  s.settings = await getSettings();

  return s;
}

app.post('/api/sales', async (req, res) => {
  const b = req.body || {};

  const items = Array.isArray(b.items)
    ? b.items
    : [];

  if (!items.length) {
    throw bad('The bill is empty');
  }

  const canOverride = req.user.role !== 'cashier';
  const date = today();
  const settings = await getSettings();

  const saleId = await tx(async (t) => {
    const customer = b.customer_id
      ? await t.get(
          'SELECT * FROM customers WHERE id = ?',
          Number(b.customer_id)
        )
      : null;

    if (b.customer_id && !customer) {
      throw bad('Customer not found');
    }

    // 1. Allocate stock using FEFO.
    const rows = [];

    for (const it of items) {
      const p = await t.get(
        `SELECT *
         FROM products
         WHERE id = ? AND active = 1`,
        Number(it.product_id)
      );

      if (!p) {
        throw bad('A product on the bill no longer exists');
      }

      if (p.type === 'raw') {
        throw bad(
          `${p.name} is a raw material and cannot be sold`
        );
      }

      const qty = r3(num(it.qty));

      if (qty <= 0) {
        throw bad(
          `Quantity for ${p.name} must be greater than zero`
        );
      }

      const price =
        canOverride &&
        it.price !== undefined &&
        it.price !== ''
          ? r2(num(it.price))
          : p.sale_price;

      if (price <= 0) {
        throw bad(
          `${p.name} has no selling price. Set one in Products.`
        );
      }

      const allocations = await deductFEFO(
        t,
        p.id,
        qty
      );

      for (const allocation of allocations) {
        rows.push({
          p,
          a: allocation,
          price,
        });
      }
    }

    // 2. Calculate totals.
    const gross = rows.map(
      (r) => r2(r.a.qty * r.price)
    );

    const subtotal = r2(
      gross.reduce((sum, value) => sum + value, 0)
    );

    let discount = Math.max(
      0,
      r2(num(b.discount))
    );

    if (!canOverride) {
      discount = Math.min(
        discount,
        r2(subtotal * 0.10)
      );
    }

    discount = Math.min(discount, subtotal);

    let given = 0;

    const net = gross.map((g, i) => {
      const share =
        i === gross.length - 1
          ? r2(discount - given)
          : r2(
              subtotal
                ? discount * g / subtotal
                : 0
            );

      given = r2(given + share);

      return r2(g - share);
    });

    const sumNet = r2(
      net.reduce((sum, value) => sum + value, 0)
    );

    const total = Math.round(sumNet);
    const roundOff = r2(total - sumNet);

    let paid =
      b.paid === undefined ||
      b.paid === null ||
      b.paid === ''
        ? (b.payment_mode === 'credit' ? 0 : total)
        : r2(num(b.paid));

    paid = Math.max(
      0,
      Math.min(paid, total)
    );

    const due = r2(total - paid);

    if (due > 0.005 && !customer) {
      throw bad(
        'Select a customer to sell on credit (udhaar)'
      );
    }

    let mode = [
      'cash',
      'upi',
      'card',
      'credit',
      'mixed',
    ].includes(b.payment_mode)
      ? b.payment_mode
      : 'cash';

    if (due > 0.005 && paid === 0) {
      mode = 'credit';
    }

    // 3. Create invoice.
    const temporaryInvoice =
      'T' + crypto.randomBytes(6).toString('hex');

    const sid = (
      await t.run(
        `INSERT INTO sales
          (invoice_no, date, created_at, customer_id,
           subtotal, discount, total, round_off,
           paid, payment_mode, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        temporaryInvoice,
        date,
        nowStr(),
        customer?.id ?? null,
        subtotal,
        discount,
        total,
        roundOff,
        paid,
        mode,
        req.user.id
      )
    ).lastInsertRowid;

    const prefix = settings.invoice_prefix || 'IW';

    await t.run(
      'UPDATE sales SET invoice_no = ? WHERE id = ?',
      `${prefix}-${String(sid).padStart(6, '0')}`,
      sid
    );

    let totalTaxable = 0;
    let totalGst = 0;
    let totalCogs = 0;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];

      const taxable = r2(
        net[i] / (1 + r.p.gst_rate / 100)
      );

      const gst = r2(net[i] - taxable);
      const cost = r2(r.a.qty * r.a.cost);

      totalTaxable += taxable;
      totalGst += gst;
      totalCogs += cost;

      await t.run(
        `INSERT INTO sale_items
          (sale_id, product_id, batch_id, name, unit,
           hsn, qty, price, gst_rate, taxable,
           gst, total, cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sid,
        r.p.id,
        r.a.batch_id,
        r.p.name,
        r.p.unit,
        r.p.hsn,
        r.a.qty,
        r.price,
        r.p.gst_rate,
        taxable,
        gst,
        net[i],
        cost
      );
    }

    await t.run(
      `UPDATE sales
       SET taxable = ?, gst = ?, cogs = ?
       WHERE id = ?`,
      r2(totalTaxable),
      r2(totalGst),
      r2(totalCogs),
      sid
    );

    // Record the paid tender for cash-closing calculations.
    // For mixed payments, the client should send the actual
    // payment split in a future payment-breakdown implementation.
    if (paid > 0) {
      await t.run(
        `INSERT INTO sale_payments
          (sale_id, mode, amount, reference_no)
         VALUES (?, ?, ?, ?)`,
        sid,
        mode,
        paid,
        clean(b.reference_no)
      );
    }

    if (customer) {
      const pts =
        Math.floor(total / 100) *
        num(settings.loyalty_per_100, 0);

      await t.run(
        `UPDATE customers
         SET balance = ROUND(balance + ?, 2),
             points = points + ?
         WHERE id = ?`,
        due,
        pts,
        customer.id
      );
    }

    return sid;
  });

  res.json(await getInvoice(saleId));
});

app.get('/api/sales', async (req, res) => {
  const { from, to, q } = req.query;

  res.json(
    await db.all(
      `SELECT s.id, s.invoice_no, s.date, s.created_at,
              s.total, s.paid, s.payment_mode, s.status,
              c.name AS customer
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.date BETWEEN ? AND ?
         AND (
           ? IS NULL OR
           s.invoice_no LIKE ? OR
           c.name LIKE ? OR
           c.phone LIKE ?
         )
       ORDER BY s.id DESC
       LIMIT 300`,
      from || today(),
      to || today(),
      q || null,
      `%${q}%`,
      `%${q}%`,
      `%${q}%`
    )
  );
});

app.get('/api/sales/:id', async (req, res) => {
  const inv = await getInvoice(
    Number(req.params.id)
  );

  if (!inv) {
    throw new HttpError(404, 'Invoice not found');
  }

  res.json(inv);
});

app.post('/api/sales/:id/void', MGR, async (req, res) => {
  const id = Number(req.params.id);
  const settings = await getSettings();

  await tx(async (t) => {
    const s = await t.get(
      'SELECT * FROM sales WHERE id = ?',
      id
    );

    if (!s) {
      throw new HttpError(404, 'Invoice not found');
    }

    if (s.status === 'void') {
      throw bad('This invoice is already cancelled');
    }

    const items = await t.all(
      'SELECT * FROM sale_items WHERE sale_id = ?',
      id
    );

    for (const it of items) {
      await t.run(
        'UPDATE batches SET qty = qty + ? WHERE id = ?',
        it.qty,
        it.batch_id
      );
    }

    if (s.customer_id) {
      const pts =
        Math.floor(s.total / 100) *
        num(settings.loyalty_per_100, 0);

      await t.run(
        `UPDATE customers
         SET balance = ROUND(balance - ?, 2),
             points = MAX(0, points - ?)
         WHERE id = ?`,
        s.total - s.paid,
        pts,
        s.customer_id
      );
    }

    await t.run(
      "UPDATE sales SET status = 'void' WHERE id = ?",
      id
    );
  });

  res.json({ ok: true });
});

// ----------------------------------------------------------------
// Manufacturing
// ----------------------------------------------------------------

async function recipeDetail(id) {
  const r = await db.get(
    `SELECT r.*,
            p.name AS product_name,
            p.unit AS product_unit
     FROM recipes r
     JOIN products p ON p.id = r.product_id
     WHERE r.id = ?`,
    id
  );

  if (!r) {
    return null;
  }

  r.items = await db.all(
    `SELECT ri.id, ri.product_id, ri.qty,
            p.name, p.unit, p.cost_price,
            COALESCE(
              (
                SELECT SUM(qty)
                FROM batches b
                WHERE b.product_id = p.id
                  AND (
                    b.expiry_date IS NULL OR
                    b.expiry_date >= ?
                  )
              ),
              0
            ) AS stock
     FROM recipe_items ri
     JOIN products p ON p.id = ri.product_id
     WHERE ri.recipe_id = ?`,
    today(),
    id
  );

  r.material_cost = r2(
    r.items.reduce(
      (sum, item) => sum + item.qty * item.cost_price,
      0
    )
  );

  r.unit_cost_estimate = r.output_qty
    ? r2(
        (r.material_cost + r.other_cost) /
        r.output_qty
      )
    : 0;

  r.max_runs = r.items.length
    ? Math.floor(
        Math.min(
          ...r.items.map((item) =>
            item.qty
              ? item.stock / item.qty
              : Infinity
          )
        ) * 100
      ) / 100
    : 0;

  return r;
}

app.get('/api/recipes', async (req, res) => {
  const ids = await db.all(
    `SELECT id
     FROM recipes
     WHERE active = 1
     ORDER BY name`
  );

  res.json(
    await Promise.all(
      ids.map((r) => recipeDetail(r.id))
    )
  );
});

app.get('/api/recipes/:id', async (req, res) => {
  const r = await recipeDetail(
    Number(req.params.id)
  );

  if (!r) {
    throw new HttpError(404, 'Recipe not found');
  }

  res.json(r);
});

async function saveRecipe(id, b) {
  const name = clean(b.name);

  if (!name) {
    throw bad('Recipe name is required');
  }

  const prod = await db.get(
    'SELECT * FROM products WHERE id = ?',
    Number(b.product_id)
  );

  if (!prod) {
    throw bad('Choose the finished product this recipe makes');
  }

  if (prod.type !== 'finished') {
    throw bad('The output product must have type "finished"');
  }

  const items = Array.isArray(b.items)
    ? b.items
    : [];

  if (!items.length) {
    throw bad('Add at least one raw material');
  }

  const outQty = num(b.output_qty, 1);

  if (outQty <= 0) {
    throw bad('Output quantity must be greater than zero');
  }

  const seen = new Set();

  for (const it of items) {
    const rp = await db.get(
      'SELECT * FROM products WHERE id = ?',
      Number(it.product_id)
    );

    if (!rp) {
      throw bad('A raw material was not found');
    }

    if (rp.id === prod.id) {
      throw bad('A product cannot be an ingredient of itself');
    }

    if (rp.type === 'finished') {
      throw bad(
        `${rp.name} is a finished product; use raw or trading items as ingredients`
      );
    }

    if (seen.has(rp.id)) {
      throw bad(`${rp.name} is listed twice`);
    }

    seen.add(rp.id);

    if (num(it.qty) <= 0) {
      throw bad(
        `Quantity for ${rp.name} must be greater than zero`
      );
    }
  }

  const shelf = b.shelf_life_days
    ? Math.round(num(b.shelf_life_days))
    : null;

  return tx(async (t) => {
    if (id) {
      await t.run(
        `UPDATE recipes
         SET name = ?, product_id = ?, output_qty = ?,
             other_cost = ?, shelf_life_days = ?, notes = ?
         WHERE id = ?`,
        name,
        prod.id,
        outQty,
        num(b.other_cost),
        shelf,
        clean(b.notes),
        id
      );

      await t.run(
        'DELETE FROM recipe_items WHERE recipe_id = ?',
        id
      );
    } else {
      id = (
        await t.run(
          `INSERT INTO recipes
            (name, product_id, output_qty, other_cost,
             shelf_life_days, notes)
           VALUES (?, ?, ?, ?, ?, ?)`,
          name,
          prod.id,
          outQty,
          num(b.other_cost),
          shelf,
          clean(b.notes)
        )
      ).lastInsertRowid;
    }

    for (const it of items) {
      await t.run(
        `INSERT INTO recipe_items
          (recipe_id, product_id, qty)
         VALUES (?, ?, ?)`,
        id,
        Number(it.product_id),
        num(it.qty)
      );
    }

    return id;
  });
}

app.post('/api/recipes', MGR, async (req, res) => {
  res.json({
    id: await saveRecipe(null, req.body || {}),
  });
});

app.put('/api/recipes/:id', MGR, async (req, res) => {
  const exists = await db.get(
    'SELECT 1 AS x FROM recipes WHERE id = ?',
    Number(req.params.id)
  );

  if (!exists) {
    throw new HttpError(404, 'Recipe not found');
  }

  res.json({
    id: await saveRecipe(
      Number(req.params.id),
      req.body || {}
    ),
  });
});

app.delete('/api/recipes/:id', MGR, async (req, res) => {
  await db.run(
    'UPDATE recipes SET active = 0 WHERE id = ?',
    Number(req.params.id)
  );

  res.json({ ok: true });
});

app.post('/api/production', MGR, async (req, res) => {
  const b = req.body || {};

  const runs = num(b.runs, 1);

  if (runs <= 0) {
    throw bad('Number of runs must be greater than zero');
  }

  const date = isDate(b.date)
    ? b.date
    : today();

  const id = await tx(async (t) => {
    const recipe = await t.get(
      `SELECT *
       FROM recipes
       WHERE id = ? AND active = 1`,
      Number(b.recipe_id)
    );

    if (!recipe) {
      throw bad('Recipe not found');
    }

    const ingredients = await t.all(
      'SELECT * FROM recipe_items WHERE recipe_id = ?',
      recipe.id
    );

    const qtyOut = r3(
      recipe.output_qty * runs
    );

    const productionId = (
      await t.run(
        `INSERT INTO production_orders
          (recipe_id, product_id, runs, qty_produced,
           date, notes, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        recipe.id,
        recipe.product_id,
        runs,
        qtyOut,
        date,
        clean(b.notes),
        req.user.id,
        nowStr()
      )
    ).lastInsertRowid;

    let material = 0;

    for (const ing of ingredients) {
      const needQty = r3(ing.qty * runs);
      let cost = 0;

      const allocations = await deductFEFO(
        t,
        ing.product_id,
        needQty
      );

      for (const a of allocations) {
        cost += a.qty * a.cost;
      }

      cost = r2(cost);
      material += cost;

      await t.run(
        `INSERT INTO production_consumption
          (production_id, product_id, qty, cost)
         VALUES (?, ?, ?, ?)`,
        productionId,
        ing.product_id,
        needQty,
        cost
      );
    }

    material = r2(material);

    const other = r2(
      recipe.other_cost * runs
    );

    const unitCost = r2(
      (material + other) / qtyOut
    );

    const expiry = recipe.shelf_life_days
      ? addDays(date, recipe.shelf_life_days)
      : null;

    const batchId = await addBatch(
      t,
      recipe.product_id,
      `PR-${productionId}`,
      expiry,
      qtyOut,
      unitCost,
      'production',
      productionId
    );

    await t.run(
      `UPDATE production_orders
       SET material_cost = ?, other_cost = ?,
           unit_cost = ?, batch_id = ?
       WHERE id = ?`,
      material,
      other,
      unitCost,
      batchId,
      productionId
    );

    await t.run(
      'UPDATE products SET cost_price = ? WHERE id = ?',
      unitCost,
      recipe.product_id
    );

    return productionId;
  });

  res.json(
    await db.get(
      `SELECT po.*, p.name AS product_name, p.unit
       FROM production_orders po
       JOIN products p ON p.id = po.product_id
       WHERE po.id = ?`,
      id
    )
  );
});

app.get('/api/production', MGR, async (req, res) => {
  const { from, to } = req.query;

  res.json(
    await db.all(
      `SELECT po.*, p.name AS product_name,
              p.unit, r.name AS recipe_name
       FROM production_orders po
       JOIN products p ON p.id = po.product_id
       JOIN recipes r ON r.id = po.recipe_id
       WHERE po.date BETWEEN ? AND ?
       ORDER BY po.id DESC
       LIMIT 300`,
      from || '0000-01-01',
      to || '9999-12-31'
    )
  );
});

// ----------------------------------------------------------------
// Stock adjustments
// ----------------------------------------------------------------

app.post('/api/adjustments', MGR, async (req, res) => {
  const b = req.body || {};
  const qty = r3(num(b.qty));

  if (!qty) {
    throw bad('Enter a quantity (negative to remove stock)');
  }

  const reason = [
    'damaged',
    'expired',
    'count',
    'other',
  ].includes(b.reason)
    ? b.reason
    : 'other';

  const stock = await tx(async (t) => {
    const p = await t.get(
      'SELECT * FROM products WHERE id = ?',
      Number(b.product_id)
    );

    if (!p) {
      throw bad('Product not found');
    }

    let cost = 0;
    let batchId = null;

    if (qty < 0) {
      if (b.batch_id) {
        const bt = await t.get(
          `SELECT *
           FROM batches
           WHERE id = ? AND product_id = ?`,
          Number(b.batch_id),
          p.id
        );

        if (!bt) {
          throw bad('Batch not found');
        }

        if (bt.qty + 0.0005 < -qty) {
          throw bad(
            `Batch only has ${bt.qty} ${p.unit}`
          );
        }

        await t.run(
          'UPDATE batches SET qty = ? WHERE id = ?',
          r3(bt.qty + qty),
          bt.id
        );

        cost = r2(-qty * bt.cost_price);
        batchId = bt.id;
      } else {
        const allocations = await deductFEFO(
          t,
          p.id,
          -qty,
          { skipExpired: false }
        );

        for (const a of allocations) {
          cost += a.qty * a.cost;
        }

        cost = r2(cost);
      }
    } else {
      batchId = await addBatch(
        t,
        p.id,
        'ADJ',
        isDate(b.expiry_date)
          ? b.expiry_date
          : null,
        qty,
        p.cost_price,
        'adjustment'
      );

      cost = r2(qty * p.cost_price);
    }

    await t.run(
      `INSERT INTO adjustments
        (product_id, batch_id, qty, reason,
         cost, date, notes, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      p.id,
      batchId,
      qty,
      reason,
      cost,
      today(),
      clean(b.notes),
      req.user.id
    );

    return stockOf(t, p.id);
  });

  res.json({ ok: true, stock });
});

app.get('/api/adjustments', MGR, async (req, res) => {
  res.json(
    await db.all(
      `SELECT a.*, p.name, p.unit
       FROM adjustments a
       JOIN products p ON p.id = a.product_id
       ORDER BY a.id DESC
       LIMIT 200`
    )
  );
});

// ----------------------------------------------------------------
// Dashboard report
// ----------------------------------------------------------------

app.get('/api/reports/dashboard', async (req, res) => {
  const t = today();
  const monthStart = t.slice(0, 8) + '01';

  const settings = await getSettings();

  const alertDays = num(
    settings.expiry_alert_days,
    30
  );

  const one = (sql, ...args) =>
    db.get(sql, ...args);

  const [
    day,
    month,
    lowRows,
    expSoon,
    expired,
    series,
    top,
    recv,
    pay,
    val,
  ] = await Promise.all([
    one(
      `SELECT COUNT(*) bills,
              COALESCE(SUM(total), 0) total,
              COALESCE(SUM(taxable - cogs), 0) profit
       FROM sales
       WHERE date = ? AND status = 'completed'`,
      t
    ),

    one(
      `SELECT COUNT(*) bills,
              COALESCE(SUM(total), 0) total,
              COALESCE(SUM(taxable - cogs), 0) profit
       FROM sales
       WHERE date >= ? AND status = 'completed'`,
      monthStart
    ),

    db.all(
      PRODUCT_SELECT +
        ' WHERE p.active = 1 AND p.reorder_level > 0'
    ),

    one(
      `SELECT COUNT(*) c
       FROM batches
       WHERE qty > 0
         AND expiry_date IS NOT NULL
         AND expiry_date >= ?
         AND expiry_date <= ?`,
      t,
      addDays(t, alertDays)
    ),

    one(
      `SELECT COUNT(*) c
       FROM batches
       WHERE qty > 0
         AND expiry_date IS NOT NULL
         AND expiry_date < ?`,
      t
    ),

    db.all(
      `SELECT date,
              COALESCE(SUM(total), 0) total
       FROM sales
       WHERE date >= ? AND status = 'completed'
       GROUP BY date`,
      addDays(t, -6)
    ),

    db.all(
      `SELECT si.name,
              SUM(si.qty) qty,
              SUM(si.total) total
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.date >= ?
         AND s.status = 'completed'
       GROUP BY si.product_id
       ORDER BY total DESC
       LIMIT 5`,
      monthStart
    ),

    one(
      'SELECT COALESCE(SUM(balance), 0) v FROM customers'
    ),

    one(
      'SELECT COALESCE(SUM(balance), 0) v FROM suppliers'
    ),

    one(
      `SELECT COALESCE(SUM(qty * cost_price), 0) v
       FROM batches
       WHERE qty > 0`
    ),
  ]);

  const days = [];

  for (let i = 6; i >= 0; i--) {
    const d = addDays(t, -i);

    days.push({
      date: d,
      total:
        series.find((x) => x.date === d)?.total || 0,
    });
  }

  res.json({
    today: day,
    month,
    low_stock: lowRows.filter(
      (p) => p.stock <= p.reorder_level
    ).length,
    expiring_soon: expSoon.c,
    expired: expired.c,
    alert_days: alertDays,
    receivable: r2(recv.v),
    payable: r2(pay.v),
    stock_value: r2(val.v),
    last7: days,
    top_products: top,
  });
});

// ----------------------------------------------------------------
// Sales report
// ----------------------------------------------------------------

app.get('/api/reports/sales', MGR, async (req, res) => {
  const from =
    req.query.from ||
    today().slice(0, 8) + '01';

  const to =
    req.query.to ||
    today();

  const [daily, modes, items] = await Promise.all([
    db.all(
      `SELECT date,
              COUNT(*) bills,
              SUM(taxable) taxable,
              SUM(gst) gst,
              SUM(total) total,
              SUM(cogs) cogs,
              SUM(taxable - cogs) profit
       FROM sales
       WHERE date BETWEEN ? AND ?
         AND status = 'completed'
       GROUP BY date
       ORDER BY date`,
      from,
      to
    ),

    db.all(
      `SELECT payment_mode,
              COUNT(*) bills,
              SUM(total) total,
              SUM(paid) paid
       FROM sales
       WHERE date BETWEEN ? AND ?
         AND status = 'completed'
       GROUP BY payment_mode`,
      from,
      to
    ),

    db.all(
      `SELECT si.name, si.unit,
              SUM(si.qty) qty,
              SUM(si.total) total,
              SUM(si.taxable - si.cost) profit
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.date BETWEEN ? AND ?
         AND s.status = 'completed'
       GROUP BY si.product_id
       ORDER BY total DESC
       LIMIT 25`,
      from,
      to
    ),
  ]);

  const sum = (key) =>
    r2(
      daily.reduce(
        (total, row) => total + (row[key] || 0),
        0
      )
    );

  res.json({
    from,
    to,
    daily,
    modes,
    items,
    totals: {
      bills: daily.reduce(
        (total, row) => total + row.bills,
        0
      ),
      taxable: sum('taxable'),
      gst: sum('gst'),
      total: sum('total'),
      cogs: sum('cogs'),
      profit: sum('profit'),
    },
  });
});

// ----------------------------------------------------------------
// GST report
// ----------------------------------------------------------------

app.get('/api/reports/gst', MGR, async (req, res) => {
  const from =
    req.query.from ||
    today().slice(0, 8) + '01';

  const to =
    req.query.to ||
    today();

  const [outRows, inRows] = await Promise.all([
    db.all(
      `SELECT si.gst_rate rate,
              SUM(si.taxable) taxable,
              SUM(si.gst) gst,
              SUM(si.total) total
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.date BETWEEN ? AND ?
         AND s.status = 'completed'
       GROUP BY si.gst_rate
       ORDER BY si.gst_rate`,
      from,
      to
    ),

    db.all(
      `SELECT pi.gst_rate rate,
              SUM(pi.qty * pi.cost) taxable,
              SUM(pi.amount - pi.qty * pi.cost) gst,
              SUM(pi.amount) total
       FROM purchase_items pi
       JOIN purchases p ON p.id = pi.purchase_id
       WHERE p.date BETWEEN ? AND ?
       GROUP BY pi.gst_rate
       ORDER BY pi.gst_rate`,
      from,
      to
    ),
  ]);

  const out = outRows.map((r) => ({
    ...r,
    taxable: r2(r.taxable),
    gst: r2(r.gst),
    cgst: r2(r.gst / 2),
    sgst: r2(r.gst / 2),
    total: r2(r.total),
  }));

  const inp = inRows.map((r) => ({
    ...r,
    taxable: r2(r.taxable),
    gst: r2(r.gst),
    total: r2(r.total),
  }));

  const sum = (arr, key) =>
    r2(
      arr.reduce(
        (total, row) => total + row[key],
        0
      )
    );

  res.json({
    from,
    to,
    output: out,
    input: inp,
    output_gst: sum(out, 'gst'),
    input_gst: sum(inp, 'gst'),
    net_payable: r2(
      sum(out, 'gst') - sum(inp, 'gst')
    ),
  });
});

// ----------------------------------------------------------------
// Stock report
// ----------------------------------------------------------------

app.get('/api/reports/stock', async (req, res) => {
  const t = today();

  const alertDays = num(
    (await getSettings()).expiry_alert_days,
    30
  );

  const products = (
    await db.all(
      PRODUCT_SELECT +
        ' WHERE p.active = 1 ORDER BY p.name'
    )
  ).map((p) => ({
    ...p,
    stock: r3(p.stock),
    value: r2(p.stock * p.cost_price),
  }));

  const batches = (
    await db.all(
      `SELECT b.*, p.name, p.unit
       FROM batches b
       JOIN products p ON p.id = b.product_id
       WHERE b.qty > 0
         AND b.expiry_date IS NOT NULL
       ORDER BY b.expiry_date`
    )
  ).map((b) => ({
    ...b,
    status:
      b.expiry_date < t
        ? 'expired'
        : (
            b.expiry_date <= addDays(t, alertDays)
              ? 'soon'
              : 'ok'
          ),
    value: r2(b.qty * b.cost_price),
  }));

  res.json({
    products,
    low: products.filter(
      (p) =>
        p.reorder_level > 0 &&
        p.stock <= p.reorder_level
    ),
    expiry: batches.filter(
      (b) => b.status !== 'ok'
    ),
    total_value: r2(
      products.reduce(
        (sum, p) => sum + p.value,
        0
      )
    ),
  });
});

// ----------------------------------------------------------------
// Backup
// ----------------------------------------------------------------

app.get('/api/backup', ADMIN, async (req, res) => {
  await ensureAdvancedSchema();

  const out = {
    app: 'iway-erp',
    exported_at: nowStr(),
    tables: {},
  };

  const allTables = [
    ...new Set([
      ...BACKUP_TABLES,
      ...ADVANCED_BACKUP_TABLES,
    ]),
  ];

  for (const tableName of allTables) {
    // Table names are from fixed internal allowlists, not request input.
    out.tables[tableName] = await db.all(
      `SELECT * FROM "${tableName}"`
    );
  }

  res.setHeader(
    'Content-Disposition',
    `attachment; filename="iway-backup-${today()}.json"`
  );

  res.json(out);
});

// ----------------------------------------------------------------
// Advanced ERP routes
// ----------------------------------------------------------------

// Mounted after the authentication middleware.
// Example: GET /api/advanced/held-bills
app.use('/api/advanced', advancedRouter);

// ----------------------------------------------------------------
// 404 and error handling
// ----------------------------------------------------------------

app.use('/api', (req, res) => {
  res.status(404).json({
    error: 'Not found',
  });
});

app.use((err, req, res, next) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({
      error: err.message,
    });
  }

  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: 'Invalid JSON',
    });
  }

  // Advanced router errors use their own RouteError class.
  if (
    err &&
    Number.isInteger(err.status) &&
    err.status >= 400 &&
    err.status < 600
  ) {
    return res.status(err.status).json({
      error: err.message || 'Request failed',
    });
  }

  console.error(err);

  res.status(500).json({
    error: 'Something went wrong on the server',
  });
});

// ----------------------------------------------------------------
// Start server
// ----------------------------------------------------------------

const PORT = process.env.PORT || 3000;

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `I-way ERP running on http://localhost:${PORT}`
    );
  });
}

module.exports = app;
