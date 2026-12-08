'use strict';
/* Nikkiflixs social — gifts / throwables / real player stats (Part 3).
   SERVER-FIRST, same law as friends.js: nothing lives on a phone. All state
   goes in the SAME accounts store document (nf_kv 'accounts' in Postgres,
   data/accounts.json in file mode) under one lazily-created key:

     store.social = {
       profiles: { [nameLower]: {
         username,                       // display name (account or bot name)
         gifts:      [{item, emoji, price, from, t}],   // newest last, cap 100
         wornGift:   {item, emoji, from, t} | null,     // latest gift = worn
         throwables: [{item, emoji, from, t}],          // newest last, cap 100
         stats: { hands, vpipHands, pfrHands, won, showdowns, showdownWon,
                  biggestPot, seeded }
       }},
       events: [{type, from, to, item, emoji, tableId, t}],  // cap 200, broadcast log
       recordedHands: ['tableId:hand', ...]                  // dedupe, cap 500
     }

   Money: gifts deduct the SENDER's account wallet.bankroll (the only
   server-side balance accounts.js has; table stack is engine state and is
   NOT touched — see NOTES.md gap). Insufficient bankroll = 402, no
   deduction, no record. Throwables are free (client lists no price).
   Prices below MUST match client.js GIFTS exactly.

   Auth: sender identity comes from the accounts session token
   (Authorization: Bearer <token>), never from the request body — same as
   friends.js. Profile/stats READS are public (that is what the player card
   shows other players) but never expose bankroll/passHash.
   Recipients must be a real account OR a known bot identity (BOT_NAMES);
   anything else is 404 so a typo/guest display name can't burn coins into
   a phantom profile.

   Stats: humans start at honest zeros and only move via recordHand().
   Bots get a deterministic seeded history per name (distinct, plausible
   VPIP/PFR/win%) on first sight, then recordHand() moves them for real —
   percentages are always derived from counters, never stored.
   recordHand() is the server-internal entry point server.js calls on
   handEnd (exact splice in NOTES.md). The HTTP twin
   POST /api/social/stats/hand is locked: internal key header
   (opts.internalKey / env SOCIAL_INTERNAL_KEY) or a creator session;
   with neither configured it is 403, so clients cannot fake stats.

   Dependencies are injectable for tests; in production they default to
   ./accounts and ./bots sitting next to this file in the server folder.
*/
const crypto = require('crypto');

let accounts = null;
try { accounts = require('./accounts'); } catch (e) { accounts = null; }
let defaultBotNames = [];
try { defaultBotNames = require('./bots').BOT_NAMES || []; } catch (e) { defaultBotNames = []; }

/* Must match master-clone client.js GIFTS (name -> price in GC). */
const GIFT_PRICES = {
  Beer: 50, Whiskey: 120, Rose: 80, Diamond: 1000,
  Crown: 2500, Ride: 5000, 'Top Hat': 300, Champagne: 750,
};
const GIFT_EMOJI = {
  Beer: '🍺', Whiskey: '🥃', Rose: '🌹', Diamond: '💎',
  Crown: '👑', Ride: '🚗', 'Top Hat': '🎩', Champagne: '🍾',
};
/* Must match client.js THROWABLES (free). Beer/Rose exist in both lists,
   so the client sends kind explicitly; without kind, gift wins. */
const THROWABLES = {
  Tomato: '🍅', Pie: '🥧', Poop: '💩', Fish: '🐟',
  Beer: '🍺', Rose: '🌹', Kiss: '💋', Confetti: '🎉',
};

const MAX_GIFTS = 100;
const MAX_THROWABLES = 100;
const MAX_EVENTS = 200;
const MAX_RECORDED_HANDS = 500;

function lower(s) { return String(s || '').trim().toLowerCase(); }

/* Deterministic 32-bit hash of a name (same family as friends.js digest). */
function hashName(name) {
  const h = crypto.createHash('sha256').update(lower(name)).digest();
  return h.readUInt32BE(0);
}
/* Small deterministic PRNG stream from a seed, so seeded bot stats are
   stable across restarts and distinct per name. */
