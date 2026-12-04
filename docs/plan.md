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
3. **TradingView parity**, in slices the owner orders ([parity.md](parity.md) maps them, preliminary): drawing tools, chart types, templates
   and saved layouts, multi-chart and compare, alerts on drawings and indicators.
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
| **Detection** (2026-12-03 to 12-04; decision 55; in detail below) | The owner enables a detector and sees its hits marked as new bars arrive; picks one by hand and sees every hit in view; a replay of a recording marks the same hits live and after the fact (passed 2026-12-04) |
| **Parity**, one slice at a time | The owner tries each slice and approves |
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

### The detection phase, in detail (started by the owner on 2026-12-03; its gate passed on 2026-12-04)

What it proves: the owner, trading on Kalshi's site with the chart beside it, sees the patterns they look for found and marked as bars
close, and can ask for every one in view. Its shape is decision 55: detection runs in the page on every open tab (169a); each tab keeps
its own indicators and detectors, saved with the workspace (170b); a hit is decided on closed bars and never taken back (171a);
indicators are tested against published worked examples and detectors against hand-marked synthetic series, which the simulated Kalshi
serves as perps (172a); an automatic hit is a mark, a line in the Detections section and a quiet alert, or an interrupting one where the
owner sets it (173a). Each step is its own commit (or a few), with Playwright against the fake core and the batched review; the math is
pure, with its own tests (the testing table below).

0. **Two leftovers:** an event read that is refused shows the core's words, not "Reading the event…"; the toolbar reads the account
   view through the page's shared hook (`shell/shared-account.ts`), not a copy of its own.
1. **The indicator frame.** One pure package of indicator and detector math (`packages/detect`; no React, no I/O): bars in the chart's
   values (a perp's in the underlying's terms); each indicator computes its whole series, each value from the bars up to it, and a test
   holds that a run over the first bars gives there what a run over all of them gives (what a live run and a run over history agreeing
   needs; a bar-by-bar stepper would have had no use the whole series hasn't). One indicator layer for both charts: overlays on the
   price and panes below it (Lightweight Charts' panes). The Indicators dialog (`/`) and a legend line per indicator (hide, settings,
   remove). Each tab's set is saved with the workspace (its store, `workspace-store.ts`, is a guarded path: its copy of a tab's new
   fields is its own commit); a new tab starts with the set of the tab viewed last. The first indicator, the SMA, is
   its test. **In** (2026-12-03; the owner approved the store for the phase's commits that copy a tab's new fields).
2. **The first indicators,** each against reference values: SMA, EMA, Bollinger bands, RSI, MACD and ATR (volume is drawn already). With
   them, the first panes: a test of a pane indicator removed before another and of the panes' legends in place (step 1's review), and
   an event chart's 0–100% axis kept when an indicator over its price runs outside it. **In** (2026-12-03): StockCharts ChartSchool's
   spreadsheets for EMA, Bollinger bands, RSI and ATR, and a MACD worked by hand; the EMA starts from the simple average of its first
   bars (the owner's "as recommended"; unverified against TradingView's built-in).
3. **The detector frame and both modes, with candlestick patterns.** A detector takes the closed bars (and the indicators it needs) and
   returns hits, each with the bar it marks, the bar it was known at, its direction and a label; every detector has the replay test (bar
   by bar, the same hits as over the history). **Automatic:** a tab's switched-on detectors run on its bars as they close, on every open
   tab, a hidden tab's bars kept coming. **Manual:** the owner picks a detector and every hit in the chart's bars in view is marked. The
   Detections section lists the tab's detectors (on, interrupt, show in view) and the hits announced, newest first, a click going to
   the bar; the marks on the chart; the alerts (173a). The first set: engulfing, hammer and shooting star, the doji family, morning and
   evening stars, by their published definitions (cited), each on reference bars and a hand-marked series. The simulated Kalshi serves
   the series as perps. A checkpoint for the owner. **In** (2026-12-03): TradingView's built-in pattern scripts' definitions, read from
   their current Pine sources; a hand-marked recording of 180 one-minute bars (11 patterns, 5 look-alikes); the switches Auto, Alert and
   Show per detector, kept with the tab; the simulated Kalshi's `KXSYNPATTERNPERP` replaying the recording in three-hour cycles (since
   172a's note, a 73-minute drill of the 11 patterns, from the app's start). Put in
   by the owner before the next piece (2026-12-03, "yes add the favorite to perps"): a favorite star on a perp tab's top bar, as the
   event tab has, with the starred perps first in the Favorites section and kept with the workspace. **In** (2026-12-03). Then, as
   the owner chose (2026-12-03, "1. as recommended"): a perp chart's forming candle, read with the read's end past the period in progress
   (docs/kalshi-facts.md: Kalshi returns it then) and its latest candles every 5 s while the tab is in view. **In** (2026-12-03): the
   core's reads already reached past it (`perp-bars.ts`, `perpCandleRange`), so production showed it at the 30 s poll; the poll is now
   5 s shown and 30 s hidden with a detector on; both simulated Kalshis serve the candle in progress through now; detection still reads
   closed bars only, closed as of the time the read was asked.
