'use strict';
/* Nikkiflixs friends — server-side friends, requests, table invites, chat.
   SERVER-FIRST LAW: nothing about a friend lives on a player's phone.
   Friends, requests, invites and messages are stored in the same accounts
   store (the one JSON doc under nf_kv key 'accounts' in Postgres, or
   data/accounts.json in the file fallback) — no new table, no migration.
   The store doc just gains two keys, created lazily on first use:
     store.friends        { [nameLower]: { friends, requestsIn, requestsOut,
                                          invitesOut, invitesIn } }
     store.friendsThreads { ["alice|bob"]: [{ from, text, t }] }  (pair key
                                          sorted alphabetically, one shared
                                          thread per pair)
     store.friendsRooms   { [ownerLower]: [{ from, text, t }] }  (Phase 2:
                                          one private chat room per player.
                                          Only the owner and the owner's
                                          friends may read or post; checked
                                          live on every request, so removing
                                          a friend revokes room access at
                                          once. Nothing is stored on a phone.)
   Auth is the accounts session token (Authorization: Bearer <token>), the
   same style as /api/me. A player can only see and change their OWN
   friends/requests/messages; every handler checks the session first and
   never leaks one player's data to another.

   Player IDs: there is no stored id on an account, so the ID is derived
   deterministically from the (lowercased) username — SHA-256, first 11
   decimal digits, formatted XXX-XXXX-XXXX. Stable for the life of the
   account, identical in file and Postgres modes, and searchable by ID
   because the server can derive any user's ID the same way.
   Avatars: accounts do not store an avatar, so the friends list returns a
   stable derived gallery number (1-8, 10-30 — avatar-09 does not exist in
   the gallery). The client turns a number into the gallery URL.
   Presence: `online` means seated at a table with a live socket right now
   (bots never have sockets, so bot names can never fake it). Spectators
   and lobby-only players read as offline — that is the honest limit of
   what the server knows here. Presence comes from a getPresence callback
   wired in server.js; without it every friend reads offline.

   OUT OF SCOPE (follow-ups, not built here):
   - The +2,000,000 invite bonus and levels (levels do not exist yet).
   - The table-invite SEAT HOLD: invite-to-table only RECORDS the invite.
     Actually holding a seat needs the bot reconciler to leave one seat
     open for the invited friend (with a timeout) and a client banner for
     the recipient to join from — see the report.
   - The table-invite incoming banner / join-from-invite client flow.

   Phase 2 additions (this copy, not deployed):
   - Private per-person chat rooms (GET /api/friends/room,
     POST /api/friends/room/message).
   - Message rate limiting: MSG_RATE_MAX messages per MSG_RATE_WINDOW_MS
     per account, shared across direct messages and room posts, in-memory
     only (a restart clears the counters; nothing persisted). Over the
     limit -> 429 { error, retryAfterSec } + Retry-After header. The
     counters are checked AFTER auth/friendship/validation, so rejected
     spam never burns a legitimate sender's allowance... and a spammer
     who is not your friend still gets 403, never a stored message.
   - invite-to-table now requires the target to actually be a friend
     (it previously recorded invites to any account).
   - /api/friends/list also returns `me` { username, avatar, id } so the
     client can show the player's real ID (it previously fell back to
     showing the username as the "ID").
*/
const crypto = require('crypto');
const { userForToken, findUser, saveStore, ensureReady, _store } = require('./accounts');

const MAX_TEXT = 500;
const MAX_THREAD = 200;
const MAX_ROOM = 200;
const MAX_INVITES = 50;
const MSG_RATE_MAX = 20;          // messages per window, per account
const MSG_RATE_WINDOW_MS = 60000; // 1 minute
const AVATAR_POOL = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30];

function lower(s) { return String(s || '').toLowerCase(); }

function digest(username) {
  return crypto.createHash('sha256').update(lower(username)).digest('hex');
}

