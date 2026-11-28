"use strict";
// شلّح SHALLAH — online server: rooms by code, WebSocket.
// Same architecture as the khasrana server: the server is the referee,
// it deals and validates every play with the rules engine, and it never
// sends a player another player's hand cards (collections are likewise
// private except the public top card, count, last-take batch and the
// banked shalla sets, which is exactly what the table shows).
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const engine = require("./engine");
const bot = require("./bot");
const BOT_LEVELS = ["easy", "medium", "hard", "pro"];
const THEME_ID = /^[tc]([1-9]|10)$/;
function cleanTheme(t) {
  if (!t || typeof t !== "object") return null;
  if (!THEME_ID.test(String(t.table || "")) || !THEME_ID.test(String(t.cards || ""))) return null;
  return { table: String(t.table), cards: String(t.cards) };
}

const PORT = process.env.PORT || 8080;
const BOT_DELAY = process.env.BOT_DELAY_MS ? parseInt(process.env.BOT_DELAY_MS, 10) : 900;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const rooms = new Map();

function newCode() {
  let code;
  do {
    code = "";
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  } while (rooms.has(code));
  return code;
}
const newToken = () => crypto.randomBytes(18).toString("hex");
const cleanName = (n) => String(n || "").trim().slice(0, 20) || "لاعب";

function publicState(room, viewerSeat) {
  const S = room.state;
  const base = {
    t: "state", phase: room.phase, code: room.code, size: room.size, target: room.target, theme: room.theme,
    turnTime: room.turnTime,
    turnEndsIn: room.phase === "playing" && room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : null,
    yourSeat: viewerSeat, host: room.hostSeat,
    seats: room.seats.map((s) => ({ name: s.name, connected: s.connected })),
  };
  if (!S) return base;
  base.cycle = S.cycle;
  base.turn = S.turn;
  base.starter = S.starter;
  base.deckCount = S.deck.length;
  base.lastCapturer = S.lastCapturer;
  base.lastEvent = room.lastEvent || null;
  base.grounds = S.players.map((p) => p.ground); // ground cards are face-up/public
  base.players = S.players.map((p, i) => ({
    name: p.name, handCount: p.hand.length,
    groundTop: engine.topOf(p.ground), groundCount: p.ground.length,
    collTop: engine.topOf(p.collection), collCount: p.collection.length,
    lastTake: p.lastTake, shallas: p.shallas, bankedPts: engine.shallaPts(p),
    total: p.total,
    connected: room.seats[i] ? room.seats[i].connected : false,
    bot: room.seats[i] ? !!room.seats[i].bot : false,
  }));
  base.yourHand = S.players[viewerSeat] ? S.players[viewerSeat].hand : [];
  if (room.summary) base.cycleSummary = room.summary;
  return base;
}

function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(room) {
  room.seats.forEach((s, i) => { if (s.ws) send(s.ws, publicState(room, i)); });
}
function broadcastLobby(room) {
  room.seats.forEach((s) => {
    if (s.ws) send(s.ws, {
      t: "lobby", code: room.code, size: room.size, target: room.target, host: room.hostSeat,
      listed: room.listed, botDifficulty: room.botDifficulty, theme: room.theme, turnTime: room.turnTime,
      humans: room.seats.filter((x) => x.name && !x.bot).length,
      seats: room.seats.map((x) => ({ name: x.name, connected: x.connected, bot: !!x.bot })),
      canStart: room.seats.every((x) => x.name) && room.hostSeat !== -1,
    });
  });
}

function seatOf(room, ws) { return room.seats.findIndex((s) => s.ws === ws); }

function startMatch(room) {
  room.state = engine.newMatch(room.seats.map((s) => s.name), room.target);
  room.summary = null;
  room.lastEvent = null;
  engine.startCycle(room.state);
  room.phase = "playing";
  syncTurn(room);
  broadcast(room);
}

// Apply one play (human, bot, or the turn-timer auto-play) and broadcast.
function applyPlay(room, seat, cardId) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  room.turnEpoch++;
  const res = engine.resolvePlay(room.state, seat, cardId);
  if (!res.ok) return res;
  room.lastEvent = res.event;
  if (res.cycleOver) {
    room.summary = res.cycleOver;
    room.phase = res.cycleOver.matchOver ? "matchOver" : "cycleOver";
    room.turnDeadline = null;
  }
  syncTurn(room);
  broadcast(room);
  return res;
}

