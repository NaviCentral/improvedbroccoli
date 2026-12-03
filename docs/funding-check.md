# The shard-funding check: the run sheet

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo), except the one-off full-access key's "decision 20", which is KaDesk's D20.*

*improvedbroccoli's own carried copy of the shard funding is gone too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

*Note, 2026-11-27, for a run of this sheet again (the run below stays as it was):* a saved on now carries across restarts
(fluffyfiesta's decision 15 (cut 6)), so F1's "Production orders start off" holds only when the setting was saved off, and after the
restarts in F3a and F4 it may already be on. And at each start funding moves no cash until the check for a group tripped while closed
(decision 62) has settled, at the fill catch-up's first round that finds the ledger ready (when the fill stream starts or 30 s after the start,
whichever is first, and later when a round fails); until then, with no trip seen, it counts as stopped
with `start-up-check`, and the funding line reads "Funding waiting for the start-up check" (fluffyfiesta's decisions 27 point 1 and 28 point 6,
2026-11-27; [stopping.md](stopping.md), "Shard funding: what stops a move"). A resting order has no price band now (fluffyfiesta's decision
15 (cut 3)), so the 10¢ rule for the 1¢ bid below is the run's own choice, not the gateway's.

**Approved by the owner on 2026-11-23 (decision 45),** with its exact orders and worst-case cost (decision 26). It is the production check of
the shard-funding step (decisions 42 and 44; [order-entry.md](order-entry.md), "As built (shard funding)"). The market was chosen from
Kalshi's public market data on 2026-11-23 and is checked again on the day (open, prices, shard): the 1¢ bid must stay within 10¢ of the
midpoint, with the ask at 2¢ or more; the fallback is used if the market has closed or moved out of shape, and any other replacement
needs the owner's approval. The owner checks on Kalshi's site that no position is held in it before F3a.

Kenning runs from a terminal at `c:\Users\stebe\dev\Kenning`, so main's and the core's lines show; the steps quote the lines to look for.
The amounts below are the check's own; the owner's balances stay on the owner's screen (the funding line) and out of this file.

## Before the day

1. **Cash, by hand on Kalshi's Exchange Indexes page:** shards 2 and 3 at $9.00 each; at least $30 free on shard 0.
2. **Nothing resting,** and no position in the F3 market.
3. **A one-off full-access key** for Kenning's key setup, made on Kalshi's site, its file kept by the owner (decision 20).

## The check

0. **The key rotation.** In Kenning, "Set up keys" with the one-off key: the setup makes the read key and the money key (`write::trade` +
   `write::transfer`), hands them to the core, then offers to delete the old keys (confirm). Delete the one-off key on Kalshi's site.
1. **F1, read only (no money).** `pnpm start`. Production orders start off: the account section shows `Funding stopped (production orders
   off)` with each shard's cash. Nothing moves.
2. **F2, two floor top-ups ($1.00 + $1.00).** Turn production orders on. The floor tops shard 2 up from $9.00 to $10.00, then shard 3 the
   same. Each move logs `funding: a move was requested`, `funding: a move was accepted`, `funding: a move completed` and `funding: a move
   took N s from its request to complete`; then `funding: the floor is kept`. The two N values (durations, not account data) are the
   measured latency (decision 42 point 5).
3. **F3a, one order on a short shard (a move of about $0.02).** Quit Kenning. Move shard 2's cash to shard 0 by hand (shard 2 at $0.00).
   Start with `$env:KENNING_FUNDING_FLOOR_MICRO="0"; pnpm start`: the log shows `funding: a lowered floor is in force`. (A `$env:` setting
   lasts for the whole PowerShell window, until it is removed or the window is closed.) Turn production
   orders on. On `KXGOLDMON-26NOV3017-T4083.99` (fallback `KXGOLDMON-26NOV3017-T4123.99`; both 1¢ / 5¢ on 2026-11-23, closing 2026-11-30)
   press a ticket: buy YES, 1 contract, bid $0.01. The log shows `gateway: an order waits for cash to be moved to its shard`, the move's
   lines, `gateway: cash was moved for an order; it is checked again`, then the ticket says `Placed:`. Cancel it at once: `Cancelled.`
4. **F3b, the wait running out (a move of about $0.02, no order).** Only if F2's smaller N is 3 s or more; otherwise skipped (the replay and
   unit tests cover the timeout). Quit. Move shard 2's cash back to shard 0 by hand. Start with the floor setting at 0 and
   `$env:KENNING_FUNDING_WAIT_MS` at half of F2's smaller N, in milliseconds (at least 1,500). Press the same ticket: it says moving cash
   is taking too long and the order wasn't sent. The log later shows `funding: a move completed`; Kalshi's order list shows no new order.
