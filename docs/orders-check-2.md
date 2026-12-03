# fluffyfiesta: the production checks for orders from the chart, part 2 (the phase's gate)

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*improvedbroccoli's own carried copy of the move by amend and the orders from the chart is gone too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

The run sheet for the production checks of the move by amend (plan step 5) and the orders from the chart (step 6; decision 15 cut 5), and for
the phase's gate ([plan.md](plan.md), "Phases": "a 1-contract round trip placed and closed from the chart, and a far resting order dragged
to a new price and cancelled"). Part 1 is [orders-check.md](orders-check.md). Each check is approved by the owner with its exact orders and
worst case before it runs, and the owner runs it in the app on this PC.

**Approved** by the owner in the chat on 2026-11-29 at 07:09 UTC, after the 07:01 UTC read ("1, 2 and 3 as recommended"):
- the check market's orders below, with a $0.64 worst case;
- the fallback's, with its $1.06, only if the check market isn't usable;
- D7, the ladder, kept.

Both markets are read again just before the run. A worst case that rises is approved again.

**Result: passed.** The owner ran D0 to D8 on 2026-11-29 and reported that the market had moved from the 18:46 UTC read and that "it
looked good otherwise". So, in production:
- One-click arms, and an armed chart click places a resting order;
- a drag moves an order by Kalshi's amend, which keeps the order's ID and key;
- a line's ✕ cancels;
- a round trip opened from the chart closes by the position's Close;
- an armed ladder cell places;
- a stop disarms One-click.

The phase's gate is met. One issue: an order's line was hard to grab for a drag, being thin. That fix followed (the owner, 2026-11-29).

**What to report back:** for each check, "done", or the words the app showed where they differ from the sheet. Don't paste balances, fills or
other account data (CLAUDE.md, "Data boundary"); the app's own result lines are enough.

## How a chart order rests

A chart click never takes (decision 29 point 2). It buys at or below the best bid, rounded down to a whole cent, and it is sent only when its
preview says it would not trade at once. So the round trip opens as a resting bid that waits for a seller:
- the click places a bid a cent under the best bid;
- a drag moves it up to the best bid;
- it fills when someone sells into it.

How soon that is depends on the queue ahead of it and on how busy the market is, so the check market is a busy one with a short queue at
its best bid. The Close takes at once, as in part 1.

## The market

Read from Kalshi's public market data on 2026-11-29 at 07:01 UTC, and read again at 18:46 UTC (the market, its order book, its series'
fees and its last 1,000 trades). The figures below are the 18:46 read's.

