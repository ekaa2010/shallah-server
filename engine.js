"use strict";
// شلّح SHALLAH — server-side rules engine.
// The server is the referee: it deals, validates every play, extracts
// shallas and scores cycles. Matching is by RANK ONLY (suit matters only
// for completing a shalla: all 4 suits of one rank).
const crypto = require("crypto");

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const HAND_SIZE = { 2: 6, 3: 5, 4: 4 };
const SHALLA_PTS = 12;
const JACK_SHALLA_PTS = 20;

function randBelow(n) {
  const limit = Math.floor(4294967296 / n) * n;
  const arr = new Uint32Array(1);
  do { crypto.getRandomValues(arr); } while (arr[0] >= limit);
  return arr[0] % n;
}

function makeDeck() {
  const d = [];
  let id = 0;
  for (let s = 0; s < 4; s++)
    for (let r = 0; r < 13; r++)
      d.push({ id: id++, rank: RANKS[r], suit: s });
  return d;
}

// Same shuffle as the khasrana server (7 Fisher-Yates passes + cuts,
// crypto randomness).
function shuffle(a) {
  for (let pass = 0; pass < 7; pass++) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = randBelow(i + 1);
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    if (a.length > 2) {
      const cut = 1 + randBelow(a.length - 1);
      const head = a.splice(0, cut);
      for (let k = 0; k < head.length; k++) a.push(head[k]);
    }
  }
  return a;
}

const topOf = (pile) => (pile.length ? pile[pile.length - 1] : null);

// The consecutive same-rank run sitting on top of a pile (top-first order).
function topRun(pile, rank) {
  const run = [];
  for (let i = pile.length - 1; i >= 0; i--) {
    if (pile[i].rank !== rank) break;
    run.push(pile[i]);
  }
  return run;
}

// What would playing `card` (from seat p) take right now? Pure — no mutation.
// Returns null when there is no external match (the card would trail).
// External = a ground-pile top (any player's, incl. your own pile) or
// ANY opponent's collection top run (a steal — at every player count;
// if several opponents' tops match, all of them are stolen).
function computeTake(state, p, card) {
  const n = state.players.length;
  const groundTakes = [];
  for (let i = 0; i < n; i++) {
    const t = topOf(state.players[i].ground);
    if (t && t.rank === card.rank) groundTakes.push({ seat: i, card: t });
  }
  const steals = [];
  for (let o = 0; o < n; o++) {
    if (o === p) continue;
    const t = topOf(state.players[o].collection);
    if (t && t.rank === card.rank) steals.push({ seat: o, cards: topRun(state.players[o].collection, card.rank) });
  }
  const stealRun = [];
  for (const s of steals) stealRun.push(...s.cards);
  if (!groundTakes.length && !stealRun.length) return null;
  // Own collection may join ONLY because an external match happened.
  const ownRun = topRun(state.players[p].collection, card.rank);
  return { groundTakes, stealRun, steals, ownRun };
}

// Remove any rank that now holds all 4 distinct suits (as 4 distinct
// physical cards) from a player's collection and bank it as a shalla set.
// Returns the sets formed by this call. `cycleEnd` marks sets formed from
// the end-of-cycle leftover-ground sweep, for client display.
function extractShallas(state, p, cycleEnd) {
  const pl = state.players[p];
  const formed = [];
  for (const rank of RANKS) {
    const ofRank = pl.collection.filter((c) => c.rank === rank);
    if (ofRank.length < 4) continue;
    const bySuit = {};
    for (const c of ofRank) bySuit[c.suit] = c;
    const suits = Object.keys(bySuit);
    if (suits.length !== 4) continue;
    const cards = suits.map((s) => bySuit[s]);
    if (new Set(cards.map((c) => c.id)).size !== 4) continue; // paranoia: 4 distinct physical cards
    const ids = new Set(cards.map((c) => c.id));
    pl.collection = pl.collection.filter((c) => !ids.has(c.id));
    const set = { rank, cards, pts: rank === "J" ? JACK_SHALLA_PTS : SHALLA_PTS, cycleEnd: !!cycleEnd };
    pl.shallas.push(set);
    formed.push(set);
  }
  if (formed.length) {
    // Banked cards left the collection; they can no longer be part of the
    // "last take" batch the peek shows.
    const inColl = new Set(pl.collection.map((c) => c.id));
    pl.lastTake = pl.lastTake.filter((c) => inColl.has(c.id));
  }
  return formed;
}