4. **Swing structure:** swing highs and lows, higher highs and lows, double tops and bottoms, head and shoulders. **In** (2026-12-03):
   the swing points are TradingView's pivots (its built-in "Pivot points high low", 10 bars either side, its Pine source read that day;
   how Pine breaks a tie of equal highs is unconfirmed: the first is taken); double tops and heads and shoulders follow Bulkowski's
   identification guidelines (thepatternsite.com), his percentages for daily stocks read as 1 and 3 ATRs, since TradingView's own chart
   patterns aren't open source; a hand-marked recording of 720 one-minute bars (21 swing highs, 21 swing lows, two turns too short to be
   swings, one of each pattern and a look-alike of each); `KXSYNSWINGPERP` loops a 188-minute drill of the four patterns, from the app's
   start (172a's note).
5. **Support and resistance** from swing points, and their breaks. **In** (2026-12-03, the owner's "move on to the next segment"):
   improvedbroccoli's own rule on step 4's swing points (no TradingView built-in of horizontal levels was found; its "Auto
   Trendlines", lines between Zig Zag pivots, is step 6's reference): the resistance is the latest swing high known and the support
   the latest swing low, each until the next swing of its side is known; a break is the first close beyond it, and a level breaks
   once. A shown detector draws its levels as lines (the detector frame's `lines`). A hand-marked recording of
   209 one-minute bars (two breaks of each side, levels replaced before they broke, and eight look-alikes); `KXSYNSWINGPERP`'s drill
   breaks each side three times a loop.
6. **Trendlines and channels,** and their breaks. **In** (2026-12-03, carrying on as the owner asked: "Don't stop to wait for my
   confirmation"): TradingView's built-in "Auto Trendlines" is the reference as far as its Help Center page goes (read 2026-12-03): its
   break, three closes in a row beyond the line ("Bars to Breakout", 3 by default), and its limit, a line counting until it has run
   twice its base. The page doesn't say which pivots it joins, so the lines are on step 4's swing points: a falling line through the
   latest two swing highs when the later is lower, a rising one through the latest two lows when the later is higher, counting only
   if no close crossed it before its second swing was known. Channels are improvedbroccoli's own (TradingView's chart patterns have
   none): the line's parallel through the farthest bar between its swings, broken by three closes beyond either. A hand-marked
   recording of 210 one-minute bars (an up trend and a down trend, each channel and trendline broken, a close or two through and back
   and a wick through, each side); `KXSYNSWINGPERP`'s drill breaks two falling and two rising trendlines a loop, with their channels.
7. **Divergences** between price and RSI or MACD. **In** (2026-12-03, carrying on as the owner asked): TradingView's built-in "RSI
   Divergence Indicator" is the reference (its Pine v6 source, version 37, read 2026-12-03; its RSI's own "Calculate Divergence"
   option takes the same parameters, unconfirmed that it finds the same): the oscillator's pivots 5 bars either side, each against the one just before it of its kind if 61 bars
   or fewer before; a lower low with a higher oscillator low is bullish, a higher high with a lower oscillator high bearish; marked at
   the later pivot, known 5 bars after it. Regular divergences only (its defaults; the hidden ones are off by default). RSI is 14 bars;
   TradingView's MACD draws no divergences, so MACD's are improvedbroccoli's own, the same rules on its line (12, 26). Values within a
   billionth count as equal, so a flat stretch's rounding makes no pivots. A shown detector draws each divergence's line on the
   candles, pivot to pivot. A hand-marked recording of 230 one-minute bars (a bearish and a bullish divergence with each oscillator,
   and ten look-alikes: hidden divergences, highs and lows the oscillator confirms, an equal high and an equal low); a new simulated
   perp, `KXSYNDIVPERP`, loops its first 136 bars, both divergences with each oscillator a loop.
8. **Volatility squeezes and range breakouts.** **In** (2026-12-03, carrying on as the owner asked), two detectors. The **Bollinger
   squeeze** is Bollinger's Squeeze as StockCharts ChartSchool gives it ("Bollinger Band Squeeze", read 2026-12-03), made exact by
   TradingView's built-in "Bollinger BandWidth" (its Pine v6 source, version 34, read 2026-12-03): the bands' width (20 bars, 2
   deviations) per 100 of their middle, at its lowest of the last 125 bars, begins a squeeze when the bar before's wasn't and no squeeze
   is waiting; its break is the first close after it beyond a band, up or down. Values within a billionth count as equal, so a stretch
   repeated (a price standing still, twice) repeats its BandWidth. The **range breakout** is TradingView's built-in strategy "Rob Booker
   – ADX breakout" at its defaults (its Pine source, version 24, read 2026-12-03): while ADX (14 and 14) is under 18, a close crossing
   over the highest high of the 20 bars before, or under their lowest low. ADX and its directional indicators are TradingView's (its
   DMI and ADX, Pine v6 sources, versions 34 and 32), tested against ChartSchool's worked spreadsheet; they aren't offered as
   indicators yet. A shown range detector draws each break's box, its top and its bottom, from its first bar to the break. A
   hand-marked recording of 369 one-minute bars (two ranges at the same price, a squeeze in each broken upward and then downward, and
   the box broken a bar or two after the band; eleven look-alikes: band breaks with no squeeze or after its break, box breaks with ADX
   over 18, wicks through the box, a second close beyond); a new simulated perp, `KXSYNBREAKPERP`, loops a 192-bar drill, a squeeze
   broken upward with a range breakout and one broken downward with a range breakdown, a loop.
9. **The gate** (the table above), tried by the owner: in a simulated run, a detector switched on marks its hits as a series' bars
   arrive, the same detector picked by hand marks every hit in view, and the two agree; in production, a perp's chart with a detector on.
   **Passed** (2026-12-04, the owner's "gate passes"): the four drill perps at 1m announcing on Auto and agreeing with Show, then
   KXBTCPERP at 15m and KXNVDAPERP at 5m in production with range breakouts on Show and Auto. On the way, the owner's reports made each
   tab's detector switches its own and a new tab start at the interval of the tab viewed last.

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
