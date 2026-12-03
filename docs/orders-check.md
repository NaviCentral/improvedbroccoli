# fluffyfiesta: the production checks for orders from the chart, part 1

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*improvedbroccoli's own carried copy of the orders from the chart and the ticket is gone too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

The run sheet for the production checks of decision 15's cuts 1, 6, 3 with 2, and 4 ([decisions.md](decisions.md), decisions 15 and 26 to
29; [plan.md](plan.md), step 7), run now at the owner's word (decision 29 point 5). Each check is approved by the owner with its exact orders
and worst case before it runs, and the owner runs it in the app on this PC. The move by amend and the orders from the chart get a second run
sheet, with the phase's gate: [orders-check-2.md](orders-check-2.md).

**Approved** by the owner in the chat on 2026-11-28, after the 22:29 UTC read: the check market's orders below, with a $1.13 worst
case. The fallback's $1.21 isn't approved yet.

**Result: passed.** The owner ran C0 to C7 on the check market on 2026-11-28 and reported "C0-C7 worked as expected". So, in
production:
- the saved setting keeps production orders on across a restart, and funding waits for the start-up check;
- one press takes, and one press closes, at the 3-tick limit, with no box;
- a crossing order with post-only off fills at once, so Kalshi takes a left-out `post_only` as off;
- post-only on holds a crossing order back.

**What to report back:** for each check, "done", or the words the app showed where they differ from the sheet. Don't paste balances, fills or
other account data (CLAUDE.md, "Data boundary"); the app's own result lines are enough.

## The market

Read from Kalshi's public market data on 2026-11-28 at 20:42 UTC, and read again at 22:29 UTC (the market and its order book):