const shallaPts = (pl) => pl.shallas.reduce((s, x) => s + x.pts, 0);
const collectionPts = (pl) =>
  pl.collection.reduce((s, c) => s + (c.rank === "J" ? 3 : 1), 0);

function newMatch(playerNames, target) {
  const n = playerNames.length;
  return {
    players: playerNames.map((name) => ({
      name, hand: [], ground: [], collection: [], shallas: [], lastTake: [], total: 0,
    })),
    deck: [], cycle: 0, target: [101, 151, 201].includes(target) ? target : 101,
    starter: randBelow(n), turn: 0, lastCapturer: -1, over: false,
  };
}

function startCycle(state) {
  const n = state.players.length;
  state.cycle++;
  if (state.cycle > 1) state.starter = (state.starter + 1) % n; // starter rotates between cycles
  state.deck = shuffle(makeDeck());
  state.players.forEach((p) => {
    p.hand = []; p.ground = []; p.collection = []; p.shallas = []; p.lastTake = [];
  });
  state.lastCapturer = -1;
  state.over = false;
  // Opening hands, dealt one-by-one in starting order.
  const hs = HAND_SIZE[n];
  for (let r = 0; r < hs; r++)
    for (let k = 0; k < n; k++)
      state.players[(state.starter + k) % n].hand.push(state.deck.pop());
  if (n === 2) {
    // Online 2P: 4 face-up ground cards — 2 stacked onto each player's
    // ground pile (only the top of each pile is playable).
    for (let r = 0; r < 2; r++)
      for (let k = 0; k < n; k++)
        state.players[(state.starter + k) % n].ground.push(state.deck.pop());
  } else if (n === 3 && state.cycle === 1) {
    // 3P, first cycle only: 1 extra face-up card onto the ground pile of
    // the LAST player in the starting order.
    const last = (state.starter + n - 1) % n;
    state.players[last].ground.push(state.deck.pop());
  }
  state.turn = state.starter;
}

// Redeal up to 4 cards each, one-by-one in starting order, until the deck
// runs out (a short final redeal simply deals what remains, in order).
function redeal(state) {
  const n = state.players.length;
  for (let r = 0; r < 4; r++)
    for (let k = 0; k < n; k++) {
      if (!state.deck.length) return;
      state.players[(state.starter + k) % n].hand.push(state.deck.pop());
    }
}

// Next seat after `from` that still holds cards (with equal deals this is
// always just from+1; the scan only guards a short final redeal).
function nextWithCards(state, from) {
  const n = state.players.length;
  for (let step = 1; step <= n; step++) {
    const cand = (from + step) % n;
    if (state.players[cand].hand.length) return cand;
  }
  return from;
}

