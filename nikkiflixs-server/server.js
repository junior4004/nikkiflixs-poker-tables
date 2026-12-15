'use strict';
// Nikkiflixs poker server — Phase 1.
// Express + Socket.IO, server-authoritative Texas Hold'em.
// Protocol v1. Clients that don't speak v1 get a "refresh" error.

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { RoomManager } = require('./roomManager');
const { BotManager } = require('./bots');
const accounts = require('./accounts');
const { registerAccountRoutes } = accounts;
const { registerPaymentRoutes } = require('./payments');
const { registerFriendRoutes } = require('./friends');
const { registerSocialRoutes, recordHandResult, participantsFromEngine } = require('./social');
const { registerHandLogRoutes } = require('./handlog');
const { TableScaler, FAMILIES, parseTableRef, validateBuyIn, CLONE_BUY_IN } = require('./scaling');

const PROTOCOL_V = 1;
const CREATOR_AMOUNT = accounts.CREATOR_AMOUNT || 8000000;
async function accountFromMsg(msg){ try{ await accounts.ensureReady(); }catch(e){ return null; } return msg && msg.accountToken ? accounts.userForToken(msg.accountToken) : null; }
function isCreatorAccount(u){ return !!u && u.nameLower===accounts.CREATOR_USERNAME; }
const PORT = process.env.PORT || 3000;
// ---- Pace: live play runs at the EXACT speed of the local tap-tested
// approved table (Jerry, 2026-12-06). Defaults below are the measured
// local-mode numbers (local-pace/RESULTS.md, approved red table):
//   shuffle 2050 + deal 145/card + 420 flight + 650 blinds + 1050 to
//   first turn (= 6345 eight-handed, scaled by dealt count);
//   bot think uniform 1300-3699, preceded by post-action dwell
//   fold 780 / call-raise 760 / check 420;
//   street close -> next first turn flop 3060, turn/river 2220 with
//   bets on the closed street, 650 less when nobody bet (collect is
//   280 instead of 930); result hold uncontested 12330 (11680
//   no-bets), showdown 7150 + closing-action dwell (7910 on a call
//   close, 6920 on an all-check river) — all measured final-action
//   to next-hand-start; human clock 30000, warning at 20000.
// Every value is env-overridable at boot. Legacy fixed pace (tests /
// rollback): setting BOT_TICK_MS without a think range selects the
// old fixed-tick behaviour (no dwell/pauses, single RESULT_HOLD_MS,
// 40s human clock), so the rollback is unchanged:
//   BOT_TICK_MS=800 RESULT_HOLD_MS=0 + restart.
const _paceMs = (name, dflt) => {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
};
const _paceSet = (name) => Number.isFinite(parseInt(process.env[name], 10));
const LEGACY_FIXED_PACE = _paceSet('BOT_TICK_MS')
  && !_paceSet('BOT_THINK_MIN_MS') && !_paceSet('BOT_THINK_MAX_MS');
// Bot think: uniform in [BOT_THINK_MIN_MS, BOT_THINK_MAX_MS) per
// decision (local: 1300 + floor(random*2400), same all action types).
// Fixed BOT_TICK_MS only in legacy mode / when the range is zeroed.
const BOT_TICK_MS = _paceMs('BOT_TICK_MS', 2500) || 2500;
const BOT_THINK_MIN_MS = _paceMs('BOT_THINK_MIN_MS', LEGACY_FIXED_PACE ? 0 : 1300);
const BOT_THINK_MAX_MS = _paceMs('BOT_THINK_MAX_MS', LEGACY_FIXED_PACE ? 0 : 3700);
function sampleBotThinkMs() {
  if (BOT_THINK_MAX_MS > BOT_THINK_MIN_MS) {
    return BOT_THINK_MIN_MS + Math.random() * (BOT_THINK_MAX_MS - BOT_THINK_MIN_MS);
  }
  return BOT_TICK_MS;
}
// Post-action dwell before the next turn's think/clock starts
// (local fold-to-muck / chip-travel / check beats).
const DWELL_MS = {
  fold: _paceMs('DWELL_FOLD_MS', LEGACY_FIXED_PACE ? 0 : 780),
  callRaise: _paceMs('DWELL_CALL_RAISE_MS', LEGACY_FIXED_PACE ? 0 : 760),
  check: _paceMs('DWELL_CHECK_MS', LEGACY_FIXED_PACE ? 0 : 420),
};
const dwellForAction = (action) => action === 'fold' ? DWELL_MS.fold
  : action === 'check' ? DWELL_MS.check
  : (action === 'call' || action === 'raise') ? DWELL_MS.callRaise : 0;
// Deal pause before the first turn: scaled by dealt count n,
// 2050 shuffle + ((2n-1)*145 + 420) deal + 650 blinds + 1050.
// DEAL_PAUSE_MS env pins a fixed value instead (0 disables).
const DEAL_PAUSE_FIXED_MS = _paceSet('DEAL_PAUSE_MS')
  ? _paceMs('DEAL_PAUSE_MS', 0) : null;
