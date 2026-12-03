# The page phase's gate: the run sheet

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo).*

*improvedbroccoli's own carried copy of the ladder's take order and the ticket is gone too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

**For the owner's approval (decisions 25 and 26),** with its exact orders and worst-case cost. It is the page phase's gate in production
(Kenning's plan, "The page phase, in detail"): a trade from an event tab's ladder, made with the take order at 1 contract, with
candles on screen and a second tab showing its mark. The packaged set's half of the gate (under 5 minutes) runs before it, against the
simulated Kalshi. It runs only in the app on this PC. **Approved by the owner on 2026-11-23,** as written; its second market replaced
at the owner's word on 2026-11-24 (below).

**The markets:** `TICKER` = `KXCPIYOY-26NOV-T3.6` (its event `KXCPIYOY-26NOV`, a ladder of 21 strikes; exchange index 0), and the
second tab's event `OTHER` = `KXNYNJPORTTEU-27FEB28` (9 strikes, index 0). The fallback is the other way round: `TICKER` =
`KXNYNJPORTTEU-27FEB28-T8.9` (its event `KXNYNJPORTTEU-27FEB28`, index 0) with `OTHER` = `KXCPIYOY-26NOV`. Both were found in Kalshi's
public market data on 2026-11-24: open, closing after 2026-12-01, a 1¢ spread between 20¢ and 80¢, and at least 3 contracts at each best
level. The port market replaced the sheet's gas-price market (`KXAAAGASW-26NOV30`) at the owner's word on 2026-11-24, once its spread had
widened to 2¢. They are looked at again just before the run; the fallback is used if `TICKER` has closed or moved out of that shape,
and any other replacement needs the owner's approval. The owner checks on Kalshi's site that no position is held in either `TICKER`.

Kenning runs from a terminal at `c:\Users\stebe\dev\Kenning`, so main's and the core's lines show. The owner's balances stay on the
owner's screen and out of this file.

## Before the run

1. **Nothing resting,** and no position in either `TICKER`; at least $5 on shard 0.
2. **No `KENNING_*` setting** in the terminal (`Get-ChildItem Env:KENNING*` lists nothing), then `pnpm start`.
3. **The caps lifted for the run** (see Headroom): the tray's `Caps: lift for 24 hours…`, confirmed. Production orders on. The kill
   switch not latched.

## The run

- **G1, the page.** Type `TICKER` in the toolbar's field and pick it: its event's tab opens on the ladder, with `TICKER` selected and its
  candles drawn in the chart (switch to 1h if the 15m bars are sparse). Then type `OTHER`'s event ticker and press Ctrl+Enter: a second
  tab opens for it. Ctrl+2 brings `TICKER`'s tab back into view.
- **G2, the trade from the ladder.** In `TICKER`'s row of the ladder, click its best ask: the tab's ticket fills with a buy of YES at that
  price. Set 1 contract. The Take button reads `Take: buy YES at <the best ask>¢ (at most)`. Press Take, check the question (`Buy 1
  contract of YES now at <the ask>¢ or better?`) and its at-once band, and press `Take now`. The terminal shows `gateway: an order was
  placed` and the fill; the ticket says `Filled: took 1 contract at <the ask>¢ or better. Nothing is resting.`; This event lists `YES 1`;
  the candles stay on screen.
- **G3, the second tab's mark.** Press Ctrl+3: `OTHER`'s tab is in view. On Kalshi's site, sell the 1 YES of `TICKER` at the best bid
  (a limit sell of 1 contract at the bid). Within a few seconds `TICKER`'s tab in the strip shows its mark (● or !), and the toolbar's
  alerts count rises by one. Nothing marks `OTHER`'s tab.
- **G4, the mark clears.** Ctrl+2: `TICKER`'s tab comes into view and its mark clears; This event shows no position, and Strategy no
  longer says a position is held (within about 2 s of the fill); the alert history keeps the entry.

If the site sale in G3 can't be made, close the position from `TICKER`'s tab with Take on the sell side or the one-action Close, and the
mark is not seen in this run. If any step goes wrong, the run stops there and nothing is retried by hand. A take is never resent.

## Headroom (CLAUDE.md, "Headroom for checks that send or cancel orders or move cash")

- **The day's order-cost cap ($10):** the run counts at most about $0.70 plus its fee. Lifted with the rest of the caps (the tray's
  24-hour lift skips the market, event, open-orders and daily caps), restored after.
