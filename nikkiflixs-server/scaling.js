'use strict';
// Auto-spawn table scaling for Nikkiflixs (Part 3, local build).
//
// Model: 8 colours x 3 stakes tiers = 24 table FAMILIES. Each family has
// one or more identical COPIES (blue-mid-001, blue-mid-002, ...). The
// lobby window shows exactly one copy per family (24 max): the joinable
// copy with the most humans, or a virtual next copy when every live copy
// is full of humans. A new copy is materialised lazily — only when a
// spectate/join needs it or every existing copy is full of humans — so
// boot never creates thousands of bot games.
//
// "Full" is defined precisely: a copy seats at most MAX_HUMANS (7)
// humans. Seat 5 is Promise's seat (client PROMISE_SEAT=5): the bot
// seated there never yields and never leaves, so the 8th chair is hers
// and 7 humans fill every playable seat. Until then bots yield and one
// physical seat stays display-open for a friend (displayOpen semantics
// preserved from the original two-table server).
//
// Legacy routing: table=red -> red-low family (blinds were already 1/2).
// table=emerald -> the emerald-legacy family at the ORIGINAL 2/5 blinds,
// NOT emerald-low (1/2): existing Emerald players keep their stakes.
// emerald-low is reachable by its family/copy id. The legacy family is
// not part of the 24-table shown window.
//
// Buy-in: design range per tier (min 1; max 200 / 5,000 / 20,000), with
// one grandfather rule — the current exact-clone clients always send
// buyIn=1000, which exceeds the low tier's 200 max, so 1000 is accepted
// at every tier (effectiveMaxBuyIn = max(maxBuyIn, 1000)). Anything
// above the effective max, below 1, or non-numeric is rejected cleanly.
// Once clients send tier-appropriate buy-ins the grandfather can go.

const COLOURS = ['red', 'emerald', 'blue', 'purple', 'black', 'brown', 'turquoise', 'gold'];

const TIERS = {
  low:  { tier: 'low',  smallBlind: 1,   bigBlind: 2,   minBuyIn: 1, maxBuyIn: 200,   botStack: 1000 },
  mid:  { tier: 'mid',  smallBlind: 25,  bigBlind: 50,  minBuyIn: 1, maxBuyIn: 5000,  botStack: 5000 },
  high: { tier: 'high', smallBlind: 100, bigBlind: 200, minBuyIn: 1, maxBuyIn: 20000, botStack: 20000 },
};

const MAX_SEATS = 8;
const PROMISE_SEAT = 5;
const MAX_HUMANS = MAX_SEATS - 1; // seat 5 is Promise's; 7 playable chairs
const CLONE_BUY_IN = 1000;        // what exact-clone clients send today