const dealPauseMs = (dealtCount) => {
  if (DEAL_PAUSE_FIXED_MS !== null) return DEAL_PAUSE_FIXED_MS;
  if (LEGACY_FIXED_PACE) return 0;
  const n = Math.max(2, dealtCount || 2);
  return 2050 + ((2 * n - 1) * 145 + 420) + 650 + 1050;
};
// Street pause: street-close -> next street first turn, BEFORE think
// and AFTER the closing action's dwell (added in syncTable). Values
// are the with-bets case; a street nobody bet on collects faster
// (280 vs 930), so COLLECT_NO_BETS_DELTA_MS comes off. The flop
// always has the blinds bet, so it never takes the delta in practice.
const STREET_PAUSE_MS = _paceMs('STREET_PAUSE_MS', 0);
const STREET_PAUSE_BY_STREET = {
  flop: _paceMs('FLOP_PAUSE_MS', _paceSet('STREET_PAUSE_MS') ? STREET_PAUSE_MS : (LEGACY_FIXED_PACE ? 0 : 3060)),
  turn: _paceMs('TURN_PAUSE_MS', _paceSet('STREET_PAUSE_MS') ? STREET_PAUSE_MS : (LEGACY_FIXED_PACE ? 0 : 2220)),
  river: _paceMs('RIVER_PAUSE_MS', _paceSet('STREET_PAUSE_MS') ? STREET_PAUSE_MS : (LEGACY_FIXED_PACE ? 0 : 2220)),
};
const COLLECT_NO_BETS_DELTA_MS = _paceMs('COLLECT_NO_BETS_DELTA_MS', LEGACY_FIXED_PACE ? 0 : 650);
// Result holds, anchored at handEnd (= the final action instant; the
// engine ends the hand synchronously) and enforced on EVERY start
// path via maybeStartHand — the old fixed 3s timer was always
// bypassed by the bot loop. Uncontested 12330 already includes the
// final fold's dwell + collect + 9100 hold + 900 gap. Showdown base
// 7150 = collect + 4700 hold + 900 gap; syncTable adds the closing
// action's dwell (7910 call-close) and any all-in runout street
// pauses. Both take the no-bets collect delta when the final street
// had no bets. RESULT_HOLD_MS env still sets both (legacy single
// value; 0 = rollback), split vars override it individually.
const RESULT_HOLD_MS = _paceSet('RESULT_HOLD_MS') ? _paceMs('RESULT_HOLD_MS', 0) : null;
const RESULT_HOLD_UNCONTESTED_MS = _paceMs('RESULT_HOLD_UNCONTESTED_MS',
  RESULT_HOLD_MS !== null ? RESULT_HOLD_MS : (LEGACY_FIXED_PACE ? 3500 : 12330));
const RESULT_HOLD_SHOWDOWN_MS = _paceMs('RESULT_HOLD_SHOWDOWN_MS',
  RESULT_HOLD_MS !== null ? RESULT_HOLD_MS : (LEGACY_FIXED_PACE ? 3500 : 7150));
// Human turn clock: local 30000 with warning at 20000 (warning is
// client-painted; exposed here/in health for the client to match).
// BEHAVIOUR CHANGE from the old server 40000 connected clock.
// Disconnected backstop unchanged at 6000 (no local equivalent).
const HUMAN_TURN_MS = _paceMs('HUMAN_TURN_MS', LEGACY_FIXED_PACE ? 40000 : 30000) || 30000;
const HUMAN_WARNING_MS = _paceMs('HUMAN_WARNING_MS', LEGACY_FIXED_PACE ? 0 : 20000);
const HUMAN_DISCONNECTED_MS = _paceMs('HUMAN_DISCONNECTED_MS', 6000) || 6000;
// Scheduler granularity: bot due-times are exact to within one wake
// (+0..step). 10ms in exact mode keeps that systematic lag negligible.
const PACE_SCHEDULER_MS = _paceMs('PACE_SCHEDULER_MS', LEGACY_FIXED_PACE ? 50 : 10) || 10;
const PACE = {
  mode: LEGACY_FIXED_PACE ? 'legacy-fixed' : 'exact-local',
  botTickMs: BOT_TICK_MS, botThinkMinMs: BOT_THINK_MIN_MS, botThinkMaxMs: BOT_THINK_MAX_MS,
  dwellMs: DWELL_MS,
  dealPauseMs: DEAL_PAUSE_FIXED_MS !== null ? DEAL_PAUSE_FIXED_MS
    : { scaledByDealtCount: true, shuffleMs: 2050, perCardMs: 145, flightMs: 420, blindsToFirstTurnMs: 1700, eightHandedMs: dealPauseMs(8), sixHandedMs: dealPauseMs(6) },
  streetPauseMs: STREET_PAUSE_BY_STREET,
  collectNoBetsDeltaMs: COLLECT_NO_BETS_DELTA_MS,
  resultHoldMs: RESULT_HOLD_MS,
  resultHoldUncontestedMs: RESULT_HOLD_UNCONTESTED_MS,
  resultHoldShowdownBaseMs: RESULT_HOLD_SHOWDOWN_MS,
  humanTurnMs: HUMAN_TURN_MS, humanWarningMs: HUMAN_WARNING_MS,
  humanDisconnectedMs: HUMAN_DISCONNECTED_MS,
  schedulerMs: PACE_SCHEDULER_MS,
};
// Scaling caps (configurable; clean errors at capacity, never a crash).
// LAUNCH defaults (Jerry authorized scaling 2026-12-06): 60 copies total,
// 15 per family, 500 sockets, base copies materialised — 60 x 7 = 420
// modelled human seats, sized for the free box. Env overrides:
// MAX_COPIES_TOTAL / MAX_COPIES_PER_FAMILY / MAX_SOCKETS /
// SCALING_MATERIALIZE_BASE. Raise only after a load test.
const MAX_SOCKETS = parseInt(process.env.MAX_SOCKETS || '500', 10);

