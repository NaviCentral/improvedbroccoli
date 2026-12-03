# The cut-over: the run sheet

*History (decision 53, 2026-12-02). This describes the cut-over of the order path, at which improvedbroccoli placed, moved and cancelled its first production orders, with fluffyfiesta's and Kenning's cut-overs before it as history. improvedbroccoli built that order path and cut it on 2026-12-02 when it stopped placing orders (docs/decisions.md, decision 53; docs/plan.md, "The cut"). Nothing in it is in the code now, apart from the key setup, which makes the read key from the one-off full-access key and deletes that key (step 8's check, decision 29), the read-only account panel and the chart. It is kept as the record of what was built and checked.*

improvedbroccoli's own run sheet comes first, and in it a bare decision number is improvedbroccoli's. fluffyfiesta's cut-over and
Kenning's follow as history, under the note that marks them.

## improvedbroccoli's cut-over: run on 2026-11-30

**Drafted on 2026-11-30 and its markets read again that day at 16:37 UTC, for the owner's approval** with its exact orders and worst-case cost (CLAUDE.md, "Production only"). **Run by the owner the same
day**, from the sheet as read again at 16:37 UTC; the record is under "The run of 2026-11-30", after "Afterwards". It is
the cut-over's steps 4 and 5 ([plan.md](plan.md), "The cut-over, in detail"), and its gate is the plan's "Cut-over" row. It runs on
tara (decision 26), in improvedbroccoli, with fluffyfiesta running on Kusanagi beside it on the same Kalshi account (decision 5).
Every order is 1 contract, and every market is on exchange index 0, so no cash moves between shards.

**What it proves:** improvedbroccoli trades on its own keys, beside fluffyfiesta, with the carried money path:
- **A:** a far post-only order placed and cancelled;
- **B:** improvedbroccoli's kill switch cancels its own resting order and leaves fluffyfiesta's, then the re-arm;
- **C:** a 1-contract round trip from the chart.

**What to report back:** for each step, "done", or the words the app showed where they differ from this sheet. Don't paste balances,
fills or other account data (CLAUDE.md, "Data boundary"): the app's own result lines are enough. The run is recorded here afterwards as
results and log evidence only.

### The markets

Read from Kalshi's public market data on 2026-11-30 at 05:46 UTC, and again at 16:37 UTC: each market, its order book, its series'
fees and its last 1,000 trades. The figures below are the 16:37 read's. All four are still open (`active`), on exchange index 0, in
whole cents (`linear_cent`), and their series charge `quadratic_with_maker_fees`, so a resting order that fills pays a maker's fee too.
The figures below count 2¢ of fee for every order that could fill.

- **`FAR` = `KXNHL-27-MIN`,** "Will Minnesota Wild win the 2026-27 Stanley Cup® Finals?" (event `KXNHL-27`; closes 2029-06-30).
  - Its book: YES bid 11¢, ask 12¢, as at 05:46; 28 trades in 24 hours.
  - The far bids (`gateway/far-prices.ts`): the first at the midpoint less 10¢, rounded up to a whole cent, then a cent apart, each at
    least 1¢ behind the best bid. Here 2¢ and 3¢. improvedbroccoli's far bid is the second, **3¢**, and fluffyfiesta's in check B the
    first, **2¢**, so the two can be told apart on Kalshi's site. Both rest behind every bid from 4¢ up (more than 580,000 contracts at
    8¢ to 11¢ alone).
  - Its shape for far orders: a best bid of 5¢ or more and a spread of 12¢ or less.
- **Fallback `FAR2` = `KXNHL-27-COL`,** "Will Colorado Avalanche win the 2026-27 Stanley Cup® Finals?" (the same event). 10¢ / 11¢ at both
  reads; improvedbroccoli's far bid **2¢**, fluffyfiesta's **1¢**.
- **`TRIP` = `KXNFLMVP-27-BPUR`,** "Will Brock Purdy win the MVP?" (event `KXNFLMVP-27`; closes 2028-02-12).
  - Its book: YES bid 22¢ (594 contracts), then 21¢ (619); YES ask 23¢. It was 20¢ / 21¢ at 05:46, and has traded between 21¢ and 23¢
    since 11:00 UTC.
  - Busy, with a short queue at its bid: 20 trades in the hour before the read, 4 of them sells into the YES bid (323 contracts); 668
    trades in 24 hours. fluffyfiesta's own chart round trip ran on it on 2026-11-29 ([orders-check-2.md](orders-check-2.md)).
  - Its price moves while San Francisco plays: **run check C when no 49ers game is on.** Their next game is on Sunday, 6 December, at
    10:00 a.m. PT (18:00 UTC), at the New York Giants (from web search results, not read on the NFL's own page).
- **Fallback `TRIP2` = `KXNHL-27-CAR`,** "Will Carolina Hurricanes win the 2026-27 Stanley Cup® Finals?" (event `KXNHL-27`). 17¢ (229
  contracts, then more than 500,000 at 16¢) / 18¢; it was 18¢ / 19¢ at 05:46. Quieter: 144 trades in 24 hours, 2 in the hour before the
  read, so its fill may take longer.

**All four are read again on the day, just before the run:** open, the book in shape, index 0. A market that has closed or moved out of
shape takes its fallback. The prices below are those of the 16:37 read; the far prices and the round trip's limits are worked out again from
the book on the day, and a worst case that rises is approved again. Any other market needs the owner's approval first.

### Before the day

1. **Steps 1 to 3 are done** (the plan), and on tara the typecheck, the unit tests and the page's Playwright suite pass (2026-11-30).
2. **improvedbroccoli tried once on tara against the simulated Kalshi** (no keys, nothing sent): in a new PowerShell window at
   `c:\Users\stebe\dev\improvedbroccoli`, `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start:plain`. The window opens with the
   SIMULATED KALSHI band. Close the window, then that PowerShell window too.
3. **A one-off full-access key**, made on Kalshi's site, its file kept by the owner, for improvedbroccoli's key setup. It is deleted on the
   site once the setup is done.
4. **Cash on shard 0:** at least $2. Nothing is needed on shards 2 and 3.
5. **fluffyfiesta**, on Kusanagi, running in production with production orders on, for check B's one far bid. On Kalshi's site, the owner
   checks that **no position is held and nothing rests in the four markets above**, whichever app placed it: the caps, never-flip and
   the round trip's Close read the whole account (decision 5). The owner tells Claude only "clear", or which market isn't.

### On the day

On tara, in a **new** PowerShell window (so Node is on its path) at `c:\Users\stebe\dev\improvedbroccoli`. improvedbroccoli talks
only to production. The steps quote the lines to look for in that window.

1. **Start:** `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`.
   Its first part keeps a window that ran the simulated try from starting the simulated Kalshi again. That happened on 2026-11-30:
   the key setup then asked for the throwaway key's ID and refused the real one with `authentication_error`. In production there is
   no SIMULATED KALSHI band, and Set up keys asks for the key's private-key file. The start logs `funding: a lowered floor is in force`:
   the cash floor of shards 2 and 3 is nothing for this run, so nothing is moved to top them up. With no latch file yet, it starts
   LATCHED.
2. **The keys:** the Account tab's Keys, Set up keys, with the one-off key. The page says "Keys set up."; the status line says TRADING,
   with PRODUCTION ORDERS OFF. Kalshi's API keys page lists "improvedbroccoli read" and "improvedbroccoli trading" (the money key: trade
   and transfer). **Delete the one-off key** on that page.
