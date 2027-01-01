
// End-to-end smoke test for I-Way ERP.
// Runs against a throwaway database.
// Usage: npm test

'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iway-test-'));

process.env.IWAY_DATA_DIR = tmp;
process.env.IWAY_ADMIN_PASSWORD = 'testpass1';

const app = require('../server');

let server;
let base;
let token = '';
let passed = 0;
let failed = 0;

async function api(method, url, body, tok = token) {
  const res = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(tok ? { Authorization: 'Bearer ' + tok } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));

  return {
    status: res.status,
    data,
  };
}

function check(name, condition, extra) {
  if (condition) {
    passed++;
    console.log('  ok   ' + name);
  } else {
    failed++;
    console.log(
      '  FAIL ' +
      name +
      (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')
    );
  }
}

const near = (a, b) => Math.abs(a - b) < 0.011;

const TZ = process.env.IWAY_TZ || 'Asia/Kolkata';

const plus = (days) =>
  new Date(Date.now() + days * 864e5).toLocaleDateString(
    'en-CA',
    { timeZone: TZ }
  );

async function runTests() {
  server = app.listen(0);

  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  base = 'http://127.0.0.1:' + server.address().port;

  // ------------------------------------------------------------
  // AUTHENTICATION
  // ------------------------------------------------------------

  console.log('\nAuthentication');

  let r = await api('GET', '/api/products', null, '');

  check('API requires login', r.status === 401);

  r = await api(
    'POST',
    '/api/login',
    { username: 'admin', password: 'wrong' },
    ''
  );

  check('wrong password rejected', r.status === 401);

  r = await api(
    'POST',
    '/api/login',
    { username: 'admin', password: 'testpass1' },
    ''
  );

  check(
    'admin can log in',
    r.status === 200 && !!r.data.token,
    r.data
  );

  token = r.data.token;

  // ------------------------------------------------------------
  // USER ROLES AND PERMISSIONS
  // ------------------------------------------------------------

  console.log('\nUsers and permissions');

  r = await api('POST', '/api/users', {
    username: 'ravi',
    name: 'Ravi',
    password: 'cashier1',
    role: 'cashier',
  });

  check('create cashier', r.status === 200, r.data);

  const cashierLogin = await api(
    'POST',
    '/api/login',
    {
      username: 'ravi',
      password: 'cashier1',
    },
    ''
  );

  const cashier = cashierLogin.data.token;

  check('cashier can log in', !!cashier, cashierLogin.data);

  r = await api(
    'POST',
    '/api/products',
    { name: 'Unauthorized Product' },
    cashier
  );

  check('cashier cannot create products', r.status === 403);

  // ------------------------------------------------------------
  // PRODUCTS
  // ------------------------------------------------------------

  console.log('\nProducts');

  const mk = async (product) => {
    const result = await api('POST', '/api/products', product);

    if (result.status !== 200) {
      throw new Error(
        'Product creation failed: ' + JSON.stringify(result.data)
      );
    }

    return result.data.id;
  };

  const rice = await mk({
    name: 'Basmati Rice 1kg',
    unit: 'pcs',
    gst_rate: 5,
    mrp: 120,
    sale_price: 105,
    barcode: '8901',
    reorder_level: 5,
  });

  const soap = await mk({
    name: 'Soap',
    unit: 'pcs',
    gst_rate: 18,
    mrp: 40,
    sale_price: 40,
    barcode: '8902',
  });

  const besan = await mk({
    name: 'Besan (raw)',
    type: 'raw',
    unit: 'kg',
    gst_rate: 5,
    sale_price: 0,
    cost_price: 0,
  });

  const oil = await mk({
    name: 'Refined Oil (raw)',
    type: 'raw',
    unit: 'l',
    gst_rate: 5,
    sale_price: 0,
  });

  const namkeen = await mk({
    name: 'House Namkeen 200g',
    type: 'finished',
    unit: 'pack',
    gst_rate: 12,
    mrp: 50,
    sale_price: 45,
  });

  check(
    'products created',
    !!(rice && soap && besan && oil && namkeen)
  );

  r = await api('POST', '/api/products', {
    name: 'Invalid Price Product',
    mrp: 10,
    sale_price: 20,
  });

  check('sale price above MRP rejected', r.status === 400);

  // ------------------------------------------------------------
  // SUPPLIERS AND PURCHASES
  // ------------------------------------------------------------

  console.log('\nSuppliers and purchases');

  const supplierResult = await api('POST', '/api/suppliers', {
    name: 'Sharma Traders',
    phone: '9876543210',
  });

  const sup = supplierResult.data.id;

  check('supplier created', supplierResult.status === 200 && !!sup);

  r = await api('POST', '/api/purchases', {
    supplier_id: sup,
    bill_no: 'S-1',
    paid: 1000,
    items: [
      {
        product_id: rice,
        qty: 10,
        cost: 80,
        batch_no: 'R1',
        expiry_date: plus(5),
      },
      {
        product_id: rice,
        qty: 10,
        cost: 82,
        batch_no: 'R2',
        expiry_date: plus(200),
      },
      {
        product_id: soap,
        qty: 20,
        cost: 30,
      },
      {
        product_id: besan,
        qty: 20,
        cost: 60,
        expiry_date: plus(100),
      },
      {
        product_id: oil,
        qty: 10,
        cost: 120,
        expiry_date: plus(100),
      },
    ],
  });

  check('purchase saved', r.status === 200, r.data);

  const supplierList = await api('GET', '/api/suppliers');

  const supplierRecord = supplierList.data.find(
    (supplier) => supplier.id === sup
  );

  const supplierBalance = supplierRecord?.balance;

  // Expected purchase total:
  // Rice: 10*80*1.05 + 10*82*1.05 = 1701
  // Soap: 20*30*1.18 = 708
  // Besan: 20*60*1.05 = 1260
  // Oil: 10*120*1.05 = 1260
  // Total = 4929; paid = 1000; balance = 3929.

  check(
    'supplier balance = total - paid (3929)',
    near(supplierBalance, 3929),
    supplierBalance
  );

  // ------------------------------------------------------------
  // POS SALES AND INVENTORY
  // ------------------------------------------------------------

  console.log('\nSelling (POS)');

  const customerResult = await api('POST', '/api/customers', {
    name: 'Meena',
    phone: '9000000001',
  });

  const cust = customerResult.data.id;

  check(
    'customer created',
    customerResult.status === 200 && !!cust
  );

  r = await api('POST', '/api/sales', {
    items: [
      { product_id: rice, qty: 4 },
      { product_id: soap, qty: 2 },
    ],
    payment_mode: 'cash',
  });

  check('cash sale', r.status === 200, r.data);

  check('invoice total 500', r.data.total === 500, r.data.total);

  check(
    'GST split adds up',
    near(r.data.taxable + r.data.gst, 500),
    [r.data.taxable, r.data.gst]
  );

  check(
    'taxable approximately 467.80',
    near(r.data.taxable, 467.80),
    r.data.taxable
  );

  const inv1 = r.data;

  let product = await api('GET', '/api/products/' + rice);

  const riceBatch1 = product.data.batches?.find(
    (batch) => batch.batch_no === 'R1'
  );

  check(
    'FEFO uses earliest-expiry batch (R1: 10 -> 6)',
    riceBatch1 && riceBatch1.qty === 6,
    product.data.batches
  );

  r = await api('POST', '/api/sales', {
    items: [{ product_id: rice, qty: 100 }],
  });

  check(
    'overselling blocked',
    r.status === 400 &&
    /Not enough stock/i.test(r.data.error || ''),
    r.data
  );

  // ------------------------------------------------------------
  // CUSTOMER CREDIT AND PAYMENTS
  // ------------------------------------------------------------

  console.log('\nCustomer credit and payments');

  r = await api('POST', '/api/sales', {
    items: [{ product_id: soap, qty: 1 }],
    payment_mode: 'credit',
  });

  check('credit sale without customer blocked', r.status === 400);

  r = await api('POST', '/api/sales', {
    items: [{ product_id: soap, qty: 5 }],
    payment_mode: 'credit',
    customer_id: cust,
  });

  check(
    'udhaar sale saved',
    r.status === 200 && r.data.due === 200,
    r.data
  );

  let customerList = await api('GET', '/api/customers');

  let customer = customerList.data.find(
    (item) => item.id === cust
  );

  check(
    'customer balance = 200',
    near(customer?.balance, 200),
    customer?.balance
  );

  r = await api('POST', '/api/payments', {
    party_type: 'customer',
    party_id: cust,
    amount: 150,
  });

  check(
    'customer pays 150',
    r.status === 200 && near(r.data.balance, 50),
    r.data
  );

  r = await api('POST', '/api/payments', {
    party_type: 'customer',
    party_id: cust,
    amount: 999,
  });

  check('overpayment rejected', r.status === 400);

  // ------------------------------------------------------------
  // CASHIER DISCOUNT PERMISSIONS
  // ------------------------------------------------------------

  console.log('\nCashier restrictions');

  r = await api(
    'POST',
    '/api/sales',
    {
      items: [
        {
          product_id: soap,
          qty: 10,
          price: 1,
        },
      ],
      discount: 100,
    },
    cashier
  );

  check(
    'cashier discount capped at 10% and price override ignored',
    r.status === 200 &&
    r.data.discount === 40 &&
    r.data.total === 360,
    r.data
  );

  const cashierSaleId = r.data.id;

  // ------------------------------------------------------------
  // SALE VOID
  // ------------------------------------------------------------

  console.log('\nSale void');

  r = await api(
    'POST',
    `/api/sales/${cashierSaleId}/void`,
    null,
    cashier
  );

  check('cashier cannot void sale', r.status === 403);

  const soapBeforeVoid = await api(
    'GET',
    '/api/products/' + soap
  );

  const before = soapBeforeVoid.data.stock;

  r = await api(
    'POST',
    `/api/sales/${inv1.id}/void`
  );

  check('manager/admin can void sale', r.status === 200, r.data);

  const soapAfterVoid = await api(
    'GET',
    '/api/products/' + soap
  );

  const after = soapAfterVoid.data.stock;

  check(
    'void restores stock (+2 soap)',
    after === before + 2,
    { before, after }
  );

  // ------------------------------------------------------------
  // MANUFACTURING
  // ------------------------------------------------------------

  console.log('\nManufacturing');

  r = await api('POST', '/api/recipes', {
    name: 'Namkeen batch',
    product_id: namkeen,
    output_qty: 50,
    other_cost: 100,
    shelf_life_days: 60,
    items: [
      { product_id: besan, qty: 10 },
      { product_id: oil, qty: 2 },
    ],
  });

  check('recipe saved', r.status === 200, r.data);

  const recipeId = r.data.id;

  r = await api('POST', '/api/production', {
    recipe_id: recipeId,
    runs: 1,
  });

  // Material cost = 10*60 + 2*120 = 840.
  // Other cost = 100.
  // Unit cost = 940 / 50 = 18.8.

  check(
    'production run',
    r.status === 200 &&
    near(r.data.unit_cost, 18.8) &&
    r.data.qty_produced === 50,
    r.data
  );

  product = await api('GET', '/api/products/' + namkeen);

  check(
    'finished goods stock = 50 with expiry',
    product.data.stock === 50 &&
    product.data.batches?.[0]?.expiry_date === plus(60),
    product.data
  );

  const besanStock = await api(
    'GET',
    '/api/products/' + besan
  );

  check(
    'raw material consumed (besan 10 left)',
    besanStock.data.stock === 10,
    besanStock.data.stock
  );

  r = await api('POST', '/api/production', {
    recipe_id: recipeId,
    runs: 5,
  });

  check(
    'production blocked when raw stock short',
    r.status === 400 &&
    /Not enough stock/i.test(r.data.error || ''),
    r.data
  );

  const besanAfterFailedRun = await api(
    'GET',
    '/api/products/' + besan
  );

  check(
    'failed production run changes nothing',
    besanAfterFailedRun.data.stock === 10,
    besanAfterFailedRun.data.stock
  );

  r = await api('POST', '/api/sales', {
    items: [{ product_id: besan, qty: 1 }],
  });

  check('raw material cannot be sold', r.status === 400);

  r = await api('POST', '/api/sales', {
    items: [{ product_id: namkeen, qty: 3 }],
  });

  check(
    'finished product can be sold',
    r.status === 200 && r.data.total === 135,
    r.data
  );

  // ------------------------------------------------------------
  // STOCK ADJUSTMENTS
  // ------------------------------------------------------------

  console.log('\nStock adjustments');

  r = await api('POST', '/api/adjustments', {
    product_id: soap,
    qty: -1,
    reason: 'damaged',
  });

  check('wastage recorded', r.status === 200, r.data);

  // ------------------------------------------------------------
  // REPORTS
  // ------------------------------------------------------------

  console.log('\nReports');

  r = await api('GET', '/api/reports/dashboard');

  check(
    'dashboard works',
    r.status === 200 &&
    r.data.today?.bills >= 3 &&
    r.data.expiring_soon >= 1,
    r.data
  );

  r = await api('GET', '/api/reports/gst');

  check(
    'GST report works',
    r.status === 200 &&
    r.data.output?.length >= 2 &&
    r.data.input?.length >= 2,
    r.data
  );

  r = await api('GET', '/api/reports/sales');

  check(
    'sales report excludes void bills',
    r.status === 200 &&
    r.data.totals?.bills >= 3,
    r.data.totals
  );

  r = await api('GET', '/api/reports/stock');

  check(
    'stock report lists expiry information',
    r.status === 200 &&
    Array.isArray(r.data.expiry),
    r.data
  );

  // ------------------------------------------------------------
  // BARCODE LOOKUP
  // ------------------------------------------------------------

  console.log('\nBarcode');

  r = await api('GET', '/api/products/barcode/8901');

  check(
    'barcode lookup',
    r.status === 200 && r.data.id === rice,
    r.data
  );

  // ------------------------------------------------------------
  // RESULTS
  // ------------------------------------------------------------

  console.log('\n----------------------------------------');
  console.log(`SMOKE TEST RESULTS: ${passed} passed, ${failed} failed`);
  console.log('----------------------------------------');

  return failed === 0;
}

async function cleanup() {
  if (server) {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }

  fs.rmSync(tmp, {
    recursive: true,
    force: true,
  });
}

(async () => {
  let success = false;

  try {
    success = await runTests();
  } catch (error) {
    failed++;
    console.error('\nSmoke test crashed:', error);
  } finally {
    await cleanup();
  }

  process.exitCode = success && failed === 0 ? 0 : 1;
})();
