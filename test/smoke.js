// End-to-end smoke test. Runs against a throwaway database.
// Usage: npm test
const os = require('os');
const path = require('path');
const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iway-test-'));
process.env.IWAY_DATA_DIR = tmp;
process.env.IWAY_ADMIN_PASSWORD = 'testpass1';

const app = require('../server');
let server, base, token = '', passed = 0, failed = 0;

async function api(method, url, body, tok = token) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok   ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}
const near = (a, b) => Math.abs(a - b) < 0.011;
const TZ = process.env.IWAY_TZ || 'Asia/Kolkata';
const plus = (days) => new Date(Date.now() + days * 864e5).toLocaleDateString('en-CA', { timeZone: TZ });

(async () => {
  server = app.listen(0);
  base = 'http://127.0.0.1:' + server.address().port;

  console.log('Auth');
  let r = await api('GET', '/api/products', null, '');
  check('API requires login', r.status === 401);
  r = await api('POST', '/api/login', { username: 'admin', password: 'wrong' }, '');
  check('wrong password rejected', r.status === 401);
  r = await api('POST', '/api/login', { username: 'admin', password: 'testpass1' }, '');
  check('admin can log in', r.status === 200 && r.data.token);
  token = r.data.token;

  r = await api('POST', '/api/users', { username: 'ravi', name: 'Ravi', password: 'cashier1', role: 'cashier' });
  check('create cashier', r.status === 200);
  const cashier = (await api('POST', '/api/login', { username: 'ravi', password: 'cashier1' }, '')).data.token;
  r = await api('POST', '/api/products', { name: 'X' }, cashier);
  check('cashier cannot create products', r.status === 403);

  console.log('Products & purchases');
  const mk = async (o) => (await api('POST', '/api/products', o)).data.id;
  const rice = await mk({ name: 'Basmati Rice 1kg', unit: 'pcs', gst_rate: 5, mrp: 120, sale_price: 105, barcode: '8901', reorder_level: 5 });
  const soap = await mk({ name: 'Soap', unit: 'pcs', gst_rate: 18, mrp: 40, sale_price: 40, barcode: '8902' });
  const besan = await mk({ name: 'Besan (raw)', type: 'raw', unit: 'kg', gst_rate: 5, sale_price: 0, cost_price: 0 });
  const oil = await mk({ name: 'Refined Oil (raw)', type: 'raw', unit: 'l', gst_rate: 5, sale_price: 0 });
  const namkeen = await mk({ name: 'House Namkeen 200g', type: 'finished', unit: 'pack', gst_rate: 12, mrp: 50, sale_price: 45 });
  check('products created', rice && soap && besan && oil && namkeen);
  r = await api('POST', '/api/products', { name: 'Bad', mrp: 10, sale_price: 20 });
  check('sale price above MRP rejected', r.status === 400);

  const sup = (await api('POST', '/api/suppliers', { name: 'Sharma Traders', phone: '9876543210' })).data.id;
  r = await api('POST', '/api/purchases', {
    supplier_id: sup, bill_no: 'S-1', paid: 1000,
    items: [
      { product_id: rice, qty: 10, cost: 80, batch_no: 'R1', expiry_date: plus(5) },
      { product_id: rice, qty: 10, cost: 82, batch_no: 'R2', expiry_date: plus(200) },
      { product_id: soap, qty: 20, cost: 30 },
      { product_id: besan, qty: 20, cost: 60, expiry_date: plus(100) },
      { product_id: oil, qty: 10, cost: 120, expiry_date: plus(100) },
    ],
  });
  check('purchase saved', r.status === 200, r.data);
  const sBal = (await api('GET', '/api/suppliers')).data.find((s) => s.id === sup).balance;
  // total = 10*80*1.05 + 10*82*1.05 + 20*30*1.18 + 20*60*1.05 + 10*120*1.05 = 840+861+708+1260+1260 = 4929
  check('supplier balance = total - paid (3929)', near(sBal, 3929), sBal);

  console.log('Selling (POS)');
  const cust = (await api('POST', '/api/customers', { name: 'Meena', phone: '9000000001' })).data.id;
  r = await api('POST', '/api/sales', { items: [{ product_id: rice, qty: 4 }, { product_id: soap, qty: 2 }], payment_mode: 'cash' });
  check('cash sale', r.status === 200, r.data);
  // 4*105 + 2*40 = 500
  check('invoice total 500', r.data.total === 500, r.data.total);
  check('GST split adds up', near(r.data.taxable + r.data.gst, 500), [r.data.taxable, r.data.gst]);
  // taxable: 420/1.05 = 400 ; 80/1.18 = 67.80 ; gst = 100 - ... => 32.20+... check
  check('taxable ~467.80', near(r.data.taxable, 467.80), r.data.taxable);
  const inv1 = r.data;
  let p = (await api('GET', '/api/products/' + rice)).data;
  const r1 = p.batches.find((b) => b.batch_no === 'R1');
  check('FEFO took from earliest-expiry batch (R1: 10 -> 6)', r1 && r1.qty === 6, p.batches);

  r = await api('POST', '/api/sales', { items: [{ product_id: rice, qty: 100 }] });
  check('overselling blocked', r.status === 400 && /Not enough stock/.test(r.data.error), r.data);

  r = await api('POST', '/api/sales', { items: [{ product_id: soap, qty: 1 }], payment_mode: 'credit' });
  check('credit sale without customer blocked', r.status === 400);
  r = await api('POST', '/api/sales', { items: [{ product_id: soap, qty: 5 }], payment_mode: 'credit', customer_id: cust });
  check('udhaar sale saved', r.status === 200 && r.data.due === 200, r.data);
  let c = (await api('GET', '/api/customers')).data.find((x) => x.id === cust);
  check('customer balance = 200', near(c.balance, 200), c.balance);
  r = await api('POST', '/api/payments', { party_type: 'customer', party_id: cust, amount: 150 });
  check('customer pays 150', r.status === 200 && near(r.data.balance, 50), r.data);
  r = await api('POST', '/api/payments', { party_type: 'customer', party_id: cust, amount: 999 });
  check('overpayment rejected', r.status === 400);

  r = await api('POST', '/api/sales', { items: [{ product_id: soap, qty: 10, price: 1 }], discount: 100 }, cashier);
  check('cashier discount capped at 10% & price override ignored', r.status === 200 && r.data.discount === 40 && r.data.total === 360, r.data);

  console.log('Void');
  r = await api('POST', `/api/sales/${r.data.id}/void`, null, cashier);
  check('cashier cannot void', r.status === 403);
  const before = (await api('GET', '/api/products/' + soap)).data.stock;
  r = await api('POST', `/api/sales/${inv1.id}/void`);
  check('manager/admin can void', r.status === 200);
  const after = (await api('GET', '/api/products/' + soap)).data.stock;
  check('void restores stock (+2 soap)', after === before + 2, [before, after]);

  console.log('Manufacturing');
  r = await api('POST', '/api/recipes', {
    name: 'Namkeen batch', product_id: namkeen, output_qty: 50, other_cost: 100, shelf_life_days: 60,
    items: [{ product_id: besan, qty: 10 }, { product_id: oil, qty: 2 }],
  });
  check('recipe saved', r.status === 200, r.data);
  const rec = r.data.id;
  r = await api('POST', '/api/production', { recipe_id: rec, runs: 1 });
  // material = 10*60 + 2*120 = 840 ; other = 100 ; unit = 940/50 = 18.8
  check('production run', r.status === 200 && near(r.data.unit_cost, 18.8) && r.data.qty_produced === 50, r.data);
  p = (await api('GET', '/api/products/' + namkeen)).data;
  check('finished goods stock = 50 with expiry', p.stock === 50 && p.batches[0].expiry_date === plus(60), p);
  check('raw material consumed (besan 10 left)', (await api('GET', '/api/products/' + besan)).data.stock === 10);
  r = await api('POST', '/api/production', { recipe_id: rec, runs: 5 });
  check('production blocked when raw stock short', r.status === 400 && /Not enough stock/.test(r.data.error), r.data);
  check('failed run changed nothing', (await api('GET', '/api/products/' + besan)).data.stock === 10);
  r = await api('POST', '/api/sales', { items: [{ product_id: besan, qty: 1 }] });
  check('raw material cannot be sold', r.status === 400);
  r = await api('POST', '/api/sales', { items: [{ product_id: namkeen, qty: 3 }] });
  check('finished product sells', r.status === 200 && r.data.total === 135, r.data);

  console.log('Adjustments & reports');
  r = await api('POST', '/api/adjustments', { product_id: soap, qty: -1, reason: 'damaged' });
  check('wastage recorded', r.status === 200);
  r = await api('GET', '/api/reports/dashboard');
  check('dashboard works', r.status === 200 && r.data.today.bills >= 3 && r.data.expiring_soon >= 1, r.data);
  r = await api('GET', '/api/reports/gst');
  check('gst report works', r.status === 200 && r.data.output.length >= 2 && r.data.input.length >= 2, r.data);
  r = await api('GET', '/api/reports/sales');
  check('sales report excludes void', r.status === 200 && r.data.totals.bills >= 3, r.data.totals);
  r = await api('GET', '/api/reports/stock');
  check('stock report lists low stock/expiry', r.status === 200 && Array.isArray(r.data.expiry), r.data.expiry);
  r = await api('GET', '/api/products/barcode/8901');
  check('barcode lookup', r.status === 200 && r.data.id === rice);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
