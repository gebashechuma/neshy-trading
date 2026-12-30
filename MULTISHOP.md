# Multi-shop version: how it works and how to run it

This branch (`multi-shop`) lets **one system serve many businesses**. Each shop gets its own login(s) and only ever sees its own records. That's enforced by the database itself, not only by the app.

**The live Neshy app is not affected.** It runs from the `main` branch and the `records` table. Nothing here changes either one until the switch-over day.

## What changes for users

- Staff sign in with their shop's email and password, once per device.
- The header shows **their shop's name**.
- A login that belongs to several shops (for example yours, as the administrator) gets a **"Choose a shop"** screen, and can **switch shop** under More.
- Everything else works the same: selling, stock, cash-up, reports, Excel, PIN, backups and recovery.

## Database: one-time setup (any time; safe while Neshy is live)

Run **`supabase-multishop.sql`** in Supabase → SQL Editor. It:

- creates three **new** tables: `shops`, `shop_members` and `shop_records`,
- makes sure each shop can only read and write its own rows, using row-level security (RLS),
- **locks the old `records` table to Neshy only.** Until now, any signed-in login could read it, which would include new customers. The data isn't changed, and today's Neshy app keeps working.
- adds two admin helpers that only you can run, from the SQL editor.

It is safe to run more than once.

## Adding a new customer (about 2 minutes)

1. **Authentication → Users → Add user**: enter the owner's email and a password, and tick **Auto Confirm User**.
2. In **SQL Editor**, run:
   ```sql
   select public.admin_add_shop('Mpho Gas', 'mpho@example.com');
   ```
3. Extra staff logins: create the user first (step 1), then run:
   ```sql
   select public.admin_add_member('<shop id>', 'staff@example.com');
   ```
4. **Suspend** a shop, for example if it's unpaid: `update public.shops set active = false where name = 'Mpho Gas';` Its devices stop syncing, and no data is deleted. Set it back to `true` to restore.
5. **List** customers: `select id, name, plan, active, created_at from public.shops;`

## Switch-over day for Neshy (after closing)

1. On **every Neshy device**, open the app and check the top shows **☁️ with a recent time**, so everything is online.
2. Download a backup: **More → Download backup** and **📊 Everything in Excel**.
3. Run **`supabase-move-neshy.sql`**, after putting the Neshy shop login's email in it. It **copies** the records into the new tables and shows two checks:
   - every row must say **match = true**,
   - both **sales totals** must be the same.
   If any check fails, stop. Nothing is lost, and Neshy simply stays on the old version.
4. Merge this branch into `main` and set `multiShop: true` in `config.js`.
5. On each device: reopen the app and sign in. If a device still has records from before, it asks whether to add them to Neshy Trading. Answer **yes**.

**To go back:** set `multiShop: false` in `config.js`. The app uses the old `records` table again, which was never changed.

## Tested

- **Database (real PostgreSQL 16, Supabase-style roles):**
  - a shop sees only its own rows,
  - it can't write to, change or move rows into another shop,
  - nobody can delete rows,
  - anonymous visitors get nothing,
  - a shop can't add itself to another shop,
  - a suspended shop is locked out,
  - app users can't run the admin helpers,
  - customers can't read the old Neshy table, while today's Neshy app still can,
  - the move script copies exactly (same counts and sales totals) and can be re-run without duplicating anything.
- **App (5 devices, 2 shops):**
  - Neshy's old on-device records were brought across,
  - two Neshy devices matched exactly,
  - Mpho only saw Mpho,
  - the shop picker and switching worked,
  - a login without a shop was turned away.
- **Regression:** single-shop sync, offline mode, cash-up, reports, Excel and recovery are all unchanged.