function titleCase(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function makeFamily(colour, tierKey) {
  const t = TIERS[tierKey];
  return {
    id: `${colour}-${tierKey}`,
    colour,
    tier: tierKey,
    name: `${titleCase(colour)} ${titleCase(tierKey)}`,
    stakesLabel: `$${t.smallBlind}/$${t.bigBlind}`,
    smallBlind: t.smallBlind,
    bigBlind: t.bigBlind,
    minBuyIn: t.minBuyIn,
    maxBuyIn: t.maxBuyIn,
    effectiveMaxBuyIn: Math.max(t.maxBuyIn, CLONE_BUY_IN),
    botStack: t.botStack,
    maxSeats: MAX_SEATS,
    maxHumans: MAX_HUMANS,
    promiseSeat: PROMISE_SEAT,
    // Red kept 2 display-open seats on the legacy server; preserve it.
    displayOpen: colour === 'red' && tierKey === 'low' ? 2 : 1,
    felt: colour === 'emerald' ? 'green' : colour,
    // Only the red page path is known to exist on this server.
    page: colour === 'red' && tierKey === 'low' ? '/red-node.html' : null,
    legacy: false,
    shown: true,
  };
}

const FAMILIES = [];
for (const colour of COLOURS) {
  for (const tierKey of Object.keys(TIERS)) FAMILIES.push(makeFamily(colour, tierKey));
}

// Legacy Emerald: original 2/5 game, preserved as its own family so
// table=emerald never silently changes stakes. Not in the shown window.
const LEGACY_EMERALD = {
  id: 'emerald-legacy',
  colour: 'emerald',
  tier: 'legacy',
  name: 'Emerald Room',
  stakesLabel: '$2/$5',
  smallBlind: 2,
  bigBlind: 5,
  minBuyIn: 1,
  maxBuyIn: 200,
  effectiveMaxBuyIn: Math.max(200, CLONE_BUY_IN),
  botStack: 1000,
  maxSeats: MAX_SEATS,
  maxHumans: MAX_HUMANS,
  promiseSeat: PROMISE_SEAT,
  displayOpen: 1,
  felt: 'green',
  page: '/emerald-node.html',
  legacy: true,
  shown: false,
};

const ALL_FAMILIES = [...FAMILIES, LEGACY_EMERALD];
const FAMILY_BY_ID = new Map(ALL_FAMILIES.map(f => [f.id, f]));

// Colour-only refs map to that colour's low family, except emerald,
// which maps to the preserved 2/5 legacy family.
function colourOnlyFamily(colour) {
  if (colour === 'emerald') return LEGACY_EMERALD;
  return FAMILY_BY_ID.get(`${colour}-low`) || null;
}

function copyIdFor(familyId, seq) {
  return `${familyId}-${String(seq).padStart(3, '0')}`;
}

// Parse any client table reference:
//   'blue'          -> colour-only  -> blue-low family
//   'emerald'       -> legacy       -> emerald-legacy family (2/5)
//   'blue-mid'      -> family id
//   'blue-mid-001'  -> copy id (seq 1)
//   'emerald-legacy' / 'emerald-legacy-002' likewise
// Returns { kind, family, copyId?, seq? } or null when unknown.
function parseTableRef(ref) {
  if (typeof ref !== 'string') return null;
  const s = ref.trim().toLowerCase();
  if (!s) return null;
  if (COLOURS.includes(s)) {
    return { kind: s === 'emerald' ? 'legacy' : 'colour', family: colourOnlyFamily(s) };
  }
  const copyMatch = s.match(/^([a-z]+-(?:low|mid|high|legacy))-(\d{1,6})$/);
  if (copyMatch) {
    const family = FAMILY_BY_ID.get(copyMatch[1]);
    if (!family) return null;
    const seq = parseInt(copyMatch[2], 10);
    if (!Number.isInteger(seq) || seq < 1) return null;
    return { kind: 'copy', family, copyId: copyIdFor(family.id, seq), seq };
  }
  const family = FAMILY_BY_ID.get(s);
  if (family) return { kind: 'family', family };
  return null;
}

// Buy-in validation. undefined/null -> the clone default (1000).
// Returns { ok:true, amount } or { ok:false, code:'bad-buy-in', ... }.
function validateBuyIn(family, buyIn) {
  if (buyIn === undefined || buyIn === null) return { ok: true, amount: CLONE_BUY_IN };
  const n = Number(buyIn);
  if (!Number.isFinite(n)) {
    return { ok: false, code: 'bad-buy-in', msg: 'Buy-in must be a number.', minBuyIn: family.minBuyIn, maxBuyIn: family.effectiveMaxBuyIn };
  }
  const amount = Math.floor(n);
  if (amount < family.minBuyIn || amount > family.effectiveMaxBuyIn) {
    return {
      ok: false, code: 'bad-buy-in',
      msg: `Buy-in for ${family.name} (${family.stakesLabel}) must be ${family.minBuyIn}–${family.effectiveMaxBuyIn}.`,
      minBuyIn: family.minBuyIn, maxBuyIn: family.effectiveMaxBuyIn,
    };
  }
  return { ok: true, amount };
}

function intOpt(v, dflt) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : dflt;
}

