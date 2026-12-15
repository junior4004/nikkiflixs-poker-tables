'use strict';
/* Nikkiflixs accounts — signup / login / sessions.
   Passwords: scrypt (Node built-in), salted, never stored or logged in plain text.
   Store: Postgres when DATABASE_URL is set (production: free Neon database —
   accounts live OUTSIDE Render, so they survive every restart/redeploy/sleep).
   Without DATABASE_URL it falls back to one JSON file in DATA_DIR (local dev).
   The account whose username matches CREATOR_USERNAME (env, default 'thecreator')
   gets role 'creator' — server-side recognition on any device.
*/
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'accounts.json');
const CREATOR_USERNAME = (process.env.CREATOR_USERNAME || 'thecreator').toLowerCase();
const CREATOR_AMOUNT = 8000000; // double top Whale pack 4,000,000
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const USE_PG = !!process.env.DATABASE_URL;

/* ---------- storage: Postgres (Neon) or JSON file ---------- */
let pool = null;
if (USE_PG) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 8000,
    ssl: { rejectUnauthorized: false }
  });
  pool.on('error', (e) => console.error('accounts: pg pool error:', e.message));
}

function loadStoreFile() {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.users) && data.sessions) return data;
  } catch (e) { /* first boot or unreadable: start fresh */ }
  return { users: [], sessions: {} };
}

let store = USE_PG ? { users: [], sessions: {} } : loadStoreFile();
if (!Array.isArray(store.codes)) store.codes = []; // gift codes (admin tool)
if (!Array.isArray(store.audit)) store.audit = []; // admin audit log (add-coins / codes)

function ensureWallet(u){ if(!u.wallet||typeof u.wallet.bankroll!=='number') u.wallet={bankroll:0,popsTaunt:0,popsMad:0,diceSets:[],gifts:{}}; return u.wallet; }
function normalizeCreatorAccount(){
  let changed=false;
  let creator=store.users.find(u=>u.nameLower===CREATOR_USERNAME)||null;
  const jerry=store.users.find(u=>u.nameLower==='jerry')||null;
  if(jerry && !creator){
    // Jerry order Dec14: wipe regular Jerry account, only creator remains.
    // Convert in place so his existing password keeps working; login name becomes creator username.
    jerry.username=CREATOR_USERNAME; jerry.nameLower=CREATOR_USERNAME; creator=jerry; changed=true;
    for(const s of Object.values(store.sessions||{})) if(String(s.username||'').toLowerCase()==='jerry'){s.username=CREATOR_USERNAME;changed=true;}
  } else if(jerry && creator && jerry!==creator){
    ensureWallet(creator).bankroll=Math.max(ensureWallet(creator).bankroll, ensureWallet(jerry).bankroll||0);
    store.users=store.users.filter(u=>u!==jerry); changed=true;
    for(const s of Object.values(store.sessions||{})) if(String(s.username||'').toLowerCase()==='jerry'){s.username=creator.username;changed=true;}
  }
  if(!creator){
    // Live DB Dec14 had 1 user, neither Jerry nor creator: seed creator so
    // magic-login can set Jerry's password. Placeholder hash never verifies.
    creator={username:CREATOR_USERNAME,nameLower:CREATOR_USERNAME,passHash:'seeded:no-login-until-creator-sets-password',role:'creator',createdAt:new Date().toISOString(),wallet:{bankroll:CREATOR_AMOUNT,popsTaunt:0,popsMad:0,diceSets:[],gifts:{}}};
    store.users.push(creator); changed=true;
  }
  if(creator){
    if(creator.role!=='creator'){creator.role='creator';changed=true;}
    const w=ensureWallet(creator);
    if(w.bankroll<CREATOR_AMOUNT){w.bankroll=CREATOR_AMOUNT;changed=true;}
  }
  for(const u of store.users){ const r=u.nameLower===CREATOR_USERNAME?'creator':'player'; if(u.role!==r){u.role=r;changed=true;} }
  if(changed) saveStore();
  return creator;
}

let dbReady = !USE_PG;
let dbInitPromise = null;