const app = express();
app.use(express.json());
registerAccountRoutes(app);
registerPaymentRoutes(app); // wallet + PayPal verify (fail-closed without PAYPAL_SECRET)
registerHandLogRoutes(app);

// ---- table scaling: 24 colour/stakes families, auto-spawn copies ----
// Families/copies/routing live in scaling.js. Base copies materialise
// at boot (25 bot games incl. legacy Emerald) unless
// SCALING_MATERIALIZE_BASE=0, in which case they stay virtual until
// first spectate/join. Spawned copies are always lazy.
const rooms = new RoomManager();
const bots = new BotManager(rooms, []);
const scaler = new TableScaler(rooms, bots, {
  maxCopiesPerFamily: process.env.MAX_COPIES_PER_FAMILY,
  maxCopiesTotal: process.env.MAX_COPIES_TOTAL,
  retireGraceMs: process.env.SCALING_RETIRE_GRACE_MS,
  materializeBase: process.env.SCALING_MATERIALIZE_BASE !== '0',
});
scaler.ensureBaseCopies();
// Friends + private chat rooms (server-side only, Jerry 2026-12-07).
// Presence = seated with a live socket; lobby/spectators read offline.
function tablePresence() {
    const map = new Map();
    for (const [tableId, room] of rooms.tables) {
      rooms.eachSocket(room, (token) => {
        const p = room.engine.players.get(token);
        if (p && p.name) map.set(String(p.name).toLowerCase(), { online: true, tableId });
      });
    }
    return map;
}
registerFriendRoutes(app, { getPresence: tablePresence });
const socialDeps = registerSocialRoutes(app, {
  getPresence: tablePresence,
  broadcast: (ev) => { if (ev.tableId) io.to(ev.tableId).emit(ev.type, ev); },
});
// Back-compat export name: the 24 family definitions.
const TABLE_CONFIGS = FAMILIES;

// ---- health check (Render + uptime monitors) ----
app.get('/api/health', (req, res) => {
  res.json({ ok: true, v: PROTOCOL_V, tables: rooms.listTables(), scaling: scaler.meta(), pace: PACE, uptime: process.uptime() });
});

// ---- lobby data: the 24-table shown window (one copy per family).
// Plain array for back-compat; item fields keep the legacy shape
// (id/name/stakes/felt/maxSeats/filled/displayOpen/page/players) plus
// family/colour/stakesLabel/blinds/buy-in/openSeats/shown. Bot/human
// split is NEVER exposed. Window/capacity metadata lives on the
// separate /api/scaling endpoint so array consumers never break.
// Public lobby data is read cross-origin by the poker room page on
// nikkiflixs.com. Keep CORS scoped to these read-only endpoints; account
// and gameplay routes keep their existing behaviour.
app.use(['/api/tables', '/api/scaling'], (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});
app.get('/api/tables', (req, res) => {
  res.json(scaler.listing());
});
app.get('/api/scaling', (req, res) => {
  res.json({ ...scaler.meta(), maxSockets: MAX_SOCKETS });
});

// ---- static test client ----
app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// ---- Spectators: watch a table's game without taking a seat ----
const spectators = new Map(); // tableId -> Set(socketId)
function addSpectator(tableId, socketId) {
  if (!spectators.get(tableId)) spectators.set(tableId, new Set());
  spectators.get(tableId).add(socketId);
}
function removeSpectator(socketId) {
  for (const set of spectators.values()) set.delete(socketId);
}

// ---- Human turn backstop: the game NEVER stops on a human ----
// If a human hasn't acted when the timer fires: check when it's free,
// otherwise fold. Connected players get a generous clock; a disconnected
// player's hand is resolved quickly so the table keeps moving.
const humanTimers = new Map(); // token -> timeout id
function clearHumanTimer(token) {
  const t = humanTimers.get(token);
  if (t) { clearTimeout(t); humanTimers.delete(token); }
}
function armHumanTimer(tableId, token, delayMs = 0) {
  clearHumanTimer(token);
  const room = rooms.getTable(tableId);
  if (!room) return;
  // delayMs = deal/street pause + previous action's dwell still
  // running when the turn reached this human; the local clock only
  // starts once that beat has played, so it is added, not counted.
  const ms = Math.max(0, delayMs)
    + (room.sockets.has(token) ? HUMAN_TURN_MS : HUMAN_DISCONNECTED_MS);
  humanTimers.set(token, setTimeout(() => {
    humanTimers.delete(token);
    const r = rooms.getTable(tableId);
    if (!r || r.engine.actingToken !== token) return; // turn already resolved
    const legal = r.engine.legalActions(token);
    if (!legal.length) return;
    const action = legal.includes('check') ? 'check' : 'fold';
    if (r.engine.act(token, action).ok) syncTable(tableId);
  }, ms));
}

// Personalized state plus actual-copy identity (additive fields;
// old clients ignore them, new clients learn which copy they are on).
function statePayload(tableId, forToken) {
  const room = rooms.getTable(tableId);
  if (!room) return null;
  const st = room.engine.getState(forToken);
  if (room.scaling) Object.assign(st, scaler.describe(room.scaling));
  return st;
}

// broadcast a full personalized state to every attached socket at a table
function broadcastState(tableId) {
  const room = rooms.getTable(tableId);
  if (!room) return;
  rooms.eachSocket(room, (token, socketId) => {
    io.to(socketId).emit('room', statePayload(tableId, token));
  });
  // spectators watch the same game without taking a seat
  const specs = spectators.get(tableId);
  if (specs) {
    const st = statePayload(tableId, null);
    for (const socketId of specs) io.to(socketId).emit('room', st);
  }
}

