'use strict';
// PokerEngine: server-authoritative Texas Hold'em hand lifecycle.
// Blinds -> deal -> preflop -> flop -> turn -> river -> showdown -> payouts.
// The server owns the deck, bets, and RNG. Clients only send validated actions.

const { newDeck, shuffle, cardToString } = require('./deck');
const { evaluate7 } = require('./evaluator');

const STREETS = ['preflop', 'flop', 'turn', 'river', 'showdown'];

class PokerEngine {
  constructor(opts = {}) {
    this.smallBlind = opts.smallBlind || 1;
    this.bigBlind = opts.bigBlind || 2;
    this.maxPlayers = opts.maxPlayers || 9;
    this.minPlayers = 2;
    this.startingStack = opts.startingStack || 1000;

    this.players = new Map(); // token -> player object
    this.seats = new Array(this.maxPlayers).fill(null); // seat idx -> token
    this.dealerIndex = -1; // seat index of button; advances each hand
    this.handNumber = 0;

    this.state = 'waiting'; // waiting | preflop | flop | turn | river | showdown
    this.board = [];
    this.deck = [];
    this.pots = []; // [{ amount, eligible: [tokens] }] built at showdown
    this.potTotal = 0;

    this.sbSeat = -1; this.bbSeat = -1; // blind button seats this hand
    this.lastAggressor = null; // token of last bettor/raiser (BB preflop)
    this.reveal = null;        // showdown show/muck phase (see showdown())
    this.pendingShow = null;   // uncontested winner's optional SHOW window
    this.runout = false;       // all-in: board runs out one street at a time
    this.currentBet = 0; // highest bet this street
    this.lastRaiseSize = 0;
    this.toAct = []; // tokens in order
    this.actingToken = null;
    this.lastResult = null;

    this.events = []; // queued events for broadcast: { type, ... }
  }

  // ---------- player management ----------
  addPlayer(token, name, buyIn, wantSeat, avatarKey) {
    if (this.players.has(token)) return this.seats.indexOf(token);
    if (this.seats.every(s => s !== null)) return -1; // full
    // Honor a tapped chair when it's free; otherwise first free seat.
    let seat = -1;
    if (Number.isInteger(wantSeat) && wantSeat >= 0 && wantSeat < this.seats.length && this.seats[wantSeat] === null) {
      seat = wantSeat;
    } else {
      seat = this.seats.findIndex(s => s === null);
    }
    const stack = Math.max(0, buyIn || this.startingStack);
    this.players.set(token, {
      token,
      name: name || 'Player',
      avatarKey: (typeof avatarKey === 'string' && /^avatar-\d{1,2}$/.test(avatarKey)) ? avatarKey : '',
      seat,
      stack,
      hole: [],
      betStreet: 0,   // bet this street
      betHand: 0,      // total bet this hand
      folded: false,
      allIn: false,
      flagGlyph: '',
      actedStreet: false,     // has acted on the current street
      levelAtLastAction: 0,   // bet level after their last action
      raiseSizeAtLastAction: 0,
      lastAction: null, // {action, amount} this street, for the nameplate
      // Mid-hand joiners sit out until the next deal (standard poker room
      // behavior) — a player with no cards must never reach a showdown.
      sittingOut: stack <= 0 || this.state !== 'waiting',
    });
    this.seats[seat] = token;
    this.emit('playerJoin', { token, name, seat, stack });
    return seat;
  }