- **Check market:** `KXNFLPASSYDS-26NOV29NELAC-NETDEVITO16-175`, "Tommy DeVito: 175+ passing yards", in the event
  `KXNFLPASSYDS-26NOV29NELAC`.
  - Its book at 22:29 UTC, unchanged in price since 20:42:
    - YES bid 52¢ (1,000 contracts), then 50¢, 49¢ and 48¢;
    - YES ask 53¢ (5,671 contracts), then 54¢, 55¢ and 56¢.
  - Its grid: whole cents (`linear_cent`).
  - Its exchange shard: 0, so no cash moves to another shard for these orders. It is open (`active`).
  - The game starts 2026-11-30 at 00:05 UTC. Run before **2026-11-29 at 22:00 UTC** (15:00 on this PC's clock), while the price is
    steady.
- **Fallback:** `KXNFLREC-26NOV29TENJAC-JACJMEYERS3-5`, "Jakobi Meyers: 5+ receptions", in the event `KXNFLREC-26NOV29TENJAC`.
  - Its book at 22:29 UTC has moved up 1¢: bid 56¢, ask 57¢, about 23 contracts at each, then 3,943 at 58¢.
  - Its figures move with it: Take "at 57¢, at most 60¢"; the first Close's limit is 53¢; C4's price is 57¢. Its worst case is $1.21
    (62¢ plus 59¢), above the check market's $1.13, so using it needs the owner's approval of that figure.
  - Shard 0, whole cents.
  - Its game starts 2026-11-29 at 21:00 UTC. Run before 20:00 UTC that day (13:00 on this PC's clock).
- **Another market needs the owner's approval first**, as decision 23 had it. Prices below are at the read; the app shows the live ones. If the
  check market's ask is no longer near 53¢, the figures move with it; the worst case below is approved again if they rise.

## Headroom (before the run)

- **The caps stay as they are:**
  - 1 contract an order: each order here is 1;
  - $10 a day: the worst case is $1.13;
  - 3 contracts a market and an event: at most 2 are held;
  - 3 open orders: none should rest.
- **Funding:** no floor for this run (`FLUFFYFIESTA_FUNDING_FLOOR_MICRO = 0`, set in the command below), so turning production orders on
  moves no cash at start, and the market is on shard 0.
- **The order group's limit can't be raised without lifting the caps:** 3 contracts filled within 15 s on one shard trips it. The take and
  the crossing buy carry the group (the Closes don't), so **wait at least 20 s between C2, C4 and the Closes**, which also keeps clear of
  the 5-second identical-order rule.
- **The error alarm** (5 failed orders in 60 s) and the write rate are far above what the run needs.

## The checks

Run in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, in one window, about 15 minutes.

**C0. Start.** `$env:FLUFFYFIESTA_FUNDING_FLOOR_MICRO = '0'; pnpm start`
- The status line shows TRADING (if it shows LOCKED, unlock it) and no LATCHED.
- Type `KXNFLPASSYDS-26NOV29NELAC` in the toolbar's field, press Enter, and pick "Tommy DeVito: 175+ passing yards" in the event tab.
- Worst case: $0.

**C1. Production orders stay on across a restart** (cut 6; decision 27 point 1).
1. If the status line says PRODUCTION ORDERS OFF, click it. The dialog asks "Turn production orders on?"; click "Turn production orders
   on". The chip says PRODUCTION ORDERS ON.
2. Quit fluffyfiesta, and wait for the terminal to show `[main] core exited (code 0)`.
3. Run the same command again in the same window. Without asking:
   - the status line says PRODUCTION ORDERS ON;
   - the terminal shows `[main] production orders: the saved setting is on; starting on`.
4. On the Account tab, the funding line says "Funding waiting for the start-up check" for up to about 30 s, then "Funding on …". Note it if
   the first words never show.
- Worst case: $0 (no order, no cash moved).

**C2. One press takes, at the 3-tick limit, with no box** (cuts 1, 3 and 2).
- In the check market's ticket choose Buy, YES and 1 contract. The Take button reads "Take: buy YES at 53¢, at most 56¢", and under it the
  cost reads up to $0.56 and the fee up to $0.02.
- Press Take **once**. Nothing asks, and there is no second step. The ticket says "Filled: took 1 contract at 56¢ or better. Nothing is
  resting.", and the position is +1 YES.
- The order: buy 1 YES, immediate-or-cancel, limit 56¢. It should fill at 53¢.
- Worst case: $0.58 (56¢ plus a 2¢ fee).

**C3. One press closes** (cuts 1, 3 and 2). Wait at least 20 s after C2.
- Press "Close the whole position" **once**. Nothing asks. The ticket says "Closed and filled.", and the position is flat.
- The order: sell 1 YES, reduce-only, immediate-or-cancel, limit 49¢ (3 ticks under the 52¢ bid). It should fill at 52¢.
- Worst case: no more than C2's. If it fills nothing, the position stays and C2's $0.58 is what is at risk; report it.

**C4. Post-only off: a crossing order fills at once** (cut 4; decision 28 point 4). Wait at least 20 s after C3.
- In the ticket choose Buy, YES, price 53¢ (the best ask), 1 contract, and leave **Post-only** unticked. The summary adds "This order
  would fill at once, all or part, at your price or better, paying the taker’s fee; any part not filled rests at your price.", and Send is
  on.
- Press Send **once**. The ticket says "Placed: any part that did not fill at once rests until it fills or you cancel it.", and the
  position becomes +1 YES at once.
- The order: buy 1 YES, good-till-cancelled, limit 53¢, sent without `post_only`. This is the first such order fluffyfiesta sends, and it
  checks that Kalshi takes a missing `post_only` as off.
- If it rests instead of filling, cancel it from the ticket and report it.
- Worst case: $0.55 (53¢ plus a 2¢ fee).

**C5. Close again.** Wait at least 20 s after C4.
- Press "Close the whole position" once: "Closed and filled.", and flat.
- Worst case: no more than C4's. If it fills nothing, C4's $0.55 is at risk.

**C6. Post-only on holds a crossing order back** (cut 4).
- Tick **Post-only** with the same Buy YES 53¢ and 1 contract. The summary warns that it would be refused, and Send is off.
- Nothing is sent. Untick it.
- Worst case: $0.

**C7. End.**
- Click PRODUCTION ORDERS ON to turn production orders off; it says PRODUCTION ORDERS OFF at once.
- Quit, and close the PowerShell window so the floor setting goes with it.
- Worst case: $0.

## Worst case

- **Expected cost:** about $0.10, the spread and four 2¢ fees.
- **The worst case: $1.13.** It happens only if both Closes fill nothing and the market then settles NO: C2's $0.58 plus C4's $0.55.
- Each order is 1 contract.
