'use strict';
/* Nikkiflixs wallet + PayPal verification (2026-12-13).
   Same checkout pattern Jerry already proved 2026-10-20 ($0.99 Starter
   COMPLETED): browser PayPal Buttons create+capture, then THIS server
   verifies the captured order with PayPal REST before crediting.
   - PAYPAL_SECRET comes from Render env ONLY. Missing = fail closed:
     /api/paypal/status reports configured:false, /verify returns 503,
     nothing is credited, server keeps running.
   - Client ID is public (ships in coin-store.html SDK tag).
   - Idempotent: one credit per PayPal order id, recorded in the
     accounts store (Postgres) before crediting.
   Wallet lives on the account: bankroll (gold coins), ammo, flame,
   pops, avatar. Guest/local play never touches this. */
const accounts = require('./accounts');

const PUBLIC_CLIENT_ID = 'BAAlBvODP53lfDAPD3w4U6fiz-mxpEzS7bp4pldMP64JErcBcyzpggnOn6C2kQnKMjnbh8YVFyobvgUPfs';
const API_BASE = (process.env.PAYPAL_API_BASE || 'https://api-m.paypal.com').replace(/\/+$/, '');

/* Catalog mirrors coin-store.html exactly (price as string, no floats). */
const CATALOG = {};
[
  ['starter', '0.99', { coins: 15000 }], ['bronze', '2.99', { coins: 50000 }],
  ['silver', '4.99', { coins: 100000 }], ['gold', '9.99', { coins: 250000 }],
  ['platinum', '19.99', { coins: 600000 }], ['diamond', '49.99', { coins: 1800000 }],
  ['whale', '99.99', { coins: 4000000 }],
  ['ammo-mg-5', '1.00', { ammo: ['mg', 5] }], ['ammo-mg-18', '3.00', { ammo: ['mg', 18] }],
  ['ammo-mg-65', '10.00', { ammo: ['mg', 65] }],
  ['ammo-pt-3', '1.00', { ammo: ['pt', 3] }], ['ammo-pt-11', '3.00', { ammo: ['pt', 11] }],
  ['ammo-pt-40', '10.00', { ammo: ['pt', 40] }],
  ['ammo-sg-3', '1.00', { ammo: ['sg', 3] }], ['ammo-sg-11', '3.00', { ammo: ['sg', 11] }],
  ['ammo-sg-40', '10.00', { ammo: ['sg', 40] }],
  ['ammo-gr-1', '1.00', { ammo: ['gr', 1] }], ['ammo-gr-4', '3.00', { ammo: ['gr', 4] }],
  ['ammo-gr-15', '10.00', { ammo: ['gr', 15] }],
  ['flame', '8.00', { flame: true }],
  ['pops-taunt-6', '1.00', { pops: ['popsTaunt', 6] }],
  ['pops-taunt-20', '3.00', { pops: ['popsTaunt', 20] }],
  ['pops-taunt-75', '10.00', { pops: ['popsTaunt', 75] }],
  ['pops-mad-6', '1.00', { pops: ['popsMad', 6] }],
  ['pops-mad-20', '3.00', { pops: ['popsMad', 20] }],
  ['pops-mad-75', '10.00', { pops: ['popsMad', 75] }],
].forEach(([id, price, grant]) => { CATALOG[id] = { id, price, grant }; });

function ensureWallet(u) {
  if (!u.wallet || typeof u.wallet !== 'object') u.wallet = {};
  const w = u.wallet;
  if (typeof w.bankroll !== 'number') w.bankroll = 0;
  if (!w.ammo || typeof w.ammo !== 'object') w.ammo = { mg: 0, pt: 0, sg: 0, gr: 0, ar: 0, bo: 0 };
  ['mg', 'pt', 'sg', 'gr', 'ar', 'bo'].forEach((k) => { if (typeof w.ammo[k] !== 'number') w.ammo[k] = 0; });
  if (typeof w.popsTaunt !== 'number') w.popsTaunt = 0;
  if (typeof w.popsMad !== 'number') w.popsMad = 0;
  if (!Array.isArray(w.diceSets)) w.diceSets = [];
  if (!w.gifts || typeof w.gifts !== 'object') w.gifts = {};
  return w;
}
function publicWallet(u) {
  const w = ensureWallet(u);
  return {
    username: u.username, role: u.role, avatar: u.avatar || null,
    bankroll: w.bankroll, ammo: w.ammo, flame: !!w.flame,
    popsTaunt: w.popsTaunt, popsMad: w.popsMad,
  };
}
function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}
async function requireUser(req, res) {
  try { await accounts.ensureReady(); } catch (e) {
    res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' });
    return null;
  }
  const u = accounts.userForToken(bearer(req));
  if (!u) { res.status(401).json({ error: 'Not signed in.' }); return null; }
  return u;
}