  removePlayer(token) {
    const p = this.players.get(token);
    if (!p) return;
    // If mid-hand and they have chips committed, their hand is folded.
    if (this.state !== 'waiting' && !p.folded) {
      p.folded = true;
      this.toAct = this.toAct.filter(t => t !== token);
    }
    if (this.state !== 'waiting' && p.betHand > 0) {
      (this.deadContributors = this.deadContributors || []).push({ token, betHand: p.betHand, folded: true, sittingOut: false });
    }
    this.seats[p.seat] = null;
    this.players.delete(token);
    if (this.reveal && this.reveal.order.includes(token)
        && !(token in this.reveal.decisions)) {
      // Leaver mid-reveal: first shower must show, later seats muck unseen.
      this.reveal.decisions[token] =
        this.reveal.order.indexOf(token) === 0 ? 'show' : 'muck';
      this.advanceReveal();
    }
    if (this.pendingShow && this.pendingShow.token === token) this.pendingShow = null;
    this.emit('playerLeave', { token });
    if (['preflop','flop','turn','river'].includes(this.state) && !this.reveal && !this.runout) this.checkStreetEnd();
  }

  activePlayers() {
    // seated, not sitting out, with chips or chips committed this hand
    return [...this.players.values()].filter(p => !p.sittingOut);
  }

  // seat-order list of tokens, starting after a given seat index (exclusive)
  orderedTokens(fromSeat) {
    const out = [];
    for (let i = 1; i <= this.maxPlayers; i++) {
      const s = (fromSeat + i) % this.maxPlayers;
      const t = this.seats[s];
      if (t && this.players.has(t)) out.push(t);
    }
    return out;
  }

  // ---------- hand lifecycle ----------
  canStartHand() {
    if (this.pendingShow && Date.now() >= this.pendingShow.deadline) this.pendingShow = null;
    if (this.pendingShow) return false; // SHOW window runs its full 5s
    return this.state === 'waiting' && !this.reveal
      && this.activePlayers().filter(p => p.stack > 0).length >= this.minPlayers;
  }

  startHand() {
    if (!this.canStartHand()) return false;
    this.handNumber++;
    this.board = [];
    this.deadContributors = [];
    this.pots = [];
    this.potTotal = 0;
    this.lastResult = null;
    this.reveal = null; this.pendingShow = null; this.runout = false;
    this.sbSeat = -1; this.bbSeat = -1; this.lastAggressor = null;

    // reset per-hand player state; funded players (including anyone who
    // joined mid-hand last round) are back in
    for (const p of this.players.values()) {
      p.hole = [];
      p.betStreet = 0;
      p.betHand = 0;
      p.vpip = false;
      p.pfr = false;
      p.folded = false;
      p.lastAction = null;
      p.actedStreet = false; p.levelAtLastAction = 0; p.raiseSizeAtLastAction = 0;
      p.allIn = p.stack <= 0;
      p.sittingOut = p.stack <= 0;
    }

    // advance button to next player with chips
    const candidates = this.activePlayers().filter(p => p.stack > 0);
    let idx = this.dealerIndex;
    for (let i = 0; i < this.maxPlayers; i++) {
      idx = (idx + 1) % this.maxPlayers;
      const t = this.seats[idx];
      if (t && candidates.some(p => p.token === t)) break;
    }
    this.dealerIndex = idx;

    this.deck = shuffle(newDeck());

    // deal 2 cards each, in seat order from button (sitting-out players skip)
    const order = this.orderedTokens(this.dealerIndex).filter(t => {
      const p = this.players.get(t);
      return p.stack > 0 && !p.sittingOut;
    });
    for (let r = 0; r < 2; r++) {
      for (const t of order) {
        const p = this.players.get(t);
        p.hole.push(this.deck.pop());
      }
    }

    // blinds
    const headsUp = order.length === 2;
    const sbToken = headsUp ? this.seats[this.dealerIndex] : order[0];
    const bbToken = headsUp ? order[0] : order[1];
    this.postBlind(sbToken, this.smallBlind);
    this.postBlind(bbToken, this.bigBlind);
    this.sbSeat = this.players.get(sbToken).seat;
    this.bbSeat = this.players.get(bbToken).seat;
    this.lastAggressor = bbToken; // BB is the aggressor until someone raises
    this.currentBet = this.bigBlind;
    this.lastRaiseSize = this.bigBlind;

    this.state = 'preflop';
    // preflop action starts left of BB
    const bbSeat = this.players.get(bbToken).seat;
    this.toAct = this.orderedTokens(bbSeat).filter(t => {
      const p = this.players.get(t);
      return p.stack > 0 && !p.allIn && !p.sittingOut;
    });
    this.advanceAction();
    this.emit('handStart', { hand: this.handNumber, dealer: this.dealerIndex });
    return true;
  }