// ---- Result hold + single hand-start gate ----
// resultHoldUntil: tableId -> epoch ms before which no new hand may start
// (set at handEnd). startTimers: tableId -> the ONE pending start timer.
// Every path that wants a hand started (syncTable, bot loop) goes through
// maybeStartHand, so the hold cannot be bypassed and timers never stack.
// A table with no finished hand yet (boot / first join) has no hold entry
// and starts immediately, exactly as the old bypass behaved for hand #1.
const resultHoldUntil = new Map();
const startTimers = new Map();
// Per-table bot pacing: nextBotAt = earliest epoch ms the acting bot
// may act (its turn start + sampled think time, after any deal/street
// pause); botPauseUntil = deal / street reveal pause end. The
// scheduler acts only when both have passed. Human turns are never
// delayed by these — the human turn timer is unchanged.
const nextBotAt = new Map();
const botPauseUntil = new Map();
// streetHadBet: tableId -> whether anyone has bet/called/raised on
// the current street (blinds count, so preflop is always true).
// Drives the no-bets collect delta on street/result pauses.
const streetHadBet = new Map();
function maybeStartHand(tableId) {
  const room = rooms.getTable(tableId);
  if (!room) { resultHoldUntil.delete(tableId); startTimers.delete(tableId); return; }
  const eng = room.engine;
  if (eng.state !== 'waiting' || !eng.canStartHand()) return;
  const wait = (resultHoldUntil.get(tableId) || 0) - Date.now();
  if (wait <= 0) {
    const t = startTimers.get(tableId);
    if (t) { clearTimeout(t); startTimers.delete(tableId); }
    if (eng.startHand()) syncTable(tableId);
  } else if (!startTimers.has(tableId)) {
    const t = setTimeout(() => { startTimers.delete(tableId); maybeStartHand(tableId); }, wait);
    if (t.unref) t.unref();
    startTimers.set(tableId, t);
  }
}

// ---- Showdown reveal + all-in runout drivers ----
// Reveal: 5s hidden timer per shower (engine deadline); expiry
// auto-shows. Runout: one board street per tick under the music.
const revealTimers = new Map();
const runoutTimers = new Map();
function armRevealRunout(tableId) {
  const room = rooms.getTable(tableId);
  if (!room) return;
  const eng = room.engine;
  const old = revealTimers.get(tableId);
  if (old) { clearTimeout(old); revealTimers.delete(tableId); }
  const deadline = eng.reveal ? eng.reveal.deadline
    : eng.pendingShow ? eng.pendingShow.deadline : 0;
  if (deadline) {
    const t = setTimeout(() => {
      revealTimers.delete(tableId);
      const r = rooms.getTable(tableId);
      if (r && r.engine.revealTimeout()) syncTable(tableId);
      else if (r) syncTable(tableId);
    }, Math.max(30, deadline - Date.now() + 30));
    if (t.unref) t.unref();
    revealTimers.set(tableId, t);
  }
  if (eng.runout && !runoutTimers.has(tableId)) {
    const t = setTimeout(() => {
      runoutTimers.delete(tableId);
      const r = rooms.getTable(tableId);
      if (r && r.engine.runout) { r.engine.nextStreet(); syncTable(tableId); }
    }, 1700);
    if (t.unref) t.unref();
    runoutTimers.set(tableId, t);
  }
}