3. **Its order groups:** the core makes one on each of shards 0, 2 and 3: `order group: a group is made (a limit of 3 contracts); main is
   to save it (index 0)`, the same for `(index 2)` and `(index 3)`, then `order group: main saved the group; orders may carry it` for
   each. A first group on index 2 may read back as missing at once and be replaced (`order group: the group main holds is not in the
   trading account; another is made (index 2)`), as in fluffyfiesta's run ([kalshi-facts.md](kalshi-facts.md), "Order groups"); the
   empty first one stays on Kalshi.
4. **The records start, from 2026 only** (decisions 7 and 25), by themselves: `ledger: Kalshi's fills are checked (<n> read)`, and about a
   minute after the keys `ledger: account records read (<n> new, <m> changed)`. Nothing from before 2026-01-01 comes in. The records
   backfill is not run on the day.
5. **Re-arm,** after looking at the account: the LATCHED chip's Re-arm, and its confirmation. The lines: `re-arm: checking that none of
   improvedbroccoli's orders rests`, `re-arm: none of improvedbroccoli's orders rests`, `re-arm: resetting 3 order group(s)`, `re-arm: 3
   order group(s) reset`, `re-arm: done`, and LATCHED is gone.
6. **Production orders on, then the caps lifted:** click PRODUCTION ORDERS OFF, then "Turn production orders on" in its box: PRODUCTION
   ORDERS ON. Then click CAPS, then "Lift the caps" in its box: the chip reads CAPS LIFTED until a time 24 hours on, and the lines are
   `caps: lifted`, then `order group: the limit is raised to 100 contracts (the caps are lifted) (index 0)` and the same for `(index 2)`
   and `(index 3)`.

### The checks

**Check A: a far order, placed and cancelled.** In `FAR`'s ticket (type `KXNHL-27` in the toolbar's field, press Enter, pick "Minnesota
Wild"): buy 1 YES, **Post-only** ticked, at improvedbroccoli's far bid (3¢ at the read). Send: `Placed:`, and the order is on Kalshi's
site. Then its Cancel: `Cancelled.`, and it's gone from the site.
- Worst case, if it filled before the cancel: 3¢ plus a 2¢ fee, **$0.05** (`FAR2`: 2¢, $0.04). A filled far order is a 1-contract
  position, closed with the one-action Close; the worst case already counts it as lost.

**Check B: the kill switch leaves fluffyfiesta's order.**
1. **In fluffyfiesta on Kusanagi:** in `FAR`'s ticket, buy 1 YES, post-only, at fluffyfiesta's far bid (2¢): `Placed:`. Nothing of
   improvedbroccoli's rests at this moment.
2. **In improvedbroccoli:** the same order as check A (3¢), left resting: `Placed:`. Kalshi's site shows both bids, 3¢ and 2¢, and
   improvedbroccoli's account panel shows the 2¢ one as placed elsewhere.
3. **Press improvedbroccoli's KILL SWITCH** (its button, or Ctrl+Alt+Shift+J; fluffyfiesta's own hotkey is Ctrl+Alt+Shift+K, and isn't
   pressed). improvedbroccoli shows LATCHED, and the lift ends with the latch. The lines:
   - `order group triggers: 3 confirmed, 0 to retry` and `every order group is triggered; the trigger is no longer pending`, and **no**
     line `order group trigger: Kalshi no longer has the group; counted as confirmed`;
   - `private feed: an order group update (triggered)` three times;
   - the sweep: `kill switch: sweep: 1 of improvedbroccoli's orders cancelled`, or `kill switch: sweep: nothing of improvedbroccoli's
     rests` if the group's trip cancelled it first.

   On Kalshi's site, improvedbroccoli's 3¢ bid is gone, and **fluffyfiesta's 2¢ bid still rests**. fluffyfiesta shows nothing new: its
   kill switch, latch and order group are untouched.
4. **Re-arm,** after looking at the account, as in "On the day" step 5: `re-arm: done`, `private feed: an order group update (reset)`
   three times, and LATCHED gone. fluffyfiesta's 2¢ bid still rests.
5. **The caps lifted again** (the CAPS chip, as in "On the day" step 6), then one more far bid of improvedbroccoli's in `FAR` (3¢):
   `Placed:` (the reset groups take orders again), then Cancel: `Cancelled.`.

- Worst case: improvedbroccoli's two bids, $0.05 each, and fluffyfiesta's, 2¢ plus a 2¢ fee, $0.04: **$0.14** (`FAR2`: $0.11).

**Check C: a 1-contract round trip from the chart.** A chart click never takes: it buys at or below the best bid and is sent only when
its preview says it would not trade at once (fluffyfiesta's decision 29 point 2). So the round trip opens as a resting bid that waits
for a seller, and closes by the position's Close, which takes at once. As fluffyfiesta's D5 and D6 ([orders-check-2.md](orders-check-2.md)).
1. Type `KXNFLMVP-27` in the toolbar's field, press Enter, and pick "Brock Purdy". In the ticket, set the count to 1 and tick
   **Post-only**: a chart click places with the ticket's count and toggle.
2. **Arm One-click:** in the Candles section's toolbar, the One-click chip's tooltip reads "One-click is off: …". Press it: the chip's word
   turns red, and the status line shows a red ONE-CLICK marker.
3. **The open:** click once just under the lower dashed line (the best bid, 22% at the 16:37 read), within a cent of it. If the chart
   says "Inside the spread…", click a little lower. The ticket says `Placed: …`, and a line appears a cent under the bid (21%), with a
   ✕. Press on that line (not its ✕), drag it up until it sits between the two dashed lines, and release: `Moved.`, and the line sits at
   the bid's dashed line (22%). If it fills at 21¢ before the drag, skip the drag.
4. **Wait for a fill,** up to 30 minutes. If the bid moves up first, drag the line up between the dashed lines again, **never above
   24%**. When it fills, the order's line goes and a position line appears, with a Close box; the lines are `private feed: a fill` and
   `ledger: a fill recorded`. If nothing has filled after 30 minutes, press its ✕ (`Cancelled.`) and report: the round trip then waits
   for another try.
5. **The close:** hold the position more than 15 s (the order group's window), then press the position line's **Close** box once.
   Nothing asks. The ticket says `Closed and filled.`, the line `close: the close filled the whole position` shows, and the position line
   goes; no position on Kalshi's site. The close: sell 1 YES, reduce-only, immediate-or-cancel, at a limit 3 ticks under the best bid.

- The orders: buy 1 YES at 21¢, post-only, by the click; Kalshi's amend to the best bid (22¢, no higher than 24¢); the Close.
- Worst case: the buy at 24¢ lost entirely if the price fell to nothing before the Close, plus two 2¢ fees: **$0.28** ($0.26 at the
  05:46 read, when the bid was 20¢ and the limit 22¢). If the Close filled nothing, the position stays, and $0.26 is at risk until it is
  closed; report it. `TRIP2`: the bid 17¢ and never above 19¢, **$0.23**.
- Expected: the 1¢ spread plus a maker's and a taker's fee, about $0.05.

### Headroom (CLAUDE.md, "Headroom")

- **The caps are lifted for the run** (the CAPS chip, for 24 hours): the gateway skips the market, event, open-orders and daily caps,
  and the order groups' limit is raised to 100 contracts. The run stays inside them anyway: $0.47 at worst against the day's $10; at
  most 2 orders rest at once (check B), against 3 open orders and 3 contracts a market. They are lifted because the caps count both
  apps' orders and positions (decision 5), and fluffyfiesta's may be there too. While they're lifted one order may be up to 100
  contracts, so **look at the ticket's count before each Send**.
- **The order groups' limit** (3 contracts filled within 15 s on one shard trips the group): the round trip's two fills are more than 15 s
  apart, and the limit is 100 while lifted. The caps aren't restored within 15 s of a fill.
- **Funding:** no floor for this run (`IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = 0`), and every order is on index 0, so improvedbroccoli
  moves no cash. fluffyfiesta's own funding runs as it always does.
- **fluffyfiesta's caps** count improvedbroccoli's orders too. When it places its bid in check B nothing of improvedbroccoli's rests, and
  this run's orders come to well under its $10 a day.
- **Not lifted:** never-flip, the live-feed and clock guards, the 5-second identical-order rule (check B's bids repeat check A's well
  after 5 s), the error alarm (5 failed orders in 60 s) and Kalshi's own rate limits. The run sends nothing they would refuse.

### The worst case in all

Check A $0.05 + check B $0.14 + check C $0.28 = **$0.47**, within the day's cap of $10 ($0.45 at the 05:46 read). With every fallback it
is less: $0.04 + $0.11 + $0.23 = $0.38. The expected cost is about $0.05: the round trip's spread and fees. The far orders are cancelled unfilled.

### Afterwards

- **The caps restored,** at least 15 s after the last fill: a click on the CAPS LIFTED chip, `caps: restored (owner)`.
- **Production orders off:** a click on PRODUCTION ORDERS ON, `production orders: off`. That disarms One-click too.
- **fluffyfiesta's far bid cancelled,** in fluffyfiesta on Kusanagi: `Cancelled.`. Nothing of either app rests in the four markets.
- **Quit improvedbroccoli** (close its window), then close that PowerShell window, so the floor setting goes with it and the next start
  keeps the $10 floors on shards 2 and 3.
- **The run is recorded** here, under a heading of its own after this section, as results and log evidence only, and a checkpoint goes in
  [checkpoints.md](checkpoints.md) before the gate (CLAUDE.md).

**Not checked by this run:** perps orders (the next phase); the records backfill in production (on the owner's word, later); the
packaged build.

### The run of 2026-11-30: at the gate

Run by the owner on tara, in improvedbroccoli, with fluffyfiesta on Kusanagi. Claude read improvedbroccoli's log (fixed phrases only;
times are US Mountain, UTC−7). Recorded as results and log evidence only: the owner's orders, prices, amounts and record counts are
account data and stay out of the repo.

- **The first start was the simulated Kalshi.** The production line, run in the PowerShell window of the simulated try, kept
  `IMPROVEDBROCCOLI_SYNTHETIC` from it, and the key setup refused the real key (`authentication_error`). Nothing reached Kalshi. The
  start line now clears that setting first ("On the day", step 1).
- **The start and the keys:** `funding: a lowered floor is in force`, `no saved latch; starting latched until armed`, `production orders:
  no saved setting; starting off`. The key setup made "improvedbroccoli read" and "improvedbroccoli trading" on Kalshi. The one-off key
  stayed on Kalshi: the setup never deletes it, and step 2 leaves that to the owner on Kalshi's site.
- **The order groups:** one made on each of index 0, 2 and 3, each triggered while latched. **The first groups on index 2 and 3 both
  read back `404` and were replaced** (fluffyfiesta's run saw it on index 2 only); the first two stay on Kalshi, empty. Then `order
  group: the start-up check found nothing that could have tripped a group`.
- **The records** came in by themselves: `ledger: today's orders on Kalshi are checked (0 added from elsewhere, 0 still to add)`,
  `ledger: account records read`, `ledger: Kalshi's fills are checked (0 read)`, and the fill catch-up's `ledger: a fill recorded` lines.
  That nothing before 2026 came in wasn't read from the data (CLAUDE.md, "Data boundary"); step 1's tests stand for it.