class TableScaler {
  // rooms: RoomManager, bots: BotManager.
  // opts: { maxCopiesPerFamily, maxCopiesTotal, retireGraceMs, materializeBase }
  constructor(rooms, bots, opts = {}) {
    this.rooms = rooms;
    this.bots = bots;
    this.maxCopiesPerFamily = intOpt(opts.maxCopiesPerFamily, 15); // launch cap (env MAX_COPIES_PER_FAMILY)
    this.maxCopiesTotal = intOpt(opts.maxCopiesTotal, 60); // launch cap (env MAX_COPIES_TOTAL)
    this.retireGraceMs = intOpt(opts.retireGraceMs, 5 * 60 * 1000);
    this.materializeBase = opts.materializeBase !== false;
    this.copies = new Map(); // copyId -> meta
    this.nextSeq = new Map(); // familyId -> next seq to materialise (monotonic, never reused)
    for (const f of ALL_FAMILIES) this.nextSeq.set(f.id, 1);
  }

  family(id) { return FAMILY_BY_ID.get(id) || null; }

  copiesOf(familyId) {
    return [...this.copies.values()]
      .filter(m => m.family.id === familyId)
      .sort((a, b) => a.seq - b.seq);
  }

  humansOn(meta) { return this.bots.counts(meta.id).humans; }
  isJoinable(meta) { return this.humansOn(meta) < meta.family.maxHumans; }
  isFull(meta) { return !this.isJoinable(meta); }

  // Materialise one copy: engine + bot config + bots seated (incl.
  // Promise's seat-5 bot). Returns meta, or { error } at capacity.
  materialize(family, seq) {
    const useSeq = seq || this.nextSeq.get(family.id);
    const id = copyIdFor(family.id, useSeq);
    if (this.copies.has(id)) return this.copies.get(id);
    if (this.copiesOf(family.id).length >= this.maxCopiesPerFamily
        || this.copies.size >= this.maxCopiesTotal) {
      return { error: { code: 'table-full', reason: 'capacity', msg: 'All tables are full right now. Try again in a moment.' } };
    }
    const room = this.rooms.createTable(id, {
      smallBlind: family.smallBlind,
      bigBlind: family.bigBlind,
      maxPlayers: family.maxSeats,
      startingStack: family.botStack,
    });
    const meta = {
      id, seq: useSeq, family, room,
      base: useSeq === 1,
      createdAt: Date.now(),
      emptySince: null,
    };
    room.scaling = meta;
    this.copies.set(id, meta);
    if (useSeq >= this.nextSeq.get(family.id)) this.nextSeq.set(family.id, useSeq + 1);
    this.bots.registerConfig({
      id,
      name: family.name,
      stakes: family.stakesLabel,
      felt: family.felt,
      maxSeats: family.maxSeats,
      displayOpen: family.displayOpen,
      promiseSeat: family.promiseSeat,
      page: family.page || undefined,
    });
    this.bots.reconcile(id); // bots fill, Promise's seat-5 bot first
    return meta;
  }

  // Boot: materialise the 24 base copies + legacy Emerald so the lobby
  // window is alive (25 bot games, not thousands). With
  // materializeBase=false every base copy stays virtual until first
  // spectate/join; the listing still shows the 24-table window.
  ensureBaseCopies() {
    if (!this.materializeBase) return [];
    const made = [];
    for (const f of ALL_FAMILIES) {
      const m = this.materialize(f, 1);
      if (!m.error) made.push(m.id);
    }
    return made;
  }

  // Joinable copy with the most humans (consolidate players; emptier
  // spawned copies then retire). Tie: lowest seq (base first).
  bestJoinable(familyId) {
    let best = null;
    for (const m of this.copiesOf(familyId)) {
      if (!this.isJoinable(m)) continue;
      if (!best || this.humansOn(m) > this.humansOn(best)) best = m;
    }
    return best;
  }

  // Spectate target: the liveliest materialised copy, full or not.
  bestForSpectate(familyId) {
    let best = null;
    for (const m of this.copiesOf(familyId)) {
      if (!best || this.humansOn(m) > this.humansOn(best)) best = m;
    }
    return best;
  }