- **Check market:** `KXNFLMVP-27-BPUR`, "Will Brock Purdy win the MVP?", in the event `KXNFLMVP-27`.
  - Its book at 18:46 UTC, down 4¢ since 07:01: YES bid 15¢ (58 contracts), then 14¢ (511), 13¢ (974), 12¢ (1,440) and 11¢ (1,705);
    YES ask 16¢ (99), then 17¢ (713).
  - Busy, with a short queue: in the hour before the read, 60 trades, 18 of them sells into the YES bid (1,557 contracts); 469 trades in 24
    hours.
  - Its grid: whole cents (`linear_cent`). Its exchange shard: 0, so no cash moves to another shard. It is open (`active`) and closes in 2028.
  - Fees: `quadratic_with_maker_fees`, so a resting order that fills pays a maker's fee too. At these prices that is 1¢, and a taker's
    2¢. The figures below count 2¢ for every order.
  - Seattle plays at San Francisco on 2026-11-29 at 21:25 UTC, and Purdy's price will move during the game. Run before **20:30 UTC**
    (13:30 on this PC's clock), while the price is steady.
- **Fallback:** `KXNFLNFCCHAMP-27-SF`, "Will San Francisco win the Pro Football NFC Championship?", in the event `KXNFLNFCCHAMP-27`.
  - Its book at 18:46 UTC: YES bid 31¢ (550 contracts), then 30¢ (5,078); YES ask 33¢ (114), then 34¢ (23,077).
  - Slower: 19 trades in the hour before the read, 5 of them sells into the YES bid, so the round trip's fill may take longer.
  - Shard 0, whole cents, maker fees, closes in 2027. Run before 20:30 UTC too, for the same game.
  - Its figures, by the same rules: the far order at 25¢ to 28¢, the round trip and the ladder no higher than 33¢ and always under the ask.
    Its worst case is $1.00 (30¢, 35¢ and 35¢), within the $1.06 approved for it at the first read.
- **I read both again just before the run.** Prices here are at the read; the app shows the live ones, and the figures move with them. If the
  worst case rises, it is approved again. Another market needs the owner's approval first.

## Headroom (before the run)

- **The caps stay as they are:**
  - 1 contract an order: each order here is 1;
  - $10 a day: the worst case is $0.52;
  - 3 contracts a market and an event: at most 1 rests and 1 is held at a time;
  - 3 open orders: at most 1 rests at a time.
- **Funding:** no floor for this run (`FLUFFYFIESTA_FUNDING_FLOOR_MICRO = 0`, set in the command below), so turning production orders on
  moves no cash at start, and the market is on shard 0.
- **The order group** (3 contracts filled within 15 s on one shard trips it): at most 1 contract fills in any check, so it isn't reached.
- **The error alarm** (5 failed orders in 60 s), the write rate and the 5-second identical-order rule are far above what the run needs.

## The checks

Run in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, in one window: about 20 minutes, plus up to 30 minutes' wait for the fill in D5.

The chart's price axis is in percent, and its crosshair label shows the price under the pointer. A line's ✕, and the position's Close box,
are at the plot's **left** edge.

**D0. Start.** `$env:FLUFFYFIESTA_FUNDING_FLOOR_MICRO = '0'; pnpm start`
- The status line shows TRADING (if it shows LOCKED, unlock it) and no LATCHED.
- If it says PRODUCTION ORDERS OFF, click it, then "Turn production orders on": it says PRODUCTION ORDERS ON.
- Type `KXNFLMVP-27` in the toolbar's field, press Enter, and pick "Brock Purdy" in the event tab.
- In the ticket, set the count to 1 and tick **Post-only**. A chart click places with the ticket's count and toggle.
- Worst case: $0.

**D1. Arm One-click** (cut 5).
- In the Candles section's toolbar, hover the **One-click** chip: "One-click is off: a click on the chart fills the ticket; press to arm".
- Press it. The chip's word turns red, and the status line shows a red **ONE-CLICK** marker.
- Worst case: $0.

**D2. A far resting order, placed by a click** (cut 5; the gate's far order).
- Hover the plot until the crosshair label reads between 10% and 12%, and click once. If the plot doesn't reach that low, first drag
  downward on the price axis's numbers to widen it (a double-click on them sets it back).
- The ticket says "Placed: it rests on the book until it fills or you cancel it." Within a few seconds a line appears at that price, with a ✕.
- The order: buy 1 YES at the clicked price rounded down to a whole cent (10¢ to 12¢), good-till-cancelled, post-only. It rests at least 3¢
  under the bid, behind about 3,000 contracts or more.
- Worst case: $0.14 (12¢ plus a 2¢ fee), if it filled.

**D3. Drag it to a new price** (step 5; the gate's move).
- Press on the order's line (not its ✕), drag it about 2¢ down, and release.
- The ticket says "Moved." Within a few seconds the line sits at the new price, still with its ✕, and no line marked "elsewhere" appears.
- The order: Kalshi's amend of the same order: its new YES price (8¢ to 10¢), 1 contract, its own client order ID. This is the first amend
  fluffyfiesta sends to production. "Moved." and the line at its new price with its ✕ show that Kalshi kept the order's ID and key. A new ID
  would show as "The move's outcome is unknown: check the orders list.", or as a line marked "elsewhere".
- Worst case: no more than D2's.

**D4. Cancel it from its line** (cut 5).
- Press the line's ✕ once. The ticket says "Cancelled." and the line goes.
- Worst case: $0.

**D5. The round trip's open: placed from the chart, moved up to the bid** (the gate's round trip).
- Click once just under the lower dashed line (the best bid, 15%), within a cent of it. If the chart says "Inside the spread…", click a
  little lower.
- The ticket says "Placed: …", and a line appears a cent under the bid (14%), with a ✕.
- Press on that line, drag it up until it sits between the two dashed lines, and release. The ticket says "Moved.", and the line moves to
  the bid's dashed line (15%). It now waits in the queue at the best bid.
- Wait for a fill, up to 30 minutes. When it fills, the order's line goes and a position line appears, with a **Close** box. If it fills at
  14¢ before you drag it, skip the drag.
- If the bid moves up first, drag the line up between the dashed lines again, never above 17%. If nothing has filled after 30 minutes, press
  its ✕ and report: the round trip then waits for another try.
- The orders: buy 1 YES at 14¢, post-only, by the click; then Kalshi's amend to the best bid (15¢, no higher than 17¢).
- Worst case: $0.19 (17¢ plus a 2¢ fee).

**D6. Close from the chart** (cut 5; the gate's round trip).
- Press the position line's **Close** box once. Nothing asks. The ticket says "Closed and filled.", and the position line goes.
- The order: sell 1 YES, reduce-only, immediate-or-cancel, at a limit 3 ticks under the best bid (12¢ at a 15¢ bid). It should fill at the
  bid.
- Worst case: no more than D5's. If it fills nothing, the position stays and D5's $0.19 is at risk; report it.

**D7. A ladder cell places while armed** (cut 5).
- Don't do this if the YES bid is above 17¢.
- In the Outcomes ladder, hover Brock Purdy's YES bid cell. Its tooltip reads "Click: place buy YES at 15¢ at once, with the ticket's
  count (One-click)".
- Click it once. The ticket says "Placed: …", and a line appears at the bid with a ✕. Press the ✕ at once: "Cancelled.", and the line goes.
- If it filled first (a position line appears), press its Close box as in D6.
- The order: buy 1 YES at the best bid, post-only, then its cancel.
- Worst case: $0.19 (17¢ plus a 2¢ fee).

**D8. A stop disarms One-click, and End.**
- With One-click still armed and nothing resting, click PRODUCTION ORDERS ON to turn production orders off. It says PRODUCTION ORDERS OFF
  at once, the ONE-CLICK marker goes, and the One-click chip greys out; its tooltip names the stop ("production orders are off").
- Quit, and close the PowerShell window so the floor setting goes with it.
- Worst case: $0.

## Worst case

- **Expected cost:** about $0.05: the spread, a 1¢ maker's fee and a 2¢ taker's fee on the round trip. The far order and the ladder's order
  are cancelled unfilled.
- **The worst case: $0.52** at the 18:46 UTC read, within the $0.64 approved at the first. It happens only if all three buys fill, no Close
  fills, and the market then settles NO: D2's $0.14, D5's $0.19 and D7's $0.19.
- Each order is 1 contract.

## Still unverified after the run

- **Whether an amended post-only order stays post-only.** Kalshi's orders don't report `post_only` back, and fluffyfiesta never sends a
  move that would cross, so this run can't show it ([kalshi-facts.md](kalshi-facts.md), "Amend V2").