// flush engine events as targeted/room broadcasts, then send fresh states
function syncTable(tableId) {
  const room = rooms.getTable(tableId);
  if (!room) return;
  // keep bot counts right on every join/leave/action (idempotent)
  bots.reconcile(tableId);
  const events = room.engine.drainEvents();
  // Within one drain, an action event precedes the turn/street/
  // handEnd it caused (engine is synchronous), so the closing
  // action's dwell and the street's bet state are known exactly.
  let lastAction = null;       // action type in this drain
  let streetInDrain = false;   // street dealt in this drain (dwell folded into its pause)
  let runoutPauseMs = 0;       // street pauses bundled into a showdown drain (all-in runout)
  for (const ev of events) {
    if (ev.type === 'action') {
      lastAction = ev.action;
      if (ev.action === 'call' || ev.action === 'raise') streetHadBet.set(tableId, true);
    }
    if (ev.type === 'handEnd') {
      if (room.sockets.size > 0) {
        try { recordHandResult(socialDeps, tableId, ev, participantsFromEngine(room.engine)); }
        catch (e) { console.error('social: recordHand failed:', e.message); }
      }
      const noBetsDelta = streetHadBet.get(tableId) ? 0 : COLLECT_NO_BETS_DELTA_MS;
      const isShowdown = Array.isArray(ev.showdown) && ev.showdown.length > 0;
      const holdMs = isShowdown
        ? RESULT_HOLD_SHOWDOWN_MS + dwellForAction(lastAction) + runoutPauseMs - noBetsDelta
        : RESULT_HOLD_UNCONTESTED_MS - noBetsDelta;
      resultHoldUntil.set(tableId, Date.now() + Math.max(0, holdMs));
    }
    if (ev.type === 'handStart') {
      streetHadBet.set(tableId, true); // blinds are bets
      const dealt = [...room.engine.players.values()].filter(p => p.hole && p.hole.length === 2).length;
      const pause = dealPauseMs(dealt);
      if (pause > 0) {
        // Deal first, then the first actor thinks / their clock runs
        // (turn event precedes handStart in the queue).
        const until = Date.now() + pause;
        botPauseUntil.set(tableId, until);
        nextBotAt.set(tableId, Math.max(nextBotAt.get(tableId) || 0, until + sampleBotThinkMs()));
        const acting = room.engine.actingToken;
        if (acting && !bots.isBot(tableId, acting)) armHumanTimer(tableId, acting, pause);
      }
    }
    if (ev.type === 'street') {
      const base = STREET_PAUSE_BY_STREET[ev.street] || 0;
      const pause = Math.max(0, base - (streetHadBet.get(tableId) ? 0 : COLLECT_NO_BETS_DELTA_MS));
      runoutPauseMs += pause;
      // Closing action's dwell plays first, then collect + reveal.
      botPauseUntil.set(tableId, Date.now() + dwellForAction(lastAction) + pause);
      streetHadBet.set(tableId, false);
      streetInDrain = true;
    }
    if (ev.type === 'turn' && ev.token) {
      const sid = room.sockets.get(ev.token);
      // Dwell of the previous action, unless a street pause in this
      // same drain already includes it (or no action caused this turn).
      const dwell = (lastAction && !streetInDrain) ? dwellForAction(lastAction) : 0;
      if (!bots.isBot(tableId, ev.token)) {
        // Human clock starts after pause + dwell (see armHumanTimer).
        const delay = Math.max(0, (botPauseUntil.get(tableId) || 0) - Date.now()) + dwell;
        armHumanTimer(tableId, ev.token, delay);
      } else {
        // Think starts when the turn starts, after any deal/street
        // pause still running and the previous action's dwell.
        const from = Math.max(Date.now(), botPauseUntil.get(tableId) || 0);
        nextBotAt.set(tableId, from + dwell + sampleBotThinkMs());
      }
      if (sid) io.to(sid).emit('yourTurn', { legal: ev.legal });
    }
    // handStart / handEnd / action / street go to everyone at the table
    io.to(tableId).emit(ev.type, ev);
  }
  broadcastState(tableId);
  armRevealRunout(tableId);
  // Bot shower thinks ~1.1s before show/muck (human gets the full 5s).
  if (room.engine.reveal) {
    const cur = room.engine.reveal.order[room.engine.reveal.idx];
    if (cur && bots.isBot(tableId, cur)) {
      nextBotAt.set(tableId, Math.max(nextBotAt.get(tableId) || 0, Date.now() + 1100));
    }
  }
  // auto-start next hand when waiting and enough players, after the
  // result hold (maybeStartHand enforces it; no stacked timers)
  maybeStartHand(tableId);
}