// After every broadcast: let a bot seat move, and (re)arm the human turn clock.
function syncTurn(room) {
  maybeBotTurn(room);
  armTurnTimer(room);
}

// The per-turn clock: if a human does not play in time, the computer plays for them.
function armTurnTimer(room) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  room.turnDeadline = null;
  if (room.phase !== "playing" || !room.state) return;
  const seat = room.state.turn;
  if (!room.seats[seat] || room.seats[seat].bot) return;
  const epoch = ++room.turnEpoch;
  room.turnDeadline = Date.now() + room.turnTime * 1000;
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    if (room.turnEpoch !== epoch || room.phase !== "playing" || !room.state) return;
    if (!rooms.has(room.code) || room.state.turn !== seat) return;
    const cardId = bot.chooseCard(room.state, seat, room.botDifficulty);
    if (cardId === null) return;
    applyPlay(room, seat, cardId);
  }, room.turnTime * 1000);
  room.turnTimer.unref?.();
}

// If the current turn belongs to a computer seat, schedule its move.
function maybeBotTurn(room) {
  if (room.phase !== "playing" || !room.state) return;
  const seat = room.state.turn;
  if (!room.seats[seat] || !room.seats[seat].bot) return;
  if (room.botTimer) return;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    if (room.phase !== "playing" || !room.state) return;
    if (!rooms.has(room.code)) return;
    const cardId = bot.chooseCard(room.state, seat, room.botDifficulty);
    if (cardId === null) return;
    applyPlay(room, seat, cardId);
  }, BOT_DELAY + Math.floor(Math.random() * 400));
  room.botTimer.unref?.();
}