  postBlind(token, amount) {
    const p = this.players.get(token);
    if (!p || p.stack <= 0) return;
    const a = Math.min(amount, p.stack);
    p.stack -= a;
    p.betStreet += a;
    p.betHand += a;
    this.potTotal += a;
    if (p.stack === 0) p.allIn = true;
  }

  // ---------- actions ----------
  legalActions(token) {
    if (this.state === 'waiting' || this.actingToken !== token) return [];
    const p = this.players.get(token);
    if (!p || p.folded || p.allIn || p.sittingOut) return [];
    const toCall = this.currentBet - p.betStreet;
    const acts = ['fold'];
    if (toCall === 0) acts.push('check');
    if (toCall > 0 && p.stack > 0) acts.push('call');
    // Can raise with more than the call amount — unless betting was not
    // reopened for them: a player who already acted this street may only
    // call/fold an incomplete (short all-in) raise, until the total raise
    // since their last action reaches a full raise size.
    if (p.stack > toCall && this.canRaise(p)) acts.push('raise');
    return acts;
  }

  canRaise(p) {
    if (!p.actedStreet) return true;
    return (this.currentBet - p.levelAtLastAction) >= Math.max(1, p.raiseSizeAtLastAction);
  }

  minRaiseTo(token) {
    const p = this.players.get(token);
    const toCall = this.currentBet - p.betStreet;
    return this.currentBet + Math.max(this.lastRaiseSize, this.bigBlind) > p.betStreet + p.stack
      ? p.betStreet + p.stack // all-in is the max
      : this.currentBet + Math.max(this.lastRaiseSize, this.bigBlind);
  }

  maxRaiseTo(token) {
    const p = this.players.get(token);
    return p.betStreet + p.stack; // all-in
  }

  act(token, action, amount = 0) {
    // Server-side validation: every action is checked. Client is never trusted.
    if (this.state === 'waiting' || this.reveal) return { ok: false, error: 'no-hand' };
    if (this.actingToken !== token) return { ok: false, error: 'not-your-turn' };
    const p = this.players.get(token);
    if (!p || p.folded || p.allIn) return { ok: false, error: 'not-active' };

    const legal = this.legalActions(token);
    if (!legal.includes(action)) return { ok: false, error: 'illegal-action' };

    const toCall = this.currentBet - p.betStreet;
    const markActed = () => {
      p.actedStreet = true;
      p.levelAtLastAction = Math.max(this.currentBet, p.betStreet);
      p.raiseSizeAtLastAction = Math.max(this.lastRaiseSize, this.bigBlind);
    };

    if (action === 'fold') {
      p.folded = true;
      p.lastAction = { action: 'fold', amount: 0 };
      this.emit('action', { token, action: 'fold' });
    } else if (action === 'check') {
      p.lastAction = { action: 'check', amount: 0 };
      this.emit('action', { token, action: 'check' });
    } else if (action === 'call') {
      const a = Math.min(toCall, p.stack);
      p.stack -= a; p.betStreet += a; p.betHand += a; this.potTotal += a;
      if (p.stack === 0) p.allIn = true;
      if (this.state === 'preflop') p.vpip = true;
      p.lastAction = { action: 'call', amount: a };
      this.emit('action', { token, action: 'call', amount: a });
    } else if (action === 'raise') {
      const minTo = this.minRaiseTo(token);
      const maxTo = this.maxRaiseTo(token);
      const target = Math.max(0, amount | 0);
      if (target < minTo && target < maxTo) return { ok: false, error: 'raise-too-small', min: minTo };
      const clamped = Math.min(target, maxTo);
      if (this.state === 'preflop') { p.vpip = true; p.pfr = true; }
      const add = clamped - p.betStreet;
      const raiseSize = clamped - this.currentBet;
      p.stack -= add; p.betStreet = clamped; p.betHand += add; this.potTotal += add;
      if (p.stack === 0) p.allIn = true;
      if (clamped > this.currentBet) {
        // ANY increase — full raise or short all-in — sets the amount
        // everyone else must match or fold. (Old code left currentBet
        // unchanged on a short all-in: callers could call the old amount
        // and already-acted players never faced the extra at all.)
        const fullRaise = raiseSize >= Math.max(this.lastRaiseSize, this.bigBlind);
        if (fullRaise) this.lastRaiseSize = raiseSize;
        // Short all-in: lastRaiseSize stands, so the next full raise is
        // still currentBet + lastRaiseSize, and players who already
        // acted get call/fold only (legalActions/canRaise) until the
        // cumulative raise since their action reaches a full raise.
        this.currentBet = clamped;
        this.toAct = this.orderedTokens(p.seat).filter(t => {
          const q = this.players.get(t);
          return t !== token && q && !q.sittingOut && !q.folded && !q.allIn
            && q.betStreet < this.currentBet;
        });
      }
      p.lastAction = { action: p.allIn ? 'allin' : 'raise', amount: clamped };
      if (clamped > this.currentBet || raiseSize > 0) this.lastAggressor = token;
      this.emit('action', { token, action: 'raise', to: clamped });
    }

    markActed();
    // remove from toAct
    this.toAct = this.toAct.filter(t => t !== token);

    // everyone folded? hand ends immediately.
    const remaining = [...this.players.values()].filter(q => !q.folded && !q.sittingOut);
    if (remaining.length === 1) {
      return this.endHand(remaining[0].token, true);
    }

    this.checkStreetEnd();
    return { ok: true };
  }