let cachedToken = null; // { value, expires }
async function paypalAccessToken() {
  const secret = process.env.PAYPAL_SECRET;
  if (!secret) { const e = new Error('PAYPAL_SECRET missing'); e.code = 'PAYPAL_SECRET_MISSING'; throw e; }
  if (cachedToken && cachedToken.expires > Date.now() + 60000) return cachedToken.value;
  const clientId = process.env.PAYPAL_CLIENT_ID || PUBLIC_CLIENT_ID;
  const r = await fetch(API_BASE + '/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('PayPal auth failed (' + r.status + ')');
  cachedToken = { value: j.access_token, expires: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return cachedToken.value;
}

function registerPaymentRoutes(app) {
  /* ---- wallet read: server balance is the truth when signed in ---- */
  app.get('/api/wallet', async (req, res) => {
    const u = await requireUser(req, res); if (!u) return;
    res.json({ ok: true, wallet: publicWallet(u) });
  });

  /* ---- gold-coin spend (drinks/gifts): server deducts, never below 0 ---- */
  app.post('/api/wallet/spend', async (req, res) => {
    const u = await requireUser(req, res); if (!u) return;
    const amount = Math.floor(Number((req.body || {}).amount));
    const reason = String((req.body || {}).reason || 'spend').slice(0, 40);
    if (!Number.isFinite(amount) || amount < 1 || amount > 1000000) {
      return res.status(400).json({ error: 'Bad amount.' });
    }
    const w = ensureWallet(u);
    if (u.role !== 'creator' && w.bankroll < amount) {
      return res.status(402).json({ error: 'Not enough gold coins.', wallet: publicWallet(u) });
    }
    if (u.role !== 'creator') w.bankroll -= amount;
    accounts.saveStore();
    res.json({ ok: true, spent: amount, reason, wallet: publicWallet(u) });
  });

  /* ---- local-table settle: hero stack result reported by the table.
     The fresh tables are a local bot game, so the delta is client-
     reported; cap it hard and never let bankroll go negative. ---- */
  app.post('/api/wallet/settle', async (req, res) => {
    const u = await requireUser(req, res); if (!u) return;
    const delta = Math.floor(Number((req.body || {}).delta));
    if (!Number.isFinite(delta) || Math.abs(delta) > 2000000) {
      return res.status(400).json({ error: 'Bad delta.' });
    }
    const w = ensureWallet(u);
    w.bankroll = Math.max(0, w.bankroll + delta);
    accounts.saveStore();
    res.json({ ok: true, wallet: publicWallet(u) });
  });

  /* ---- avatar persists on the account: no re-pick when signed in ---- */
  app.post('/api/avatar', async (req, res) => {
    const u = await requireUser(req, res); if (!u) return;
    const avatar = String((req.body || {}).avatar || '');
    if (!/^avatar-\d{1,2}$/.test(avatar)) return res.status(400).json({ error: 'Bad avatar.' });
    u.avatar = avatar;
    accounts.saveStore();
    res.json({ ok: true, wallet: publicWallet(u) });
  });

  /* ---- PayPal ---- */
  app.get('/api/paypal/status', (req, res) => {
    res.json({ ok: true, configured: !!process.env.PAYPAL_SECRET, catalog: Object.keys(CATALOG).length });
  });

  app.post('/api/paypal/verify', async (req, res) => {
    const u = await requireUser(req, res); if (!u) return;
    const orderId = String((req.body || {}).orderId || '').slice(0, 64);
    const item = CATALOG[String((req.body || {}).itemId || '')];
    if (!orderId || !item) return res.status(400).json({ error: 'Bad order or item.' });
    const store = accounts._store();
    if (!Array.isArray(store.paypalOrders)) store.paypalOrders = [];
    const seen = store.paypalOrders.find((o) => o.orderId === orderId);
    if (seen) return res.json({ ok: true, duplicate: true, wallet: publicWallet(u) });
    let order;
    try {
      const tok = await paypalAccessToken();
      const r = await fetch(API_BASE + '/v2/checkout/orders/' + encodeURIComponent(orderId), {
        headers: { Authorization: 'Bearer ' + tok },
      });
      order = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: 'PayPal lookup failed (' + r.status + ').' });
    } catch (e) {
      if (e.code === 'PAYPAL_SECRET_MISSING') {
        return res.status(503).json({ error: 'Payments not configured on server yet.', code: e.code });
      }
      return res.status(502).json({ error: 'PayPal verification unavailable.' });
    }
    const unit = (order.purchase_units || [])[0] || {};
    const amt = unit.amount || {};
    if (order.status !== 'COMPLETED' || amt.currency_code !== 'USD' || amt.value !== item.price) {
      return res.status(402).json({ error: 'Order does not match this item.', status: order.status || null });
    }
    /* Record BEFORE crediting: a crash between the two can only
       under-credit (support fixes it), never double-credit. */
    store.paypalOrders.push({ orderId, itemId: item.id, username: u.username, at: new Date().toISOString() });
    const w = ensureWallet(u);
    const g = item.grant;
    if (g.coins) w.bankroll += g.coins;
    if (g.ammo) w.ammo[g.ammo[0]] += g.ammo[1];
    if (g.flame) w.flame = true;
    if (g.pops) w[g.pops[0]] += g.pops[1];
    accounts.saveStore();
    res.json({ ok: true, itemId: item.id, wallet: publicWallet(u) });
  });
}

module.exports = { registerPaymentRoutes, CATALOG, ensureWallet, publicWallet };
