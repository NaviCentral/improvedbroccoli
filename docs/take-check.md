# The take order's production check: the run sheet

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo).*

*improvedbroccoli's own carried copy of the take order and the ticket that sent it is gone too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

*Note (2026-11-27): the second press is gone (fluffyfiesta's decision 15, cut 1). One press of Take or Close sends the order, with no `Take now`, `Close now` or question, and the take's cost, fee and at-once band show under the buttons before the press. The steps below are left as they ran; a run of them again skips the second press.*

**For the owner's approval (decisions 25, 26 and 46),** with its exact orders and worst-case cost. It is the production check of the take
order (decision 46 and its amendment; [order-entry.md](order-entry.md), "As built (the take order)"). Until the owner approves it and it
runs, the take is not used. It runs only in the app on this PC, with 1 contract.

**The markets:** `TICKER` = `KXNCAAFTFUT-30ARK-Y` (exchange index 0), `FALLBACK` = `KXPERFORMROLE007-MAR` (exchange index 0), both
found in Kalshi's public market data on 2026-11-23 with a 1¢ spread and hundreds of contracts at each best level. Both are
real, open production tickers from Kalshi's public market data, chosen on the day of the check and looked at again just before it (open,
not closing within a day, a best bid and a best ask, a spread of 1¢ to 5¢, both prices between 20¢ and 80¢, at least 3 contracts at each
best level). The market's exchange index is noted next to it: prefer index 0, so no cash has to move (see Headroom). The fallback is used
if the market has closed or moved out of shape; any other replacement needs the owner's approval. The owner checks on Kalshi's site that
no position is held in either.

Kenning runs from a terminal at `c:\Users\stebe\dev\Kenning`, so main's and the core's lines show; the steps quote the lines to look for.
The check's own amounts are all small and are written as the check's; the owner's balances stay on the owner's screen and out of this file.

## Before the day

1. **Production orders and keys:** Kenning's own money key is set up (the shard-funding check's step 0 is done), and the cash on the
   market's shard is at least $5.00.
2. **Nothing resting,** and no position in `TICKER` or `FALLBACK`.
3. **The caps lifted for the check** (see Headroom): the tray's `Caps: lift for 24 hours…`, confirmed in the box. Restored after the check
   (`Caps: restore`).
4. **The order group is up** for the market's index: the log shows the group checks passed at start, and the kill switch is not latched.

## The check

T1 to T3 are the check. T4 is optional, and the owner says at approval whether it is in: **approved by the owner on 2026-11-23 with T4**
(which runs only if the spread is 2¢ or more after T3).

- **T1, the preview, no order.** `pnpm start`. Turn production orders on. Type `TICKER` in the toolbar's field and pick it: its event's tab
  opens with `TICKER` selected. In the tab's ticket choose YES, buy, 1 contract, and look at the Take button beside Send without pressing
  it: it reads `Take: buy YES at <the best ask>¢ (at most)` and is on, with no warning saying Take is off (the price outside the at-once
  band, no market price to judge by, the price no longer the best); if one does, the check stops here. The lines under the price field
  are Send's resting-order preview; the take's own lines (its cost, its fee and `At-once band now: <low>¢ to <high>¢`) are in its confirm
  step, shown once Take is pressed (T2). Nothing is sent and nothing logs `gateway: an order was placed`.
- **T2, the buy take (1 contract, buy YES at the best ask).** Press Take: nothing is sent, and the ticket asks `Buy 1 contract of YES
  now at <the ask>¢ or better?`. Press `Take now` (the extra press). The log shows `gateway: an order was placed` (no `gateway: an order
  was not placed (...)` and no group error). The ticket says `Filled: took 1 contract at <the ask>¢ or better. Nothing is resting.`, and
  This event lists the position `YES 1`. The order ends in the store at once: no open order stays listed, and the ticket is free for the
  exit straight away. On Kalshi's site the order is `executed`, immediate-or-cancel. If the take filled nothing or in part (the book
  moved), the ticket says so (`Nothing filled: …` or `Partly filled: …`), and the check goes on with what filled, or stops if nothing did.