  checkStreetEnd() {
    if (this.reveal || this.state === 'waiting') { this.actingToken = null; this.toAct = []; return; }
    // remove folded/all-in/sitting-out from toAct defensively
    this.toAct = this.toAct.filter(t => {
      const q = this.players.get(t);
      return q && !q.sittingOut && !q.folded && !q.allIn;
    });
    if (this.toAct.length === 0) {
      this.nextStreet();
    } else {
      this.advanceAction();
    }
  }

  advanceAction() {
    // Hard stop: a sitting-out, folded, or all-in player can NEVER hold the
    // turn. Skip them defensively even if toAct was built wrong.
    while (this.toAct.length > 0) {
      const q = this.players.get(this.toAct[0]);
      if (q && !q.sittingOut && !q.folded && !q.allIn) break;
      this.toAct.shift();
    }
    this.actingToken = this.toAct[0] || null;
    if (this.actingToken) {
      this.emit('turn', { token: this.actingToken, legal: this.legalActions(this.actingToken) });
    }
  }

  nextStreet() {
    // reset street bets + plate actions; aggressor resets each street
    for (const p of this.players.values()) {
      p.betStreet = 0; p.lastAction = null;
      p.actedStreet = false; p.levelAtLastAction = 0; p.raiseSizeAtLastAction = 0;
    }
    this.runout = false;
    // lastAggressor clears only when a NEW street is dealt (below),
    // never on river -> showdown, where it decides who shows first.
    this.currentBet = 0;
    this.lastRaiseSize = this.bigBlind;
    this.actingToken = null;

    const inHand = [...this.players.values()].filter(p => !p.folded && !p.sittingOut);
    const canBet = inHand.filter(p => !p.allIn);

    if (this.state === 'preflop') {
      this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
      this.state = 'flop';
    } else if (this.state === 'flop') {
      this.board.push(this.deck.pop());
      this.state = 'turn';
    } else if (this.state === 'turn') {
      this.board.push(this.deck.pop());
      this.state = 'river';
    } else if (this.state === 'river') {
      return this.showdown();
    }
    // Aggressor resets only when a real betting round opens. On an
    // all-in runout (canBet <= 1) nobody can bet the new street, so
    // the all-in bettor/raiser stays the aggressor and must show
    // first at showdown — clearing it here made callers show/muck
    // before the hero and buried the winner last.
    if (canBet.length >= 2) this.lastAggressor = null;
    this.emit('street', { street: this.state, board: this.board.map(cardToString) });

    if (canBet.length <= 1) {
      // All-in runout: ONE street per server tick so the board lands
      // card-by-card under the showdown music, never all at once.
      this.runout = true;
      this.actingToken = null; this.toAct = [];
      return { ok: true, runout: true };
    }
    this.toAct = this.orderedTokens(this.dealerIndex).filter(t => {
      const q = this.players.get(t);
      return !q.folded && !q.allIn && !q.sittingOut;
    });
    this.advanceAction();
  }