function rngFrom(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Plausible seeded history for a bot identity: 900–7,500 hands, VPIP
   17–44%, PFR 55–85% of VPIP, pot-win 11–23% (8-handed), biggest pot
   scaled loosely with volume. Counters only; % derived in publicStats. */
function seededBotStats(name) {
  const rnd = rngFrom(hashName(name));
  const hands = 900 + Math.floor(rnd() * 6600);
  const vpipPct = 17 + rnd() * 27;
  const pfrPct = vpipPct * (0.55 + rnd() * 0.30);
  const winPct = 11 + rnd() * 12;
  const showdownPct = 18 + rnd() * 14; // of hands, reached showdown
  const showdowns = Math.round(hands * showdownPct / 100);
  return {
    hands,
    vpipHands: Math.round(hands * vpipPct / 100),
    pfrHands: Math.round(hands * pfrPct / 100),
    won: Math.round(hands * winPct / 100),
    showdowns,
    showdownWon: Math.round(showdowns * (0.42 + rnd() * 0.20)),
    biggestPot: 800 + Math.floor(rnd() * 24000),
    seeded: true,
  };
}
function zeroStats() {
  return { hands: 0, vpipHands: 0, pfrHands: 0, won: 0, showdowns: 0, showdownWon: 0, biggestPot: 0, seeded: false };
}

function pct(n, d) { return d > 0 ? Math.round((n / d) * 1000) / 10 : 0; }
function publicStats(s) {
  s = s || zeroStats();
  return {
    hands: s.hands, handsPlayed: s.hands,
    won: s.won, handsWon: s.won,
    winPct: pct(s.won, s.hands),
    vpip: pct(s.vpipHands, s.hands), vpipHands: s.vpipHands,
    pfr: pct(s.pfrHands, s.hands), pfrHands: s.pfrHands,
    showdowns: s.showdowns, showdownWon: s.showdownWon,
    showdownWinPct: pct(s.showdownWon, s.showdowns),
    biggestPot: s.biggestPot,
  };
}

/* ---- store plumbing (injectable; defaults = accounts.js) ---- */
function resolveDeps(opts) {
  opts = opts || {};
  const getStore = opts.getStore || opts._store ||
    (opts.store ? () => opts.store : null) ||
    (accounts && accounts._store) || null;
  if (!getStore) throw new Error('social.js: no store — pass opts.store/getStore or place beside accounts.js');
  return {
    getStore,
    saveStore: opts.saveStore || (accounts && accounts.saveStore) || (() => {}),
    findUser: opts.findUser || (accounts && accounts.findUser) ||
      ((name) => (getStore().users || []).find((u) => u.nameLower === lower(name)) || null),
    userForToken: opts.userForToken || (accounts && accounts.userForToken) || (() => null),
    ensureReady: opts.ensureReady || (accounts && accounts.ensureReady) || (() => Promise.resolve()),
    botNames: opts.botNames || defaultBotNames,
    getPresence: typeof opts.getPresence === 'function' ? opts.getPresence : () => new Map(),
    broadcast: typeof opts.broadcast === 'function' ? opts.broadcast : null,
    internalKey: opts.internalKey !== undefined ? opts.internalKey : (process.env.SOCIAL_INTERNAL_KEY || null),
  };
}

function socialRoot(deps) {
  const s = deps.getStore();
  if (!s.social || typeof s.social !== 'object' || Array.isArray(s.social)) s.social = {};
  if (!s.social.profiles || typeof s.social.profiles !== 'object') s.social.profiles = {};
  if (!Array.isArray(s.social.events)) s.social.events = [];
  if (!Array.isArray(s.social.recordedHands)) s.social.recordedHands = [];
  return s.social;
}
function isBotName(deps, name) {
  const n = lower(name);
  return deps.botNames.some((b) => lower(b) === n);
}
/* Get-or-create a profile. Bot identities seed on first sight; accounts
   start at zero. Returns null for a name that is neither (when
   opts.mustExist) so reads/writes can't invent people. */
function profileFor(deps, displayName, opts) {
  opts = opts || {};
  const key = lower(displayName);
  if (!key) return null;
  const root = socialRoot(deps);
  let p = root.profiles[key];
  if (!p) {
    const user = deps.findUser(displayName);
    const bot = !user && isBotName(deps, displayName);
    if (!user && !bot && opts.mustExist) return null;
    p = {
      username: user ? user.username : String(displayName).trim(),
      gifts: [], wornGift: null, throwables: [],
      stats: bot ? seededBotStats(displayName) : zeroStats(),
    };
    root.profiles[key] = p;
  }
  if (!Array.isArray(p.gifts)) p.gifts = [];
  if (!Array.isArray(p.throwables)) p.throwables = [];
  if (!p.stats || typeof p.stats !== 'object') p.stats = zeroStats();
  return p;
}
function publicProfile(deps, p) {
  let online = false, tableId = null;
  try {
    const pres = deps.getPresence().get(lower(p.username));
    if (pres && pres.online) { online = true; tableId = pres.tableId || null; }
  } catch (e) { /* presence is best-effort */ }
  return {
    username: p.username,
    online, tableId,
    wornGift: p.wornGift || null,
    gifts: p.gifts.slice(),
    giftCounts: p.gifts.reduce((acc, g) => { acc[g.item] = (acc[g.item] || 0) + 1; return acc; }, {}),
    throwables: p.throwables.slice(-20),
    stats: publicStats(p.stats),
  };
}
function ensureWallet(user) {
  if (!user.wallet || typeof user.wallet.bankroll !== 'number') {
    user.wallet = { bankroll: 0, popsTaunt: 0, popsMad: 0, diceSets: [], gifts: {} };
  }
  if (!user.wallet.gifts || typeof user.wallet.gifts !== 'object') user.wallet.gifts = {};
  return user.wallet;
}

/* ---- core operations (pure of HTTP; unit-tested directly too) ---- */
function sendGift(deps, sender, body) {
  body = body || {};
  const kind = body.kind === 'throwable' ? 'throwable'
    : body.kind === 'gift' ? 'gift'
    : (Object.prototype.hasOwnProperty.call(GIFT_PRICES, body.item) ? 'gift' : 'throwable');
  const item = String(body.item || '');
  const toName = String(body.toUsername || body.to || '').trim();
  if (!toName) return { status: 400, body: { error: 'A player is required.' } };
  if (lower(toName) === lower(sender.username)) {
    return { status: 400, body: { error: 'You cannot send that to yourself.' } };
  }
  let price = 0, emoji = null;
  if (kind === 'gift') {
    if (!Object.prototype.hasOwnProperty.call(GIFT_PRICES, item)) {
      return { status: 400, body: { error: 'Unknown gift.' } };
    }
    price = GIFT_PRICES[item]; emoji = GIFT_EMOJI[item];
  } else {
    if (!Object.prototype.hasOwnProperty.call(THROWABLES, item)) {
      return { status: 400, body: { error: 'Unknown throwable.' } };
    }
    emoji = THROWABLES[item];
  }
  const recipient = profileFor(deps, toName, { mustExist: true });
  if (!recipient) return { status: 404, body: { error: 'No such player.' } };

  const wallet = ensureWallet(sender);
  if (wallet.bankroll < price) {
    // 402 and NOTHING changes: no deduction, no gift, no event.
    return { status: 402, body: { error: 'Not enough coins for that gift.', price, bankroll: wallet.bankroll } };
  }
  wallet.bankroll -= price;

  const now = new Date().toISOString();
  const entry = { item, emoji, price, from: sender.username, t: now };
  if (kind === 'gift') {
    recipient.gifts.push(entry);
    if (recipient.gifts.length > MAX_GIFTS) recipient.gifts = recipient.gifts.slice(-MAX_GIFTS);
    recipient.wornGift = { item, emoji, from: sender.username, t: now };
    // Mirror into the legacy wallet.gifts counter when recipient is an account.
    const recipUser = deps.findUser(recipient.username);
    if (recipUser) {
      const rw = ensureWallet(recipUser);
      rw.gifts[item] = (rw.gifts[item] || 0) + 1;
    }
  } else {
    recipient.throwables.push(entry);
    if (recipient.throwables.length > MAX_THROWABLES) recipient.throwables = recipient.throwables.slice(-MAX_THROWABLES);
  }
  const tableId = typeof body.tableId === 'string' && body.tableId.length <= 32 ? body.tableId : null;
  const event = {
    type: kind === 'gift' ? 'social:gift' : 'social:throw',
    from: sender.username, to: recipient.username,
    item, emoji, price, tableId, t: now,
  };
  const root = socialRoot(deps);
  root.events.push(event);
  if (root.events.length > MAX_EVENTS) root.events = root.events.slice(-MAX_EVENTS);
  deps.saveStore();
  if (deps.broadcast) { try { deps.broadcast(event); } catch (e) { /* broadcast is best-effort */ } }
  return {
    status: 200,
    body: {
      ok: true, kind, item, emoji, price,
      bankroll: wallet.bankroll,
      to: recipient.username,
      wornGift: recipient.wornGift,
      broadcast: event, // broadcast-ready payload even when no socket layer is wired
    },
  };
}

/* Record one finished hand into stats. `store` may be the accounts store
   doc itself or a deps object (server.js passes nothing fancy — see
   recordHandResult / NOTES). participants: [{username|name, vpip, pfr,
   won, amount (pot won), showdown, showdownWon}]. Only dealt-in players
   belong in the list. Deduped by handKey (tableId:hand) when supplied. */
function recordHand(storeOrDeps, hand) {
  const deps = (storeOrDeps && typeof storeOrDeps.getStore === 'function')
    ? storeOrDeps
    : resolveDeps(storeOrDeps && storeOrDeps.users ? { store: storeOrDeps } : (storeOrDeps || {}));
  hand = hand || {};
  const root = socialRoot(deps);
  const handKey = hand.handKey || (hand.tableId != null && hand.hand != null ? hand.tableId + ':' + hand.hand : null);
  if (handKey) {
    if (root.recordedHands.includes(handKey)) return { ok: true, duplicate: true, recorded: 0 };
    root.recordedHands.push(handKey);
    if (root.recordedHands.length > MAX_RECORDED_HANDS) root.recordedHands = root.recordedHands.slice(-MAX_RECORDED_HANDS);
  }
  let recorded = 0;
  for (const part of hand.participants || []) {
    const name = part && (part.username || part.name);
    if (!name) continue;
    // mustExist=false: a dealt-in guest display name still gets real stats
    // under that name; bot names seed first, then move for real.
    const p = profileFor(deps, name);
    const s = p.stats;
    s.hands += 1;
    if (part.vpip) s.vpipHands += 1;
    if (part.pfr) s.pfrHands += 1;
    if (part.won) {
      s.won += 1;
      const amt = Math.floor(Number(part.amount) || 0);
      if (amt > s.biggestPot) s.biggestPot = amt;
    }
    if (part.showdown) s.showdowns += 1;
    if (part.showdownWon) s.showdownWon += 1;
    recorded += 1;
  }
  deps.saveStore();
  return { ok: true, duplicate: false, recorded };
}

/* Adapter for the engine's handEnd result (lastResult shape:
   {hand, board, winners:[{token,seat,name,amount,hand}],
    showdown:[{token,name,hole,handName}], wonByFold?}).
   The result alone has no VPIP/PFR/folded info, so server.js passes
   participants built from engine.players at drain time (NOTES splice);
   without them only winners/showdown names are recorded. */
function recordHandResult(storeOrDeps, tableId, result, participants) {
  if (!result) return { ok: false, recorded: 0 };
  const winners = new Map((result.winners || []).map((w) => [lower(w.name), w]));
  const showdownNames = new Set((result.showdown || []).map((s) => lower(s.name)));
  let parts = participants;
  if (!parts || !parts.length) {
    const names = new Set([...winners.keys(), ...showdownNames]);
    parts = [...names].map((n) => ({ name: n }));
  }
  parts = parts.map((p) => {
    const key = lower(p.username || p.name);
    const w = winners.get(key);
    return {
      ...p,
      won: p.won !== undefined ? p.won : !!w,
      amount: p.amount !== undefined ? p.amount : (w ? w.amount : 0),
      showdown: p.showdown !== undefined ? p.showdown : showdownNames.has(key),
      showdownWon: p.showdownWon !== undefined ? p.showdownWon : (!!w && showdownNames.has(key)),
    };
  });
  return recordHand(storeOrDeps, { tableId, hand: result.hand, participants: parts });
}

/* Build participants from a live engine at handEnd drain time. Exact
   VPIP/PFR when the engine carries p.vpip/p.pfr flags (6-line engine
   splice in NOTES.md); otherwise a documented approximation from
   betHand (voluntary money beyond the big blind). Dealt-in = 2 hole
   cards or money committed, and not sitting out. */
function participantsFromEngine(engine) {
  const out = [];
  if (!engine || !engine.players) return out;
  for (const p of engine.players.values()) {
    const dealt = (p.hole && p.hole.length === 2) || p.betHand > 0; // sittingOut is set for NEXT hand at showdown (busted players still played this one)
    if (!dealt) continue;
    out.push({
      name: p.name, seat: p.seat,
      vpip: p.vpip !== undefined ? !!p.vpip : p.betHand > engine.bigBlind,
      pfr: p.pfr !== undefined ? !!p.pfr : false,
    });
  }
  return out;
}

function bearer(req) {
  const h = (req.headers && req.headers.authorization) || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

function registerSocialRoutes(app, opts) {
  const deps = resolveDeps(opts);

  async function authed(req, res) {
    try { await deps.ensureReady(); } catch (e) {
      res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' });
      return null;
    }
    const u = deps.userForToken(bearer(req));
    if (!u) { res.status(401).json({ error: 'Not signed in.' }); return null; }
    return u;
  }
  async function ready(res) {
    try { await deps.ensureReady(); return true; } catch (e) {
      res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' });
      return false;
    }
  }

  // POST /api/social/gift {toUsername, item, kind?, tableId?}
  // kind 'gift' (priced, worn by recipient) or 'throwable' (free).
  app.post('/api/social/gift', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const r = sendGift(deps, me, req.body || {});
    res.status(r.status).json(r.body);
  });
  // Alias so throwables read naturally from the client.
  app.post('/api/social/throw', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const r = sendGift(deps, me, { ...(req.body || {}), kind: 'throwable' });
    res.status(r.status).json(r.body);
  });

  // GET /api/social/profile?username=  -> gifts + worn gift + stats
  app.get('/api/social/profile', async (req, res) => {
    if (!(await ready(res))) return;
    const name = String((req.query && req.query.username) || '').trim();
    if (!name) return res.status(400).json({ error: 'A player is required.' });
    const p = profileFor(deps, name, { mustExist: true });
    if (!p) return res.status(404).json({ error: 'No such player.' });
    deps.saveStore(); // persist a fresh bot seed
    res.json(publicProfile(deps, p));
  });

  // GET /api/social/stats?username=  -> stats only (player-card read)
  app.get('/api/social/stats', async (req, res) => {
    if (!(await ready(res))) return;
    const name = String((req.query && req.query.username) || '').trim();
    if (!name) return res.status(400).json({ error: 'A player is required.' });
    const p = profileFor(deps, name, { mustExist: true });
    if (!p) return res.status(404).json({ error: 'No such player.' });
    deps.saveStore();
    res.json({ username: p.username, wornGift: p.wornGift || null, stats: publicStats(p.stats) });
  });

  // POST /api/social/stats/hand — SERVER-INTERNAL ONLY.
  // {tableId, hand, participants:[...]} or {tableId, result, participants}.
  // Locked behind internal key / creator session; never client-writable.
  app.post('/api/social/stats/hand', async (req, res) => {
    if (!(await ready(res))) return;
    const key = req.headers && req.headers['x-internal-key'];
    const keyOk = deps.internalKey && key && String(key).length === String(deps.internalKey).length &&
      crypto.timingSafeEqual(Buffer.from(String(key)), Buffer.from(String(deps.internalKey)));
    let creatorOk = false;
    if (!keyOk) {
      const u = deps.userForToken(bearer(req));
      creatorOk = !!(u && u.role === 'creator');
    }
    if (!keyOk && !creatorOk) return res.status(403).json({ error: 'Server-internal only.' });
    const body = req.body || {};
    const r = body.result
      ? recordHandResult(deps, body.tableId, body.result, body.participants)
      : recordHand(deps, body);
    res.json(r);
  });

  return deps; // server.js keeps this for recordHandResult(deps, ...)
}

module.exports = {
  registerSocialRoutes,
  recordHand, recordHandResult, participantsFromEngine,
  sendGift, profileFor, publicStats, seededBotStats,
  GIFT_PRICES, GIFT_EMOJI, THROWABLES,
  _resolveDeps: resolveDeps,
};
