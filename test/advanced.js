
'use strict';

// Advanced route integration tests for I-Way ERP.
// Uses a temporary local database; does not touch production data.
// Run with: node test/advanced.js

const os = require('os');
const path = require('path');
const fs = require('fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iway-advanced-test-'));

process.env.IWAY_DATA_DIR = tmp;
process.env.IWAY_ADMIN_PASSWORD = 'testpass1';
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const app = require('../server');

let server;
let base;
let token = '';
let passed = 0;
let failed = 0;

const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.011;

const plus = (days) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toLocaleDateString('en-CA', {
    timeZone: process.env.IWAY_TZ || 'Asia/Kolkata',
  });
};

async function api(method, url, body, authToken = token) {
  const response = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(authToken
        ? { Authorization: `Bearer ${authToken}` }
        : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const data = await response.json().catch(() => ({}));

  return {
    status: response.status,
    data,
  };
}

function check(name, condition, details) {
  if (condition) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.error(
      `  FAIL ${name}`,
      details === undefined ? '' : details
    );
  }
}

async function runTests() {
  server = app.listen(0);

  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  base = `http://127.0.0.1:${server.address().port}`;

  // ----------------------------------------------------------
  // AUTHENTICATION
  // ----------------------------------------------------------

  console.log('\nAdvanced ERP integration tests');
  console.log('\nAuthentication');

  let result = await api(
    'POST',
    '/api/login',
    {
      username: 'admin',
      password: 'testpass1',
    },
    ''
  );

  check(
    'admin login',
    result.status === 200 && !!result.data.token,
    result.data
  );

  if (!result.data.token) {
    throw new Error('Cannot continue without an admin token');
  }

  token = result.data.token;

  // ----------------------------------------------------------
  // HELD BILLS
  // ----------------------------------------------------------

  console.log('\nHeld bills');

  result = await api('POST', '/api/advanced/held-bills', {
    cart: [
      {
        product_id: 101,
        name: 'Test Product',
        qty: 2,
        price: 50,
      },
    ],
    notes: 'CI held bill test',
  });

  const heldBillId = result.data.id;

  check(
    'create held bill',
    result.status === 200 && !!heldBillId,
    result.data
  );

  result = await api('GET', '/api/advanced/held-bills');

  const heldBill = Array.isArray(result.data)
    ? result.data.find((item) => item.id === heldBillId)
    : null;

  check(
    'retrieve held bill and parse cart',
    result.status === 200 &&
      !!heldBill &&
      Array.isArray(heldBill.cart) &&
      heldBill.cart.length === 1,
    result.data
  );

  result = await api(
    'PUT',
    `/api/advanced/held-bills/${heldBillId}`,
    {
      cart: [
        {
          product_id: 101,
          name: 'Test Product',
          qty: 3,
          price: 50,
        },
      ],
      notes: 'Updated CI held bill',
    }
  );

  check(
    'update held bill',
    result.status === 200 && result.data.ok === true,
    result.data
  );

  result = await api(
    'PUT',
    `/api/advanced/held-bills/${heldBillId}`,
    { cart: 'invalid' }
  );

  check(
    'reject invalid held bill cart',
    result.status === 400,
    result.data
  );

  result = await api(
    'DELETE',
    `/api/advanced/held-bills/${heldBillId}`
  );

  check(
    'delete held bill',
    result.status === 200 && result.data.ok === true,
    result.data
  );

  result = await api('GET', '/api/advanced/held-bills');

  check(
    'deleted held bill no longer appears',
    result.status === 200 &&
      Array.isArray(result.data) &&
      !result.data.some((item) => item.id === heldBillId),
    result.data
  );

  // ----------------------------------------------------------
  // PURCHASE ORDER SETUP
  // ----------------------------------------------------------

  console.log('\nPurchase orders');

  const supplierResult = await api('POST', '/api/suppliers', {
    name: 'CI Test Supplier',
    phone: '9876543210',
  });

  const supplierId = supplierResult.data.id;

  check(
    'create purchase order supplier',
    supplierResult.status === 200 && !!supplierId,
    supplierResult.data
  );

  const productResult = await api('POST', '/api/products', {
    name: 'CI Purchase Order Product',
    type: 'finished',
    unit: 'pcs',
    gst_rate: 5,
    mrp: 100,
    sale_price: 90,
    cost_price: 20,
    reorder_level: 2,
    opening_qty: 0,
  });

  const productId = productResult.data.id;

  check(
    'create purchase order product',
    productResult.status === 200 && !!productId,
    productResult.data
  );

  if (!supplierId || !productId) {
    throw new Error('Purchase order test setup failed');
  }

  // ----------------------------------------------------------
  // CREATE AND INSPECT PURCHASE ORDER
  // ----------------------------------------------------------

  result = await api('POST', '/api/advanced/purchase-orders', {
    supplier_id: supplierId,
    order_date: plus(0),
    expected_date: plus(7),
    notes: 'Automated purchase order test',
    items: [
      {
        product_id: productId,
        qty: 10,
        cost: 20,
        gst_rate: 5,
      },
    ],
  });

  const purchaseOrderId = result.data.id;

  check(
    'create purchase order',
    result.status === 200 &&
      !!purchaseOrderId &&
      near(result.data.total, 210),
    result.data
  );

  result = await api(
    'GET',
    `/api/advanced/purchase-orders/${purchaseOrderId}`
  );

  const orderItemId = result.data.items?.[0]?.id;

  check(
    'retrieve purchase order and its items',
    result.status === 200 &&
      result.data.status === 'draft' &&
      result.data.items?.length === 1 &&
      !!orderItemId,
    result.data
  );

  // ----------------------------------------------------------
  // PURCHASE ORDER STATUS
  // ----------------------------------------------------------

  result = await api(
    'PATCH',
    `/api/advanced/purchase-orders/${purchaseOrderId}/status`,
    { status: 'sent' }
  );

  check(
    'mark purchase order as sent',
    result.status === 200 && result.data.ok === true,
    result.data
  );

  result = await api(
    'PATCH',
    `/api/advanced/purchase-orders/${purchaseOrderId}/status`,
    { status: 'invalid-status' }
  );

  check(
    'reject invalid purchase order status',
    result.status === 400,
    result.data
  );

  // ----------------------------------------------------------
  // PARTIAL PURCHASE ORDER RECEIVING
  // ----------------------------------------------------------

  console.log('\nPurchase order receiving');

  result = await api(
    'POST',
    `/api/advanced/purchase-orders/${purchaseOrderId}/receive`,
    {
      bill_no: 'CI-PO-PARTIAL',
      date: plus(0),
      items: [
        {
          order_item_id: orderItemId,
          qty: 4,
          damaged_qty: 1,
          batch_no: 'CI-BATCH-1',
          expiry_date: plus(180),
        },
      ],
    }
  );

  check(
    'receive partial quantity and record damaged stock',
    result.status === 200 &&
      result.data.ok === true &&
      !!result.data.purchase_id,
    result.data
  );

  result = await api(
    'GET',
    `/api/advanced/purchase-orders/${purchaseOrderId}`
  );

  check(
    'partial receiving updates order quantities',
    result.status === 200 &&
      result.data.status === 'partially_received' &&
      near(result.data.items?.[0]?.received_qty, 4) &&
      near(result.data.items?.[0]?.damaged_qty, 1),
    result.data
  );

  // ----------------------------------------------------------
  // COMPLETE PURCHASE ORDER RECEIVING
  // ----------------------------------------------------------

  result = await api(
    'POST',
    `/api/advanced/purchase-orders/${purchaseOrderId}/receive`,
    {
      bill_no: 'CI-PO-FINAL',
      date: plus(0),
      items: [
        {
          order_item_id: orderItemId,
          qty: 5,
          damaged_qty: 0,
          batch_no: 'CI-BATCH-2',
          expiry_date: plus(240),
        },
      ],
    }
  );

  check(
    'receive remaining purchase order quantity',
    result.status === 200 &&
      result.data.ok === true &&
      !!result.data.purchase_id,
    result.data
  );

  result = await api(
    'GET',
    `/api/advanced/purchase-orders/${purchaseOrderId}`
  );

  check(
    'purchase order marked fully received',
    result.status === 200 &&
      result.data.status === 'received' &&
      near(result.data.items?.[0]?.received_qty, 9) &&
      near(result.data.items?.[0]?.damaged_qty, 1),
    result.data
  );

  // ----------------------------------------------------------
  // INVENTORY AND SUPPLIER BALANCE VERIFICATION
  // ----------------------------------------------------------

  console.log('\nInventory and supplier balance');

  result = await api('GET', `/api/products/${productId}`);

  check(
    'only accepted goods enter stock',
    result.status === 200 && near(result.data.stock, 9),
    result.data
  );

  result = await api('GET', '/api/suppliers');

  const supplier = Array.isArray(result.data)
    ? result.data.find((item) => item.id === supplierId)
    : null;

  // 9 accepted units × ₹20 × 1.05 GST = ₹189.
  check(
    'supplier balance includes accepted goods only',
    !!supplier && near(supplier.balance, 189),
    supplier
  );

  // ----------------------------------------------------------
  // INVALID RECEIVING
  // ----------------------------------------------------------

  result = await api(
    'POST',
    `/api/advanced/purchase-orders/${purchaseOrderId}/receive`,
    {
      items: [
        {
          order_item_id: orderItemId,
          qty: 1,
        },
      ],
    }
  );

  check(
    'reject receiving an already completed order',
    result.status === 400,
    result.data
  );

  // ----------------------------------------------------------
  // RESULTS
  // ----------------------------------------------------------

  console.log('\n----------------------------------------');
  console.log(
    `ADVANCED TEST RESULTS: ${passed} passed, ${failed} failed`
  );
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
    console.error('\nAdvanced tests crashed:', error);
  } finally {
    await cleanup();
  }

  process.exitCode = success && failed === 0 ? 0 : 1;
})();
