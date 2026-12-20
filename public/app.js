/* I-way ERP front end. Plain JavaScript, no build step. */
'use strict';

// ------------------------------------------------------------ utilities
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });
const iso = (d) => d.toLocaleDateString('en-CA');
const todayStr = () => iso(new Date());
const monthStartStr = () => todayStr().slice(0, 8) + '01';
const dFmt = (s) => (s ? s.split('-').reverse().join('-') : '');
const debounce = (fn, ms = 200) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const state = { token: localStorage.getItem('iway_token'), user: null, settings: {} };
const isMgr = () => state.user && state.user.role !== 'cashier';
const isAdmin = () => state.user && state.user.role === 'admin';

async function api(method, url, body) {
  const res = await fetch('/api' + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/login') { logoutLocal(); throw new Error(data.error || 'Please log in'); }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}
const GET = (u) => api('GET', u), POST = (u, b) => api('POST', u, b || {}), PUT = (u, b) => api('PUT', u, b || {});

function toast(msg, type = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + type; t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), type === 'error' ? 5500 : 2800);
}
// run an async handler and show any error as a toast
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, 'error'); } };
const on = (el, ev, fn) => el && el.addEventListener(ev, guard(fn));

function modal(title, html, { wide = false } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-wrap';
  wrap.innerHTML = `<div class="modal ${wide ? 'wide' : ''}"><div class="modal-head"><h3>${esc(title)}</h3><button class="x" data-close title="Close">&times;</button></div><div class="modal-body">${html}</div></div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) close(); });
  return { el: $('.modal-body', wrap), close };
}
const formObj = (form) => { const o = {}; new FormData(form).forEach((v, k) => { o[k] = v; }); return o; };

function downloadCSV(rows, name) {
  if (!rows.length) return toast('Nothing to export');
  const cols = Object.keys(rows[0]);
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = name + '.csv'; a.click();
}

const opts = (rows, valKey, labelFn, sel) =>
  rows.map((r) => `<option value="${esc(r[valKey])}" ${String(r[valKey]) === String(sel) ? 'selected' : ''}>${esc(labelFn(r))}</option>`).join('');

// ------------------------------------------------------------ shell: login, nav, routing
const NAV = [
  ['dashboard', 'Dashboard', viewDashboard, null],
  ['pos', 'Billing (POS)', viewPOS, null],
  ['sales', 'Invoices', viewSales, null],
  ['products', 'Products', viewProducts, null],
  ['stock', 'Stock & Expiry', viewStock, null],
  ['purchases', 'Purchases', viewPurchases, 'mgr'],
  ['production', 'Production', viewProduction, 'mgr'],
  ['customers', 'Customers', viewCustomers, null],
  ['suppliers', 'Suppliers', viewSuppliers, 'mgr'],
  ['reports', 'Reports', viewReports, 'mgr'],
  ['settings', 'Settings', viewSettings, null],
];

function logoutLocal() {
  state.token = null; state.user = null; localStorage.removeItem('iway_token');
  $('#app').classList.add('hidden'); $('#login').classList.remove('hidden');
}
async function boot() {
  if (!state.token) return logoutLocal();
  try {
    const me = await GET('/me');
    state.user = me.user; state.settings = me.settings;
  } catch { return logoutLocal(); }
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  $('#brandName').textContent = state.settings.shop_name || 'I-way';
  $('#who').textContent = `${state.user.name} (${state.user.role})`;
  $('#nav').innerHTML = NAV.filter((n) => n[3] !== 'mgr' || isMgr())
    .map((n) => `<a href="#/${n[0]}" data-r="${n[0]}">${n[1]}</a>`).join('');
  route();
}
let posKeys = null;   // F9 / F2 shortcuts, only active while the POS screen is open
async function route() {
  if (!state.user) return;
  if (posKeys) { window.removeEventListener('keydown', posKeys); posKeys = null; }
  const name = (location.hash.replace('#/', '') || 'dashboard').split('?')[0];
  const item = NAV.find((n) => n[0] === name && (n[3] !== 'mgr' || isMgr())) || NAV[0];
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.r === item[0]));
  const main = $('#main');
  main.innerHTML = '<p class="muted">Loading…</p>';
  try { await item[2](main); } catch (e) { main.innerHTML = `<div class="card err">${esc(e.message)}</div>`; }
}
window.addEventListener('hashchange', route);
on($('#loginForm'), 'submit', async (e) => {
  e.preventDefault();
  $('#loginErr').textContent = '';
  try {
    const r = await POST('/login', formObj(e.target));
    state.token = r.token; localStorage.setItem('iway_token', r.token);
    e.target.reset(); await boot();
  } catch (err) { $('#loginErr').textContent = err.message; }
});
on($('#logout'), 'click', async () => { try { await POST('/logout'); } catch {} logoutLocal(); });

const pageHead = (title, actions = '') => `<div class="page-head"><h1>${esc(title)}</h1><div class="row">${actions}</div></div>`;

// ------------------------------------------------------------ dashboard
async function viewDashboard(root) {
  const d = await GET('/reports/dashboard');
  const max = Math.max(1, ...d.last7.map((x) => x.total));
  root.innerHTML = pageHead('Dashboard') + `
    <div class="cards">
      <div class="stat"><div class="k">Today's sales</div><div class="v">${money(d.today.total)}</div><div class="muted">${d.today.bills} bills</div></div>
      <div class="stat"><div class="k">This month</div><div class="v">${money(d.month.total)}</div><div class="muted">${d.month.bills} bills</div></div>
      ${isMgr() ? `<div class="stat"><div class="k">Profit today (ex-GST)</div><div class="v">${money(d.today.profit)}</div><div class="muted">month: ${money(d.month.profit)}</div></div>` : ''}
      <div class="stat ${d.low_stock ? 'warn' : ''}"><div class="k">Low stock items</div><div class="v">${d.low_stock}</div><a href="#/stock">view</a></div>
      <div class="stat ${d.expiring_soon ? 'warn' : ''}"><div class="k">Expiring in ${d.alert_days} days</div><div class="v">${d.expiring_soon}</div><a href="#/stock">view</a></div>
      <div class="stat ${d.expired ? 'bad' : ''}"><div class="k">Expired batches in stock</div><div class="v">${d.expired}</div><a href="#/stock">view</a></div>
      <div class="stat"><div class="k">Customers owe you</div><div class="v">${money(d.receivable)}</div><a href="#/customers">view</a></div>
      ${isMgr() ? `<div class="stat"><div class="k">You owe suppliers</div><div class="v">${money(d.payable)}</div><a href="#/suppliers">view</a></div>
      <div class="stat"><div class="k">Stock value (at cost)</div><div class="v">${money(d.stock_value)}</div></div>` : ''}
    </div>
    <div class="two">
      <div class="card"><h2>Last 7 days</h2><div class="bars">${d.last7.map((x) =>
        `<div class="bar"><span>${Math.round(x.total)}</span><i style="height:${Math.round((x.total / max) * 100)}%"></i><span>${x.date.slice(8)}/${x.date.slice(5, 7)}</span></div>`).join('')}</div></div>
      <div class="card"><h2>Top products this month</h2>
        ${d.top_products.length ? `<table class="t"><tbody>${d.top_products.map((p) =>
          `<tr><td>${esc(p.name)}</td><td class="right">${qtyFmt(p.qty)}</td><td class="right">${money(p.total)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No sales yet this month.</p>'}
      </div>
    </div>`;
}

// ------------------------------------------------------------ receipt / invoice
function receiptHtml(inv) {
  const s = inv.settings || state.settings;
  const byRate = {};
  inv.items.forEach((i) => { (byRate[i.gst_rate] ||= { taxable: 0, gst: 0 }); byRate[i.gst_rate].taxable += i.taxable; byRate[i.gst_rate].gst += i.gst; });
  return `<div class="receipt">
    <h4>${esc(s.shop_name)}</h4>
    <div class="c">${esc(s.shop_tagline || '')}</div>
    ${s.address ? `<div class="c">${esc(s.address)}</div>` : ''}
    ${s.phone ? `<div class="c">Ph: ${esc(s.phone)}</div>` : ''}
    ${s.gstin ? `<div class="c">GSTIN: ${esc(s.gstin)}</div>` : ''}
    <hr><div class="c b">${inv.status === 'void' ? '*** CANCELLED *** ' : ''}TAX INVOICE</div>
    <div>No: ${esc(inv.invoice_no)}</div>
    <div>Date: ${esc(inv.created_at || inv.date)}</div>
    ${inv.customer_name ? `<div>Customer: ${esc(inv.customer_name)}</div>` : ''}
    <div>Cashier: ${esc(inv.cashier || '')}</div>
    <hr>
    <table><tr><th>Item</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amt</th></tr>
    ${inv.items.map((i) => `<tr><td>${esc(i.name)}${i.hsn ? `<br><small>HSN ${esc(i.hsn)} · GST ${i.gst_rate}%</small>` : ''}</td>
      <td class="r">${qtyFmt(i.qty)}</td><td class="r">${Number(i.price).toFixed(2)}</td><td class="r">${Number(i.total).toFixed(2)}</td></tr>`).join('')}
    </table><hr>
    <table>
      <tr><td>Sub-total</td><td class="r">${Number(inv.subtotal).toFixed(2)}</td></tr>
      ${inv.discount ? `<tr><td>Discount</td><td class="r">-${Number(inv.discount).toFixed(2)}</td></tr>` : ''}
      ${inv.round_off ? `<tr><td>Round off</td><td class="r">${Number(inv.round_off).toFixed(2)}</td></tr>` : ''}
      <tr class="b"><td>TOTAL</td><td class="r">${Number(inv.total).toFixed(2)}</td></tr>
      <tr><td>Paid (${esc(inv.payment_mode)})</td><td class="r">${Number(inv.paid).toFixed(2)}</td></tr>
      ${inv.due > 0 ? `<tr class="b"><td>Balance due</td><td class="r">${Number(inv.due).toFixed(2)}</td></tr>` : ''}
    </table><hr>
    <div class="b">GST summary</div>
    <table><tr><th>Rate</th><th class="r">Taxable</th><th class="r">CGST</th><th class="r">SGST</th></tr>
    ${Object.entries(byRate).map(([rate, v]) => `<tr><td>${rate}%</td><td class="r">${v.taxable.toFixed(2)}</td><td class="r">${(v.gst / 2).toFixed(2)}</td><td class="r">${(v.gst / 2).toFixed(2)}</td></tr>`).join('')}
    </table><hr>
    <div class="c">${esc(s.receipt_footer || '')}</div>
  </div>`;
}
function printReceipt(inv) {
  $('#print-area').innerHTML = receiptHtml(inv);
  window.print();
  setTimeout(() => { $('#print-area').innerHTML = ''; }, 500);
}
function whatsappLink(inv, phone) {
  let p = String(phone || '').replace(/\D/g, '');
  if (p.length === 10) p = '91' + p;
  const s = inv.settings || state.settings;
  const lines = [`*${s.shop_name}* – Invoice ${inv.invoice_no}`, `Date: ${inv.created_at || inv.date}`, ''];
  inv.items.forEach((i) => lines.push(`${i.name}  ${qtyFmt(i.qty)} x ${Number(i.price).toFixed(2)} = ${Number(i.total).toFixed(2)}`));
  lines.push('', `Total: ₹${Number(inv.total).toFixed(2)}`, `Paid: ₹${Number(inv.paid).toFixed(2)}`);
  if (inv.due > 0) lines.push(`Balance due: ₹${Number(inv.due).toFixed(2)}`);
  lines.push('', s.receipt_footer || 'Thank you!');
  return `https://wa.me/${p}?text=${encodeURIComponent(lines.join('\n'))}`;
}
function showInvoice(inv) {
  const m = modal('Invoice ' + inv.invoice_no, `
    ${receiptHtml(inv)}
    <div class="row end" style="margin-top:14px">
      <input id="waPhone" placeholder="Customer WhatsApp number" value="${esc(inv.customer_phone || '')}" style="max-width:220px">
      <button class="btn" id="waBtn">Send on WhatsApp</button>
      <button class="btn primary" id="prBtn">Print</button>
      <button class="btn" data-close>Close</button>
    </div>`);
  on($('#prBtn', m.el), 'click', () => printReceipt(inv));
  on($('#waBtn', m.el), 'click', () => {
    const ph = $('#waPhone', m.el).value.replace(/\D/g, '');
    if (ph.length < 10) throw new Error('Enter the customer\'s 10-digit mobile number');
    window.open(whatsappLink(inv, ph), '_blank');
  });
}

// ------------------------------------------------------------ POS
async function viewPOS(root) {
  const cart = [];                          // {p, qty, price}
  let mode = 'cash';
  const customers = await GET('/customers');
  root.innerHTML = `<div class="pos">
    <section class="pos-left">
      <input id="q" class="big" placeholder="Scan barcode or type product name, then Enter   (F2 = focus)" autocomplete="off">
      <div id="results" class="results"></div>
    </section>
    <section class="pos-right">
      <div class="cart-wrap"><table class="t"><thead><tr><th>Item</th><th class="right">Price</th><th class="right">Qty</th><th class="right">Amount</th><th></th></tr></thead><tbody id="cart"></tbody></table>
        <p id="empty" class="muted" style="padding:16px">Cart is empty. Scan or tap a product.</p></div>
      <div class="pos-foot">
        <div class="row" style="margin-bottom:8px">
          <select id="cust" style="flex:1"><option value="">Walk-in customer</option>${opts(customers, 'id', (c) => c.name + (c.phone ? ' · ' + c.phone : '') + (c.balance > 0 ? ' (owes ' + c.balance + ')' : ''))}</select>
          <button class="btn small" id="newCust">+ New</button>
        </div>
        <div class="sumline"><span>Sub-total</span><b id="sub">0.00</b></div>
        <div class="sumline"><span>Discount ₹ ${isMgr() ? '' : '<small class="muted">(max 10%)</small>'}</span><input id="disc" type="number" min="0" step="any" style="width:100px;text-align:right" value="0"></div>
        <div class="sumline total"><span>TOTAL</span><span id="tot">₹0</span></div>
        <div class="modes" id="modes">${['cash', 'upi', 'card', 'credit'].map((m) => `<button data-m="${m}" class="${m === mode ? 'on' : ''}">${m === 'credit' ? 'Udhaar' : m.toUpperCase()}</button>`).join('')}</div>
        <div class="sumline"><span>Amount received</span><input id="paid" type="number" min="0" step="any" style="width:120px;text-align:right" placeholder="full"></div>
        <div class="sumline"><span id="chgLbl">Change / Due</span><b id="chg">0.00</b></div>
        <button class="btn primary block" id="charge" style="margin-top:8px;padding:12px;font-size:16px">Charge &amp; print  (F9)</button>
      </div>
    </section></div>`;
  const q = $('#q'); q.focus();

  const calc = () => {
    const sub = cart.reduce((s, l) => s + l.qty * l.price, 0);
    let disc = Math.max(0, Number($('#disc').value) || 0);
    disc = Math.min(disc, isMgr() ? sub : sub * 0.1, sub);
    const total = Math.round(sub - disc);
    const paidTxt = $('#paid').value;
    const paid = paidTxt === '' ? (mode === 'credit' ? 0 : total) : Number(paidTxt);
    return { sub, disc, total, paid };
  };
  const refreshTotals = () => {
    const c = calc();
    $('#sub').textContent = c.sub.toFixed(2);
    $('#tot').textContent = '₹' + c.total;
    const diff = c.paid - c.total;
    $('#chgLbl').textContent = diff >= 0 ? 'Change to return' : 'Balance due (udhaar)';
    $('#chg').textContent = Math.abs(diff).toFixed(2);
  };
  const renderCart = () => {
    $('#empty').classList.toggle('hidden', cart.length > 0);
    $('#cart').innerHTML = cart.map((l, i) => `<tr data-i="${i}">
      <td>${esc(l.p.name)}<br><small class="muted">${l.p.unit} · stock ${qtyFmt(l.p.stock)}</small></td>
      <td class="right">${isMgr() ? `<input class="qty" data-f="price" type="number" step="any" min="0" value="${l.price}">` : Number(l.price).toFixed(2)}</td>
      <td class="right"><input class="qty" data-f="qty" type="number" step="any" min="0" value="${l.qty}"></td>
      <td class="right">${(l.qty * l.price).toFixed(2)}</td>
      <td><button class="btn small danger" data-del>×</button></td></tr>`).join('');
    refreshTotals();
  };
  const addToCart = (p) => {
    if (p.type === 'raw') return toast('Raw materials cannot be sold', 'error');
    const ex = cart.find((l) => l.p.id === p.id);
    if (ex) ex.qty = Math.round((ex.qty + 1) * 1000) / 1000; else cart.push({ p, qty: 1, price: p.sale_price });
    if (p.stock <= 0) toast(`${p.name} shows 0 stock`, 'error');
    renderCart();
  };
  const showResults = async (term) => {
    const rows = await GET('/products?limit=60' + (term ? '&q=' + encodeURIComponent(term) : ''));
    const sellable = rows.filter((p) => p.type !== 'raw');
    $('#results').innerHTML = sellable.map((p) => `<button class="prod ${p.stock <= 0 ? 'out' : ''}" data-id="${p.id}">
      <b>${esc(p.name)}</b><span class="p">${money(p.sale_price)}</span> <small class="muted">/ ${esc(p.unit)}</small><br>
      <small class="muted">${p.stock <= 0 ? 'Out of stock' : 'Stock ' + qtyFmt(p.stock)}</small></button>`).join('') || '<p class="muted">No products found.</p>';
    $$('#results .prod').forEach((b) => b.addEventListener('click', () => { addToCart(sellable.find((p) => p.id === Number(b.dataset.id))); q.focus(); }));
    return sellable;
  };
  await showResults('');
  q.addEventListener('input', debounce(guard(() => showResults(q.value.trim())), 180));
  on(q, 'keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const term = q.value.trim(); if (!term) return;
    try { addToCart(await GET('/products/barcode/' + encodeURIComponent(term))); }
    catch { const list = await showResults(term); if (list.length === 1) addToCart(list[0]); else if (!list.length) toast('No match', 'error'); else return; }
    q.value = ''; await showResults(''); q.focus();
  });

  $('#cart').addEventListener('input', (e) => {
    const tr = e.target.closest('tr'); if (!tr) return;
    const l = cart[Number(tr.dataset.i)]; l[e.target.dataset.f] = Number(e.target.value) || 0;
    tr.children[3].textContent = (l.qty * l.price).toFixed(2); refreshTotals();
  });
  $('#cart').addEventListener('change', renderCart);
  $('#cart').addEventListener('click', (e) => { const b = e.target.closest('[data-del]'); if (b) { cart.splice(Number(b.closest('tr').dataset.i), 1); renderCart(); } });
  $('#disc').addEventListener('input', refreshTotals);
  $('#paid').addEventListener('input', refreshTotals);
  $('#modes').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    mode = b.dataset.m; $$('#modes button').forEach((x) => x.classList.toggle('on', x === b)); refreshTotals();
  });
  on($('#newCust'), 'click', () => customerForm(null, (id, c) => {
    $('#cust').insertAdjacentHTML('beforeend', `<option value="${id}" selected>${esc(c.name)}</option>`); $('#cust').value = id;
  }));

  const charge = guard(async () => {
    if (!cart.length) throw new Error('The cart is empty');
    const c = calc();
    const body = {
      items: cart.map((l) => ({ product_id: l.p.id, qty: l.qty, ...(isMgr() && l.price !== l.p.sale_price ? { price: l.price } : {}) })),
      customer_id: $('#cust').value || null, discount: c.disc, payment_mode: mode,
      paid: $('#paid').value === '' ? undefined : Number($('#paid').value),
    };
    $('#charge').disabled = true;
    try {
      const inv = await POST('/sales', body);
      cart.length = 0; $('#disc').value = 0; $('#paid').value = ''; $('#cust').value = '';
      renderCart(); await showResults(''); showInvoice(inv); toast('Sale saved: ' + inv.invoice_no);
    } finally { $('#charge').disabled = false; }
  });
  on($('#charge'), 'click', charge);
  posKeys = (e) => {
    if (e.key === 'F9') { e.preventDefault(); charge(); }
    if (e.key === 'F2') { e.preventDefault(); q.focus(); }
  };
  window.addEventListener('keydown', posKeys);
  renderCart();
}

