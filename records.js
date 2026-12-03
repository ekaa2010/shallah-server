"use strict";
// شلّح SHALLAH — trusted match records: the durability pipeline.
//
// Ported from khasrana-server v22, where this stack was hardened over
// three audit retests (v89–v92). The shape of the problem: when an
// online match ends, the server — and only the server — writes each
// signed-in player's result (public.matches row + public.ranked_stats
// increment) through ONE atomic, idempotent RPC, public.record_match
// (see supabase/03_record_match.sql), authenticated with the Supabase
// service-role key. Clients never write ranked data, so the
// leaderboard cannot be forged (khasrana audit T3/F2 proved the old
// client-written board was forgeable; shallah never ships that design).
//
// Durability contract (khasrana v22, "durable-first, continuous sync"):
//   1. ENQUEUE FIRST. A record enters the durable queue — appended to
//      the file outbox WITH fsync, then a pending_records mirror
//      upsert is attempted — BEFORE any delivery attempt. It never
//      exists only in memory, so a process kill at any later point
//      (including mid-backoff) loses nothing.
//   2. Delivery runs FROM the queue. A confirmed success is the only
//      thing that removes an entry (file rewrite + mirror delete).
//   3. HTTP 408/429 are transient and honour Retry-After (capped);
//      5xx and network errors retry with exponential backoff.
//   4. A definitive 4xx rejection moves the record to the dead-letter
//      file IMMEDIATELY, with a loud ERROR log — never silently
//      dropped, never deleted from existence, and its mirror row is
//      KEPT so a future boot can still recover it once fixed.
//   5. The flusher retries queued records forever, and also owns the
//      STANDING MIRROR SYNC: an entry the mirror does not hold yet is
//      re-upserted every tick until it lands.
//   6. Mirror recovery (boot + self-healing retries) reads ALL pages
//      of pending_records, adopting the provider's page size when it
//      caps below the requested limit, and merges rows back into the
//      queue deduped by (match_key, user_id).
//   7. Idempotency lives in the database: record_match keys its
//      ledger on (match_key, user_id), so any record delivered twice
//      — overlapping attempts, a recovered mirror row, a retry after
//      a lost response — is applied exactly once.
//
// Config-gating: the module is built from SUPABASE_URL +
// SUPABASE_SERVICE_KEY. If either is absent the module is FULLY
// INERT — no timers, no files, no network — and the game server runs
// exactly as it did before accounts existed. (Deliberate divergence
// from khasrana: khasrana falls back to legacy player-token writes
// when its service key is missing. Shallah has no legacy path to fall
// back to — accounts arrive together with this module — so "off"
// simply means "no records", never a weaker write path.)

const fs = require("fs");
const path = require("path");

function envMs(name, dflt, allowZero) {
  const v = parseInt(process.env[name] || "", 10);
  if (!Number.isInteger(v)) return dflt;
  return allowZero ? (v >= 0 ? v : dflt) : (v > 0 ? v : dflt);
}

