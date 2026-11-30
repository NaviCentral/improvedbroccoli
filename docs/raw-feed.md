# The raw feed

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

*How KaDesk records Kalshi's WebSocket messages as they arrive, so a session could be replayed (the plan's goal 2, "The raw feed"; KaDesk's decision 17; the replay of a recorded session
is parked: KaDesk's decision 68). Written 2026-11-17, before the code. Everything recorded stays on this PC: it is never uploaded, never committed, and never read in bulk by an AI tool (CLAUDE.md, "Data boundary").*

## What is recorded

- **Every frame the feed receives, before it's parsed,** with the time it arrived, and **every command the feed sends** (subscribe, unsubscribe, `get_snapshot`, `update_subscription`), so replay sees exactly what the core saw and asked for.
- **Events of the connection:** a session opening, a session closing, each ping Kalshi sends (the feed counts a ping as a sign of life, so replay needs them to judge silence as the core did), and a sequence gap the feed detected (a missing `seq` on a subscription), written as a gap.
- **The window's subscription messages (KaDesk's decision 66; private file only).** Each subscription message the window sends over the data channel is written as a `page` line at the moment the channel takes it in, before it is handled: `live-subscribe` and `live-unsubscribe`, `event-subscribe` and `event-unsubscribe`, `account-subscribe` and `account-unsubscribe`, `ticket-subscribe` and `ticket-unsubscribe`. The line holds the validated message as the channel took it in, so a replay could play it as recorded (parked: KaDesk's decision 68). A message that fails the channel's check is not recorded; one that passes it and is then refused (an id already in use, a limit reached, a service not ready yet) is recorded all the same, as the moment the window asked, and the replay plays it too. Nothing else of the window is recorded: not the status stream, not a request, and not a ticket's place, cancel or Close (a place and a cancel are rebuilt from their recorded requests). The lines say which markets, events and panels the window watched, the owner's own activity, so they stay in the private file, which is local only. Nothing is written in a simulated run.
- **Not recorded:** frames arriving on a socket the feed has already left (a stale one), and the handshake of an attempt Kalshi refused (its status code is in the feed's state, not in the file). Neither reached the core.
- **The recorder's own life:** a line when it starts and a line when it stops cleanly. The core starts the public stream's recorder with its live module, at a good `init`, and stops it in the shutdown after the feed has stopped, so every run writes a `start` line and a `stop` line even with no read key, and the feed's `close` comes before the `stop` line. Until a market is watched (the ticker box, so far), the file holds only these lines and the session's own (an `open` and a `close`); a watched market's messages follow from its subscription on: its ticker and trade messages and, since the order-book view, its order-book messages (`orderbook_snapshot` and `orderbook_delta`). A start that finds no clean stop at the end of the previous file writes a gap from the previous file's last line to the new start.

## Where

- One folder per environment, beside its market data: `<data>/<environment>/raw/` (KaDesk's decision 16). The recorder is given the data root and its environment, and builds the folder itself, so the two can't disagree.
- One file per UTC day and per stream: `YYYY-MM-DD.public.jsonl` for the public channels, `YYYY-MM-DD.private.jsonl` for the private ones (`fill`, `user_orders`, `order_group_updates`) and, from step 10b, the order path's REST exchanges (KaDesk's decision 8 point 8, KaDesk's decision 48 point 6: "As built (step 10b)", below). The stream is set per connection: the public feed writes the public file and the private feed (money path step 5) the private one ([market-data.md](market-data.md), "The private channels"). Kalshi also has user hosts of their own for `fill` and `user_orders`; step 5 doesn't use them.
- **Main's file (KaDesk's decision 65 point 2).** Main has no feed, but it triggers and resets the order group itself (the kill switch; [stopping.md](stopping.md)), so it writes a daily file of its own in the same folder: `YYYY-MM-DD.main.jsonl` (the UTC day of the line's `t`). It holds a `start` line (`env`, `stream: 'main'`) when main first writes in a run, one `rest` line per trigger or reset call (the fields of the table below, written after the call has returned or failed: `status` 0 and `err` when no answer came), and a `stop` line when main shuts down cleanly. Nothing is written in a simulated run or when main has no data folder. It is written by `apps/desktop/src/main-raw-recorder.ts` with plain appends, never awaited by the kill switch, and a line that can't be written is lost quietly (counted, and written as a `dropped` gap before the next line or the `stop`). Like the other files it holds account data (the answers), so it is never read in bulk or uploaded. A run's own start is lazy (no call, no file), and a crash leaves no `unclean-stop` gap in this file: a run with no `stop` line is read as not clean.
- Files are appended to and never rewritten. **Seven days are kept, rolling** (decision 21, 2026-11-30, which replaced KaDesk's decision 17's "kept forever, uncompressed, until a week of real use has been measured"): at its start, and again whenever the UTC day changes, each stream's recorder deletes its own day files whose day is more than 7 days before today's, one file at a time, so every line is kept at least seven days. Only names of exactly its own form (`YYYY-MM-DD.<stream>.jsonl`, a real date) are touched; main's `.main.jsonl` files are left out (the owner's 5a: they hold the kill switch's order-group calls, on the kill switch's path). The clock guard: while no file of the stream from before the start is within 8 days of the clock's today (7 kept, plus one), the files from before the start are kept, since a clock set that far ahead at a start would delete them all; the run's own files still roll. It doesn't stop a smaller error, or a jump ahead later in a run once the older files are gone. A delete that fails is tried again an hour later. Lines (counts only): `raw recorder: <n> <stream> day file(s) older than 7 days deleted`, and once each until a clean-up goes through, `raw recorder: an old <stream> day file could not be deleted; trying again in an hour` and `raw recorder: <stream> day files from before this start kept: none is within 8 days of the clock`.
- **The private file (step 5; KaDesk's decisions 8 point 8 and 17).** The private connection writes it through a recorder of its own, with the same kinds of line: `in` for each frame (the `fill`, `user_orders` and `order_group_updates` messages, and Kalshi's replies and errors), `out` for each command, `open`, `close`, `ping`, `gap`, and `start` (with `stream` `private`) and `stop`, and two kinds of its own: `rest` for each exchange of the order path and `page` for each subscription message of the window (KaDesk's decision 66). A missing `seq` on the group channel is written as a `seq` gap; `fill` and `user_orders` carry no `seq`, so no gap can be seen in them. A stream start (each time Kalshi confirms a channel's subscription, the first included) and a missed signal (a message the feed couldn't read, one for a subscription not confirmed this session, or a gap or step back in the group sequence) are points where messages may have been missed, since Kalshi replays nothing; reconciliation (step 10) reads orders, fills and order groups again over REST. At shutdown the two raw recorders are flushed and stopped side by side in the timed step. The lines hold the account's own data (orders, fills, prices, counts, fees), so the file is never read in bulk and never uploaded (CLAUDE.md, "Data boundary").

## The format

JSON Lines: one JSON object per line, UTF-8, `\n` at the end of each. Every line has `t`, the time in milliseconds since the epoch (the PC's clock), and `k`, its kind:

| `k` | Meaning | Other fields |
| --- | --- | --- |
| `in` | A frame received | `c` connection number, `m` the frame's text exactly as received; a binary frame has `b: true` and `m` in base64 |
| `out` | A command sent | `c`, `m` the text sent |
| `open` | A session opened | `c` |
| `close` | A session ended | `c`, `code` if the socket gave one |
| `ping` | Kalshi pinged | `c` |
| `gap` | Something is missing or uncertain | `reason`: `seq` with `c`, `sid`, `expected` and `got`; `unclean-stop` with `from`, the last recorded time (absent when no whole line could be read); `dropped` with `count`, lines the recorder couldn't write; `write-failed` with `to`: between this line's `t` and `to`, lines may appear twice, or one may be cut off, because a write failed part-way and was tried again |
| `start` | The recorder started | `env` (`production`), `stream` |
| `stop` | The recorder stopped cleanly | none |
| `rest` | One HTTP exchange of the order path (private file only, from step 10b) | `method`, `path` (the path and query, without the scheme and host), `status` (0 when no answer came), `ms` (from sending to the answer's text; the request was sent at `t - ms`), `req` (the request body as sent, when there is one), `m` (the response's text exactly as received, when one came), `err` (`network` or `aborted`, when no answer came; a refused redirect reads as `network`). Its `t` is when the answer's text was read, so it agrees with the file's order. Never a request header. |
| `page` | One subscription message of the window (private file only, KaDesk's decision 66) | `m`, the message's JSON text as the data channel took it in (the eight types above). Its `t` is the clock's time when the line is queued, so it agrees with the file's order. A run recorded before KaDesk's decision 66 has no `page` line. |

A blank line can appear where a write was tried again (the line break that keeps a retried line apart is written even if nothing of the failed write reached the disk), and a `write-failed` gap can come before a file's `start` line when the very first write failed; a reader skips blank lines. The connection number is the feed's own: it counts up from 1 for each socket the feed opens, attempts that never opened included, so the first session recorded may be number 2. Nothing is parsed or filtered before it's written: a malformed frame is recorded as received. A line's own `t` decides its file, so a day boundary splits a session across two files.

## Writing

- Lines wait in memory and are appended once a second, one append per file, and at a clean stop. A crash loses at most that second, and the next start writes it as an `unclean-stop` gap: its `t` is the new start, and `from` is the last whole line's `t` in the newest file of that stream (only the file's last 64 KiB is read). A line cut off by the crash isn't counted as recorded, and the next append to that file begins with a line break, so the next line isn't glued to it.
- If a write fails, the lines wait, in order, and are tried again; the next append to that file begins with a line break, and a `write-failed` gap marks the range that may be doubled. Past a bound (200 000 lines or 64 MiB), the oldest are dropped, counted, and written as a `dropped` gap, at the time and in the file of the oldest dropped line, ahead of the other lines once writing works again. A write that fails halfway through a line can't be repaired: the recorder can't tell what reached the disk. Nothing here may bring the core down: building the recorder throws only on an unknown environment or stream, and starting, recording and stopping never throw; a failing disk is only counted and logged, as a fixed phrase on each change of state.
- The recorder logs counts and fixed phrases only, never a frame's contents.

## As built (step 10b): the order path's REST exchanges

*KaDesk's decision 8 point 8 and KaDesk's decision 48 point 6* (`packages/core/src/kalshi/rest-recorder.ts`; the private recorder's `rest` line). A session
recorded without Kalshi's REST answers could never be replayed exactly, so each REST exchange on the order path is written to the
private file, as a `rest` line (the table above), once per attempt (a retried request is one line per try):
- **Everything the order client sends:** order creates and cancels, batch cancels, the order reads, the order group calls, the fill reads
  and the historical cutoff.
- **The shard funding's transfer calls (Kenning's decision 42), in a real run only:** the move (`POST /portfolio/intra_exchange_instance_transfer`), a transfer's status (`GET /portfolio/intra_exchange_instance_transfers/{transfer_id}`) and the lookup in the transfer list (`GET /portfolio/intra_exchange_instance_transfers`). The transfer client sends through the order client's own recording fetch, so each is one `rest` line in the private file with the order path's calls, once per attempt, and never a header (the signed headers, the money key's included, are never read by the recorder). A move's line holds the request body as sent (the amount, both shards and the `client_transfer_id`), so the private file holds each move's exact request and Kalshi's answer; they stay in this local file and never reach a log. The funding's cash reads are the balance route above, already recorded. How funding works: [order-entry.md](order-entry.md), "As built (shard funding)".
- **The REST client's order-path reads, by route:** positions (`/portfolio/positions`), the balance (`/portfolio/balance`),
  Kalshi's portfolio timestamp (`/exchange/user_data_timestamp`), and from KaDesk's decision 49 point 1 the exchange's status
  (`/exchange/status`) and the netting setting (`/portfolio/subaccounts/netting`), whoever reads them (the value panel's, the
  year-end recorder's and the pause watch's reads of those routes are recorded too).
- **The order path's reads of the shared routes, by the caller's mark (KaDesk's decision 65 point 2; the first half is built):** the gateway's
  market and fee reads, and the one-action Close's market read, go to the private file too: `/markets/{ticker}` (the market),
  `/series/{series}` and `/series/fee_changes` (the series and its fee changes), and `/events/{event}` and `/events/fee_changes`
  (the event with its markets, and its fee changes; the fee read needs them too): the base, one of the three roots and exactly one more
  segment, with or without a query. The REST client marks each call it makes at the order
  path's own tier (`Priority.Orders`) with a per-call option on the request it hands to its fetch (`recordMark`, never a header); the
  recording wrapper reads the mark, takes it off before the request goes on, and records a marked read of those three routes as an
  ordinary `rest` line (the line is unchanged in shape). The same routes read at any other priority, the catalog's, the event views', the
  ticket's and the ladder's (and the order reconciler's fee reads, at the background priority), are **not** recorded, and a mark
  records no other route (the lists at the bare roots, anything deeper such as the candles and the order book, the historical tier, the
  portfolio's other reads). Every read the order path makes at its own tier of
  these routes is recorded, not only the gateway's; the Close's market read is an order-path input a replay needs as well.
- **Main's kill-switch trigger and reset of the order group are recorded in a file of main's own (KaDesk's decision 65 point 2, amending KaDesk's decision 49
  point 3):** `YYYY-MM-DD.main.jsonl` (see "Where"), by `apps/desktop/src/main-raw-recorder.ts`, not by the core's recorders. Each call is one
  `rest` line, written after the call has returned or failed. Only one write of main's file is ever in flight: once a write has timed out
  (5 seconds), the file system is not called again until that write settles, and the lines that come meanwhile (or find the queue of 100
  full, or whose write fails) are lost and counted; the next line written, or the `stop` line, is preceded by a `gap` line (`reason`
  `dropped`, `count`), so a replay judges the run not clean. The audit log still has the latch and re-arm.
- **What a line holds:** the method, the path and query, the request body as sent, the status, and the response's text exactly as
  received (or why no answer came), with the time and how long it took. **Never a request header:** the signed headers (the key, the
  signature, the timestamp) are never read by the recorder. The answers carry the account's own data, so they stay in this local file
  (KaDesk's decision 17) and never reach a log.
- **How:** a wrapper around each client's fetch (asked with the path and whether the caller marked the call) hands the caller the same answer it would have had (the text read from a clone, or
  handed back through a stand-in), and records after the text is read; a throw is recorded and thrown again unchanged. The REST client's
  wrapper sits outside the clock's `measuring`, so Kalshi's clock offset is measured as before.
- **When nothing is recorded:** in a simulated run (neither client records, and main's recorder writes nothing either); before the live
  side (and its private recorder) exists; and once the private recorder has stopped. An answer that comes during the shutdown, before the
  recorder stops, is still written. The public recorder never writes a `rest` line. Main's recorder also writes nothing when main has no
  data folder, and nothing after its `stop` (a call that returns after the stop line is not recorded).
- **Long lines:** a page of fills can be several hundred kilobytes, so after a crash the next start's `unclean-stop` gap more often
  has no `from` (only the file's last 64 KiB is read to find it).
- **Growth per order:** each order now writes the gateway's reads to the private file: up to five exchanges (the market, and for the fee
  the event with all its markets, the series and the two fee-change lists), the event's answer being the largest. The private file
  therefore grows with every order, not only with the feed, within the seven days kept (decision 21).

## Replay

A sequence drives the real core in a test, with the clock injected. Committed tests use synthetic sequences only, shaped on recorded
demo traffic (KaDesk's decision 35). Replaying a recorded session was built (KaDesk's decisions 65 to 67), then removed and parked (KaDesk's decision 68).

**As built (step 10c-i; KaDesk's decision 48 point 7).** The replay player and harness are in `packages/core/src/test-support/replay/` (test
support only; the app never imports them):
- **What runs:** the real core (`startCore`), with its real gateway, order client, tracker, reconciler, group keeper, never-flip, sweep,
  one-action Close, ticket service and fill catch-up, and the real live side with both real feeds. Only the catalog, the account
  records, the year-end recorder and the backups are inert, and the ledger runs in-thread on a temporary file. Order keys come from a
  fixed list (`CoreDeps.newOrderKey`), so a sequence knows them in advance. Fake timers drive the clock.
- **What is scripted (the player, `replay-player.ts`):** Kalshi's REST answers, served to a stubbed global `fetch` from the sequence's
  `rest` lines (by method and the path before `?`, the whole path when a line says `exact`; in file order per method and path; the answer
  at the line's `t`, with a `Date` header from it); and both feeds' frames, delivered to fake sockets the feeds open through their test
  seam (`socketFactory`). A request with no scripted answer fails the test; the player never invents an answer. For synthetic
  sequences the player answers each feed's subscribe itself, and a frame names its subscription as `{{sid:<channel>}}`.
- **The sequence file (`sequences/NN-name.jsonl`):** this file's line shape, plus `s` (`public` or `private`) on feed lines, and four
  test-only kinds: `act` (the owner's action through the window's data port: subscribe, account (the account panel's subscription), place,
  cancel, close, put-back; or the latch
  through main's control), `expect` (a result, an order or a fill in the ledger, a request made or not, a line to main), `note`, and the
  `optional`/`repeat`/`exact` flags on `rest` and `out` lines. A sequence longer than 30 s needs a `ping` on both sockets every 10 s, as
  Kalshi sends them, or the feeds reconnect.
- **Parked (KaDesk's decision 68):** the replay of a recorded session (KaDesk's decisions 65 to 67: one clean run played wire-exact through this player
  in a recorded mode, the owner's actions rebuilt from the recording, and the owner's command, `pnpm replay:recorded`, printing counts
  only) was removed with its tests and `tools/replay/`; the last commit that holds it is `303672e`. The recording it needs stays
  (KaDesk's decision 65 point 2, KaDesk's decision 66 point 1).
- **The in-thread ledger and the fake clock:** the ledger's writes cross a real message channel and need real event-loop turns, so the
  player moves the clock in steps of 20 ms (longer for long gaps) and, after each step, waits until the ledger has nothing on its channel
  and no fill queued (`untilIdle`, bounded by 10 s of real time). Without it a busy machine let the clock run past a commit still in
  flight (seen once in about six full-suite runs before the fix; none in 20 runs of the replay folder and 3 full suites under load after).
- **Sequences (step 10c):** `00-start` (the core's start-up: the exchange status, the order group created, the order check and the fill
  catch-up's first round), then the eight of KaDesk's decision 48 point 7, each one test asserting the "not" cases the demo checks saw:
  - `01-place-feed-beats-answer`: the `user_orders` frame comes before the create's answer; the order held once, one create;
  - `02-cancel`: one cancel sent; Kalshi's canceled frame repeats the cancel's own step and adds nothing;
  - `03-immediate-close-filled-before-answer`: the close's fill and executed frame before its answer; the fill held once, no flip;
  - `04-unknown-outcome-looked-up-and-resent`: the create's answer lost; the lookup finds nothing; one resend with the same client order
    ID, never a third;
  - `05-lost-connection-missed-fill-catchup`: the private socket drops, the order fills unseen; after the reconnect the order check and
    the catch-up read it; the fill held once with source `rest`; nothing sent twice;
  - `06-kill-switch-sweep-leaves-outside-order`: after the latch, one batch cancel naming improvedbroccoli's order only; the outside order never
    named in any request;
  - `07-one-action-close-put-back`: the Close cancels improvedbroccoli's far-side ask, its close fills nothing, and the put-back places it again
    through the gateway;
  - `08-order-placed-elsewhere-404-first`: Kalshi's read answers 404, then finds it; added once as placed elsewhere, never as improvedbroccoli's.
- **What the sequences taught** (for writing more): a place reads about seventeen things before its create (the market, its event and
  fee schedules, the netting setting, the exchange status, Kalshi's portfolio timestamp, positions and resting orders); the ticket's
  state reads positions every 5 s while open; the place watches the market's book itself; a `rest` line's `t` is its `Date` header, and
  the core's clock offset (a median of the last seven) refuses orders once it passes 5 s, so a reused (`repeat`) line goes stale; and a
  feed frame for an order improvedbroccoli is committing makes the order check not ready for a moment, so it must come after the create.
