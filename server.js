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
const recordsModule = require("./records");
const { chatBlocked } = require("./chatfilter");
// Trusted match records (Supabase): fully inert unless SUPABASE_URL +
// SUPABASE_SERVICE_KEY are set in the environment — see records.js and
// RECORDS_NOTES.md. The service key lives ONLY in the server
// environment: never in code, never in a repo, never in a log.
const records = recordsModule.fromEnv();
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

// ---- Origin allowlist (mirrors khasrana-server's audit-T8 policy) ----
// The game is served from GitHub Pages and from inside the Android app
// (file:// WebView); local test clients connect from localhost. Browser
// connections from any other origin are refused at the handshake (403).
// To allow a future custom domain, add its exact origin (scheme + host,
// no path) to ALLOWED_ORIGINS — one line.
const ALLOWED_ORIGINS = [
  "https://ekaa2010.github.io",
  "https://shallah-server.onrender.com",
];
function verifyClient(info, cb) {
  const origin = info.origin || (info.req && info.req.headers ? info.req.headers.origin : null);
  // No Origin header at all (native tooling, the Node test suites) is allowed.
  if (!origin) return cb(true);
  // Android WebView serialises the opaque file:// origin as the literal
  // string "null" on WebSocket handshakes — without this line the app
  // itself is refused (khasrana's v15 incident: omitting it killed room
  // creation in the APK within the hour). Sandboxed web contexts send
  // the same value; the payload/rate limits below are the load-bearing
  // protections.
  if (origin === "null") return cb(true);
  if (origin === "file://") return cb(true);
  if (ALLOWED_ORIGINS.includes(origin)) return cb(true);
  try {
    const u = new URL(origin);
    if ((u.protocol === "http:" || u.protocol === "https:") &&
        (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1")) return cb(true);
  } catch { /* fall through to refusal */ }
  return cb(false, 403, "Forbidden origin");
}

// ---- Abuse caps (mirrors khasrana-server's SD-09/T8 guard set) ----
// khasrana's numbers are used where it has them (MAX_ROOMS 500, 3 room
// creates per socket, 100 messages / 10s per connection, 64 KiB max
// payload, >10 failed joins / minute / IP closes the socket). The two
// caps khasrana does not have — a global concurrent-connection ceiling
// and per-IP limits — use the SHALLAH_* defaults documented in the
// README; all are env-tunable. IPs are the socket's remoteAddress (the
// same source khasrana uses; x-forwarded-for is never trusted).
function envInt(name, dflt) {
  const v = parseInt(process.env[name] || "", 10);
  return Number.isInteger(v) && v > 0 ? v : dflt;
}
const MAX_ROOMS = envInt("SHALLAH_MAX_ROOMS", 500);
const MAX_PAYLOAD = envInt("SHALLAH_MAX_PAYLOAD", 65536);
const MSG_RATE_LIMIT = envInt("SHALLAH_MSG_RATE_LIMIT", 100);
const MSG_RATE_WINDOW_MS = envInt("SHALLAH_MSG_RATE_WINDOW_MS", 10 * 1000);
const MAX_CONNECTIONS = envInt("SHALLAH_MAX_CONNECTIONS", 1000);
const MAX_CONN_PER_IP = envInt("SHALLAH_MAX_CONN_PER_IP", 50);
const CREATE_PER_IP_LIMIT = envInt("SHALLAH_CREATE_PER_IP_LIMIT", 20);
const CREATE_PER_IP_WINDOW_MS = envInt("SHALLAH_CREATE_PER_IP_WINDOW_MS", 10 * 60 * 1000);

const connPerIp = new Map();   // ip -> live connection count
const createsPerIp = new Map(); // ip -> [create timestamps]
// Failed-join throttle: room codes are only 4 characters, so blind
// code-guessing is choked off per source IP — more than 10 bad-code
// joins inside a minute closes the offending socket.
const joinFailures = new Map(); // ip -> [timestamps]
function noteJoinFailure(ip) {
  const now = Date.now();
  const arr = (joinFailures.get(ip) || []).filter((t) => now - t < 60 * 1000);
  arr.push(now);
  joinFailures.set(ip, arr);
  return arr.length > 10;
}
// Periodic reap so the per-IP maps cannot grow for the life of the
// process (khasrana folds this into its unified lifecycle sweep).
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of joinFailures) {
    const fresh = arr.filter((t) => now - t < 60 * 1000);
    if (!fresh.length) joinFailures.delete(ip); else if (fresh.length !== arr.length) joinFailures.set(ip, fresh);
  }
  for (const [ip, arr] of createsPerIp) {
    const fresh = arr.filter((t) => now - t < CREATE_PER_IP_WINDOW_MS);
    if (!fresh.length) createsPerIp.delete(ip); else if (fresh.length !== arr.length) createsPerIp.set(ip, fresh);
  }
}, 60 * 1000).unref?.();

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