  // Resolve a join: existing joinable copy, else spawn the next copy.
  // An explicit copy id is honoured when that copy is joinable (or is
  // the virtual next copy); a full explicit copy routes to a sibling
  // open seat instead of rejecting — the joined reply names the actual
  // copy. A copy id beyond the next seq is unknown (no-table).
  resolveForJoin(ref) {
    const parsed = parseTableRef(ref);
    if (!parsed) return { error: { code: 'no-table', msg: 'Unknown table.' } };
    const { family } = parsed;
    if (parsed.kind === 'copy') {
      const existing = this.copies.get(parsed.copyId);
      if (existing) {
        if (this.isJoinable(existing)) return { meta: existing, parsed };
        // full: fall through to sibling/spawn routing below
      } else if (parsed.seq <= this.maxCopiesPerFamily /* explicit copy: materialise even after idle retirement (nextSeq never rewinds; retired -002 was dead forever) */) {
        const m = this.materialize(family, parsed.seq);
        return m.error ? { error: m.error, parsed } : { meta: m, parsed };
      } else {
        return { error: { code: 'no-table', msg: 'Unknown table.' }, parsed };
      }
    }
    const best = this.bestJoinable(family.id);
    if (best) return { meta: best, parsed };
    const spawned = this.materialize(family); // auto-spawn identical copy
    return spawned.error ? { error: spawned.error, parsed } : { meta: spawned, parsed, spawned: true };
  }

  // Resolve a spectate: exact copy when named; otherwise liveliest
  // copy; materialises the base copy on first ever visit.
  resolveForSpectate(ref) {
    const parsed = parseTableRef(ref);
    if (!parsed) return { error: { code: 'no-table', msg: 'Unknown table.' } };
    const { family } = parsed;
    if (parsed.kind === 'copy') {
      const existing = this.copies.get(parsed.copyId);
      if (existing) return { meta: existing, parsed };
      if (parsed.seq <= this.maxCopiesPerFamily /* explicit copy: materialise even after idle retirement (nextSeq never rewinds; retired -002 was dead forever) */) {
        const m = this.materialize(family, parsed.seq);
        return m.error ? { error: m.error, parsed } : { meta: m, parsed };
      }
      return { error: { code: 'no-table', msg: 'Unknown table.' }, parsed };
    }
    const best = this.bestForSpectate(family.id);
    if (best) return { meta: best, parsed };
    const m = this.materialize(family, 1);
    return m.error ? { error: m.error, parsed } : { meta: m, parsed };
  }

  // Find a token's actual seated copy across every materialised copy.
  // Bot tokens are reported as such so callers never seat/resume a bot.
  findToken(token) {
    if (!token) return null;
    for (const meta of this.copies.values()) {
      const p = meta.room.engine.players.get(token);
      if (p) return { meta, player: p, isBot: this.bots.isBot(meta.id, token) };
    }
    return null;
  }

  // One listing item for a family: shown copy (joinable, most humans),
  // else a virtual next copy when all live copies are full, else the
  // virtual base copy before first materialisation.
  listingItem(family) {
    const base = {
      family: family.id,
      colour: family.colour,
      tier: family.tier,
      name: family.name,
      stakes: family.stakesLabel, // legacy field name
      stakesLabel: family.stakesLabel,
      felt: family.felt,
      smallBlind: family.smallBlind,
      bigBlind: family.bigBlind,
      minBuyIn: family.minBuyIn,
      maxBuyIn: family.maxBuyIn,
      effectiveMaxBuyIn: family.effectiveMaxBuyIn,
      maxSeats: family.maxSeats,
      maxHumans: family.maxHumans,
      promiseSeat: family.promiseSeat,
      page: family.page,
      shown: true,
    };
    const joinable = this.bestJoinable(family.id);
    if (joinable) {
      const s = this.bots.summary(joinable.id);
      return {
        ...base,
        id: joinable.id,
        copySeq: joinable.seq,
        materialized: true,
        // players = seated names (legacy shape); playerCount = filled.
        // Bot/human split is never exposed; openSeats keeps the capped
        // displayOpen semantics so it cannot leak the human count.
        players: s.players,
        playerCount: s.filled,
        filled: s.filled,
        displayOpen: s.displayOpen,
        openSeats: s.displayOpen,
      };
    }
    const live = this.copiesOf(family.id);
    const seq = this.nextSeq.get(family.id);
    const atCapacity = live.length >= this.maxCopiesPerFamily || this.copies.size >= this.maxCopiesTotal;
    if (live.length && atCapacity) {
      // No spawn possible: show the fullest live copy honestly.
      const fullest = this.bestForSpectate(family.id);
      const s = this.bots.summary(fullest.id);
      return {
        ...base, id: fullest.id, copySeq: fullest.seq, materialized: true,
        players: s.players, playerCount: s.filled, filled: s.filled,
        displayOpen: 0, openSeats: 0,
      };
    }
    // Virtual copy: base before first visit, or next spawn when all
    // live copies are full of humans. Honest: nobody seated yet; the
    // bots (and Promise) seat the moment someone spectates/joins.
    return {
      ...base,
      id: copyIdFor(family.id, seq),
      copySeq: seq,
      materialized: false,
      players: [],
      playerCount: 0,
      filled: 0,
      displayOpen: family.displayOpen,
      openSeats: family.displayOpen,
    };
  }

