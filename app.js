/* =====================================================================
   Neshy Trading · gas shop system
   Sales (tally-style), stock (gas kg + items), expenses, cash-up,
   daily / weekly / monthly reports, backup. Works offline.
   All data is stored on this device (IndexedDB) — back up regularly.
   ===================================================================== */
(() => {
  "use strict";

  /* ---------------- helpers ---------------- */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const num = (v) => { const n = parseFloat(String(v).replace(",", ".")); return isFinite(n) ? n : 0; };
  const r2 = (n) => Math.round(n * 100) / 100;
  const fmt = (n, dp = 0) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }).replace(/,/g, " ");
  const R = (n) => (n < 0 ? "−R" : "R") + fmt(Math.abs(n), Math.abs(n) % 1 ? 2 : 0);
  const kg = (n) => fmt(n, n % 1 ? 1 : 0) + " kg";
  const pad = (n) => String(n).padStart(2, "0");
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => iso(new Date());
  const parse = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
  const weekStart = (s) => { const d = parse(s); const wd = (d.getDay() + 6) % 7; d.setDate(d.getDate() - wd); return iso(d); };
  const monthStart = (s) => s.slice(0, 8) + "01";
  const monthEnd = (s) => { const d = parse(monthStart(s)); d.setMonth(d.getMonth() + 1); d.setDate(0); return iso(d); };
  const niceDate = (s) => parse(s).toLocaleDateString("en-ZA", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const shortDate = (s) => parse(s).toLocaleDateString("en-ZA", { day: "numeric", month: "short" });
  const timeOf = (ts) => new Date(ts).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" });
  const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 86400000);

  /* ---------------- storage ---------------- */
  const SIZES = [[3, 110], [5, 180], [6, 220], [7, 248], [9, 310], [14, 495], [19, 695]];
  const EXPENSE_CATS = ["Rent", "Electricity & water", "Wages", "Transport & fuel", "Maintenance & repairs", "Supplies", "Bank & card fees", "Licences & permits", "Other"];
  const defaults = () => ({
    version: 1,
    settings: {
      shopName: "Neshy Trading",
      outlets: ["Workshop", "Antiza"],
      staff: [],
      lowStockKg: 100,
      tankCapacityKg: 1000,
      defaultCostPerKg: 0,
      pin: "",
      pinOnOpen: false,
      lastBackup: null,
      bulkKg: 48,          // size of the bulk cylinders used to fill small cylinders
      lowCylinders: 2,     // warn when full cylinders of an exchange size drop to this
    },
    products: SIZES.map(([s, p]) => ({ id: "gas" + s, name: s + " kg refill", type: "refill", kg: s, price: p, cost: 0, active: true, track: false })),
    sales: [], deliveries: [], adjustments: [], itemMoves: [], expenses: [], cashups: [], cylMoves: [],
  });

  let S = defaults();
  const DB = { name: "neshy-trading", store: "kv" };
  // In multi-shop mode each shop's records are kept under their own key on the device.
  let stateKey = "state";
  const lsKey = () => (stateKey === "state" ? "neshy-state" : "neshy-" + stateKey);
  function idb() {
    return new Promise((res, rej) => {
      const rq = indexedDB.open(DB.name, 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore(DB.store);
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  }
  async function load() {
    try {
      const db = await idb();
      const data = await new Promise((res, rej) => {
        const rq = db.transaction(DB.store).objectStore(DB.store).get(stateKey);
        rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
      });
      if (data) return data;
    } catch (e) { console.warn("IndexedDB unavailable, using localStorage", e); }
    try { const ls = localStorage.getItem(lsKey()); if (ls) return JSON.parse(ls); } catch (e) { /* ignore */ }
    return null;
  }
  let saveTimer = null;
  function saveLocal() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const json = JSON.parse(JSON.stringify(S));
      try {
        const db = await idb();
        db.transaction(DB.store, "readwrite").objectStore(DB.store).put(json, stateKey);
      } catch (e) { /* fall through to localStorage */ }
      try { localStorage.setItem(lsKey(), JSON.stringify(json)); } catch (e) { /* quota */ }
    }, 150);
  }
  function save() { saveLocal(); scheduleSync(); }
  function migrate(data) {
    const base = defaults();
    const out = Object.assign(base, data);
    out.settings = Object.assign(defaults().settings, data.settings || {});
    ["sales", "deliveries", "adjustments", "itemMoves", "expenses", "cashups", "cylMoves"].forEach((k) => { if (!Array.isArray(out[k])) out[k] = []; });
    if (!Array.isArray(out.products) || !out.products.length) out.products = defaults().products;
    return out;
  }

  /* ---------------- maths ---------------- */
  const P = (id) => S.products.find((p) => p.id === id);
  const live = (arr) => arr.filter((x) => !x.voided);
  const inRange = (d, a, b) => d >= a && d <= b;
  const saleKg = (s) => s.items.reduce((t, i) => t + (i.kg || 0) * i.qty, 0);              // all gas sold
  // gas taken from the bulk stock: everything except cylinders that were exchanged full-for-empty
  const bulkKgOf = (s) => s.items.reduce((t, i) => t + (i.mode === "exchange" ? 0 : (i.kg || 0) * i.qty), 0);
  const BULK = () => num(S.settings.bulkKg) || 48;
  // sizes customers normally swap (empty in, full out); default 9 kg and up, changeable under More
  const canExchange = (p) => !!p && p.type === "refill" && (p.exchange !== undefined ? !!p.exchange : num(p.kg) >= 9);
  function cylStock() {
    const st = {};
    const at = (k) => st[k] || (st[k] = { full: 0, empty: 0, supplier: 0 });
    S.cylMoves.forEach((m) => { const c = at(num(m.size)); c.full += num(m.full); c.empty += num(m.empty); c.supplier += num(m.supplier); });
    live(S.sales).forEach((s) => s.items.forEach((i) => { if (i.mode === "exchange" && i.kg) { const c = at(num(i.kg)); c.full -= i.qty; c.empty += i.qty; } }));
    return st;
  }
  const cylSizes = () => [...new Set([...S.products.filter((p) => p.type === "refill").map((p) => num(p.kg)), BULK(), ...S.cylMoves.map((m) => num(m.size))])].filter(Boolean).sort((a, b) => a - b);
  const cylTracking = () => S.cylMoves.length > 0;
  function avgCylCost(size, upTo) {
    const ms = S.cylMoves.filter((m) => m.type === "visit" && num(m.size) === size && num(m.full) > 0 && num(m.cost) > 0 && (!upTo || m.date <= upTo));
    const n = ms.reduce((t, m) => t + num(m.full), 0), c = ms.reduce((t, m) => t + num(m.cost), 0);
    return n > 0 ? c / n : null;
  }
  const saleUnits = (s) => s.items.reduce((t, i) => t + i.qty, 0);
  const PAY_METHODS = ["cash", "card", "eft"];
  const payLabel = (m) => (m === "eft" ? "EFT" : m[0].toUpperCase() + m.slice(1));
  // amounts paid per method; a split sale stores them in s.split, otherwise the whole total is one method
  const payOf = (s) => (s.payment === "split" && s.split ? { cash: num(s.split.cash), card: num(s.split.card), eft: num(s.split.eft) } : { [s.payment]: s.total });
  const payText = (s) => (s.payment === "split" && s.split ? PAY_METHODS.filter((m) => num(s.split[m])).map((m) => `${payLabel(m)} ${R(num(s.split[m]))}`).join(" + ") : payLabel(s.payment));

  function gasStock() {
    const inKg = S.deliveries.reduce((t, d) => t + num(d.kg), 0);
    const adj = S.adjustments.reduce((t, a) => t + num(a.kg), 0);
    const out = live(S.sales).reduce((t, s) => t + bulkKgOf(s), 0);
    return r2(inKg + adj - out);
  }
  function avgCostPerKg(upTo) {
    const ds = S.deliveries.filter((d) => !upTo || d.date <= upTo);
    const k = ds.reduce((t, d) => t + num(d.kg), 0);
    const c = ds.reduce((t, d) => t + num(d.cost), 0);
    return k > 0 ? c / k : num(S.settings.defaultCostPerKg);
  }
  function itemQty(pid) {
    const inQ = S.itemMoves.filter((m) => m.productId === pid).reduce((t, m) => t + num(m.qty), 0);
    const sold = live(S.sales).reduce((t, s) => t + s.items.filter((i) => i.productId === pid).reduce((a, i) => a + i.qty, 0), 0);
    return inQ - sold;
  }
  function avgDailyKg(days = 14) {
    const end = today(), start = addDays(end, -(days - 1));
    const k = live(S.sales).filter((s) => inRange(s.date, start, end)).reduce((t, s) => t + bulkKgOf(s), 0);
    return k / days;
  }

  function report(start, end) {
    const sales = live(S.sales).filter((s) => inRange(s.date, start, end));
    const costKg = avgCostPerKg(end);
    const byProduct = {}, byOutlet = {}, byPay = { cash: 0, card: 0, eft: 0 }, byDay = {};
    let splitCount = 0, revenue = 0, units = 0, kgSold = 0, itemCost = 0, bulkKg = 0, exchCost = 0, exchanged = 0, filled = 0;
    sales.forEach((s) => {
      revenue += s.total; units += saleUnits(s); kgSold += saleKg(s); bulkKg += bulkKgOf(s);
      Object.entries(payOf(s)).forEach(([m, a]) => { byPay[m] = (byPay[m] || 0) + a; });
      if (s.payment === "split") splitCount++;
      const o = byOutlet[s.outlet] || (byOutlet[s.outlet] = { revenue: 0, units: 0, kg: 0, sizes: {} });
      o.revenue += s.total; o.units += saleUnits(s); o.kg += saleKg(s);
      byDay[s.date] = (byDay[s.date] || 0) + s.total;
      s.items.forEach((i) => {
        const b = byProduct[i.productId] || (byProduct[i.productId] = { name: i.name, kg: i.kg || 0, units: 0, revenue: 0, exch: 0, fill: 0 });
        b.units += i.qty; b.revenue += i.qty * i.unitPrice;
        if (i.kg) {
          if (i.mode === "exchange") { b.exch += i.qty; exchanged += i.qty; const c = avgCylCost(num(i.kg), end); exchCost += i.qty * (c !== null ? c : num(i.kg) * costKg); }
          else { b.fill += i.qty; filled += i.qty; }
        }
        o.sizes[i.productId] = (o.sizes[i.productId] || 0) + i.qty;
        if (!i.kg) itemCost += i.qty * num(i.unitCost);
      });
    });
    const cogs = bulkKg * costKg + exchCost + itemCost;
    const exps = S.expenses.filter((e) => inRange(e.date, start, end));
    const expTotal = exps.reduce((t, e) => t + num(e.amount), 0);
    const byCat = {};
    exps.forEach((e) => { byCat[e.category] = (byCat[e.category] || 0) + num(e.amount); });
    const dels = S.deliveries.filter((d) => inRange(d.date, start, end));
    const visits = S.cylMoves.filter((m) => m.type === "visit" && inRange(m.date, start, end));
    return {
      bulkKg, exchanged, filled, exchCost,
      cylDelivered: visits.reduce((t, m) => t + num(m.full), 0), cylCost: visits.reduce((t, m) => t + num(m.cost), 0),
      start, end, sales, revenue, units, kgSold, costKg, cogs, gross: revenue - cogs, expTotal, net: revenue - cogs - expTotal,
      byProduct, byOutlet, byPay, byDay, byCat, count: sales.length, splitCount,
      purchasesKg: dels.reduce((t, d) => t + num(d.kg), 0), purchasesCost: dels.reduce((t, d) => t + num(d.cost), 0),
    };
  }

  /* ---------------- online sync (Supabase) ----------------
     Every record lives in one table, "records" (id = kind:recordId, data = JSON).
     Changes are pushed by comparing each record with the copy last synced, then
     everything changed on the server since the last pull is pulled down.
     The server stamps updated_at, so phone clocks don't matter. */
  const CFG = window.NESHY_SYNC || {};
  const SYNC_ON = !!(CFG.url && CFG.anonKey);
  // multiShop: one database serves many businesses (tables shops, shop_members, shop_records).
  const MULTI = SYNC_ON && !!CFG.multiShop;
  const TABLE = MULTI ? "shop_records" : "records";
  const KINDS = ["sales", "deliveries", "adjustments", "itemMoves", "expenses", "cashups", "products", "cylMoves"];
  const SYNC_SCHEMA = 2;   // bump when a new record type is added so every device re-reads the shop's records once
  let SY = { lastPull: null, synced: {}, session: null, shop: null, shops: [] };
  // global (sign-in + chosen shop) vs per-shop (what has been synced) parts of SY
  const SY_GLOBAL = ["session", "shop", "shops"];
  const sync = { busy: false, status: SYNC_ON ? "starting" : "off", lastOk: null, error: "", timer: null };

  async function kvGet(key) {
    try { const db = await idb(); return await new Promise((res) => { const rq = db.transaction(DB.store).objectStore(DB.store).get(key); rq.onsuccess = () => res(rq.result); rq.onerror = () => res(null); }); }
    catch (e) { try { return JSON.parse(localStorage.getItem("neshy-" + key)); } catch (_) { return null; } }
  }
  async function kvSet(key, val) {
    try { const db = await idb(); db.transaction(DB.store, "readwrite").objectStore(DB.store).put(JSON.parse(JSON.stringify(val)), key); } catch (e) { /* ignore */ }
    try { localStorage.setItem("neshy-" + key, JSON.stringify(val)); } catch (e) { /* ignore */ }
  }
  function saveSync() {
    if (!MULTI) return kvSet("sync", SY);
    const g = {}, per = {};
    Object.keys(SY).forEach((k) => { (SY_GLOBAL.includes(k) ? g : per)[k] = SY[k]; });
    kvSet("msync", g);
    if (SY.shop) return kvSet("msync@" + SY.shop.id, per);
  }

  async function api(path, opts = {}, auth = true) {
    const headers = Object.assign({ apikey: CFG.anonKey, "Content-Type": "application/json" }, opts.headers || {});
    if (auth && SY.session) headers.Authorization = "Bearer " + SY.session.access;
    const res = await fetch(CFG.url.replace(/\/$/, "") + path, Object.assign({}, opts, { headers }));
    const text = await res.text();
    const body = text ? JSON.parse(text) : null;
    if (!res.ok) { const err = new Error((body && (body.error_description || body.msg || body.message)) || res.statusText); err.status = res.status; throw err; }
    return body;
  }
  function keepSession(b) {
    SY.session = { access: b.access_token, refresh: b.refresh_token, exp: Date.now() + (b.expires_in || 3600) * 1000,
      email: (b.user && b.user.email) || (SY.session && SY.session.email) || "", uid: (b.user && b.user.id) || (SY.session && SY.session.uid) || "" };
    saveSync();
  }
  async function signIn(email, password) {
    keepSession(await api("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password }) }, false));
  }
  async function freshToken() {
    if (!SY.session) throw new Error("not signed in");
    if (Date.now() < SY.session.exp - 120000) return;
    try { keepSession(await api("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token: SY.session.refresh }) }, false)); }
    catch (e) { if (e.status === 400 || e.status === 401) { SY.session = null; saveSync(); } throw e; }
  }

  const localSets = () => {
    const sets = {};
    KINDS.forEach((k) => { sets[k] = new Map(S[k].map((r) => [r.id, r])); });
    sets.settings = new Map([["main", S.settings]]);
    return sets;
  };

  async function pushChanges() {
    const sets = localSets(), rows = [], done = [];
    Object.entries(sets).forEach(([kind, map]) => {
      const was = SY.synced[kind] || (SY.synced[kind] = {});
      const scope = MULTI ? { shop_id: SY.shop.id } : {};
      map.forEach((rec, id) => { const h = JSON.stringify(rec); if (was[id] !== h) { rows.push({ ...scope, id: kind + ":" + id, kind, data: rec, deleted: false }); done.push([kind, id, h]); } });
      Object.keys(was).forEach((id) => { if (!map.has(id)) { rows.push({ ...scope, id: kind + ":" + id, kind, data: null, deleted: true }); done.push([kind, id, null]); } });
    });
    for (let i = 0; i < rows.length; i += 400) {
      await api(`/rest/v1/${TABLE}${MULTI ? "?on_conflict=shop_id,id" : ""}`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(rows.slice(i, i + 400)) });
    }
    done.forEach(([kind, id, h]) => { if (h === null) delete SY.synced[kind][id]; else SY.synced[kind][id] = h; });
    return rows.length;
  }

  async function pullChanges() {
    let changed = 0;
    for (;;) {
      const since = SY.lastPull ? "&updated_at=gt." + encodeURIComponent(SY.lastPull) : "";
      const shopF = MULTI ? "&shop_id=eq." + encodeURIComponent(SY.shop.id) : "";
      const rows = await api(`/rest/v1/${TABLE}?select=id,kind,data,deleted,updated_at${shopF}${since}&order=updated_at.asc&limit=1000`);
      if (!rows || !rows.length) break;
      rows.forEach((row) => {
        const kind = row.kind, id = row.id.slice(kind.length + 1);
        const was = SY.synced[kind] || (SY.synced[kind] = {});
        if (kind === "settings") {
          if (!row.deleted && row.data) { S.settings = Object.assign(defaults().settings, row.data); if (MULTI && SY.shop) S.settings.shopName = SY.shop.name; was[id] = JSON.stringify(S.settings); changed++; }
        } else if (KINDS.includes(kind)) {
          const i = S[kind].findIndex((r) => r.id === id);
          if (row.deleted) { if (i >= 0) { S[kind].splice(i, 1); changed++; } delete was[id]; }
          else if (row.data) {
            const h = JSON.stringify(row.data);
            if (i >= 0) { if (JSON.stringify(S[kind][i]) !== h) { S[kind][i] = row.data; changed++; } } else { S[kind].push(row.data); changed++; }
            was[id] = h;
          }
        }
        SY.lastPull = row.updated_at;
      });
      if (rows.length < 1000) break;
    }
    return changed;
  }

  async function syncNow(manual) {
    if (!SYNC_ON || !SY.session || sync.busy || (MULTI && !SY.shop)) return;
    if (!navigator.onLine) { sync.status = "offline"; header(); return; }
    sync.busy = true; sync.status = "syncing"; header();
    try {
      await freshToken();
      let changed = 0;
      if (!SY.lastPull) changed += await pullChanges();   // first sync on a device: take the shop's data first
      await pushChanges();
      changed += await pullChanges();
      sync.status = "ok"; sync.lastOk = Date.now(); sync.error = "";
      await saveSync();
      if (changed) { saveLocal(); if (idle()) render(); else header(); }
      if (manual) toast("✅ Synced with the shop's online records");
    } catch (e) {
      sync.status = SY.session ? "error" : "signedout"; sync.error = e.message || String(e);
      if (manual) toast("Sync failed: " + sync.error);
      if (!SY.session) render();
    } finally { sync.busy = false; header(); }
  }
  function scheduleSync(ms = 1500) { if (!SYNC_ON) return; clearTimeout(sync.timer); sync.timer = setTimeout(() => syncNow(false), ms); }

  async function loadShops() {
    const rows = await api("/rest/v1/shop_members?select=role,shop_id,shops(name,active)");
    SY.shops = (rows || []).filter((r) => !r.shops || r.shops.active !== false)
      .map((r) => ({ id: r.shop_id, name: (r.shops && r.shops.name) || "Shop", role: r.role })).sort((a, b) => a.name.localeCompare(b.name));
    await saveSync();
    return SY.shops;
  }
  async function legacyData() {
    // records saved by the single-shop version of the app on this device
    const saved = stateKey; stateKey = "state";
    try { return await load(); } finally { stateKey = saved; }
  }
  const countRecords = (d) => (d ? ["sales", "deliveries", "adjustments", "itemMoves", "expenses", "cashups", "cylMoves"].reduce((t, k) => t + ((d[k] || []).length), 0) : 0);
  async function openShop(shop) {
    SY.shop = shop;
    stateKey = "state@" + shop.id;
    const per = (await kvGet("msync@" + shop.id)) || {};
    SY.lastPull = per.lastPull || null; SY.synced = per.synced || {};
    const data = await load();
    S = data ? migrate(data) : defaults();
    if (!data) {
      // first time this shop is opened on this device: offer to bring in records saved before the switch
      const done = await kvGet("legacyDone");
      const old = done ? null : await legacyData();
      if (old && countRecords(old) && !done) {
        const ok = confirm(`This device has ${countRecords(old)} records saved before the move to shop accounts (${(old.sales || []).length} sales).\n\nAdd them to "${shop.name}"? Only say yes if they belong to this shop.`);
        await kvSet("legacyDone", { shop: shop.id, accepted: ok, at: Date.now() });
        if (ok) { S = migrate(old); SY.lastPull = null; SY.synced = {}; }
      }
    }
    S.settings.shopName = shop.name;
    unlocked = false; ui.cart = {};
    saveLocal(); await saveSync();
    sync.status = "starting"; render();
    await syncNow(false); render(); setTimeout(checkLost, 800);
  }
  async function afterSignIn() {
    const shops = await loadShops();
    if (!shops.length) { sync.status = "noshop"; render(); return; }
    if (shops.length === 1) return openShop(shops[0]);
    SY.shop = null; await saveSync(); render();   // shows the shop picker
  }
  function shopPickerView() {
    if (!SY.shops.length) return `<div class="card lock" style="max-width:380px"><h2>No shop yet</h2><p class="small muted">You're signed in as <b>${esc(SY.session.email)}</b>, but this account isn't linked to a shop. Ask the system administrator to add it.</p><button class="btn ghost block" data-act="logoutnow">Sign out</button></div>`;
    return `<div class="card lock" style="max-width:420px"><h2>Choose a shop</h2><p class="small muted">Signed in as ${esc(SY.session.email)}</p>
      ${SY.shops.map((sh) => `<button class="btn ${SY.shop && SY.shop.id === sh.id ? "flame" : "ghost"} block" style="margin-top:8px;text-align:left" data-act="pickshop" data-id="${esc(sh.id)}">🏪 ${esc(sh.name)} <span class="small muted" style="float:right">${esc(sh.role)}</span></button>`).join("")}
      <button class="link small" style="margin-top:14px" data-act="logoutnow">Sign out</button></div>`;
  }

  function syncPill() {
    if (!SYNC_ON) return "";
    const t = sync.lastOk ? timeOf(sync.lastOk) : "";
    return { starting: "☁️ …", syncing: "☁️ syncing", ok: "☁️ " + t, offline: "☁️ offline", error: "☁️ ⚠️", signedout: "☁️ sign in", noshop: "☁️ no shop" }[sync.status] || "";
  }

  function loginView() {
    return `<div class="card lock" style="max-width:380px"><h2>☁️ ${MULTI ? "Sign in" : "Neshy Trading"}</h2><p class="muted small">${MULTI ? "Sign in with your shop account. You'll see your shop's records on every device you use." : "Sign in with the shop account so this device shows the same records as every other device."}</p>
      <input id="loginEmail" type="email" placeholder="Email" autocomplete="username" style="letter-spacing:0;font-size:1rem;text-align:left">
      <input id="loginPass" type="password" placeholder="Password" autocomplete="current-password" style="letter-spacing:0;font-size:1rem;text-align:left;margin-top:8px">
      <button class="btn block" style="margin-top:12px" data-act="login">Sign in</button>
      <p class="small bad" id="loginErr" style="margin:8px 0 0">${esc(sync.status === "signedout" && sync.error ? sync.error : "")}</p></div>`;
  }

  /* ---------------- UI plumbing ---------------- */
  const ui = { tab: "sell", cart: {}, modes: {}, note: "", split: { cash: "", card: "", eft: "" }, outlet: null, payment: "cash", saleDate: null, staff: "", period: "day", anchor: today(), todayDate: today(), cashDate: today() };
  let unlocked = false;

  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2600);
  }

  function modal(html, onSubmit) {
    const dlg = $("#modal"), body = $("#modalBody");
    body.innerHTML = html + `<div class="row" style="margin-top:16px;justify-content:flex-end"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn" value="ok">${onSubmit ? "Save" : "Close"}</button></div>`;
    return new Promise((resolve) => {
      body.onsubmit = (e) => {
        const sub = e.submitter && e.submitter.value;
        if (sub === "ok" && onSubmit) {
          const fd = Object.fromEntries(new FormData(body).entries());
          const err = onSubmit(fd, body);
          if (err) { e.preventDefault(); toast(err); return; }
        }
        resolve(sub === "ok");
      };
      dlg.showModal();
      const first = body.querySelector("input,select,textarea"); if (first) first.focus();
    });
  }

  async function askPin(reason) {
    if (!S.settings.pin) return true;
    let ok = false;
    await modal(`<h3>Owner PIN required</h3><p class="muted small">${esc(reason)}</p><input name="pin" type="password" inputmode="numeric" autocomplete="off" required>`,
      (fd) => { if (fd.pin === S.settings.pin) { ok = true; return null; } return "Wrong PIN"; });
    return ok;
  }

  function setTab(t) {
    ui.tab = t;
    $$("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
    render();
    window.scrollTo(0, 0);
  }

  function header() {
    $("#todayLabel").textContent = niceDate(today());
    const bn = $("#brandName"); if (bn) bn.textContent = (MULTI && SY.shop ? SY.shop.name : S.settings.shopName) || "Neshy Trading";
    const st = gasStock(), started = S.deliveries.length > 0 || S.adjustments.length > 0;
    const low = started && st <= num(S.settings.lowStockKg);
    const pill = $("#stockPill");
    pill.textContent = !started ? "⛽ set up stock" : st < 0 ? "⛽ check stock" : "⛽ " + kg(st);
    pill.title = started ? "Bulk gas: " + kg(st) + (st < 0 ? " — record the latest delivery or do a stock take" : "") : "Gas in stock";
    pill.classList.toggle("low", low);
    const sp = $("#syncPill"); if (sp) { sp.textContent = syncPill(); sp.hidden = !SYNC_ON; sp.classList.toggle("low", ["error", "signedout"].includes(sync.status)); sp.title = sync.error || "Online sync"; }
    $("#lockBtn").hidden = !(S.settings.pin && S.settings.pinOnOpen);
  }

  function render() {
    header();
    const v = $("#view");
    if (SYNC_ON && !SY.session) { v.innerHTML = loginView(); return; }
    if (MULTI && !SY.shop) { v.innerHTML = shopPickerView(); return; }
    if (S.settings.pin && S.settings.pinOnOpen && !unlocked) { v.innerHTML = lockView(); return; }
    const banner = ui.lost ? `<div class="card no-print" style="background:#fff4e6;border-color:#ffb020"><div class="row between"><div><b>🔎 ${ui.lost} record${ui.lost === 1 ? "" : "s"} from earlier copies on this device ${ui.lost === 1 ? "is" : "are"} missing.</b><div class="small muted">Tap to review and bring ${ui.lost === 1 ? "it" : "them"} back. Nothing current is removed.</div></div><button class="btn flame" data-act="recover">Review</button></div></div>` : "";
    v.innerHTML = banner + ({ sell: sellView, today: todayView, stock: stockView, money: moneyView, reports: reportsView, settings: settingsView }[ui.tab])();
    if (ui.tab === "reports") drawChart();
  }

  /* ---------------- lock ---------------- */
  function lockView() {
    return `<div class="card lock"><h2>🔒 Neshy Trading</h2><p class="muted">Enter PIN to open</p>
      <input id="unlockPin" type="password" inputmode="numeric" autocomplete="off"><button class="btn block" style="margin-top:12px" data-act="unlock">Open</button></div>`;
  }

  /* ---------------- SELL ---------------- */
  function sellView() {
    const outlets = S.settings.outlets;
    if (!ui.outlet || !outlets.includes(ui.outlet)) ui.outlet = outlets[0];
    const refills = S.products.filter((p) => p.active && p.type === "refill").sort((a, b) => a.kg - b.kg);
    const others = S.products.filter((p) => p.active && p.type !== "refill");
    const lines = Object.entries(ui.cart).filter(([, q]) => q > 0);
    const total = lines.reduce((t, [id, q]) => t + q * (P(id)?.price || 0), 0);
    const btn = (p, cls = "") => {
      const q = ui.cart[p.id] || 0;
      const stockNote = p.track ? `<span class="small">${itemQty(p.id)} in stock</span>` : "";
      return `<button class="size ${cls}" data-act="add" data-id="${p.id}">${q ? `<i class="badge">${q}</i>` : ""}
        <b>${p.type === "refill" ? p.kg + "<small style='font-size:.9rem'>kg</small>" : esc(p.name)}</b><span>${R(p.price)}</span>${stockNote}</button>`;
    };
    const backdated = ui.saleDate && ui.saleDate !== today();
    return `
      <div class="card">
        <div class="row between" style="margin-bottom:12px">
          <div class="seg">${outlets.map((o) => `<button data-act="outlet" data-v="${esc(o)}" class="${o === ui.outlet ? "on" : ""}">${esc(o)}</button>`).join("")}</div>
          <button class="link small" data-act="pickdate">${backdated ? "📅 " + niceDate(ui.saleDate) : "Capturing an older day?"}</button>
        </div>
        <div class="sizes">${refills.map((p) => btn(p)).join("")}</div>
        ${others.length ? `<h3 style="margin:16px 0 8px">Cylinders & accessories</h3><div class="sizes">${others.map((p) => btn(p, "other")).join("")}</div>` : ""}
      </div>
      <div class="card">
        ${lines.length ? lines.map(([id, q]) => { const p = P(id); const ex = canExchange(p); const mode = ex ? (ui.modes[id] || "exchange") : "fill";
          const cs = ex && cylTracking() ? (cylStock()[num(p.kg)] || { full: 0 }).full : null; return `
          <div class="cart-line"><div><b>${esc(p.name)}</b><div class="muted small">${R(p.price)} each${cs !== null && mode === "exchange" ? ` · <span class="${cs - q < 0 ? "bad" : ""}">${cs} full in store</span>` : ""}</div>
          ${ex ? `<div class="seg" style="margin-top:6px"><button data-act="mode" data-id="${id}" data-v="exchange" class="${mode === "exchange" ? "on" : ""}">🔄 Exchanged</button><button data-act="mode" data-id="${id}" data-v="fill" class="${mode === "fill" ? "on" : ""}">⛽ Filled here</button></div>` : ""}</div>
          <div class="qty"><button data-act="dec" data-id="${id}">−</button><b style="min-width:22px;text-align:center">${q}</b><button data-act="add" data-id="${id}">+</button>
          <b style="min-width:76px;text-align:right">${R(q * p.price)}</b></div></div>`; }).join("") : `<div class="empty">Tap a size to start a sale</div>`}
        <div class="row between" style="margin-top:14px">
          <div class="seg">${[...PAY_METHODS, "split"].map((m) => `<button data-act="pay" data-v="${m}" class="${ui.payment === m ? "on" : ""}">${m === "split" ? "Split" : payLabel(m)}</button>`).join("")}</div>
          <div class="total">${R(total)}</div>
        </div>
        ${ui.payment === "cash" && total ? `<div class="row" style="margin-top:10px"><div style="flex:1"><label>Cash received</label><input id="tendered" type="number" inputmode="decimal" placeholder="e.g. ${Math.ceil(total / 50) * 50}"></div><div style="flex:1"><label>Change</label><div id="change" class="total" style="font-size:1.4rem">—</div></div></div>` : ""}
        ${ui.payment === "card" && total ? `<p class="small muted" style="margin:10px 0 0">Charge ${R(total)} on the speedpoint, then record the sale once it's approved.</p>` : ""}
        ${ui.payment === "split" && total ? splitBox(total) : ""}
        ${total ? `<label>Note <span class="muted">(optional)</span></label><textarea id="saleNote" rows="2" maxlength="300" placeholder="e.g. customer name, cylinder serial, owes R50, delivered to…">${esc(ui.note || "")}</textarea>` : ""}
        ${S.settings.staff.length ? `<label>Served by</label><select id="staffSel">${["", ...S.settings.staff].map((s) => `<option ${s === ui.staff ? "selected" : ""}>${esc(s)}</option>`).join("")}</select>` : ""}
        <div class="row" style="margin-top:14px">
          <button class="btn ghost" data-act="clear" ${lines.length ? "" : "disabled"}>Clear</button>
          <button class="btn flame" style="flex:1" data-act="record" ${lines.length ? "" : "disabled"}>Record sale${backdated ? " for " + shortDate(ui.saleDate) : ""}</button>
        </div>
      </div>`;
  }

  function splitBox(total) {
    const sp = ui.split;
    return `<div style="margin-top:10px"><p class="small muted" style="margin:0 0 4px">How much was paid each way? It must add up to ${R(total)}.</p>
      <div class="row">${PAY_METHODS.map((m) => `<div style="flex:1;min-width:90px"><label>${payLabel(m)} (R)</label><input data-split="${m}" type="number" min="0" step="0.01" inputmode="decimal" value="${sp[m] === "" || sp[m] === undefined ? "" : esc(sp[m])}" placeholder="0"></div>`).join("")}</div>
      <div class="small" id="splitStatus" style="margin-top:6px"></div>
      <p class="small muted" style="margin:6px 0 0">Tip: type one amount and tap <b>Rest on…</b> to put the balance on the other method. Charge only the card part on the speedpoint.</p>
      <div class="row" style="margin-top:6px">${PAY_METHODS.map((m) => `<button class="btn ghost" style="padding:8px 10px" data-act="splitrest" data-v="${m}">Rest on ${payLabel(m)}</button>`).join("")}</div></div>`;
  }
  function splitTotals(total) {
    const amt = {}; PAY_METHODS.forEach((m) => { amt[m] = r2(Math.max(0, num(ui.split[m] || 0))); });
    const paid = r2(PAY_METHODS.reduce((t, m) => t + amt[m], 0));
    return { amt, paid, left: r2(total - paid) };
  }
  function updateSplitStatus() {
    const el = $("#splitStatus"); if (!el) return;
    const total = Object.entries(ui.cart).reduce((t, [id, q]) => t + q * (P(id)?.price || 0), 0);
    const { paid, left } = splitTotals(total);
    el.innerHTML = left === 0 ? `<span class="good">✓ ${R(paid)} — adds up</span>` : left > 0 ? `<span class="warn">${R(paid)} entered · ${R(left)} still to allocate</span>` : `<span class="bad">${R(paid)} entered · ${R(-left)} too much</span>`;
  }
  function recordSale() {
    const lines = Object.entries(ui.cart).filter(([, q]) => q > 0);
    if (!lines.length) return;
    const cs = cylStock();
    for (const [id, q] of lines) {
      const p = P(id);
      if (p.track && itemQty(id) < q && !confirm(`Only ${itemQty(id)} × ${p.name} in stock. Record anyway?`)) return;
      if (canExchange(p) && (ui.modes[id] || "exchange") === "exchange" && cylTracking()) {
        const full = (cs[num(p.kg)] || { full: 0 }).full;
        if (full < q && !confirm(`The system shows only ${full} full ${p.kg} kg cylinder${full === 1 ? "" : "s"} in store, but you're exchanging ${q}.\n\nIf it was filled here instead, tap Cancel and choose "Filled here". Record anyway?`)) return;
      }
    }
    const items = lines.map(([id, q]) => { const p = P(id);
      return { productId: id, name: p.name, kg: p.kg || 0, qty: q, unitPrice: p.price, unitCost: num(p.cost), mode: p.type === "refill" ? (canExchange(p) ? (ui.modes[id] || "exchange") : "fill") : undefined }; });
    const total = items.reduce((t, i) => t + i.qty * i.unitPrice, 0);
    const date = ui.saleDate || today();
    const note = String(ui.note || "").trim();
    let payment = ui.payment, split = null;
    if (payment === "split") {
      const { amt, left } = splitTotals(total);
      if (left !== 0) { toast(left > 0 ? `Split doesn't add up — ${R(left)} still to allocate` : `Split is ${R(-left)} more than the sale`); return; }
      const used = PAY_METHODS.filter((m) => amt[m] > 0);
      if (used.length === 1) payment = used[0];          // all on one method after all: record it as a normal sale
      else split = amt;
    }
    S.sales.push({ id: uid(), ts: Date.now(), date, outlet: ui.outlet, items, total, payment, ...(split ? { split } : {}), staff: ui.staff || "", ...(note ? { note } : {}), voided: false });
    save();
    ui.cart = {}; ui.modes = {}; ui.note = "";
    const rec = S.sales[S.sales.length - 1];
    toast(`✅ ${R(total)} sale recorded · ${payText(rec)} · ${ui.outlet}`);
    ui.split = { cash: "", card: "", eft: "" };
    const st = gasStock();
    if ((S.deliveries.length || S.adjustments.length) && st <= num(S.settings.lowStockKg)) setTimeout(() => toast(st < 0 ? "⚠️ Stock below zero — record the latest gas delivery" : `⚠️ Gas stock low: ${kg(st)} left`), 2700);
    render();
  }

  /* ---------------- TODAY ---------------- */
  function tallyTable(date) {
    const sizes = S.products.filter((p) => p.type === "refill").sort((a, b) => a.kg - b.kg);
    const sales = live(S.sales).filter((s) => s.date === date);
    const count = (outlet, pid) => sales.filter((s) => s.outlet === outlet).reduce((t, s) => t + s.items.filter((i) => i.productId === pid).reduce((a, i) => a + i.qty, 0), 0);
    const outlets = [...new Set([...S.settings.outlets, ...sales.map((s) => s.outlet)])];
    const rows = outlets.map((o) => {
      const cells = sizes.map((p) => count(o, p.id));
      const rev = sales.filter((s) => s.outlet === o).reduce((t, s) => t + s.total, 0);
      return `<tr><td><b>${esc(o)}</b></td>${cells.map((c) => `<td>${c || "·"}</td>`).join("")}<td><b>${R(rev)}</b></td></tr>`;
    }).join("");
    const totals = sizes.map((p) => outlets.reduce((t, o) => t + count(o, p.id), 0));
    return `<div class="scroll"><table class="sheet-like"><thead><tr><th>${esc(shortDate(date))}</th>${sizes.map((p) => `<th>${p.kg}kg<br><span style="font-weight:400">${R(p.price)}</span></th>`).join("")}<th>Rands</th></tr></thead>
      <tbody>${rows}</tbody><tfoot><tr><td>Total</td>${totals.map((t) => `<td>${t || "·"}</td>`).join("")}<td>${R(sales.reduce((t, s) => t + s.total, 0))}</td></tr></tfoot></table></div>`;
  }

  function todayView() {
    const d = ui.todayDate;
    const rp = report(d, d);
    const sales = S.sales.filter((s) => s.date === d).sort((a, b) => b.ts - a.ts);
    return `
      <div class="row between no-print" style="margin-bottom:10px">
        <div class="row"><button class="btn ghost" data-act="tday" data-v="-1">‹</button><input type="date" id="todayPick" value="${d}" style="width:auto"><button class="btn ghost" data-act="tday" data-v="1">›</button></div>
        <div class="row"><button class="btn ghost" data-act="paper">✍️ Capture paper sheet</button><button class="btn ghost" data-act="xlsxday">📊 Excel</button><button class="btn ghost" data-act="print">🖨️ Print</button></div>
      </div>
      <h2>${niceDate(d)}</h2>
      <div class="kpis">
        <div class="kpi dark"><small>Takings</small><b>${R(rp.revenue)}</b></div>
        <div class="kpi"><small>Cylinders sold</small><b>${fmt(rp.units)}</b>${rp.exchanged ? `<span class="small muted">${rp.exchanged} exchanged · ${rp.filled} filled</span>` : ""}</div>
        <div class="kpi"><small>Gas sold</small><b>${kg(rp.kgSold)}</b></div>
        <div class="kpi"><small>Cash · Card · EFT</small><b style="font-size:1rem">${R(rp.byPay.cash)} · ${R(rp.byPay.card)} · ${R(rp.byPay.eft)}</b>${rp.splitCount ? `<span class="small muted">incl. ${rp.splitCount} split payment${rp.splitCount === 1 ? "" : "s"}</span>` : ""}</div>
      </div>
      <div class="card"><h3>Daily sheet</h3>${tallyTable(d)}</div>
      <div class="card"><h3>Sales (${rp.count})</h3>
        ${sales.length ? sales.map((s) => `<div class="list-item ${s.voided ? "void" : ""}">
          <div><b>${timeOf(s.ts)}</b> · ${esc(s.outlet)} <span class="tag ${s.payment}">${s.payment === "split" ? "split" : s.payment}</span>${s.payment === "split" ? ` <span class="small">${esc(payText(s))}</span>` : ""}${s.staff ? ` <span class="muted small">by ${esc(s.staff)}</span>` : ""}
          <div class="muted small">${s.items.map((i) => `${i.qty} × ${esc(i.name)}${i.mode === "exchange" ? " (exchanged)" : i.mode === "fill" && num(i.kg) >= 9 ? " (filled here)" : ""}`).join(", ")}</div>
          ${s.note ? `<div class="small" style="margin-top:2px">📝 ${esc(s.note)}</div>` : ""}</div>
          <div style="text-align:right"><b>${R(s.total)}</b><br>${s.voided ? `<span class="small bad">voided</span>` : `<button class="link small no-print" data-act="void" data-id="${s.id}">void</button>`}</div></div>`).join("")
          : `<div class="empty">No sales recorded for this day.</div>`}
      </div>`;
  }

  async function capturePaper() {
    const sizes = S.products.filter((p) => p.type === "refill" && p.active).sort((a, b) => a.kg - b.kg);
    await modal(`<h3>Capture paper sheet</h3><p class="muted small">Type the tally counts from the paper. One entry per outlet per day.</p>
      <div class="row"><div style="flex:1"><label>Date</label><input type="date" name="date" value="${ui.todayDate}" required></div>
      <div style="flex:1"><label>Outlet</label><select name="outlet">${S.settings.outlets.map((o) => `<option>${esc(o)}</option>`).join("")}</select></div></div>
      <div class="grid2" style="grid-template-columns:repeat(4,1fr);gap:8px">${sizes.map((p) => `<div><label>${p.kg}kg (${R(p.price)})</label><input name="q_${p.id}" type="number" min="0" inputmode="numeric" placeholder="0"></div>`).join("")}</div>
      <label>Paid with</label><select name="payment"><option value="cash">Cash</option><option value="card">Card</option><option value="eft">EFT</option></select>
      <label>9 kg and bigger were</label><select name="mode"><option value="exchange">Exchanged (full cylinder out, empty in)</option><option value="fill">Filled here from bulk gas</option></select>`,
      (fd) => {
        const items = sizes.map((p) => ({ p, q: Math.max(0, Math.floor(num(fd["q_" + p.id]))) })).filter((x) => x.q > 0)
          .map(({ p, q }) => ({ productId: p.id, name: p.name, kg: p.kg, qty: q, unitPrice: p.price, unitCost: 0, mode: canExchange(p) ? fd.mode : "fill" }));
        if (!items.length) return "Enter at least one count";
        const total = items.reduce((t, i) => t + i.qty * i.unitPrice, 0);
        S.sales.push({ id: uid(), ts: parse(fd.date).getTime() + 17 * 3600000, date: fd.date, outlet: fd.outlet, items, total, payment: fd.payment, staff: "", note: "from paper sheet", voided: false });
        save(); ui.todayDate = fd.date; toast(`Paper sheet captured: ${R(total)}`); return null;
      });
    render();
  }

  /* ---------------- STOCK ---------------- */
  function stockView() {
    const st = gasStock(), cap = Math.max(num(S.settings.tankCapacityKg), 1), low = st <= num(S.settings.lowStockKg);
    const daily = avgDailyKg(), daysLeft = daily > 0 ? st / daily : null;
    const tracked = S.products.filter((p) => p.track);
    const hist = [
      ...S.deliveries.map((d) => ({ ...d, kind: "delivery", txt: `Delivery ${kg(num(d.kg))}${d.supplier ? " · " + esc(d.supplier) : ""}${d.ref ? " · " + esc(d.ref) : ""}`, val: R(num(d.cost)) })),
      ...S.adjustments.map((a) => ({ ...a, kind: "adjust", txt: `Stock take ${num(a.kg) >= 0 ? "+" : ""}${kg(num(a.kg))} · ${esc(a.reason || "")}`, val: "" })),
      ...S.itemMoves.map((m) => ({ ...m, kind: "item", txt: `${num(m.qty) >= 0 ? "Received" : "Removed"} ${Math.abs(num(m.qty))} × ${esc(P(m.productId)?.name || "item")}`, val: m.cost ? R(num(m.cost)) : "" })),
      ...S.cylMoves.map((m) => ({ ...m, kind: "cyl", txt: cylMoveText(m), val: num(m.cost) ? R(num(m.cost)) : "" })),
    ].sort((a, b) => (b.date + String(b.ts)).localeCompare(a.date + String(a.ts))).slice(0, 60);
    return cylinderCard() + `
      <div class="card">
        ${!(S.deliveries.length || S.adjustments.length) ? `<p class="small warn" style="margin-top:0">Start here: do a <b>Stock take</b> to enter how much gas is on hand today, then record each delivery as it arrives.</p>` : ""}
        <div class="row between"><h2 style="margin:0">Bulk gas <span class="small muted" style="font-weight:400">(for filling)</span></h2><span class="${low ? "bad" : "muted"} small">${low ? "⚠️ Low — order more" : "Alert below " + kg(num(S.settings.lowStockKg))}</span></div>
        <div class="total" style="margin:6px 0">${kg(st)}</div>
        <div class="gauge ${low ? "low" : ""}"><i style="width:${Math.max(0, Math.min(100, (st / cap) * 100))}%"></i></div>
        <div class="row between small muted" style="margin-top:6px"><span>Tank ${kg(cap)}</span><span>${daysLeft !== null ? "≈ " + fmt(daysLeft, 0) + " days left at " + kg(r2(daily)) + "/day" : "No recent sales"}</span></div>
        <div class="kpis" style="margin:14px 0 0">
          <div class="kpi"><small>Avg cost per kg</small><b>${R(r2(avgCostPerKg()))}</b></div>
          <div class="kpi"><small>Stock value (cost)</small><b>${R(Math.round(st * avgCostPerKg()))}</b></div>
        </div>
        <p class="small muted" style="margin:10px 0 0">Bulk gas comes from the ${BULK()} kg cylinders and is used for 3–7 kg fills and any cylinder marked "Filled here". Gas inside full exchange cylinders is counted in the table above, not here.</p>
        <div class="row" style="margin-top:14px"><button class="btn ghost" data-act="delivery">+ Bulk gas delivery (kg)</button><button class="btn ghost" data-act="stocktake">Stock take (kg)</button></div>
      </div>
      <div class="card"><div class="row between"><h3 style="margin:0">Cylinders & accessories</h3><button class="btn ghost" data-act="receive" ${tracked.length ? "" : "disabled"}>+ Receive items</button></div>
        ${tracked.length ? `<table style="margin-top:8px"><thead><tr><th>Item</th><th>Price</th><th>In stock</th></tr></thead><tbody>${tracked.map((p) => { const q = itemQty(p.id); return `<tr><td>${esc(p.name)}</td><td>${R(p.price)}</td><td class="${q <= 2 ? "bad" : ""}"><b>${q}</b></td></tr>`; }).join("")}</tbody></table>`
          : `<p class="muted small">Add new cylinders, regulators, hoses etc. under <b>More → Products</b> and tick "track stock".</p>`}
      </div>
      <div class="card"><h3>Stock history</h3>
        ${hist.length ? hist.map((h) => `<div class="list-item"><div><b>${shortDate(h.date)}</b> · ${h.txt}</div><div class="row">${h.val}<button class="link small" data-act="delmove" data-kind="${h.kind}" data-id="${h.id}">delete</button></div></div>`).join("") : `<div class="empty">Record your first gas delivery to start tracking stock.</div>`}
      </div>`;
  }

  function cylMoveText(m) {
    const sz = `${num(m.size)} kg`, f = num(m.full), e = num(m.empty), sp = num(m.supplier);
    if (m.type === "visit") return `🚚 Supplier ${m.supplierName ? "(" + esc(m.supplierName) + ") " : ""}· ${sz}: delivered ${f} full, took ${-e} empty${m.ref ? " · " + esc(m.ref) : ""}`;
    if (m.type === "finished") return `${sz} bulk cylinder finished (full → empty)`;
    const bits = [[f, "full"], [e, "empty"], [sp, "at supplier"]].filter(([v]) => v).map(([v, w]) => `${v > 0 ? "+" : ""}${v} ${w}`);
    return `🧮 Cylinder count · ${sz}: ${bits.join(", ") || "no change"}${m.note ? " · " + esc(m.note) : ""}`;
  }
  function cylinderCard() {
    const st = cylStock(), sizes = cylSizes(), low = num(S.settings.lowCylinders);
    const exSizes = new Set(S.products.filter(canExchange).map((p) => num(p.kg)));
    const rows = sizes.filter((k) => exSizes.has(k) || k === BULK() || (st[k] && (st[k].full || st[k].empty || st[k].supplier)));
    const tot = { full: 0, empty: 0, supplier: 0 };
    const body = rows.map((k) => {
      const c = st[k] || { full: 0, empty: 0, supplier: 0 }; tot.full += c.full; tot.empty += c.empty; tot.supplier += c.supplier;
      const isLow = cylTracking() && exSizes.has(k) && c.full <= low;
      return `<tr><td><b>${k} kg</b>${k === BULK() ? ` <span class="tag">bulk</span>` : exSizes.has(k) ? ` <span class="tag">exchange</span>` : ""}</td>
        <td class="${c.full < 0 || isLow ? "bad" : ""}"><b>${c.full}</b>${isLow ? " ⚠️" : ""}</td><td class="${c.empty < 0 ? "bad" : ""}">${c.empty}</td>
        <td title="${c.supplier < 0 ? "You hold more of the supplier's cylinders than they hold of yours" : ""}">${c.supplier}</td><td><b>${c.full + c.empty + c.supplier}</b></td></tr>`;
    }).join("");
    const b48 = st[BULK()] || { full: 0 };
    return `<div class="card">
      <div class="row between"><h2 style="margin:0">Cylinders</h2><span class="small muted">Full and empty in store, and at the supplier</span></div>
      ${!cylTracking() ? `<p class="small warn">Start here: tap <b>Count cylinders</b> and enter how many full and empty cylinders of each size are in the store today, and how many the supplier has. After that, sales and supplier visits keep it up to date.</p>` : ""}
      <div class="scroll"><table style="margin-top:8px"><thead><tr><th>Size</th><th>Full</th><th>Empty</th><th>At supplier</th><th>Owned</th></tr></thead>
        <tbody>${body}</tbody><tfoot><tr><td>Total</td><td>${tot.full}</td><td>${tot.empty}</td><td>${tot.supplier}</td><td>${tot.full + tot.empty + tot.supplier}</td></tr></tfoot></table></div>
      <p class="small muted" style="margin:8px 0 0">Exchange sale: full −1, empty +1. Supplier visit: full in, empties out (and counted as "at supplier" until they come back full).${rows.some((k) => (st[k] || {}).supplier < 0) ? " A minus under <b>At supplier</b> means you're holding that many of the supplier's cylinders." : ""}${rows.some((k) => (st[k] || {}).full < 0) ? ` <span class="bad">A minus under <b>Full</b> means more were exchanged than the system had — record the supplier visit or do a count.</span>` : ""}</p>
      <div class="row" style="margin-top:12px"><button class="btn flame" data-act="cylvisit">🚚 Supplier visit</button><button class="btn ghost" data-act="cylcount">🧮 Count cylinders</button>
      ${b48.full > 0 ? `<button class="btn ghost" data-act="cylfinished">${BULK()} kg cylinder finished</button>` : ""}</div>
    </div>`;
  }
  async function supplierVisit() {
    const exSizes = new Set(S.products.filter(canExchange).map((p) => num(p.kg)));
    const sizes = cylSizes().filter((k) => exSizes.has(k) || k === BULK());
    const st = cylStock();
    const suppliers = [...new Set([...S.deliveries.map((d) => d.supplier), ...S.cylMoves.map((m) => m.supplierName)].filter(Boolean))];
    await modal(`<h3>🚚 Supplier visit</h3><p class="muted small">Enter what the supplier dropped off (full) and what they took away (empty). Leave a size blank if nothing changed.</p>
      <div class="row"><div style="flex:1"><label>Date</label><input type="date" name="date" value="${today()}" required></div><div style="flex:1"><label>Supplier</label><input name="supplier" list="suppliers2" value="${esc(suppliers[0] || "")}"></div></div>
      <datalist id="suppliers2">${suppliers.map((x) => `<option>${esc(x)}</option>`).join("")}</datalist>
      <div class="scroll"><table style="margin-top:10px"><thead><tr><th>Size</th><th>Full in</th><th>Empty out</th><th>Cost (R)</th></tr></thead><tbody>
      ${sizes.map((k) => `<tr><td><b>${k} kg</b><div class="small muted">${(st[k] || { empty: 0 }).empty} empty here</div></td>
        <td><input name="f_${k}" type="number" min="0" inputmode="numeric" placeholder="0" style="width:70px"></td>
        <td><input name="e_${k}" type="number" min="0" inputmode="numeric" placeholder="0" style="width:70px"></td>
        <td><input name="c_${k}" type="number" min="0" step="0.01" inputmode="decimal" placeholder="total" style="width:96px"></td></tr>`).join("")}
      </tbody></table></div>
      <label>Invoice / ref</label><input name="ref">
      <p class="small muted">Full ${BULK()} kg cylinders also add ${BULK()} kg each to the bulk gas.</p>`,
      (fd) => {
        const date = fd.date || today(), supplierName = fd.supplier.trim(), ref = fd.ref.trim(); let n = 0;
        for (const k of sizes) {
          const f = Math.max(0, Math.floor(num(fd["f_" + k]))), e = Math.max(0, Math.floor(num(fd["e_" + k]))), c = Math.max(0, num(fd["c_" + k]));
          if (!f && !e) continue;
          const id = uid(); let delId = null;
          if (k === BULK() && f) { delId = uid(); S.deliveries.push({ id: delId, ts: String(Date.now()), date, kg: f * k, cost: c, supplier: supplierName, ref, cylMove: id }); }
          S.cylMoves.push({ id, ts: String(Date.now()) + n, date, type: "visit", size: k, full: f, empty: -e, supplier: e - f, cost: k === BULK() ? 0 : c, supplierName, ref, deliveryId: delId });
          n++;
        }
        if (!n) return "Enter at least one number";
        save(); toast("🚚 Supplier visit saved"); return null;
      });
    render();
  }
  async function countCylinders() {
    const st = cylStock(), exSizes = new Set(S.products.filter(canExchange).map((p) => num(p.kg)));
    const sizes = cylSizes().filter((k) => exSizes.has(k) || k === BULK() || (st[k] && (st[k].full || st[k].empty || st[k].supplier)) || S.products.some((p) => p.type === "refill" && num(p.kg) === k));
    await modal(`<h3>🧮 Count cylinders</h3><p class="muted small">Count what's physically in the store and enter it. The system records any difference. Cylinders the shop doesn't own (customers' own cylinders) aren't counted.</p>
      <div class="scroll"><table><thead><tr><th>Size</th><th>Full</th><th>Empty</th><th>At supplier</th></tr></thead><tbody>
      ${sizes.map((k) => { const c = st[k] || { full: 0, empty: 0, supplier: 0 }; return `<tr><td><b>${k} kg</b></td>
        <td><input name="f_${k}" type="number" inputmode="numeric" value="${c.full}" style="width:70px"></td>
        <td><input name="e_${k}" type="number" inputmode="numeric" value="${c.empty}" style="width:70px"></td>
        <td><input name="s_${k}" type="number" inputmode="numeric" value="${c.supplier}" style="width:70px"></td></tr>`; }).join("")}
      </tbody></table></div><label>Note</label><input name="note" placeholder="e.g. opening count, month-end count">`,
      (fd) => {
        let n = 0; const date = today();
        for (const k of sizes) {
          const c = st[k] || { full: 0, empty: 0, supplier: 0 };
          const df = Math.floor(num(fd["f_" + k])) - c.full, de = Math.floor(num(fd["e_" + k])) - c.empty, ds = Math.floor(num(fd["s_" + k])) - c.supplier;
          if (!df && !de && !ds) continue;
          S.cylMoves.push({ id: uid(), ts: String(Date.now()) + n, date, type: "count", size: k, full: df, empty: de, supplier: ds, note: fd.note.trim() || (cylTracking() ? "count" : "opening count") });
          n++;
        }
        if (!n && cylTracking()) { toast("Everything matches — nothing to change"); return null; }
        if (!n) S.cylMoves.push({ id: uid(), ts: String(Date.now()), date, type: "count", size: BULK(), full: 0, empty: 0, supplier: 0, note: "opening count (all zero)" });
        save(); toast(n ? `Cylinder count saved (${n} size${n === 1 ? "" : "s"} adjusted)` : "Opening count saved"); return null;
      });
    render();
  }
  async function addDelivery() {
    await modal(`<h3>Gas delivery</h3>
      <div class="row"><div style="flex:1"><label>Date</label><input type="date" name="date" value="${today()}" required></div><div style="flex:1"><label>Kg received</label><input name="kg" type="number" step="0.1" min="0" inputmode="decimal" required></div></div>
      <div class="row"><div style="flex:1"><label>Total cost (R)</label><input name="cost" type="number" step="0.01" min="0" inputmode="decimal" required></div><div style="flex:1"><label>Supplier</label><input name="supplier" list="suppliers"></div></div>
      <datalist id="suppliers">${[...new Set(S.deliveries.map((d) => d.supplier).filter(Boolean))].map((s) => `<option>${esc(s)}</option>`).join("")}</datalist>
      <label>Invoice / ref</label><input name="ref">`,
      (fd) => { if (num(fd.kg) <= 0) return "Enter the kg received"; S.deliveries.push({ id: uid(), ts: String(Date.now()), date: fd.date, kg: num(fd.kg), cost: num(fd.cost), supplier: fd.supplier.trim(), ref: fd.ref.trim() }); save(); toast(`Delivery of ${kg(num(fd.kg))} saved`); return null; });
    render();
  }
  async function stockTake() {
    const cur = gasStock();
    await modal(`<h3>Stock take</h3><p class="muted small">System says <b>${kg(cur)}</b>. Weigh or read the tank and enter what's actually there. The difference is recorded as an adjustment.</p>
      <label>Actual kg in stock</label><input name="actual" type="number" step="0.1" inputmode="decimal" required>
      <label>Reason / note</label><input name="reason" placeholder="e.g. monthly count, leak, spillage">`,
      (fd) => { const diff = r2(num(fd.actual) - cur); if (!diff) { toast("Matches the system — nothing to adjust"); return null; } S.adjustments.push({ id: uid(), ts: String(Date.now()), date: today(), kg: diff, reason: fd.reason.trim() || "stock take" }); save(); toast(`Adjusted ${diff > 0 ? "+" : ""}${kg(diff)}`); return null; });
    render();
  }
  async function receiveItems() {
    const tracked = S.products.filter((p) => p.track);
    await modal(`<h3>Receive items</h3><label>Item</label><select name="pid">${tracked.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select>
      <div class="row"><div style="flex:1"><label>Quantity (use minus to remove)</label><input name="qty" type="number" inputmode="numeric" required></div><div style="flex:1"><label>Total cost (R)</label><input name="cost" type="number" step="0.01" inputmode="decimal"></div></div>
      <label>Date</label><input type="date" name="date" value="${today()}">`,
      (fd) => { if (!num(fd.qty)) return "Enter a quantity"; S.itemMoves.push({ id: uid(), ts: String(Date.now()), date: fd.date || today(), productId: fd.pid, qty: Math.round(num(fd.qty)), cost: num(fd.cost) }); save(); toast("Stock updated"); return null; });
    render();
  }

  /* ---------------- MONEY (cash-up + expenses) ---------------- */
  function moneyView() {
    const d = ui.cashDate, rp = report(d, d);
    const cashExp = S.expenses.filter((e) => e.date === d && e.paidWith === "cash").reduce((t, e) => t + num(e.amount), 0);
    const saved = S.cashups.find((c) => c.date === d) || {};
    const ms = monthStart(d), me = monthEnd(d);
    const mExp = S.expenses.filter((e) => inRange(e.date, ms, me)).sort((a, b) => b.date.localeCompare(a.date));
    const recent = [...S.cashups].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10);
    return `
      <div class="row no-print" style="margin-bottom:10px"><button class="btn ghost" data-act="cday" data-v="-1">‹</button><input type="date" id="cashPick" value="${d}" style="width:auto"><button class="btn ghost" data-act="cday" data-v="1">›</button></div>
      <div class="card"><h2>Cash-up · ${niceDate(d)}</h2>
        <table><tbody>
          <tr><td>Cash sales</td><td>${R(rp.byPay.cash)}</td></tr>
          <tr><td>Less cash paid out (expenses)</td><td>− ${R(cashExp)}</td></tr>
          <tr><td>Opening float</td><td><input id="cuFloat" type="number" inputmode="decimal" value="${saved.float ?? ""}" placeholder="0" style="width:110px;text-align:right"></td></tr>
          <tr><td><b>Expected cash in till</b></td><td><b id="cuExpected"></b></td></tr>
          <tr><td>Cash counted</td><td><input id="cuCounted" type="number" inputmode="decimal" value="${saved.counted ?? ""}" style="width:110px;text-align:right"></td></tr>
          <tr><td><b>Cash difference</b></td><td><b id="cuCashVar">—</b></td></tr>
          <tr><td colspan="2" style="padding-top:16px"><b>Speedpoint check</b></td></tr>
          <tr><td>Card sales recorded here</td><td>${R(rp.byPay.card)}</td></tr>
          <tr><td>Speedpoint end-of-day total</td><td><input id="cuSpeed" type="number" inputmode="decimal" value="${saved.speedpoint ?? ""}" style="width:110px;text-align:right"></td></tr>
          <tr><td><b>Card difference</b></td><td><b id="cuCardVar">—</b></td></tr>
          <tr><td>EFT received</td><td>${R(rp.byPay.eft)}</td></tr>
        </tbody></table>
        <label>Note</label><input id="cuNote" value="${esc(saved.note || "")}" placeholder="e.g. R50 short — change given wrong">
        <button class="btn flame block" style="margin-top:14px" data-act="savecash" data-cashsales="${rp.byPay.cash}" data-cashexp="${cashExp}" data-card="${rp.byPay.card}">${saved.id ? "Update cash-up" : "Save cash-up"}</button>
        ${saved.id ? `<p class="small muted" style="margin:8px 0 0">Saved ${new Date(saved.savedAt).toLocaleString("en-ZA")}</p>
        <button class="btn ghost block" style="margin-top:10px" data-act="xlsxcash">📤 Send today's report (Excel) to WhatsApp / email</button>` : ""}
      </div>
      <div class="card"><div class="row between"><h3 style="margin:0">Expenses · ${parse(d).toLocaleDateString("en-ZA", { month: "long", year: "numeric" })}</h3><button class="btn ghost" data-act="expense">+ Expense</button></div>
        ${mExp.length ? mExp.map((e) => `<div class="list-item"><div><b>${shortDate(e.date)}</b> · ${esc(e.category)} <span class="tag ${e.paidWith}">${e.paidWith}</span><div class="muted small">${esc(e.note || "")}</div></div><div style="text-align:right"><b>${R(num(e.amount))}</b><br><button class="link small" data-act="delexp" data-id="${e.id}">delete</button></div></div>`).join("")
          + `<div class="list-item"><b>Total</b><b>${R(mExp.reduce((t, e) => t + num(e.amount), 0))}</b></div>` : `<div class="empty">No expenses this month.</div>`}
      </div>
      <div class="card"><h3>Recent cash-ups</h3>
        ${recent.length ? `<div class="scroll"><table><thead><tr><th>Date</th><th>Cash sales</th><th>Cash diff</th><th>Card diff</th></tr></thead><tbody>${recent.map((c) => `<tr><td>${shortDate(c.date)}</td><td>${R(c.cashSales)}</td><td class="${c.cashVar < 0 ? "bad" : c.cashVar > 0 ? "warn" : "good"}">${c.counted === null ? "—" : R(c.cashVar)}</td><td class="${c.cardVar < 0 ? "bad" : c.cardVar > 0 ? "warn" : "good"}">${c.speedpoint === null ? "—" : R(c.cardVar)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No cash-ups saved yet.</div>`}
      </div>`;
  }
  function updateCashCalc() {
    const b = $("[data-act=savecash]"); if (!b) return;
    const expected = num($("#cuFloat").value) + num(b.dataset.cashsales) - num(b.dataset.cashexp);
    $("#cuExpected").textContent = R(expected);
    const c = $("#cuCounted").value, sp = $("#cuSpeed").value;
    const cv = $("#cuCashVar"), kv = $("#cuCardVar");
    const show = (el, v) => { el.textContent = (v > 0 ? "+" : "") + R(v) + (v === 0 ? " ✓" : v < 0 ? " short" : " over"); el.className = v < 0 ? "bad" : v > 0 ? "warn" : "good"; };
    if (c !== "") show(cv, r2(num(c) - expected)); else { cv.textContent = "—"; cv.className = ""; }
    if (sp !== "") show(kv, r2(num(sp) - num(b.dataset.card))); else { kv.textContent = "—"; kv.className = ""; }
  }
  function saveCashup(b) {
    const d = ui.cashDate, f = num($("#cuFloat").value);
    const expected = f + num(b.dataset.cashsales) - num(b.dataset.cashexp);
    const c = $("#cuCounted").value, sp = $("#cuSpeed").value;
    const rec = { date: d, float: f, cashSales: num(b.dataset.cashsales), cashExp: num(b.dataset.cashexp), expected,
      counted: c === "" ? null : num(c), cashVar: c === "" ? 0 : r2(num(c) - expected),
      cardSales: num(b.dataset.card), speedpoint: sp === "" ? null : num(sp), cardVar: sp === "" ? 0 : r2(num(sp) - num(b.dataset.card)),
      note: $("#cuNote").value.trim(), savedAt: Date.now() };
    const i = S.cashups.findIndex((x) => x.date === d);
    if (i >= 0) S.cashups[i] = { ...S.cashups[i], ...rec }; else S.cashups.push({ id: uid(), ...rec });
    save(); toast("Cash-up saved"); render();
  }
  async function addExpense() {
    await modal(`<h3>Add expense</h3>
      <div class="row"><div style="flex:1"><label>Date</label><input type="date" name="date" value="${ui.cashDate}" required></div><div style="flex:1"><label>Amount (R)</label><input name="amount" type="number" step="0.01" min="0" inputmode="decimal" required></div></div>
      <div class="row"><div style="flex:1"><label>Category</label><select name="category">${EXPENSE_CATS.map((c) => `<option>${c}</option>`).join("")}</select></div>
      <div style="flex:1"><label>Paid with</label><select name="paidWith"><option value="cash">Cash from till</option><option value="card">Card</option><option value="eft">EFT</option></select></div></div>
      <label>Note</label><input name="note" placeholder="e.g. Eskom prepaid">`,
      (fd) => { if (num(fd.amount) <= 0) return "Enter an amount"; S.expenses.push({ id: uid(), date: fd.date, amount: num(fd.amount), category: fd.category, paidWith: fd.paidWith, note: fd.note.trim() }); save(); toast("Expense saved"); return null; });
    render();
  }

  /* ---------------- REPORTS ---------------- */
  function periodRange() {
    const a = ui.anchor;
    if (ui.period === "day") return [a, a, niceDate(a)];
    if (ui.period === "week") { const s = weekStart(a), e = addDays(s, 6); return [s, e, `Week of ${shortDate(s)} – ${shortDate(e)}`]; }
    const s = monthStart(a), e = monthEnd(a);
    return [s, e, parse(s).toLocaleDateString("en-ZA", { month: "long", year: "numeric" })];
  }
  function reportsView() {
    const [s, e, label] = periodRange();
    const rp = report(s, e);
    const prevAnchor = ui.period === "day" ? addDays(ui.anchor, -1) : ui.period === "week" ? addDays(ui.anchor, -7) : addDays(monthStart(ui.anchor), -1);
    const [ps, pe] = (() => { const keep = ui.anchor; ui.anchor = prevAnchor; const r = periodRange(); ui.anchor = keep; return r; })();
    const prev = report(ps, pe);
    const delta = (cur, old) => old ? `<span class="small ${cur >= old ? "good" : "bad"}">${cur >= old ? "▲" : "▼"} ${fmt(Math.abs((cur - old) / old) * 100, 0)}%</span>` : "";
    const prods = Object.entries(rp.byProduct).sort((a, b) => (a[1].kg || 999) - (b[1].kg || 999));
    const anyEx = prods.some(([, b]) => b.exch);
    const days = Math.max(1, daysBetween(s, e > today() ? today() : e) + 1);
    return `
      <div class="row between no-print" style="margin-bottom:10px">
        <div class="seg">${[["day", "Daily"], ["week", "Weekly"], ["month", "Monthly"]].map(([k, l]) => `<button data-act="period" data-v="${k}" class="${ui.period === k ? "on" : ""}">${l}</button>`).join("")}</div>
        <div class="row"><button class="btn ghost" data-act="pmove" data-v="-1">‹</button><input type="date" id="anchorPick" value="${ui.anchor}" style="width:auto"><button class="btn ghost" data-act="pmove" data-v="1">›</button></div>
      </div>
      <div class="row between"><h2>${label}</h2><div class="row no-print"><button class="btn flame" data-act="xlsx">📊 Excel</button><button class="btn ghost" data-act="xlsxshare">📤 Share Excel</button><button class="btn ghost" data-act="csv">CSV</button><button class="btn ghost" data-act="print">🖨️</button></div></div>
      <div class="kpis">
        <div class="kpi dark"><small>Sales</small><b>${R(rp.revenue)}</b>${delta(rp.revenue, prev.revenue)}</div>
        <div class="kpi"><small>Gross profit</small><b>${R(Math.round(rp.gross))}</b><span class="small muted">${rp.revenue ? fmt((rp.gross / rp.revenue) * 100, 0) + "% margin" : ""}</span></div>
        <div class="kpi"><small>Expenses</small><b>${R(rp.expTotal)}</b></div>
        <div class="kpi"><small>Net profit</small><b class="${rp.net < 0 ? "bad" : ""}">${R(Math.round(rp.net))}</b></div>
        <div class="kpi"><small>Cylinders filled</small><b>${fmt(rp.units)}</b>${delta(rp.units, prev.units)}</div>
        <div class="kpi"><small>Gas sold</small><b>${kg(rp.kgSold)}</b><span class="small muted">${ui.period !== "day" ? kg(r2(rp.kgSold / days)) + "/day" : ""}</span></div>
        <div class="kpi"><small>Transactions</small><b>${rp.count}</b><span class="small muted">${rp.count ? "avg " + R(Math.round(rp.revenue / rp.count)) : ""}</span></div>
        <div class="kpi"><small>Gas bought</small><b>${kg(rp.purchasesKg)}</b><span class="small muted">${R(rp.purchasesCost)}${rp.cylDelivered ? ` + ${rp.cylDelivered} full cylinders ${R(rp.cylCost)}` : ""}</span></div>
      </div>
      ${ui.period !== "day" ? `<div class="card"><h3>Sales per day</h3><svg class="chart" id="chart" viewBox="0 0 600 180" preserveAspectRatio="none" data-start="${s}" data-end="${e}"></svg></div>` : ""}
      <div class="card"><h3>By size</h3><div class="scroll"><table><thead><tr><th>Item</th><th>Units</th>${anyEx ? "<th>Exch.</th><th>Filled</th>" : ""}<th>Kg</th><th>Sales</th><th>Share</th></tr></thead><tbody>
        ${prods.length ? prods.map(([, b]) => `<tr><td>${esc(b.name)}</td><td>${b.units}</td>${anyEx ? `<td>${b.exch || "·"}</td><td>${b.kg ? b.fill || "·" : "–"}</td>` : ""}<td>${b.kg ? fmt(b.kg * b.units) : "–"}</td><td>${R(b.revenue)}</td><td>${rp.revenue ? fmt((b.revenue / rp.revenue) * 100, 0) + "%" : ""}</td></tr>`).join("") : `<tr><td colspan="7" class="empty">No sales in this period</td></tr>`}
      </tbody>${prods.length ? `<tfoot><tr><td>Total</td><td>${rp.units}</td>${anyEx ? `<td>${rp.exchanged}</td><td>${rp.filled}</td>` : ""}<td>${fmt(rp.kgSold)}</td><td>${R(rp.revenue)}</td><td></td></tr></tfoot>` : ""}</table></div></div>
      <div class="grid2">
        <div class="card"><h3>By outlet</h3><table><tbody>${Object.entries(rp.byOutlet).map(([o, v]) => `<tr><td>${esc(o)}</td><td>${v.units} units</td><td><b>${R(v.revenue)}</b></td></tr>`).join("") || `<tr><td class="muted">—</td></tr>`}</tbody></table></div>
        <div class="card"><h3>By payment</h3><table><tbody>${["cash", "card", "eft"].map((m) => `<tr><td><span class="tag ${m}">${m}</span></td><td><b>${R(rp.byPay[m] || 0)}</b></td></tr>`).join("")}</tbody></table>${rp.splitCount ? `<p class="small muted" style="margin:8px 0 0">Includes ${rp.splitCount} split payment${rp.splitCount === 1 ? "" : "s"}, counted under each method for the part paid that way.</p>` : ""}</div>
      </div>
      <div class="grid2">
        <div class="card"><h3>Profit</h3><table><tbody>
          <tr><td>Sales</td><td>${R(rp.revenue)}</td></tr>
          <tr><td>Cost of gas sold <span class="muted small">(${kg(rp.bulkKg)} bulk × ${R(r2(rp.costKg))}${rp.exchanged ? ` + ${rp.exchanged} exchanged cylinders` : ""})</span></td><td>− ${R(Math.round(rp.cogs))}</td></tr>
          <tr><td><b>Gross profit</b></td><td><b>${R(Math.round(rp.gross))}</b></td></tr>
          <tr><td>Expenses</td><td>− ${R(rp.expTotal)}</td></tr>
          <tr><td><b>Net profit</b></td><td><b class="${rp.net < 0 ? "bad" : "good"}">${R(Math.round(rp.net))}</b></td></tr>
        </tbody></table>${rp.costKg ? "" : `<p class="small warn">Record gas deliveries (with cost) so profit can be calculated.</p>`}</div>
        <div class="card"><h3>Expenses by category</h3><table><tbody>${Object.entries(rp.byCat).sort((a, b) => b[1] - a[1]).map(([c, v]) => `<tr><td>${esc(c)}</td><td>${R(v)}</td></tr>`).join("") || `<tr><td class="muted">No expenses</td></tr>`}</tbody></table></div>
      </div>`;
  }
  function drawChart() {
    const svg = $("#chart"); if (!svg) return;
    const s = svg.dataset.start, e = svg.dataset.end, rp = report(s, e);
    const n = daysBetween(s, e) + 1, vals = [];
    for (let i = 0; i < n; i++) { const d = addDays(s, i); vals.push([d, rp.byDay[d] || 0]); }
    const max = Math.max(1, ...vals.map((v) => v[1])), W = 600, H = 180, bw = W / n;
    svg.innerHTML = vals.map(([d, v], i) => {
      const h = (v / max) * (H - 30);
      const label = n <= 7 ? parse(d).toLocaleDateString("en-ZA", { weekday: "short" }) : (i % 5 === 0 ? String(parse(d).getDate()) : "");
      return `<rect x="${i * bw + bw * 0.15}" y="${H - 18 - h}" width="${bw * 0.7}" height="${h}" rx="3" fill="${d === today() ? "#ff7a1a" : "#13294a"}"><title>${shortDate(d)}: ${R(v)}</title></rect>
        <text x="${i * bw + bw / 2}" y="${H - 4}" font-size="11" text-anchor="middle" fill="#64748b">${label}</text>`;
    }).join("");
  }
  function exportCSV(rows, name) {
    const csv = rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" }));
    a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function salesCSV(start, end) {
    const rows = [["Date", "Time", "Outlet", "Item", "Kg each", "Qty", "Exchanged or filled", "Unit price", "Line total", "Payment", "Sale total", "Cash", "Card", "EFT", "Staff", "Voided", "Sale ID"]];
    S.sales.filter((s) => (!start || inRange(s.date, start, end))).sort((a, b) => a.ts - b.ts).forEach((s) => s.items.forEach((i) =>
      { const po = payOf(s), first = i === s.items[0];
        rows.push([s.date, timeOf(s.ts), s.outlet, i.name, i.kg, i.qty, i.mode === "exchange" ? "exchanged" : i.kg ? "filled" : "", i.unitPrice, i.qty * i.unitPrice, payText(s),
          first ? s.total : "", first ? po.cash || 0 : "", first ? po.card || 0 : "", first ? po.eft || 0 : "", s.staff, s.voided ? "yes" : "", s.id]); }));
    return rows;
  }

  /* ---------------- SETTINGS ---------------- */
  function settingsView() {
    const st = S.settings;
    const sorted = [...S.products].sort((a, b) => (a.type === "refill" ? 0 : 1) - (b.type === "refill" ? 0 : 1) || (a.kg || 0) - (b.kg || 0));
    const daysSince = st.lastBackup ? daysBetween(st.lastBackup.slice(0, 10), today()) : null;
    return `
      <div class="card"><h2>Prices & products</h2><p class="muted small">Price changes apply to new sales only — past sales keep the price they were sold at.</p>
        <div class="scroll"><table><thead><tr><th>Item</th><th>Price (R)</th><th>Cost (R)</th><th title="Usually exchanged full-for-empty">Exchange</th><th>Active</th><th></th></tr></thead><tbody>
        ${sorted.map((p) => `<tr><td>${esc(p.name)}${p.track ? ` <span class="tag">stock</span>` : ""}</td>
          <td><input data-price="${p.id}" type="number" step="0.01" value="${p.price}" style="width:96px;text-align:right"></td>
          <td>${p.type === "refill" ? `<span class="muted small">per kg</span>` : `<input data-cost="${p.id}" type="number" step="0.01" value="${p.cost || 0}" style="width:86px;text-align:right">`}</td>
          <td>${p.type === "refill" ? `<input data-exch="${p.id}" type="checkbox" ${canExchange(p) ? "checked" : ""} style="width:auto">` : ""}</td>
          <td><input data-active="${p.id}" type="checkbox" ${p.active ? "checked" : ""} style="width:auto"></td>
          <td>${p.type === "refill" ? "" : `<button class="link small" data-act="delprod" data-id="${p.id}">remove</button>`}</td></tr>`).join("")}
        </tbody></table></div>
        <div class="row" style="margin-top:12px"><button class="btn" data-act="saveprices">Save prices</button><button class="btn ghost" data-act="addprod">+ Add product</button></div>
      </div>
      <div class="card"><h2>Shop settings</h2>
        <label>Outlets / sale points (comma separated)</label><input id="setOutlets" value="${esc(st.outlets.join(", "))}">
        <label>Staff names (optional, comma separated)</label><input id="setStaff" value="${esc(st.staff.join(", "))}" placeholder="e.g. Neshy, Thabo">
        <div class="row"><div style="flex:1"><label>Low stock alert (kg)</label><input id="setLow" type="number" value="${st.lowStockKg}"></div><div style="flex:1"><label>Tank / storage capacity (kg)</label><input id="setCap" type="number" value="${st.tankCapacityKg}"></div></div>
        <label>Cost per kg before first delivery is recorded (R)</label><input id="setCost" type="number" step="0.01" value="${st.defaultCostPerKg}">
        <div class="row"><div style="flex:1"><label>Bulk cylinder size (kg)</label><input id="setBulk" type="number" value="${st.bulkKg || 48}"></div><div style="flex:1"><label>Warn when full cylinders drop to</label><input id="setLowCyl" type="number" value="${st.lowCylinders ?? 2}"></div></div>
        <button class="btn" style="margin-top:12px" data-act="savesettings">Save settings</button>
      </div>
      <div class="card"><h2>Security</h2>
        <p class="muted small">${st.pin ? "A PIN is set. It is needed to void sales, delete records and change settings." : "Set an owner PIN so staff can't void sales or delete records."}</p>
        <div class="row"><button class="btn ghost" data-act="setpin">${st.pin ? "Change / remove PIN" : "Set PIN"}</button>
        ${st.pin ? `<label class="row" style="margin:0;color:var(--ink)"><input type="checkbox" id="pinOnOpen" ${st.pinOnOpen ? "checked" : ""} style="width:auto"> Ask for PIN when the app opens</label>` : ""}</div>
      </div>
      <div class="card"><h2>Backup</h2>
        <p class="small ${daysSince === null || daysSince > 7 ? "bad" : "muted"}">${daysSince === null ? "⚠️ Never backed up." : `Last backup ${daysSince === 0 ? "today" : daysSince + " day(s) ago"}.`} All records are stored on this device only — download a backup at least weekly and keep it on Google Drive or WhatsApp to yourself.</p>
        <div class="row"><button class="btn flame" data-act="backup">⬇️ Download backup</button><label class="btn ghost" style="margin:0;color:var(--navy)">⬆️ Restore<input type="file" id="restoreFile" accept="application/json" hidden></label><button class="btn ghost" data-act="csvall">All sales CSV</button><button class="btn ghost" data-act="xlsxall">📊 Everything in Excel</button></div>
        <p class="small muted" style="margin:12px 0 6px">The app also saves an automatic copy every hour (last 48 hours) on this device.</p>
        <div class="row"><button class="btn flame" data-act="recover">🔎 Find lost records</button><button class="btn ghost" data-act="snapshots">Restore an hourly copy</button>
        <label class="btn ghost" style="margin:0;color:var(--navy)">➕ Merge a backup file<input type="file" id="mergeFile" accept="application/json" hidden></label></div>
      </div>
      <div class="card"><h2>Online sync</h2>
        ${SYNC_ON ? `${MULTI && SY.shop ? `<p class="small">Shop: <b>${esc(SY.shop.name)}</b> <span class="tag">${esc(SY.shop.role)}</span>${SY.shops.length > 1 ? ` · <button class="link small" data-act="switchshop">switch shop</button>` : ""}</p>` : ""}<p class="small">Signed in as <b>${esc(SY.session ? SY.session.email : "—")}</b>. Every device signed in to this account shows the same sales, stock, expenses and settings. Changes sync within seconds when online; offline changes sync when the connection returns.</p>
          <p class="small muted">${sync.lastOk ? "Last synced " + new Date(sync.lastOk).toLocaleString("en-ZA") : "Not synced yet"}${sync.error ? ` · <span class="bad">${esc(sync.error)}</span>` : ""}</p>
          <div class="row"><button class="btn" data-act="syncnow">Sync now</button><button class="btn ghost" data-act="logout">Sign out of this device</button></div>`
          : `<p class="small warn">Not switched on yet — records stay on this device only. Chuma can connect the shop's online database.</p>`}
      </div>
      <div class="card"><h2>Speedpoint (card machine)</h2>
        <p class="small">For now, choose <b>Card</b> when ringing up a sale, charge the amount on the speedpoint, and at closing enter the speedpoint's end-of-day total under <b>Cash-up</b> — the system shows any difference.</p>
        <p class="small muted">Direct link (amount sent to the machine automatically) is possible with a Yoco machine once Neshy Trading is approved for Yoco's developer integration. Ask Chuma to set it up when ready.</p>
      </div>
      <div class="card"><h2>Danger zone</h2><button class="btn danger" data-act="reset">Delete all data on this device</button></div>
      <p class="small muted" style="text-align:center">Neshy Trading system v1.3 · checks for updates hourly · ${S.sales.length} sales · ${S.deliveries.length} deliveries · ${S.expenses.length} expenses</p>`;
  }

  async function addProduct() {
    await modal(`<h3>Add product</h3>
      <label>Name</label><input name="name" required placeholder="e.g. 9 kg cylinder (new, full) / Regulator">
      <label>Type</label><select name="type"><option value="cylinder">New cylinder (sold full of gas)</option><option value="accessory">Accessory</option><option value="refill">Gas refill size</option></select>
      <div class="row"><div style="flex:1"><label>Gas in it (kg, 0 for accessories)</label><input name="kg" type="number" step="0.1" value="0"></div><div style="flex:1"><label>Selling price (R)</label><input name="price" type="number" step="0.01" required></div></div>
      <div class="row"><div style="flex:1"><label>Cost price (R, excl. gas)</label><input name="cost" type="number" step="0.01" value="0"></div><div style="flex:1"><label class="row" style="margin-top:30px;color:var(--ink)"><input type="checkbox" name="track" checked style="width:auto"> Track stock</label></div></div>`,
      (fd) => {
        if (!fd.name.trim()) return "Enter a name";
        const isRefill = fd.type === "refill";
        S.products.push({ id: uid(), name: fd.name.trim(), type: fd.type, kg: num(fd.kg), price: num(fd.price), cost: num(fd.cost), active: true, track: !isRefill && !!fd.track });
        save(); toast("Product added"); return null;
      });
    render();
  }

  /* ---------------- recovery: find records missing from the current data ---------------- */
  const REC_KINDS = ["sales", "deliveries", "adjustments", "itemMoves", "expenses", "cashups", "products", "cylMoves"];
  async function recoverySources() {
    const out = [];
    try { const ls = JSON.parse(localStorage.getItem(lsKey()) || "null"); if (ls) out.push({ label: "Browser's saved copy", data: ls }); } catch (e) { /* ignore */ }
    for (const k of await listSnapshots()) {
      const snap = await getSnapshot(k);
      if (snap && snap.data) { const [d, h] = k.slice(snapPrefix().length).split("T"); out.push({ label: `Hourly copy ${shortDate(d)} ${h}:00`, data: snap.data }); }
    }
    return out;
  }
  function missingFrom(sources) {
    const found = {}; REC_KINDS.forEach((k) => { found[k] = new Map(); });
    const have = {}; REC_KINDS.forEach((k) => { have[k] = new Set(S[k].map((r) => r.id)); });
    sources.forEach((src) => REC_KINDS.forEach((k) => (src.data[k] || []).forEach((r) => {
      if (r && r.id && !have[k].has(r.id) && !found[k].has(r.id)) found[k].set(r.id, { rec: r, from: src.label });
    })));
    return found;
  }
  function recoverySummary(found) {
    const names = { sales: "sales", deliveries: "gas deliveries", adjustments: "stock takes", itemMoves: "item stock moves", expenses: "expenses", cashups: "cash-ups", products: "products", cylMoves: "cylinder moves" };
    const rows = REC_KINDS.filter((k) => found[k].size).map((k) => {
      const recs = [...found[k].values()].map((x) => x.rec);
      const dates = recs.map((r) => r.date).filter(Boolean).sort();
      const money = k === "sales" ? " · " + R(recs.filter((r) => !r.voided).reduce((t, r) => t + (r.total || 0), 0)) : k === "expenses" ? " · " + R(recs.reduce((t, r) => t + num(r.amount), 0)) : "";
      return `<tr><td>${recs.length} ${names[k]}</td><td class="small">${dates.length ? shortDate(dates[0]) + (dates[0] !== dates[dates.length - 1] ? " – " + shortDate(dates[dates.length - 1]) : "") : ""}${money}</td></tr>`;
    });
    return rows.join("");
  }
  function mergeFound(found) {
    let n = 0;
    REC_KINDS.forEach((k) => found[k].forEach(({ rec }) => { S[k].push(rec); n++; }));
    return n;
  }
  async function checkLost() {
    try {
      const found = missingFrom(await recoverySources());
      ui.lost = ["sales", "deliveries", "expenses", "cashups", "adjustments", "itemMoves", "cylMoves"].reduce((t, k) => t + found[k].size, 0);
      if (ui.lost && idle()) render();
    } catch (e) { /* ignore */ }
  }
  async function runRecovery(extraSource) {
    const sources = await recoverySources();
    if (extraSource) sources.unshift(extraSource);
    const found = missingFrom(sources);
    const total = REC_KINDS.reduce((t, k) => t + found[k].size, 0);
    if (!total) {
      await modal(`<h3>🔎 Nothing missing on this device</h3><p class="small">I checked ${sources.length} saved cop${sources.length === 1 ? "y" : "ies"} on this device and every record in them is already in the app.</p>
        <p class="small"><b>Still missing something?</b></p><ul class="small" style="padding-left:18px;margin:0">
        <li>On <b>Today</b>, tap <b>‹</b> to go back a day — the Today screen only shows one day at a time.</li>
        <li>Open the app the <b>other way</b> on this phone (home-screen icon vs Safari/Chrome) and run this again — each keeps its own copy.</li>
        <li>Check any other phone, tablet or laptop that was used.</li>
        <li>If you have a downloaded backup file, use <b>Merge a backup file</b>.</li></ul>`);
      return;
    }
    let go = false;
    await modal(`<h3>🔎 Found ${total} missing record${total === 1 ? "" : "s"}</h3>
      <p class="small muted">These are in older copies saved on this device but not in the app now. Bringing them back adds them; nothing you have now is removed or changed.</p>
      <table><tbody>${recoverySummary(found)}</tbody></table>`, () => { go = true; return null; });
    if (!go) return;
    const n = mergeFound(found); save(); render();
    toast(`✅ Brought back ${n} record${n === 1 ? "" : "s"}`);
  }

  /* ---------------- Excel reports ---------------- */
  const B = (v) => ({ v, s: "bold" }), M = (v) => ({ v: r2(v || 0), s: "money" }), BM = (v) => ({ v: r2(v || 0), s: "boldmoney" });
  function excelWorkbook(start, end, label) {
    const rp = report(start, end), shop = S.settings.shopName || "Neshy Trading";
    const made = new Date().toLocaleString("en-ZA");
    const summary = [
      [{ v: `${shop} · ${label}`, s: "title" }], [`${niceDate(start)}${start !== end ? " to " + niceDate(end) : ""}`], [`Created ${made}`], [],
      [B("Sales"), BM(rp.revenue)], ["Transactions", rp.count], ["Cylinders filled / items sold", rp.units], ["Gas sold (kg)", r2(rp.kgSold)],
      ["Average sale", M(rp.count ? rp.revenue / rp.count : 0)], [],
      [B("Paid by")], ["Cash", M(rp.byPay.cash)], ["Card (speedpoint)", M(rp.byPay.card)], ["EFT", M(rp.byPay.eft)], ...(rp.splitCount ? [[`Includes ${rp.splitCount} split payment(s), each part counted under its method`]] : []), [],
      [B("Profit")], ["Sales", M(rp.revenue)], [`Cost of gas sold (${fmt(rp.bulkKg)} kg bulk × R${fmt(r2(rp.costKg), 2)}${rp.exchanged ? ` + ${rp.exchanged} exchanged cylinders` : ""})`, M(-rp.cogs)],
      [B("Gross profit"), BM(rp.gross)], ["Expenses", M(-rp.expTotal)], [B("Net profit"), BM(rp.net)], [],
      [B("Stock")], ["Gas bought in period (kg)", r2(rp.purchasesKg)], ["Gas bought in period (R)", M(rp.purchasesCost)], ["Bulk gas in stock now (kg)", gasStock()], ["Full cylinders delivered in period", rp.cylDelivered], ["Cost of full cylinders delivered", M(rp.cylCost)],
    ];
    const cs = cylStock();
    const cyl = [[B("Size"), B("Full in store"), B("Empty in store"), B("At supplier"), B("Owned")],
      ...cylSizes().filter((k) => cs[k]).map((k) => [`${k} kg`, cs[k].full, cs[k].empty, cs[k].supplier, cs[k].full + cs[k].empty + cs[k].supplier]),
      [], [B("Cylinder moves in period")], [B("Date"), B("Type"), B("Size"), B("Full"), B("Empty"), B("At supplier"), B("Cost"), B("Supplier / note")],
      ...S.cylMoves.filter((m) => inRange(m.date, start, end)).sort((a, b) => a.date.localeCompare(b.date)).map((m) =>
        [m.date, { visit: "Supplier visit", count: "Count", finished: "Bulk cylinder finished" }[m.type] || m.type, `${num(m.size)} kg`, num(m.full), num(m.empty), num(m.supplier), num(m.cost) ? M(num(m.cost)) : "", m.supplierName || m.note || ""])];
    const prods = Object.values(rp.byProduct).sort((a, b) => (a.kg || 999) - (b.kg || 999));
    const bySize = [[B("Item"), B("Units"), B("Exchanged"), B("Filled"), B("Kg"), B("Sales"), B("Share")],
      ...prods.map((b) => [b.name, b.units, b.exch || 0, b.kg ? b.fill || 0 : "", b.kg ? b.kg * b.units : "", M(b.revenue), { v: rp.revenue ? b.revenue / rp.revenue : 0, s: "pct" }]),
      [B("Total"), B(rp.units), B(rp.exchanged), B(rp.filled), B(r2(rp.kgSold)), BM(rp.revenue)], [],
      [B("Outlet"), B("Units"), B("Kg"), B("Sales")],
      ...Object.entries(rp.byOutlet).map(([o, v]) => [o, v.units, r2(v.kg), M(v.revenue)])];
    const days = [[B("Date"), B("Day"), B("Transactions"), B("Units"), B("Kg"), B("Cash"), B("Card"), B("EFT"), B("Total"), B("Expenses")]];
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const dr = report(d, d);
      days.push([d, parse(d).toLocaleDateString("en-ZA", { weekday: "short" }), dr.count, dr.units, r2(dr.kgSold), M(dr.byPay.cash), M(dr.byPay.card), M(dr.byPay.eft), BM(dr.revenue), M(dr.expTotal)]);
      if (days.length > 400) break;
    }
    const sales = [[B("Date"), B("Time"), B("Outlet"), B("Item"), B("Kg each"), B("Qty"), B("Exchanged / filled"), B("Unit price"), B("Line total"), B("Payment"), B("Sale total"), B("Cash"), B("Card"), B("EFT"), B("Staff"), B("Status")]];
    S.sales.filter((x) => inRange(x.date, start, end)).sort((a, b) => a.ts - b.ts).forEach((x) => x.items.forEach((i) =>
      { const po = payOf(x), first = i === x.items[0];   // sale-level amounts on the sale's first line so totals add up
        sales.push([x.date, timeOf(x.ts), x.outlet, i.name, i.kg || "", i.qty, i.mode === "exchange" ? "Exchanged" : i.kg ? "Filled" : "", M(i.unitPrice), M(i.qty * i.unitPrice),
          x.payment === "split" ? "SPLIT" : x.payment.toUpperCase(), first ? M(x.total) : "", first ? M(po.cash || 0) : "", first ? M(po.card || 0) : "", first ? M(po.eft || 0) : "", x.staff || "", x.voided ? "VOIDED" : ""]); }));
    const exps = [[B("Date"), B("Category"), B("Paid with"), B("Amount"), B("Note")],
      ...S.expenses.filter((e) => inRange(e.date, start, end)).sort((a, b) => a.date.localeCompare(b.date)).map((e) => [e.date, e.category, e.paidWith.toUpperCase(), M(num(e.amount)), e.note || ""]),
      [], [B("By category")], ...Object.entries(rp.byCat).map(([c, v]) => [c, "", "", M(v)])];
    const cash = [[B("Date"), B("Float"), B("Cash sales"), B("Cash expenses"), B("Expected cash"), B("Counted"), B("Cash difference"), B("Card recorded"), B("Speedpoint total"), B("Card difference"), B("Note")],
      ...S.cashups.filter((c) => inRange(c.date, start, end)).sort((a, b) => a.date.localeCompare(b.date)).map((c) =>
        [c.date, M(c.float), M(c.cashSales), M(c.cashExp), M(c.expected), c.counted === null ? "" : M(c.counted), c.counted === null ? "" : M(c.cashVar), M(c.cardSales), c.speedpoint === null ? "" : M(c.speedpoint), c.speedpoint === null ? "" : M(c.cardVar), c.note || ""])];
    const stock = [[B("Date"), B("Type"), B("Kg"), B("Cost"), B("Supplier / reason"), B("Ref")],
      ...S.deliveries.filter((d) => inRange(d.date, start, end)).map((d) => [d.date, "Delivery", num(d.kg), M(num(d.cost)), d.supplier || "", d.ref || ""]),
      ...S.adjustments.filter((a) => inRange(a.date, start, end)).map((a) => [a.date, "Stock take", num(a.kg), "", a.reason || "", ""])].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return NeshyXLSX.build([
      { name: "Summary", rows: summary, widths: [44, 16] },
      { name: "By size", rows: bySize, widths: [26, 8, 11, 8, 10, 14, 10], freeze: 1 },
      { name: "Daily", rows: days, widths: [12, 7, 13, 8, 9, 13, 13, 13, 14, 13], freeze: 1 },
      { name: "Sales", rows: sales, widths: [12, 8, 12, 24, 9, 6, 14, 12, 12, 10, 12, 12, 12, 12, 12, 9], freeze: 1 },
      { name: "Cylinders", rows: cyl, widths: [12, 18, 14, 12, 10, 12, 12, 24], freeze: 1 },
      { name: "Expenses", rows: exps, widths: [12, 22, 11, 13, 30], freeze: 1 },
      { name: "Cash-ups", rows: cash, widths: [12, 11, 12, 13, 14, 12, 15, 14, 15, 15, 30], freeze: 1 },
      { name: "Stock", rows: stock, widths: [12, 12, 9, 13, 24, 14], freeze: 1 },
    ]);
  }
  function excelName(start, end, kind) {
    const shop = String((MULTI && SY.shop ? SY.shop.name : S.settings.shopName) || "Neshy Trading").replace(/[^\p{L}\p{N} ._-]/gu, "").trim() || "Shop";
    return `${shop} ${kind} ${start}${start !== end ? " to " + end : ""}.xlsx`;
  }
  function downloadBlob(blob, name) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  async function sendExcel(start, end, kind, share) {
    const blob = excelWorkbook(start, end, kind), name = excelName(start, end, kind);
    if (share) {
      const file = new File([blob], name, { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name, text: `${S.settings.shopName} ${kind.toLowerCase()} report` }); return; }
        catch (e) { if (e.name === "AbortError") return; }
      }
      toast("Sharing isn't available here — downloading instead");
    }
    downloadBlob(blob, name); toast("📊 Excel report downloaded");
  }

  /* ---------------- events ---------------- */
  document.addEventListener("click", async (e) => {
    const tabBtn = e.target.closest("#tabs button");
    if (tabBtn) { setTab(tabBtn.dataset.tab); return; }
    if (e.target.closest("#lockBtn")) { unlocked = false; render(); return; }
    const el = e.target.closest("[data-act]"); if (!el) return;
    const act = el.dataset.act, id = el.dataset.id, v = el.dataset.v;
    switch (act) {
      case "unlock": if ($("#unlockPin").value === S.settings.pin) { unlocked = true; render(); } else toast("Wrong PIN"); break;
      case "add": ui.cart[id] = (ui.cart[id] || 0) + 1; render(); break;
      case "mode": ui.modes[id] = v; render(); break;
      case "cylvisit": supplierVisit(); break;
      case "cylcount": countCylinders(); break;
      case "cylfinished": {
        if (!confirm(`Mark one full ${BULK()} kg cylinder as finished (now empty)?`)) return;
        S.cylMoves.push({ id: uid(), ts: String(Date.now()), date: today(), type: "finished", size: BULK(), full: -1, empty: 1, supplier: 0 });
        save(); toast(`${BULK()} kg cylinder moved to empty`); render(); break;
      }
      case "dec": ui.cart[id] = Math.max(0, (ui.cart[id] || 0) - 1); render(); break;
      case "clear": ui.cart = {}; ui.modes = {}; ui.note = ""; ui.split = { cash: "", card: "", eft: "" }; render(); break;
      case "outlet": ui.outlet = v; render(); break;
      case "pay": ui.payment = v; render(); updateSplitStatus(); break;
      case "splitrest": {
        const total = Object.entries(ui.cart).reduce((t, [pid, q]) => t + q * (P(pid)?.price || 0), 0);
        const others = PAY_METHODS.filter((m) => m !== v).reduce((t, m) => t + Math.max(0, num(ui.split[m] || 0)), 0);
        const rest = r2(total - others);
        if (rest < 0) { toast("The other amounts are already more than the sale"); return; }
        ui.split[v] = rest ? String(rest) : ""; render(); updateSplitStatus(); break;
      }
      case "record": recordSale(); break;
      case "pickdate": {
        await modal(`<h3>Sale date</h3><p class="muted small">Use this to capture sales from an earlier day. It resets to today when you reopen the app.</p><input type="date" name="d" value="${ui.saleDate || today()}" max="${today()}">`,
          (fd) => { ui.saleDate = fd.d && fd.d !== today() ? fd.d : null; return null; });
        render(); break;
      }
      case "tday": ui.todayDate = addDays(ui.todayDate, +v); render(); break;
      case "cday": ui.cashDate = addDays(ui.cashDate, +v); render(); updateCashCalc(); break;
      case "print": window.print(); break;
      case "paper": capturePaper(); break;
      case "void": {
        const s = S.sales.find((x) => x.id === id);
        if (!s || !(await askPin("Voiding a sale"))) return;
        if (!confirm(`Void this ${R(s.total)} sale?`)) return;
        s.voided = true; s.voidedAt = Date.now(); save(); toast("Sale voided"); render(); break;
      }
      case "delivery": addDelivery(); break;
      case "stocktake": stockTake(); break;
      case "receive": receiveItems(); break;
      case "delmove": {
        if (!(await askPin("Deleting a stock record")) || !confirm("Delete this stock record?")) return;
        const key = { delivery: "deliveries", adjust: "adjustments", item: "itemMoves", cyl: "cylMoves" }[el.dataset.kind];
        const rec = S[key].find((x) => x.id === id);
        S[key] = S[key].filter((x) => x.id !== id);
        if (rec && rec.deliveryId) S.deliveries = S.deliveries.filter((x) => x.id !== rec.deliveryId);   // 48 kg visit also added bulk gas
        if (rec && rec.cylMove) S.cylMoves = S.cylMoves.filter((x) => x.id !== rec.cylMove);
        save(); render(); break;
      }
      case "savecash": saveCashup(el); break;
      case "expense": addExpense(); break;
      case "delexp": if (!(await askPin("Deleting an expense")) || !confirm("Delete this expense?")) return; S.expenses = S.expenses.filter((x) => x.id !== id); save(); render(); break;
      case "period": ui.period = v; render(); break;
      case "pmove": {
        const step = +v;
        ui.anchor = ui.period === "day" ? addDays(ui.anchor, step) : ui.period === "week" ? addDays(ui.anchor, 7 * step) : (() => { const d = parse(monthStart(ui.anchor)); d.setMonth(d.getMonth() + step); return iso(d); })();
        render(); break;
      }
      case "csv": { const [s, e2] = periodRange(); exportCSV(salesCSV(s, e2), `neshy-sales-${s}-to-${e2}.csv`); break; }
      case "csvall": exportCSV(salesCSV(), `neshy-all-sales-${today()}.csv`); break;
      case "xlsx": case "xlsxshare": {
        const [ps, pe] = periodRange();
        await sendExcel(ps, pe, { day: "Daily", week: "Weekly", month: "Monthly" }[ui.period], act === "xlsxshare"); break;
      }
      case "xlsxday": await sendExcel(ui.todayDate, ui.todayDate, "Daily", false); break;
      case "xlsxcash": await sendExcel(ui.cashDate, ui.cashDate, "Daily", true); break;
      case "xlsxall": {
        const dates = [...S.sales, ...S.expenses, ...S.deliveries].map((r) => r.date).filter(Boolean).sort();
        await sendExcel(dates[0] || today(), today(), "All records", false); break;
      }
      case "saveprices": {
        if (!(await askPin("Changing prices"))) return;
        $$("[data-price]").forEach((i) => { const p = P(i.dataset.price); if (p) p.price = num(i.value); });
        $$("[data-cost]").forEach((i) => { const p = P(i.dataset.cost); if (p) p.cost = num(i.value); });
        $$("[data-active]").forEach((i) => { const p = P(i.dataset.active); if (p) p.active = i.checked; });
        $$("[data-exch]").forEach((i) => { const p = P(i.dataset.exch); if (p) p.exchange = i.checked; });
        save(); toast("Prices saved"); render(); break;
      }
      case "addprod": if (await askPin("Adding a product")) addProduct(); break;
      case "delprod": {
        if (!(await askPin("Removing a product")) || !confirm("Remove this product? Past sales are kept.")) return;
        S.products = S.products.filter((p) => p.id !== id); save(); render(); break;
      }
      case "savesettings": {
        if (!(await askPin("Changing settings"))) return;
        const outlets = $("#setOutlets").value.split(",").map((x) => x.trim()).filter(Boolean);
        if (!outlets.length) { toast("Add at least one outlet"); return; }
        Object.assign(S.settings, { outlets, staff: $("#setStaff").value.split(",").map((x) => x.trim()).filter(Boolean),
          lowStockKg: num($("#setLow").value), tankCapacityKg: num($("#setCap").value), defaultCostPerKg: num($("#setCost").value),
          bulkKg: num($("#setBulk").value) || 48, lowCylinders: Math.max(0, Math.floor(num($("#setLowCyl").value))) });
        save(); toast("Settings saved"); render(); break;
      }
      case "setpin": {
        if (S.settings.pin && !(await askPin("Changing the PIN"))) return;
        await modal(`<h3>Owner PIN</h3><p class="muted small">4–8 digits. Leave empty to remove the PIN.</p><input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" autocomplete="new-password"><label>Repeat</label><input name="pin2" type="password" inputmode="numeric" autocomplete="new-password">`,
          (fd) => { if (fd.pin !== fd.pin2) return "PINs don't match"; if (fd.pin && !/^\d{4,8}$/.test(fd.pin)) return "Use 4–8 digits"; S.settings.pin = fd.pin; if (!fd.pin) S.settings.pinOnOpen = false; save(); toast(fd.pin ? "PIN set" : "PIN removed"); return null; });
        unlocked = true; render(); break;
      }
      case "backup": {
        S.settings.lastBackup = new Date().toISOString(); save();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([JSON.stringify(S, null, 1)], { type: "application/json" }));
        a.download = `neshy-backup-${today()}.json`; a.click(); toast("Backup downloaded"); render(); break;
      }
      case "recover": await runRecovery(); ui.lost = 0; render(); checkLost(); break;
      case "snapshots": {
        const keys = await listSnapshots();
        if (!keys.length) { toast("No hourly copies yet"); return; }
        if (!(await askPin("Restoring an hourly copy"))) return;
        let chosen = null;
        await modal(`<h3>Hourly copies</h3><p class="muted small">Pick a point in time to go back to. This replaces the current data on this device.</p>
          <select name="k">${keys.map((k) => { const [d, h] = k.slice(snapPrefix().length).split("T"); return `<option value="${k}">${niceDate(d)} · ${h}:00</option>`; }).join("")}</select>`,
          (fd) => { chosen = fd.k; return null; });
        if (!chosen) return;
        const snap = await getSnapshot(chosen);
        if (!snap || !snap.data) { toast("That copy couldn't be read"); return; }
        if (!confirm(`Go back to ${chosen.slice(snapPrefix().length).replace("T", " ")}:00 (${snap.sales} sales)?`)) return;
        S = migrate(snap.data); save(); toast("Restored hourly copy"); render(); break;
      }
      case "login": {
        const email = $("#loginEmail").value.trim(), pw = $("#loginPass").value;
        if (!email || !pw) { $("#loginErr").textContent = "Enter the email and password"; return; }
        el.disabled = true; el.textContent = "Signing in…";
        try { await signIn(email, pw); sync.error = ""; sync.status = "starting"; if (MULTI) { await afterSignIn(); } else { render(); await syncNow(true); render(); } }
        catch (err) { $("#loginErr").textContent = err.status === 400 ? "Wrong email or password" : "Couldn't sign in: " + err.message; el.disabled = false; el.textContent = "Sign in"; }
        break;
      }
      case "syncnow": await syncNow(true); render(); break;
      case "logout": {
        if (!(await askPin("Signing this device out"))) return;
        if (!confirm("Sign out? Unsynced changes on this device will be uploaded first if you're online.")) return;
        await syncNow(false); SY.session = null; if (MULTI) { SY.shop = null; SY.shops = []; } await saveSync(); sync.status = "signedout"; render(); break;
      }
      case "logoutnow": SY.session = null; SY.shop = null; SY.shops = []; await saveSync(); sync.status = "signedout"; render(); break;
      case "pickshop": { const sh = SY.shops.find((x) => x.id === id); if (sh) await openShop(sh); break; }
      case "switchshop": {
        if (!(await askPin("Switching shop"))) return;
        await syncNow(false); try { await loadShops(); } catch (e) { /* use cached list */ }
        SY.shop = null; await saveSync(); render(); break;
      }
      case "reset": {
        if (!(await askPin("Deleting all data"))) return;
        const word = prompt(SYNC_ON ? 'This deletes every record on THIS DEVICE AND the shop\'s online records for all devices. Type DELETE to confirm.' : 'This deletes every sale, delivery and expense on this device. Type DELETE to confirm.');
        if (word !== "DELETE") return;
        S = defaults(); save(); toast("All data deleted"); render(); break;
      }
    }
  });

  document.addEventListener("input", (e) => {
    if (e.target.id === "saleNote") { ui.note = e.target.value; return; }
    if (e.target.dataset && e.target.dataset.split) { ui.split[e.target.dataset.split] = e.target.value; updateSplitStatus(); return; }
    if (e.target.id === "tendered") {
      const total = Object.entries(ui.cart).reduce((t, [id, q]) => t + q * (P(id)?.price || 0), 0);
      const ch = num(e.target.value) - total, out = $("#change");
      out.textContent = e.target.value === "" ? "—" : ch < 0 ? "Short " + R(-ch) : R(ch);
      out.className = "total " + (ch < 0 ? "bad" : "good"); out.style.fontSize = "1.4rem";
    }
    if (["cuFloat", "cuCounted", "cuSpeed"].includes(e.target.id)) updateCashCalc();
  });
  document.addEventListener("change", async (e) => {
    const t = e.target;
    if (t.id === "staffSel") ui.staff = t.value;
    if (t.id === "todayPick" && t.value) { ui.todayDate = t.value; render(); }
    if (t.id === "cashPick" && t.value) { ui.cashDate = t.value; render(); updateCashCalc(); }
    if (t.id === "anchorPick" && t.value) { ui.anchor = t.value; render(); }
    if (t.id === "pinOnOpen") { S.settings.pinOnOpen = t.checked; unlocked = true; save(); header(); }
    if (t.id === "mergeFile" && t.files[0]) {
      try {
        const data = JSON.parse(await t.files[0].text());
        if (!data || !Array.isArray(data.sales)) throw new Error("not a Neshy backup");
        await runRecovery({ label: "Backup file", data });
      } catch (err) { toast("Couldn't read file: " + err.message); }
      t.value = "";
    }
    if (t.id === "restoreFile" && t.files[0]) {
      if (!(await askPin("Restoring a backup"))) { t.value = ""; return; }
      try {
        const data = JSON.parse(await t.files[0].text());
        if (!data || !Array.isArray(data.sales) || !data.settings) throw new Error("not a Neshy backup");
        if (!confirm(`Restore backup with ${data.sales.length} sales? This replaces the data on this device.`)) return;
        S = migrate(data); save(); toast("Backup restored"); render();
      } catch (err) { toast("Couldn't restore: " + err.message); }
      t.value = "";
    }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.id === "unlockPin") $("[data-act=unlock]").click(); });

  /* ---------------- hourly auto-update ---------------- */
  const HOUR = 60 * 60 * 1000;
  let swReg = null, updateWaiting = false, lastDay = today();
  // "idle" = nobody is mid-sale or typing in a form, so a refresh can't lose work
  const idle = () => !Object.values(ui.cart).some((q) => q > 0) && !$("#modal").open &&
    !(document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName));

  async function snapshot() {
    try {
      if (MULTI && !SY.shop) return;
      const db = await idb(), d = new Date(), key = `${snapPrefix()}${today()}T${pad(d.getHours())}`;
      await new Promise((res) => {
        const tx = db.transaction(DB.store, "readwrite");
        tx.objectStore(DB.store).put({ at: d.toISOString(), sales: S.sales.length, data: JSON.parse(JSON.stringify(S)) }, key);
        tx.oncomplete = tx.onerror = res;
      });
      const old = (await listSnapshots()).slice(48);            // keep the newest 48 hourly copies
      if (old.length) { const tx = db.transaction(DB.store, "readwrite"); old.forEach((k) => tx.objectStore(DB.store).delete(k)); }
    } catch (e) { /* snapshots are best-effort */ }
  }
  const snapPrefix = () => (MULTI && SY.shop ? `snap@${SY.shop.id}-` : "snap-");
  async function listSnapshots() {
    try {
      const db = await idb(), store = db.transaction(DB.store).objectStore(DB.store);
      const keys = await new Promise((res) => { const rq = store.getAllKeys(); rq.onsuccess = () => res(rq.result); });
      return keys.filter((k) => String(k).startsWith(snapPrefix())).sort().reverse();
    } catch (e) { return []; }
  }
  async function getSnapshot(key) {
    const db = await idb();
    return new Promise((res) => { const rq = db.transaction(DB.store).objectStore(DB.store).get(key); rq.onsuccess = () => res(rq.result); rq.onerror = () => res(null); });
  }

  function hourlyTick() {
    snapshot();
    if (swReg) swReg.update().catch(() => {});            // look for a new version of the app
    if (updateWaiting && idle()) { location.reload(); return; }
    if (idle()) render();                                  // refresh figures, stock pill, dates
  }
  function minuteTick() {
    const t = today();
    if (t !== lastDay) {                                    // midnight: roll every screen over to the new day
      if (ui.todayDate === lastDay) ui.todayDate = t;
      if (ui.cashDate === lastDay) ui.cashDate = t;
      if (ui.anchor === lastDay) ui.anchor = t;
      if (ui.saleDate === t) ui.saleDate = null;
      lastDay = t;
      if (idle()) render(); else header();
    }
    if (updateWaiting && idle() && document.visibilityState === "hidden") location.reload();
  }

  /* ---------------- start ---------------- */
  (async () => {
    if (MULTI) {
      SY = Object.assign({ lastPull: null, synced: {}, session: null, shop: null, shops: [] }, (await kvGet("msync")) || {});
      S = defaults();
      if (SY.session && SY.shop) {
        stateKey = "state@" + SY.shop.id;
        const per = (await kvGet("msync@" + SY.shop.id)) || {};
        SY.lastPull = per.lastPull || null; SY.synced = per.synced || {};
        const d = await load(); S = d ? migrate(d) : defaults(); S.settings.shopName = SY.shop.name;
        loadShops().catch(() => {});
      } else if (SY.session) { loadShops().then(() => render()).catch(() => {}); }
    } else {
      const data = await load();
      S = data ? migrate(data) : defaults();
      if (!data) saveLocal();
    }
    if (SYNC_ON) {
      if (!MULTI) {
        SY = Object.assign({ lastPull: null, synced: {}, session: null }, (await kvGet("sync")) || {});
        if ((SY.schema || 1) < SYNC_SCHEMA) { SY.lastPull = null; SY.schema = SYNC_SCHEMA; saveSync(); }   // re-read everything once
      }
      if (!SY.session) sync.status = "signedout";
      setInterval(() => syncNow(false), 30 * 1000);
      window.addEventListener("online", () => syncNow(false));
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") syncNow(false); });
      setTimeout(() => syncNow(false), 300);
    }
    render();
    if (ui.tab === "money") updateCashCalc();
    if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
      navigator.serviceWorker.register("sw.js").then((reg) => {
        swReg = reg;
        reg.addEventListener("updatefound", () => {
          const w = reg.installing;
          if (w) w.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) updateWaiting = true; });
        });
      }).catch(() => {});
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    setTimeout(checkLost, 1500);           // look for records missing since an earlier copy
    setTimeout(snapshot, 5000);
    setInterval(hourlyTick, HOUR);
    setInterval(minuteTick, 60 * 1000);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") minuteTick(); });
  })();
  // re-run cash maths after each render of the money tab
  const _render = render;
  render = function () { _render(); if (ui.tab === "money") updateCashCalc(); if (ui.tab === "sell") updateSplitStatus(); };
  window.__neshy = { excelWorkbook, syncNow, get sync() { return sync; }, get state() { return S; }, report, gasStock, listSnapshots, get ui() { return ui; } };
})();
