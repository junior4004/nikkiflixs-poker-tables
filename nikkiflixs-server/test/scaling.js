'use strict';
// Auto-spawn scaling tests (Part 3). Run: node test/scaling.js
// Unit tests use isolated in-process RoomManager/BotManager/TableScaler.
// Integration tests run the real server in-process on an ephemeral port
// with DATA_DIR pointed at a temp dir (live accounts are never touched;
// DATABASE_URL is removed so no Postgres is contacted), plus one child
// process for lazy-boot + socket-cap behaviour.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { RoomManager } = require('../roomManager');
const { BotManager } = require('../bots');
const {
  TableScaler, FAMILIES, COLOURS, parseTableRef, validateBuyIn, PROMISE_SEAT,
} = require('../scaling');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' | ' + detail : ''));
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function makeScaler(opts = {}) {
  const rooms = new RoomManager();
  const bots = new BotManager(rooms, []);
  const scaler = new TableScaler(rooms, bots, { materializeBase: false, ...opts });
  return { rooms, bots, scaler };
}

// Route + seat a fake human exactly as server.js does (minus sockets).
function seatVia(ctx, ref, name, buyIn = 1000, wantSeat) {
  const r = ctx.scaler.resolveForJoin(ref);
  if (r.error) return { error: r.error };
  const token = ctx.rooms.newToken();
  const seat = ctx.bots.seatHuman(r.meta.id, token, name, buyIn, wantSeat);
  ctx.bots.reconcile(r.meta.id);
  return { meta: r.meta, seat, token, spawned: !!r.spawned };
}

