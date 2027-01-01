
'use strict';

// ============================================================
// I-WAY ERP DATABASE LAYER
// ============================================================
// Supports:
// 1. Local SQLite database for development.
// 2. Turso/libSQL database for Vercel deployment.
// 3. Safe database initialization.
// 4. Transaction handling.
// 5. Password hashing and verification.
// 6. Compatibility with db-advanced.js migrations.
//
// Advanced ERP tables and migrations remain in db-advanced.js.
// ============================================================

const { createClient } = require('@libsql/client');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

// ------------------------------------------------------------
// DATABASE CONNECTION
// ------------------------------------------------------------

const onVercel = !!process.env.VERCEL;

let url = process.env.TURSO_DATABASE_URL;
let DB_FILE = null;

if (!url) {
  if (onVercel) {
    throw new Error(
      'TURSO_DATABASE_URL is not set. Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in Vercel project settings.'
    );
  }

  const DATA_DIR =
    process.env.IWAY_DATA_DIR ||
    path.join(__dirname, 'data');

  fs.mkdirSync(DATA_DIR, { recursive: true });

  DB_FILE = path.join(DATA_DIR, 'iway.db');
  url = 'file:' + DB_FILE;
}

const client = createClient({
  url,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// ------------------------------------------------------------
// DATABASE EXECUTOR
// ------------------------------------------------------------

function wrap(executor) {
  const execute = (sql, args) =>
    executor.execute({
      sql,
      args: (args || []).map((value) =>
        value === undefined ? null : value
      ),
    });

  const toObjects = (result) =>
    result.rows.map((row) => {
      const object = {};

      result.columns.forEach((column, index) => {
        object[column] = row[index];
      });

      return object;
    });

  return {
    async all(sql, ...args) {
      return toObjects(await execute(sql, args));
    },

    async get(sql, ...args) {
      return toObjects(await execute(sql, args))[0];
    },

    async run(sql, ...args) {
      const result = await execute(sql, args);

      return {
        changes: result.rowsAffected,
        lastInsertRowid:
          result.lastInsertRowid == null
            ? null
            : Number(result.lastInsertRowid),
      };
    },
  };
}

const db = wrap(client);

// ------------------------------------------------------------
// TRANSACTION HELPER
// ------------------------------------------------------------

async function tx(callback) {
  const transaction = await client.transaction('write');

  try {
    const result = await callback(wrap(transaction));

    await transaction.commit();

    return result;
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      // Transaction may already be closed.
    }

    throw error;
  } finally {
    transaction.close();
  }
}

// ------------------------------------------------------------
// CORE DATABASE SCHEMA
// ------------------------------------------------------------

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'cashier',
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT UNIQUE,
  barcode TEXT,
  name TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id),
  type TEXT NOT NULL DEFAULT 'trading',
  unit TEXT NOT NULL DEFAULT 'pcs',
  hsn TEXT,
  gst_rate REAL NOT NULL DEFAULT 0,
  mrp REAL NOT NULL DEFAULT 0,
  sale_price REAL NOT NULL DEFAULT 0,
  cost_price REAL NOT NULL DEFAULT 0,
  reorder_level REAL NOT NULL DEFAULT 0,
  track_expiry INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_products_barcode
ON products(barcode);

CREATE INDEX IF NOT EXISTS idx_products_name
ON products(name);

CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_no TEXT,
  expiry_date TEXT,
  qty REAL NOT NULL DEFAULT 0,
  cost_price REAL NOT NULL DEFAULT 0,
  source TEXT,
  source_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_batches_product
ON batches(product_id, expiry_date);

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  gstin TEXT,
  address TEXT,
  balance REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  balance REAL NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER REFERENCES suppliers(id),
  bill_no TEXT,
  date TEXT NOT NULL,
  taxable REAL NOT NULL DEFAULT 0,
  gst REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  paid REAL NOT NULL DEFAULT 0,
  notes TEXT,
  user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS purchase_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_id INTEGER REFERENCES batches(id),
  qty REAL NOT NULL,
  cost REAL NOT NULL,
  gst_rate REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_no TEXT UNIQUE NOT NULL,
  date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id),
  subtotal REAL NOT NULL DEFAULT 0,
  discount REAL NOT NULL DEFAULT 0,
  taxable REAL NOT NULL DEFAULT 0,
  gst REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  round_off REAL NOT NULL DEFAULT 0,
  paid REAL NOT NULL DEFAULT 0,
  payment_mode TEXT NOT NULL DEFAULT 'cash',
  cogs REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed',
  user_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sales_date
