
'use strict';

// Additive database migrations for I-way ERP.
// Safe to run repeatedly. Existing tables and records are preserved.

const { db } = require('./db');

const ADVANCED_BACKUP_TABLES = [
  'branches',
  'held_bills',
  'sales_returns',
  'sales_return_items',
  'purchase_orders',
  'purchase_order_items',
  'supplier_returns',
  'supplier_return_items',
  'expenses',
  'cash_closings',
  'audit_logs',
  'purchase_attachments',
  'loyalty_redemptions',
  'notification_queue',
  'sale_payments',
];

const TABLES = [
  `CREATE TABLE IF NOT EXISTS branches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    code TEXT UNIQUE,
    address TEXT,
    phone TEXT,
    gstin TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS held_bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER,
    cart_json TEXT NOT NULL,
    notes TEXT,
    user_id INTEGER,
    branch_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS sales_returns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL,
    customer_id INTEGER,
    return_no TEXT NOT NULL UNIQUE,
    return_date TEXT NOT NULL,
    reason TEXT,
    refund_mode TEXT NOT NULL DEFAULT 'store_credit',
    refund_amount REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    notes TEXT,
    user_id INTEGER,
    branch_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS sales_return_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    return_id INTEGER NOT NULL,
    sale_item_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    batch_id INTEGER,
    qty REAL NOT NULL,
    unit_price REAL NOT NULL DEFAULT 0,
    taxable REAL NOT NULL DEFAULT 0,
    gst REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    restocked INTEGER NOT NULL DEFAULT 1
  )`,

  `CREATE TABLE IF NOT EXISTS purchase_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL,
    order_no TEXT NOT NULL UNIQUE,
    order_date TEXT NOT NULL,
    expected_date TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    notes TEXT,
    subtotal REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    user_id INTEGER,
    branch_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS purchase_order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    qty REAL NOT NULL,
    received_qty REAL NOT NULL DEFAULT 0,
    damaged_qty REAL NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    gst_rate REAL NOT NULL DEFAULT 0,
    amount REAL NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE IF NOT EXISTS supplier_returns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL,
    purchase_id INTEGER,
    return_no TEXT NOT NULL UNIQUE,
    return_date TEXT NOT NULL,
    reason TEXT,
    total REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    notes TEXT,
    user_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS supplier_return_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    return_id INTEGER NOT NULL,
    purchase_item_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    batch_id INTEGER,
    qty REAL NOT NULL,
    cost REAL NOT NULL DEFAULT 0,
    amount REAL NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    expense_date TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT,
    amount REAL NOT NULL,
    payment_mode TEXT NOT NULL DEFAULT 'cash',
    reference_no TEXT,
    branch_id INTEGER,
    user_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS cash_closings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    closing_date TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    branch_id INTEGER,
    opening_cash REAL NOT NULL DEFAULT 0,
    expected_cash REAL NOT NULL DEFAULT 0,
    counted_cash REAL NOT NULL DEFAULT 0,
    difference REAL NOT NULL DEFAULT 0,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(closing_date, user_id, branch_id)
  )`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    username TEXT,
    action TEXT NOT NULL,
    entity TEXT,
    entity_id INTEGER,
    details TEXT,
    ip_address TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS purchase_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    purchase_id INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    mime_type TEXT,
    file_size INTEGER,
    user_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS loyalty_redemptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    sale_id INTEGER,
    points INTEGER NOT NULL,
    value REAL NOT NULL,
    user_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS notification_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    recipient TEXT NOT NULL,
    message TEXT NOT NULL,
    payload TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    scheduled_at TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS sale_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL,
    mode TEXT NOT NULL,
    amount REAL NOT NULL,
    reference_no TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
];