function unitTests() {
  console.log('--- scaling unit tests ---');

  // U1: 24 families, 8 colours x 3 tiers, design blinds/buy-ins
  const tiers = { low: [1, 2, 200], mid: [25, 50, 5000], high: [100, 200, 20000] };
  let u1 = FAMILIES.length === 24 && new Set(FAMILIES.map(f => f.id)).size === 24;
  for (const c of COLOURS) for (const [t, [sb, bb, max]] of Object.entries(tiers)) {
    const f = FAMILIES.find(x => x.id === `${c}-${t}`);
    if (!f || f.smallBlind !== sb || f.bigBlind !== bb || f.maxBuyIn !== max || f.minBuyIn !== 1 || f.maxSeats !== 8) u1 = false;
  }
  check('U1 24 families (8 colours x low/mid/high) with design blinds/buy-ins', u1);

  // U2: reference parsing
  const p = (r) => { const x = parseTableRef(r); return x ? `${x.kind}:${x.family.id}${x.copyId ? ':' + x.copyId : ''}` : 'null'; };
  check('U2 parse colour/family/copy/legacy refs',
    p('blue') === 'colour:blue-low' && p('blue-mid') === 'family:blue-mid'
    && p('blue-mid-001') === 'copy:blue-mid:blue-mid-001'
    && p('red') === 'colour:red-low' && p('emerald') === 'legacy:emerald-legacy'
    && p('emerald-low') === 'family:emerald-low' && p('nope') === 'null' && p('blue-mid-000') === 'null',
    [p('blue'), p('emerald'), p('blue-mid-001')].join(' '));

  // U3: virtual window — 24 shown, nothing materialised, honest fields
  {
    const ctx = makeScaler();
    const list = ctx.scaler.listing();
    const bm = list.find(x => x.family === 'blue-mid');
    const fields = ['id', 'family', 'colour', 'stakesLabel', 'smallBlind', 'bigBlind',
      'minBuyIn', 'maxBuyIn', 'maxSeats', 'players', 'openSeats', 'shown'];
    check('U3 virtual 24-table window, lazy (0 copies), required fields',
      list.length === 24 && list.every(x => x.shown && !x.materialized && x.filled === 0)
      && ctx.scaler.copies.size === 0 && fields.every(k => k in bm)
      && bm.id === 'blue-mid-001' && bm.smallBlind === 25 && bm.bigBlind === 50,
      `shown=${list.length} copies=${ctx.scaler.copies.size}`);
  }

  // U4: first spectate materialises base copy; bots + Promise seat fill it
  {
    const ctx = makeScaler();
    const r = ctx.scaler.resolveForSpectate('blue');
    const eng = r.meta.room.engine;
    const names = [...eng.players.values()].map(x => x.name);
    const seat5 = eng.players.get(eng.seats[PROMISE_SEAT]);
    const item = ctx.scaler.listing().find(x => x.family === 'blue-low');
    check('U4 lazy materialise on spectate; bots fill, Promise seat 5 held by a bot, names unique',
      r.meta.id === 'blue-low-001' && ctx.bots.counts(r.meta.id).bots === 7
      && seat5 && ctx.bots.isBot(r.meta.id, seat5.token)
      && new Set(names).size === names.length && !names.some(n => /promise/i.test(n))
      && item.materialized && item.filled === 7 && item.openSeats === 1 && item.players.length === 7,
      `bots=${ctx.bots.counts(r.meta.id).bots} seat5=${seat5 && seat5.name}`);
    // bot tokens never exposed in listing or room state
    const blob = JSON.stringify(ctx.scaler.listing()) + JSON.stringify(eng.getState(null));
    const leaked = [...ctx.bots.tokensFor(r.meta.id)].some(t => blob.includes(t));
    check('U4b bot tokens never exposed in listing/state', !leaked);
  }

  // U5: Promise protection — never yields, chair cannot be taken, zero-coin rebuy in place
  {
    const ctx = makeScaler();
    const { meta } = seatVia(ctx, 'blue', 'First Human');
    const eng = meta.room.engine;
    const promiseToken = eng.seats[PROMISE_SEAT];
    let yieldOk = true;
    for (let i = 0; i < 5; i++) {
      const victim = ctx.bots.pickYieldCandidate(meta.id);
      if (victim === promiseToken) yieldOk = false;
    }
    const tap = seatVia(ctx, 'blue-low-001', 'Seat Five Tapper', 1000, PROMISE_SEAT);
    const pp = eng.players.get(promiseToken);
    pp.stack = 0; pp.sittingOut = true;
    ctx.bots.reconcile(meta.id);
    const after = eng.players.get(promiseToken);
    check('U5 Promise seat: never yields, tap on seat 5 seats elsewhere, zero-coin rebuys in place',
      yieldOk && tap.seat !== PROMISE_SEAT && eng.seats[PROMISE_SEAT] === promiseToken
      && after && after.stack === eng.startingStack && !after.sittingOut,
      `tapSeat=${tap.seat} promiseStack=${after && after.stack}`);
  }

  // U6: friend seat + spawn-on-human-fill (full = 7 humans, Promise holds seat 5)
  {
    const ctx = makeScaler();
    let last;
    for (let i = 0; i < 6; i++) last = seatVia(ctx, 'blue', 'Human ' + i);
    const eng = last.meta.room.engine;
    const physicalFree = eng.seats.filter(s => s === null).length;
    const c6 = ctx.bots.counts(last.meta.id);
    const seventh = seatVia(ctx, 'blue', 'Friend');
    const c7 = ctx.bots.counts(last.meta.id);
    const eighth = seatVia(ctx, 'blue', 'Next Player');
    const shown = ctx.scaler.listing().find(x => x.family === 'blue-low');
    check('U6 friend seat open at 6 humans; 7th fills copy; 8th auto-spawns blue-low-002',
      physicalFree === 1 && c6.humans === 6 && c6.bots === 1
      && seventh.meta.id === 'blue-low-001' && c7.humans === 7 && c7.bots === 1
      && eighth.meta.id === 'blue-low-002' && eighth.spawned && eighth.seat >= 0
      && shown.id === 'blue-low-002',
      `free@6=${physicalFree} shown=${shown.id}`);
  }

  // U7: prefer most-humans joinable copy; explicit full copy routes to sibling
  {
    const ctx = makeScaler();
    const seated = [];
    for (let i = 0; i < 8; i++) seated.push(seatVia(ctx, 'blue', 'H' + i));
    // free two seats on copy 001 (7->5 humans), copy 002 has 1 human
    const eng1 = ctx.scaler.copies.get('blue-low-001').room.engine;
    eng1.removePlayer(seated[0].token); eng1.removePlayer(seated[1].token);
    ctx.bots.reconcile('blue-low-001');
    const prefer = seatVia(ctx, 'blue', 'Consolidator');
    // refill 001 to full, then explicitly request the full copy id
    seatVia(ctx, 'blue-low-001', 'Refill');
    const explicit = seatVia(ctx, 'blue-low-001', 'Explicit Full Copy');
    check('U7 routing prefers most-humans joinable; full copy-id routes to open sibling',
      prefer.meta.id === 'blue-low-001' && explicit.meta.id === 'blue-low-002',
      `prefer=${prefer.meta.id} explicit=${explicit.meta.id}`);
  }

  // U8: family/copy/legacy routing + blinds actually used by engines
  {
    const ctx = makeScaler();
    const mid = seatVia(ctx, 'purple-mid', 'Mid Player');
    const high = seatVia(ctx, 'gold-high-001', 'High Player');
    const legacy = seatVia(ctx, 'emerald', 'Legacy Emerald');
    const emLow = seatVia(ctx, 'emerald-low', 'Emerald Low');
    const red = seatVia(ctx, 'red', 'Legacy Red');
    const e = (m) => m.meta.room.engine;
    check('U8 routing + engine blinds: mid 25/50, high 100/200, emerald legacy 2/5 preserved, emerald-low 1/2, red-low 1/2',
      mid.meta.id === 'purple-mid-001' && e(mid).smallBlind === 25 && e(mid).bigBlind === 50
      && high.meta.id === 'gold-high-001' && e(high).smallBlind === 100 && e(high).bigBlind === 200
      && e(high).startingStack === 20000
      && legacy.meta.id === 'emerald-legacy-001' && e(legacy).smallBlind === 2 && e(legacy).bigBlind === 5
      && emLow.meta.id === 'emerald-low-001' && e(emLow).smallBlind === 1 && e(emLow).bigBlind === 2
      && red.meta.id === 'red-low-001' && e(red).smallBlind === 1 && e(red).bigBlind === 2
      && red.meta.family.displayOpen === 2,
      `legacy=${legacy.meta.id} ${e(legacy).smallBlind}/${e(legacy).bigBlind}`);
  }

  // U9: buy-in validation (clone 1000 grandfathered at every tier)
  {
    const fam = (id) => FAMILIES.find(f => f.id === id);
    const v = (id, amt) => validateBuyIn(fam(id), amt);
    check('U9 buy-in: min 1, design max, clone 1000 accepted everywhere, over-max rejected',
      v('blue-low', 1).ok && v('blue-low', 200).ok && v('blue-low', 1000).ok
      && !v('blue-low', 1001).ok && !v('blue-low', 0).ok && !v('blue-low', -5).ok
      && !v('blue-low', 'abc').ok && v('blue-mid', 5000).ok && !v('blue-mid', 5001).ok
      && v('blue-high', 20000).ok && !v('blue-high', 20001).ok && v('blue-high', 1000).ok
      && v('blue-low', undefined).amount === 1000);
  }

  // U10: token finds actual copy; bot token flagged
  {
    const ctx = makeScaler();
    let eighth;
    for (let i = 0; i < 8; i++) eighth = seatVia(ctx, 'blue', 'T' + i);
    const found = ctx.scaler.findToken(eighth.token);
    const botTok = [...ctx.bots.tokensFor('blue-low-001')][0];
    const foundBot = ctx.scaler.findToken(botTok);
    check('U10 findToken resolves actual spawned copy; bot token flagged isBot',
      found && found.meta.id === 'blue-low-002' && !found.isBot
      && foundBot && foundBot.isBot === true);
  }

  // U11: continuous bot play, no humans, Promise stays
  {
    const ctx = makeScaler();
    const r = ctx.scaler.resolveForSpectate('turquoise-mid');
    const eng = r.meta.room.engine;
    const promiseToken = eng.seats[PROMISE_SEAT];
    let guard = 0;
    while (eng.handNumber < 3 && guard++ < 20000) {
      if (eng.state === 'waiting') { ctx.bots.reconcile(r.meta.id); eng.startHand(); continue; }
      if (!ctx.bots.tickTable(r.meta.id)) ctx.bots.reconcile(r.meta.id);
    }
    check('U11 continuous bot hands with no human seated; Promise still seated',
      eng.handNumber >= 3 && eng.seats[PROMISE_SEAT] === promiseToken
      && ctx.bots.counts(r.meta.id).humans === 0,
      `hands=${eng.handNumber} state=${eng.state}`);
  }

  // U12: zero-coin human removed between hands; Promise-named human rebought
  {
    const ctx = makeScaler();
    const a = seatVia(ctx, 'brown-low', 'Broke Human');
    const eng = a.meta.room.engine;
    const pa = eng.players.get(a.token);
    pa.stack = 0; pa.sittingOut = true;
    ctx.bots.reconcile(a.meta.id);
    const removed = !eng.players.has(a.token);
    const pr = seatVia(ctx, 'brown-low', 'Promise');
    const pp = eng.players.get(pr.token);
    pp.stack = 0; pp.sittingOut = true;
    ctx.bots.reconcile(pr.meta.id);
    const after = eng.players.get(pr.token);
    check('U12 zero-coin human out between hands; Promise-named human never leaves',
      removed && eng.state === 'waiting' && after && after.stack === eng.startingStack);
  }

  // U13: SIT IN waits out current hand; a bot vacates for the human
  {
    const ctx = makeScaler();
    const r = ctx.scaler.resolveForSpectate('black-low');
    const eng = r.meta.room.engine;
    eng.startHand();
    const botsBefore = ctx.bots.counts(r.meta.id).bots;
    const joiner = seatVia(ctx, 'black-low-001', 'Mid Hand Joiner');
    const jp = eng.players.get(joiner.token);
    const sittingOut = jp.sittingOut === true && jp.hole.length === 0;
    const botsAfter = ctx.bots.counts(r.meta.id).bots;
    // finish the hand with bot ticks; human is sitting out so never acts
    let guard = 0;
    while (eng.state !== 'waiting' && guard++ < 5000) ctx.bots.tickTable(r.meta.id);
    ctx.bots.reconcile(r.meta.id);
    eng.startHand();
    const dealtIn = jp.hole.length === 2 && !jp.sittingOut;
    check('U13 SIT IN waits out current hand, bot vacates, dealt in next hand',
      sittingOut && botsAfter === botsBefore - 1 && dealtIn,
      `bots ${botsBefore}->${botsAfter} hole=${jp.hole.length}`);
  }

  // U14: retirement of idle spawned copies; base remains; spectators block
  {
    const ctx = makeScaler({ retireGraceMs: 1000 });
    const seated = [];
    for (let i = 0; i < 8; i++) seated.push(seatVia(ctx, 'blue', 'R' + i));
    const eng2 = ctx.scaler.copies.get('blue-low-002').room.engine;
    eng2.removePlayer(seated[7].token);
    const t0 = Date.now();
    const first = ctx.scaler.retireIdle(t0, () => 0);
    const blocked = ctx.scaler.retireIdle(t0 + 5000, () => 1); // spectator present
    const rearmed = ctx.scaler.retireIdle(t0 + 6000, () => 0);
    const retired = ctx.scaler.retireIdle(t0 + 7001, () => 0);
    const shown = ctx.scaler.listing().find(x => x.family === 'blue-low');
    check('U14 spawned copy retires after grace with no humans/spectators; base remains',
      first.length === 0 && blocked.length === 0 && rearmed.length === 0
      && retired.join() === 'blue-low-002'
      && !ctx.rooms.getTable('blue-low-002') && !!ctx.rooms.getTable('blue-low-001')
      && shown.id === 'blue-low-003' && !shown.materialized,
      `retired=${retired} shown=${shown.id}`);
  }

  // U15: caps error cleanly (per-family and total)
  {
    const ctx = makeScaler({ maxCopiesPerFamily: 1 });
    for (let i = 0; i < 7; i++) seatVia(ctx, 'blue', 'C' + i);
    const over = seatVia(ctx, 'blue', 'One Too Many');
    const shown = ctx.scaler.listing().find(x => x.family === 'blue-low');
    const ctx2 = makeScaler({ maxCopiesTotal: 2 });
    ctx2.scaler.resolveForSpectate('blue');
    ctx2.scaler.resolveForSpectate('red');
    const third = ctx2.scaler.resolveForSpectate('gold');
    check('U15 caps: clean table-full/capacity error, listing shows full copy at capacity',
      over.error && over.error.code === 'table-full' && over.error.reason === 'capacity'
      && shown.id === 'blue-low-001' && shown.openSeats === 0
      && third.error && third.error.code === 'table-full');
  }

  // U16: synthetic routing — 70 fake humans spawn 10 copies of 7
  {
    const ctx = makeScaler();
    let ok = true;
    for (let i = 0; i < 70; i++) {
      const r = seatVia(ctx, 'blue-mid', 'Synthetic ' + i, 1000);
      if (r.error || r.seat < 0 || r.seat === PROMISE_SEAT) ok = false;
    }
    const copies = ctx.scaler.copiesOf('blue-mid');
    const humans = copies.map(m => ctx.bots.counts(m.id).humans);
    check('U16 synthetic: 70 humans -> 10 copies x 7 humans, sequential ids',
      ok && copies.length === 10 && humans.every(h => h === 7)
      && copies[0].id === 'blue-mid-001' && copies[9].id === 'blue-mid-010',
      `copies=${copies.length} humans=${humans.join(',')}`);
  }
}

