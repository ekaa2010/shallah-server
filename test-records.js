"use strict";
// شلّح — trusted-records tests. Fully OFFLINE: the records module is
// driven against a stubbed fetch (unit scenarios) and against a stub
// Supabase HTTP server (end-to-end scenario), so no live project is
// needed. Covers the durability contract ported from khasrana v22:
//   (1) module fully inert without SUPABASE_URL / SUPABASE_SERVICE_KEY
//   (2) enqueue-before-deliver: the fsync'd outbox holds the record
//       BEFORE the first delivery attempt runs
//   (3) duplicate match_key: one queue entry, applied exactly once
//   (4) HTTP 429 retried, honouring the (capped) Retry-After
//   (5) definitive HTTP 400: dead-lettered loudly, mirror row kept
//   (6) mirror recovery is paginated and adopts a capped page size
//   (7) file-outbox recovery across a restart, then delivery
//   (8) token validation against /auth/v1/user (+ cache, + rejects)
//   (9) boot probe: 404 marks records DEGRADED, P0001 clears it
//  (10) end-to-end: a real online match records exactly one row per
//       signed-in human — and none for a player whose token is invalid
// Run: node test-records.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const { createRecords } = require("./records");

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
function captureLog() {
  const lines = { log: [], warn: [], error: [] };
  return {
    lines,
    log: (...a) => lines.log.push(a.join(" ")),
    warn: (...a) => lines.warn.push(a.join(" ")),
    error: (...a) => lines.error.push(a.join(" ")),
  };
}
const quiet = { log() { }, warn() { }, error() { } };
function fakeRes(status, body, headers) {
  const h = {};
  for (const k of Object.keys(headers || {})) h[k.toLowerCase()] = headers[k];
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() in h ? h[k.toLowerCase()] : null) },
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}
function tmpPaths(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shallah-records-" + tag + "-"));
  return { dir, outbox: path.join(dir, "outbox.jsonl"), dead: path.join(dir, "dead.jsonl") };
}
const baseOpts = (p, extra) => Object.assign({
  sbUrl: "https://stub.supabase.co", serviceKey: "test-service-key",
  outboxPath: p.outbox, deadletterPath: p.dead,
  backoffMs: 5, retryAfterCapMs: 30, maxAttempts: 3, log: quiet,
}, extra || {});
const REC = (over) => Object.assign({
  matchKey: "mk-1", userId: "11111111-1111-1111-1111-111111111111", result: "win",
  players: [{ name: "أ", score: 132 }, { name: "ب", score: 8 }],
  myScore: 132, winnerName: "أ", mode: "online",
}, over || {});

// ---------- (1) inert without env ----------
async function scenarioInert() {
  console.log("\n— (1) inert without configuration —");
  const a = createRecords({ sbUrl: "", serviceKey: "", log: quiet });
  ok(a.enabled === false, "no URL + no key → disabled");
  const b = createRecords({ sbUrl: "https://x.supabase.co", serviceKey: "", log: quiet });
  ok(b.enabled === false, "URL without key → disabled");
  const c = createRecords({ sbUrl: "", serviceKey: "k", log: quiet });
  ok(c.enabled === false, "key without URL → disabled");
  ok((await a.record(REC())) === "off", "record() is a no-op returning 'off'");
  ok((await a.validateToken("a-token-that-is-long-enough")) === null, "validateToken() returns null");
  a.start();
  ok(a.pendingCount() === 0, "start() runs nothing, queue stays empty");
}