// Send the same object to every seat's socket (chat) — unlike broadcast(),
// which builds a per-seat game state for each viewer.
function broadcastAll(room, obj) {
  room.seats.forEach((s) => { if (s.ws) send(s.ws, obj); });
}
// The WebRTC signaling kinds the client sends inside {t:"rtc"} payloads.
const RTC_KINDS = ["hello", "voice-on", "voice-off", "offer", "answer", "ice", "candidate"];

// ---- Accounts: attach a validated Supabase identity to a seat ----
// The v2 client sends its Supabase access token (authToken) with the
// create / join / rejoin / play messages. The token itself proves
// nothing — records.validateToken asks the Supabase Auth API who it
// belongs to, and only that answer is trusted. The async result is
// applied ONLY if the seat is still occupied by the same seat object
// when it returns (seat objects are replaced wholesale on leave/join),
// so a slow check can never stamp the previous occupant's account onto
// a new one. Bots and token-less players simply never get a userId,
// and therefore never produce records.
function attachAuth(room, idx, m) {
  if (!records.enabled) return;
  const s = room.seats[idx];
  if (!s || s.bot || !m || !m.authToken) return;
  s.authToken = String(m.authToken).slice(0, 2000);
  const seatObj = s;
  records.validateToken(s.authToken).then((uid) => {
    if (!uid) return;
    if (room.seats[idx] !== seatObj) return;
    seatObj.userId = uid;
  }).catch(() => { });
}

// When an online match ends, write one trusted record per signed-in
// human seat. Result semantics are SHALLAH's (highest total wins —
// the mirror image of khasrana's reversed game):
//   winner >= 0  — that seat won; everyone else lost.
//   winner === -2 — tie at the top: the seats sitting on the best
//                   total drew, the rest lost. winner_name stays null
//                   on any tie (khasrana audit T6 convention).
// The match_key is minted once per match in startMatch, so every
// retry/recovery of these records re-delivers under the same key and
// the record_match ledger applies each exactly once.
function recordMatchResults(room, summary) {
  if (!records.enabled || !summary || !summary.matchOver || !room.matchKey) return;
  const totals = summary.totals || [];
  if (!totals.length) return;
  const winnerSeat = summary.winner;
  const best = Math.max(...totals);
  const players = totals.map((score, i) => ({
    name: room.seats[i] ? room.seats[i].name : "لاعب",
    score,
  }));
  const winnerName = winnerSeat >= 0 && room.seats[winnerSeat] ? room.seats[winnerSeat].name : null;
  room.seats.forEach((s, i) => {
    if (!s || s.bot || !s.userId) return;
    let result;
    if (winnerSeat >= 0) result = i === winnerSeat ? "win" : "loss";
    else result = totals[i] === best ? "tie" : "loss";
    records.record({
      matchKey: room.matchKey, userId: s.userId, result, players,
      myScore: totals[i], winnerName, mode: "online",
    }).catch((e) => console.error("[records] record failed for seat " + i + ":", e && e.message ? e.message : e));
  });
}