// ------------------------------------------------------------ invoices list
async function viewSales(root) {
  let from = todayStr(), to = todayStr(), term = '';
  root.innerHTML = pageHead('Invoices') + `<div class="toolbar">
    <input type="date" id="f" value="${from}"><input type="date" id="t" value="${to}"><input id="s" placeholder="Invoice no / customer / phone">
    <button class="btn" id="go">Search</button></div><div class="card tbl-wrap" id="list"></div>`;
  const load = guard(async () => {
    from = $('#f').value; to = $('#t').value; term = $('#s').value.trim();
    const rows = await GET(`/sales?from=${from}&to=${to}&q=${encodeURIComponent(term)}`);
    $('#list').innerHTML = `<table class="t"><thead><tr><th>Invoice</th><th>Time</th><th>Customer</th><th>Mode</th><th class="right">Total</th><th class="right">Paid</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.invoice_no)} ${r.status === 'void' ? '<span class="tag bad">cancelled</span>' : ''}</td><td>${esc(r.created_at)}</td><td>${esc(r.customer || '—')}</td>
      <td><span class="tag gray">${esc(r.payment_mode)}</span></td><td class="right">${money(r.total)}</td><td class="right">${money(r.paid)}</td>
      <td class="nowrap"><button class="btn small" data-v="${r.id}">View</button> ${isMgr() && r.status !== 'void' ? `<button class="btn small danger" data-x="${r.id}">Cancel</button>` : ''}</td></tr>`).join('') ||
      '<tr><td colspan="7" class="muted">No invoices in this range.</td></tr>'}</tbody></table>`;
    $$('[data-v]', $('#list')).forEach((b) => on(b, 'click', async () => showInvoice(await GET('/sales/' + b.dataset.v))));
    $$('[data-x]', $('#list')).forEach((b) => on(b, 'click', async () => {
      if (!confirm('Cancel this invoice? Stock will be returned and any udhaar reversed.')) return;
      await POST(`/sales/${b.dataset.x}/void`); toast('Invoice cancelled'); load();
    }));
  });
  on($('#go'), 'click', load); $('#s').addEventListener('keydown', (e) => e.key === 'Enter' && load()); load();
}

// ------------------------------------------------------------ products
async function viewProducts(root) {
  const cats = await GET('/categories');
  root.innerHTML = pageHead('Products', isMgr() ? '<button class="btn" id="expP">Export CSV</button><button class="btn primary" id="addP">+ Add product</button>' : '') + `
    <div class="toolbar"><input id="s" placeholder="Search name / SKU / barcode">
      <select id="ty"><option value="">All types</option><option value="trading">Trading (bought &amp; sold)</option><option value="raw">Raw material</option><option value="finished">Finished (made in-house)</option></select>
      <select id="ct"><option value="">All categories</option>${opts(cats, 'id', (c) => c.name)}</select>
      <label style="margin:0"><input type="checkbox" id="lw" style="width:auto"> low stock only</label></div>
    <div class="card tbl-wrap" id="list"></div>`;
  let rows = [];
  const load = guard(async () => {
    const qs = new URLSearchParams({ active: 'all' });
    if ($('#s').value.trim()) qs.set('q', $('#s').value.trim());
    if ($('#ty').value) qs.set('type', $('#ty').value);
    if ($('#ct').value) qs.set('category_id', $('#ct').value);
    if ($('#lw').checked) qs.set('low', '1');
    rows = await GET('/products?' + qs);
    $('#list').innerHTML = `<table class="t"><thead><tr><th>SKU</th><th>Name</th><th>Category</th><th>Type</th><th class="right">MRP</th><th class="right">Price</th><th class="right">Cost</th><th>GST</th><th class="right">Stock</th><th>Next expiry</th><th></th></tr></thead><tbody>
      ${rows.map((p) => `<tr style="${p.active ? '' : 'opacity:.5'}"><td>${esc(p.sku)}</td><td>${esc(p.name)}</td><td>${esc(p.category || '')}</td><td><span class="tag gray">${p.type}</span></td>
      <td class="right">${p.mrp ? Number(p.mrp).toFixed(2) : ''}</td><td class="right">${Number(p.sale_price).toFixed(2)}</td><td class="right">${Number(p.cost_price).toFixed(2)}</td><td>${p.gst_rate}%</td>
      <td class="right"><b>${qtyFmt(p.stock)}</b> ${esc(p.unit)} ${p.reorder_level > 0 && p.stock <= p.reorder_level ? '<span class="tag warn">low</span>' : ''}</td>
      <td>${p.next_expiry ? dFmt(p.next_expiry) : ''}</td>
      <td class="nowrap">${isMgr() ? `<button class="btn small" data-e="${p.id}">Edit</button> <button class="btn small" data-a="${p.id}">Adjust</button>` : ''}</td></tr>`).join('') ||
      '<tr><td colspan="11" class="muted">No products yet.</td></tr>'}</tbody></table>`;
    $$('[data-e]', $('#list')).forEach((b) => on(b, 'click', () => productForm(rows.find((p) => p.id === Number(b.dataset.e)), cats, load)));
    $$('[data-a]', $('#list')).forEach((b) => on(b, 'click', () => adjustForm(rows.find((p) => p.id === Number(b.dataset.a)), load)));
  });
  ['input', 'change'].forEach((ev) => ['s', 'ty', 'ct', 'lw'].forEach((id) => $('#' + id).addEventListener(ev, debounce(load, 250))));
  if (isMgr()) {
    on($('#addP'), 'click', () => productForm(null, cats, load));
    on($('#expP'), 'click', () => downloadCSV(rows.map((p) => ({ sku: p.sku, barcode: p.barcode, name: p.name, category: p.category, type: p.type, unit: p.unit, hsn: p.hsn, gst: p.gst_rate, mrp: p.mrp, price: p.sale_price, cost: p.cost_price, stock: p.stock })), 'products'));
  }
  load();
}

function productForm(p, cats, done) {
  const e = !!p;
  const m = modal(e ? 'Edit product' : 'Add product', `<form id="pf">
    <div class="grid2"><label>Name *<input name="name" required value="${esc(p?.name)}"></label>
    <label>Category<select name="category_id"><option value="">—</option>${opts(cats, 'id', (c) => c.name, p?.category_id)}</select></label></div>
    <div class="grid3"><label>SKU (auto if blank)<input name="sku" value="${esc(p?.sku)}"></label>
    <label>Barcode<input name="barcode" value="${esc(p?.barcode)}"></label>
    <label>HSN code<input name="hsn" value="${esc(p?.hsn)}"></label></div>
    <div class="grid3"><label>Type<select name="type">${['trading', 'raw', 'finished'].map((t) => `<option ${p?.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    <label>Unit<input name="unit" value="${esc(p?.unit || 'pcs')}" list="units"></label>
    <label>GST %<select name="gst_rate">${[0, 0.25, 3, 5, 12, 18, 28].map((g) => `<option ${Number(p?.gst_rate ?? 0) === g ? 'selected' : ''}>${g}</option>`).join('')}</select></label></div>
    <datalist id="units"><option>pcs</option><option>kg</option><option>g</option><option>l</option><option>ml</option><option>pack</option><option>dozen</option></datalist>
    <div class="grid4"><label>MRP<input name="mrp" type="number" step="any" min="0" value="${p?.mrp ?? ''}"></label>
    <label>Selling price (incl. GST)<input name="sale_price" type="number" step="any" min="0" value="${p?.sale_price ?? ''}"></label>
    <label>Cost price (ex-GST)<input name="cost_price" type="number" step="any" min="0" value="${p?.cost_price ?? ''}"></label>
    <label>Reorder level<input name="reorder_level" type="number" step="any" min="0" value="${p?.reorder_level ?? ''}"></label></div>
    ${e ? '' : `<div class="grid3"><label>Opening stock<input name="opening_qty" type="number" step="any" min="0"></label>
      <label>Opening batch no.<input name="opening_batch"></label><label>Opening expiry<input name="opening_expiry" type="date"></label></div>`}
    <div class="row"><label style="margin:0"><input type="checkbox" name="track_expiry" value="1" style="width:auto" ${p?.track_expiry === 0 ? '' : 'checked'}> track expiry</label>
    ${e ? `<label style="margin:0"><input type="checkbox" name="active" value="1" style="width:auto" ${p.active ? 'checked' : ''}> active</label>` : ''}</div>
    <div class="row end" style="margin-top:14px"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
  on($('#pf', m.el), 'submit', async (ev) => {
    ev.preventDefault();
    const o = formObj(ev.target);
    o.track_expiry = $('[name=track_expiry]', m.el).checked ? 1 : 0;
    if (e) o.active = $('[name=active]', m.el).checked ? 1 : 0;
    if (e) await PUT('/products/' + p.id, o); else await POST('/products', o);
    m.close(); toast('Product saved'); done && done();
  });
}
function adjustForm(p, done) {
  const m = modal('Adjust stock: ' + p.name, `<p class="muted">Current stock: <b>${qtyFmt(p.stock)} ${esc(p.unit)}</b>. Use a negative number to remove stock (damaged, expired, count correction).</p>
    <form id="af"><div class="grid2"><label>Quantity (+/−) *<input name="qty" type="number" step="any" required></label>
    <label>Reason<select name="reason"><option value="damaged">Damaged / spoiled</option><option value="expired">Expired</option><option value="count">Stock count correction</option><option value="other">Other</option></select></label></div>
    <label>Expiry date (only when adding stock)<input name="expiry_date" type="date"></label>
    <label>Notes<input name="notes"></label>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save adjustment</button></div></form>`);
  on($('#af', m.el), 'submit', async (ev) => {
    ev.preventDefault();
    const r = await POST('/adjustments', { product_id: p.id, ...formObj(ev.target) });
    m.close(); toast('Stock is now ' + qtyFmt(r.stock)); done && done();
  });
}

// ------------------------------------------------------------ stock & expiry
async function viewStock(root) {
  const d = await GET('/reports/stock');
  let tab = 'low';
  root.innerHTML = pageHead('Stock & Expiry', `<span class="muted">Stock value at cost: <b>${money(d.total_value)}</b></span>`) +
    `<div class="tabs" id="tabs"><button data-t="low">Low stock (${d.low.length})</button><button data-t="expiry">Expiry (${d.expiry.length})</button><button data-t="all">All stock</button>${isMgr() ? '<button data-t="log">Adjustment log</button>' : ''}</div><div class="card tbl-wrap" id="body"></div>`;
  const draw = guard(async () => {
    $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === tab));
    const B = $('#body');
    if (tab === 'low') {
      B.innerHTML = `<table class="t"><thead><tr><th>Product</th><th class="right">In stock</th><th class="right">Reorder level</th><th class="right">Suggested order</th></tr></thead><tbody>${d.low.map((p) =>
        `<tr><td>${esc(p.name)}</td><td class="right">${qtyFmt(p.stock)} ${esc(p.unit)}</td><td class="right">${qtyFmt(p.reorder_level)}</td><td class="right">${qtyFmt(Math.max(p.reorder_level * 2 - p.stock, 0))} ${esc(p.unit)}</td></tr>`).join('') || '<tr><td class="muted">Nothing is low. 🎉</td></tr>'}</tbody></table>`;
    } else if (tab === 'expiry') {
      B.innerHTML = `<table class="t"><thead><tr><th>Product</th><th>Batch</th><th>Expiry</th><th>Status</th><th class="right">Qty</th><th class="right">Value</th><th></th></tr></thead><tbody>${d.expiry.map((b) =>
        `<tr><td>${esc(b.name)}</td><td>${esc(b.batch_no)}</td><td>${dFmt(b.expiry_date)}</td><td><span class="tag ${b.status === 'expired' ? 'bad' : 'warn'}">${b.status === 'expired' ? 'expired' : 'expiring soon'}</span></td>
        <td class="right">${qtyFmt(b.qty)} ${esc(b.unit)}</td><td class="right">${money(b.value)}</td>
        <td>${isMgr() ? `<button class="btn small danger" data-w="${b.id}">Write off</button>` : ''}</td></tr>`).join('') || '<tr><td class="muted">No batches near expiry.</td></tr>'}</tbody></table>`;
      $$('[data-w]', B).forEach((btn) => on(btn, 'click', async () => {
        const b = d.expiry.find((x) => x.id === Number(btn.dataset.w));
        if (!confirm(`Write off ${qtyFmt(b.qty)} ${b.unit} of ${b.name} (batch ${b.batch_no})?`)) return;
        await POST('/adjustments', { product_id: b.product_id, batch_id: b.id, qty: -b.qty, reason: 'expired' });
        toast('Written off'); route();
      }));
    } else if (tab === 'all') {
      B.innerHTML = `<div class="toolbar"><button class="btn" id="ex">Export CSV</button></div><table class="t"><thead><tr><th>Product</th><th>Type</th><th class="right">Stock</th><th class="right">Cost</th><th class="right">Value</th></tr></thead><tbody>${d.products.map((p) =>
        `<tr><td>${esc(p.name)}</td><td><span class="tag gray">${p.type}</span></td><td class="right">${qtyFmt(p.stock)} ${esc(p.unit)}</td><td class="right">${Number(p.cost_price).toFixed(2)}</td><td class="right">${money(p.value)}</td></tr>`).join('')}</tbody></table>`;
      on($('#ex', B), 'click', () => downloadCSV(d.products.map((p) => ({ name: p.name, type: p.type, unit: p.unit, stock: p.stock, cost: p.cost_price, value: p.value })), 'stock'));
    } else {
      const log = await GET('/adjustments');
      B.innerHTML = `<table class="t"><thead><tr><th>Date</th><th>Product</th><th class="right">Qty</th><th>Reason</th><th class="right">Cost</th><th>Notes</th></tr></thead><tbody>${log.map((a) =>
        `<tr><td>${dFmt(a.date)}</td><td>${esc(a.name)}</td><td class="right">${qtyFmt(a.qty)} ${esc(a.unit)}</td><td>${esc(a.reason)}</td><td class="right">${money(a.cost)}</td><td>${esc(a.notes || '')}</td></tr>`).join('') || '<tr><td class="muted">No adjustments yet.</td></tr>'}</tbody></table>`;
    }
  });
  $$('#tabs button').forEach((b) => on(b, 'click', () => { tab = b.dataset.t; draw(); }));
  draw();
}

// ------------------------------------------------------------ purchases
async function viewPurchases(root) {
  root.innerHTML = pageHead('Purchases', '<button class="btn primary" id="np">+ New purchase</button>') +
    `<div class="toolbar"><input type="date" id="f" value="${monthStartStr()}"><input type="date" id="t" value="${todayStr()}"><button class="btn" id="go">Show</button></div><div class="card tbl-wrap" id="list"></div>`;
  const load = guard(async () => {
    const rows = await GET(`/purchases?from=${$('#f').value}&to=${$('#t').value}`);
    $('#list').innerHTML = `<table class="t"><thead><tr><th>Date</th><th>Bill no</th><th>Supplier</th><th class="right">Taxable</th><th class="right">GST</th><th class="right">Total</th><th class="right">Paid</th><th></th></tr></thead><tbody>${rows.map((r) =>
      `<tr><td>${dFmt(r.date)}</td><td>${esc(r.bill_no || '#' + r.id)}</td><td>${esc(r.supplier || '—')}</td><td class="right">${money(r.taxable)}</td><td class="right">${money(r.gst)}</td><td class="right">${money(r.total)}</td><td class="right">${money(r.paid)}</td>
      <td><button class="btn small" data-v="${r.id}">View</button></td></tr>`).join('') || '<tr><td colspan="8" class="muted">No purchases in this range.</td></tr>'}</tbody></table>`;
    $$('[data-v]', $('#list')).forEach((b) => on(b, 'click', async () => {
      const p = await GET('/purchases/' + b.dataset.v);
      modal('Purchase ' + (p.bill_no || '#' + p.id), `<p>${esc(p.supplier || 'No supplier')} · ${dFmt(p.date)}</p><table class="t"><thead><tr><th>Item</th><th>Batch</th><th>Expiry</th><th class="right">Qty</th><th class="right">Cost</th><th class="right">GST</th><th class="right">Amount</th></tr></thead><tbody>${p.items.map((i) =>
        `<tr><td>${esc(i.name)}</td><td>${esc(i.batch_no || '')}</td><td>${dFmt(i.expiry_date)}</td><td class="right">${qtyFmt(i.qty)} ${esc(i.unit)}</td><td class="right">${Number(i.cost).toFixed(2)}</td><td class="right">${i.gst_rate}%</td><td class="right">${Number(i.amount).toFixed(2)}</td></tr>`).join('')}</tbody></table>
        <p class="right"><b>Total ${money(p.total)}</b> · Paid ${money(p.paid)}</p>`, { wide: true });
    }));
  });
  on($('#go'), 'click', load);
  on($('#np'), 'click', async () => purchaseForm(load));
  load();
}
async function purchaseForm(done) {
  const [prods, sups] = await Promise.all([GET('/products'), GET('/suppliers')]);
  const buyable = prods.filter((p) => p.type !== 'finished');
  const label = (p) => `${p.name} [${p.sku}]`;
  const m = modal('New purchase', `<form id="pf">
    <div class="grid4"><label>Supplier<select name="supplier_id"><option value="">—</option>${opts(sups, 'id', (s) => s.name)}</select></label>
    <label>Supplier bill no.<input name="bill_no"></label><label>Date<input name="date" type="date" value="${todayStr()}"></label>
    <label>Paid now (₹)<input name="paid" type="number" min="0" step="any" value="0"></label></div>
    <datalist id="dl">${buyable.map((p) => `<option value="${esc(label(p))}">`).join('')}</datalist>
    <div class="tbl-wrap"><table class="t"><thead><tr><th style="min-width:230px">Product</th><th>Qty</th><th>Cost (ex-GST)</th><th>GST %</th><th>Batch</th><th>Expiry</th><th>New MRP</th><th>New price</th><th class="right">Amount</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
    <div class="row" style="margin-top:8px"><button type="button" class="btn small" id="addRow">+ Add item</button><span style="flex:1"></span><b id="grand">Total ₹0.00</b></div>
    <div id="perr" class="err"></div>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save purchase</button></div></form>`, { wide: true });
  const rowsEl = $('#rows', m.el);
  const total = () => {
    let t = 0;
    $$('tr', rowsEl).forEach((tr) => { const v = (n) => Number($(`[data-f=${n}]`, tr).value) || 0; const a = v('qty') * v('cost') * (1 + v('gst_rate') / 100); $('.amt', tr).textContent = a.toFixed(2); t += a; });
    $('#grand', m.el).textContent = 'Total ₹' + t.toFixed(2);
  };
  const addRow = () => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input data-f="pick" list="dl" placeholder="type to search"></td><td><input data-f="qty" type="number" step="any" min="0" style="width:80px"></td>
      <td><input data-f="cost" type="number" step="any" min="0" style="width:90px"></td><td><input data-f="gst_rate" type="number" step="any" min="0" style="width:65px"></td>
      <td><input data-f="batch_no" style="width:90px"></td><td><input data-f="expiry_date" type="date"></td>
      <td><input data-f="mrp" type="number" step="any" style="width:80px"></td><td><input data-f="sale_price" type="number" step="any" style="width:80px"></td>
      <td class="right amt">0.00</td><td><button type="button" class="btn small danger">×</button></td>`;
    rowsEl.appendChild(tr);
    $('[data-f=pick]', tr).addEventListener('change', (e) => {
      const p = buyable.find((x) => label(x) === e.target.value);
      if (p) { $('[data-f=gst_rate]', tr).value = p.gst_rate; if (!$('[data-f=cost]', tr).value) $('[data-f=cost]', tr).value = p.cost_price || ''; tr.dataset.pid = p.id; }
      else tr.dataset.pid = '';
      total();
    });
    tr.addEventListener('input', total);
    $('button', tr).addEventListener('click', () => { tr.remove(); total(); });
  };
  addRow(); on($('#addRow', m.el), 'click', addRow);
  on($('#pf', m.el), 'submit', async (ev) => {
    ev.preventDefault(); $('#perr', m.el).textContent = '';
    const o = formObj(ev.target);
    const items = $$('tr', rowsEl).filter((tr) => tr.dataset.pid).map((tr) => {
      const g = (n) => $(`[data-f=${n}]`, tr).value;
      return { product_id: Number(tr.dataset.pid), qty: g('qty'), cost: g('cost'), gst_rate: g('gst_rate'), batch_no: g('batch_no'), expiry_date: g('expiry_date'), mrp: g('mrp'), sale_price: g('sale_price') };
    });
    try { await POST('/purchases', { ...o, items }); m.close(); toast('Purchase saved and stock updated'); done && done(); }
    catch (e) { $('#perr', m.el).textContent = e.message; }
  });
}

// ------------------------------------------------------------ production (manufacturing)
async function viewProduction(root) {
  const [recipes, history] = await Promise.all([GET('/recipes'), GET('/production')]);
  root.innerHTML = pageHead('Production', '<button class="btn primary" id="nr">+ New recipe</button>') + `
    <p class="muted">A recipe lists the raw materials needed to make one batch of a finished product. Producing a batch uses up raw stock (earliest expiry first), adds finished stock, and works out the cost per unit.</p>
    <div class="cards">${recipes.map((r) => `<div class="stat"><div class="k">${esc(r.name)}</div><div class="v" style="font-size:17px">${esc(r.product_name)}</div>
      <div class="muted">${qtyFmt(r.output_qty)} ${esc(r.product_unit)} per run · est. cost ${money(r.unit_cost_estimate)}/${esc(r.product_unit)}</div>
      <div class="muted">You can make up to <b>${qtyFmt(r.max_runs)}</b> runs with current stock</div>
      <div class="row" style="margin-top:8px"><button class="btn small primary" data-p="${r.id}">Produce</button><button class="btn small" data-e="${r.id}">Edit</button><button class="btn small danger" data-d="${r.id}">Delete</button></div></div>`).join('') || '<p class="muted">No recipes yet. Create raw-material and finished products first, then add a recipe.</p>'}</div>
    <div class="card"><h2>Production history</h2><div class="tbl-wrap"><table class="t"><thead><tr><th>Date</th><th>Recipe</th><th>Product</th><th class="right">Runs</th><th class="right">Produced</th><th class="right">Material</th><th class="right">Other</th><th class="right">Unit cost</th></tr></thead><tbody>${history.map((h) =>
      `<tr><td>${dFmt(h.date)}</td><td>${esc(h.recipe_name)}</td><td>${esc(h.product_name)}</td><td class="right">${qtyFmt(h.runs)}</td><td class="right">${qtyFmt(h.qty_produced)} ${esc(h.unit)}</td><td class="right">${money(h.material_cost)}</td><td class="right">${money(h.other_cost)}</td><td class="right">${money(h.unit_cost)}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">Nothing produced yet.</td></tr>'}</tbody></table></div></div>`;
  on($('#nr'), 'click', () => recipeForm(null, route));
  $$('[data-e]').forEach((b) => on(b, 'click', () => recipeForm(recipes.find((r) => r.id === Number(b.dataset.e)), route)));
  $$('[data-d]').forEach((b) => on(b, 'click', async () => { if (confirm('Delete this recipe? Past production records are kept.')) { await api('DELETE', '/recipes/' + b.dataset.d); route(); } }));
  $$('[data-p]').forEach((b) => on(b, 'click', () => produceForm(recipes.find((r) => r.id === Number(b.dataset.p)))));
}
function produceForm(r) {
  const m = modal('Produce: ' + r.product_name, `<form id="pr"><div class="grid2"><label>Number of runs<input name="runs" type="number" min="0" step="any" value="1" required></label>
    <label>Date<input name="date" type="date" value="${todayStr()}"></label></div>
    <table class="t"><thead><tr><th>Raw material</th><th class="right">Needed</th><th class="right">In stock</th></tr></thead><tbody id="need"></tbody></table>
    <p id="sum" class="muted"></p><label>Notes<input name="notes"></label><div id="perr" class="err"></div>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Start production</button></div></form>`);
  const upd = () => {
    const runs = Number($('[name=runs]', m.el).value) || 0;
    $('#need', m.el).innerHTML = r.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="right">${qtyFmt(i.qty * runs)} ${esc(i.unit)}</td><td class="right ${i.stock < i.qty * runs ? 'err' : ''}">${qtyFmt(i.stock)}</td></tr>`).join('');
    $('#sum', m.el).textContent = `Will produce ${qtyFmt(r.output_qty * runs)} ${r.product_unit}. Estimated cost ${money((r.material_cost * runs) + (r.other_cost * runs))}.`;
  };
  upd(); $('[name=runs]', m.el).addEventListener('input', upd);
  on($('#pr', m.el), 'submit', async (ev) => {
    ev.preventDefault();
    try { const o = await POST('/production', { recipe_id: r.id, ...formObj(ev.target) }); m.close(); toast(`Produced ${qtyFmt(o.qty_produced)} ${o.unit} at ${money(o.unit_cost)} each`); route(); }
    catch (e) { $('#perr', m.el).textContent = e.message; }
  });
}
async function recipeForm(r, done) {
  const prods = await GET('/products');
  const finished = prods.filter((p) => p.type === 'finished'), ingr = prods.filter((p) => p.type !== 'finished');
  const m = modal(r ? 'Edit recipe' : 'New recipe', `<form id="rf">
    <div class="grid2"><label>Recipe name *<input name="name" required value="${esc(r?.name)}"></label>
    <label>Finished product made *<select name="product_id" required><option value="">Choose…</option>${opts(finished, 'id', (p) => p.name + ' (' + p.unit + ')', r?.product_id)}</select></label></div>
    ${finished.length ? '' : '<p class="err">No finished products yet. Add a product with type "finished" first.</p>'}
    <div class="grid3"><label>Output per run<input name="output_qty" type="number" step="any" min="0" required value="${r?.output_qty ?? 1}"></label>
    <label>Labour / packing cost per run (₹)<input name="other_cost" type="number" step="any" min="0" value="${r?.other_cost ?? 0}"></label>
    <label>Shelf life (days)<input name="shelf_life_days" type="number" min="0" value="${r?.shelf_life_days ?? ''}"></label></div>
    <h2>Raw materials per run</h2><table class="t"><tbody id="ing"></tbody></table>
    <button type="button" class="btn small" id="addI" style="margin:8px 0">+ Add material</button>
    <label>Notes<input name="notes" value="${esc(r?.notes)}"></label><div id="perr" class="err"></div>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save recipe</button></div></form>`, { wide: true });
  const addI = (it) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><select data-f="product_id"><option value="">Choose material…</option>${opts(ingr, 'id', (p) => `${p.name} (${p.unit})`, it?.product_id)}</select></td>
      <td style="width:130px"><input data-f="qty" type="number" step="any" min="0" placeholder="qty" value="${it?.qty ?? ''}"></td><td style="width:40px"><button type="button" class="btn small danger">×</button></td>`;
    $('#ing', m.el).appendChild(tr); $('button', tr).addEventListener('click', () => tr.remove());
  };
  (r ? r.items : [null]).forEach(addI); on($('#addI', m.el), 'click', () => addI(null));
  on($('#rf', m.el), 'submit', async (ev) => {
    ev.preventDefault();
    const o = formObj(ev.target);
    o.items = $$('#ing tr', m.el).map((tr) => ({ product_id: $('[data-f=product_id]', tr).value, qty: $('[data-f=qty]', tr).value })).filter((i) => i.product_id);
    try { if (r) await PUT('/recipes/' + r.id, o); else await POST('/recipes', o); m.close(); toast('Recipe saved'); done && done(); }
    catch (e) { $('#perr', m.el).textContent = e.message; }
  });
}

// ------------------------------------------------------------ customers & suppliers
function customerForm(c, done) {
  const m = modal(c ? 'Edit customer' : 'New customer', `<form id="cf"><label>Name *<input name="name" required value="${esc(c?.name)}"></label>
    <label>Mobile<input name="phone" value="${esc(c?.phone)}"></label><label>Address<input name="address" value="${esc(c?.address)}"></label>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
  on($('#cf', m.el), 'submit', async (ev) => {
    ev.preventDefault(); const o = formObj(ev.target);
    const r = c ? await PUT('/customers/' + c.id, o) : await POST('/customers', o);
    m.close(); toast('Customer saved'); done && done(c ? c.id : r.id, o);
  });
}
function supplierForm(s, done) {
  const m = modal(s ? 'Edit supplier' : 'New supplier', `<form id="sf"><label>Name *<input name="name" required value="${esc(s?.name)}"></label>
    <div class="grid2"><label>Phone<input name="phone" value="${esc(s?.phone)}"></label><label>GSTIN<input name="gstin" value="${esc(s?.gstin)}"></label></div>
    <label>Address<input name="address" value="${esc(s?.address)}"></label>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
  on($('#sf', m.el), 'submit', async (ev) => {
    ev.preventDefault(); const o = formObj(ev.target);
    if (s) await PUT('/suppliers/' + s.id, o); else await POST('/suppliers', o);
    m.close(); toast('Supplier saved'); done && done();
  });
}
async function ledger(kind, party) {
  const l = await GET(`/${kind}s/${party.id}/ledger`);
  modal(`${party.name} – ledger`, `<p>Outstanding: <b>${money(l.party.balance)}</b>${kind === 'customer' ? ` · Loyalty points: ${l.party.points}` : ''}</p>
    <table class="t"><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th class="right">Amount</th><th class="right">Paid</th></tr></thead><tbody>${l.entries.map((e) =>
    `<tr><td>${dFmt(e.date)}</td><td>${esc(e.kind)}</td><td>${esc(e.ref)}</td><td class="right">${money(e.amount)}</td><td class="right">${e.kind === 'Payment' ? '' : money(e.paid)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No transactions.</td></tr>'}</tbody></table>`, { wide: true });
}
function paymentForm(kind, party, done) {
  const m = modal(kind === 'customer' ? 'Receive payment from ' + party.name : 'Pay supplier ' + party.name, `<p>Outstanding: <b>${money(party.balance)}</b></p>
    <form id="pf"><div class="grid2"><label>Amount *<input name="amount" type="number" step="any" min="0" max="${party.balance}" required value="${party.balance}"></label>
    <label>Mode<select name="mode"><option>cash</option><option>upi</option><option>card</option><option>bank</option></select></label></div><label>Notes<input name="notes"></label>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save payment</button></div></form>`);
  on($('#pf', m.el), 'submit', async (ev) => { ev.preventDefault(); await POST('/payments', { party_type: kind, party_id: party.id, ...formObj(ev.target) }); m.close(); toast('Payment recorded'); done && done(); });
}
async function viewParties(root, kind) {
  const title = kind === 'customer' ? 'Customers' : 'Suppliers';
  root.innerHTML = pageHead(title, `<button class="btn primary" id="add">+ Add</button>`) + `<div class="toolbar"><input id="s" placeholder="Search name / phone"><label style="margin:0"><input type="checkbox" id="due" style="width:auto"> only with balance</label></div><div class="card tbl-wrap" id="list"></div>`;
  let rows = [];
  const load = guard(async () => {
    rows = await GET(`/${kind}s?q=${encodeURIComponent($('#s').value.trim())}`);
    if ($('#due').checked) rows = rows.filter((r) => r.balance > 0);
    $('#list').innerHTML = `<table class="t"><thead><tr><th>Name</th><th>Phone</th>${kind === 'supplier' ? '<th>GSTIN</th>' : '<th class="right">Points</th>'}<th class="right">${kind === 'customer' ? 'Owes you' : 'You owe'}</th><th></th></tr></thead><tbody>${rows.map((r) =>
      `<tr><td>${esc(r.name)}</td><td>${esc(r.phone || '')}</td>${kind === 'supplier' ? `<td>${esc(r.gstin || '')}</td>` : `<td class="right">${r.points}</td>`}<td class="right">${r.balance > 0 ? `<b class="err">${money(r.balance)}</b>` : money(0)}</td>
      <td class="nowrap"><button class="btn small" data-l="${r.id}">Ledger</button> ${r.balance > 0 ? `<button class="btn small primary" data-p="${r.id}">${kind === 'customer' ? 'Receive' : 'Pay'}</button>` : ''} ${kind === 'supplier' || isMgr() ? `<button class="btn small" data-e="${r.id}">Edit</button>` : ''}
      ${kind === 'customer' && r.phone ? `<a class="btn small" target="_blank" href="https://wa.me/${r.phone.replace(/\D/g, '').length === 10 ? '91' + r.phone.replace(/\D/g, '') : r.phone.replace(/\D/g, '')}?text=${encodeURIComponent('Hello ' + r.name + ', a gentle reminder: ₹' + r.balance + ' is pending at ' + state.settings.shop_name + '. Thank you!')}" style="text-decoration:none;${r.balance > 0 ? '' : 'display:none'}">Remind</a>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Nothing here yet.</td></tr>'}</tbody></table>`;
    const find = (b) => rows.find((r) => r.id === Number(b.dataset.l || b.dataset.p || b.dataset.e));
    $$('[data-l]', $('#list')).forEach((b) => on(b, 'click', () => ledger(kind, find(b))));
    $$('[data-p]', $('#list')).forEach((b) => on(b, 'click', () => paymentForm(kind, find(b), load)));
    $$('[data-e]', $('#list')).forEach((b) => on(b, 'click', () => (kind === 'customer' ? customerForm(find(b), load) : supplierForm(find(b), load))));
  });
  on($('#add'), 'click', () => (kind === 'customer' ? customerForm(null, load) : supplierForm(null, load)));
  $('#s').addEventListener('input', debounce(load, 250)); $('#due').addEventListener('change', load); load();
}
function viewCustomers(root) { return viewParties(root, 'customer'); }
function viewSuppliers(root) { return viewParties(root, 'supplier'); }

// ------------------------------------------------------------ reports
async function viewReports(root) {
  root.innerHTML = pageHead('Reports') + `<div class="toolbar"><input type="date" id="f" value="${monthStartStr()}"><input type="date" id="t" value="${todayStr()}"><button class="btn" id="go">Run</button>
    <button class="btn" id="csv1">Export daily sales CSV</button></div><div id="out"></div>`;
  let sales;
  const run = guard(async () => {
    const f = $('#f').value, t = $('#t').value;
    const [s, g] = await Promise.all([GET(`/reports/sales?from=${f}&to=${t}`), GET(`/reports/gst?from=${f}&to=${t}`)]);
    sales = s;
    const T = s.totals;
    $('#out').innerHTML = `<div class="cards">
      <div class="stat"><div class="k">Sales (incl. GST)</div><div class="v">${money(T.total)}</div><div class="muted">${T.bills} bills</div></div>
      <div class="stat"><div class="k">Taxable value</div><div class="v">${money(T.taxable)}</div></div>
      <div class="stat"><div class="k">GST collected</div><div class="v">${money(T.gst)}</div></div>
      <div class="stat"><div class="k">Gross profit (ex-GST)</div><div class="v">${money(T.profit)}</div><div class="muted">cost of goods ${money(T.cogs)}</div></div></div>
    <div class="two"><div class="card tbl-wrap"><h2>Daily sales</h2><table class="t"><thead><tr><th>Date</th><th class="right">Bills</th><th class="right">Total</th><th class="right">GST</th><th class="right">Profit</th></tr></thead><tbody>${s.daily.map((d) =>
      `<tr><td>${dFmt(d.date)}</td><td class="right">${d.bills}</td><td class="right">${money(d.total)}</td><td class="right">${money(d.gst)}</td><td class="right">${money(d.profit)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No sales.</td></tr>'}</tbody></table></div>
    <div class="card tbl-wrap"><h2>By payment mode</h2><table class="t"><tbody>${s.modes.map((m) => `<tr><td>${esc(m.payment_mode)}</td><td class="right">${m.bills}</td><td class="right">${money(m.total)}</td></tr>`).join('')}</tbody></table></div></div>
    <div class="card tbl-wrap" style="margin-top:16px"><h2>Top selling products</h2><table class="t"><thead><tr><th>Product</th><th class="right">Qty</th><th class="right">Sales</th><th class="right">Profit</th></tr></thead><tbody>${s.items.map((i) =>
      `<tr><td>${esc(i.name)}</td><td class="right">${qtyFmt(i.qty)} ${esc(i.unit || '')}</td><td class="right">${money(i.total)}</td><td class="right">${money(i.profit)}</td></tr>`).join('')}</tbody></table></div>
    <div class="card tbl-wrap"><h2>GST summary</h2><table class="t"><thead><tr><th>Rate</th><th class="right">Sales taxable</th><th class="right">CGST</th><th class="right">SGST</th><th class="right">Output GST</th></tr></thead><tbody>${g.output.map((r) =>
      `<tr><td>${r.rate}%</td><td class="right">${money(r.taxable)}</td><td class="right">${money(r.cgst)}</td><td class="right">${money(r.sgst)}</td><td class="right">${money(r.gst)}</td></tr>`).join('')}</tbody></table>
      <table class="t" style="margin-top:12px"><thead><tr><th>Rate</th><th class="right">Purchases taxable</th><th class="right">Input GST (credit)</th></tr></thead><tbody>${g.input.map((r) =>
      `<tr><td>${r.rate}%</td><td class="right">${money(r.taxable)}</td><td class="right">${money(r.gst)}</td></tr>`).join('')}</tbody></table>
      <p><b>Output GST ${money(g.output_gst)} − Input GST ${money(g.input_gst)} = Net GST payable ${money(g.net_payable)}</b><br><small class="muted">Indicative only. Share with your CA before filing returns. All sales are treated as within-state (CGST + SGST).</small></p></div>`;
  });
  on($('#go'), 'click', run);
  on($('#csv1'), 'click', () => sales && downloadCSV(sales.daily, `sales-${sales.from}-to-${sales.to}`));
  run();
}

// ------------------------------------------------------------ settings
async function viewSettings(root) {
  const s = await GET('/settings');
  const users = isAdmin() ? await GET('/users') : [];
  root.innerHTML = pageHead('Settings') + `
    ${isAdmin() ? `<div class="card"><h2>Shop details (printed on invoices)</h2><form id="sf"><div class="grid2">
      <label>Shop name<input name="shop_name" value="${esc(s.shop_name)}"></label><label>Tagline<input name="shop_tagline" value="${esc(s.shop_tagline)}"></label>
      <label>Address<input name="address" value="${esc(s.address)}"></label><label>Phone<input name="phone" value="${esc(s.phone)}"></label>
      <label>GSTIN<input name="gstin" value="${esc(s.gstin)}"></label><label>Invoice prefix<input name="invoice_prefix" value="${esc(s.invoice_prefix)}"></label>
      <label>Receipt footer<input name="receipt_footer" value="${esc(s.receipt_footer)}"></label><label>Expiry alert (days before)<input name="expiry_alert_days" type="number" value="${esc(s.expiry_alert_days)}"></label>
      <label>Loyalty points per ₹100<input name="loyalty_per_100" type="number" value="${esc(s.loyalty_per_100)}"></label></div><button class="btn primary">Save</button></form></div>
    <div class="card"><h2>Users</h2><div class="tbl-wrap"><table class="t"><thead><tr><th>Username</th><th>Name</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>${users.map((u) =>
      `<tr><td>${esc(u.username)}</td><td>${esc(u.name)}</td><td>${u.role}</td><td>${u.active ? '<span class="tag">active</span>' : '<span class="tag bad">disabled</span>'}</td>
      <td class="nowrap"><button class="btn small" data-pw="${u.id}">Reset password</button> ${u.id !== state.user.id ? `<button class="btn small" data-tg="${u.id}">${u.active ? 'Disable' : 'Enable'}</button>` : ''}</td></tr>`).join('')}</tbody></table></div>
      <h2 style="margin-top:14px">Add user</h2><form id="uf" class="row"><input name="username" placeholder="username" required style="width:150px"><input name="name" placeholder="full name" required style="width:170px">
      <input name="password" placeholder="password (6+)" required style="width:150px"><select name="role" style="width:130px"><option value="cashier">cashier</option><option value="manager">manager</option><option value="admin">admin</option></select><button class="btn primary">Add</button></form></div>
    <div class="card"><h2>Backup</h2><p class="muted">Download a full copy of your data. Do this daily and keep a copy on a pen drive or cloud drive.</p><button class="btn" id="bk">Download backup</button></div>` : ''}
    <div class="card"><h2>Change my password</h2><form id="pw" class="row"><input name="old_password" type="password" placeholder="current password" required style="width:180px">
      <input name="new_password" type="password" placeholder="new password (6+)" required style="width:180px"><button class="btn primary">Change</button></form></div>`;
  if (isAdmin()) {
    on($('#sf'), 'submit', async (e) => { e.preventDefault(); state.settings = await PUT('/settings', formObj(e.target)); $('#brandName').textContent = state.settings.shop_name; toast('Settings saved'); });
    on($('#uf'), 'submit', async (e) => { e.preventDefault(); await POST('/users', formObj(e.target)); toast('User added'); route(); });
    $$('[data-pw]').forEach((b) => on(b, 'click', async () => { const p = prompt('New password (min 6 characters):'); if (p) { await PUT('/users/' + b.dataset.pw, { password: p }); toast('Password reset'); } }));
    $$('[data-tg]').forEach((b) => on(b, 'click', async () => { const u = users.find((x) => x.id === Number(b.dataset.tg)); await PUT('/users/' + u.id, { active: u.active ? 0 : 1 }); route(); }));
    on($('#bk'), 'click', async () => {
      const res = await fetch('/api/backup', { headers: { Authorization: 'Bearer ' + state.token } });
      if (!res.ok) throw new Error('Backup failed');
      const a = document.createElement('a'); a.href = URL.createObjectURL(await res.blob()); a.download = `iway-backup-${todayStr()}.json`; a.click();
    });
  }
  on($('#pw'), 'submit', async (e) => { e.preventDefault(); await POST('/me/password', formObj(e.target)); e.target.reset(); toast('Password changed'); });
}

boot();