5. **F4, the stops ($2.00, then $2.00).** Quit, remove the settings (`Remove-Item Env:KENNING_FUNDING_FLOOR_MICRO, Env:KENNING_FUNDING_WAIT_MS
   -ErrorAction SilentlyContinue`, or use a new PowerShell window) and start normally: the log must not show `funding: a lowered floor is
   in force`, and the funding line shows `(floor $10.00)` on shards 2 and 3. Turn production orders on: the floor first refills shard 2
   to $10.00 (about $10.00 from the other shards). Press the kill switch. Move $2.00 from shard 3 to shard 0 by hand. Restart: Kenning
   starts latched; turn production orders on. For 60 s no move (`funding: moves are stopped (latched)`; nothing new in Kalshi's transfer
   list). Re-arm: a $2.00 top-up of shard 3. Set the trading lock from the tray, and move $2.00 from shard 3 to shard 0 by hand: for 60 s no
   move (`funding: moves are stopped (locked)`). Unlock: a $2.00 top-up.

If any step goes wrong, the check stops there and nothing is retried by hand.

## Worst case

- **Cash moved:** at most $1.00 + $1.00 + $0.02 + $0.02 + $10.00 + $2.00 + $2.00 = **$16.04** of the owner's own cash, between shards 0, 2
  and 3, all recoverable by hand on Kalshi's Exchange Indexes page; within the $100 day.
- **Orders:** one 1-contract bid at $0.01 (F3a), cancelled at once; if it filled first, **$0.02** with the fee. F3b sends no order.
- **Unverified:** whether a transfer has a fee (F1 and F2 show whether a balance drops by more than the move).

## After the check

The owner returns any cash above what's wanted on shards 2 and 3 to shard 0 by hand. F2's measured latency sets `ORDER_WAIT_MS` in
`packages/core/src/funding/limits.ts`, and the floor's size is looked at again with it (decision 42 point 5): a change the owner approves.
The run is recorded below as results and log evidence only, with no amounts beyond the check's own.

## The run of 2026-11-23: passed

Run by the owner from the terminal, the same evening the step was committed (`43f0095`). Recorded as results and log evidence only: the
owner's balances stay out of the repo.

- **Before the day, a change:** shards 2 and 3 were below $9.00 when F2 started, so F2's two top-ups were larger than $1.00 each (each
  within the $25 move). The owner approved raising the check's worst case to about $30 moved in all, every cent of it the owner's own cash
  between shards 0, 2 and 3, within the $100 day (the owner's answer during the run, decision 45 as amended).
- **Step 0, the rotation:** the setup made the read key and the money key; the core's group checks and the feeds came up with them.
- **F1, passed:** `funding: moves are stopped (production-off)` while production orders were off.
- **F2, passed:** two floor top-ups, each `funding: a move took 0.8 s from its request to complete`, then `funding: the floor is kept`.
- **F3a, passed:** with the floor lowered (`funding: a lowered floor is in force`), the 1-contract $0.01 bid on
  `KXGOLDMON-26NOV3017-T4083.99` logged `gateway: an order waits for cash to be moved to its shard`, one move (0.8 s), `gateway: cash was
  moved for an order; it is checked again` and `gateway: an order was placed`, about 4 s after the press; it was cancelled at once and
  never filled.
- **F3b, skipped,** as the sheet says: F2's moves took 0.8 s, under 3 s.
- **F4, passed:** the first start after F3a still had the floor setting (a `$env:` setting lasts for the PowerShell window; the sheet now
  says to clear it). Started again without it, the floor refilled shard 2 at once (0.8 s). Latched by the kill switch, before and after a
  restart that started latched (`latch at start: latched`), no move was made (`funding: moves are stopped (latched)`); the re-arm brought a
  top-up of shard 3 (0.8 s). With the trading lock set for 72 s, no move (`funding: moves are stopped (locked)`); unlocking brought a
  top-up (0.7 s). The kill switch tripped and the re-arm reset the three groups each time.
- **Measured:** every move took 0.7 to 0.8 s from request to complete; the order in F3a waited about 4 s in all, most of it the cash reads. The owner then set the order's wait to 6 s (it was 10 s).
- **Seen, cosmetic, fixed afterwards:** a `funding: a shard's cash could not be read` line at shutdown (the reads cut off by the shutdown);
  `funding: moves are stopped (locked)` logged 39 s after the lock (the floor notices a stop at its next check; the stop itself is asked at
  every move).
- **Still unverified:** whether a transfer has a fee, and whether a shard's balance already leaves out what its resting orders hold (no read
  was made while the F3a bid rested).