// ---------- (2) enqueue-before-deliver ----------
async function scenarioEnqueueFirst() {
  console.log("\n— (2) enqueue-before-deliver ordering —");
  const p = tmpPaths("order");
  let outboxHeldRecordAtRpcTime = false;
  let mirrorDeleteCalled = false;
  const order = [];
  const fetchStub = async (url, opts) => {
    if (url.includes("/rest/v1/pending_records") && opts.method === "POST") { order.push("mirror-upsert"); return fakeRes(201, []); }
    if (url.includes("/rest/v1/pending_records") && opts.method === "DELETE") { mirrorDeleteCalled = true; return fakeRes(200, []); }
    if (url.includes("/rest/v1/rpc/record_match")) {
      order.push("rpc");
      try { outboxHeldRecordAtRpcTime = fs.readFileSync(p.outbox, "utf8").includes("mk-order"); } catch { outboxHeldRecordAtRpcTime = false; }
      return fakeRes(200, "recorded");
    }
    throw new Error("unexpected fetch " + url);
  };
  const rec = createRecords(baseOpts(p, { fetchImpl: fetchStub }));
  const outcome = await rec.record(REC({ matchKey: "mk-order" }));
  ok(outcome === "ok", "record delivered (outcome ok)");
  ok(outboxHeldRecordAtRpcTime, "the fsync'd file outbox already held the record when the first RPC attempt ran");
  ok(order.indexOf("mirror-upsert") !== -1 && order.indexOf("mirror-upsert") < order.indexOf("rpc"), "mirror upsert was attempted before delivery");
  ok(rec.pendingCount() === 0, "queue empty after confirmed delivery");
  ok(mirrorDeleteCalled, "mirror row deleted after confirmed delivery");
  ok(!fs.readFileSync(p.outbox, "utf8").includes("mk-order"), "outbox file no longer holds the delivered record");
}

// ---------- (3) duplicate match_key ----------
async function scenarioDuplicate() {
  console.log("\n— (3) duplicate match_key delivered once —");
  const p = tmpPaths("dup");
  const applied = new Set();
  let rpcCalls = 0;
  const fetchStub = async (url, opts) => {
    if (url.includes("/rest/v1/pending_records")) return fakeRes(opts.method === "POST" ? 201 : 200, []);
    if (url.includes("/rest/v1/rpc/record_match")) {
      rpcCalls++;
      const body = JSON.parse(opts.body);
      const key = body.p_match_key + "|" + body.p_user_id;
      if (applied.has(key)) return fakeRes(200, "duplicate");
      applied.add(key);
      return fakeRes(200, "recorded");
    }
    throw new Error("unexpected fetch " + url);
  };
  const rec = createRecords(baseOpts(p, { fetchImpl: fetchStub }));
  // queue-level dedupe: the same (match_key, user_id) enters once
  const e1 = await rec._test.enqueuePendingRecord(REC({ matchKey: "mk-dup" }));
  const e2 = await rec._test.enqueuePendingRecord(REC({ matchKey: "mk-dup" }));
  ok(e1 === e2 && rec.pendingCount() === 1, "re-enqueueing the same key returns the same single queue entry");
  await rec._test.flushOnce();
  ok(rec.pendingCount() === 0 && applied.size === 1, "flush delivered the queued record exactly once");
  // delivery-level idempotency: a full re-record of the same key is
  // answered 'duplicate' by the RPC and still counts as delivered
  const outcome = await rec.record(REC({ matchKey: "mk-dup" }));
  ok(outcome === "ok" && applied.size === 1 && rec.pendingCount() === 0,
    "re-delivery of the same key is a duplicate: applied once, queue clean (rpc calls: " + rpcCalls + ")");
}

