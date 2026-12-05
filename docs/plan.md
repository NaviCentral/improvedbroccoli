# improvedbroccoli: a TradingView-like chart of Kalshi's markets, with detection

## Summary

improvedbroccoli is fluffyfiesta forked on 2026-11-29 ([decisions.md](decisions.md), decisions 1 and 3). From 2026-12-02 it places no
orders (decision 53): it is a chart of Kalshi's event contracts and perpetuals, built toward TradingView parity, with a detection engine
that finds technical patterns and shows them as they happen or on demand. The owner trades on their brokerage, Kalshi's own site today.
The money path it carried and built (fluffyfiesta's event orders, then the perps path through step 6-2a) is history, cut by this plan's
first phase.

This plan details only the current phase; later phases get one line each. The owner starts each phase, and approving this plan isn't a
start. Each phase has a gate and no time box.

## Why

1. **Order entry ate the chart's time.** fluffyfiesta's plan said chart features before orders had failed three times, so improvedbroccoli
   started from a working money path. The perps path then took the three days after the cut-over, 25,000 source lines and twice that in
   tests, with the chart-first window not begun. The owner's goal is the chart (decision 53), and Kalshi's own site is enough for a hand
   trader's orders. The order code goes, so no rule, review tier or check guards it any more.
2. **"Copying screens copies their way of working."** Parity of function, built on Lightweight Charts and this app's own pure modules; not
   TradingView's code, assets, name or logo. TradingView's own charting library isn't licensed for private use (KVoo's research).
3. **Logic grows inside views unless it's kept out.** Bars, indicators, detectors, drawings and layouts are pure modules with their own
   tests; a component draws what they return.
4. **Tests follow what a wrong answer costs.** A detector that marks a pattern that isn't there, or misses one, misleads a trade the owner
   makes by hand, so detectors are tested against reference values and hand-marked recordings. The keys, the stores, the recorder and the
   ledger keep the heavier review. The screens get Playwright and batched reviews.

## Goals and non-goals

**Goals**

1. **The chart-first window.** The chart fills the window, with a top bar holding the symbol and the timeframes; a narrow side panel holds
   favorites, the account's positions (read-only) and the detections; the panel pops out to a second screen while the main window stays open.
2. **Detection** (decision 53), beyond moving averages:
   - indicators as overlays and panes (moving averages, RSI, MACD, Bollinger bands, ATR, volume);
   - candlestick patterns (engulfing, hammer, doji families, stars);
   - swing structure: swing highs and lows, higher highs and lows, double tops and bottoms, head and shoulders;
   - support and resistance from swing points, and their breaks;
   - trendlines and channels, and their breaks;
   - divergences between price and RSI or MACD;
   - volatility squeezes and range breakouts.

   Two modes: **automatic**, where each new bar runs the enabled detectors and a hit is marked on the chart and announced as it happens;
   and **manual**, where the owner picks a detector and every hit in the visible range is marked.
3. **TradingView parity**, in slices the owner orders (decision 57; [parity.md](parity.md) maps them, preliminary): drawing tools,
   chart types, templates and saved layouts, multi-chart and compare, alerts on drawings and indicators.
4. **The account's overlays, read-only:** positions, fills and Kalshi-held stops on the chart, from the read-only key (160a). Event
   contracts show YES by default (decision 17).

**Non-goals**

- **Orders of any kind** (decision 53): nothing in the app places, changes or cancels an order, moves money or holds a key that can.
- Sharing code with fluffyfiesta (decision 8).
- Synthetic options (decision 11).
- News with a language model (decision 23).

## Phases

| Phase | Gate |
|---|---|
| **The import** (2026-11-29) and **the cut-over** (2026-11-30): history, in [import.md](import.md) and [cutover.md](cutover.md) | Passed |
| **The perps money path** (2026-11-30 to 12-02, through step 6-2a; history, in [perps-gateway.md](perps-gateway.md) and [perps-checks.md](perps-checks.md)) | Ended by decision 53 |
| **The cut** (decision 53; started and done 2026-12-02; in detail below) | No order code left: nothing in the tree sends, changes, cancels, groups or kills an order, moves money or holds a trading key; the read-only key, the chart, the data and the stores work as before; typecheck, the suite, Playwright, the links, stand-alone, the guarded check and the mutation static check pass; the packaged app starts on the primary workstation, Kusanagi since decision 56, and shows a chart (passed 2026-12-03) |
| **The chart-first window** (2026-12-02 to 12-03; decision 54; in brief below) | The owner opens the app to a perps chart filling the window, switches symbol and timeframe from the top bar, sees their Kalshi position on it, and pops the side panel out to the second screen (passed 2026-12-03) |
| **Detection** (2026-12-03 to 12-04; decision 55; in brief below) | The owner enables a detector and sees its hits marked as new bars arrive; picks one by hand and sees every hit in view; a replay of a recording marks the same hits live and after the fact (passed 2026-12-04) |
| **Parity** (started by the owner on 2026-12-04; decisions 57 and 58; in detail below), one slice at a time | The owner tries each slice and approves |
| **The server** (decision 16, its data half): a local server on a Windows 11 x64 box, thin clients on any OS | From a client on another PC, through the box: the chart with its detections, live |
| **Later**, one line each | Event contracts beyond what is carried, with YES shown by default (decision 17); news: headlines and each publisher's own summary line from approved feeds, listed and marked on the chart, with no language model (decision 23) |