async function childLazyAndSocketCap() {
  console.log('--- child process: lazy boot + socket cap ---');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-scaling-child-'));
  const env = {
    ...process.env, PORT: '39871', DATA_DIR: dataDir, BOT_TICK_MS: '1000',
    SCALING_MATERIALIZE_BASE: '0', MAX_SOCKETS: '1',
  };
  delete env.DATABASE_URL;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childLog = '';
  child.stdout.on('data', d => { childLog += d; });
  child.stderr.on('data', d => { childLog += d; });
  try {
    let tables = null;
    for (let i = 0; i < 50 && !tables; i++) {
      try {
        const res = await fetch('http://127.0.0.1:39871/api/tables');
        if (res.ok) tables = await res.json();
      } catch (e) { /* not up yet */ }
      if (!tables) await sleep(200);
    }
    check('C1 lazy boot: 24 shown, all virtual, nothing materialised',
      Array.isArray(tables) && tables.length === 24
      && tables.every(t => t.shown && !t.materialized && t.filled === 0),
      tables ? `shown=${tables.length}` : 'no response: ' + childLog.slice(-200));

    const { io } = require('socket.io-client');
    const s1 = io('http://127.0.0.1:39871');
    const spectating = await new Promise((resolve) => {
      s1.on('connect', () => s1.emit('spectate', { table: 'blue', v: 1 }));
      s1.on('spectating', resolve);
      setTimeout(() => resolve(null), 5000);
    });
    check('C2 first spectate materialises blue-low-001 and names actual copy',
      spectating && spectating.table === 'blue-low-001' && spectating.family === 'blue-low',
      spectating && spectating.table);

    const s2 = io('http://127.0.0.1:39871');
    const capped = await new Promise((resolve) => {
      s2.on('error', (e) => resolve(e.code));
      s2.on('disconnect', () => resolve('disconnected'));
      setTimeout(() => resolve(null), 5000);
    });
    check('C3 socket cap refuses cleanly (server-full)', capped === 'server-full' || capped === 'disconnected', String(capped));
    s1.disconnect(); s2.disconnect();
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function integrationTests() {
  console.log('--- integration: real server, ephemeral port, temp DATA_DIR ---');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-scaling-it-'));
  process.env.PORT = '0';
  process.env.DATA_DIR = dataDir;
  process.env.BOT_TICK_MS = '30';
  delete process.env.DATABASE_URL;
  delete process.env.SCALING_MATERIALIZE_BASE;
  const srv = require('../server');
  await new Promise((resolve) => {
    if (srv.server.listening) resolve();
    else srv.server.once('listening', resolve);
  });
  const port = srv.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const { io } = require('socket.io-client');

  const tablesRes = await fetch(base + '/api/tables', { headers: { Origin: 'https://nikkiflixs.com' } });
  const tables = await tablesRes.json();
  const redLow = tables.find(t => t.family === 'red-low');
  const emLow = tables.find(t => t.family === 'emerald-low');
  check('I1 GET /api/tables: 24 shown array, legacy fields + scaling fields, no legacy family, room CORS',
    tablesRes.headers.get('access-control-allow-origin') === '*'
    && Array.isArray(tables) && tables.length === 24 && tables.every(t => t.shown)
    && redLow.id === 'red-low-001' && redLow.displayOpen === 2 && redLow.filled === 6
    && emLow.smallBlind === 1 && emLow.bigBlind === 2
    && !tables.some(t => t.family === 'emerald-legacy')
    && tables.every(t => !('humans' in t) && !('bots' in t)),
    `red filled=${redLow.filled} open=${redLow.displayOpen}`);

  const meta = await (await fetch(base + '/api/scaling')).json();
  check('I2 GET /api/scaling: window/capacity metadata off the array endpoint',
    meta.families === 24 && meta.shown === 24 && meta.materializedCopies >= 25
    && meta.maxHumansPerCopy === 7 && meta.promiseSeat === PROMISE_SEAT && meta.maxSockets > 0,
    `copies=${meta.materializedCopies} cap=${meta.maxCopiesTotal}`);

  function connect() { return io(base, { transports: ['websocket'] }); }
  function emitWait(socket, emitEvent, payload, waitEvent, timeout = 6000) {
    return new Promise((resolve) => {
      const to = setTimeout(() => resolve(null), timeout);
      socket.once(waitEvent, (m) => { clearTimeout(to); resolve(m); });
      if (socket.connected) socket.emit(emitEvent, payload);
      else socket.once('connect', () => socket.emit(emitEvent, payload));
    });
  }

  // I3 colour-only join (exact-clone shape: table=colour, buyIn=1000)
  const sBlue = connect();
  const joinedBlue = await emitWait(sBlue, 'join',
    { table: 'blue', token: null, v: 1, name: 'Blue Clone', buyIn: 1000 }, 'joined');
  check('I3 colour-only join routes to blue-low-001, seat != Promise seat, stakes named',
    joinedBlue && joinedBlue.table === 'blue-low-001' && joinedBlue.family === 'blue-low'
    && joinedBlue.seat !== PROMISE_SEAT && joinedBlue.smallBlind === 1 && joinedBlue.bigBlind === 2,
    joinedBlue && `${joinedBlue.table} seat=${joinedBlue.seat}`);
  await sleep(250);
  const blueCounts = srv.bots.counts('blue-low-001');
  check('I3b bot vacates after human join (1 human, 6 bots incl. Promise)',
    blueCounts.humans === 1 && blueCounts.bots === 6,
    `humans=${blueCounts.humans} bots=${blueCounts.bots}`);

  // I4 family spectate
  const sSpec = connect();
  const spectating = await emitWait(sSpec, 'spectate', { table: 'purple-mid', v: 1 }, 'spectating');
  check('I4 family spectate names actual copy purple-mid-001',
    spectating && spectating.table === 'purple-mid-001' && spectating.stakesLabel === '$25/$50',
    spectating && spectating.table);
  sSpec.disconnect();

  // I5 copy-id join at high stakes with clone buy-in
  const sGold = connect();
  const joinedGold = await emitWait(sGold, 'join',
    { table: 'gold-high-001', token: null, v: 1, name: 'Gold High', buyIn: 1000 }, 'joined');
  check('I5 copy-id join gold-high-001, blinds 100/200, buyIn 1000 accepted',
    joinedGold && joinedGold.table === 'gold-high-001' && joinedGold.smallBlind === 100
    && joinedGold.bigBlind === 200 && joinedGold.buyIn === 1000);
  sGold.disconnect();

  // I6 bad buy-in rejected cleanly, no seat taken
  const sBad = connect();
  const badErr = await emitWait(sBad, 'join',
    { table: 'blue-low', token: null, v: 1, name: 'Too Rich', buyIn: 5000 }, 'error');
  check('I6 over-max buy-in rejected with bad-buy-in',
    badErr && badErr.code === 'bad-buy-in' && srv.bots.counts('blue-low-001').humans === 1,
    badErr && badErr.code);
  sBad.disconnect();

  // I7 legacy red/emerald still work, emerald stakes preserved
  const sEm = connect();
  const joinedEm = await emitWait(sEm, 'join',
    { table: 'emerald', token: null, v: 1, name: 'Legacy Em', buyIn: 1000 }, 'joined');
  const sRed = connect();
  const joinedRed = await emitWait(sRed, 'join',
    { table: 'red', token: null, v: 1, name: 'Legacy Red', buyIn: 1000 }, 'joined');
  check('I7 legacy emerald -> emerald-legacy-001 at 2/5; red -> red-low-001 at 1/2',
    joinedEm && joinedEm.table === 'emerald-legacy-001' && joinedEm.smallBlind === 2 && joinedEm.bigBlind === 5
    && joinedRed && joinedRed.table === 'red-low-001' && joinedRed.smallBlind === 1 && joinedRed.bigBlind === 2,
    `${joinedEm && joinedEm.table} ${joinedRed && joinedRed.table}`);
  sEm.disconnect(); sRed.disconnect();

  // I8 resume by token finds actual copy even when client sends another colour
  const blueToken = joinedBlue.token;
  const blueSeat = joinedBlue.seat;
  sBlue.disconnect();
  await sleep(200);
  const sResume = connect();
  const resumed = await emitWait(sResume, 'resume',
    { table: 'red', token: blueToken, v: 1 }, 'joined');
  check('I8 token resume lands on actual copy (blue-low-001) despite table=red',
    resumed && resumed.table === 'blue-low-001' && resumed.resumed === true && resumed.seat === blueSeat,
    resumed && `${resumed.table} seat=${resumed.seat}`);
  sResume.disconnect();

  // I9 voice relay operates on the actual copy
  const sA = connect(); const sB = connect();
  const jA = await emitWait(sA, 'join', { table: 'turquoise', token: null, v: 1, name: 'Voice A', buyIn: 1000 }, 'joined');
  const jB = await emitWait(sB, 'join', { table: 'turquoise-low-001', token: null, v: 1, name: 'Voice B', buyIn: 1000 }, 'joined');
  const voice = await new Promise((resolve) => {
    const to = setTimeout(() => resolve(null), 5000);
    sB.once('voice:offer', (m) => { clearTimeout(to); resolve(m); });
    sA.emit('voice:offer', { toSeat: jB.seat, sdp: { type: 'offer', sdp: 'test' } });
  });
  check('I9 voice relay reaches the other seat on the actual copy',
    jA && jB && jA.table === jB.table && voice && voice.fromSeat === jA.seat,
    `copy=${jA && jA.table} fromSeat=${voice && voice.fromSeat}`);
  sA.disconnect(); sB.disconnect();

  // I10 unknown table / future copy id rejected cleanly
  const sNo = connect();
  const noErr = await emitWait(sNo, 'join',
    { table: 'turquoise-low-099', token: null, v: 1, name: 'Future', buyIn: 1000 }, 'error');
  check('I10 unknown future copy id -> no-table', noErr && noErr.code === 'no-table', noErr && noErr.code);
  sNo.disconnect();

  fs.rmSync(dataDir, { recursive: true, force: true });
}

(async () => {
  try {
    unitTests();
    await childLazyAndSocketCap();
    await integrationTests();
  } catch (e) {
    console.error('FATAL', e);
    check('no fatal error', false, e.message);
  }
  const fails = results.filter(r => !r.ok);
  console.log(`\n==== ${results.length - fails.length}/${results.length} checks passed ====`);
  process.exit(fails.length ? 1 : 0);
})();