// ---------- (4) 429 retried with Retry-After ----------
async function scenario429() {
  console.log("\n— (4) HTTP 429 retried, Retry-After honoured (capped) —");
  const p = tmpPaths("429");
  let rpcCalls = 0;
  const fetchStub = async (url, opts) => {
    if (url.includes("/rest/v1/pending_records")) return fakeRes(opts.method === "POST" ? 201 : 200, []);
    if (url.includes("/rest/v1/rpc/record_match")) {
      rpcCalls++;
      if (rpcCalls === 1) return fakeRes(429, { message: "rate limited" }, { "retry-after": "10" }); // 10s, capped to 30ms by config
      return fakeRes(200, "recorded");
    }
    throw new Error("unexpected fetch " + url);
  };
  const rec = createRecords(baseOpts(p, { fetchImpl: fetchStub }));
  const t0 = Date.now();
  const outcome = await rec.record(REC({ matchKey: "mk-429" }));
  const elapsed = Date.now() - t0;
  ok(outcome === "ok" && rpcCalls === 2, "429 was retried and the record then delivered");
  ok(elapsed >= 20, "the wait honoured the capped Retry-After (~30ms), not just the 5ms backoff (elapsed " + elapsed + "ms)");
  ok(rec.pendingCount() === 0, "queue empty after the retried delivery");
}

// ---------- (5) definitive 400 → dead-letter ----------
async function scenarioDeadLetter() {
  console.log("\n— (5) definitive HTTP 400 → dead-letter, mirror kept —");
  const p = tmpPaths("dead");
  const logger = captureLog();
  let mirrorDeleteCalled = false;
  const fetchStub = async (url, opts) => {
    if (url.includes("/rest/v1/pending_records") && opts.method === "POST") return fakeRes(201, []);
    if (url.includes("/rest/v1/pending_records") && opts.method === "DELETE") { mirrorDeleteCalled = true; return fakeRes(200, []); }
    if (url.includes("/rest/v1/rpc/record_match")) return fakeRes(400, { code: "P0001", message: "invalid result" });
    throw new Error("unexpected fetch " + url);
  };
  const rec = createRecords(baseOpts(p, { fetchImpl: fetchStub, log: logger }));
  const outcome = await rec.record(REC({ matchKey: "mk-dead" }));
  ok(outcome === "fatal", "definitive 400 classified fatal (no retries wasted)");
  ok(rec.pendingCount() === 0, "record left the pending queue");
  let deadContent = "";
  try { deadContent = fs.readFileSync(p.dead, "utf8"); } catch { }
  ok(deadContent.includes("mk-dead"), "record is in the dead-letter file");
  ok(!mirrorDeleteCalled, "mirror row KEPT for the dead-lettered record");
  ok(logger.lines.error.some((l) => l.includes("DEAD-LETTERED")), "dead-lettering was logged loudly (ERROR)");
  ok(!fs.readFileSync(p.outbox, "utf8").includes("mk-dead"), "outbox file no longer holds the dead-lettered record");
}

// ---------- (6) paginated mirror recovery ----------
async function scenarioPagination() {
  console.log("\n— (6) mirror recovery pagination (provider-capped pages) —");
  const p = tmpPaths("page");
  const rows = [];
  for (let i = 0; i < 5; i++) {
    const rec = REC({ matchKey: "mk-page-" + i, userId: "22222222-2222-2222-2222-22222222222" + i });
    rows.push({ match_key: rec.matchKey, user_id: rec.userId, payload: rec, created_at: new Date(Date.now() - 60000).toISOString() });
  }
  let getCalls = 0;
  const fetchStub = async (url, opts) => {
    if (url.includes("/rest/v1/pending_records") && (!opts || !opts.method || opts.method === "GET")) {
      getCalls++;
      const u = new URL(url);
      const limit = parseInt(u.searchParams.get("limit"), 10);
      const offset = parseInt(u.searchParams.get("offset"), 10);
      const capped = Math.min(limit, 2); // provider caps every page at 2 rows
      return fakeRes(200, rows.slice(offset, offset + capped));
    }
    throw new Error("unexpected fetch " + url);
  };
  const rec = createRecords(baseOpts(p, { fetchImpl: fetchStub }));
  const merged = await rec._test.recoverPendingRecords();
  ok(merged === 5 && rec.pendingCount() === 5, "all 5 mirrored records recovered despite 2-row capped pages (gets: " + getCalls + ")");
  ok(fs.readFileSync(p.outbox, "utf8").trim().split("\n").length === 5, "recovered records were also written into the file outbox");
  const again = await rec._test.recoverPendingRecords();
  ok(again === 0 && rec.pendingCount() === 5, "a second recovery merges nothing twice (deduped by match_key|user_id)");
}