- **The re-arm:** `re-arm: none of improvedbroccoli's orders rests`, `re-arm: 3 order group(s) reset`, the feed's `reset` three times,
  `re-arm: done`. Production orders on at 10:30.
- **The caps stayed down** (not lifted). The gateway refused one order for the market cap and two for the open-orders cap. The open-orders
  refusals came while two of improvedbroccoli's bids and fluffyfiesta's one rested: the caps count the other app's orders (decision 5),
  shown in production.
- **Check A, passed:** a bid placed at 10:30:55 (`gateway: an order was placed`, the feed's `resting`) and cancelled at 10:35
  (`gateway: an order was canceled`, the feed's `canceled`).
- **fluffyfiesta's bid** was seen at 10:32 (`ledger: an order update came for an order keyed like improvedbroccoli's that the store does
  not hold; it is looked up`, then `ledger: an order placed elsewhere is added to the day`) and cancelled in fluffyfiesta at 10:35:58.
- **Check C, accepted without a fill,** on `KXNFLMVP-27`. A chart click placed a bid at 10:33:48; two drags moved it by Kalshi's amend
  (`gateway: an order was moved`, the feed's `resting`), and it was cancelled at 10:35. A second, placed at 10:36:26 and moved twice,
  rested until the kill switch. Nothing filled, so the Close wasn't exercised. The owner: the market was too illiquid, "but that's okay,
  the functionality seems to be correct and equivalent in broccoli to that in fiesta", and it "cleared as would be expected".
- **Check B, the kill switch, passed for improvedbroccoli's own order.** Pressed from its button at 10:48:41: latched; `kill switch:
  sweep: 1 of improvedbroccoli's orders cancelled` (check C's second bid); `order group triggers: 3 confirmed, 0 to retry`; `every
  order group is triggered; the trigger is no longer pending`; the feed's `triggered` for index 3, 2 and 0, and no "not found"; then
  `kill switch: sweep: nothing of improvedbroccoli's rests`. **Nothing of fluffyfiesta's rested at the press,** so the clause
  "leaving fluffyfiesta's" wasn't tried in production. The owner accepted the gate without it (12b; decision 27). improvedbroccoli
  wasn't re-armed, so it starts latched next time.
- **Afterwards:** `production orders: off` at 10:51:36, and improvedbroccoli quit at 10:51:48. Nothing filled in the run, so no position
  came from it, and the caps needed no restoring.
- **The gate, as the owner accepted it (decision 27):** on improvedbroccoli's own new keys, beside fluffyfiesta, far post-only orders
  were placed and cancelled; the kill switch cancelled improvedbroccoli's resting order; and orders from the chart were placed, moved
  and cancelled. **Not tried in production:** the kill switch leaving another app's order, and the chart round trip's Close.
- **Seen in the log, for the perps phase:** `perps: margin market: "volume_notional_value_dollars" is not a usable number`, four times
  ([open-items.md](open-items.md)).

### Step 8's production check: the key setup deletes the one-off key (decision 29): passed on 2026-11-30

**What it shows:** against Kalshi, a key setup on tara replaces improvedbroccoli's two keys, deletes the old two after the owner
confirms, and then deletes the one-off full-access key it was given, signed by that key itself. Whether Kalshi lets a key delete itself
isn't in its docs; this check finds out. **No order is sent, and no cash moves: the worst case is $0.**

**Before:** step 8's commit is pushed, and tara's copy is at it. The cut-over's one-off key is already deleted on Kalshi's site (the
owner, after the run). A new one-off full-access key is made on Kalshi's site, its private-key file saved where the owner chooses.

**The steps,** on tara, in a new PowerShell window at `c:\Users\stebe\dev\improvedbroccoli`:
1. `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`.
   No SIMULATED KALSHI band; LATCHED and PRODUCTION ORDERS OFF, as the cut-over left them, so nothing can be sent.
2. The Account tab's Keys: the intro ends "then deletes the full-access key on Kalshi, so use one made for this." Type the new key's ID,
   Set up keys, and pick its file.
3. The progress runs to "Deleting the full-access key on Kalshi…". A native box asks to delete the 2 old improvedbroccoli keys: Delete.
4. **The result:** the page says "Keys set up." and nothing more. If it adds "The full-access key you used may still be on Kalshi:
   improvedbroccoli couldn't confirm it was deleted…", Kalshi most likely didn't let the key delete itself (the window logs `key setup:
   the full-access key may still be on Kalshi; the owner deletes it there`): delete it on the site if it's there, and report it.
5. **On Kalshi's API keys page:** "improvedbroccoli read" and "improvedbroccoli trading" once each (the new ones), and neither the
   one-off key nor the old improvedbroccoli keys. The owner reports only "as said" or what differs.
6. Close improvedbroccoli, then the PowerShell window, and delete the one-off key's private-key file.

**Afterwards:** the result goes under this heading as results and log evidence only, and Kalshi's answer becomes a fact in
[kalshi-facts.md](kalshi-facts.md).

**The run of 2026-11-30: passed.** Approved with step 8's commit (the owner's 21) and run by the owner on tara. The owner: "new key
installed, 2 new keys on kalshi created, one-off full key deleted automatically". So, against Kalshi:
- the setup made and stored "improvedbroccoli read" and "improvedbroccoli trading";
- **a full-access key may delete itself:** the setup's last call, `DELETE /api_keys/{id}` signed by the one-off key, was answered as
  done, and the key is gone from Kalshi's API keys page.