function createRecords(options) {
  const opts = options || {};
  const SB_URL = String(opts.sbUrl || "").replace(/\/+$/, "");
  const SB_SERVICE_KEY = opts.serviceKey || "";
  const ENABLED = Boolean(SB_URL && SB_SERVICE_KEY);
  const fetchImpl = opts.fetchImpl || fetch;
  const log = opts.log || console;

  const BACKOFF_MS = opts.backoffMs != null ? opts.backoffMs : envMs("SHALLAH_RECORDS_BACKOFF_MS", 500, true);
  const FLUSH_MS = opts.flushMs != null ? opts.flushMs : envMs("SHALLAH_RECORDS_FLUSH_MS", 30 * 1000);
  const DEADLETTER_MS = opts.deadletterMs != null ? opts.deadletterMs : envMs("SHALLAH_RECORDS_DEADLETTER_MS", 7 * 24 * 60 * 60 * 1000);
  const REPROBE_MS = opts.reprobeMs != null ? opts.reprobeMs : envMs("SHALLAH_RECORDS_REPROBE_MS", 60 * 1000);
  const RECOVERY_MS = opts.recoveryMs != null ? opts.recoveryMs : envMs("SHALLAH_RECORDS_RECOVERY_MS", 15 * 1000);
  const RETRY_AFTER_CAP_MS = opts.retryAfterCapMs != null ? opts.retryAfterCapMs : envMs("SHALLAH_RECORDS_RETRY_AFTER_CAP_MS", 60 * 1000, true);
  const MIRROR_PAGE_SIZE = opts.mirrorPageSize != null ? opts.mirrorPageSize : 1000;
  const MAX_ATTEMPTS = opts.maxAttempts != null ? opts.maxAttempts : 5;

  const OUTBOX_PATH = opts.outboxPath || process.env.SHALLAH_OUTBOX_PATH || path.join(__dirname, "data", "pending-records.jsonl");
  const DEADLETTER_PATH = opts.deadletterPath || process.env.SHALLAH_DEADLETTER_PATH || path.join(__dirname, "data", "dead-letter.jsonl");

  let degraded = false; // record_match known to be missing (probe/call saw 404)
  const pending = new Map(); // "match_key|user_id" -> {rec, firstFailedAt, mirrored}
  let started = false;

  // ---------------- identity: validate a player's Supabase token ----
  // The client attaches its Supabase access token to room messages;
  // the server asks the Auth API who it belongs to (GET /auth/v1/user)
  // and trusts only the answer — a client-supplied user id would be
  // forgeable. Results are cached for 5 minutes; the cache is capped
  // so a flood of distinct tokens cannot grow it without bound
  // (khasrana audit T19 hygiene).
  const tokenCache = new Map();
  const TOKEN_CACHE_CAP = 5000;
  async function validateToken(token) {
    if (!ENABLED) return null;
    if (!token || typeof token !== "string" || token.length < 20) return null;
    const hit = tokenCache.get(token);
    if (hit && hit.exp > Date.now()) return hit.userId;
    try {
      const r = await fetchImpl(SB_URL + "/auth/v1/user", {
        headers: { apikey: SB_SERVICE_KEY, Authorization: "Bearer " + token },
      });
      if (!r.ok) return null;
      const u = await r.json();
      if (u && u.id) {
        if (tokenCache.size >= TOKEN_CACHE_CAP) {
          // evict expired first, then oldest
          const now = Date.now();
          for (const [k, v] of tokenCache) { if (v.exp <= now) tokenCache.delete(k); }
          while (tokenCache.size >= TOKEN_CACHE_CAP) {
            const oldest = tokenCache.keys().next();
            if (oldest.done) break;
            tokenCache.delete(oldest.value);
          }
        }
        tokenCache.set(token, { userId: u.id, exp: Date.now() + 5 * 60 * 1000 });
        return u.id;
      }
    } catch (e) { /* auth service unreachable: play on without an account */ }
    return null;
  }

  function migrationError(what) {
    log.error("ERROR [records] " + what + " — run supabase/03_record_match.sql in the Supabase SQL Editor");
  }

  // The provider's Retry-After hint, in milliseconds (0 when absent or
  // unparseable). Both forms: delay-seconds and HTTP-date.
  function parseRetryAfterMs(r) {
    try {
      const v = r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
      if (!v) return 0;
      const secs = Number(v);
      if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
      const t = Date.parse(v);
      if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
    } catch { /* a broken header is no hint at all */ }
    return 0;
  }

  function serviceHeaders(extra) {
    return Object.assign({ apikey: SB_SERVICE_KEY, Authorization: "Bearer " + SB_SERVICE_KEY }, extra || {});
  }

  // One record_match attempt. Outcome is one of:
  //   "ok"      — recorded OR duplicate; durably in, applied once.
  //   "missing" — HTTP 404: the function does not exist. Never retried
  //               inline and NEVER falls back to weaker writes.
  //   "fatal"   — other 4xx: the request itself is rejected; the
  //               caller dead-letters the record loudly.
  //   "retry"   — network error, 5xx, or HTTP 408/429: transient; the
  //               call may or may not have committed, and retrying
  //               with the same key is safe (idempotent RPC). For
  //               408/429 the provider's Retry-After rides along.
  async function callRecordMatchOnce(rec) {
    let r;
    try {
      r = await fetchImpl(SB_URL + "/rest/v1/rpc/record_match", {
        method: "POST",
        headers: serviceHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          p_match_key: rec.matchKey, p_user_id: rec.userId, p_result: rec.result,
          p_players: rec.players, p_my_score: rec.myScore, p_winner_name: rec.winnerName, p_mode: rec.mode,
        }),
      });
    } catch (e) {
      return { outcome: "retry", retryAfterMs: 0 };
    }
    if (r.ok) {
      if (degraded) {
        degraded = false;
        log.log("[records] record_match reachable again — records state ok");
      }
      return { outcome: "ok", retryAfterMs: 0 };
    }
    if (r.status === 404) {
      if (!degraded) {
        degraded = true;
        migrationError("record_match function is missing (HTTP 404) — match records are NOT being written");
      }
      return { outcome: "missing", retryAfterMs: 0 };
    }
    if (r.status === 408 || r.status === 429) {
      const retryAfterMs = parseRetryAfterMs(r);
      log.warn("[records] record_match answered HTTP " + r.status + " for " + rec.userId + (retryAfterMs ? " (Retry-After " + retryAfterMs + "ms)" : "") + " — transient, will retry");
      return { outcome: "retry", retryAfterMs };
    }
    if (r.status >= 500) return { outcome: "retry", retryAfterMs: 0 };
    log.error("[records] record_match rejected for " + rec.userId + " (HTTP " + r.status + ") — not retryable");
    return { outcome: "fatal", retryAfterMs: 0 };
  }

  // Up to maxAttempts tries with exponential backoff; only "retry"
  // outcomes consume another attempt. A provider Retry-After raises
  // (never lowers) the wait, capped at RETRY_AFTER_CAP_MS.
  async function attemptRecordMatch(rec, maxAttempts) {
    let outcome = "retry";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await callRecordMatchOnce(rec);
      outcome = res.outcome;
      if (outcome !== "retry") return outcome;
      if (attempt < maxAttempts) {
        const backoff = BACKOFF_MS * Math.pow(2, attempt - 1);
        const wait = Math.max(backoff, Math.min(res.retryAfterMs || 0, RETRY_AFTER_CAP_MS));
        await new Promise((res2) => setTimeout(res2, wait));
      }
    }
    return outcome;
  }

  // ---------------- durable pending queue: file outbox + mirror ----
  // The file layer is the queue's source of truth on this host: an
  // entry is appended (and fsync'd) BEFORE it counts as queued, and
  // removed by an atomic rewrite (temp file + rename) once delivered
  // or dead-lettered, so a crash at any point leaves a consistent
  // file. The mirror layer (public.pending_records) additionally
  // survives a full redeploy that wipes the local disk: recovery reads
  // it back. Delivery is always through the idempotent record_match,
  // so an entry recovered twice is still delivered once.
  function outboxAppend(entry) {
    fs.mkdirSync(path.dirname(OUTBOX_PATH), { recursive: true });
    const fd = fs.openSync(OUTBOX_PATH, "a");
    try {
      fs.writeSync(fd, JSON.stringify({ rec: entry.rec, firstFailedAt: entry.firstFailedAt }) + "\n");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function outboxRewrite() {
    fs.mkdirSync(path.dirname(OUTBOX_PATH), { recursive: true });
    const tmp = OUTBOX_PATH + ".tmp";
    const lines = Array.from(pending.values())
      .map((e) => JSON.stringify({ rec: e.rec, firstFailedAt: e.firstFailedAt }));
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, lines.length ? lines.join("\n") + "\n" : "");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, OUTBOX_PATH);
  }
  function outboxRewriteQuiet() {
    try { outboxRewrite(); } catch (e) { log.error("[records] file outbox rewrite failed (" + (e && e.message ? e.message : e) + ") — queue state is still held in memory and in the mirror"); }
  }
  function loadOutboxFromDisk() {
    let raw;
    try { raw = fs.readFileSync(OUTBOX_PATH, "utf8"); }
    catch (e) {
      if (e && e.code !== "ENOENT") log.error("[records] file outbox unreadable (" + (e && e.message ? e.message : e) + ") — relying on the pending_records mirror");
      return;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (!obj || !obj.rec || !obj.rec.matchKey || !obj.rec.userId) continue;
        const key = obj.rec.matchKey + "|" + obj.rec.userId;
        if (!pending.has(key)) {
          // Mirror state is not persisted: a file-loaded entry counts
          // as unmirrored until the flusher's upsert lands or a mirror
          // read proves the row is already there.
          pending.set(key, { rec: obj.rec, firstFailedAt: obj.firstFailedAt || Date.now(), mirrored: false });
        }
      } catch { log.warn("[records] skipped a malformed line in the file outbox"); }
    }
    if (pending.size) log.log("[records] recovered " + pending.size + " pending record(s) from the file outbox");
  }

  // Mirror writes are best-effort: a failure never blocks the file
  // layer or a delivery attempt. The caller learns whether the upsert
  // landed (true only on an ok HTTP response) so the entry's mirrored
  // flag — and the flusher's standing re-mirror — can trust it.
  async function mirrorUpsert(rec) {
    try {
      const r = await fetchImpl(SB_URL + "/rest/v1/pending_records?on_conflict=match_key,user_id", {
        method: "POST",
        headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates" }),
        body: JSON.stringify({ match_key: rec.matchKey, user_id: rec.userId, payload: rec }),
      });
      return r.ok;
    } catch { return false; /* the file outbox already holds the record */ }
  }
  async function mirrorDelete(rec) {
    try {
      await fetchImpl(SB_URL + "/rest/v1/pending_records?match_key=eq." + encodeURIComponent(rec.matchKey) + "&user_id=eq." + encodeURIComponent(rec.userId), {
        method: "DELETE",
        headers: serviceHeaders(),
      });
    } catch { /* a stale mirror row is re-delivered idempotently later, never double-counted */ }
  }

  // Mirror recovery retries: a failed recovery read schedules its own
  // retry with a doubling delay (5-minute cap), independent of the
  // record_match re-probe, and the retries never give up — a provider
  // outage at boot self-heals without a restart. A fully successful
  // read resets the delay.
  let mirrorRecoveryTimer = null;
  let mirrorRecoveryDelayMs = RECOVERY_MS;
  function scheduleMirrorRecovery() {
    if (!ENABLED || mirrorRecoveryTimer) return;
    const delay = mirrorRecoveryDelayMs;
    mirrorRecoveryDelayMs = Math.min(mirrorRecoveryDelayMs * 2, 5 * 60 * 1000);
    mirrorRecoveryTimer = setTimeout(async () => {
      mirrorRecoveryTimer = null;
      try { await recoverPendingRecords(); } catch { scheduleMirrorRecovery(); }
    }, delay);
    mirrorRecoveryTimer.unref?.();
  }

  // Mirror recovery: fetch every mirrored pending record and merge it
  // into the queue (deduped against the file layer by match_key|user_id).
  // Merged entries are also written into the file outbox so both layers
  // hold them from then on, and they count as mirrored (the read itself
  // proves it) — as does any already-queued entry the read sees.
  // The read is PAGINATED: pages are requested until a short page ends
  // the table; if the provider caps a page below MIRROR_PAGE_SIZE, the
  // observed size is adopted and paging continues at that size, so a
  // capped provider cannot silently truncate a large backlog. A failed
  // read (any page) schedules a retry and returns what was merged.
  async function recoverPendingRecords() {
    if (!ENABLED) return 0;
    let merged = 0;
    let offset = 0;
    let pageSize = MIRROR_PAGE_SIZE;
    for (;;) {
      let rows;
      try {
        const r = await fetchImpl(SB_URL + "/rest/v1/pending_records?select=match_key,user_id,payload,created_at&order=match_key.asc,user_id.asc&limit=" + pageSize + "&offset=" + offset, { headers: serviceHeaders() });
        if (!r.ok) {
          log.warn("[records] pending_records mirror unreadable (HTTP " + r.status + ") — relying on the file outbox; recovery will retry");
          scheduleMirrorRecovery();
          return merged;
        }
        rows = await r.json();
      } catch (e) {
        log.warn("[records] pending_records mirror unreachable (" + (e && e.message ? e.message : e) + ") — relying on the file outbox; recovery will retry");
        scheduleMirrorRecovery();
        return merged;
      }
      const page = Array.isArray(rows) ? rows : [];
      for (const row of page) {
        const rec = row && row.payload;
        if (!rec || !rec.matchKey || !rec.userId) continue;
        const key = rec.matchKey + "|" + rec.userId;
        const existing = pending.get(key);
        if (existing) { existing.mirrored = true; continue; } // the read proves the mirror holds it
        const entry = { rec, firstFailedAt: Date.parse(row.created_at) || Date.now(), mirrored: true };
        try { outboxAppend(entry); } catch (e) { log.error("[records] file outbox append failed during mirror recovery (" + (e && e.message ? e.message : e) + ") — record held in memory and in the mirror"); }
        pending.set(key, entry);
        merged++;
      }
      if (page.length === 0) break;
      if (page.length < pageSize) {
        if (offset === 0) {
          // The provider capped the page below the requested size:
          // adopt the observed size and keep paging at it — stopping
          // here would truncate the backlog at one capped page.
          pageSize = page.length;
          offset += page.length;
          continue;
        }
        break; // a short page at the adopted size is the end of the table
      }
      offset += page.length;
    }
    mirrorRecoveryDelayMs = RECOVERY_MS;
    if (merged) log.log("[records] recovered " + merged + " pending record(s) from the pending_records mirror");
    return merged;
  }

  function deadLetterAppend(entry, reason) {
    const rec = entry.rec;
    try {
      fs.mkdirSync(path.dirname(DEADLETTER_PATH), { recursive: true });
      const fd = fs.openSync(DEADLETTER_PATH, "a");
      try {
        fs.writeSync(fd, JSON.stringify({ rec, firstFailedAt: entry.firstFailedAt, deadLetteredAt: Date.now(), reason: reason || "undeliverable" }) + "\n");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } catch (e) {
      log.error("ERROR [records] DEAD-LETTER WRITE FAILED for match_key " + rec.matchKey + " (" + (e && e.message ? e.message : e) + ") — the record stays queued");
      return false;
    }
    // The mirror row (if any) is deliberately KEPT, so even this record
    // can still be recovered by a future boot once the provider is fixed.
    log.error("ERROR [records] pending record DEAD-LETTERED (match_key " + rec.matchKey + ", user " + rec.userId + ") — " + (reason || ("undeliverable for over " + Math.round(DEADLETTER_MS / 86400000) + " days")) + "; moved to " + DEADLETTER_PATH + " for manual reconciliation (mirror row kept, nothing deleted)");
    return true;
  }

  // Queue exits. An entry can be touched concurrently — it sits in the
  // queue from BEFORE its first delivery attempt, so the immediate
  // attempt loop and the flusher may both reach an exit for it. The
  // identity check makes the exit single-winner: whoever finds the
  // entry still queued under its key owns the exit; the loser no-ops.
  // record_match idempotency makes the overlapping attempts themselves
  // safe; these guards keep the bookkeeping (file rewrite, mirror
  // delete, dead-letter append) from running twice.
  function removePendingRecord(key, entry) {
    if (pending.get(key) !== entry) return false;
    pending.delete(key);
    outboxRewriteQuiet();
    mirrorDelete(entry.rec);
    return true;
  }
  function deadLetterEntry(key, entry, reason) {
    if (pending.get(key) !== entry) return false;
    if (!deadLetterAppend(entry, reason)) return false; // write failed: stays queued
    pending.delete(key);
    outboxRewriteQuiet();
    return true;
  }

  // Enters a record into the durable queue and returns its entry.
  // This runs BEFORE the first delivery attempt (the caller delivers
  // from the queue), and the mirror attempt is awaited so the entry's
  // mirrored flag is settled by the time delivery starts — a failed
  // upsert is not forgotten; the flusher keeps retrying it.
  async function enqueuePendingRecord(rec) {
    const key = rec.matchKey + "|" + rec.userId;
    const existing = pending.get(key);
    if (existing) return existing;
    const entry = { rec, firstFailedAt: Date.now(), mirrored: false };
    // Durable BEFORE queued: the fsync'd file append comes first; only
    // then does the record count as queued (a crash between the two
    // loses nothing — the file is the record).
    try { outboxAppend(entry); }
    catch (e) { log.error("[records] file outbox append failed (" + (e && e.message ? e.message : e) + ") — record held in memory and mirrored only"); }
    pending.set(key, entry);
    log.log("[records] record queued (match_key " + rec.matchKey + ", user " + rec.userId + ") — pending queue depth: " + pending.size);
    if (await mirrorUpsert(rec)) entry.mirrored = true;
    return entry;
  }

  // Pending-queue flusher: keeps retrying queued records with the same
  // match keys until the provider recovers. Exits from the queue:
  //   - a confirmed delivery ("ok") removes the entry (file rewrite +
  //     mirror delete);
  //   - a definitive rejection ("fatal") moves it to the dead-letter
  //     file immediately, loudly, mirror row kept;
  //   - an entry undeliverable past DEADLETTER_MS (7 days) is
  //     dead-lettered the same way.
  // A 404 (record_match missing — it may appear later) and transient
  // failures leave the entry queued. Nothing ever leaves silently.
  // The flusher also owns the STANDING MIRROR SYNC — any entry the
  // mirror does not hold yet is re-upserted here, tick after tick,
  // until it lands.
  async function flushOnce() {
    if (!pending.size) return;
    const now = Date.now();
    for (const [key, entry] of Array.from(pending)) {
      if (pending.get(key) !== entry) continue; // an exit elsewhere already handled it
      if (!entry.mirrored && await mirrorUpsert(entry.rec)) entry.mirrored = true;
      const { outcome } = await callRecordMatchOnce(entry.rec);
      if (outcome === "ok") {
        if (removePendingRecord(key, entry)) {
          log.log("[records] pending record flushed (match_key " + entry.rec.matchKey + ") — pending queue depth: " + pending.size);
        }
      } else if (outcome === "fatal") {
        deadLetterEntry(key, entry, "record_match definitively rejected the record (HTTP 4xx) — retrying cannot succeed");
      } else if (now - entry.firstFailedAt > DEADLETTER_MS) {
        deadLetterEntry(key, entry, null);
      }
    }
  }

  // Boot probe: POST a sentinel record whose p_result is invalid. The
  // function validates the result BEFORE any write, so the sentinel
  // fails inside the function (HTTP 400, code P0001 'invalid result')
  // and nothing is ever written — while a missing function answers 404
  // (PGRST202) instead. A GET cannot do this job: PostgREST answers
  // 404 PGRST202 for a parameterless GET whether or not the function
  // exists (khasrana's live v20 probe bug: DEGRADED forever on a
  // healthy database). An unreachable provider at boot proves nothing
  // either way — the first real record call settles the state.
  async function probeRecordMatch() {
    if (!ENABLED) return;
    try {
      const r = await fetchImpl(SB_URL + "/rest/v1/rpc/record_match", {
        method: "POST",
        headers: serviceHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          p_match_key: "__probe__", p_user_id: "00000000-0000-0000-0000-000000000000", p_result: "__probe__",
          p_players: [], p_my_score: 0, p_winner_name: null, p_mode: "probe",
        }),
      });
      let code = null;
      try { const j = JSON.parse(await r.text()); code = j && j.code; } catch { /* non-JSON body */ }
      if (r.status === 404 || code === "PGRST202") {
        if (!degraded) {
          degraded = true;
          migrationError("record_match function is missing at boot (HTTP 404) — match records will NOT be written until it exists");
        }
      } else if (r.status === 400 && code === "P0001") {
        // Definitive presence: the function's OWN validation answered.
        // Any other status (e.g. a 503 while the database is down)
        // proves nothing either way and leaves the flag untouched.
        if (degraded) {
          degraded = false;
          log.log("[records] record_match reachable again (probe) — records state ok");
        }
      }
    } catch (e) {
      log.warn("[records] boot probe could not reach the records provider (" + (e && e.message ? e.message : e) + ") — state settles on the first record call");
    }
  }

  // The one entry point the game server calls per finished-match seat.
  // DURABLE FIRST: the record enters the durable queue (file outbox
  // append + fsync, then a mirror attempt) BEFORE any delivery
  // attempt; delivery then runs from the queue — a confirmed success
  // removes the entry, a definitive rejection dead-letters it, and a
  // transient failure or a missing function simply leaves it queued
  // for the flusher. Returns the final outcome (or "off").
  async function record(recIn) {
    if (!ENABLED) return "off";
    const rec = {
      matchKey: recIn.matchKey, userId: recIn.userId, result: recIn.result,
      players: recIn.players, myScore: recIn.myScore, winnerName: recIn.winnerName, mode: recIn.mode,
    };
    const key = rec.matchKey + "|" + rec.userId;
    const entry = await enqueuePendingRecord(rec);
    const outcome = await attemptRecordMatch(rec, MAX_ATTEMPTS);
    if (outcome === "ok") {
      removePendingRecord(key, entry);
    } else if (outcome === "fatal") {
      log.error("[records] record_match definitively rejected the record for " + rec.userId + " — moving it to the dead-letter file");
      deadLetterEntry(key, entry, "record_match definitively rejected the record (HTTP 4xx) — retrying cannot succeed");
    } else if (outcome === "retry") {
      log.error("[records] record_match unreachable after " + MAX_ATTEMPTS + " attempts for " + rec.userId + " — record queued for retry");
    } else if (outcome === "missing") {
      log.error("[records] record_match missing for " + rec.userId + " — record queued durably until the migration lands");
    }
    return outcome;
  }

  // Boot sequence (no-op when inert or already started): load the file
  // outbox, probe record_match, recover the mirror (it retries itself
  // with backoff if the read fails), start the flusher, and re-probe
  // periodically while degraded so the health state heals by itself
  // once the migration lands — no restart, no manual step.
  function start() {
    if (!ENABLED || started) return;
    started = true;
    loadOutboxFromDisk();
    probeRecordMatch();
    recoverPendingRecords();
    setInterval(() => { flushOnce().catch(() => { }); }, FLUSH_MS).unref?.();
    setInterval(() => { if (degraded) probeRecordMatch(); }, REPROBE_MS).unref?.();
  }

  return {
    enabled: ENABLED,
    start,
    validateToken,
    record,
    // health/status surface for the game server
    pendingCount: () => pending.size,
    isDegraded: () => degraded,
    // test hooks (offline suites drive the internals directly)
    _test: {
      pending, enqueuePendingRecord, loadOutboxFromDisk, recoverPendingRecords,
      flushOnce, probeRecordMatch, attemptRecordMatch, callRecordMatchOnce,
      mirrorUpsert, OUTBOX_PATH, DEADLETTER_PATH,
    },
  };
}

// The server's instance, built purely from the environment. Absent
// SUPABASE_URL or SUPABASE_SERVICE_KEY → fully inert.
function fromEnv(extra) {
  const inst = createRecords(Object.assign({
    sbUrl: process.env.SUPABASE_URL || "",
    serviceKey: process.env.SUPABASE_SERVICE_KEY || "",
  }, extra || {}));
  if (!inst.enabled) {
    console.warn("[records] SUPABASE_URL / SUPABASE_SERVICE_KEY not set — trusted records OFF (no records will be written)");
  }
  return inst;
}

module.exports = { createRecords, fromEnv };
