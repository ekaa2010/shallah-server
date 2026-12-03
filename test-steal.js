"use strict";
// شلّح — collection stealing at ALL player counts (2026-12-03 rule change).
// Drives engine.js directly with rigged states (no server, no shuffle):
// a steal takes the consecutive same-rank run from the top of ANY
// opponent's collection whose top matches the played rank; simultaneous
// victims are all taken, in seat order; banked shallas are unreachable.
const engine = require("./engine");

let failures = 0, checks = 0;
const ok = (cond, label) => { checks++; console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };

let nextId = 0;
const C = (rank, suit) => ({ id: nextId++, rank, suit });
const ids = (cards) => cards.map((c) => c.id);

// A rigged mid-cycle state: seat `turn` to play, deck empty, every other
// seat holding one filler hand card so a single play never ends the cycle.
function rig(n, turn) {
  const s = engine.newMatch(Array.from({ length: n }, (_, i) => "P" + i), 101);
  s.cycle = 1;
  s.turn = turn;
  for (let i = 0; i < n; i++) if (i !== turn) s.players[i].hand.push(C("2", i % 4));
  return s;
}

// ---------- 3P: steal from one opponent ----------
{
  const s = rig(3, 0);
  const kH = C("K", 1), d7 = C("7", 2), c7 = C("7", 3);
  s.players[1].collection = [kH, d7, c7];           // top run: two 7s over a K
  s.players[1].lastTake = [kH, d7, c7];
  s.players[2].collection = [C("9", 0)];            // top does not match
  const played = C("7", 0);
  s.players[0].hand = [played];
  const take = engine.computeTake(s, 0, played);
  ok(take && take.steals.length === 1 && take.steals[0].seat === 1 && take.steals[0].cards.length === 2,
    "3P computeTake: one steal entry {seat:1, 2 cards}");
  ok(take && ids(take.stealRun).join() === ids([c7, d7]).join(),
    "3P computeTake: stealRun is the top-first concatenation");
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.ok, "3P steal: play accepted");
  ok(r.event.kind === "steal", "3P steal: kind is steal");
  ok(r.event.stolen === 2, "3P steal: event.stolen = 2");
  ok(JSON.stringify(r.event.steals) === JSON.stringify([{ seat: 1, n: 2 }]),
    "3P steal: event.steals = [{seat:1,n:2}]");
  ok(r.event.captured === 2 && r.event.fromGround === 0, "3P steal: captured = fromGround + stolen");
  ok(ids(s.players[1].collection).join() === ids([kH]).join(), "3P steal: victim keeps only the K below the run");
  ok(ids(s.players[1].lastTake).join() === ids([kH]).join(), "3P steal: stolen ids trimmed from victim lastTake");
  ok(ids(s.players[0].collection).join() === ids([c7, d7, played]).join(),
    "3P steal: batch lands top-first with the played card on top");
  ok(s.players[2].collection.length === 1, "3P steal: non-matching opponent untouched");
}

// ---------- 3P: simultaneous steal from TWO opponents ----------
{
  const s = rig(3, 0);
  const h5 = C("5", 1), d5 = C("5", 2);
  s.players[1].collection = [h5, d5];               // top run: two 5s
  s.players[1].lastTake = [h5, d5];
  const qS = C("Q", 0), c5 = C("5", 3);
  s.players[2].collection = [qS, c5];               // top run: one 5 over a Q
  s.players[2].lastTake = [c5];
  const played = C("5", 1); // suit repeats victim 1's — the four 5s are NOT a shalla set
  s.players[0].hand = [played];
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.ok && r.event.kind === "steal", "3P double steal: kind is steal");
  ok(r.event.stolen === 3, "3P double steal: event.stolen = 3 (both victims)");
  ok(JSON.stringify(r.event.steals) === JSON.stringify([{ seat: 1, n: 2 }, { seat: 2, n: 1 }]),
    "3P double steal: event.steals lists both victims in seat order");
  ok(s.players[1].collection.length === 0, "3P double steal: victim 1 collection emptied");
  ok(ids(s.players[2].collection).join() === ids([qS]).join(), "3P double steal: victim 2 keeps the Q below");
  ok(s.players[1].lastTake.length === 0 && s.players[2].lastTake.length === 0,
    "3P double steal: both victims' lastTake trimmed");
  ok(ids(s.players[0].collection).join() === ids([d5, h5, c5, played]).join(),
    "3P double steal: batch is seat-ordered stolen runs, played card last");
}

// ---------- 4P: a steal works ----------
{
  const s = rig(4, 0);
  const c9 = C("9", 3);
  s.players[3].collection = [C("4", 0), c9];
  s.players[3].lastTake = [c9];
  s.players[1].collection = [C("6", 1)];
  s.players[2].collection = [C("J", 2)];
  const played = C("9", 1);
  s.players[0].hand = [played];
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.ok && r.event.kind === "steal" && r.event.stolen === 1, "4P steal: taken from seat 3");
  ok(JSON.stringify(r.event.steals) === JSON.stringify([{ seat: 3, n: 1 }]),
    "4P steal: event.steals = [{seat:3,n:1}]");
  ok(s.players[3].collection.length === 1 && s.players[3].lastTake.length === 0,
    "4P steal: victim collection and lastTake updated");
}