The log (fixed phrases): no `key setup: the full-access key may still be on Kalshi` line. The new keys reached the core at 12:05:40 US
Mountain (`live feed live: connected`, `private feed live: connected, the account channels are subscribed`, `kill switch: sweep:
nothing of improvedbroccoli's rests`). Before the setup, from the start at 12:05:08, Kalshi refused the read key stored at the cut-over
(`live feed auth-failed: Kalshi did not accept the read key`, `orders: order group-get: read failed (401, unauthorized, Kalshi's code
authentication_error)`), most likely because the old keys had already been deleted on Kalshi's site. The order groups stayed in use, and
LATCHED and PRODUCTION ORDERS OFF held throughout, so nothing could be sent.

---

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

fluffyfiesta's cut-over comes first. Kenning's own cut-over from KaDesk (2026-11-23) follows as history, under its own heading.

## fluffyfiesta's cut-over: approved by the owner on 2026-11-27 (decision 23)

**Approved by the owner on 2026-11-27 (decision 23)** with its exact orders and worst-case cost (CLAUDE.md, "Production only"). The
cut-over is decision 8, with decisions 6, 20 and 22; its gate is the plan's "Cut-over" row under Phases. The markets were chosen from
Kalshi's public market data on 2026-11-27 and are looked at again on the day (open, the book in shape, the shard), with the fallback used
if one has closed or moved out of shape; any other replacement needs the owner's approval first. The owner checks on Kalshi's site that no
position is held in any of them before the first order. Every order is 1 contract.