### The cut (done 2026-12-02)

Seven commits (the record under decision 53 in [decisions.md](decisions.md), with 165a): the perps path, the event order path end to
end, the desktop app's kill switch and trading key, the key library down to one key, the scaffolding, and the ledger's order half. About
165,000 lines went; the suite is 8,700 tests, Playwright 190. The last gate step, the packaged app started on Kusanagi (decision 56), passed on 2026-12-03.

### The chart-first window (done 2026-12-03)

Decision 54's shape, in seven steps (the cut's debts; the perp tab and the event tab chart-first; the side panel across tabs, with the
perps account read and its positions on their charts; the pop-out; the gate, passed by the owner on 2026-12-03; the resizable sections).
What the screen is now is [screen.md](screen.md); the steps' checks are in [checkpoints.md](checkpoints.md).

### The detection phase (done 2026-12-04)

Decision 55's shape, in ten steps: the leftovers; the indicator frame; six indicators against published worked examples; the detector
frame, its Auto, Alert and Show, and the candlestick patterns; swing structure; support and resistance; trendlines and channels;
divergences; squeezes and range breakouts; the gate, passed by the owner on 2026-12-04. On the way: a favorite star on perps, a perp
chart's forming candle, the simulated Kalshi's four drill perps, each tab's detector switches its own, and a new tab at the interval
of the tab viewed last. What the screen is now is [screen.md](screen.md) ("The indicators", "The detectors"); the steps' checks are
in [checkpoints.md](checkpoints.md).

### The parity phase, in detail (started by the owner on 2026-12-04)

What it proves: the owner works the chart as they would TradingView's, slice by slice, in the order they set. Its shape is decision 57:
the slices in order (175a): drawing tools with alerts; the rest of the indicators (VWAP and anchored VWAP, and perps' own: open
interest, funding, the premium index, the marks as lines), with alerts on indicators; chart types; layouts (multi-chart, sync, saved
layouts and indicator templates); compare, and the perps watchlist and screener; later, replay, the object tree and drawing templates.
Each slice ends at its gate: the owner tries it and approves. This plan details the slice in progress. Each step is its own commit (or
a few), with Playwright against the fake core and the batched review; the drawings' geometry and the alerts' conditions are pure, with
their own tests (the testing table below).

**Slice 1: drawing tools, with alerts** (176a to 179a; done 2026-12-04). In six steps:
- **the drawing frame:** a pure model (`packages/ui/src/drawing/`) and one series primitive on both charts; the tools' column down the
  chart's left edge; each instrument's drawings kept by the core in `drawings-store.ts`, a guarded path, with 24 mutation entries;