function startMatch(room) {
  // One stable match key per match (rematches mint a fresh one), so
  // re-delivery of this match's records is idempotent per player.
  room.matchKey = crypto.randomUUID();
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
    if (res.cycleOver.matchOver) recordMatchResults(room, res.cycleOver);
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
    // Trusted-records state (mirrors khasrana's health format):
    // "records:off" while unconfigured, otherwise "records:ok" — or
    // the DEGRADED marker while record_match is known to be missing —
    // plus the durable pending-queue depth.
    res.end("Shallah server OK — rooms: " + rooms.size + (records.enabled
      ? (records.isDegraded() ? " records:DEGRADED (record_match migration missing)" : " records:ok") + " pending:" + records.pendingCount()
      : " records:off"));
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, verifyClient });

wss.on("connection", (ws, req) => {
  const clientIp = (req && req.socket && req.socket.remoteAddress) || "unknown";
  // Global + per-IP concurrent-connection caps: refuse the socket
  // before any handler runs.
  if (wss.clients.size > MAX_CONNECTIONS || (connPerIp.get(clientIp) || 0) >= MAX_CONN_PER_IP) {
    console.warn("[guards] connection cap hit from " + clientIp + " — terminating socket");
    try { ws.terminate(); } catch { }
    return;
  }
  connPerIp.set(clientIp, (connPerIp.get(clientIp) || 0) + 1);
  ws.isAlive = true;
  // REQUIRED with maxPayload: when a frame exceeds the limit the ws
  // library emits an 'error' event on the socket and terminates just
  // that connection — but with no 'error' listener attached, Node turns
  // it into an uncaught exception and the whole process dies (one big
  // frame would take every room down). Swallow per-socket errors here;
  // the close handler below still runs the normal seat bookkeeping.
  ws.on("error", () => { });
  ws.on("pong", () => { ws.isAlive = true; });
  let myRoom = null;
  let roomsCreated = 0; // per-socket room-creation cap (khasrana: 3)
  // Per-connection message-rate ceiling: every frame counts, valid or
  // not. Legit play is a handful of messages a second at most; past
  // the ceiling the socket is simply terminated.
  let msgWindowStart = Date.now();
  let msgCount = 0;

  ws.on("message", (raw) => {
    const nowMs = Date.now();
    if (nowMs - msgWindowStart >= MSG_RATE_WINDOW_MS) { msgWindowStart = nowMs; msgCount = 0; }
    msgCount++;
    if (msgCount > MSG_RATE_LIMIT) {
      console.warn("[guards] message-rate ceiling hit (" + MSG_RATE_LIMIT + "/" + MSG_RATE_WINDOW_MS + "ms) — terminating a socket from " + clientIp);
      try { ws.terminate(); } catch { }
      return;
    }
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    // Malformed-message guard: valid JSON that is not a plain object
    // (null, a string, an array…) used to throw on the first m.t read
    // and crash the process. Drop it instead.
    if (!m || typeof m !== "object" || Array.isArray(m)) return;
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
      // Global room cap: per-socket/per-IP caps alone let a crowd of
      // sockets mint rooms without bound and grow the rooms map forever.
      if (rooms.size >= MAX_ROOMS) return err("السيرفر مليان غرف دلوقتي — جرب كمان شوية.", "server-full");
      if (roomsCreated >= 3) return err("وصلت لحد إنشاء الغرف من الاتصال ده — اقفل وافتح من جديد لو محتاج غرفة تانية.", "too-many-rooms");
      // Per-IP room-creation cap over a time window.
      const nowC = Date.now();
      const recent = (createsPerIp.get(clientIp) || []).filter((t) => nowC - t < CREATE_PER_IP_WINDOW_MS);
      if (recent.length >= CREATE_PER_IP_LIMIT) { createsPerIp.set(clientIp, recent); return err("وصلت لحد إنشاء الغرف — جرب كمان شوية.", "too-many-rooms"); }
      recent.push(nowC);
      createsPerIp.set(clientIp, recent);
      roomsCreated++;
      const size = [2, 3, 4].includes(m.size) ? m.size : 2;
      const room = {
        code: newCode(), size, hostSeat: 0, phase: "lobby",
        target: [101, 151, 201].includes(m.target) ? m.target : 101,
        listed: m.listed !== false, botDifficulty: BOT_LEVELS.includes(m.botDifficulty) ? m.botDifficulty : "medium",
        botTimer: null, theme: cleanTheme(m.theme),
        turnTime: [10, 20, 30, 60].includes(m.turnSeconds) ? m.turnSeconds
          : [10, 20, 30, 60].includes(m.turnTime) ? m.turnTime : 20,
        turnTimer: null, turnDeadline: null, turnEpoch: 0,
        seats: Array.from({ length: size }, () => ({ name: null, token: null, ws: null, connected: false, bot: false, authToken: null, userId: null })),
        state: null, summary: null, lastEvent: null, createdAt: Date.now(), matchKey: null,
      };
      room.seats[0] = { name: cleanName(m.name), token: newToken(), ws, connected: true, authToken: null, userId: null };
      attachAuth(room, 0, m);
      rooms.set(room.code, room);
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: 0, token: room.seats[0].token, size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "join") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) {
        if (noteJoinFailure(clientIp)) { try { ws.close(); } catch { } }
        return err("الغرفة دي مش موجودة — اتأكد من الكود.", "no-room");
      }
      if (room.phase !== "lobby") return err("اللعبة في الغرفة دي بدأت خلاص.", "started");
      const free = room.seats.findIndex((s) => !s.name);
      if (free < 0) return err("الغرفة دي كاملة.", "full");
      room.seats[free] = { name: cleanName(m.name), token: newToken(), ws, connected: true, authToken: null, userId: null };
      attachAuth(room, free, m);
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
      attachAuth(room, idx, m);
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: idx, token: room.seats[idx].token, size: room.size });
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      return;
    }

    if (!myRoom) return err("لازم تدخل غرفة الأول.", "no-room-yet");
    const room = myRoom;
    const seat = seatOf(room, ws);
    if (seat < 0) return err("مش لاقي مقعدك.", "no-seat");

    if (m.t === "chat") {
      const text = String(m.text || "").trim().slice(0, 200);
      if (!text) return;
      // Chat moderation (rashed 2026-12-03): no links, no profanity. The
      // message is dropped and only the sender is told why.
      const blocked = chatBlocked(text);
      if (blocked) return err("🚫 الرسالة دي مينفعش تتبعت في الشات — الروابط والألفاظ الخارجة ممنوعة.", "chat-blocked");
      const now = Date.now();
      if (room.lastChatAt && room.lastChatAt[seat] && now - room.lastChatAt[seat] < 300) return;
      (room.lastChatAt = room.lastChatAt || {})[seat] = now;
      broadcastAll(room, { t: "chat", seat, name: room.seats[seat].name, text });
      return;
    }

    if (m.t === "rtc") {
      // WebRTC voice signaling: forward the payload to one roommate. The
      // payload shapes are the client's own and do NOT change — but the
      // relay no longer forwards arbitrary data (khasrana audit T17): the
      // payload must be a small object carrying one of the known signaling
      // kinds the client actually sends (hello / voice-on / voice-off /
      // offer / answer / ice; "candidate" is the kind the long-standing
      // rtc test suite uses for the same ICE message).
      const to = m.to;
      if (!Number.isInteger(to) || to === seat || to < 0 || to >= room.size) return;
      const data = m.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      if (!RTC_KINDS.includes(data.kind)) return;
      let dataLen = 0;
      try { dataLen = JSON.stringify(data).length; } catch { return; }
      if (dataLen >= 16384) return;
      const target = room.seats[to];
      if (!target || !target.ws || target.bot) return;
      send(target.ws, { t: "rtc", from: seat, data: m.data });
      return;
    }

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
      attachAuth(room, seat, m);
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
    const n = (connPerIp.get(clientIp) || 1) - 1;
    if (n > 0) connPerIp.set(clientIp, n); else connPerIp.delete(clientIp);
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
    room.seats[seat] = { name: null, token: null, ws: null, connected: false, bot: false, authToken: null, userId: null };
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

records.start();
server.listen(PORT, () => console.log("Shallah server listening on :" + PORT));