function ensureReady() {
  if (!USE_PG) { normalizeCreatorAccount(); return Promise.resolve(); }
  if (dbReady) return Promise.resolve();
  if (!dbInitPromise) {
    dbInitPromise = (async () => {
      await pool.query('CREATE TABLE IF NOT EXISTS nf_kv (k TEXT PRIMARY KEY, v JSONB NOT NULL)');
      const r = await pool.query("SELECT v FROM nf_kv WHERE k = 'accounts'");
      if (r.rows.length && r.rows[0].v && Array.isArray(r.rows[0].v.users) && r.rows[0].v.sessions) {
        store = r.rows[0].v;
        if (!Array.isArray(store.codes)) store.codes = [];
        if (!Array.isArray(store.audit)) store.audit = [];
      }
      dbReady = true;
      normalizeCreatorAccount();
      console.log('accounts: postgres store ready, users:', store.users.length);
    })().catch((e) => {
      dbInitPromise = null;
      console.error('accounts: postgres init failed:', e.message);
      throw e;
    });
  }
  return dbInitPromise;
}

let saveTimer = null;
function saveStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (USE_PG) {
      pool.query(
        "INSERT INTO nf_kv (k, v) VALUES ('accounts', $1::jsonb) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v",
        [JSON.stringify(store)]
      ).catch((e) => console.error('accounts: pg save failed:', e.message));
      return;
    }
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = STORE_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(store));
      fs.renameSync(tmp, STORE_PATH);
    } catch (e) { console.error('accounts: save failed:', e.message); }
  }, 60);
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) return reject(err);
      resolve(salt.toString('hex') + ':' + key.toString('hex'));
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored || '').split(':');
    if (parts.length !== 2) return resolve(false);
    const salt = Buffer.from(parts[0], 'hex');
    const expected = Buffer.from(parts[1], 'hex');
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) return resolve(false);
      resolve(key.length === expected.length && crypto.timingSafeEqual(key, expected));
    });
  });
}

function newToken() { return crypto.randomBytes(32).toString('hex'); }
function tokenKey(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }

function findUser(username) {
  const lower = String(username || '').toLowerCase();
  return store.users.find(u => u.nameLower === lower) || null;
}

function publicUser(u) {
  u.role=u.nameLower===CREATOR_USERNAME?'creator':'player'; return { username: u.username, role: u.role, createdAt: u.createdAt, avatar: u.avatar || null, bankroll: ensureWallet(u).bankroll };
}

function issueSession(u) {
  const token = newToken();
  store.sessions[tokenKey(token)] = { username: u.username, expires: Date.now() + SESSION_TTL_MS };
  saveStore();
  return token;
}

function userForToken(token) {
  if (!token) return null;
  const s = store.sessions[tokenKey(token)];
  if (!s) return null;
  if (s.expires < Date.now()) { delete store.sessions[tokenKey(token)]; saveStore(); return null; }
  return findUser(s.username);
}

const loginAttempts = new Map(); // ip+username -> [timestamps]
function throttled(key) {
  const now = Date.now();
  const list = (loginAttempts.get(key) || []).filter(t => now - t < 60000);
  loginAttempts.set(key, list);
  return list.length >= 8;
}
function noteAttempt(key) {
  const list = loginAttempts.get(key) || [];
  list.push(Date.now());
  loginAttempts.set(key, list);
}

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