// ---------- (7) file-outbox recovery across a restart ----------
async function scenarioRestartRecovery() {
  console.log("\n— (7) restart recovery from the file outbox —");
  const p = tmpPaths("restart");
  const down = async (url) => { throw new Error("network down"); };
  const a = createRecords(baseOpts(p, { fetchImpl: down, maxAttempts: 2, backoffMs: 1 }));
  const outcome = await a.record(REC({ matchKey: "mk-restart" }));
  ok(outcome === "retry" && a.pendingCount() === 1, "undeliverable record stays queued (not lost) while the provider is down");
  // a brand-new instance over the same files = a restarted process
  const delivered = [];
  const up = async (url, opts) => {
    if (url.includes("/rest/v1/pending_records")) return fakeRes(opts.method === "POST" ? 201 : 200, []);
    if (url.includes("/rest/v1/rpc/record_match")) { delivered.push(JSON.parse(opts.body)); return fakeRes(200, "recorded"); }
    throw new Error("unexpected fetch " + url);
  };
  const b = createRecords(baseOpts(p, { fetchImpl: up }));
  b._test.loadOutboxFromDisk();
  ok(b.pendingCount() === 1, "restarted instance recovered the record from the file outbox");
  await b._test.flushOnce();
  ok(b.pendingCount() === 0 && delivered.length === 1 && delivered[0].p_match_key === "mk-restart",
    "recovered record delivered once, under its original match_key");
}

// ---------- (8) token validation ----------
async function scenarioValidateToken() {
  console.log("\n— (8) identity verification via /auth/v1/user —");
  const p = tmpPaths("auth");
  const UID = "33333333-3333-3333-3333-333333333333";
  let authCalls = 0;
  const fetchStub = async (url, opts) => {
    if (url.includes("/auth/v1/user")) {
      authCalls++;
      const auth = (opts.headers && opts.headers.Authorization) || "";
      if (auth === "Bearer good-token-0123456789") return fakeRes(200, { id: UID });
      return fakeRes(401, { message: "invalid token" });
    }
    throw new Error("unexpected fetch " + url);
  };
  const rec = createRecords(baseOpts(p, { fetchImpl: fetchStub }));
  ok((await rec.validateToken("good-token-0123456789")) === UID, "valid token resolves to its user id");
  ok((await rec.validateToken("good-token-0123456789")) === UID && authCalls === 1, "second validation is served from the 5-minute cache");
  ok((await rec.validateToken("bad-token-0123456789")) === null, "rejected token resolves to null (no identity, no record)");
  const before = authCalls;
  ok((await rec.validateToken("short")) === null && authCalls === before, "implausibly short token rejected without a network call");
}

// ---------- (9) boot probe / degraded flag ----------
async function scenarioProbe() {
  console.log("\n— (9) boot probe: missing record_match marks DEGRADED —");
  const p = tmpPaths("probe");
  const missing = createRecords(baseOpts(p, {
    fetchImpl: async () => fakeRes(404, { code: "PGRST202", message: "function not found" }),
  }));
  await missing._test.probeRecordMatch();
  ok(missing.isDegraded() === true, "404/PGRST202 from the probe → degraded (health will say so)");
  const present = createRecords(baseOpts(p, {
    fetchImpl: async () => fakeRes(400, { code: "P0001", message: "invalid result __probe__" }),
  }));
  await present._test.probeRecordMatch();
  ok(present.isDegraded() === false, "400/P0001 (the function's own validation) → present, not degraded");
}