/* Stable per-account player ID: XXX-XXXX-XXXX, derived from the username. */
function playerIdFor(username) {
  const h = digest(username);
  let digits = '';
  for (let i = 0; i < 11; i++) digits += String(parseInt(h[i], 16) % 10);
  return digits.slice(0, 3) + '-' + digits.slice(3, 7) + '-' + digits.slice(7, 11);
}

/* Stable per-account gallery avatar number (1-8, 10-30). */
function avatarFor(username) {
  const h = digest(username);
  return AVATAR_POOL[parseInt(h.slice(0, 8), 16) % AVATAR_POOL.length];
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

function friendsRoot() {
  const s = _store();
  if (!s.friends || typeof s.friends !== 'object' || Array.isArray(s.friends)) s.friends = {};
  return s.friends;
}

function threadsRoot() {
  const s = _store();
  if (!s.friendsThreads || typeof s.friendsThreads !== 'object' || Array.isArray(s.friendsThreads)) s.friendsThreads = {};
  return s.friendsThreads;
}

function roomsRoot() {
  const s = _store();
  if (!s.friendsRooms || typeof s.friendsRooms !== 'object' || Array.isArray(s.friendsRooms)) s.friendsRooms = {};
  return s.friendsRooms;
}

function recordFor(nameLower) {
  const root = friendsRoot();
  if (!root[nameLower] || typeof root[nameLower] !== 'object') {
    root[nameLower] = { friends: [], requestsIn: [], requestsOut: [], invitesOut: [], invitesIn: [] };
  }
  const r = root[nameLower];
  if (!Array.isArray(r.friends)) r.friends = [];
  if (!Array.isArray(r.requestsIn)) r.requestsIn = [];
  if (!Array.isArray(r.requestsOut)) r.requestsOut = [];
  if (!Array.isArray(r.invitesOut)) r.invitesOut = [];
  if (!Array.isArray(r.invitesIn)) r.invitesIn = [];
  return r;
}

function threadKey(aLower, bLower) {
  return [aLower, bLower].sort().join('|');
}

/* Resolve a target by username (case-insensitive) or by player ID
   (dashes optional). Returns the user record or null. */
function resolveUser(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const byName = findUser(raw);
  if (byName) return byName;
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length === 11) {
    const hit = _store().users.find((u) => playerIdFor(u.username).replace(/-/g, '') === digits);
    if (hit) return hit;
  }
  return null;
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function registerFriendRoutes(app, opts = {}) {
  const getPresence = typeof opts.getPresence === 'function' ? opts.getPresence : () => new Map();
  const rateMax = Number.isInteger(opts.msgRateMax) && opts.msgRateMax > 0 ? opts.msgRateMax : MSG_RATE_MAX;
  const rateWindowMs = Number.isInteger(opts.msgRateWindowMs) && opts.msgRateWindowMs > 0 ? opts.msgRateWindowMs : MSG_RATE_WINDOW_MS;

  // Per-account message timestamps (in-memory only). Pruned on each check
  // so the map cannot grow without bound for active senders; idle entries
  // are dropped when they next send or when the map gets large.
  const msgBuckets = new Map(); // nameLower -> [timestamps]
  function checkMsgRate(me, res) {
    const now = Date.now();
    let list = (msgBuckets.get(me.nameLower) || []).filter((t) => now - t < rateWindowMs);
    if (list.length >= rateMax) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + rateWindowMs - now) / 1000));
      msgBuckets.set(me.nameLower, list);
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: 'Slow down — too many messages. Try again in ' + retryAfterSec + 's.', retryAfterSec });
      return false;
    }
    list.push(now);
    msgBuckets.set(me.nameLower, list);
    if (msgBuckets.size > 5000) {
      for (const [k, v] of msgBuckets) {
        if (!v.length || now - v[v.length - 1] >= rateWindowMs) msgBuckets.delete(k);
      }
    }
    return true;
  }

  // A room is enterable only by its owner and the owner's current friends.
  function canEnterRoom(me, owner) {
    if (me.nameLower === owner.nameLower) return true;
    return recordFor(owner.nameLower).friends.includes(me.nameLower);
  }

  function presenceFor(nameLower) {
    try {
      const p = getPresence().get(nameLower);
      if (p && p.online) return { online: true, tableId: p.tableId || null };
    } catch (e) { /* presence is best-effort; a failure reads as offline */ }
    return { online: false, tableId: null };
  }

  function publicUser(u) {
    const p = presenceFor(u.nameLower);
    return { username: u.username, avatar: avatarFor(u.username), id: playerIdFor(u.username), online: p.online, tableId: p.tableId };
  }

  async function authed(req, res) {
    try { await ensureReady(); } catch (e) { res.status(503).json({ error: 'Accounts are waking up — try again in a few seconds.' }); return null; }
    const u = userForToken(bearer(req));
    if (!u) { res.status(401).json({ error: 'Not signed in.' }); return null; }
    return u;
  }

  function listFor(me) {
    const rec = recordFor(me.nameLower);
    const friends = rec.friends
      .map((n) => findUser(n))
      .filter(Boolean)
      .map((u) => publicUser(u))
      .sort((a, b) => a.username.localeCompare(b.username));
    const requestsIn = rec.requestsIn
      .map((n) => findUser(n))
      .filter(Boolean)
      .map((u) => ({ ...publicUser(u), from: u.username }));
    const requestsOut = rec.requestsOut
      .map((n) => findUser(n))
      .filter(Boolean)
      .map((u) => ({ ...publicUser(u), to: u.username }));
    return { me: publicUser(me), friends, requestsIn, requestsOut };
  }

  app.get('/api/friends/list', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    res.json(listFor(me));
  });

  app.get('/api/friends/search', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ users: [] });
    const qLower = q.toLowerCase();
    const qDigits = q.replace(/[^0-9]/g, '');
    const out = [];
    for (const u of _store().users) {
      if (u.nameLower === me.nameLower) continue;
      const byName = u.nameLower.includes(qLower) || u.username.toLowerCase().includes(qLower);
      const byId = qDigits.length === 11 && playerIdFor(u.username).replace(/-/g, '') === qDigits;
      if (byName || byId) out.push(publicUser(u));
      if (out.length >= 20) break;
    }
    res.json({ users: out });
  });

  app.post('/api/friends/request', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const toRaw = String((req.body || {}).to || '').trim();
    if (!toRaw) return res.status(400).json({ error: 'A player is required.' });
    const target = resolveUser(toRaw);
    if (!target) return res.status(404).json({ error: 'No such player.' });
    if (target.nameLower === me.nameLower) return res.status(400).json({ error: 'You cannot add yourself.' });
    const mine = recordFor(me.nameLower);
    const theirs = recordFor(target.nameLower);
    if (mine.friends.includes(target.nameLower)) return res.status(409).json({ error: 'Already friends.' });
    if (mine.requestsOut.includes(target.nameLower)) return res.status(409).json({ error: 'Request already sent.' });
    if (mine.requestsIn.includes(target.nameLower)) return res.status(409).json({ error: 'That player already requested you — accept their request instead.' });
    mine.requestsOut.push(target.nameLower);
    theirs.requestsIn.push(me.nameLower);
    saveStore();
    res.json({ ok: true });
  });

  app.post('/api/friends/accept', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const fromRaw = String((req.body || {}).from || '').trim();
    if (!fromRaw) return res.status(400).json({ error: 'A player is required.' });
    const from = resolveUser(fromRaw);
    if (!from) return res.status(404).json({ error: 'No such player.' });
    const mine = recordFor(me.nameLower);
    const theirs = recordFor(from.nameLower);
    if (!mine.requestsIn.includes(from.nameLower)) {
      return res.status(404).json({ error: 'No pending request from that player.' });
    }
    mine.requestsIn = mine.requestsIn.filter((n) => n !== from.nameLower);
    theirs.requestsOut = theirs.requestsOut.filter((n) => n !== me.nameLower);
    if (!mine.friends.includes(from.nameLower)) mine.friends.push(from.nameLower);
    if (!theirs.friends.includes(me.nameLower)) theirs.friends.push(me.nameLower);
    saveStore();
    res.json({ ok: true });
  });

  app.post('/api/friends/decline', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const fromRaw = String((req.body || {}).from || '').trim();
    if (!fromRaw) return res.status(400).json({ error: 'A player is required.' });
    const from = resolveUser(fromRaw);
    if (!from) return res.status(404).json({ error: 'No such player.' });
    const mine = recordFor(me.nameLower);
    const theirs = recordFor(from.nameLower);
    if (!mine.requestsIn.includes(from.nameLower)) {
      return res.status(404).json({ error: 'No pending request from that player.' });
    }
    mine.requestsIn = mine.requestsIn.filter((n) => n !== from.nameLower);
    theirs.requestsOut = theirs.requestsOut.filter((n) => n !== me.nameLower);
    saveStore();
    res.json({ ok: true });
  });

  app.post('/api/friends/remove', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const nameRaw = String((req.body || {}).username || '').trim();
    if (!nameRaw) return res.status(400).json({ error: 'A player is required.' });
    const target = resolveUser(nameRaw);
    if (!target) return res.status(404).json({ error: 'No such player.' });
    const mine = recordFor(me.nameLower);
    const theirs = recordFor(target.nameLower);
    if (!mine.friends.includes(target.nameLower)) {
      return res.status(404).json({ error: 'Not your friend.' });
    }
    mine.friends = mine.friends.filter((n) => n !== target.nameLower);
    theirs.friends = theirs.friends.filter((n) => n !== me.nameLower);
    saveStore();
    res.json({ ok: true });
  });

  app.post('/api/friends/invite-to-table', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const body = req.body || {};
    const nameRaw = String(body.username || '').trim();
    if (!nameRaw) return res.status(400).json({ error: 'A player is required.' });
    const target = resolveUser(nameRaw);
    if (!target) return res.status(404).json({ error: 'No such player.' });
    if (target.nameLower === me.nameLower) return res.status(400).json({ error: 'You cannot invite yourself.' });
    const tableId = String(body.tableId || '').trim();
    if (!tableId || tableId.length > 32) return res.status(400).json({ error: 'A table is required.' });
    const mine = recordFor(me.nameLower);
    if (!mine.friends.includes(target.nameLower)) {
      return res.status(403).json({ error: 'Only friends can be invited to your table.' });
    }
    const theirs = recordFor(target.nameLower);
    const now = new Date().toISOString();
    mine.invitesOut.push({ to: target.nameLower, tableId, createdAt: now });
    theirs.invitesIn.push({ from: me.nameLower, tableId, createdAt: now });
    if (mine.invitesOut.length > MAX_INVITES) mine.invitesOut = mine.invitesOut.slice(-MAX_INVITES);
    if (theirs.invitesIn.length > MAX_INVITES) theirs.invitesIn = theirs.invitesIn.slice(-MAX_INVITES);
    saveStore();
    res.json({ ok: true });
  });

  app.post('/api/friends/message', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const body = req.body || {};
    const toRaw = String(body.to || '').trim();
    if (!toRaw) return res.status(400).json({ error: 'A player is required.' });
    const target = resolveUser(toRaw);
    if (!target) return res.status(404).json({ error: 'No such player.' });
    if (target.nameLower === me.nameLower) return res.status(400).json({ error: 'You cannot message yourself.' });
    const text = String(body.text || '').trim();
    if (!text || text.length > MAX_TEXT) {
      return res.status(400).json({ error: 'Message must be 1 to 500 characters.' });
    }
    const mine = recordFor(me.nameLower);
    if (!mine.friends.includes(target.nameLower)) {
      return res.status(403).json({ error: 'Only friends can message each other.' });
    }
    if (!checkMsgRate(me, res)) return;
    const key = threadKey(me.nameLower, target.nameLower);
    const threads = threadsRoot();
    if (!Array.isArray(threads[key])) threads[key] = [];
    threads[key].push({ from: me.nameLower, text, t: new Date().toISOString() });
    if (threads[key].length > MAX_THREAD) threads[key] = threads[key].slice(-MAX_THREAD);
    saveStore();
    res.json({ ok: true });
  });

  app.get('/api/friends/messages', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const withRaw = String(req.query.with || '').trim();
    if (!withRaw) return res.status(400).json({ error: 'A player is required.' });
    const withUser = resolveUser(withRaw);
    if (!withUser) return res.status(404).json({ error: 'No such player.' });
    const mine = recordFor(me.nameLower);
    if (!mine.friends.includes(withUser.nameLower)) {
      return res.status(403).json({ error: 'Only friends can read each other’s messages.' });
    }
    const key = threadKey(me.nameLower, withUser.nameLower);
    const thread = threadsRoot()[key] || [];
    const messages = thread.map((m) => ({
      from: m.from === me.nameLower ? 'me' : withUser.username,
      text: m.text,
      t: fmtTime(m.t),
    }));
    res.json({ messages });
  });

  // ---- Private chat room: one per player, owner + owner's friends only ----
  // GET /api/friends/room            -> my own room
  // GET /api/friends/room?owner=bob  -> bob's room (403 unless bob's friend)
  app.get('/api/friends/room', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const ownerRaw = String(req.query.owner || '').trim();
    const owner = ownerRaw ? resolveUser(ownerRaw) : me;
    if (!owner) return res.status(404).json({ error: 'No such player.' });
    if (!canEnterRoom(me, owner)) {
      return res.status(403).json({ error: 'That room is private — only ' + owner.username + ' and their friends can see it.' });
    }
    const ownerRec = recordFor(owner.nameLower);
    const members = [owner, ...ownerRec.friends.map((n) => findUser(n)).filter(Boolean)]
      .map((u) => publicUser(u));
    const room = roomsRoot()[owner.nameLower] || [];
    const messages = room.map((m) => ({
      from: m.from === me.nameLower ? 'me' : ((findUser(m.from) || {}).username || m.from),
      text: m.text,
      t: fmtTime(m.t),
    }));
    res.json({ owner: publicUser(owner), members, messages });
  });

  // POST /api/friends/room/message { owner?, text } — owner omitted = my room.
  app.post('/api/friends/room/message', async (req, res) => {
    const me = await authed(req, res);
    if (!me) return;
    const body = req.body || {};
    const ownerRaw = String(body.owner || '').trim();
    const owner = ownerRaw ? resolveUser(ownerRaw) : me;
    if (!owner) return res.status(404).json({ error: 'No such player.' });
    const text = String(body.text || '').trim();
    if (!text || text.length > MAX_TEXT) {
      return res.status(400).json({ error: 'Message must be 1 to 500 characters.' });
    }
    if (!canEnterRoom(me, owner)) {
      return res.status(403).json({ error: 'That room is private — only ' + owner.username + ' and their friends can post in it.' });
    }
    if (!checkMsgRate(me, res)) return;
    const rooms = roomsRoot();
    if (!Array.isArray(rooms[owner.nameLower])) rooms[owner.nameLower] = [];
    rooms[owner.nameLower].push({ from: me.nameLower, text, t: new Date().toISOString() });
    if (rooms[owner.nameLower].length > MAX_ROOM) rooms[owner.nameLower] = rooms[owner.nameLower].slice(-MAX_ROOM);
    saveStore();
    res.json({ ok: true });
  });
}

module.exports = { registerFriendRoutes, playerIdFor, avatarFor };