// Resolve one play. Returns { ok:true, event } (+ cycleOver summary when
// the deck cycle ends) or { ok:false, error, code }.
function resolvePlay(state, p, cardId) {
  if (state.over) return { ok: false, code: "over", error: "الدورة دي خلصت." };
  if (state.turn !== p) return { ok: false, code: "not-turn", error: "مش دورك." };
  const pl = state.players[p];
  const idx = pl.hand.findIndex((c) => c.id === cardId);
  if (idx < 0) return { ok: false, code: "no-card", error: "الورقة دي مش في إيدك." };
  const card = pl.hand[idx];
  const take = computeTake(state, p, card);
  pl.hand.splice(idx, 1);

  const event = {
    player: p, card, kind: "trail",
    captured: 0, fromGround: 0, stolen: 0, steals: [], ownJoined: 0, shallas: [],
  };

  if (take) {
    const batch = [];
    // 1) Ground tops, in seat order.
    for (const gt of take.groundTakes) {
      const pile = state.players[gt.seat].ground;
      pile.pop(); // the matched top card
      batch.push(gt.card);
    }
    // 2) The stolen runs — every victim in seat order, each run popped
    // top-first and trimmed out of that victim's lastTake by card id.
    for (const st of take.steals) {
      const victim = state.players[st.seat];
      for (let i = 0; i < st.cards.length; i++) victim.collection.pop();
      const stolenIds = new Set(st.cards.map((c) => c.id));
      victim.lastTake = victim.lastTake.filter((c) => !stolenIds.has(c.id));
      batch.push(...st.cards);
    }
    // 3) Your own collection's top run joins the take.
    if (take.ownRun.length) {
      for (let i = 0; i < take.ownRun.length; i++) pl.collection.pop();
      batch.push(...take.ownRun);
    }
    // 4) The played card lands last — it ends on top of your collection.
    batch.push(card);
    for (const c of batch) pl.collection.push(c);
    pl.lastTake = batch.slice();
    state.lastCapturer = p;
    event.kind = take.stealRun.length ? "steal" : "capture";
    event.fromGround = take.groundTakes.length;
    event.stolen = take.stealRun.length;
    event.steals = take.steals.map((s) => ({ seat: s.seat, n: s.cards.length }));
    event.ownJoined = take.ownRun.length;
    event.captured = event.fromGround + event.stolen;
    event.shallas = extractShallas(state, p, false);
  } else {
    // No match: trail face-up onto your OWN ground pile, covering its top.
    pl.ground.push(card);
  }

  if (state.players.every((q) => q.hand.length === 0)) {
    if (state.deck.length) {
      redeal(state);
      state.turn = nextWithCards(state, p);
      return { ok: true, event };
    }
    const summary = endCycle(state);
    return { ok: true, event, cycleOver: summary };
  }
  state.turn = nextWithCards(state, p);
  return { ok: true, event };
}

function endCycle(state) {
  state.over = true;
  // Leftover ground cards go to the last player who captured this cycle.
  let sweepTo = -1, sweepCount = 0, sweepShallas = [];
  const leftover = [];
  state.players.forEach((pl) => { leftover.push(...pl.ground); pl.ground = []; });
  if (leftover.length && state.lastCapturer >= 0) {
    sweepTo = state.lastCapturer;
    sweepCount = leftover.length;
    const lc = state.players[sweepTo];
    for (const c of leftover) lc.collection.push(c);
    lc.lastTake = leftover.slice();
    sweepShallas = extractShallas(state, sweepTo, true);
  }
  const cycleScores = state.players.map((pl) => collectionPts(pl) + shallaPts(pl));
  state.players.forEach((pl, i) => { pl.total += cycleScores[i]; });
  const qualified = state.players.map((pl) => pl.total >= state.target);
  const matchOver = qualified.some(Boolean);
  let winner = -1;
  if (matchOver) {
    const best = Math.max(...state.players.map((pl, i) => (qualified[i] ? pl.total : -1)));
    const winners = state.players.map((pl, i) => (qualified[i] && pl.total === best ? i : -1)).filter((i) => i >= 0);
    winner = winners.length === 1 ? winners[0] : -2; // -2 = tie at the top
  }
  return {
    cycle: state.cycle, cycleScores,
    totals: state.players.map((pl) => pl.total),
    shallas: state.players.map((pl) => pl.shallas),
    sweepTo, sweepCount, sweepShallas, matchOver, winner,
  };
}

// Total cards in existence — used by tests to prove conservation.
function cardCount(state) {
  let n = state.deck.length;
  for (const p of state.players) {
    n += p.hand.length + p.ground.length + p.collection.length;
    for (const s of p.shallas) n += s.cards.length;
  }
  return n;
}

module.exports = {
  RANKS, HAND_SIZE, makeDeck, shuffle, topOf, topRun, computeTake,
  extractShallas, shallaPts, collectionPts, newMatch, startCycle,
  resolvePlay, endCycle, cardCount,
};
