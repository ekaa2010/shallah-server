"use strict";
// شلّح — computer players for online rooms (bot-fill seats and the
// turn-timer auto-play). A port of the local game's simple AI:
// prefer captures (most cards taken; prefer completing a shalla; prefer
// stealing from any opponent's collection), otherwise trail a card that
// doesn't hand the next player an easy match when avoidable, else a
// random legal card.
// The bot only CHOOSES a card; engine.resolvePlay executes it exactly
// like a human's play.
const engine = require("./engine");
const { topOf } = engine;

// Would taking with `card` complete a shalla of the card's rank?
function completesShalla(state, p, card, take) {
  const suits = new Set();
  for (const c of state.players[p].collection) if (c.rank === card.rank) suits.add(c.suit);
  if (take) {
    for (const gt of take.groundTakes) if (gt.card.rank === card.rank) suits.add(gt.card.suit);
    for (const c of take.stealRun) if (c.rank === card.rank) suits.add(c.suit);
  }
  suits.add(card.suit);
  return suits.size === 4;
}

function scoreCapture(state, p, card, take) {
  const external = take.groundTakes.length + take.stealRun.length;
  let s = external * 10 + take.ownRun.length * 2;
  if (take.stealRun.length) s += 15; // stealing also denies the opponent
  if (completesShalla(state, p, card, take)) s += 60;
  return s;
}

function scoreTrail(state, p, card) {
  const n = state.players.length;
  let s = Math.random() * 3;
  // Don't hand the next player a ready capture: if your trailed rank is
  // the top of ANY opponent's collection they are hunting that rank —
  // at any player count, playing that rank lets them take your trailed
  // card as the external match that also unlocks their own top run.
  // The penalty stacks per matching opponent.
  for (let i = 0; i < n; i++) {
    if (i === p) continue;
    const oppTop = topOf(state.players[i].collection);
    if (oppTop && oppTop.rank === card.rank) s -= 6;
  }
  // Don't trail a rank another ground pile already shows on top.
  for (let i = 0; i < n; i++) {
    if (i === p) continue;
    const t = topOf(state.players[i].ground);
    if (t && t.rank === card.rank) s -= 3;
  }
  // Keep cards that are close to a shalla in your collection — trailing
  // one of that rank throws away progress.
  const inColl = state.players[p].collection.filter((c) => c.rank === card.rank).length;
  if (inColl >= 2) s -= 4;
  // Trailing a rank you still hold another copy of keeps a capture alive.
  const inHand = state.players[p].hand.filter((c) => c.rank === card.rank).length;
  if (inHand >= 2) s += 2;
  return s;
}

// Returns the card id the bot plays, or null if it has no cards.
// Difficulty mirrors khasrana's levels; easy plays randomly, medium
// mostly plays its best-scored card, hard/pro always do.
function chooseCard(state, pIdx, difficulty) {
  const level = difficulty || "medium";
  const hand = state.players[pIdx] ? state.players[pIdx].hand : [];
  if (!hand.length) return null;
  const options = hand.map((card) => {
    const take = engine.computeTake(state, pIdx, card);
    return { card, take, score: take ? scoreCapture(state, pIdx, card, take) : scoreTrail(state, pIdx, card) };
  });
  if (level === "easy") return options[Math.floor(Math.random() * options.length)].card.id;
  options.sort((a, b) => b.score - a.score);
  let pick = options[0];
  if (level === "medium" && options.length > 1 && Math.random() < 0.15) pick = options[1];
  return pick.card.id;
}

module.exports = { chooseCard };
