# I-way ERP: Complete Guide

A full grocery-shop ERP that runs on one computer in your shop, works without internet, and keeps all data in a single file you can back up.

**What you get**

| Module | What it does |
|---|---|
| Billing (POS) | Barcode scan, search, GST invoice, discount, cash/UPI/card/udhaar, 80mm receipt print, WhatsApp receipt |
| Products | Categories, barcode, HSN, GST slab, MRP, selling price, cost, reorder level, opening stock |
| Stock & Expiry | Batch-wise stock, first-expiry-first-out selling, low-stock list, expiry alerts, write-off, adjustment log |
| Purchases | Supplier bills with batch and expiry, input GST, supplier dues, payments |
| Production | Recipes (bill of materials), production runs, automatic cost per unit, finished-goods batches with expiry |
| Customers | Udhaar ledger, receive payments, loyalty points, WhatsApp payment reminder |
| Reports | Daily sales, profit, payment modes, top products, GST summary (output vs input), CSV export |
| Users | Admin, manager, cashier roles, password change, daily backup download |

---

## 1. Install and run (10 minutes)

**Requirements:** Windows, Mac or Linux PC with [Node.js](https://nodejs.org) version 20 or newer (the LTS button).

```bash
cd iway-erp
npm install          # downloads the 2 libraries, one time only
npm start            # starts the server
```

Open **http://localhost:3000** in Chrome. First login: **admin / admin123**.
(To choose your own first password: `IWAY_ADMIN_PASSWORD=MyStrongPass npm start`. On Windows PowerShell: `$env:IWAY_ADMIN_PASSWORD="MyStrongPass"; npm start`.)

To confirm everything works on your machine: `npm test` (should print `38 passed, 0 failed`; it uses a temporary database, so your data is untouched).

### Use it from the counter PC and a second device
The server listens on your local network. Find the shop PC's IP (for example `192.168.1.20`) and open `http://192.168.1.20:3000` from a phone or another PC on the same Wi-Fi. Give the shop PC a fixed IP in your router so the address never changes.

### Keep it running all day
```bash
npm install -g pm2
pm2 start server.js --name iway
pm2 save && pm2 startup     # follow the one command it prints, so it starts when the PC boots
```

---

## 2. First-day setup (in this order)

1. **Settings** → fill shop name, address, phone, **GSTIN**, invoice prefix, receipt footer. These print on every invoice.
2. **Settings → Users** → add a *cashier* login for each counter staff member. Change the admin password.
3. **Products** → add products. For each one:
   - *Selling price is GST-inclusive* (what the customer pays). It cannot be higher than MRP.
   - *Cost price is without GST.*
   - Fill **Opening stock** (+ batch and expiry date if the item has one) so today's stock is right.
   - Set a **Reorder level** so low-stock alerts work.
   - Use a barcode if the pack has one. Otherwise print your own labels later.
4. **Suppliers** → add your regular suppliers.
5. **Customers** → add regulars who buy on credit (udhaar). Walk-in customers need no entry.

**Tip:** you can bulk-prepare products in Excel first, then add them in a few minutes; if you need a CSV import screen, see "Extending" below.

---

## 3. Daily work

### Selling (Billing screen)
1. Cursor is already in the search box. **Scan the barcode** (a USB scanner types the code and presses Enter) or type part of the name and press Enter.
2. Change quantity in the cart if needed (decimals are fine for kg/litre).
3. Pick a customer only if you need a name on the bill, loyalty points, or udhaar.
4. Choose **Cash / UPI / Card / Udhaar**. Type the amount received to see change to return.
5. Press **F9** (or *Charge & print*). The invoice opens: **Print** for the 80mm thermal printer, or enter the customer's mobile number and tap **Send on WhatsApp**.

Rules the system enforces for you:
- Stock is taken from the **batch that expires first**. Expired batches are never sold.
- You cannot sell more than is in stock.
- Udhaar needs a customer selected.
- Cashiers cannot change prices and can give at most 10% discount. Managers and admin can do both.
- Raw materials cannot be sold.

**Wrong bill?** Invoices → *Cancel* (manager/admin). Stock returns and any udhaar is reversed. The invoice stays on record marked cancelled.

### Receiving goods (Purchases)
Purchases → *New purchase*: choose supplier, type the supplier bill number, add each item with quantity, **cost without GST**, GST %, batch number and **expiry date**. Optionally update MRP and selling price on the same line. Enter what you paid now; the rest becomes the supplier's due. Stock increases immediately.

### Dues
- **Customers → Receive** records money from a customer. **Remind** opens a WhatsApp message to them.
- **Suppliers → Pay** records money you paid a supplier.
- **Ledger** shows every bill and payment for that party.

### Expiry and losses
Stock & Expiry → *Expiry* lists batches that are expired or expire within your alert window (default 30 days). Click **Write off** for expired goods. For breakage or counting mistakes, Products → *Adjust*.

---

## 4. Manufacturing (making your own products)

Example: you make "House Namkeen 200g" from besan, oil and spices and pack it.

1. **Products** → add the raw materials with type **raw** (Besan, Oil, Spices, Packing pouch). Buy them through *Purchases* as usual.
2. **Products** → add the product you sell with type **finished** (House Namkeen 200g), with its MRP, selling price and GST.
3. **Production → New recipe**:
   - Finished product: House Namkeen 200g
   - Output per run: 50 (packs)
   - Labour/packing cost per run: ₹100
   - Shelf life: 60 days
   - Raw materials per run: Besan 10 kg, Oil 2 l, Spices 1 kg …
4. **Production → Produce**: enter the number of runs. The screen shows needed vs available for each material in red if short.
5. On start, the system:
   - deducts the raw materials (earliest expiry first),
   - adds the finished packs as a new batch with expiry = today + shelf life,
   - calculates **unit cost = (materials + labour) ÷ packs** and stores it, so Reports show true profit.

If any raw material is short, nothing is changed and you get a clear message.

---

## 5. Reports and GST

Reports → pick dates → *Run*.
- **Gross profit** = sales without GST − cost of goods sold (uses the cost of the batch actually sold).
- **GST summary** gives output GST by slab (split CGST/SGST), input GST from purchases, and the net payable. This is a working figure to hand to your accountant; it is not a filed return. All sales are treated as within-state.
- **Export CSV** buttons give files for Excel.

---

## 6. Backup (do not skip)

Settings → **Download backup** (admin) saves all your business data as a JSON file. Do it every evening and copy it to a pen drive or Google Drive. When running locally the live database is `data/iway.db`; copying that file while the server is stopped is a full backup too (to restore, put it back in `data/`).
Online (Vercel) deployment: see `DEPLOY.md`; Turso also keeps its own restore points.

---

## 7. How the code is organised

```
iway-erp/
├─ server.js        All API routes and business rules (billing, FEFO stock, GST, production, reports)
├─ db.js            Database schema and first-run seed (libSQL: local file, or Turso online)
├─ api/index.js     Vercel entry point
├─ vercel.json      Vercel routing
├─ DEPLOY.md        Step-by-step Vercel + Turso + GitHub deployment
├─ public/
│   ├─ index.html   Page shell
│   ├─ style.css    Styling and receipt print layout
│   └─ app.js       All screens (plain JavaScript, no build step)
├─ test/smoke.js    38 automated checks of the business rules
└─ data/            Created on first run (iway.db lives here)
```

Key design decisions
- **Stock is stored per batch.** Product stock = sum of its batches. This gives expiry tracking, FEFO and exact cost of goods for free.
- **Selling price includes GST**, as in Indian retail. Taxable value = price ÷ (1 + rate).
- **Every multi-step action runs in one database transaction**, so a failed sale or production run never leaves half-updated stock.
- **Money is rounded to paise**, and the bill total rounds to the nearest rupee with the round-off shown.

---

## 8. Extending it (ideas, in order of usefulness)

1. **CSV import of products** (add an upload route that reads rows and calls the same insert code as `POST /api/products`).
2. **Held bills** at the counter (store cart in `localStorage`, list on the POS screen).
3. **Returns / credit notes** (a `sale_returns` table that adds stock back to the original batch).
4. **Inter-state GST (IGST)** (add a `state` on customers and suppliers; switch CGST/SGST to IGST when they differ).
5. **Multiple branches** (add a `branch_id` to sales, batches and purchases; move SQLite to PostgreSQL).
6. **Automatic WhatsApp sending** with the WhatsApp Business Cloud API, so receipts go out without the "Send" tap.
7. **Barcode label printing** for your own packed products.

## 9. Going live safely

- Run it in parallel with your old way of billing for 2–3 days, comparing the end-of-day totals.
- Enter opening stock carefully; everything else depends on it. Do a physical count of a few fast-moving items and fix differences with *Adjust*.
- Put the shop PC on a UPS, and take the daily backup.
- Before sharing the system beyond the shop LAN (internet access), put it behind HTTPS and a reverse proxy such as Caddy or Nginx.

## 10. Troubleshooting

| Problem | Fix |
|---|---|
| `npm install` fails | Use Node 20 or newer and run `npm install` again. |
| Port 3000 busy | `PORT=4000 npm start` |
| Forgot admin password | Stop server, run `node -e "const {db,hashPassword}=require('./db');db.prepare('UPDATE users SET password_hash=? WHERE username=?').run(hashPassword('NewPass123'),'admin')"` |
| Barcode scanner types but nothing is added | Click the search box once, and make sure the scanner is set to send Enter after the code. |
| Receipt prints on A4 | In the print dialog choose your thermal printer and set paper to 80mm, margins none. |