fluffyfiesta runs from a terminal at `c:\Users\stebe\dev\fluffyfiesta` with `pnpm start`, so main's and the core's lines show; the steps
quote the lines to look for. It talks only to production. The run's amounts are the check's own; the owner's balances stay on the owner's
screen and out of this file.

### Before the day

1. **The seed's gate passed** (2026-11-27, [checkpoints.md](checkpoints.md)), and the import's rewrite of each order's stored source
   (decision 22) is built, reviewed and pushed.
2. **Kenning stays closed** (decision 20). On Kalshi's site nothing rests, and no position is held in the gate's markets; anything of
   Kenning's still resting is cancelled there by the owner.
3. **A one-off full-access key** for fluffyfiesta's key setup, made on Kalshi's site, its file kept by the owner (KaDesk's decision 20).
   It is deleted on the site once the setup is done.
4. **Before 22:00 UTC on 2026-11-30** (5 pm in New York), when check A's shard-2 market closes. Later than that, a shard-2 replacement
   is brought for approval.

### On the day

1. **Kenning's data is imported,** before fluffyfiesta is ever started in production, with Kenning closed (decisions 6 and 22;
   `tools/import/data-import.mts`). In PowerShell at `c:\Users\stebe\dev\fluffyfiesta`:
   - `node tools/import/data-import.mts --from "$env:APPDATA\Kenning" --dry-run` runs every refusal check and lists what it would copy,
     writing nothing in either folder;
   - `node tools/import/data-import.mts --from "$env:APPDATA\Kenning"` copies Kenning's `data\production\` (the ledger, the market data,
     the snapshots file and the raw recordings) into fluffyfiesta's, with each order's stored source rewritten to fluffyfiesta's, and
     ends with `import: done, N files, M checks equal, 0 skipped`.
   - It refuses, copying nothing, if fluffyfiesta's folder already holds data, Kenning's has no ledger, a file is from another
     environment or a newer version, a database wasn't closed cleanly, an order's stored source is a value it doesn't know, or an order
     that becomes fluffyfiesta's has a key fluffyfiesta couldn't have made (not a lower-case UUID). Kenning's
     folder is never written to, and stays as the backup. The report (`%APPDATA%\fluffyfiesta\data\import-report.json`) holds counts,
     sums and hashes: the owner's to read, never an AI tool's. The owner tells Claude only its last line.
2. **fluffyfiesta starts in production:** `$env:FLUFFYFIESTA_FUNDING_FLOOR_MICRO = '0'; pnpm start`. The setting takes the cash floor
   of shards 2 and 3 to nothing for this run, so nothing is moved to top them up (see Headroom); the start logs `funding: a lowered
   floor is in force`. With no latch file yet, it starts LATCHED.
3. **fluffyfiesta's keys:** the Account tab's Keys, Set up keys, with the one-off key. The page says "Keys set up."; the band says
   TRADING, with PRODUCTION ORDERS OFF. Kalshi lists "fluffyfiesta read" and "fluffyfiesta trading" (the money key: trade and
   transfer). The owner deletes the one-off key on Kalshi's site.
4. **Its order groups:** the core makes one on each of shards 0, 2 and 3: `order group: a group is made (a limit of 3 contracts); main is
   to save it (index 0)`, and the same for `(index 2)` and `(index 3)`; then `order group: main saved the group; orders may carry it`
   for each.
5. **Re-arm,** after looking at the account: the LATCHED chip's Re-arm, and its confirmation. The lines: `re-arm: checking that none of
   fluffyfiesta's orders rests`, `re-arm: none of fluffyfiesta's orders rests`, `re-arm: resetting 3 order group(s)`, `re-arm: 3 order
   group(s) reset`, `re-arm: done`, and LATCHED is gone. It refuses, still latched, while any order of fluffyfiesta's rests on Kalshi,
   which since the import includes Kenning's (decision 22): "Before the day" step 2 sees to that.
6. **The ledger catches up** from Kalshi's fills since Kenning last ran, by itself ([ledger.md](ledger.md), "As built (step 10a-i):
   the fill catch-up").
7. **Production orders on and the caps lifted,** in the status line: click PRODUCTION ORDERS OFF, then "Turn production orders on" in
   its box: PRODUCTION ORDERS ON. Then click CAPS, then "Lift the caps" in its box: the chip reads CAPS LIFTED until a time 24 hours on,
   and the lines are `caps: lifted`, then `order group: the limit is raised to 100 contracts (the caps are lifted) (index 0)`, and the
   same for `(index 2)` and `(index 3)`.

### The gate

**Check A, the far orders** (the plan's "far post-only orders on index 0 and on another index, each cancelled at once"). For each market
below, in the ticket: a 1-contract YES bid, post-only, at its far price: the book's midpoint less 10¢, rounded up to a whole cent, and at
least 1¢ behind the best bid (`gateway/far-prices.ts`: it rests behind the book's own orders and is unlikely to fill). Send: `Placed:`,
and the order is on Kalshi's site. Then its Cancel: `Cancelled.`, and it's gone from the site.

| Shard | Market (2026-11-27: bid / ask) | Far bid | Fallback (bid / ask; far bid) | Worst case if it filled before the cancel |
|---|---|---|---|---|
| 0 | `KXNHL-27-CAR` (17¢ / 18¢) | 8¢ | `KXNHL-27-MIN` (12¢ / 13¢; 3¢) | 8¢ plus a fee of at most 1¢: **$0.09** |
| 2 | `KXCOPPERMON-26NOV3017-T5.61` (46¢ / 50¢; closes 11-30) | 38¢ | `KXCOPPERMON-26NOV3017-T5.67` (26¢ / 30¢; 18¢) | 38¢ plus 1¢: **$0.39** |
| 3 | `KXWNBA-27-LV` (16¢ / 22¢) | 9¢ | `KXWNBA-27-ATL` (12¢ / 16¢; 4¢) | 9¢ plus 1¢: **$0.10** |

On the day each far price is worked out again from the book then; a moved book moves it, and the worst case is approved again if the
total rises. A filled far order is a 1-contract position, closed with the one-action Close; its worst case already counts it as lost.
If shard 2's or shard 3's cash can't pay for its bid, fluffyfiesta moves the shortfall from another shard first (`gateway: an order waits
for cash to be moved to its shard`, then `gateway: cash was moved for an order; it is checked again`); the cash stays in the account.

**Check B, the kill switch over the three order groups** (the plan's resting orders cancelled by the kill switch and the order group's
trip; Kenning's decision 27's trip test).
1. The same three far bids as check A, placed again and left resting: all three show on Kalshi's site.
2. Press KILL SWITCH. The window shows LATCHED. The lines:
   - `order group triggers: 3 confirmed, 0 to retry` and `every order group is triggered; the trigger is no longer pending`, and **no**
     line `order group trigger: Kalshi no longer has the group; counted as confirmed` (that line would mean a trigger was answered "not
     found");
   - `private feed: an order group update (triggered)` three times (Kalshi reporting each group tripped);
   - the sweep's end, `kill switch: sweep: nothing of fluffyfiesta's rests`, and all three orders gone from Kalshi's site.
