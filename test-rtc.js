"use strict";
// شلّح — WebRTC voice signaling tests. Boots the real server on a local
// port: signaling is relayed between roommates only, and only when it is
// well-formed —
//  (1) a valid offer is relayed to the target seat with the sender's seat
//  (2) an ICE candidate is relayed back the other way
//  (3) an unknown data.kind is dropped
//  (4) self-addressed and out-of-range targets are dropped
//  (5) an oversized data payload (>= 16384 JSON chars) is dropped
//  (6) signaling addressed to a BOT seat is dropped
// Invalid signaling is dropped SILENTLY (no error reply), exactly like
// khasrana. (Ported from khasrana's test-rtc.js; the server is booted by
// the test itself, matching shallah's other suites, instead of assuming
// :8080. The bot case uses a 3P room filled by `start {bots:true}` —
// shallah's way of minting a bot seat.)
const { spawn } = require("child_process");
const http = require("http");
const WebSocket = require("ws");

const PORT = 8397;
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
    const c = { name, ws, seat: -1, code: null, rtc: [], errors: [] };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "rtc") c.rtc.push(m);
      if (m.t === "error") c.errors.push(m);
    });
    ws.on("open", () => resolve(c));
  });
}

async function main() {
  const server = await startServer();
  try {
    const A = await client("أ");
    A.ws.send(JSON.stringify({ t: "create", name: "أ", size: 3 }));
    await waitFor(() => A.code, 3000, "room created");
    const B = await client("ب");
    B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "ب" }));
    await waitFor(() => B.seat === 1, 3000, "B joined");

    // (1) valid offer relayed
    A.ws.send(JSON.stringify({ t: "rtc", to: 1, data: { kind: "offer", sdp: "fake-sdp" } }));
    await wait(300);
    ok(B.rtc.some((r) => r.from === 0 && r.data && r.data.sdp === "fake-sdp"), "offer relayed to the roommate with sender seat");

    // (2) ICE candidate relayed back
    B.ws.send(JSON.stringify({ t: "rtc", to: 0, data: { kind: "candidate", candidate: "fake-ice" } }));
    await wait(300);
    ok(A.rtc.some((r) => r.from === 1 && r.data && r.data.candidate === "fake-ice"), "ICE candidate relayed back");

    // (3) unknown kind dropped — silently
    A.ws.send(JSON.stringify({ t: "rtc", to: 1, data: { kind: "pwn", sdp: "x" } }));
    await wait(300);
    ok(B.rtc.length === 1, "signaling with an unknown kind is dropped");
    ok(A.errors.length === 0, "invalid signaling gets no error reply (silent drop)");

    // (4) self / out-of-range targets dropped
    A.ws.send(JSON.stringify({ t: "rtc", to: 9, data: { kind: "offer" } }));
    A.ws.send(JSON.stringify({ t: "rtc", to: 0, data: { kind: "offer" } }));
    A.ws.send(JSON.stringify({ t: "rtc", to: -1, data: { kind: "offer" } }));
    A.ws.send(JSON.stringify({ t: "rtc", to: "1", data: { kind: "offer" } }));
    await wait(300);
    ok(B.rtc.length === 1 && A.rtc.length === 1, "self-addressed, out-of-range and non-integer targets are dropped");

    // (5) oversized data payload dropped (frame itself stays under the
    // 64 KiB ws cap, so only the rtc size check can stop it)
    A.ws.send(JSON.stringify({ t: "rtc", to: 1, data: { kind: "offer", sdp: "x".repeat(20000) } }));
    await wait(300);
    ok(B.rtc.length === 1, "oversized signaling payload is dropped");

    // (6) signaling to a bot seat dropped: fill seat 2 with a bot and
    // address it — neither human may see anything new.
    A.ws.send(JSON.stringify({ t: "start", bots: true }));
    await wait(600);
    A.ws.send(JSON.stringify({ t: "rtc", to: 2, data: { kind: "offer", sdp: "for-the-bot" } }));
    await wait(300);
    ok(A.rtc.length === 1 && B.rtc.length === 1, "signaling addressed to a bot seat is dropped");
  } finally {
    server.kill();
  }

  console.log(failures === 0 ? "\nALL RTC TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
