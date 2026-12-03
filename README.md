# شلّح SHALLAH — online server

Node + WebSocket (`ws`) multiplayer server for the card game **شلّح**,
mirroring the architecture of the خسرانة server: in-memory rooms with
4-character codes, rejoin tokens, a public-room listing, bot fill,
host-only theme messages, and a per-turn clock that auto-plays for an
idle human. The server is the referee — it deals, validates every play
with `engine.js`, and **never sends a player another player's hand
cards**. Collections are likewise private except what the table itself
shows: top card, count, the last-take batch (what the client's peek
displays) and the banked shalla sets.

## Run

```sh
npm start            # PORT env (default 8080)
node test.js         # boots a throwaway server on PORT 8399 and tests it
```

Optional env: `BOT_DELAY_MS` — how long a bot seat "thinks" before
moving (default 900ms; tests set it to 50ms). Security caps are
env-tunable too — see the Security section below (`SHALLAH_*`).

## Files

- `engine.js` — the rules: deck, deal, rank matching, ground piles,
  2-player stealing, own-collection joins, shalla extraction, scoring.
- `bot.js` — computer players (bot fill + turn-timer auto-play).
  `chooseCard(state, playerIndex, difficulty)` returns a card id.
- `server.js` — rooms, lobby, protocol, turn timer, rejoin.
- `test.js` — end-to-end WebSocket tests (see below).
- `test-origins.js` — the origin-allowlist handshake matrix (see below).

## Security

Hardening mirrors the خسرانة server's audit guard set (its SD-09/T8
work); values below are the defaults, each env-tunable via the
`SHALLAH_*` variable named.

### Origin allowlist (`verifyClient`, refused with HTTP 403)

A WebSocket handshake is accepted only when its `Origin` header is one
of:

- **missing** — native tooling and the Node test suites send none;
- the literal string **`null`** — Android WebView serialises the opaque
  `file://` origin this way; omitting it killed room creation in
  خسرانة's APK within an hour of its v15 release, so it is load-bearing;
- **`file://`**;
- an exact entry of the `ALLOWED_ORIGINS` constant in `server.js`:
  `https://ekaa2010.github.io` (GitHub Pages) and
  `https://shallah-server.onrender.com`. Adding a future custom domain
  is a one-line addition to that constant;
- **localhost** — `http`/`https` on `localhost`, `127.0.0.1` or `::1`,
  any port (development).

Everything else is refused at the handshake with **403**.

### Abuse caps

| cap | default | env | notes |
|---|---|---|---|
| Global rooms | 500 | `SHALLAH_MAX_ROOMS` | خسرانة's value; creating past it returns `server-full` |
| Rooms created per socket | 3 | — | خسرانة's per-connection cap |
| Rooms created per IP | 20 / 10 min | `SHALLAH_CREATE_PER_IP_LIMIT`, `SHALLAH_CREATE_PER_IP_WINDOW_MS` | khasrana has no per-IP create cap; this window cap is شلّح's addition |
| Concurrent connections (global) | 1000 | `SHALLAH_MAX_CONNECTIONS` | khasrana has no global connection ceiling; sane default chosen here |
| Concurrent connections per IP | 50 | `SHALLAH_MAX_CONN_PER_IP` | generous on purpose — see the Render note below |
| Message rate per connection | 100 / 10 s | `SHALLAH_MSG_RATE_LIMIT`, `SHALLAH_MSG_RATE_WINDOW_MS` | خسرانة's values; past the ceiling the socket is terminated |
| Max message payload | 65536 bytes | `SHALLAH_MAX_PAYLOAD` | enforced by the `ws` layer (`maxPayload`) |
| Failed joins per IP | >10 / min closes the socket | — | خسرانة's throttle; blunts blind guessing of the 4-char room codes |

Malformed traffic cannot crash the process: oversized frames terminate
only the offending socket (a per-socket `error` listener swallows the
`ws` error event that Node would otherwise turn into an uncaught
exception), unparseable JSON is dropped, and parsed JSON that is not a
plain object (`null`, strings, arrays) is dropped before any field is
read. Per-IP bookkeeping maps are reaped every minute so they cannot
grow for the life of the process.

"IP" always means the socket's `remoteAddress` — the same source
خسرانة uses; `x-forwarded-for` is never trusted. Note that behind
Render's router many players can share a small set of source addresses,
which is why the per-IP caps are set generously and the load-bearing
limits are the global and per-socket ones.

## The game (as implemented)

- 52 cards, ranks A,2..10,J,Q,K × 4 suits. **Matching is by rank only.**
- Rooms of 2, 3 or 4 players; target 101 (default), 151 or 201.
- Opening deal: 2P = 6 each, 3P = 5 each, 4P = 4 each.
  - 2P also gets **4 face-up ground cards: 2 stacked onto each player's
    ground pile** (only the top of a pile is ever playable).
  - 3P, first cycle only: 1 extra face-up card onto the ground pile of
    the **last player in the starting order**.
  - 4P: no initial ground cards.
  - The starting player is random at match start and rotates each cycle.
- Each player has a hand, a **ground pile** (a stack — only its top card
  can be taken; a trailed card covers the previous top), a **collection
  pile** (a stack — top is the most recent card) and banked shalla sets.
- A turn is playing exactly 1 card. Resolution:
  1. Every ground pile whose **top** card matches the played rank gives
     up that one top card.
  2. **2 players only:** if the opponent's collection top matches, the
     consecutive same-rank run from its top is stolen (stops at the
     first different rank; banked shallas can never be stolen).
  3. All simultaneous matches are taken together. If anything external
     was taken and your own collection's top cards share the rank, that
     consecutive run joins the take too — never without an external match.
  4. No match: the card trails face-up onto your own ground pile.