ON sales(date);

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_id INTEGER REFERENCES batches(id),
  name TEXT NOT NULL,
  unit TEXT,
  hsn TEXT,
  qty REAL NOT NULL,
  price REAL NOT NULL,
  gst_rate REAL NOT NULL DEFAULT 0,
  taxable REAL NOT NULL,
  gst REAL NOT NULL,
  total REAL NOT NULL,
  cost REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  party_type TEXT NOT NULL,
  party_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  mode TEXT NOT NULL DEFAULT 'cash',
  date TEXT NOT NULL,
  notes TEXT,
  user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS recipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id),
  output_qty REAL NOT NULL DEFAULT 1,
  other_cost REAL NOT NULL DEFAULT 0,
  shelf_life_days INTEGER,
  notes TEXT,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS recipe_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id)
    ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS production_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  runs REAL NOT NULL DEFAULT 1,
  qty_produced REAL NOT NULL,
  material_cost REAL NOT NULL DEFAULT 0,
  other_cost REAL NOT NULL DEFAULT 0,
  unit_cost REAL NOT NULL DEFAULT 0,
  batch_id INTEGER REFERENCES batches(id),
  date TEXT NOT NULL,
  notes TEXT,
  user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS production_consumption (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  production_id INTEGER NOT NULL
    REFERENCES production_orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty REAL NOT NULL,
  cost REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_id INTEGER REFERENCES batches(id),
  qty REAL NOT NULL,
  reason TEXT NOT NULL,
  cost REAL NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  notes TEXT,
  user_id INTEGER
);
`;

// ------------------------------------------------------------
// CORE BACKUP TABLES
// ------------------------------------------------------------

const BACKUP_TABLES = [
  'settings',
  'categories',
  'products',
  'batches',
  'suppliers',
  'customers',
  'purchases',
  'purchase_items',
  'sales',
  'sale_items',
  'payments',
  'recipes',
  'recipe_items',
  'production_orders',
  'production_consumption',
  'adjustments',
];

// ------------------------------------------------------------
// PASSWORD SECURITY
// ------------------------------------------------------------

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }

  const hash = crypto.scryptSync(password, salt, 64).toString('hex');

  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (
    typeof password !== 'string' ||
    typeof stored !== 'string'
  ) {
    return false;
  }

  const separator = stored.indexOf(':');

  if (separator <= 0) {
    return false;
  }

  const salt = stored.slice(0, separator);
  const storedHash = stored.slice(separator + 1);

  if (!/^[a-f0-9]{128}$/i.test(storedHash)) {
    return false;
  }

  try {
    const calculatedHash = crypto
      .scryptSync(password, salt, 64)
      .toString('hex');

    return crypto.timingSafeEqual(
      Buffer.from(storedHash, 'hex'),
      Buffer.from(calculatedHash, 'hex')
    );
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// SETTINGS HELPER
// ------------------------------------------------------------

async function getSettings(executor = db) {
  const result = {};

  const rows = await executor.all(
    'SELECT key, value FROM settings'
  );

  for (const row of rows) {
    result[row.key] = row.value;
  }

  return result;
}

// ------------------------------------------------------------
// INITIAL DATABASE SETUP
// ------------------------------------------------------------

async function init() {
  // Create all original/core tables.
  await client.executeMultiple(SCHEMA);

  // Create the initial administrator if no users exist.
  const users = await db.get(
    'SELECT COUNT(*) AS count FROM users'
  );

  if (Number(users.count) === 0) {
    let password = process.env.IWAY_ADMIN_PASSWORD;

    if (!password) {
      if (onVercel) {
        throw new Error(
          'Set IWAY_ADMIN_PASSWORD in Vercel project settings before the first visit.'
        );
      }

      password = 'admin123';
    }

    await db.run(
      `INSERT INTO users
        (username, name, password_hash, role)
       VALUES (?, ?, ?, ?)`,
      'admin',
      'Owner',
      hashPassword(password),
      'admin'
    );

    if (!onVercel) {
      console.log(
        'Created default user admin / ' +
        password +
        ' (change it after first login)'
      );
    }
  }

  // Default shop settings.
  const defaults = {
    shop_name: 'I-way',
    shop_tagline: 'Grocery & Daily Needs',
    address: '',
    phone: '',
    gstin: '',
    invoice_prefix: 'IW',
    receipt_footer: 'Thank you for shopping at I-way!',
    expiry_alert_days: '30',
    loyalty_per_100: '1',
  };

  for (const [key, value] of Object.entries(defaults)) {
    await db.run(
      `INSERT OR IGNORE INTO settings (key, value)
       VALUES (?, ?)`,
      key,
      value
    );
  }

  // Default product categories.
  const categories = await db.get(
    'SELECT COUNT(*) AS count FROM categories'
  );

  if (Number(categories.count) === 0) {
    const defaultCategories = [
      'Staples & Grains',
      'Oil & Ghee',
      'Spices & Masala',
      'Snacks & Biscuits',
      'Beverages',
      'Dairy & Eggs',
      'Household',
      'Personal Care',
      'Packed (In-house)',
      'Raw Materials',
    ];

    for (const category of defaultCategories) {
      await db.run(
        'INSERT INTO categories (name) VALUES (?)',
        category
      );
    }
  }
}

// ------------------------------------------------------------
// INITIALIZATION PROMISE
// ------------------------------------------------------------

let readyPromise = null;

function ready() {
  if (!readyPromise) {
    readyPromise = init().catch((error) => {
      // Allow a later request to retry initialization.
      readyPromise = null;
      throw error;
    });
  }

  return readyPromise;
}

// ------------------------------------------------------------
// EXPORTS
// ------------------------------------------------------------

module.exports = {
  db,
  tx,
  ready,
  hashPassword,
  verifyPassword,
  getSettings,
  BACKUP_TABLES,
  DB_FILE,
};