function registerAccountRoutes(app) {
  // CORS for the site (the client lives on nikkiflixs.com, the API on Render).
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin || '';
    if (origin === 'https://nikkiflixs.com' || origin === 'https://www.nikkiflixs.com' || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.post('/api/signup', async (req, res) => {
    try {
      await ensureReady();
      const { username, password } = req.body || {};
      if (!USERNAME_RE.test(String(username || ''))) {
        return res.status(400).json({ error: 'Username must be 3-20 letters, numbers or underscores.' });
      }
      if (typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      }
      if (findUser(username)) {
        return res.status(409).json({ error: 'That username is taken.' });
      }
      const passHash = await hashPassword(password);
      // Screen names are unique (case-insensitive): re-check after the
      // async hash so two simultaneous signups cannot both take one name.
      if (findUser(username)) {
        return res.status(409).json({ error: 'That username is taken.' });
      }
      const u = {
        username: String(username),
        nameLower: String(username).toLowerCase(),
        passHash,
        role: String(username).toLowerCase() === CREATOR_USERNAME ? 'creator' : 'player',
        createdAt: new Date().toISOString(),
        wallet: { bankroll: String(username).toLowerCase()===CREATOR_USERNAME?CREATOR_AMOUNT:0, popsTaunt: 0, popsMad: 0, diceSets: [], gifts: {} }
      };
      store.users.push(u);
      const token = issueSession(u);
      saveStore();
      res.status(201).json({ ...publicUser(u), token });
    } catch (e) {
      res.status(500).json({ error: 'Signup failed on the server.' });
    }
  });

  app.post('/api/login', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const { username, password } = req.body || {};
    const key = (req.ip || '') + '|' + String(username || '').toLowerCase();
    if (throttled(key)) return res.status(429).json({ error: 'Too many tries — wait a minute.' });
    noteAttempt(key);
    const u = findUser(username);
    if (!u || typeof password !== 'string' || !(await verifyPassword(password, u.passHash))) {
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    const token = issueSession(u);
    res.json({ ...publicUser(u), token });
  });

  /* ---------- admin password reset ----------
     Jerry's Junior4004 account exists in the store (signup says "taken")
     but the password on file does not match, and there is no reset path.
     This endpoint lets an operator holding the dashboard-only reset key
     set a new password for any account.
     - The key is ADMIN_RESET_KEY (Render dashboard env var, never in code).
       If it is unset, the endpoint is dead: every call gets 503.
     - The key is compared in constant time; a wrong key gets 401.
     - Rate-limited exactly like login (8 tries / minute per ip+username).
     - The new password follows the signup rule (>= 6 chars).
     - The user's role is refreshed from the current CREATOR_USERNAME env,
       so a reset after CREATOR_USERNAME=junior4004 also restores creator.
     - Only "password reset for <username>" is logged. The response never
       contains a password or a hash. */
  app.post('/api/admin/reset-password', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const { username, newPassword, resetKey } = req.body || {};
    const key = (req.ip || '') + '|' + String(username || '').toLowerCase();
    if (throttled(key)) return res.status(429).json({ error: 'Too many tries — wait a minute.' });
    noteAttempt(key);
    const configuredKey = process.env.ADMIN_RESET_KEY;
    if (!configuredKey) return res.status(503).json({ error: 'Password reset is not configured on this server.' });
    const supplied = String(resetKey || '');
    const keyOk = supplied.length === configuredKey.length &&
      crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(configuredKey));
    if (!keyOk) return res.status(401).json({ error: 'Reset not allowed.' });
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const u = findUser(username);
    if (!u) return res.status(404).json({ error: 'No such account.' });
    u.passHash = await hashPassword(newPassword);
    u.role = u.nameLower === CREATOR_USERNAME ? 'creator' : 'player';
    saveStore();
    console.log('accounts: password reset for', u.username);
    res.json({ ok: true, username: u.username });
  });


  /* One-time creator magic login (Jerry forgot password, friend waiting).
     Only SHA-256 hash embedded; token itself never in code. Single use,
     expires 1797303584653 ms epoch. Sets creator password chosen by Jerry. */
  app.post('/api/creator/magic-login', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const key = (req.ip || '') + '|creator-magic';
    if (throttled(key)) return res.status(429).json({ error: 'Too many tries — wait a minute.' });
    noteAttempt(key);
    const { token, newPassword } = req.body || {};
    if (typeof newPassword !== 'string' || newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    const hash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
    const expected = 'b9e3d45cd83bc4677381161981144f5cf6dda99185d0f19a684c1c0e9deadb32';
    const ok = hash.length === expected.length && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
    if (!ok || Date.now() > 1797303584653 || store.creatorMagicUsedHash === hash) return res.status(401).json({ error: 'This one-time link is used up or expired.' });
    let u = findUser(CREATOR_USERNAME);
    if (!u) { normalizeCreatorAccount(); u = findUser(CREATOR_USERNAME); }
    if (!u) return res.status(404).json({ error: 'Creator account not found.' });
    store.creatorMagicUsedHash = hash;
    u.passHash = await hashPassword(newPassword);
    u.role = 'creator';
    if (ensureWallet(u).bankroll < CREATOR_AMOUNT) u.wallet.bankroll = CREATOR_AMOUNT;
    const session = issueSession(u);
    saveStore();
    console.log('accounts: creator magic login used, password set by creator');
    res.json({ ...publicUser(u), token: session });
  });

  function bearer(req) {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7) : null;
  }

  app.get('/api/me', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const u = userForToken(bearer(req));
    if (!u) return res.status(401).json({ error: 'Not signed in.' });
    res.json(publicUser(u));
  });

  /* Avatar saved server-side on the account (Jerry 2026-12-14): picked
     once, restored on every login/device, never re-picked. */
  app.post('/api/avatar', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const u = userForToken(bearer(req));
    if (!u) return res.status(401).json({ error: 'Not signed in.' });
    const avatar = String((req.body || {}).avatar || '');
    if (!/^\/assets\/avatars\/gallery\/avatar-(0[1-9]|1[0-9]|2[0-4])\.png$/.test(avatar)) {
      return res.status(400).json({ error: 'Pick an avatar from the gallery.' });
    }
    u.avatar = avatar;
    saveStore();
    res.json(publicUser(u));
  });

  app.post('/api/logout', async (req, res) => {
    try { await ensureReady(); } catch (e) { /* logout stays a no-op success */ }
    const t = bearer(req);
    if (t) { delete store.sessions[tokenKey(t)]; saveStore(); }
    res.json({ ok: true });
  });

  /* ---------- creator ADMIN: add coins + tied gift codes ----------
     Jerry admin design (Dec 14), server-enforced, never in client code:
     - Only role 'creator' (from the Bearer session) can add coins or
       issue codes. Players get 403, signed-out gets 401.
     - ADD COINS: POST /api/admin/add-coins {username, coins} credits the
       account with that EXACT screen name instantly (whole-name match;
       screen names are unique case-insensitively at signup, so the match
       is unambiguous — the canonical name is returned for confirmation).
       No partial/fuzzy match: an unknown name is a 404, nothing credited.
     - GENERATE CODE: POST /api/admin/codes {coins, username, description}
       makes a SINGLE-USE code with NO EXPIRY (good until used), tied to
       that exact screen name, with Jerry's description of what it grants.
       The tied account need not exist yet (cash deal first, signup after);
       only that screen name can redeem it, at signup/login via Enter Code
       (POST /api/redeem-code with their session). Anyone else: 403, and
       the tied name is not revealed to them.
     - Codes are stored HASHED (SHA-256) with only the last 4 kept for
       audit identification; the plain code is returned once at issue and
       never stored or logged. Legacy plain-text codes issued before this
       change still redeem under their original terms.
     - Every admin action is audit-logged in store.audit (capped). */
  function codesList() {
    if (!Array.isArray(store.codes)) store.codes = [];
    return store.codes;
  }
  function auditLog(action, by, target, coins, extra) {
    if (!Array.isArray(store.audit)) store.audit = [];
    store.audit.push({ at: new Date().toISOString(), action, by, target: target || null, coins: coins || 0, ...(extra || {}) });
    if (store.audit.length > 1000) store.audit = store.audit.slice(-1000);
  }
  function requireCreator(req, res) {
    const u = userForToken(bearer(req));
    if (!u) { res.status(401).json({ error: 'Not signed in.' }); return null; }
    if (u.role !== 'creator') { res.status(403).json({ error: 'Creator only.' }); return null; }
    return u;
  }
  function validCoins(v) {
    const coins = Math.floor(Number(v));
    return (Number.isFinite(coins) && coins >= 1 && coins <= 100000000) ? coins : null;
  }
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  function codeHashOf(code) { return crypto.createHash('sha256').update(String(code)).digest('hex'); }
  function newGiftCode() {
    for (let tries = 0; tries < 20; tries++) {
      let rand = '';
      for (let i = 0; i < 8; i++) rand += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
      const code = 'NFG-' + rand;
      const h = codeHashOf(code);
      if (!codesList().some((c) => c.codeHash === h || c.code === code)) return code;
    }
    return 'NFG-' + crypto.randomBytes(6).toString('hex').toUpperCase();
  }

  app.post('/api/admin/add-coins', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const admin = requireCreator(req, res);
    if (!admin) return;
    const body = req.body || {};
    const coins = validCoins(body.coins);
    if (coins === null) return res.status(400).json({ error: 'Coins must be a whole number from 1 to 100,000,000.' });
    const target = findUser(String(body.username || '').trim());
    if (!target) return res.status(404).json({ error: 'No account with that exact screen name — check the spelling. Nothing added.' });
    ensureWallet(target).bankroll += coins;
    auditLog('add-coins', admin.username, target.username, coins);
    saveStore();
    res.json({ ok: true, username: target.username, coins, bankroll: target.wallet.bankroll });
  });

  app.post('/api/admin/codes', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const admin = requireCreator(req, res);
    if (!admin) return;
    const body = req.body || {};
    const coins = validCoins(body.coins);
    if (coins === null) return res.status(400).json({ error: 'Coins must be a whole number from 1 to 100,000,000.' });
    // Tied screen name: required, must be a valid screen-name shape.
    // The account may not exist yet — the code waits for that name.
    const tiedName = String(body.username || body.screenName || body.tiedUsername || '').trim();
    if (!USERNAME_RE.test(tiedName)) {
      return res.status(400).json({ error: 'Type the exact screen name this code is for (3-20 letters, numbers or underscores).' });
    }
    const description = String(body.description || '').trim().slice(0, 200);
    // Single-use, no expiry until used — fixed by design, not per-request.
    const code = newGiftCode();
    const entry = {
      codeHash: codeHashOf(code), codeLast4: code.slice(-4), coins,
      tiedUsername: tiedName, tiedNameLower: tiedName.toLowerCase(), description,
      createdBy: admin.username, createdAt: new Date().toISOString(),
      expiresAt: null, maxRedemptions: 1, redeemedBy: [], redeemedAt: null
    };
    codesList().push(entry);
    auditLog('code-create', admin.username, tiedName, coins, { description, codeLast4: entry.codeLast4 });
    saveStore();
    res.status(201).json({ code, coins, username: tiedName, description, maxRedemptions: 1, expiresAt: null, createdAt: entry.createdAt });
  });

  app.get('/api/admin/codes', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const admin = requireCreator(req, res);
    if (!admin) return;
    // Audit view only: plain codes are never stored, so none are returned.
    const mine = codesList().filter((c) => c.createdBy === admin.username).slice().reverse().map((c) => ({
      codeLast4: c.codeLast4 || (c.code ? c.code.slice(-4) : null), coins: c.coins,
      tiedUsername: c.tiedUsername || null, description: c.description || '',
      maxRedemptions: c.maxRedemptions,
      redeemed: c.redeemedBy.length, redeemedBy: c.redeemedBy, redeemedAt: c.redeemedAt || null,
      expiresAt: c.expiresAt, createdAt: c.createdAt,
      status: (c.expiresAt && Date.now() > new Date(c.expiresAt).getTime()) ? 'expired' : (c.redeemedBy.length >= c.maxRedemptions ? 'used up' : 'active')
    }));
    res.json({ codes: mine });
  });

  app.post('/api/redeem-code', async (req, res) => {
    try { await ensureReady(); } catch (e) { return res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); }
    const u = userForToken(bearer(req));
    if (!u) return res.status(401).json({ error: 'Sign in first — server codes go to your account wallet.' });
    const raw = String((req.body || {}).code || '').trim().toUpperCase();
    const h = codeHashOf(raw);
    const entry = codesList().find((c) => (c.codeHash && c.codeHash === h) || (c.code && c.code === raw));
    if (!entry) return res.status(404).json({ error: 'That code does not check out — type it exactly as given.' });
    if (entry.tiedNameLower && entry.tiedNameLower !== u.nameLower) {
      return res.status(403).json({ error: 'This code was made for a different screen name.' });
    }
    if (entry.expiresAt && Date.now() > new Date(entry.expiresAt).getTime()) {
      return res.status(410).json({ error: 'That code has expired.' });
    }
    if (entry.redeemedBy.includes(u.username)) {
      return res.status(409).json({ error: 'You already redeemed that code.' });
    }
    if (entry.redeemedBy.length >= entry.maxRedemptions) {
      return res.status(409).json({ error: 'That code has already been fully redeemed.' });
    }
    entry.redeemedBy.push(u.username);
    entry.redeemedAt = new Date().toISOString();
    ensureWallet(u).bankroll += entry.coins;
    auditLog('code-redeem', u.username, entry.tiedUsername || u.username, entry.coins,
      { description: entry.description || '', codeLast4: entry.codeLast4 || raw.slice(-4) });
    saveStore();
    res.json({ ok: true, coins: entry.coins, bankroll: u.wallet.bankroll, description: entry.description || '' });
  });

  app.get('/api/accounts/health', async (req, res) => {
    try { await ensureReady(); } catch (e) { /* report not-ready below */ }
    res.json({ ok: true, users: store.users.length, creatorUsername: CREATOR_USERNAME, storage: USE_PG ? 'postgres' : 'file', dbReady });
  });
}

module.exports = { registerAccountRoutes, _store: () => store, userForToken, findUser, saveStore, ensureReady, CREATOR_USERNAME, CREATOR_AMOUNT, normalizeCreatorAccount };
