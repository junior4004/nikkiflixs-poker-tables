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
const { registerAccountRoutes } = require('./accounts');
const { registerHandLogRoutes } = require('./handlog');

const PROTOCOL_V = 1;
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

const app = express();
app.use(express.json());
registerAccountRoutes(app);
registerHandLogRoutes(app);

// ---- table config (data-driven; adding a table = one entry here) ----
const TABLE_CONFIGS = [
  { id: 'emerald', name: 'Emerald Room', stakes: '$2/$5', felt: 'green',
    maxSeats: 8, displayOpen: 1, smallBlind: 2, bigBlind: 5,
    startingStack: 1000, page: '/emerald-node.html' },
  { id: 'red', name: 'Red Room', stakes: '$1/$2', felt: 'red',
    maxSeats: 8, displayOpen: 2, smallBlind: 1, bigBlind: 2,
    startingStack: 1000, page: '/red-node.html' },
];

// ---- health check (Render + uptime monitors) ----
app.get('/api/health', (req, res) => {
  res.json({ ok: true, v: PROTOCOL_V, tables: rooms.listTables(), pace: PACE, uptime: process.uptime() });
});

// ---- lobby data: live table status.
// Public-safe shape: names and counts only. Bot/human split is NEVER exposed.
app.get('/api/tables', (req, res) => {
  res.json(TABLE_CONFIGS.map(cfg => {
    const s = bots.summary(cfg.id);
    return {
      id: s.id, name: s.name, stakes: s.stakes, felt: s.felt,
      maxSeats: s.maxSeats, filled: s.filled, displayOpen: s.displayOpen,
      page: s.page, players: s.players,
    };
  }));
});

// ---- static test client ----
app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const rooms = new RoomManager();
for (const cfg of TABLE_CONFIGS) {
  rooms.createTable(cfg.id, {
    smallBlind: cfg.smallBlind,
    bigBlind: cfg.bigBlind,
    maxPlayers: cfg.maxSeats,
    startingStack: cfg.startingStack,
  });
}
// House bots: fill tables so they always look alive; yield seats to humans.
const bots = new BotManager(rooms, TABLE_CONFIGS);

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