  showdown() {
    // Betting is done. Enter the REVEAL phase: last aggressor shows
    // first (must show), then seat order — each later player picks
    // SHOW or MUCK (beat hands may muck unseen). 5s hidden timer per
    // player; no pick = auto-show. Payout lands when reveal completes.
    this.state = 'reveal';
    this.actingToken = null;
    this.runout = false;
    const inHand = [...this.players.values()].filter(p => !p.folded && !p.sittingOut && p.hole.length === 2);
    const scored = inHand.map(p => ({
      token: p.token, seat: p.seat,
      result: evaluate7([...p.hole, ...this.board]),
      betHand: p.betHand,
    }));
    const contributors = [...this.players.values(), ...(this.deadContributors || [])].filter(p => !p.sittingOut && p.betHand > 0);
    const levels = [...new Set(contributors.map(p => p.betHand))].sort((a, b) => a - b);
    const pots = [];
    const returned = []; // uncalled excess: own money back, NEVER a win
    let prev = 0;
    for (const lvl of levels) {
      const contrib = lvl - prev;
      if (contrib <= 0) continue;
      const atLevel = contributors.filter(p => p.betHand >= lvl);
      if (atLevel.length === 1) {
        // Sole contributor at this level (e.g. creator 8,000,000
        // all-in called by 1,000 stacks): nobody matched this slice,
        // so it is returned, not won. Listing it in winners painted
        // a fake split / side pot and "money back" for everybody.
        const q = atLevel[0];
        returned.push({ token: q.token, seat: q.seat, name: q.name, amount: contrib });
      } else {
        pots.push({
          amount: contrib * atLevel.length,
          eligible: atLevel.filter(p => !p.folded).map(p => p.token),
          contributors: atLevel.map(p => p.token),
        });
      }
      prev = lvl;
    }
    const winners = [];
    for (const pot of pots) {
      const contenders = scored.filter(s => pot.eligible.includes(s.token));
      if (!contenders.length) continue;
      const bestScore = Math.max(...contenders.map(c => c.result.score));
      const potWinners = contenders.filter(c => c.result.score === bestScore);
      const share = Math.floor(pot.amount / potWinners.length);
      let remainder = pot.amount - share * potWinners.length;
      const order = this.orderedTokens(this.dealerIndex);
      const sorted = [...potWinners].sort(
        (a, b) => order.indexOf(a.token) - order.indexOf(b.token)
      );
      for (const w of sorted) {
        let amt = share;
        if (remainder > 0) { amt++; remainder--; }
        const p = this.players.get(w.token);
        const ex = winners.find(x => x.token === w.token);
        if (ex) ex.amount += amt; // side pots merge into one win per player
        else winners.push({ token: w.token, seat: p.seat, name: p.name, amount: amt,
          hand: w.result.name, hole: p.hole.map(cardToString) });
      }
    }
    // Reveal order: last aggressor first, then clockwise seat order.
    const seatOrder = this.orderedTokens(this.dealerIndex)
      .filter(t => inHand.some(p => p.token === t));
    let order = seatOrder;
    if (this.lastAggressor && seatOrder.includes(this.lastAggressor)) {
      const i = seatOrder.indexOf(this.lastAggressor);
      order = [...seatOrder.slice(i), ...seatOrder.slice(0, i)];
    }
    this.reveal = {
      order, idx: 0, decisions: {}, winners, scored, pots, returned,
      deadline: Date.now() + 7000, startedAt: Date.now(),
    };
    this.emit('revealStart', {
      hand: this.handNumber,
      order: order.map(t => this.players.get(t).seat),
    });
    // Bettor / last raiser AUTO-SHOWS first: callers paid to see that
    // hand, so there is no tap and no 5s wait. Then clockwise, each
    // later player may MUCK unseen or auto-show on the timer.
    if (order.length) {
      const first = order[0];
      this.reveal.decisions[first] = 'show';
      this.reveal.idx = 1;
      const fp = this.players.get(first);
      this.emit('revealShown', { seat: fp ? fp.seat : -1 });
      this.advanceReveal();
    }
    return { ok: true, reveal: true };
  }

