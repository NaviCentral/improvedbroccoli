# The resting band's production check (decision 69): the run sheet

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo).*

*improvedbroccoli's own carried copy of the gateway and the resting orders this checked is gone too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

**For the owner's approval (decisions 25, 26 and 69),** with its exact orders and worst-case cost. It is the production check of
decision 69 ([order-entry.md](order-entry.md), "Price bands" and "As built (Kenning's decision 69)"): a resting order at or behind the best price
on its side goes with no band, and one improving on it outside the band asks a native confirmation. It runs only in the app on this
PC, with 1 contract, resting post-only orders.

**The markets,** real open production tickers from Kalshi's public market data, read again on 2026-11-27 at about 06:00 UTC (first read
2026-11-26); the owner checks each in the ticket before its step, and works the prices from the book then:
- `BEHIND` = `KXU3-26NOV-T4.1` (book 47¢/50¢, closes 2026-12-04), fallback `KXCPI-26NOV-T-0.1` (31¢/32¢, closes 2026-12-10).
  Its shape: a best bid from 30¢ to 70¢ and a spread of 3¢ or less.
- `INSIDE` = `KXFED-27OCT-T4.75` (book 4¢/69¢, closes 2027-10-27), fallback `KXFED-27JUN-T4.25` (62¢/91¢, closes 2027-06-09). Its
  shape: a spread over 22¢.

All four are on exchange index 0 (read 2026-11-27), so no cash has to move between shards (shard funding runs before the confirmation
box, so a box declined on a shard short of cash could still move cash). The fallback is used if a market has closed or moved out of
shape; any other replacement needs the owner's approval. The owner checks on Kalshi's site that no position is held and nothing rests
in any of the four.

## Before the check

1. **Production orders on** and the keys set up, as for every check since the cut-over; the cash on the markets' shards at least $2.00.
2. **The caps lifted for the check** (the headroom rule): the status line's 24-hour lift, confirmed in its box; restored after the check.
3. **The order group is up** for the markets' indexes and the kill switch is not latched.

## The check

B1 and B2 are the check. B3 is optional, and the owner says at approval whether it is in.

- **B1, behind the best price, no box.** In `BEHIND`'s ticket: buy 1 YES at a price 20¢ or more below the best bid (25¢ with the bid
  at 47¢; 10¢ on the fallback's 31¢), never below 1¢. The ticket shows `Price band: none (the price is at or behind the best price on its side)` and Send on.
  Send: **no confirmation box**; the order rests (Kenning's open orders and Kalshi's site show it, post-only, at that price). Then
  Cancel it: cancelled.
  **Worst case:** it fills before the cancel: 1 contract at 30¢ at most, plus a fee of 2¢ at most: **$0.32.**
- **B2, inside the spread, outside the band, declined.** In `INSIDE`'s ticket: buy 1 YES at a whole cent 1¢ to 2¢ below the band's low
  edge, still above the best bid (25¢ with the book at 4¢/69¢, whose band is 26.5¢ to 46.5¢; 65¢ with the fallback's 62¢/91¢, band
  66.5¢ to 86.5¢). The ticket shows the band (`Price band now: 26.5¢ to 46.5¢` with 4¢/69¢) and the warning `This price is outside the
  price band (…) and would be the best price on its side: Send asks you to confirm it.`, with Send on. Send: the box **"Production:
  Place a resting order outside the price band?"**, `Buy 1 YES of KXFED-… at 25¢ or better, resting`, the most it can cost, and the
  reason. Choose **Don't send**: nothing is sent, and the ticket says it wasn't confirmed.
  **Worst case:** $0 (nothing is sent).
- **B3 (optional), the same order, sent.** Send again and choose **Send this order**: it rests as the best bid. Cancel it at once.
  **Worst case:** it fills before the cancel: 1 contract at 25¢ (65¢ on the fallback) plus a fee of 2¢ at most: **$0.27 ($0.67).**

**The check's worst case in all:** $0.32 without B3; $0.59 with B3 on `INSIDE` ($0.99 on the fallback).

## After the check

Restore the caps. Tell Claude what each step showed (the lines and the box, whether each order rested and was cancelled), without
balances.

## The run of 2026-11-27

Approved by the owner with B3 (2026-11-26), and run by the owner in Kenning on this PC on 2026-11-27, on the working tree's decision 69
code, with production orders on and the caps lifted for the check. The owner's report: all three steps showed what this sheet expects.
B1's order rested with no confirmation box and was cancelled; B2's box asked, and "Don't send" sent nothing; B3's order rested as the
best bid and was cancelled. **Passed.**