// ---------- (10) end-to-end against a stub Supabase ----------
async function scenarioEndToEnd() {
  console.log("\n— (10) end-to-end: real match, stub Supabase —");
  const USER_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const USER_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const TOKENS = {
    "token-user-a-0123456789abcdef": USER_A,
    "token-user-b-0123456789abcdef": USER_B,
  };
  const applied = new Set();
  const rpcLog = [];
  const stub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url.startsWith("/auth/v1/user")) {
        const auth = req.headers.authorization || "";
        const uid = TOKENS[auth.replace(/^Bearer /, "")];
        if (uid) return send(200, { id: uid });
        return send(401, { message: "invalid token" });
      }
      if (req.url.startsWith("/rest/v1/rpc/record_match")) {
        const b = JSON.parse(body || "{}");
        if (!["win", "loss", "tie"].includes(b.p_result)) return send(400, { code: "P0001", message: "invalid result " + b.p_result });
        const key = b.p_match_key + "|" + b.p_user_id;
        if (applied.has(key)) return send(200, "duplicate");
        applied.add(key);
        rpcLog.push(b);
        return send(200, "recorded");
      }
      if (req.url.startsWith("/rest/v1/pending_records")) {
        if (req.method === "GET") return send(200, []);
        return send(req.method === "POST" ? 201 : 200, []);
      }
      return send(404, {});
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubPort = stub.address().port;

  const p = tmpPaths("e2e");
  const GPORT = 8410;
  const childEnv = Object.assign({}, process.env, {
    PORT: String(GPORT), BOT_DELAY_MS: "30",
    SUPABASE_URL: "http://127.0.0.1:" + stubPort, SUPABASE_SERVICE_KEY: "test-service-key",
    SHALLAH_OUTBOX_PATH: p.outbox, SHALLAH_DEADLETTER_PATH: p.dead,
    SHALLAH_RECORDS_BACKOFF_MS: "10", SHALLAH_RECORDS_FLUSH_MS: "60000",
    NODE_USE_ENV_PROXY: "0", http_proxy: "", https_proxy: "", HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", all_proxy: "",
  });
  const child = spawn("node", ["server.js"], { cwd: __dirname, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", (d) => process.stderr.write("[server] " + d));

  const getHealth = () => new Promise((resolve) => {
    http.get("http://127.0.0.1:" + GPORT + "/health", (res) => {
      let s = "";
      res.on("data", (d) => { s += d; });
      res.on("end", () => resolve(s));
    }).on("error", () => resolve(""));
  });

  function wsClient(name, authToken) {
    return new Promise((resolve) => {
      const ws = new WebSocket("ws://127.0.0.1:" + GPORT);
      const c = { name, authToken, ws, seat: -1, token: null, code: null, state: null, lastSig: "", lastCycleSent: -1 };
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; }
        if (m.t === "state") { c.state = m; drive(c, m); }
      });
      ws.on("open", () => resolve(c));
    });
  }
  function drive(c, m) {
    if (m.phase === "cycleOver" && c.seat === m.host && m.cycleSummary) {
      if (c.lastCycleSent !== m.cycleSummary.cycle) {
        c.lastCycleSent = m.cycleSummary.cycle;
        setTimeout(() => c.ws.send(JSON.stringify({ t: "nextCycle" })), 30);
      }
      return;
    }
    if (m.phase !== "playing" || m.turn !== c.seat) return;
    const hand = m.yourHand || [];
    if (!hand.length) return;
    const sig = [m.cycle, m.deckCount, m.players.map((x) => x.handCount).join(","), hand.map((x) => x.id).join(",")].join("|");
    if (sig === c.lastSig) return;
    c.lastSig = sig;
    const cardId = hand[0].id;
    setTimeout(() => c.ws.send(JSON.stringify({ t: "play", cardId, authToken: c.authToken })), 5);
  }
  async function playMatch(hostToken, guestToken) {
    rpcLog.length = 0;
    const A = await wsClient("راشد", hostToken);
    A.ws.send(JSON.stringify({ t: "create", name: "راشد", size: 2, target: 101, authToken: hostToken }));
    await waitFor(() => A.code, 3000, "room created");
    const B = await wsClient("صاحب", guestToken);
    B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "صاحب", authToken: guestToken }));
    await waitFor(() => B.seat === 1, 3000, "guest joined");
    A.ws.send(JSON.stringify({ t: "start" }));
    const over = await waitFor(() => A.state && A.state.phase === "matchOver", 240000, "match over");
    const totals = A.state ? A.state.players.map((x) => x.total) : [];
    const winner = A.state && A.state.cycleSummary ? A.state.cycleSummary.winner : -1;
    A.ws.close(); B.ws.close();
    return { over, totals, winner };
  }

  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { up = (await getHealth()).includes("Shallah server OK"); if (!up) await wait(200); }
    ok(up, "game server booted against the stub Supabase");
    const health = await getHealth();
    ok(health.startsWith("Shallah server OK"), "health keeps the exact 'Shallah server OK' prefix");
    ok(health.includes("records:ok") && health.includes("pending:0"), "health reports records:ok pending:0 (got: " + health.trim() + ")");

    // match 1: both players signed in
    const m1 = await playMatch("token-user-a-0123456789abcdef", "token-user-b-0123456789abcdef");
    ok(m1.over, "match 1 (two signed-in players) finished");
    const got2 = await waitFor(() => rpcLog.length >= 2, 15000, "two records delivered");
    ok(got2 && rpcLog.length === 2, "exactly one record per signed-in player (got " + rpcLog.length + ")");
    if (rpcLog.length === 2) {
      const [r1, r2] = rpcLog;
      ok(r1.p_match_key === r2.p_match_key, "both records share the match's stable match_key");
      ok(new Set([r1.p_user_id, r2.p_user_id]).size === 2 &&
        [USER_A, USER_B].every((u) => [r1.p_user_id, r2.p_user_id].includes(u)),
        "records carry the token-verified user ids (never client-supplied)");
      const results = [r1.p_result, r2.p_result].sort().join("+");
      ok(results === "loss+win", "results are one win + one loss (got " + results + ")");
      const winRec = r1.p_result === "win" ? r1 : r2;
      ok(winRec.p_winner_name === "راشد" || winRec.p_winner_name === "صاحب", "winner_name names the winning player");
      ok(winRec.p_my_score === Math.max(...m1.totals), "the winner's my_score equals their final total");
      ok(Array.isArray(winRec.p_players) && winRec.p_players.length === 2, "players payload lists both seats with scores");
    }
    const health2 = await getHealth();
    ok(health2.includes("pending:0"), "queue drained after delivery (health pending:0)");

    // match 2: host signed in, guest's token is INVALID → guest gets none
    const m2 = await playMatch("token-user-a-0123456789abcdef", "token-forged-0123456789abcdef");
    ok(m2.over, "match 2 (guest with an invalid token) finished");
    const got1 = await waitFor(() => rpcLog.length >= 1, 15000, "host record delivered");
    await wait(1500); // give any wrong extra record a chance to appear
    ok(got1 && rpcLog.length === 1 && rpcLog[0].p_user_id === USER_A,
      "only the verified host was recorded — the invalid-token guest produced no record (got " + rpcLog.length + ")");
  } finally {
    child.kill();
    stub.close();
  }
}

async function main() {
  await scenarioInert();
  await scenarioEnqueueFirst();
  await scenarioDuplicate();
  await scenario429();
  await scenarioDeadLetter();
  await scenarioPagination();
  await scenarioRestartRecovery();
  await scenarioValidateToken();
  await scenarioProbe();
  await scenarioEndToEnd();
  console.log(failures === 0 ? "\nALL RECORDS TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}

setTimeout(() => { console.log("GLOBAL TIMEOUT"); process.exit(2); }, 600000);
main();