  // Current shower picks show/muck. First (aggressor) must show.
  revealAct(token, choice) {
    if (this.pendingShow && token === this.pendingShow.token) {
      if (choice !== 'show') return { ok: false, error: 'show-only' };
      const p = this.players.get(token);
      this.pendingShow.shown = true;
      if (this.lastResult && p) {
        this.lastResult.showdown = [{
          token, seat: p.seat, name: p.name,
          hole: p.hole.map(cardToString), handName: '',
        }];
      }
      this.emit('revealShown', { seat: p ? p.seat : -1 });
      this.pendingShow = null;
      return { ok: true };
    }
    const r = this.reveal;
    if (!r) return { ok: false, error: 'no-reveal' };
    if (r.order[r.idx] !== token) return { ok: false, error: 'not-your-reveal' };
    if (choice !== 'show' && choice !== 'muck') return { ok: false, error: 'bad-choice' };
    if (r.idx === 0 && choice === 'muck') return { ok: false, error: 'must-show' };
    r.decisions[token] = choice;
    const p = this.players.get(token);
    this.emit(choice === 'show' ? 'revealShown' : 'revealMucked', { seat: p ? p.seat : -1 });
    r.idx++;
    r.deadline = Date.now() + (r.idx <= 1 ? 7000 : 4500);
    this.advanceReveal();
    return { ok: true };
  }

  // Skip decided seats (leavers); finalize when everyone has decided.
  advanceReveal() {
    const r = this.reveal;
    if (!r) return;
    while (r.idx < r.order.length && (r.order[r.idx] in r.decisions)) r.idx++;
    if (r.idx >= r.order.length) this.finalizeReveal();
    else r.deadline = Date.now() + (r.idx <= 1 ? 7000 : 4500);
  }

  // 5s hidden timer expired: current shower auto-shows; an uncontested
  // winner who never tapped SHOW auto-mucks (cards stay unseen).
  revealTimeout() {
    if (this.pendingShow && Date.now() >= this.pendingShow.deadline) {
      this.pendingShow = null;
      return true;
    }
    const r = this.reveal;
    if (!r || Date.now() < r.deadline) return false;
    return this.revealAct(r.order[r.idx], 'show').ok;
  }