- **editing:** select, drag, Delete, undo and redo;
- **the rest of the first set:** the horizontal ray, the ray, the vertical line, the parallel channel, the Fibonacci retracement (the
  classic seven levels, TradingView's default set unverified), the rectangle, text and the measure;
- **magnet, lock and hide;**
- **alerts on drawings and prices:** TradingView's conditions and triggers, kept with the drawings, run in the page on every open tab,
  a hidden tab reading on for them. One set in an event market's NO view has its price and way turned over. The dialog starts
  interrupting. A trend line, a ray drawn back or a channel is read on to the right past its last point (the owner's choice at the
  gate); a rectangle only within its span;
- **the gate,** passed by the owner on 2026-12-04 ("gate run is fine").

Left for later: the popped-out panel has no Alerts section; an undo brings a drawing back without its alerts; two charts of one
instrument (the layouts slice) will need their lists kept in step. What the screen is now is [screen.md](screen.md) ("The drawings");
the steps' checks are in [checkpoints.md](checkpoints.md).

**Slice 2: the rest of the indicators, with alerts on indicators** (175a; its shape is decision 58, 181a to 186a). In the owner's order:
1. **Alerts on indicators** (186a): an alert on one of the chart's indicators, set from its line in the legend, on one of its lines
   or the price, against a value, the price or another of its lines (crossing, crossing up or down, greater or less than), or
   between two of its lines (entering, exiting). Kept with the instrument's alerts (177a), with the indicator's kind and settings,
   the interval it was set at and, on an event market, the view, since an indicator's values in the NO view aren't its YES values
   turned over. Run at that interval whatever the chart shows: the page reads that interval's bars for it (each read the latest, as
   the perp chart's poll, every 5 s with its tab in view, 30 s hidden), its indicator computed over them (`detect`'s own), and steps
   it as a drawing's alert is stepped (the triggers, the first reading where it is). The conditions on values are pure, tested on
   reference bars. In two parts: the alert's form and checks with the pure step; then the page's reads, the dialog and the list.
   **The first part is in** (2026-12-04): the alert's form (`IndicatorAlertOn`: the indicator's kind and inputs, the interval, the
   view, the line watched or the price, and a value, the price or a line against it, or two lines for entering and exiting), checked
   where it enters the core (`parseAlerts`: a line against itself, the price against a value, a line among its own area's refused; a
   kind this version lacks kept, never firing); the pure step (`indicatorAlertsStep`, its indicator computed by `detect`, the
   conditions shared with the drawings' as `lineMet` and `areaMet`), its words and `canFire`, tested on reference bars. **The second
   part is in** (2026-12-04): the bell on each legend line; the dialog's indicator fields (the line watched, the other side or the two
   lines, OK only for an alert the core keeps, `indicatorDraftOk`), starting as TradingView's; the alerts stepped on the chart's points
   when it shows their interval and view, else on the hook's reads (each chart's own read, `readPoints`; `mergedPoints`); listed,
   edited on their own indicator and interval; a Playwright test of one set at 1m firing with the chart at 5m.
2. **VWAP with its bands** (182a): TradingView's (its source, hlc3; its bands' multipliers and which are shown, checked at the step),
   from the start of each of the chart's days. **In** (2026-12-04): hlc3 and the session anchor from TradingView's help page; the
   chart's day New York's for a perp too: 182a's "00:00 UTC on a perp" was a mistaken fact (Kalshi's perp daily candles end at New
   York's midnight, 05:00 UTC in December, read from its public candles on 2026-12-04), so the chart's 1d bars and VWAP's day are
   New York's on both kinds of market; the log's correction waits for the owner. One pair of bands (a multiplier, 1 to start, 0 for
   none), since TradingView's help page gives neither its three pairs' multipliers nor which it shows; their measure, the typical
   prices' volume-weighted deviation (Pine's `ta.vwap`), unverified. `compute` now takes the chart's days (`IndicatorContext`,
   `CHART_DAYS`).