- **Capture order on the collection** (deterministic): ground takes in
  seat order → the stolen run (top-first) → your own joined run
  (top-first) → **the played card last, so it ends on top**. This whole
  batch becomes the player's `lastTake` (what the peek shows). When a
  player's cards are stolen, the stolen ids are trimmed out of their
  `lastTake`; cards banked into a shalla also leave `lastTake`.
- **Shalla:** whenever a collection holds all 4 distinct suits of one
  rank as 4 distinct physical cards, those 4 cards are banked as a set
  (ordinary 12 pts, Jacks 20 pts), recorded with the actual cards,
  protected from stealing. Fewer than 4 distinct suits never counts.
- **Cycle end:** when all hands are empty and the deck is gone, cards
  left on the ground piles go to the cycle's last capturer (shallas are
  extracted again and marked `cycleEnd`). Collections then score:
  single card 1 pt, single Jack 3 pts, plus banked shalla points.
  Totals accumulate; reaching the target ends the match — the highest
  qualifying total wins.

### Redeal math (the documented choice)

Redeals deal **up to 4 cards each, one-by-one in starting order, until
the deck runs out** — if it runs out mid-redeal the remaining cards are
simply dealt out in order. With the online opening deals the numbers
always stay even in practice: every room size leaves 36 cards after the
opening (2P: 52−16, 3P: 52−16, 4P: 52−16), so redeals are 36 → full
rounds of 4-each, with a final short redeal of 2 each (2P), none (3P,
36 divides by 12) or 1 each (4P). The engine additionally advances the
turn to the next seat that actually holds cards, so a hypothetical
uneven hand can never stall a match.

## Protocol (JSON over WebSocket)

Client → server:

| message | fields | notes |
|---|---|---|
| `list` | — | replies `{t:"rooms", rooms:[{code,host,size,target,joined}]}` — listed lobby rooms only |
| `create` | `name, size (2/3/4), target (101/151/201), listed (default true), theme {table,cards}, turnSeconds (10/20/30/60, default 20; `turnTime` also accepted), botDifficulty (easy/medium/hard/pro)` | creator is host, seat 0 |
| `join` | `code, name` | first free seat |
| `rejoin` | `code, token` | restores your seat, in lobby or mid-match |
| `theme` | `theme {table:"t1".."t10", cards:"c1".."c10"}` | **host only**, applies live (lobby or mid-game) |
| `botDifficulty` | `level` | host only, lobby only |
| `start` | `bots: true` (optional) | host only; without `bots` every seat must be human; with it, ≥2 humans are required and empty seats become bots |
| `play` | `cardId` | server validates turn + ownership |
| `nextCycle` | — | after a `cycleOver` phase, starts the next deck cycle (alias `nextRound`) |
| `newMatch` | — | host only, after `matchOver` — rematch in the same room |
| `leave` | — | lobby: frees the seat (host passes on); mid-match: seat stays, marked disconnected |

Server → client:

- `joined {code, seat, token, size}` — keep the token for `rejoin`.
- `lobby {code, size, target, host, listed, botDifficulty, theme, turnTime, humans, seats, canStart}`.
- `rooms` — reply to `list`.
- `state` — per-viewer game state (see below).
- `error {error, code}` — sent to the offending sender only
  (`no-room`, `full`, `started`, `not-host`, `need-humans`, `not-full`,
  `not-turn`, `no-card`, `no-seat`, …).

### The `state` message

```
{ t:"state", phase: "lobby"|"playing"|"cycleOver"|"matchOver",
  code, size, target, theme, turnTime, turnEndsIn (ms|null),
  yourSeat, host, seats:[{name, connected}],
  cycle, turn, starter, deckCount, lastCapturer, lastEvent,
  grounds: [ [cards...], ... ],            // full stacks — face-up/public
  players: [{ name, handCount, groundTop, groundCount,
              collTop, collCount, lastTake, shallas, bankedPts,
              total, connected, bot }],
  yourHand: [cards...],                    // ONLY the viewer's own hand
  cycleSummary }                           // when a cycle/match just ended
```

`lastEvent` describes the last play: `{player, card, kind:
"trail"|"capture"|"steal", captured, fromGround, stolen, ownJoined,
shallas:[sets formed]}`.

`cycleSummary`: `{cycle, cycleScores, totals, shallas (per player),
sweepTo, sweepCount, sweepShallas, matchOver, winner}` — `winner` is a
seat index, or `-2` for a tie at the top.

### Turn timer

On a human's turn the server arms a clock of `turnTime` seconds
(`turnEndsIn` in every state). If it expires, the server auto-plays a
legal card for that seat using `bot.js` at the room's bot difficulty —
exactly as in خسرانة. Bot seats move after ~`BOT_DELAY_MS`.

Rooms are in-memory only: a server restart drops active rooms (same
caveat as خسرانة).

## Tests

`node test.js` boots the server on a local port and plays, over real
WebSockets:

1. A full 2-player bot-driven match to target 101 — must end with a
   winner, with exactly 52 cards conserved in every state broadcast.
2. A 3-player and a 4-player room, started with bot fill, played to at
   least one cycle end.
3. Illegal plays rejected: playing out of turn (`not-turn`) and playing
   a card you don't hold (`no-card`).
4. The public list shows a listed room and hides a private one.
5. The turn timer auto-plays for an idle human seat.

`node test-origins.js` boots the server on a local port and runs the
origin handshake matrix with curl: `null`, `file://`, a missing Origin
header, `https://ekaa2010.github.io`, `https://shallah-server.onrender.com`
and `http://localhost:8080` must each upgrade (101), while
`https://evil.example.com` must be refused (403).