  // The 24-table shown window (array; back-compatible item fields).
  listing() {
    return FAMILIES.map(f => this.listingItem(f));
  }

  // Capacity/window metadata for the separate /api/scaling endpoint,
  // so /api/tables stays a plain array for existing consumers.
  meta() {
    const materialized = this.copies.size;
    return {
      families: FAMILIES.length,
      shown: FAMILIES.length,
      legacyFamilies: [LEGACY_EMERALD.id],
      materializedCopies: materialized,
      maxCopiesPerFamily: this.maxCopiesPerFamily,
      maxCopiesTotal: this.maxCopiesTotal,
      maxSeatsPerCopy: MAX_SEATS,
      maxHumansPerCopy: MAX_HUMANS,
      promiseSeat: PROMISE_SEAT,
      humanSeatCapacity: this.maxCopiesTotal * MAX_HUMANS,
      retireGraceMs: this.retireGraceMs,
      materializeBase: this.materializeBase,
    };
  }

  // Retire spawned (non-base) copies with no humans and no spectators
  // for longer than the grace period. Base copies never retire, so the
  // shown window always has its base game. spectatorCount(id) -> n.
  // Returns retired copy ids. `now` injectable for tests.
  retireIdle(now = Date.now(), spectatorCount = () => 0) {
    const retired = [];
    for (const meta of [...this.copies.values()]) {
      if (meta.base) continue;
      const busy = this.humansOn(meta) > 0 || spectatorCount(meta.id) > 0;
      if (busy) { meta.emptySince = null; continue; }
      if (meta.emptySince === null) meta.emptySince = now;
      if (now - meta.emptySince >= this.retireGraceMs) {
        this.copies.delete(meta.id);
        this.bots.forgetTable(meta.id);
        this.rooms.removeTable(meta.id);
        retired.push(meta.id);
      }
    }
    return retired;
  }

  // Public description of an actual copy for joined/spectating replies.
  describe(meta) {
    const f = meta.family;
    return {
      table: meta.id,
      family: f.id,
      colour: f.colour,
      tier: f.tier,
      name: f.name,
      stakesLabel: f.stakesLabel,
      smallBlind: f.smallBlind,
      bigBlind: f.bigBlind,
      minBuyIn: f.minBuyIn,
      maxBuyIn: f.maxBuyIn,
      effectiveMaxBuyIn: f.effectiveMaxBuyIn,
      maxSeats: f.maxSeats,
      promiseSeat: f.promiseSeat,
    };
  }
}

module.exports = {
  TableScaler, COLOURS, TIERS, FAMILIES, LEGACY_EMERALD, ALL_FAMILIES,
  MAX_SEATS, PROMISE_SEAT, MAX_HUMANS, CLONE_BUY_IN,
  parseTableRef, validateBuyIn, copyIdFor, colourOnlyFamily,
};