io.on('connection', (socket) => {
  let tableId = null; // ACTUAL copy id this socket is on (never a family/colour)
  let token = null;

  // Socket cap: clean refusal instead of resource exhaustion.
  if (MAX_SOCKETS > 0 && io.engine.clientsCount > MAX_SOCKETS) {
    socket.emit('error', { code: 'server-full', msg: 'Server is full right now. Try again in a moment.' });
    socket.disconnect(true);
    return;
  }

  const stale = (msg) => {
    if (msg.v === PROTOCOL_V) return false;
    socket.emit('error', { code: 'stale-client', msg: 'Please refresh — poker client out of date.' });
    return true;
  };
  // Move this socket's room membership to an actual copy.
  const enterCopy = (meta) => {
    if (tableId && tableId !== meta.id) socket.leave(tableId);
    removeSpectator(socket.id);
    tableId = meta.id;
    socket.join(tableId);
  };

  // Watch a table's live game without taking a seat. Accepts colour,
  // family, or copy id; replies 'spectating' naming the actual copy,
  // then the room state. A seated token spectating its own family is
  // routed to its actual copy.
  socket.on('spectate', (msg = {}) => {
    if (stale(msg)) return;
    let meta = null;
    const seated = msg.token ? scaler.findToken(msg.token) : null;
    const parsed = parseTableRef(msg.table);
    if (seated && !seated.isBot && parsed && seated.meta.family.id === parsed.family.id) {
      meta = seated.meta;
    } else {
      const r = scaler.resolveForSpectate(msg.table);
      if (r.error) { socket.emit('error', r.error); return; }
      meta = r.meta;
    }
    enterCopy(meta);
    token = null; // watching only; actions require a join
    addSpectator(tableId, socket.id);
    socket.emit('spectating', { ...scaler.describe(meta), requestedTable: msg.table || null });
    socket.emit('room', statePayload(tableId, null));
    syncTable(tableId); // reconcile bots / kick off a hand if idle
  });

  // Reconnect with the same token: the token finds the player's ACTUAL
  // copy even if the client sends a colour or family. Same seat, same
  // hand if still live. Bot tokens can never resume.
  socket.on('resume', async (msg = {}) => {
    if (stale(msg)) return;
    const seated = msg.token ? scaler.findToken(msg.token) : null;
    if (!seated || seated.isBot) {
      socket.emit('resumeFailed', { code: 'resume-failed' });
      return;
    }
    const parsedResume = parseTableRef(msg.table);
    if (parsedResume && seated.meta.family.id !== parsedResume.family.id) {
      socket.emit('resumeFailed', { code: 'resume-failed' }); return;
    }
    const meta = seated.meta;
    const account = await accountFromMsg(msg);
    const creator = isCreatorAccount(account);
    if (creator){ seated.player.name=account.username; seated.player.isCreator=true; seated.player.accountUsername=account.username; seated.player.stack=Math.max(seated.player.stack||0, CREATOR_AMOUNT); }
    enterCopy(meta);
    token = msg.token;
    rooms.attach(tableId, token, socket.id);
    socket.emit('joined', {
      token, ...scaler.describe(meta), resumed: true,
      seat: seated.player.seat, requestedTable: msg.table || null,
      role: creator?'creator':(account?'player':null), username: account?account.username:null, stack: seated.player.stack,
    });
    socket.emit('room', statePayload(tableId, token));
    broadcastState(tableId);
  });

  socket.on('join', async (msg = {}) => {
    // msg: { table, token, v, name, buyIn, seat, avatarKey }
    // table may be a colour ('blue'), family ('blue-mid'), copy id
    // ('blue-mid-001'), or legacy 'red'/'emerald'. The 'joined' reply
    // always names the ACTUAL copy seated.
    if (stale(msg)) return;
    const avatarKey = (typeof msg.avatarKey === 'string' && /^avatar-\d{1,2}$/.test(msg.avatarKey)) ? msg.avatarKey : '';
    const account = await accountFromMsg(msg);
    const creator = isCreatorAccount(account);
    const parsed = parseTableRef(msg.table);
    let joinToken = msg.token || null;
    let seated = joinToken ? scaler.findToken(joinToken) : null;
    if (seated && seated.isBot) { seated = null; joinToken = null; } // never seat as a bot

    // Already seated in the requested family (or no parseable table):
    // resume the actual copy; never create a second seat in a family.
    if (seated && (!parsed || seated.meta.family.id === parsed.family.id)) {
      const meta = seated.meta;
      if (avatarKey) seated.player.avatarKey = avatarKey;
      if (creator){ seated.player.name=account.username; seated.player.isCreator=true; seated.player.accountUsername=account.username; seated.player.stack=Math.max(seated.player.stack||0, CREATOR_AMOUNT); }
      enterCopy(meta);
      token = joinToken;
      rooms.attach(tableId, token, socket.id);
      socket.emit('joined', {
        token, ...scaler.describe(meta), resumed: true,
        seat: seated.player.seat, requestedTable: msg.table || null,
        role: creator?'creator':(account?'player':null), username: account?account.username:null, stack: seated.player.stack,
      });
      socket.emit('room', statePayload(tableId, token));
      broadcastState(tableId);
      syncTable(tableId);
      return;
    }
    if (!parsed) {
      socket.emit('error', { code: 'no-table', msg: 'Unknown table.' });
      return;
    }
    // Buy-in validated per family BEFORE any table switch, so a bad
    // buy-in never costs the player their current seat.
    const buy = creator ? { ok:true, amount: CREATOR_AMOUNT } : validateBuyIn(parsed.family, msg.buyIn);
    if (!buy.ok) { socket.emit('error', buy); return; }
    const r = scaler.resolveForJoin(msg.table);
    if (r.error) { socket.emit('error', r.error); return; }
    const meta = r.meta;

    // Switching families: leave the old copy cleanly (one seat total).
    if (seated) {
      const oldId = seated.meta.id;
      seated.meta.room.engine.removePlayer(joinToken);
      rooms.detachBySocket(socket.id);
      if (tableId === oldId) socket.leave(oldId);
      syncTable(oldId);
    }
    if (!joinToken) joinToken = rooms.newToken();
    // Seat the human; a bot yields if needed (never Promise's seat 5).
    // Mid-hand joiners sit out until the next deal (SIT IN waits out
    // the current hand) — engine.addPlayer enforces that.
    if (account) { // one seat total per account, every table
      for (const m of scaler.copies.values()) for (const [tok, pl] of [...m.room.engine.players]) {
        if (tok !== joinToken && pl.accountUsername === account.username) { m.room.engine.removePlayer(tok); syncTable(m.id); }
      }
    }
    const joinedSeat = bots.seatHuman(meta.id, joinToken, account ? account.username : (msg.name || 'Player'), buy.amount, msg.seat, avatarKey);
    if (joinedSeat < 0) {
      socket.emit('error', { code: 'table-full', msg: 'Table is full. Try another table.' });
      return;
    }
    { const p=meta.room.engine.players.get(joinToken); if(p&&account){p.accountUsername=account.username; if(creator)p.isCreator=true;} }
    enterCopy(meta);
    token = joinToken;
    rooms.attach(tableId, token, socket.id);
    socket.emit('joined', {
      token, ...scaler.describe(meta), seat: joinedSeat,
      buyIn: buy.amount, requestedTable: msg.table || null,
      role: creator?'creator':(account?'player':null), username: account?account.username:null, stack: buy.amount,
    });
    socket.emit('room', statePayload(tableId, token));
    broadcastState(tableId);
    syncTable(tableId);
  });

  socket.on('creatorReload', async (msg = {}) => {
    const r = tableId && rooms.getTable(tableId);
    const p = r && token && r.engine.players.get(token);
    const account = await accountFromMsg(msg);
    if (!p || !(p.isCreator || isCreatorAccount(account))) { socket.emit('error',{code:'creator-only',msg:'Creator only.'}); return; }
    p.isCreator=true; p.stack=(p.stack||0)+CREATOR_AMOUNT;
    socket.emit('creatorReloaded',{stack:p.stack,added:CREATOR_AMOUNT});
    syncTable(tableId);
  });
  // Broke human reloads to the starting stack, back in the next hand.
  socket.on('rebuy', () => {
    const r = tableId && rooms.getTable(tableId);
    const p = r && token && r.engine.players.get(token);
    if (!p) {
      socket.emit('error', { code: 'not-joined', msg: 'Join a table first.' });
      return;
    }
    if (p.stack > 0 && !p.isCreator) return;
    if (p.isCreator) { if(p.stack>=CREATOR_AMOUNT) return; p.stack=CREATOR_AMOUNT; }
    // Tier rebuy: startingStack is the family botStack = tier buy-in
    // (low 1000 / mid 5000 / high 20000). The old min(...,1000) cap
    // rebought mid/high players at the low-tier amount.
    else p.stack = r.engine.startingStack;
    p.sittingOut = r.engine.state !== 'waiting';
    syncTable(tableId);
  });

  const requireSeat = () => {
    if (!tableId || !token) {
      socket.emit('error', { code: 'not-joined', msg: 'Join a table first.' });
      return null;
    }
    return rooms.getTable(tableId);
  };

  socket.on('fold', () => { const r = requireSeat(); if (!r) return;
    clearHumanTimer(token);
    const res = r.engine.act(token, 'fold');
    if (!res.ok) socket.emit('error', { code: res.error, msg: 'Action rejected.' });
    syncTable(tableId);
  });
  socket.on('check', () => { const r = requireSeat(); if (!r) return;
    clearHumanTimer(token);
    const res = r.engine.act(token, 'check');
    if (!res.ok) socket.emit('error', { code: res.error, msg: 'Action rejected.' });
    syncTable(tableId);
  });
  socket.on('call', () => { const r = requireSeat(); if (!r) return;
    clearHumanTimer(token);
    const res = r.engine.act(token, 'call');
    if (!res.ok) socket.emit('error', { code: res.error, msg: 'Action rejected.' });
    syncTable(tableId);
  });
  socket.on('raise', (msg = {}) => { const r = requireSeat(); if (!r) return;
    clearHumanTimer(token);
    const res = r.engine.act(token, 'raise', msg.amount);
    if (!res.ok) socket.emit('error', { code: res.error, msg: 'Action rejected.', min: res.min });
    syncTable(tableId);
  });
  // ---- Showdown SHOW / MUCK (engine validates order + must-show) ----
  socket.on('show', () => { const r = requireSeat(); if (!r) return;
    const res = r.engine.revealAct(token, 'show');
    if (!res.ok) socket.emit('error', { code: res.error, msg: 'Show rejected.' });
    syncTable(tableId);
  });
  socket.on('muck', () => { const r = requireSeat(); if (!r) return;
    const res = r.engine.revealAct(token, 'muck');
    if (!res.ok) socket.emit('error', { code: res.error, msg: 'Muck rejected.' });
    syncTable(tableId);
  });
  // ---- Emotions: seated player taps a face, whole table sees it ----
  socket.on('emotion', (msg = {}) => {
    if (!tableId || !token) return;
    const room = rooms.getTable(tableId);
    const me = room && room.engine.players.get(token);
    if (!me) return;
    const kinds = ['laugh', 'angry', 'smile', 'sad', 'yawn', 'wow', 'awe'];
    if (!kinds.includes(msg.kind)) return;
    io.to(tableId).emit('emotion', { seat: me.seat, kind: msg.kind });
  });
  // ---- Throwables: relay + bots fire back (Jerry Dec14 21:52) ----
  socket.on('throwable', (msg = {}) => {
    if (!tableId || !token) return;
    const room = rooms.getTable(tableId);
    const me = room && room.engine.players.get(token);
    if (!me) return;
    const toSeat = msg.toSeat;
    if (!Number.isInteger(toSeat) || toSeat < 0 || toSeat >= room.engine.seats.length) return;
    if (toSeat === me.seat) return;
    const itemGlyph = (typeof msg.itemGlyph === 'string' && msg.itemGlyph.length <= 8
      && !/[<>&]/.test(msg.itemGlyph)) ? msg.itemGlyph : undefined;
    io.to(tableId).emit('throwable', { fromSeat: me.seat, toSeat, itemGlyph });
    const targetToken = room.engine.seats[toSeat];
    if (!targetToken || !bots.isBot(tableId, targetToken)) return;
    const tid = tableId, fromSeat = toSeat, heroSeat = me.seat;
    setTimeout(() => {
      const r2 = rooms.getTable(tid);
      if (!r2 || r2.engine.seats[fromSeat] !== targetToken) return;
      // Promise natural variation: sometimes laughs instead of firing back.
      if (fromSeat === 5 && Math.random() < 0.5) {
        io.to(tid).emit('emotion', { seat: fromSeat, kind: 'laugh' });
        return;
      }
      const items = ['tomato','grenade','mgun','pistol','sgun','pie'];
      io.to(tid).emit('throwable', { fromSeat, toSeat: heroSeat,
        item: items[Math.floor(Math.random()*items.length)], retaliation: true });
    }, 1300 + Math.random() * 900);
  });
  // ---- Flag: rides by the seat, whole table sees it, leaves with them ----
  socket.on('flag', (msg = {}) => {
    if (!tableId || !token) return;
    const room = rooms.getTable(tableId);
    const me = room && room.engine.players.get(token);
    if (!me) return;
    const glyph = typeof msg.glyph === 'string' ? msg.glyph : '';
    const cps = [...glyph].map(c => c.codePointAt(0));
    const valid = glyph === '' || (cps.length === 2
      && cps.every(cp => cp >= 0x1F1E6 && cp <= 0x1F1FF));
    if (!valid) return;
    me.flagGlyph = glyph;
    broadcastState(tableId);
  });
  // ---- Gift: relay only, no retaliation (a gift is not a throw) ----
  socket.on('gift', (msg = {}) => {
    if (!tableId || !token) return;
    const room = rooms.getTable(tableId);
    const me = room && room.engine.players.get(token);
    if (!me) return;
    const toSeat = msg.toSeat;
    if (!Number.isInteger(toSeat) || toSeat < 0 || toSeat >= room.engine.seats.length) return;
    if (toSeat === me.seat) return;
    const itemGlyph = (typeof msg.itemGlyph === 'string' && msg.itemGlyph.length <= 8
      && !/[<>&]/.test(msg.itemGlyph)) ? msg.itemGlyph : undefined;
    io.to(tableId).emit('gift', { fromSeat: me.seat, toSeat, itemGlyph });
  });
  // ---- Table voice relay (WebRTC signaling) ----
  // Session-authenticated by construction: the sender's identity comes
  // from THIS socket's join/resume (the tableId/token closure), never
  // from the message body, and the sender must actually hold a seat at
  // the table. Payloads go only to the socket holding the target seat
  // (bots / empty seats have no socket and are silently skipped).
  function relayVoice(kind, msg = {}) {
    if (!tableId || !token) return;
    const room = rooms.getTable(tableId);
    if (!room) return;
    const me = room.engine.players.get(token);
    if (!me) return;
    const toSeat = msg.toSeat;
    if (!Number.isInteger(toSeat) || toSeat < 0 || toSeat >= room.engine.seats.length) return;
    if (toSeat === me.seat) return;
    const targetToken = room.engine.seats[toSeat];
    if (!targetToken) return;
    const sid = room.sockets.get(targetToken);
    if (!sid) return;
    const out = { fromSeat: me.seat };
    if (kind === 'voice:candidate') out.candidate = msg.candidate;
    else out.sdp = msg.sdp;
    io.to(sid).emit(kind, out);
  }
  socket.on('voice:offer', (msg) => relayVoice('voice:offer', msg));
  socket.on('voice:answer', (msg) => relayVoice('voice:answer', msg));
  socket.on('voice:candidate', (msg) => relayVoice('voice:candidate', msg));

  socket.on('leave', () => {
    const r = tableId && rooms.getTable(tableId);
    if (r) { r.engine.removePlayer(token); rooms.detachBySocket(socket.id); syncTable(tableId); }
    if (tableId) socket.leave(tableId);
    clearHumanTimer(token);
    removeSpectator(socket.id);
    tableId = null; token = null;
  });

  socket.on('disconnect', () => {
    rooms.detachBySocket(socket.id);
    removeSpectator(socket.id);
    if (tableId) syncTable(tableId);
    tableId = null; token = null;
  });
});