// ---------- run-stop: only the top same-rank run is taken ----------
{
  const s = rig(3, 0);
  const below = C("3", 3), h4 = C("4", 1), d4 = C("4", 2);
  s.players[1].collection = [below, h4, d4];        // two 4s above a 3
  const played = C("4", 0);
  s.players[0].hand = [played];
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.event.stolen === 2, "run-stop: exactly the 2 same-rank cards are stolen");
  ok(ids(s.players[1].collection).join() === ids([below]).join(),
    "run-stop: the different-rank card below the run remains");
}

// ---------- shalla protection: a completed set below a stealable run ----------
{
  const s = rig(3, 0);
  const ks = [C("K", 0), C("K", 1), C("K", 2), C("K", 3)];  // all 4 suits of K
  const h6 = C("6", 1), d6 = C("6", 2);
  s.players[1].collection = [...ks, h6, d6];        // K set BELOW a stealable 6 run
  const played = C("6", 0);
  s.players[0].hand = [played];
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.event.stolen === 2, "shalla protection: only the top 6 run is stolen");
  ok(ids(s.players[1].collection).join() === ids(ks).join(),
    "shalla protection: all 4 K cards untouched in the victim's collection");
  ok(s.players[1].shallas.length === 0, "shalla protection: victim sets unchanged");
}

// ---------- steal completing a shalla for the thief banks it ----------
{
  const s = rig(3, 0);
  s.players[0].collection = [C("8", 0), C("8", 1)]; // thief already holds two 8 suits
  const d8 = C("8", 2);
  s.players[1].collection = [C("A", 0), d8];         // stealable third suit on top
  const played = C("8", 3);                          // fourth suit, played
  s.players[0].hand = [played];
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.event.stolen === 1, "thief shalla: the 8 was stolen");
  ok(r.event.shallas.length === 1 && r.event.shallas[0].rank === "8" && r.event.shallas[0].pts === 12,
    "thief shalla: extractShallas banked the completed 8 set (12 pts)");
  ok(s.players[0].shallas.length === 1 && s.players[0].collection.length === 0,
    "thief shalla: set moved out of the thief's collection");
}

// ---------- 2P steal regression ----------
{
  const s = rig(2, 0);
  const hQ = C("Q", 1), dQ = C("Q", 2);
  s.players[1].collection = [C("10", 0), hQ, dQ];
  s.players[1].lastTake = [hQ, dQ];
  const played = C("Q", 0);
  s.players[0].hand = [played];
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.ok && r.event.kind === "steal" && r.event.stolen === 2, "2P regression: steal of 2 works as before");
  ok(JSON.stringify(r.event.steals) === JSON.stringify([{ seat: 1, n: 2 }]),
    "2P regression: event.steals = [{seat:1,n:2}]");
  ok(s.players[1].collection.length === 1 && s.players[1].lastTake.length === 0,
    "2P regression: victim collection/lastTake as before");
  ok(ids(s.players[0].collection).join() === ids([dQ, hQ, played]).join(),
    "2P regression: batch order unchanged");
}

// ---------- steal counts as an external match: own run joins at 3P ----------
{
  const s = rig(3, 0);
  const s4 = C("4", 0), own9 = C("9", 0);
  s.players[0].collection = [s4, own9];              // own top run: one 9
  const c9 = C("9", 3);
  s.players[1].collection = [C("2", 0), c9];         // the ONLY external match: a steal
  const played = C("9", 2);
  s.players[0].hand = [played];
  const take = engine.computeTake(s, 0, played);
  ok(take && take.groundTakes.length === 0 && take.steals.length === 1 && take.ownRun.length === 1,
    "3P own-join: computeTake fires on a steal alone, own run offered");
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.event.kind === "steal" && r.event.ownJoined === 1, "3P own-join: own top run joined via the steal");
  ok(ids(s.players[0].collection).join() === ids([s4, c9, own9, played]).join(),
    "3P own-join: collection is below-card, stolen, own run, played card");
}

// ---------- no match anywhere still trails (null take at 3P) ----------
{
  const s = rig(3, 0);
  s.players[1].collection = [C("9", 0)];
  s.players[2].collection = [C("K", 1)];
  const played = C("5", 2);
  s.players[0].hand = [played];
  ok(engine.computeTake(s, 0, played) === null, "3P no-match: computeTake returns null");
  const r = engine.resolvePlay(s, 0, played.id);
  ok(r.event.kind === "trail" && r.event.stolen === 0 && r.event.steals.length === 0,
    "3P no-match: card trails, steals empty");
  ok(ids(s.players[0].ground).join() === ids([played]).join(), "3P no-match: card on own ground pile");
}

console.log("\ntest-steal: " + (checks - failures) + "/" + checks + " checks passed");
console.log(failures === 0 ? "ALL STEAL TESTS PASSED" : failures + " FAILURES");
process.exit(failures ? 1 : 0);
