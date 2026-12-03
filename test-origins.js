"use strict";
// شلّح — origin allowlist handshake matrix. Boots the real server on a
// local port and performs raw WebSocket upgrade handshakes with curl,
// one per Origin case:
//   allowed (expect HTTP 101): "null", "file://", a MISSING Origin
//     header, https://ekaa2010.github.io, http://localhost:8080
//     (and https://shallah-server.onrender.com as a bonus row)
//   refused (expect HTTP 403): https://evil.example.com
// Run: node test-origins.js
const { spawn, execFile } = require("child_process");

const PORT = 8398;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };

function handshake(origin) {
  return new Promise((resolve) => {
    const args = ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5",
      "-H", "Connection: Upgrade", "-H", "Upgrade: websocket",
      "-H", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "-H", "Sec-WebSocket-Version: 13"];
    if (origin !== null) args.push("-H", "Origin: " + origin);
    args.push("http://localhost:" + PORT + "/");
    execFile("curl", args, (e, stdout) => resolve(String(stdout || "").trim()));
  });
}

(async () => {
  const srv = spawn("node", ["server.js"], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), BOT_DELAY_MS: "50" },
    stdio: "ignore",
  });
  try {
    // wait for the server to accept handshakes
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { up = (await handshake(null)) === "101"; if (!up) await wait(200); }
    ok(up, "server booted on :" + PORT);

    const cases = [
      ["null", "101", 'Origin "null" (Android WebView opaque origin)'],
      ["file://", "101", 'Origin "file://"'],
      [null, "101", "missing Origin header"],
      ["https://ekaa2010.github.io", "101", "Origin https://ekaa2010.github.io (GitHub Pages)"],
      ["https://shallah-server.onrender.com", "101", "Origin https://shallah-server.onrender.com"],
      ["http://localhost:8080", "101", "Origin http://localhost:8080 (dev)"],
      ["https://evil.example.com", "403", "Origin https://evil.example.com (must be refused)"],
    ];
    for (const [origin, want, label] of cases) {
      const got = await handshake(origin);
      ok(got === want, label + " -> " + got + " (expected " + want + ")");
    }
  } finally {
    srv.kill("SIGKILL");
  }
  console.log(failures === 0 ? "\nALL ORIGIN CHECKS PASSED" : "\n" + failures + " ORIGIN CHECK(S) FAILED");
  process.exit(failures ? 1 : 0);
})();
