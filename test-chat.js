"use strict";
// شلّح — in-room text chat tests. Boots the real server on a local port:
//  (1) a chat message is relayed to EVERY seat (sender included) with the
//      sender's seat + name
//  (2) a blocked link earns the SENDER ONLY a chat-blocked error and is
//      never relayed
//  (3) empty messages are dropped
//  (4) the per-seat 300 ms throttle drops a rapid second message, then
//      lets the next one through once the window has passed
//  (5) chat also works mid-game
// (Ported from khasrana's test-chat.js; the emote cases are dropped —
//  shallah has no emote concept. The server is booted by the test itself,
//  matching shallah's other suites, instead of assuming :8080.)
const { spawn } = require("child_process");
const http = require("http");
const WebSocket = require("ws");

const PORT = 8396;
const URL = "ws://localhost:" + PORT;
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await wait(100);
  }
  console.log("  (timed out waiting: " + label + ")");
  return false;
}

async function startServer() {
  const child = spawn("node", ["server.js"], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), BOT_DELAY_MS: "50" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write("[server] " + d));
  let healthy = false;
  const probe = setInterval(() => {
    http.get("http://localhost:" + PORT + "/health", (res) => { if (res.statusCode === 200) healthy = true; res.resume(); }).on("error", () => { });
  }, 150);
  const up = await waitFor(() => healthy, 8000, "server boot");
  clearInterval(probe);
  if (!up) { console.log("server did not boot"); child.kill(); process.exit(2); }
  return child;
}

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL);
    const c = { name, ws, seat: -1, code: null, chats: [], errors: [] };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "chat") c.chats.push(m);
      if (m.t === "error") c.errors.push(m);
    });
    ws.on("open", () => resolve(c));
  });
}

async function main() {
  const server = await startServer();
  try {
    const A = await client("راشد");
    A.ws.send(JSON.stringify({ t: "create", name: "راشد", size: 2 }));
    await waitFor(() => A.code, 3000, "room created");
    const B = await client("صاحب");
    B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "صاحب" }));
    await waitFor(() => B.seat === 1, 3000, "B joined");

    // (1) normal relay to both players
    A.ws.send(JSON.stringify({ t: "chat", text: "يلا بينا نلعب 😄" }));
    await wait(400);
    ok(B.chats.some((c) => c.text.includes("يلا بينا") && c.seat === 0 && c.name === "راشد"), "chat reaches the other player with name and seat");
    ok(A.chats.some((c) => c.text.includes("يلا بينا")), "chat echoes back to the sender too");

    // (2) blocked link: sender-only chat-blocked error, no relay anywhere
    const aChats = A.chats.length, bChats = B.chats.length, aErrs = A.errors.length;
    A.ws.send(JSON.stringify({ t: "chat", text: "ادخل www.google.com" }));
    await wait(400);
    ok(A.errors.length === aErrs + 1 && A.errors[A.errors.length - 1].code === "chat-blocked", "blocked link earns the sender a chat-blocked error");
    ok(B.errors.length === 0, "the blocked error goes to the sender only");
    ok(A.chats.length === aChats && B.chats.length === bChats, "blocked message is not relayed to anyone");

    // (3) empty messages are dropped
    A.ws.send(JSON.stringify({ t: "chat", text: "   " }));
    await wait(300);
    ok(B.chats.length === bChats, "empty chat messages are dropped");

    // (4) per-seat 300 ms throttle: rapid second message dropped, later one passes
    B.ws.send(JSON.stringify({ t: "chat", text: "واحد" }));
    B.ws.send(JSON.stringify({ t: "chat", text: "اتنين" }));
    await wait(400);
    ok(A.chats.filter((c) => c.seat === 1).length === 1 && A.chats.some((c) => c.text === "واحد"), "rapid second chat from the same seat is throttled");
    B.ws.send(JSON.stringify({ t: "chat", text: "تلاتة" }));
    await wait(400);
    ok(A.chats.some((c) => c.text === "تلاتة"), "chat passes again after the throttle window");

    // (5) chat also works mid-game
    A.ws.send(JSON.stringify({ t: "start" }));
    await wait(600);
    await wait(400); // stay clear of B's throttle window from (4)
    B.ws.send(JSON.stringify({ t: "chat", text: "بالتوفيق" }));
    await wait(400);
    ok(A.chats.some((c) => c.text === "بالتوفيق"), "chat also works mid-game");
  } finally {
    server.kill();
  }

  console.log(failures === 0 ? "\nALL CHAT TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