3. Re-arm, after looking at the account: the LATCHED chip's Re-arm and its confirmation, the re-arm's lines as in "On the day" step 5
   ending `re-arm: done`, `private feed: an order group update (reset)` three times, and LATCHED gone.
4. One more far bid on shard 3 (check A's row): `Placed:` (the reset group takes orders again), then Cancel: `Cancelled.`.

Worst case: the three bids as in check A ($0.58), plus the shard-3 bid ($0.10): **$0.68**.

**Check C, the round trip** (the plan's "a 1-contract round trip"). On `KXNCAAF-27-WAKE` (shard 0; 4¢ / 5¢ on 2026-11-27, about
500,000 contracts at each best level): in the ticket, buy YES, 1 contract; the button reads `Take: buy YES at 5¢ (at most)`. Take,
then Take now (Take alone sends nothing): it fills at once. Hold the position more than 15 s (the order group's window), then the one-action Close and Close now:
`Closed and filled.`, and no position on Kalshi's site. Fallback: `KXNHL-27-COL` (shard 0; 10¢ / 11¢).

Worst case: the buy at 5¢ lost entirely if the price fell to nothing within the hold, plus two taker fees of at most 1¢: **$0.07** (the
fallback: 11¢ plus 2¢, $0.13). Expected: the 1¢ spread plus the two fees, about $0.03.

### Headroom (CLAUDE.md, "Headroom")

- **The day's order-cost cap ($10):** the run counts at most $1.33. Lifted anyway with the rest of the caps, restored after.
- **The per-order cap (1 contract):** every order is 1 contract. While the caps are lifted one order may be up to 100, so the ticket's
  count is looked at before each Send.
- **The market and event caps (3) and the open-orders cap (3):** check B rests three orders at once, which meets the open-orders cap:
  lifted by the 24-hour lift (the CAPS chip), during which the gateway skips the market, event, open-orders and daily caps; restored
  after.
- **The order groups' limit (3 contracts in 15 s):** the round trip's two fills are more than 15 s apart, but a far bid filling beside
  them could meet it: raised to 100 by the lift. The caps aren't restored within 15 s of a fill.
- **Funding:** no floor for this run (`FLUFFYFIESTA_FUNDING_FLOOR_MICRO = 0`, and the lift does the same), so no top-up moves cash; an
  order its shard can't pay for gets only its shortfall moved, well under $25 a move and $100 a day.
- **Not lifted:** never-flip, the live-feed and clock guards, the take's extra press, the 5-second identical-order rule (check B's bids
  repeat check A's well after 5 s) and Kalshi's own rate limits. The run sends nothing they would refuse.

### The worst case in all

$0.58 (check A) + $0.68 (check B) + $0.07 (check C) = **$1.33**, within the day's cap of $10. With the round trip's fallback: $1.39 (the
far bids' fallbacks cost less). The expected cost is about $0.03: the round trip's spread and fees.

### Afterwards

- **The caps restored,** at least 15 s after the last fill: a click on the CAPS LIFTED chip restores them at once (`caps: restored`).
  **Production orders off:** a click on the PRODUCTION ORDERS ON chip (`production orders: off`). The ledger holds the round trip's two
  fills with their fees (and any far bid that filled).
- **The floor setting cleared:** quit fluffyfiesta, then `Remove-Item Env:FLUFFYFIESTA_FUNDING_FLOOR_MICRO` (or close that terminal),
  so the next start keeps the $10 floors on shards 2 and 3.
- **Kenning retired:** the owner deletes Kenning's keys on Kalshi's site ("Kenning read" and "Kenning trading", and Friday's research
  key if it is still there). Kenning's folder stays as the backup, and Kenning isn't started again.
- **The run is recorded** in this section, under a heading of its own after this list, as results and log evidence only: the owner's
  trades, prices and amounts are account data and stay out of the repo.

### The run of 2026-11-27: passed

Run by the owner from a terminal at `c:\Users\stebe\dev\fluffyfiesta`, guided step by step, the log read by Claude (fixed phrases and
counts). Recorded as results and log evidence only: the owner's trades, prices, amounts and the import's figures are account data and
stay out of the repo.

- **Before the day:** the seed's gate passed and the import's rewrite was built and reviewed; Kenning closed with nothing resting and no
  position in the run's markets (the owner, on Kalshi's site); the one-off key made. The markets were looked at again on the day: every
  book was as approved, so the far prices and the worst case stood.
- **The import:** the dry run copied nothing and refused nothing; the import ended `import: done, 22 files, 96 checks equal, 0 skipped`,
  with each older-app order's stored source rewritten to fluffyfiesta's and every check after the rewrite equal (decision 22).
- **The start and the keys:** `funding: a lowered floor is in force`, started latched (no saved latch), then the key setup made
  "fluffyfiesta read" and "fluffyfiesta trading"; the one-off key was deleted on the site. The core made a group on each of shards 0, 2
  and 3, and main triggered each while latched. **Shard 2's first group read back `404` at once and was replaced**
  (`order group: the group main holds is not in the trading account; another is made (index 2)`), so a first group on index 2 stays on
  Kalshi, empty ([kalshi-facts.md](kalshi-facts.md), "Order groups"). `funding: the floor is kept`: no cash moved. The sweep found
  nothing resting; the ledger's checks of today's orders and of Kalshi's fills added nothing.
- **The re-arm and the lift:** production orders were turned on first; the CAPS chip stayed grey until the re-arm, as the chip is
  offered only when not latched (the sheet's order: re-arm, then the lift). The re-arm found nothing resting, `re-arm: 3 order group(s)
  reset`, the feed confirming each; then `caps: lifted`, and each group's limit raised to 100.
- **Check A, passed:** a far post-only bid on each of shards 0, 2 and 3, each `an order was placed` with the feed's `resting`, then each
  `an order was canceled` with the feed's `canceled`. They were placed one after another and then cancelled, so the three rested
  together for about a minute (the open-orders cap was lifted). No cash moved.
- **Check B, passed:** the three bids resting; the kill switch pressed from its button: latched, the lift ended by the latch,
  `kill switch: sweep: 3 of fluffyfiesta's orders cancelled`, `order group triggers: 3 confirmed, 0 to retry`, the feed reporting
  `triggered` for index 2, 0 and 3, and no "not found"; then `kill switch: sweep: nothing of fluffyfiesta's rests`. The re-arm found
  nothing resting and reset the three groups (the feed's `reset` three times), each limit back to 3. A new bid on shard 3 rested and was
  cancelled. The caps were lifted again for check C.
- **Check C, passed:** the take filled at once (`private feed: a fill`, `ledger: a fill recorded`); held 21 s; the one-action Close
  filled (`close: the close filled the whole position`), its fill recorded.
- **Afterwards:** the caps restored (`caps: restored (owner)`, 14.8 s after the close's fill: one fill in the window, under the limit,
  and no group tripped), production orders off, fluffyfiesta quit and the floor setting cleared, and Kenning's keys deleted on Kalshi's
  site by the owner. **Kenning is retired;** its folder stays as the backup.

## Kenning's cut-over (carried as history)

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo), except the one-off full-access key's "decision 20", which is KaDesk's D20.*

**Approved by the owner on 2026-11-23 (decision 43),** with its exact orders and worst-case cost (decision 26). The plan's cut-over is decision 8 (Kenning's plan, "The cut-over"); its gate is the plan's "Cut-over" row
under Phases. The markets were chosen from Kalshi's public market data on 2026-11-23 and are checked again on the day (open, prices,
shard), with the fallback used if one has closed or moved out of shape. The owner checks on Kalshi's site that no position is held in
any of them before the first order.

Kenning runs from a terminal at `c:\Users\stebe\dev\Kenning` with `pnpm start`, so main's and the core's lines show; the steps quote the
lines to look for. Kenning talks only to production (decision 24), and every order is 1 contract.

### Before the day

1. **The seed's gate passes** against the simulated Kalshi (the carried tests, the packaged set, the mutation run; the `ws` update is in since 2026-11-23).
2. **Cash on shards 2 and 3:** $2 on each, moved from shard 0 on Kalshi's Exchange Indexes page (decision 40; decision 42's mover comes
   after the cut-over). The far orders below need their collateral on their own shard.