3. **Anchored VWAP** (183a): a drawing, one click on its first bar, its VWAP drawn from there on; kept with the drawings. **In**
   (2026-12-04): a drawing kind of one anchor (`anchoredVwap`), its line the bars' from the one holding its anchor's time
   (`anchoredVwap`, pure; the scales carry the chart's points), its handle the line's start; the store unchanged (the protocol's
   `parseDrawings` takes the kind); no alert on it yet.
4. **Open interest** (perps): a pane, from each candle's open interest (the core passing it with the bars). **In** (2026-12-04): the
   Open Interest indicator (`oi`); a perp bar carries its open interest (the last of its candles that gives one), the chart's points
   and detect's bars carry it on both kinds of market (an event's bars already did), so it is offered on event markets too, and its
   alerts come from step 1's.
   **The batched review of steps 1 to 4** (2026-12-04): no blocking finding; its two others and three notes made as it recommended.
   VWAP's day, at 1m, began at the first bar held (400 bars are under 7 hours): VWAP now leaves blank a day held only from part of
   the way through (`IndicatorContext.from`, the first time the points cover), and an alert's reads hold back to New York's midnight
   (`alertReadFrom`), read in pieces of at most 1,000 bars (a read's most: found when the window first reached midnight). The chart's
   own first read stays 400 bars: reaching back to midnight there changed every 1m chart's view (twelve Playwright tests). The
   indicator alerts' states are keyed by their source too (the chart's points, or the hook's reads), so a change of the chart's
   interval starts afresh instead of reading the two reads' difference on a bar as a move. The hook's reads drop an answer landing
   after their effect ended, keep what they hold across a show or hide, and choose their window in a pure function
   (`alertReadWindows`).
5. **The funding rate** (perps): a pane, each funding's rate held until the next (`/margin/funding_rates/historical`), the estimate
   of the next at its end.
   **The first part is in** (2026-12-04): the read (`perp-funding`, checked where it enters the core: a ticker, whole seconds, at most
   `MAX_PERP_FUNDING_DAYS`, 400 days; the service reads Kalshi's historical funding rates, the perp's own in the range, oldest first, each
   its time and its rate as exact decimal text; the fake core's, at its perps' funding hours). Kalshi pays every 8 hours, at 05:00,
   13:00 and 21:00 UTC (its public history for KXBTCPERP, read 2026-12-04; its spec names no interval). **The second part is in**
   (2026-12-04): the Funding Rate indicator (`funding`, a perp's only: `perpOnly`, the dialog's `matchingKinds` keeping it off an event
   market's; four decimals: `decimals`, for its legend and its pane's axis); each point's rate in percent (`withFunding`); the chart's
   reads while the tab has it (`fundingWindow`, `mergedFundings`), a read that lands drawing again. The estimate of the next funding
   stays in the header, not drawn at the pane's end.
6. **The premium index** (184a): a pane over its last 6 hours, on 1m and 5m. **The first part is in** (2026-12-04): the read (`perp-premium`, at most
   `MAX_PERP_PREMIUM_SEC`, an hour: Kalshi refuses more, read 2026-12-04, its points a second each, `second_ts` an ISO time and
   `premium_index` decimal text); the core sends each minute's last value (`minuteValues`), 60 points an hour rather than 3,600; the
   simulated Kalshi serves it within the hour, the fake core a minute each. **The second part is in** (2026-12-04): the Premium Index
   indicator (`premium`, a perp's only, four decimals); each bar's last minute's in percent on 1m and 5m (`withPremium`); the chart's
   reads while the tab has it and shows 1m or 5m: the 6 hours in six hourly reads, then the latest every 30 s from the minute before
   (`premiumWindows`, `mergedPremium`, older than 6 hours let go).
7. **The marks and the index** (185a): the settlement mark, the liquidation mark and the index as horizontal lines at their current
   values, each with its switch. **In** (2026-12-04): the Mark, Liq. and Index chips in the perp's top bar (one choice for every perp
   chart, off to start, kept in local storage as the Bid/Ask chip's); the lines from the market's read (`perpMarkLines`, pure), price
   lines on the candles, their words for a screen reader.
   **The batched review of steps 5 to 7** (2026-12-04): no blocking finding; its two made as it recommended. An alert on the Funding
   Rate or the Premium Index read values only while the tab had the indicator (on 1m or 5m for the premium), so with the indicator
   gone, or the chart at 15m, it saw them frozen: the chart now reads them also while the instrument has such an alert that can
   still fire (`perpOwnReads`; the drawings hook's `indicatorAlerts`). After about 59 minutes without a read, the premium's one read
   from the minute before would pass the hour, which the core refuses: the six hourly reads start again then (`premiumWindows`,
   `MAX_PERP_PREMIUM_SEC`). Its notes checked: Kalshi's funding history isn't capped at 120 days (360 fundings, three a day;
   beyond, unverified), and its fundings keep New York's clock (04:00 UTC in August, 05:00 in December); how late the premium's
   points come is unverified (each read takes the minute before again).
8. **The slice's gate:** the owner adds each new indicator on a perp; sets an alert on an indicator at another interval than the
   chart's and sees it fire; places an anchored VWAP.

Whether the perps' own panes (steps 4 to 6) take alerts as the other indicators do is settled at their steps, by what their reads
allow.

## What the owner does by hand

- Starts each phase.
- Trades on their brokerage.
- Sets up improvedbroccoli's read-only key on the PC that uses it.
- Approves every commit on a guarded path, and every new dependency.

## Testing and process

The working rules are in [CLAUDE.md](../CLAUDE.md).

| Code | Tests | Review before commit |
|---|---|---|
| Detectors, indicators, bars, timeframes, drawings | Unit tests against reference values; hand-marked recordings (synthetic, in the repo); a replay of a recording agrees with the live run | A batched review |
| The keys, the stores, the recorder, the ledger (the guarded paths) | Unit tests; mutation tests | Fresh-eyes, at high effort; the owner approves each commit |
| The chart page, the panels, layouts | Playwright against the fake core | A batched review |