const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Shallah server OK — rooms: " + rooms.size);
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  let myRoom = null;

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    const err = (error, code) => send(ws, { t: "error", error, code: code || "err" });

    if (m.t === "list") {
      const open = [];
      rooms.forEach((r) => {
        if (r.phase !== "lobby" || !r.listed) return;
        const joined = r.seats.filter((s) => s.name).length;
        if (joined >= r.size) return;
        open.push({ code: r.code, host: r.seats[r.hostSeat] ? r.seats[r.hostSeat].name : "", size: r.size, target: r.target, joined });
      });
      send(ws, { t: "rooms", rooms: open });
      return;
    }

    if (m.t === "create") {
      const size = [2, 3, 4].includes(m.size) ? m.size : 2;
      const room = {
        code: newCode(), size, hostSeat: 0, phase: "lobby",
        target: [101, 151, 201].includes(m.target) ? m.target : 101,
        listed: m.listed !== false, botDifficulty: BOT_LEVELS.includes(m.botDifficulty) ? m.botDifficulty : "medium",
        botTimer: null, theme: cleanTheme(m.theme),
        turnTime: [10, 20, 30, 60].includes(m.turnSeconds) ? m.turnSeconds
          : [10, 20, 30, 60].includes(m.turnTime) ? m.turnTime : 20,
        turnTimer: null, turnDeadline: null, turnEpoch: 0,
        seats: Array.from({ length: size }, () => ({ name: null, token: null, ws: null, connected: false, bot: false })),
        state: null, summary: null, lastEvent: null, createdAt: Date.now(),
      };
      room.seats[0] = { name: cleanName(m.name), token: newToken(), ws, connected: true };
      rooms.set(room.code, room);
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: 0, token: room.seats[0].token, size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "join") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) return err("الغرفة دي مش موجودة — اتأكد من الكود.", "no-room");
      if (room.phase !== "lobby") return err("اللعبة في الغرفة دي بدأت خلاص.", "started");
      const free = room.seats.findIndex((s) => !s.name);
      if (free < 0) return err("الغرفة دي كاملة.", "full");
      room.seats[free] = { name: cleanName(m.name), token: newToken(), ws, connected: true };
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: free, token: room.seats[free].token, size: room.size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "rejoin") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) return err("الغرفة دي مش موجودة.", "no-room");
      const idx = room.seats.findIndex((s) => s.token && s.token === m.token);
      if (idx < 0) return err("مش لاقي مقعدك في الغرفة دي.", "no-seat");
      if (room.seats[idx].ws && room.seats[idx].ws !== ws) { try { room.seats[idx].ws.close(); } catch { } }
      room.seats[idx].ws = ws;
      room.seats[idx].connected = true;
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: idx, token: room.seats[idx].token, size: room.size });
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      return;
    }

    if (!myRoom) return err("لازم تدخل غرفة الأول.", "no-room-yet");
    const room = myRoom;
    const seat = seatOf(room, ws);
    if (seat < 0) return err("مش لاقي مقعدك.", "no-seat");

    if (m.t === "theme") {
      if (seat !== room.hostSeat) return;
      const th = cleanTheme(m.theme);
      if (!th) return;
      room.theme = th;
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      return;
    }

    if (m.t === "botDifficulty") {
      if (room.phase !== "lobby" || seat !== room.hostSeat) return;
      if (BOT_LEVELS.includes(m.level)) { room.botDifficulty = m.level; broadcastLobby(room); }
      return;
    }

    if (m.t === "start") {
      if (room.phase !== "lobby") return;
      if (seat !== room.hostSeat) return err("صاحب الغرفة بس هو اللي يقدر يبدأ.", "not-host");
      if (!room.seats.every((s) => s.name)) {
        if (m.bots === true) {
          const humans = room.seats.filter((s) => s.name && !s.bot).length;
          if (humans < 2) return err("محتاج لاعب تاني حقيقي على الأقل عشان تبدأ بالكمبيوتر.", "need-humans");
          let bn = 0;
          room.seats.forEach((s) => {
            if (!s.name) { bn++; s.name = "كمبيوتر " + bn; s.bot = true; s.connected = true; s.token = null; s.ws = null; }
          });
        } else {
          return err("لسه في كراسي فاضية — استنى لما الغرفة تكمل، أو ابدأ وكمّل الباقي كمبيوتر.", "not-full");
        }
      }
      startMatch(room);
      return;
    }

    if (m.t === "play") {
      if (room.phase !== "playing" || !room.state) return;
      if (room.state.turn !== seat) return err("مش دورك.", "not-turn");
      const res = applyPlay(room, seat, m.cardId);
      if (!res.ok) return err(res.error, res.code);
      return;
    }

    if (m.t === "nextCycle" || m.t === "nextRound") {
      if (room.phase !== "cycleOver" || !room.state) return;
      room.summary = null;
      room.lastEvent = null;
      engine.startCycle(room.state);
      room.phase = "playing";
      syncTurn(room);
      broadcast(room);
      return;
    }

    if (m.t === "newMatch") {
      if (room.phase !== "matchOver") return;
      if (seat !== room.hostSeat) return err("صاحب الغرفة بس هو اللي يقدر يعيد المباراة.", "not-host");
      startMatch(room);
      return;
    }

    if (m.t === "leave") {
      handleLeave(room, seat, ws);
      myRoom = null;
      return;
    }
  });

  ws.on("close", () => {
    if (!myRoom) return;
    const seat = seatOf(myRoom, ws);
    if (seat >= 0) {
      myRoom.seats[seat].connected = false;
      myRoom.seats[seat].ws = null;
      if (myRoom.phase === "lobby") broadcastLobby(myRoom); else broadcast(myRoom);
      scheduleCleanup(myRoom);
    }
  });
});

function handleLeave(room, seat, ws) {
  if (room.phase === "lobby") {
    room.seats[seat] = { name: null, token: null, ws: null, connected: false, bot: false };
    if (room.seats.every((s) => !s.name)) { rooms.delete(room.code); return; }
    if (room.hostSeat === seat) room.hostSeat = room.seats.findIndex((s) => s.name);
    broadcastLobby(room);
  } else {
    room.seats[seat].connected = false;
    room.seats[seat].ws = null;
    broadcast(room);
    scheduleCleanup(room);
  }
}

function scheduleCleanup(room) {
  setTimeout(() => {
    if (room.seats.every((s) => s.bot || !s.connected)) rooms.delete(room.code);
  }, 30 * 60 * 1000).unref?.();
}

// keepalive
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) { try { ws.terminate(); } catch { } return; }
    ws.isAlive = false;
    try { ws.ping(); } catch { }
  });
}, 30000).unref?.();

server.listen(PORT, () => console.log("Shallah server listening on :" + PORT));
