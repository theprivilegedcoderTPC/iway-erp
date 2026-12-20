# Deploying I-way ERP to Vercel (via GitHub + Turso)

Vercel has no permanent disk, so the data lives in **Turso** (hosted SQLite). The same code still runs locally with `npm start` using a file database.

## 1. Create the Turso database (5 min)
1. Sign up at https://turso.tech and create a database, e.g. `iway`. Pick the region closest to your shop (Mumbai if offered).
2. From the database page copy:
   - **Database URL** (looks like `libsql://iway-yourname.turso.io`)
   - Create a **token** (read/write) and copy it.

You do not need to create tables. The app creates them on the first request.

## 2. Put the code on GitHub
```bash
cd iway-erp
git remote add origin https://github.com/<your-username>/iway-erp.git   # create an empty PRIVATE repo first
git branch -M main
git push -u origin main
```
(`node_modules`, `data/` and `.env` files are already excluded by `.gitignore`.)

## 3. Import into Vercel
1. https://vercel.com/new → import the `iway-erp` repo. Leave the framework as **Other**; no build command, no output directory.
2. Before pressing Deploy, add **Environment Variables**:

| Name | Value |
|---|---|
| `TURSO_DATABASE_URL` | the `libsql://...` URL |
| `TURSO_AUTH_TOKEN` | the token |
| `IWAY_ADMIN_PASSWORD` | a strong password. It becomes the password of the `admin` user on first visit |
| `IWAY_TZ` | `Asia/Kolkata` (default, only set it if your shop is elsewhere) |

3. Deploy, open the URL, log in as **admin** with `IWAY_ADMIN_PASSWORD`.
4. Set the function region close to Turso (Vercel project → Settings → Functions → Region, e.g. Mumbai `bom1`). This keeps billing fast, because every sale makes many small database calls.

## 4. After deploying
- Settings → fill shop name, GSTIN, address; add cashier users.
- Add your own domain in Vercel → Domains if you want (e.g. `erp.yourshop.com`).
- Backups: Settings → *Download backup* (JSON). Turso also has its own point-in-time restore.

## Known limits of the online version
- **Speed:** each bill is saved with roughly 15–40 small queries over the internet, so expect about 1–3 seconds per sale from India. If counter speed matters most, run the desktop/local version in the shop.
- **Internet needed** for every sale.
- **Login rate-limit** is per server instance (a speed bump, not a hard lock). Use a strong admin password.
- Everyone with the URL can reach the login page. Use strong passwords, and never keep the default.
- This guide's Vercel steps have not been run against a live Vercel/Turso account by me; if the first deploy shows an error, check the Vercel *Functions* log, because the app prints a clear message for missing settings.