// SQLite does not support ADD COLUMN IF NOT EXISTS on all supported versions.
// Inspect table metadata first, then add only missing columns.
const COLUMNS = {
  suppliers: {
    contact_person: 'TEXT',
    email: 'TEXT',
    bank_name: 'TEXT',
    bank_account: 'TEXT',
    bank_ifsc: 'TEXT',
    payment_terms_days: 'INTEGER NOT NULL DEFAULT 0',
    credit_limit: 'REAL NOT NULL DEFAULT 0',
    usual_products: 'TEXT',
  },
  customers: {
    email: 'TEXT',
    gstin: 'TEXT',
  },
  products: {
    manufacturer: 'TEXT',
    brand: 'TEXT',
    barcode_type: "TEXT NOT NULL DEFAULT 'CODE128'",
    packing_size: 'TEXT',
    branch_id: 'INTEGER',
  },
  batches: {
    branch_id: 'INTEGER',
    is_quarantined: 'INTEGER NOT NULL DEFAULT 0',
  },
  purchases: {
    due_date: 'TEXT',
    status: "TEXT NOT NULL DEFAULT 'completed'",
    order_id: 'INTEGER',
    invoice_file_path: 'TEXT',
    cgst: 'REAL NOT NULL DEFAULT 0',
    sgst: 'REAL NOT NULL DEFAULT 0',
    igst: 'REAL NOT NULL DEFAULT 0',
    supply_type: "TEXT NOT NULL DEFAULT 'intra'",
    branch_id: 'INTEGER',
    updated_at: 'TEXT',
  },
  purchase_items: {
    received_qty: 'REAL NOT NULL DEFAULT 0',
    returned_qty: 'REAL NOT NULL DEFAULT 0',
    cgst: 'REAL NOT NULL DEFAULT 0',
    sgst: 'REAL NOT NULL DEFAULT 0',
    igst: 'REAL NOT NULL DEFAULT 0',
  },
  sales: {
    return_total: 'REAL NOT NULL DEFAULT 0',
    cgst: 'REAL NOT NULL DEFAULT 0',
    sgst: 'REAL NOT NULL DEFAULT 0',
    igst: 'REAL NOT NULL DEFAULT 0',
    supply_type: "TEXT NOT NULL DEFAULT 'intra'",
    branch_id: 'INTEGER',
  },
  sale_items: {
    returned_qty: 'REAL NOT NULL DEFAULT 0',
    cgst: 'REAL NOT NULL DEFAULT 0',
    sgst: 'REAL NOT NULL DEFAULT 0',
    igst: 'REAL NOT NULL DEFAULT 0',
  },
  payments: {
    reference_no: 'TEXT',
    cheque_no: 'TEXT',
    bank_name: 'TEXT',
    purchase_id: 'INTEGER',
    branch_id: 'INTEGER',
  },
  production_orders: {
    branch_id: 'INTEGER',
  },
  adjustments: {
    branch_id: 'INTEGER',
  },
};

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_held_bills_user ON held_bills(user_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_sales_returns_sale ON sales_returns(sale_id)',
  'CREATE INDEX IF NOT EXISTS idx_sales_returns_date ON sales_returns(return_date)',
  'CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier ON purchase_orders(supplier_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_supplier_returns_supplier ON supplier_returns(supplier_id)',
  'CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date)',
  'CREATE INDEX IF NOT EXISTS idx_cash_closings_date ON cash_closings(closing_date)',
  'CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_notification_queue_status ON notification_queue(status, scheduled_at)',
  'CREATE INDEX IF NOT EXISTS idx_sale_payments_sale ON sale_payments(sale_id)',
];

let migrationPromise = null;

async function addColumnIfMissing(table, column, definition) {
  const rows = await db.all(`PRAGMA table_info("${table}")`);
  if (!rows.some((row) => row.name === column)) {
    await db.run(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
  }
}

async function migrate() {
  // Create new tables first.
  for (const sql of TABLES) {
    await db.run(sql);
  }

  // Add compatible columns to existing tables.
  for (const [table, columns] of Object.entries(COLUMNS)) {
    for (const [column, definition] of Object.entries(columns)) {
      await addColumnIfMissing(table, column, definition);
    }
  }

  for (const sql of INDEXES) {
    await db.run(sql);
  }
}

function ensureAdvancedSchema() {
  if (!migrationPromise) {
    migrationPromise = migrate().catch((error) => {
      migrationPromise = null;
      throw error;
    });
  }
  return migrationPromise;
}

async function writeAudit({
  user = null,
  action,
  entity = null,
  entityId = null,
  details = null,
  ip = null,
}) {
  await ensureAdvancedSchema();

  const username = user?.username || null;
  const userId = user?.id || null;
  const serialized = details == null
    ? null
    : typeof details === 'string'
      ? details
      : JSON.stringify(details);

  await db.run(
    `INSERT INTO audit_logs
      (user_id, username, action, entity, entity_id, details, ip_address)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    userId,
    username,
    String(action || 'unknown'),
    entity,
    entityId,
    serialized,
    ip
  );
}

module.exports = {
  ensureAdvancedSchema,
  writeAudit,
  ADVANCED_BACKUP_TABLES,
};
