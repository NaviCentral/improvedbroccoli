# Pricing and value

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

This file states the rules for every number that says what a market is worth: fair probabilities, expected value (EV), Kelly size, fees as they enter those figures, and the event grid and ladder that show them. The page's screen layout is in Kenning's plan, "The screen"; the live data they read is in [market-data.md](market-data.md); the order ticket and the gateway are in [order-entry.md](order-entry.md).

**The code.** The core's side is `packages/core/src/pricing` (fair probabilities, fees, EV, Kelly), `value` and `events` (the event service). The screen's side is in `packages/ui`: the grid and ladder parts. All of it is imported from KaDesk with its tests and keeps its rules.

**Who works what.** The core works every price, probability and value figure. The screen's models choose which side a row shows, word the result, check what the owner types, and work out only the owner's own sums (the Mine sum, Scale to 100%, the ladder's order checks) and a click's size.

**Units.** Prices are in $0.0001 (4100 is 41%), sizes in 0.01 contracts, money in $0.000001, all exact integers. Only probabilities and expected values are floats. Prices show as percent, sizes in contracts, a missing number as a dash.

**Settings.** Global settings in the settings dialog shape these figures: "Value against" (fair, or Mine), the fair-probability method and the bankroll for Kelly; "Value against" is one global setting, not a choice kept per tab or section. The settings file also holds four more value settings, global and applied to every event view: the Kelly fraction (default 0.25, 0.01 to 1), the spread limit for the reference price (default 10¢, 1¢ to 50¢), the reference size (default 1 contract, 1 to 1,000) and the interest rate (default 3.5% a year, 0 to 20%), whose only reader, the payoff preview's holding cost, was cut by decision 19; it stays in the file. The track record's snapshots ignore them and use the defaults ([track-record.md](track-record.md)).

Whether the plan's global settings list (and so the settings dialog) names these four is an open question for the owner.

## Fair probability

**Only on events proven to cover every outcome,** and only when every market of the event can be priced. A proven event is one whose markets provably split the line with no gap or overlap (KVoo's pricing-spec.md, sections 3 to 5, carried in the core's coverage proof). A threshold ("above X") event is never proven: its markets overlap by design, so it gets the ladder's reference prices and distribution, never fair probabilities, the arbitrage flag or the dropping of the "if none of these" row.

### The reference price

Each market's reference price comes from its live book's best YES bid *b* and best YES ask *a*:

- **An empty side** reads as a bid of $0 or an ask of $1. A book with both sides empty has no reference price, whatever its last trade.
- **A crossed book** (*b* above *a*) can't be priced.
- **A spread of 10¢ or less** (the setting, default 10¢): the mid, (*b* + *a*) / 2, kept exact as the integer *b* + *a* in half-units.
- **A wider spread:** the last trade, when there is one, strictly between $0 and $1 and inside the bid and the ask (ends included). A missing last trade is null, never 0.
- **Otherwise** the market has no reference price, and the event shows no fair probabilities and no EV or Kelly against them. EV and Kelly against Mine still show, since they use the prices on offer.

**Every market must be priceable:** open, with a live book. A paused, closed or determined market's book isn't its probability, so the event then shows no fair probabilities.

**The 10¢ rule's source.** Polymarket uses the mid unless the spread is over $0.10, and then the last trade; Rothschild (2009) took the last sale when the spread was over five points. On an exchange most of the overround is spread, not margin.

**The book %** in the event header is separate: the sum of the best YES bids and the sum of the best YES asks across the event, exact, not the mids. A sum shows only when every market has that side; a blank sum has a note naming every cause.

### The methods

With *r*1 to *r*n the reference prices (each strictly between 0 and 1) and *R* their sum. With fewer than two markets there are no fair probabilities.

- **Multiplicative:** *p*i = *r*i / *R*.
- **Power** (the default): *p*i = *r*i^*k*, with *k* above 0 chosen so the probabilities sum to 1. There is exactly one such *k*: above 1 when *R* is above 1, below 1 when below, and 1 at *R* = 1. The core finds it by bisection (the upper end doubles up to 60 times, then 200 halvings), and divides by the sum to absorb rounding. Power moves probability from longshots to the favourite, the favourite-longshot effect it is chosen for.
- **Shin:** models a share *z* of informed money: *p*i = (√(*z*² + 4(1 − *z*) *r*i² / *R*) − *z*) / (2(1 − *z*)), with *z* in [0, 1) chosen so the probabilities sum to 1 (the formula of the R package `implied`). **When *R* is 1 or less, Shin falls back to multiplicative.** The test is exact, on the half-units: their sum is at most 20000.
- **Worst-case:** the lowest probability any of the three gives for the outcome the trade would win on. For buying YES in market i, the least *p*i over the methods; for buying NO, 1 minus the highest *p*i. Worst-case probabilities don't add up to 1; that is the point.

The additive method isn't offered: it can give negative probabilities.

**Where the method is chosen.** The fair-probability method is a global setting (the plan's settings list). KaDesk kept it per event, and the page phase reworks that; until then the core's write still names an event. The owner's change is a write to the core and is never cancelled there. What becomes of the choices already stored per event is an open question for the owner.

| *r* | Multiplicative | Power | Shin |
|---|---|---|---|
| 0.30, 0.45, 0.30 | 0.2857, 0.4286, 0.2857 | 0.2834, 0.4333, 0.2834 | 0.2839, 0.4321, 0.2839 |
| 0.05, 0.90, 0.10 | 0.0476, 0.8571, 0.0952 | 0.0351, 0.8888, 0.0761 | 0.0374, 0.8766, 0.0859 |

### The owner's probabilities (Mine)

The owner's own probabilities are data per market, not settings. Value against Mine works on any market that pays $1, proven event or not.

- **Units:** whole tenths of a percent (455 is 45.5%), 0 to 1000; sums and scaling in exact whole numbers.
- **Typing** is lenient about form (blanks, one trailing %, a comma as the decimal point, ".5", "45.") and strict about the value. An empty box clears it. 0 is a value. Not a number, below 0, above 100, or more than one decimal is refused with the reason, never rounded ("45.50" too). "-0" is 0.
- **A cell is locked** while the owner's file is loading or failed, and on a market that doesn't pay $1. Leaving a cell saves it, unless the window lost the focus, the box is gone, or it is disabled.
- **The bracket's sum and Scale to 100%** count only $1 markets and say how many were left out. A sum that isn't exactly 100.0% with at least one value is flagged "Not 100%". Scale uses the largest remainder (ties to the larger value, then the earlier market), keeps a 0 at 0, leaves unset markets alone, and sends only the changed values, at most 200 a message.
- **A threshold ladder** flags values out of order ("above X" likelier at a higher X, "below X" at a lower X). Equal strikes are never compared. Nothing is changed for it.
- **A save that gets no answer** (it timed out, or the core restarted) says "Not confirmed": the core may have saved it, and the cell shows what improvedbroccoli holds. The line clears when a push shows the value sent, or at a new core. A refused save says "Not saved".

## Value: EV and Kelly

**What it is.** EV after taker fees for buying YES or NO now, against the chosen basis: fair (proven events only) or Mine (any $1 market). It needs a market that pays $1, a known fee and a usable price.

**What pays $1.** A market is priced only when it passes the core's $1 test: a binary market with a notional of $1, a strike type and settlement bounds of the known kinds, and a custom strike that is a known target shape. A market that fails says so (a fraction, or which field couldn't be read) and gets no fair value, EV, Kelly, arbitrage flag or the ticket's payout figures. Its prices, book and chart still show. In the grid a market that doesn't pay $1 is marked **FRACTION** or **PAYOUT ?**.

### Expected value for one market

Buying YES at the ask, or NO at the NO ask (the NO ask is 100% less the best YES bid), for the reference size *q* (a setting, default 1 contract):

- **The cost** *K* is the cost of buying *q* with the fee bound: the walk of the book, one bound for the whole order (see "Fees in pricing").
- **The payout** if the side wins is *q* × $1.
- **The probability** *π* is the outcome's: for YES, the market's fair or own probability *p*; for NO, 1 − *p* (worst-case as above).
- **EV per contract** = *π* − *K* / (*q* × $1). For one contract at a 40¢ ask the cost with its fee bound is $0.4269, so at *p* = 0.45 the EV is $0.0231.
- **EV %** = *π* × *q* × $1 / *K* − 1 (5.41% in that example). The fee is a bound, so both numbers are lower bounds on what the order is worth.
- **No ask,** or not enough size for *q*, means no EV for that side.

| Buy | Price | Size | Cost with fees | *π* | EV per contract | EV % |
|---|---|---|---|---|---|---|
| YES | 40¢ | 1 | $0.4269 | 0.45 | $0.0231 | 5.41% |
| YES | 40¢ | 100 | $41.70 | 0.45 | $0.0330 | 7.91% |
| NO (YES bid 38¢) | 62¢ | 1 | $0.646592 | 0.55 | −$0.0966 | −14.94% |

### The arbitrage flag

**Only on a proven event, after fees, on both sides,** at the reference size, with the fee known and every market's book usable. With *K*i each market's cost with its fee bound and *n* the number of markets:

- **YES side:** one of each market's YES costs Σ*K*i and pays *q* × $1 (exactly one resolves YES). Flagged when Σ*K*i is below that, exact.
- **NO side:** one of each market's NO costs Σ*K*i and pays *q* × $1 × (*n* − 1). Flagged when Σ*K*i is below that, exact.
- A side with an empty ask, or without enough size for *q*, isn't flagged.
- **The flag shows** in the header with a value and a flagged side, money as signed dollars with 2 to 6 decimals. With the fee bound a small order rarely flags: asks of 30¢, 33¢ and 30¢ don't flag at 1 contract, and flag at 100 (profit $2.4523).

### Kelly

**When it shows.** Only when all of these hold:

- the market pays $1 and its event's fee is known;
- the side has a positive edge, *π* above the cost per contract *c*. A book thinner than the reference size is priced at its whole depth, so *c* is the cost of everything it holds and the size is capped by the book. When the full-Kelly fraction is 0 or less it shows "no edge", not a size;
- **the owner holds nothing in the event:** the latest positions read succeeded and shows no holding in any market of the event, this market included (a fully exited position of 0 doesn't count). A failed read, or one still in flight, shows no size;
- a bankroll exists (below).

Against fair it needs a proven event; against Mine, any $1 market.

**The size.**

1. **Full Kelly:** *f* = (*π* − *c*) / (1 − *c*), with fees in the price. *f* of 0 or less means "no edge".
2. **The fraction used:** *λ* × *f*, with *λ* the setting (default 0.25; 0.01 to 1).
3. **The stake:** ⌊*λ* × *f* × bankroll⌋ in money units.
4. **The walk stops before any level whose ask is at or above *π*.** Such a level costs more than the contract is worth on average, so none of it is bought, however large the stake.
5. **The quantity** is the smaller of two: the largest quantity whose cost, walking the allowed levels with its fee bound, is within the stake (found by bisection); and the quantity at which EV peaks, the end of the last level whose contracts each still add EV. If EV at the smaller is below 0, no quantity qualifies. If the allowed levels run out first, the size is capped at what they hold and says so ("capped by the book").
6. **A quantity of 0** shows "stake below the smallest order": the stake can't pay for 0.01 contracts at a non-negative EV. It is not "no edge".
7. **Shown** as both the contract count and the dollar cost.

*c* and *f* use the reference size's cost, while step 5 prices the quantity found. At or above the reference size that errs toward the smaller size. Below it the EV rule in step 5 is the guard.

**Worked example** (*π* = 0.45, YES at 40¢ in a deep book, bankroll $2,000, *λ* 0.25, reference size 1): *c* = 0.4269, *f* = 0.040307, stake $20.15, quantity 48.31 contracts costing $20.150439. A thin book of 20 contracts at 40¢ with reference size 100 is priced at its depth, 20 contracts costing $8.348, capped by the book. A $1 bankroll gives a stake of $0.010076 against a smallest order of $0.014169, so "stake below the smallest order".

**What the grid shows.** The core's raw fractional-Kelly size, before the order caps ([order-entry.md](order-entry.md)). Where there is none, a short word says why: "no edge", "too small", "held" (you hold something in the event), "no key" (the account can't be read), "book-limited".

**The bankroll.** One typed in the settings wins. Otherwise the portfolio value (cash plus positions), only from a read that worked: a failed read shows no number, never an old one. The grid's account line says which bankroll Kelly used and whether the reads worked.

**The better side.** For each market the grid shows the side with the higher EV when either is above zero; otherwise a side with a Kelly size and no EV beats one with neither. A cell whose EV is zero or below is greyed. A popover shows both sides in full.

## Fees in pricing

**Kalshi's fee schedule, and what is verified about it, is in [kalshi-facts.md](kalshi-facts.md).** This section says only how pricing uses it.

**The principle.** Where Kalshi's terms are unverified, fees are counted pessimistically: that can only make the owner miss an edge, never chase a false one.

- **Taker fees only.** EV is for buying now.
- **The formula:** 0.07 × *M* × *C* × *P* × (1 − *P*) for *C* contracts at price *P*, with *M* the series' fee multiplier. The count scaling and the multiplier's place are inferred from third-party copies of the schedule (**unverified**); the verified part is the fee-rounding page's worked example. The same factor applies to `quadratic`, `quadratic_with_maker_fees` and `quadratic_with_combo_maker_fees`. The fee for a YES price and its NO price 10000 − *p* is the same.
- **An order's fee is bounded, not computed exactly.** Kalshi rounds each fill's fee up to $0.000001, and its per-order accumulator returns whole grid steps. So an order of *q* is charged at most:
  - its exact fee over the levels it walks, added and rounded up once;
  - plus $0.000001 for each fill it could have, at most *q* ÷ 0.01 of them;
  - plus one grid step, the most the accumulator may keep (the cent). That last step is **unverified**: if Kalshi holds rebates back, an order filled in many small pieces could be charged more than this bound.
- **The cost of buying *q*** is the price paid plus the fee bound, Σ *c*l × *p*l + the bound, walking the levels best first with one bound for the order. If the book's levels don't reach *q*, there is no cost and no EV: "not enough size".
- **Computed in exact integers** (`bigint`; the numerator overflows a double for large orders), with ceiling division.
- **Inputs are refused, not guessed:** a size of 0 or less, a price outside 0 and $1, or a negative multiplier. A multiplier of 0 means no fee: the bound is 0.

| Order | Multiplier | Exact fee | Fee bound |
|---|---|---|---|
| 100 contracts at 50¢ | 1 | $1.75 | $1.77 |
| 1 contract at 50¢ | 1 | $0.0175 | $0.0276 |
| 10 contracts at 5¢ | 1 | $0.03325 | $0.04425 |
| 100 contracts at 30¢ | 0.5 | $0.735 | $0.755 |
| 100 contracts at 50¢ | 0 | $0 | $0 |

**Which fee applies.** The event's override pair of fee type and multiplier when both halves are set; otherwise the series'. Each is the latest known value, applying fee changes scheduled at or before now (a change scheduled later shows as scheduled) and live `event_fee_update` messages. The resolved pair is then checked: the type must be one of the three quadratic types (`flat` and any unknown word are refused), and the multiplier must be a readable decimal of 0 or more. A problem holds back only the fee-based numbers.

**Waivers.** A market's fee waiver end time shows while it is in the future, but fees still count in EV, Kelly and the arbitrage flag until a real fill confirms that waived means free.

**Maker fees** are not counted. The per-order accumulator is bounded, not worked exactly.

## The event grid

**What it is.** The outcomes section for events that aren't one line: other multi-outcome events (named outcomes) get the grid; a bracket or a threshold gets the ladder; a single market gets a one-row outcome table with the owner's position and P&L. Every figure in it is the core's, delivered by the live event service ([market-data.md](market-data.md)).

### A row (`event-grid-model.ts`)

- **Columns, in order:** Outcome, Bid size, Bid, Ask, Ask size, Last, Fair (headed "Ref." for a threshold ladder), Mine, then the four value columns (Buy, EV/ct, EV %, Kelly, worked on the chosen basis), Volume, Open int., WoM and Flow, with Status last. The set of columns shown is a global setting.
- **Volume and open interest** in whole contracts, "<1" under one contract, "12.35M" and "1.23B" above a million and a billion; the exact value is in the hover.
- **Flow** is the net taker flow over a 15-minute window, signed; its heading shows how long it has run when that is shorter ("40s", "4m"). **WoM** is the YES bids' share of the top 5 levels of each side, as a whole percent.
- **Status** is blank while the market is open; otherwise the result comes first ("yes · settled"), and the column sorts by its words, then the result.
- **A book that isn't live is dimmed,** with the reason in its hover.

### The event (header and extra rows)

- **The header** shows the book % and the arbitrage flag (above).
- **"If none of these"** is a row of its own, once the view is ready, when the event isn't proven to cover every outcome (with the reason in plain words), and also when it is proven but the arbitrage is withheld as not proven.
- **Sorting** (TanStack Table): numbers largest first, names naturally, a blank last either way. The row order holds while a Mine cell is being edited.
- **States:** reading, failed, not found (only its line, none of the old rows), the core's refusal, or the view. **Refresh** is tracked per event, one request at a time; its failure note clears once a later push shows both reads good, read after the note.
- **A refusal** shows the core's words and "improvedbroccoli is trying again", and the view is asked again every 5 seconds.

### Clicks

- **A row click** selects its market: the chart, the book and the ticket follow it.
- **A plain click on a Bid or an Ask** fills the ticket with an order that rests there ([order-entry.md](order-entry.md)): a bid buys that side at the bid, an ask the other side at the matching price. The cell's hover says so. A double click on the cell opens nothing, and the click still selects the row.
- **A Shift+click on a price cell** fills and places nothing, armed or not (decision 22): it used to add a payoff leg, never an order.

## The ladder

**What it is.** The outcomes section for a bracket or a threshold event, whose markets lie along one line. It reads the same live event view as the grid, with the same number formatting.

### What it shows (`ladder-model.ts`)

- **One row per market, in strike order:** ascending by floor with the lower open tail first, then by cap with the upper open tail last; markets with no bounds come last, in the order they were read.
- **Each row:** the YES bid and ask with their sizes, the NO bid and ask (the NO bid is 100% less the YES ask, the NO ask 100% less the YES bid), the last price, volume and open interest, and a probability headed after the event's source: **Ref.** for a threshold ladder's reference prices, else **Fair**. With no probabilities the column is blank and a note above the table says "No probabilities:" with the reason.
- **The next events** of the series, as columns: at most 3, without the event in view, each once, in the core's order (earliest close first), each with its markets in strike order at their middle price (a dash when the book has no mid), and its close with its year when that isn't the current year. They are the events with a market closing after the event in view's earliest market close. Opening one selects its market with the highest middle price, or the first by strike when none has one.

### The mid price

**A mid is the middle of the bid and the ask.** A crossed book has none. A book with one side empty has a mid only when its side pins the price (the owner's rule, 2026-11-22):

- **a lone bid of 90% or more** reads as halfway between it and 100%;
- **a lone ask of 10% or less** reads as half the ask;
- **any other one-sided book has none:** a lone 99% ask is not a 49.5% price.

The same rule holds in the core's bars, the screen's live point, the next events' columns and the market a column opens on. This mid is for display and the ladder; the fair-probability reference price above has its own rule for empty sides.

### Reference prices and the distribution (`distribution-model.ts`)

**A threshold event's probability** is each market's reference price, with no margin removed. Prices out of order are flagged, never called arbitrage, which is kept for proven events. The distribution comes from the differences between neighbouring strikes:

- **The bins** come from the outcome pieces, for any mix of `greater` and `greater_or_equal`. Ordered by bound, with ranges *S*1 ⊇ *S*2 ⊇ … ⊇ *S*n and probabilities *q*1 to *q*n: the bin outside the first range is 1 − *q*1, the bin *S*j without *S*j+1 is *q*j − *q*j+1, the last range is *q*n. A "below" ladder mirrors this.
- **Out-of-order prices** (a higher strike priced above a lower one, for "above") are flagged with their raw difference, and the bins drawn come from the least-squares monotone fit (pool adjacent violators), labelled "adjusted". Example: strikes 100, 110, 120, 130 at 0.80, 0.55, 0.60, 0.20 pool 0.55 and 0.60 into 0.575, giving bins 0.20, 0.225, 0, 0.375, 0.20.
- **A strike without a reference price** leaves no distribution. Every market must pass the $1 test, or the ladder and distribution aren't shown. All the markets must also measure the same thing (the same custom strike). A market left out of the event read holds them back too, labelled.
- **The picture** is an SVG under the ladder: 50 quantile dots at (i + 0.5)/50, the cumulative step curve, the median, the middle 68% (the 16% and 84% quantiles) shaded as the expected move, and an approximate mean, shown only when the open tails together hold under 2% ("open tails hold N%" otherwise). Inside a closed bin the probability is spread evenly; a quantile in an open tail sits at the tail's edge, drawn hollow and labelled. Probabilities are scaled to total 1, a negative or unreadable one counts as 0, and a bin open at both ends is left out, with a note. A chip shows the source: the fair method, or reference prices with the margin not removed, and "adjusted" when prices were out of order.

**No probability-history chart.** KaDesk's ladder drew each market's mid over time. Kenning cuts it: the page's candle chart replaces it.

### Clicks

- **A click on a bid or an ask** (the YES or NO bid or ask that has a price) fills the ticket with an order that rests there ([order-entry.md](order-entry.md)): a bid buys that side at the bid, an ask the other side at the matching price. It still selects the row.
- **A Shift+click on a price cell** fills and places nothing, armed or not (decision 22): it used to add a payoff leg, never an order.
- **A row click** selects that market. A double click on a price cell opens nothing.

### Reads

- **The live view** as the grid's, with a refusal shown in the core's words and asked again every 5 seconds.
- **The next events,** when the event first comes into view, every 5 minutes while the tab is visible, and again when the tab is shown if the last read is more than a minute old; cancelled on a change of event, a hidden tab, a new core or the tab closing. The last answers are kept by event and series (at most 20; a failure keeps the last answer and says it is stale), and dropped at a new core.

## The payoff preview (cut)

The event tab's Strategy section, a preview that priced a basket of buys on one event with five preset cards, a risk graph and a
summary, was cut on 2026-11-30 (decision 19): it worked on event contracts only and placed nothing. Its rules are in this file's
history before the cut.

## Not built yet

- **The optimizer:** later, with bookmaking and equal-payout staking.
- **Maker fees** in EV, and the exact per-order accumulator, wait for checks against real fills ([open-items.md](open-items.md)).