3. **A one-off full-access key** for Kenning's key setup, made on Kalshi's site, its file kept by the owner (decision 20). It is deleted on
   the site once the setup is done.

### On the day

#### The cut-over (decision 8)

1. **KaDesk is closed down.** The owner presses KaDesk's kill switch: it latches, triggers its order group (Kalshi cancels everything
   resting in it and refuses new orders in it) and sweeps KaDesk's own orders. The owner checks on Kalshi's site that nothing rests, then
   quits KaDesk, latched. KaDesk's order group is left there, tripped and empty (decision 43).
2. **KaDesk's data is imported,** before Kenning is ever started in production, with KaDesk quit (decision 43; `tools/import/data-import.mts`).
   In PowerShell at `c:\Users\stebe\dev\Kenning`:
   - `node tools/import/data-import.mts --from "$env:APPDATA\KaDesk" --dry-run` lists what it would copy and runs every refusal check,
     writing nothing in either folder, and ends with `import: dry run, N files would be copied`;
   - `node tools/import/data-import.mts --from "$env:APPDATA\KaDesk"` copies KaDesk's `data\production\` ledger, market data (with the
     track-record snapshots and the recorded depth), snapshots file and raw recordings into Kenning's (none of the owner's state files:
     the owner's choice, 2026-11-23, since nothing in them came from outside demo and testing), and
     ends with `import: done, N files, M checks equal, 0 skipped`. Each database is copied whole and consistently from a staging copy and
     compared table by table (counts, the fees, prices and counts summed, a digest of every ledger row, and the schema); each other file by
     size and hash. Everything is built in `data\production.importing` and moved into place only when every check is equal, and the run
     stops if a source file changes meanwhile (KaDesk still running). A killed run leaves `production.importing`, which the next run names
     and refuses until it's deleted; every run names any staging copy an earlier run left in the temporary folder, to be deleted (it holds
     a copy of the ledger).
   - It refuses, copying nothing, if Kenning's `data\production\` already holds a file, the source has no ledger, a source file is from
     another environment or a newer version, or a database wasn't closed cleanly (a rollback journal beside it: start and quit KaDesk once,
     then try again); a check that differs removes what it copied and names the check. KaDesk's folder is never written to, and stays as the
     backup. The report, also saved as `%APPDATA%\Kenning\data\import-report.json`, holds counts, sums and hashes: the owner's to read,
     never an AI tool's.
3. **Kenning's keys:** a key setup in production with the one-off key. The window says TRADING, with PRODUCTION ORDERS OFF. The owner
   deletes the one-off key on Kalshi's site.