  finalizeReveal() {
    const r = this.reveal;
    if (!r) return;
    // Final payout from SHOWN hands only: a mucked hand surrenders
    // and cannot win (pre-reveal r.winners is only the bots' guide).
    // Best shown hand wins each pot; split only on an exact tie.
    const shown = r.scored.filter(x => r.decisions[x.token] === 'show');
    const winners = [];
    for (const pot of (r.pots || [])) {
      let contenders = shown.filter(x => pot.eligible.includes(x.token));
      if (!contenders.length) {
        contenders = shown.filter(x => (pot.contributors || []).includes(x.token));
      }
      if (!contenders.length) contenders = shown;
      if (!contenders.length) continue;
      const bestScore = Math.max(...contenders.map(c => c.result.score));
      const potWinners = contenders.filter(c => c.result.score === bestScore);
      const share = Math.floor(pot.amount / potWinners.length);
      let remainder = pot.amount - share * potWinners.length;
      const order = this.orderedTokens(this.dealerIndex);
      const sorted = [...potWinners].sort(
        (a, b) => order.indexOf(a.token) - order.indexOf(b.token));
      for (const w of sorted) {
        let amt = share;
        if (remainder > 0) { amt++; remainder--; }
        const p = this.players.get(w.token);
        if (!p) continue;
        const ex = winners.find(x => x.token === w.token);
        if (ex) ex.amount += amt;
        else winners.push({ token: w.token, seat: p.seat, name: p.name, amount: amt,
          hand: w.result.name, hole: p.hole.map(cardToString) });
      }
    }
    r.winners = winners;
    for (const w of winners) {
      const p = this.players.get(w.token);
      if (p) p.stack += w.amount;
    }
    for (const ret of (r.returned || [])) {
      const p = this.players.get(ret.token);
      if (p) p.stack += ret.amount; // uncalled excess back, not a win
    }
    this.potTotal = 0;
    for (const p of this.players.values()) if (p.stack <= 0) p.sittingOut = true;
    this.lastResult = {
      hand: this.handNumber,
      board: this.board.map(cardToString),
      winners: r.winners,
      returned: (r.returned || []).map(x => ({ seat: x.seat, name: x.name, amount: x.amount })),
      showdown: r.order.map(t => {
        const p = this.players.get(t);
        const s = r.scored.find(x => x.token === t);
        const shown = r.decisions[t] === 'show';
        return {
          token: t, seat: p ? p.seat : -1, name: p ? p.name : '',
          hole: shown && p ? p.hole.map(cardToString) : [],
          handName: shown && s ? s.result.name : '',
          mucked: !shown,
        };
      }),
    };
    this.reveal = null;
    this.state = 'waiting';
    this.emit('handEnd', this.lastResult);
  }

  endHand(winnerToken, byFold) {
    // everyone else folded; winner takes the whole pot (no reveal needed,
    // but we include it for the test client)
    const w = this.players.get(winnerToken);
    const potWon = this.potTotal;
    w.stack += potWon;
    // Pot is paid out — clear it so the middle reads empty until next hand.
    this.potTotal = 0;
    const p = this.players.get(winnerToken);
    this.lastResult = {
      hand: this.handNumber,
      board: this.board.map(cardToString),
      winners: [{ token: winnerToken, seat: w.seat, name: w.name, amount: potWon, hand: byFold ? 'by fold' : p.hole.map(cardToString).join(' ') }],
      showdown: [],
      wonByFold: !!byFold,
    };
    for (const pl of this.players.values()) {
      if (pl.stack <= 0) pl.sittingOut = true;
    }
    // Uncontested win: winner gets a simultaneous 5s SHOW-only window;
    // no tap = auto-muck unseen. Next hand waits out the window.
    this.pendingShow = { token: winnerToken, seat: w.seat, deadline: Date.now() + 5000, shown: false };
    this.emit('handEnd', this.lastResult);
    this.state = 'waiting';
    this.actingToken = null;
    this.toAct = [];
    return { ok: true, result: this.lastResult };
  }