- **T3, the exit, a far-side take (sell YES at the best bid, 1 contract).** In the ticket choose YES, sell, 1 contract: the button reads
  `Take: sell YES at <the best bid>¢ (at least)`. Press Take, then `Take now`: reduce-only against the position held, carrying the
  market's group. The log again shows `gateway: an order was placed`; the ticket says `Filled: took 1 contract at <the bid>¢ or better.
  Nothing is resting.`; This event lists no position. On Kalshi's site the order is `executed`.
  **The fallback exit** is the one-action Close, if T3 is refused or fills nothing: the Close sells the position at the best bid with the
  extra press and no group. If both fail, the check stops, nothing is retried by hand, and the owner closes the position on Kalshi's site.
- **T4 (optional), a take that fills nothing, on purpose.** Flat in `TICKER` after T3 and with a spread of at least 2¢ (both markets
  showed 1¢ on 2026-11-23, so T4 runs only if the spread has widened): place a 1-contract
  post-only buy YES one tick above the best bid, through the ticket (a resting order; it becomes the best bid). Press Take on the sell side:
  the best bid is the owner's own order, so Kalshi's `taker_at_cross` cancels the take, and it fills nothing. The ticket says nothing
  filled. Then cancel the resting bid at once (`Cancelled.`). If anyone sold into the bid first, 1 contract was bought: close it with the
  one-action Close.

If any step goes wrong, the check stops there and nothing is retried by hand. A take is never resent.

## What each step settles

All four are unverified today ([kalshi-facts.md](kalshi-facts.md), "Order groups").

| Fact | Settled by | How it shows |
| --- | --- | --- |
| Kalshi accepts `order_group_id` on an immediate-or-cancel order | T2 (and T3, which is also `reduce_only`) | `gateway: an order was placed`; a refusal logs `gateway: an order was not placed (<code>)` with a group error, and the take then goes with no group, as the Close (decision 46's amendment) |
| The group's limit counts an immediate-or-cancel fill | **Not settled here.** The lifted group's limit is far above 2 fills, so nothing trips | Needs a burst of fills over the limit within 15 s, its own check and approval |
| `user_orders` reports an immediate-or-cancel order that filled nothing | T4 only, or a take that happens to fill nothing | The core's log and the store show the order ending from the feed or only from the read-back; with T4 not run it stays unverified |
| Kalshi's order read shows an immediate-or-cancel order's fills as final once it is not `resting` | T2 and T3 | The read-back's fill count (the ticket's words) matches the fills the feed delivers and Kalshi's site shows for the order; a read that showed fewer fills than the feed would mean the read-back can end a take too early |

T2 and T3 also show the take's fee against `maxFee` (the fee Kalshi charged against the bound), and that a far-side take's `reduce_only` is
accepted with a group.

## Headroom (CLAUDE.md, "Headroom for checks that send or cancel orders or move cash")

Every limit the check could meet is well above what it needs:

- **The day's order-cost cap ($10, each order counted in full when sent; a take's unfilled part comes back once it ends):** the check counts at most about $1.00 plus fees for T2 and about
  $1.00 plus fees for T3 (T4 about $1.00 more): under $4.00 in all. It is lifted with the rest of the caps for the check (the tray's 24-hour lift
  skips the market, event, open-orders and daily caps). Restored at the end.
- **The per-order cap (1 contract):** the lift makes it 100 contracts; the check sends 1.
- **The market and event caps (3 contracts) and the open-orders cap (3):** the check holds at most 1 contract and at most 1 resting order
  (T4); lifted anyway.
- **The order group's limit (3 contracts in 15 seconds):** the lift raises the group's limit to 100 for the check (the group keeper), so
  the two fills cannot trip it. It is restored with the caps; **do not restore the caps within 15 s of a fill**, as the confirmation box
  warns.
- **Never-flip, the live-feed guards and the extra press** are never lifted, and the check sends nothing they would refuse.
- **Funding's limits (lower-only, not liftable):** $25 a move, $100 a day, the $10 floors on shards 2 and 3, the 6 s order wait. The
  check is sized under them: on index 0 no cash moves at all. On index 2 or 3 the first order may wait for one move of the order's own size
  (about $2.00), far under $25, $100 and the floor's headroom; that case is named in the approval, and the order wait is left as it is.

## Worst case

- **The expected loss:** the spread crossed twice (buy at the ask, sell at the bid) plus two taker fees: about **$0.05** at 1 contract on a
  1¢ spread near 40¢ (1¢ of spread and two fees of about 2¢), and at most about **$0.20** if the spread has widened to 5¢. T4 adds nothing unless the resting bid is hit: then up to the same again.
- **The bound if both exits fail:** 1 contract held, at most the price paid (under $1.00) plus its fee, if the market then settled against it.
  The owner closes it by hand on Kalshi's site at once, so this is a bound, not an expectation.
- **Orders:** at most two without T4 (T2, then T3 or the Close), four with it (T4's bid and its take): each 1 contract, none resting except
  T4's bid, which is cancelled at once.
- **Unverified:** the take's fee against `maxFee` (T2 and T3 show it).

## After the check

`Caps: restore` in the tray. The owner returns no cash (none moved on index 0). The run is recorded below as results and log evidence only,
with no amounts beyond the check's own; [kalshi-facts.md](kalshi-facts.md) and [open-items.md](open-items.md) are updated to what it settled, and
decision 46's note on the group is closed or its fallback taken.

## The run

### The run of 2026-11-23

Run by the owner from a terminal at `c:\Users\stebe\dev\Kenning` at `1fb35b4`, on `KXNCAAFTFUT-30ARK-Y` (exchange index 0, a 1¢ spread at
42¢ and 43¢), with the caps lifted for the check (the log: `caps: lifted`, then `order group: the limit is raised to 100 contracts (the
caps are lifted)` on indexes 0, 2 and 3) and production orders on. No cash moved (index 0). **Passed: T1 to T3; T4 not run** (the spread
was 1¢).

- **T1:** the Take button read `Take: buy YES at 43¢ (at most)`, on. The run sheet said the at-once band shows before Take is pressed; it
  shows in the confirm step, after the press (the owner's note; T1's words are corrected above).
- **T2, the buy take:** `gateway: an order was placed`, then within 4 ms `private feed: an order update (executed)`, `private feed: a
  fill` and `ledger: a fill recorded`; no group error. The ticket said the take filled 1 contract at 43¢; the ended list shows `Buy YES
  43¢ × 1 Filled`.
- **T3, the exit take:** set to sell YES, the button read `Take: sell YES at 42¢ (at least)`. `gateway: an order was placed`, then within
  4 ms the fill and `private feed: an order update (executed)`. The ticket said `Filled: took 1 contract at 42¢ or better. Nothing is
  resting.`; This event showed no position, and the ended list `Sell YES 42¢ × 1 Filled`.

**What it settled:**
- **Kalshi accepts `order_group_id` on an immediate-or-cancel order,** opening (T2) and `reduce_only` (T3): both were placed with the
  market's group and filled. Decision 46's fallback (a take with no group) is not needed.
- **The read-back's fill count matched the feed's fills** for both takes (1 contract each), and the private feed delivered each take's
  fill and its `executed` update within a few milliseconds of the placement, before the read-back: the fill wait (decision 46, amended a
  third time) ends at its first look in that case.

**Still open:** whether the group's limit counts an immediate-or-cancel fill (needs its own check), and whether `user_orders` reports an
immediate-or-cancel order that filled nothing (T4, or a take that happens to miss).

**Seen in the run, outside the take:** Strategy still said "You hold a position in this event" after T3 left the market flat (the
positions behind it are read every 5 minutes), and the chart's price scale labels a −25% below 0%. Both fixed the same day: the
position reads are taken again 1.5 s after a fill (and 5 s later), and the scale labels nothing outside 0% to 100%.
