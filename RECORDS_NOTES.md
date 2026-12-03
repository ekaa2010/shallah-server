# Trusted records — operator notes

The server-side records writer (`records.js`) is **built but NOT live**.
It is config-gated: until both environment variables below are set on
Render, the module is fully inert, the health line ends with
`records:off`, and the game runs exactly as it did before accounts.
Nothing in this pass was deployed, pushed, or provisioned.

## Environment variables to set on Render (at go-live)

| Variable | Required | Meaning |
|---|---|---|
| `SUPABASE_URL` | yes | The shallah Supabase project URL, `https://<project-ref>.supabase.co` |
| `SUPABASE_SERVICE_KEY` | yes | The project's **service-role** key. Server-only secret — see provisioning below. |

Optional tuning (defaults in parentheses, all `SHALLAH_`-prefixed —
khasrana's equivalents use its own prefix):

| Variable | Default | Meaning |
|---|---|---|
| `SHALLAH_OUTBOX_PATH` | `data/pending-records.jsonl` (next to server.js) | Durable file outbox |
| `SHALLAH_DEADLETTER_PATH` | `data/dead-letter.jsonl` | Dead-letter file for definitively rejected records |
| `SHALLAH_RECORDS_BACKOFF_MS` | 500 | Base retry backoff (exponential) |
| `SHALLAH_RECORDS_FLUSH_MS` | 30000 | Pending-queue flusher interval |
| `SHALLAH_RECORDS_DEADLETTER_MS` | 7 days | Age after which an undeliverable queued record is dead-lettered |
| `SHALLAH_RECORDS_REPROBE_MS` | 60000 | Re-probe interval while `record_match` is missing |
| `SHALLAH_RECORDS_RECOVERY_MS` | 15000 | First mirror-recovery retry delay (doubles, 5-min cap) |
| `SHALLAH_RECORDS_RETRY_AFTER_CAP_MS` | 60000 | Cap on honouring a provider `Retry-After` |

## How the service key will be provisioned

The service-role key bypasses Row Level Security — it is the crown
jewel of the leaderboard's integrity, so it follows khasrana's
standing rule exactly:

1. The key is copied **dashboard-to-dashboard**: from the shallah
   Supabase project's Settings → API page straight into the Render
   service's `SUPABASE_SERVICE_KEY` environment variable.
2. It is **never** typed into chat, never committed to any repo,
   never written into a client build, never logged. The server reads
   it from the environment only; `records.js` contains no key material
   and no fallback.
3. `SUPABASE_URL` is not a secret (it identifies the project) but is
   still supplied via the environment so staging/production can differ.

## Go-live checklist

Do these in order, in the same maintenance pass:

1. **Create the shallah Supabase project** (separate account/quota —
   it must NOT share khasrana's or the invitation's project).
2. **Apply the SQL pack** from `supabase/` in order in the SQL Editor:
   `01_schema.sql` → `02_policies.sql` → `03_record_match.sql`.
   This creates `matches`, `ranked_stats`, `ranked_applied`,
   `pending_records` (all RLS-locked against client writes) and the
   service-role-only `record_match` RPC.
3. **Run the forge probes** in `supabase/README.md` (anon insert into
   `ranked_stats` must fail, client PATCH must change 0 rows,
   online-mode `matches` insert as a player must fail, a legit
   computer-mode insert must succeed). All must pass before step 4.
4. **Provision the service key** (dashboard-to-dashboard, above) and
   set `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` on the Render service;
   let it redeploy/restart.
5. **Verify the health line**: `GET https://shallah-server.onrender.com/health`
   must read `Shallah server OK — rooms: N records:ok pending:0`.
   `records:DEGRADED` means step 2's `03_record_match.sql` did not
   land — records are queueing durably, not being written; fix the
   migration, the state heals itself (re-probe) with no restart.
6. **Play one real online match** signed in on two devices/accounts
   and confirm in the Supabase dashboard: one `matches` row per
   player, `ranked_stats` incremented once per player, and the health
   line back to `pending:0`.
7. **Then** ship the client release that points the game at the
   shallah Supabase project (URL + anon key in the client config) —
   the v2 client candidate already sends `authToken` with its room
   messages, which is all this server needs.

## Behaviour worth knowing

- **Bots and guests are never recorded.** Only seats whose Supabase
  token validated against `/auth/v1/user` produce records. A forged
  or expired token resolves to no identity → no record.
- **Records are written at match end only**, one per signed-in human,
  keyed by a `match_key` minted when the match starts — retries and
  recoveries re-deliver under the same key and the RPC's
  `(match_key, user_id)` ledger applies each exactly once.
- **Nothing is silently dropped.** Undeliverable records wait in the
  durable queue (file outbox + `pending_records` mirror); definitively
  rejected ones move to the dead-letter file with a loud ERROR log,
  mirror row kept. Watch `pending:` on the health line.
- **Result semantics are shallah's**: highest total wins; a shared
  top total among qualifiers records `tie` for the seats on that
  total and `loss` for the rest, with `winner_name` null.
- **Deliberate divergence from khasrana**: khasrana falls back to
  legacy player-token writes when its service key is absent, and
  refuses to start new matches while `record_match` is missing
  (readiness gate). Shallah has no legacy write path — unconfigured
  simply means no records — and this pass adds no readiness gate;
  if ranked play later needs the gate, it is a small follow-up in
  `server.js` using `records.isDegraded()`.