- **The per-order cap (1 contract), the market and event caps (3) and the open-orders cap (3):** the run holds 1 contract and leaves
  nothing resting; lifted anyway.
- **The order group's limit (3 contracts in 15 s):** raised to 100 by the lift; one fill. Don't restore the caps within 15 s of a fill.
- **Funding's limits:** none is met: both markets are on index 0, so no cash moves.
- **Never-flip, the live-feed guards and the extra press** are never lifted, and the run sends nothing they would refuse.

## Worst case

- **The expected loss:** the 1¢ spread plus two taker fees (Kenning's take and the site's sale), about 2¢ each near 65¢: about **$0.05**.
- **The bound if the exit fails:** 1 contract held, at most the price paid (under $0.80) plus its fee, if the market then settled against
  it; closed from Kenning or on Kalshi's site at once.
- **Orders:** one from Kenning (the take, 1 contract), one on Kalshi's site (the sale, 1 contract), and the Close only as the fallback.
  Nothing rests.

## After the run

`Caps: restore` in the tray, not within 15 s of a fill. The run is recorded below as results and log evidence only, with no amounts
beyond the run's own; plan.md and CLAUDE.md's status say the gate passed once the packaged set has too.

## The run

**The packaged half passed on 2026-11-23** at `f82f0db`: part A 79 of 79 (26 s) and part C 81 of 81 (30 s), 57 s in all, under the
gate's 5 minutes.

### The run of 2026-11-24

Run by the owner from a terminal at `c:\Users\stebe\dev\Kenning` at `185fe2a` (`826584e` changed only this file), on `TICKER` =
`KXCPIYOY-26NOV-T3.6` (65¢ and 66¢) with `OTHER` = `KXNYNJPORTTEU-27FEB28`, both on index 0, so no cash moved. The caps were lifted for the
run (the log: `caps: lifted`, then `order group: the limit is raised to 100 contracts (the caps are lifted)` on indexes 0, 2 and 3) and
production orders were on. **Passed: G1 to G4,** in the owner's words "looks good", with the one note below.

- **G1:** the CPI event's tab opened on its ladder of 21 strikes with `T3.6` selected and its candles drawn, and the port event's tab
  opened beside it (the owner's screenshot).
- **G2, the take from the ladder:** `gateway: an order was placed`, then within 6 ms `private feed: an order update (executed)`,
  `private feed: a fill` and `ledger: a fill recorded`. An order pressed a few seconds before production orders were turned on was
  refused in Kenning (`gateway: an order was refused (production-off)`); nothing reached Kalshi.
- **G3, the second tab's mark:** the sale on Kalshi's site took three orders: two limit sells rested and were cancelled on the site, and
  the third filled at once (`private feed: an order update (executed)`, `a fill`, `ledger: a fill recorded`). Kenning read each site
  order once and Kalshi answered `not found (404)`, as its order reads lag just after a placement ([kalshi-facts.md](kalshi-facts.md));
  the ledger added them to the day from its check (the line `ledger: an order placed elsewhere is added to the day` shows once, as it
  is said at most once in ten minutes). The CPI tab took its mark with the port tab in view.
- **G4:** back on the CPI tab its mark cleared and no position showed.
- **After:** `caps: restored (owner)` 37 s after the last fill, and the group's limit set back to 3 contracts on indexes 0, 2 and 3.

**Seen in the run:**
- **The names don't line up** (the owner's note and screenshot): after the tab opened, the field still showed the market typed
  (`KXCPIYOY-26NOV-T3.6`), the tab's label is its event's ticker (`KXCPIYOY-26NOV`), and the header is Kalshi's event title and subtitle
  joined with a comma (`CPI YoY in November, In Nov 2026`), so the selected market is named only by its highlighted row.
- **A few seconds of slow account reads** before the run (`account: the positions could not be read (timed out)` and
  `funding: a shard's cash could not be read`, each read again within 10 s); nothing was being sent.