// sweep disconnected players every 30s; retire idle spawned copies
setInterval(() => {
  rooms.sweep();
  const retired = scaler.retireIdle(Date.now(), (id) => {
    const set = spectators.get(id);
    return set ? set.size : 0;
  });
  for (const id of retired) {
    spectators.delete(id);
    resultHoldUntil.delete(id);
    nextBotAt.delete(id);
    botPauseUntil.delete(id);
    streetHadBet.delete(id);
    const t = startTimers.get(id);
    if (t) { clearTimeout(t); startTimers.delete(id); }
  }
}, 30000);

// Bot scheduler: wakes every PACE_SCHEDULER_MS and acts on each
// materialised copy whose per-table think/pause time has come due
// (one bot action per table per due time, sampled think between
// actions — tables no longer march in lockstep on one global tick).
// Also kicks off hands on bot-only copies, through the result-hold
// gate. Virtual copies cost nothing. A table whose turn belongs to a
// human is left alone (tickTable returns false; human timer unchanged)
// and rechecked next wake, so a bot acts promptly once its turn comes
// and its think time has elapsed.
setInterval(() => {
  const now = Date.now();
  for (const meta of [...scaler.copies.values()]) {
    const room = meta.room;
    if (room.engine.state === 'waiting') {
      if (room.engine.pendingShow && bots.tickTable(meta.id)) { syncTable(meta.id); continue; }
      // Kick off a hand on an idle bot-only copy — through the same
      // result-hold gate as syncTable. (This branch used to call
      // startHand() directly, dealing the next hand one tick after the
      // result and bypassing the result hold entirely.)
      if (room.engine.canStartHand()) maybeStartHand(meta.id);
      continue;
    }
    if (now < (nextBotAt.get(meta.id) || 0)) continue;
    if (now < (botPauseUntil.get(meta.id) || 0)) continue;
    if (bots.tickTable(meta.id)) syncTable(meta.id); // turn event sets next think
  }
}, PACE_SCHEDULER_MS);

// graceful shutdown (Render SIGTERM)
process.on('SIGTERM', () => {
  console.log('SIGTERM — draining...');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 25000).unref();
});

server.listen(PORT, () => {
  console.log(`Nikkiflixs poker server v${PROTOCOL_V} on :${PORT}`);
  console.log('Pace:', JSON.stringify(PACE));
  console.log('Tables:', rooms.listTables().map(t => t.id).join(', '));
});

module.exports = { app, io, server, rooms, syncTable, broadcastState, PROTOCOL_V, bots, scaler, TABLE_CONFIGS, FAMILIES, BOT_TICK_MS, RESULT_HOLD_MS, RESULT_HOLD_UNCONTESTED_MS, RESULT_HOLD_SHOWDOWN_MS, HUMAN_TURN_MS, HUMAN_WARNING_MS, PACE, sampleBotThinkMs, dealPauseMs, dwellForAction, maybeStartHand };