4. **Kenning's order groups:** the core makes one on each of shards 0, 2 and 3 by itself. The lines: `order group: a group is made (a
   limit of 3 contracts); main is to save it (index 0)`, and the same for `(index 2)` and `(index 3)`; then `order group: main saved the
   group; orders may carry it` for each.
5. **The ledger catches up** from Kalshi.
6. **Production orders on:** from the tray, "Production orders: turn on…", and its native box. The window shows PRODUCTION ORDERS ON.

#### The gate

**Check A, the far orders** (the plan's "far post-only orders on index 0 and on another index, each cancelled at once"). For each market
below, in the ticket: a 1-contract YES bid, post-only, at the price band's low edge rounded up to a whole cent, which the ticket's summary
shows (KaDesk's decision 52 point 3: far from the market, inside the band). Send: `Placed:`, and the order is on Kalshi's site. Then
its Cancel: `Cancelled.`, and it's gone from the site.

| Shard | Market (2026-11-23: bid / ask) | Fallback | Worst case if it filled before the cancel |
|---|---|---|---|
| 0 | `KXBTCMINY-27JAN01-55000.00` (46¢ / 47¢) | `KXNBA-27-OKC` (13¢ / 14¢) | its price, at most the best bid (46¢), plus a fee of at most 1¢: **$0.47** |
| 3 | `KXWNBA-27-GS` (19¢ / 24¢) | `KXWNBA-27-LV` (16¢ / 21¢) | at most 19¢ plus 1¢: **$0.20** |
| 2 | `KXGOLDMON-26NOV3017-T3643.99` (49¢ / 54¢; closes 11-30) | `KXGOLDMON-26NOV3017-T3603.99` (61¢ / 64¢) | at most 49¢ plus 1¢: **$0.50** (the fallback: $0.62) |

A filled far order is a 1-contract position, closed with the one-action Close; the worst case above already counts it as lost.

**Check B, the kill switch over three groups** (the plan's "orders resting in at least two order groups, cancelled by the kill switch,
with Kalshi confirming and the re-arm resetting the groups"; decision 39's trigger on shards 2 and 3; and decision 27's trip test, decision 43).
1. The same three far bids as check A, placed again and left resting: all three show on Kalshi's site.
2. Press KILL SWITCH. The window shows LATCHED. The lines:
   - `every order group is triggered; the trigger is no longer pending`, and **no** line `order group trigger: Kalshi no longer has the
     group; counted as confirmed` (that line would mean a trigger was answered "not found");
   - `private feed: an order group update (triggered)` three times (Kalshi reporting each group tripped);
   - the sweep's line, and all three orders gone from Kalshi's site (cancelled by the trigger or the sweep, whichever came first).
3. Re-arm, after looking at the account: `re-arm: done`, `private feed: an order group update (reset)` three times, and LATCHED gone.
4. One more far bid on shard 3 (check A's row): `Placed:` (the reset group takes orders again), then Cancel: `Cancelled.`.

Worst case: the three bids as in check A ($1.17), plus the shard-3 bid ($0.20): **$1.37**.

**Check C, the read across shards** (decision 39; no order). Quit Kenning and start it again. For each of shards 2 and 3, the start
check reads the held group without naming a shard. Note which line shows:
- `order group: Kalshi still has the group main holds (index 2)`: the read finds it, so a group on shards 2 and 3 can be replaced like
  one on shard 0 once this is recorded (a change brought to the owner);
- `order group: the check of the group main holds found no group, and its exchange index is not 0; the group is kept (the read takes no
  index) (index 2)`: the read doesn't find it, and the group stays kept, as decision 39 has it.

The result goes into [kalshi-facts.md](kalshi-facts.md) as [production]. Cost: none.

**Check D, the round trip** (the plan's "a 1-contract round trip closed more than 15 seconds later"). On `KXNBA-27-NYK` (shard 0;
6¢ / 7¢ on 2026-11-23, with hundreds of thousands of contracts on each side): a 1-contract YES buy at the ask, which fills at once (inside
the at-once band, with the extra press). Once `Placed:` and filled, wait more than 15 s, then Close and Close now: `Closed and filled.`,
and the position is flat on Kalshi's site. Fallback: `KXNBA-27-BOS` (8¢ / 9¢).

Worst case: the buy at the ask (7¢; the fallback 9¢) lost entirely if the price fell to nothing within the 15 s, plus two fees of at most
1¢: **$0.09** (the fallback $0.11). Expected: the spread, 1¢, plus the two fees.

**Afterwards:** production orders off from the tray; the ledger holds the round trip's two fills with their fees (and any far order that
filled). Once the gate passes, the owner deletes KaDesk's keys on Kalshi's site (decision 8, step 7).

### The worst case in all

$0.47 + $0.20 + $0.50 (check A) + $1.37 (check B) + $0.09 (check D) = **$2.63**, within the day's cost cap of $10. With every fallback:
$3.04. The expected cost is about $0.05: the round trip's spread and fees.

### The owner's answers (2026-11-23, decision 43)

1. The orders and worst cases above are approved; a replacement market needs the owner's approval first.
2. Check B is decision 27's trip test.
3. KaDesk's order group is left in place, tripped and empty.
4. The data import tool is built on 2026-11-24.

### The run of 2026-11-23: passed

Run by the owner, guided step by step, three days before the planned date. Recorded here as results and log evidence only: the owner's
trades, prices and amounts are account data and stay out of the repo.

- **Before the day:** the seed's gate passed; the owner moved cash onto shards 2 and 3 on Kalshi's site, made the one-off key, and checked
  no position was held. The worst case was re-approved at $2.69 at the day's prices (decision 43's rule).
- **The cut-over:** KaDesk's kill switch tripped its group and it quit; the import ended `import: done, 6 files, 48 checks equal, 0
  skipped`; Kenning's key setup made its two keys; the core made a group on each of shards 0, 2 and 3; the ledger caught up; Kenning
  started latched (no latch file yet) and was re-armed, its three resets answering `done`; production orders on.
- **Check A, passed:** a far post-only bid on each of shards 0, 3 and 2, each `accepted` and cancelled.
- **Check B, passed:** three bids resting; the kill switch latched; the sweep cancelled all three; `order group trigger: done` three
  times and `order group triggers: 3 confirmed, 0 to retry`, with no "not found"; Kalshi's feed reported `triggered` for index 3, 2 and 0;
  the re-arm found nothing resting, `order group reset: done` three times, and the feed reported `reset` three times; a new bid on
  shard 3 was accepted and cancelled. This is decision 27's trip test and decision 39's trigger on shards 2 and 3.
- **Check C, passed:** after a restart, `order group: Kalshi still has the group main holds` for index 0, 3 and 2: a read naming no shard
  finds a group on shards 2 and 3.
- **Check D, passed, on a replacement market the owner chose** (the ticket can't buy at the ask, so a bid inside a wider spread was used,
  decision 43's rule): a 1-contract buy filled, was held more than 15 s, and the one-action Close filled the whole position; every fill
  logged `ledger: a fill recorded`. A leftover resting bid also filled before it could be cancelled, and was closed the same way.
- **Afterwards:** production orders off and KaDesk's keys deleted on Kalshi's site, by the owner.