// broadcast a full personalized state to every attached socket at a table
function broadcastState(tableId) {
  const room = rooms.getTable(tableId);
  if (!room) return;
  rooms.eachSocket(room, (token, socketId) => {
    io.to(socketId).emit('room', room.engine.getState(token));
  });
  // spectators watch the same game without taking a seat
  const specs = spectators.get(tableId);
  if (specs) {
    const st = room.engine.getState(null);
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
  // auto-start next hand when waiting and enough players, after the
  // result hold (maybeStartHand enforces it; no stacked timers)
  maybeStartHand(tableId);
}

io.on('connection', (socket) => {
  let tableId = null;
  let token = null;

  // Watch a table's live game without taking a seat. The game is already
  // going when the page opens; the player taps a chair to join it.
  socket.on('spectate', (msg = {}) => {
    if (msg.v !== PROTOCOL_V) {
      socket.emit('error', { code: 'stale-client', msg: 'Please refresh — poker client out of date.' });
      return;
    }
    const room = rooms.getTable(msg.table);
    if (!room) {
      socket.emit('error', { code: 'no-table', msg: 'Unknown table.' });
      return;
    }
    removeSpectator(socket.id);
    tableId = msg.table;
    addSpectator(tableId, socket.id);
    socket.join(tableId);
    socket.emit('room', room.engine.getState(null));
  });

  // Reconnect with the same token: same seat, same hand if still live.
  socket.on('resume', (msg = {}) => {
    if (msg.v !== PROTOCOL_V) {
      socket.emit('error', { code: 'stale-client', msg: 'Please refresh — poker client out of date.' });
      return;
    }
    const room = rooms.getTable(msg.table);
    const p = room && msg.token && room.engine.players.get(msg.token);
    if (!p) {
      socket.emit('resumeFailed', {});
      return;
    }
    removeSpectator(socket.id);
    tableId = msg.table;
    token = msg.token;
    rooms.attach(tableId, token, socket.id);
    socket.join(tableId);
    const rp = room.engine.players.get(token);
    socket.emit('joined', { token, table: tableId, resumed: true, seat: rp ? rp.seat : -1 });
    socket.emit('room', room.engine.getState(token));
    broadcastState(tableId);
  });

  socket.on('join', (msg = {}) => {
    // msg: { table, token, v, name, buyIn, seat, avatarKey }
    if (msg.v !== PROTOCOL_V) {
      socket.emit('error', { code: 'stale-client', msg: 'Please refresh — poker client out of date.' });
      return;
    }
    const room = rooms.getTable(msg.table);
    if (!room) {
      socket.emit('error', { code: 'no-table', msg: 'Unknown table.' });
      return;
    }
    removeSpectator(socket.id);
    tableId = msg.table;
    token = msg.token || rooms.newToken();

    const avatarKey = (typeof msg.avatarKey === 'string' && /^avatar-\d{1,2}$/.test(msg.avatarKey)) ? msg.avatarKey : '';
    const isNew = !room.engine.players.has(token);
    let joinedSeat = -1;
    if (isNew) {
      // Seat the human; if the table is physically full of bots, one bot
      // yields its seat first (everyone inside sees one leave, one arrive).
      // Genuinely full of humans -> clean table-full error.
      // A tapped chair (msg.seat) is honored when a bot holds it.
      // The seat seatHuman returns is AUTHORITATIVE — it is what 'joined'
      // reports back, never a second lookup that could disagree.
      joinedSeat = bots.seatHuman(tableId, token, msg.name || 'Player', msg.buyIn, msg.seat, avatarKey);
      if (joinedSeat < 0) {
        socket.emit('error', { code: 'table-full', msg: 'Table is full. Try another table.' });
        tableId = null; token = null;
        return;
      }
    } else {
      const jp0 = room.engine.players.get(token);
      joinedSeat = jp0 ? jp0.seat : -1;
      // A returning player may have picked a new avatar since first join.
      if (avatarKey && jp0) jp0.avatarKey = avatarKey;
    }
    rooms.attach(tableId, token, socket.id);
    socket.join(tableId);
    const jp = room.engine.players.get(token);
    socket.emit('joined', { token, table: tableId, seat: joinedSeat });
    // send this player their personalized state immediately
    socket.emit('room', room.engine.getState(token));
    // let everyone else know the lineup changed
    broadcastState(tableId);
    // maybe start a hand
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
    if (p.stack > 0) return;
    p.stack = r.engine.startingStack;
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

// sweep disconnected players every 30s
setInterval(() => rooms.sweep(), 30000);

// seat bots at boot so tables look alive from the first paint.
for (const cfg of TABLE_CONFIGS) bots.reconcile(cfg.id);
// Bot scheduler: wakes every PACE_SCHEDULER_MS and acts on each
// table whose per-table think/pause time has come due
// (one bot action per table per due time, sampled think between
// actions — tables no longer march in lockstep on one global tick).
// Also kicks off hands on bot-only tables, through the result-hold
// gate. Virtual copies cost nothing. A table whose turn belongs to a
// human is left alone (tickTable returns false; human timer unchanged)
// and rechecked next wake, so a bot acts promptly once its turn comes
// and its think time has elapsed.
setInterval(() => {
  const now = Date.now();
  for (const cfg of TABLE_CONFIGS) {
    const room = rooms.getTable(cfg.id);
    if (!room) continue;
    if (room.engine.state === 'waiting') {
      // Kick off a hand on an idle bot-only copy — through the same
      // result-hold gate as syncTable. (This branch used to call
      // startHand() directly, dealing the next hand one tick after the
      // result and bypassing the result hold entirely.)
      if (room.engine.canStartHand()) maybeStartHand(cfg.id);
      continue;
    }
    if (now < (nextBotAt.get(cfg.id) || 0)) continue;
    if (now < (botPauseUntil.get(cfg.id) || 0)) continue;
    if (bots.tickTable(cfg.id)) syncTable(cfg.id); // turn event sets next think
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

module.exports = { app, io, rooms, syncTable, broadcastState, PROTOCOL_V, bots, TABLE_CONFIGS, BOT_TICK_MS, RESULT_HOLD_MS, RESULT_HOLD_UNCONTESTED_MS, RESULT_HOLD_SHOWDOWN_MS, HUMAN_TURN_MS, HUMAN_WARNING_MS, PACE, sampleBotThinkMs, dealPauseMs, dwellForAction, maybeStartHand };