  // ---------- personalized state for one client ----------
  getState(forToken) {
    const me = this.players.get(forToken);
    const seats = this.seats.map((tok, i) => {
      if (!tok) return { seat: i, empty: true, hasCards: false, inHand: false };
      const pl = this.players.get(tok);
      const isMe = tok === forToken;
      // Additive pace/paint fields (old clients ignore them). Lets clients
      // paint card backs ONLY on players actually dealt in: sitting-out
      // and mid-hand joiners have no cards, folded players are out.
      // hasCards = dealt 2 cards this hand; inHand = dealt in and not
      // folded. Both false while waiting (hole still holds last hand's
      // cards until the next deal resets it).
      const hasCards = this.state !== 'waiting' && pl.hole.length === 2 && !pl.sittingOut;
      return {
        seat: i,
        name: pl.name,
        avatarKey: pl.avatarKey || '',
        flagGlyph: pl.flagGlyph || '',
        stack: pl.stack,
        bet: pl.betStreet,
        folded: pl.folded,
        allIn: pl.allIn,
        sittingOut: pl.sittingOut,
        hasCards,
        inHand: hasCards && !pl.folded,
        dealer: i === this.dealerIndex,
        smallBlind: i === this.sbSeat && this.state !== 'waiting',
        bigBlind: i === this.bbSeat && this.state !== 'waiting',
        lastAction: pl.lastAction || null,
        acting: tok === this.actingToken,
        // hole cards only for the requesting player
        hole: (isMe || (this.reveal && this.reveal.decisions[tok] === 'show')
          || (this.lastResult && (this.lastResult.showdown || []).some(x => x.token === tok && x.hole && x.hole.length === 2)
              && this.state === 'waiting'))
          ? pl.hole.map(cardToString) : null,
      };
    });
    return {
      v: 1, // protocol version — server rejects stale clients
      state: this.state,
      hand: this.handNumber,
      maxSeats: this.maxPlayers, // lets clients hide unused seat positions
      board: this.board.map(cardToString),
      pot: this.potTotal,
      currentBet: this.currentBet,
      seats,
      acting: this.actingToken,
      legal: me ? this.legalActions(forToken) : [],
      minRaiseTo: me && this.actingToken === forToken ? this.minRaiseTo(forToken) : null,
      maxRaiseTo: me && this.actingToken === forToken ? this.maxRaiseTo(forToken) : null,
      // During reveal the previous hand's result must not paint as
      // this hand's (fake split / no winner). Shown holes ride in
      // reveal.shown; final winners land in lastResult at finalize.
      lastResult: this.reveal ? null : this.lastResult,
      runout: !!this.runout,
      reveal: this.reveal ? {
        order: this.reveal.order.map(t => { const q = this.players.get(t); return q ? q.seat : -1; }),
        idx: this.reveal.idx,
        currentSeat: (() => { const q = this.players.get(this.reveal.order[this.reveal.idx]); return q ? q.seat : -1; })(),
        mustShow: this.reveal.idx === 0,
        deadline: this.reveal.deadline,
        decisions: Object.fromEntries(Object.entries(this.reveal.decisions)
          .map(([t, c]) => { const q = this.players.get(t); return [q ? q.seat : -1, c]; })),
        // ONLY shown holes ever leave the server. Mucked/folded: never.
        shown: this.reveal.order
          .filter(t => this.reveal.decisions[t] === 'show' && this.players.has(t))
          .map(t => {
            const q = this.players.get(t);
            const sc = this.reveal.scored.find(x => x.token === t);
            return { seat: q.seat, name: q.name, hole: q.hole.map(cardToString),
              handName: sc ? sc.result.name : '' };
          }),
        muckedSeats: this.reveal.order
          .filter(t => this.reveal.decisions[t] === 'muck')
          .map(t => { const q = this.players.get(t); return q ? q.seat : -1; }),
        uncontested: false,
      } : (this.pendingShow ? {
        order: [this.pendingShow.seat], idx: 0, currentSeat: this.pendingShow.seat,
        mustShow: false, deadline: this.pendingShow.deadline,
        decisions: {}, shown: [], muckedSeats: [], uncontested: true,
      } : null),
      // authoritative seat for the requester (-1 = not seated). Clients
      // MUST trust this over their local mySeat to self-heal desync.
      yourSeat: me ? me.seat : -1,
    };
  }

  emit(type, data) {
    this.events.push({ type, ...data });
  }

  drainEvents() {
    const e = this.events;
    this.events = [];
    return e;
  }
}

module.exports = { PokerEngine, STREETS };
