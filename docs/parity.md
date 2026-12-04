# TradingView parity: a preliminary map

*Written 2026-11-29 at the owner's request: "do a preliminary check of the tradingview features/option/interface and analyze how it
would be implemented in improvedbroccoli". Nothing here is decided. The parity slices come in the order the owner sets ([plan.md](plan.md),
"Phases"), after the cut (decision 53, 2026-12-02: the app places no orders; the owner trades on Kalshi's own site). The decisions this map
raises are at its end; those about orders are struck.*

**Sources.**
- TradingView's features page and help center, read 2026-11-29: chart types, drawings, the long and short position tools, the order
  ticket, the DOM, alerts and price alerts, layouts, brokers, and the Supercharts introduction.
- Lightweight Charts' docs and release notes for 5.3, read 2026-11-29.
- KVoo's `tradingview-map.md` (2026-11-09), as history. It maps every TradingView concept onto Kalshi's event contracts, with sources.
  KVoo built 22 slices of that chart shell and never sent an order (plan.md, "Why", point 1).

Anything not checked against a source is marked *unverified*.

## What improvedbroccoli has after the cut (decision 53, 2026-12-02)

- **Two charts on Lightweight Charts 5.3.0:** the event chart and the perp chart ([screen.md](screen.md), "The candle chart" and "The
  perp tab").
- **Intervals** 1m, 5m, 15m, 1h, 4h and 1d. Kalshi serves 1-minute, hourly and daily bars, and the core builds the rest.
- **On the chart:** candles, volume, each bar's closing bid and ask as lines, New York day breaks, and history that loads as the chart
  is scrolled back.
- **The account on the chart, read-only:** the owner's resting orders and position are drawn as lines, and the live best bid and ask
  across the chart. The orders from the chart (a click, a drag, ✕, Close and the One-click chip) went with decision 53.
- **The perp tab:** a header with the last price, the settlement and liquidation marks, the index, funding, leverage and open interest;
  a book; prices in the underlying's terms. It reads over REST, with the latest candles, the one in progress among them, every 5 s,
  and doesn't use the margin feed.
- **Not built:** a chart-type menu, indicators, drawing tools, chart settings, templates, layouts, compare, price alerts and replay. The
  alerts that exist are the app's own (fills, positions, stale feeds, closing events, favorites).

## Detection

The plan's goal 2 ([plan.md](plan.md), "Goals and non-goals") is detection beyond moving averages: indicators as overlays and panes,
candlestick patterns, swing structure, support and resistance and their breaks, trendlines and channels and their breaks, divergences,
and volatility squeezes and range breakouts, in two modes: automatic, where each new bar runs the enabled detectors and a hit is marked on
the chart and announced as it happens, and manual, where the owner picks a detector and every hit in the visible range is marked. The
indicator and drawing sections below are its building blocks: one pure package of detector math, used by the page to draw and by the core
to announce, so a hit is announced on exactly what the chart shows. Nothing a detector finds becomes an order (decision 53).

## What Lightweight Charts gives, and what it leaves

**It gives:**
- six series types (area, bar, baseline, candlestick, histogram and line), plus custom series through `addCustomSeries`;
- panes (since 5.0): added, removed, resized, and series moved between them;
- left and right price scales and any number of overlay scales;
- markers, and price lines (5.3 added their `hitTestTolerance`);
- text and image watermarks, as plugins;
- crosshair modes Normal, Magnet, Hidden and MagnetOHLC;
- series and pane primitives that draw on the panes (a series primitive also on the scales), with hit testing (5.2 added it for series);
- data conflation (5.1).

**Official plugins** are 19 separate npm packages, `@tradingview/lwc-plugin-*`, first released 2026-09-16. Among them are session
highlighting, a vertical line, user price lines, an image watermark and anchored text. They aren't in the library.

**It leaves to the app:**
- every indicator (5.0.9 added examples of how to write one, nothing more);
- every drawing tool beyond those plugins;
- dragging, undo, templates, layouts and alerts;
- all the order logic.

**Its licence** asks for attribution: "The Lightweight Charts™ license requires specifying TradingView as the product creator". Parity
copies TradingView's function, never its proprietary code, assets, name or logo (plan.md, "Why", point 2). TradingView's own
charting library isn't licensed for private use (KVoo's research).

## What Kalshi's data allows

- **Bars start at 1 minute.** Seconds, ticks, range bars and custom intervals would need bars built from every trade, recorded by
  improvedbroccoli. The load of keeping a watched instrument's last hour of trades is small (the next section).
- **A perp's candle for the period in progress is served, with its trades so far, only to a read whose end reaches past its period's
  end** (found 2026-12-03), and at most 5,000 candles come back per call, with no historical tier. The chart reads it every 5 s. A bar
  that moves with each trade, live marks and live funding need the margin feed's `trade` and `ticker` channels, whose signed handshake
  is unverified ([kalshi-facts.md](kalshi-facts.md), "Perpetuals").
- **Data TradingView's pages don't show for these instruments:**
  - a perp's candles carry the bid and ask OHLC, the trades' OHLC, volume and open interest;
  - funding history and the premium index are reads of their own;
  - the settlement mark, the liquidation mark and the index come on the market and the `ticker` channel.
- **Perps' prices are shown in the underlying's terms.** Indicators, drawings and order intents work in those terms and convert to the
  contract's price at its tick; the perp chart already does this (`perp/perp-price.ts`).

## Keeping the last hour of trades (measured 2026-11-30)

The owner asked about recording every trade of a watched instrument for the hour, then dropping it and going back to Kalshi's
1-minute candles. It would give sub-minute intervals, tick charts, the live forming bar and taker flow for the last hour.

**Trades in the hour to 2026-11-30 01:35 UTC** (Sunday night, US Eastern), counted from Kalshi's public trade lists, unsigned:

| Instrument | Trades in the hour | Busiest minute | On disk for the hour |
|---|---|---|---|
| Bitcoin perp (`KXBTCPERP`) | 8,319 | 332 | about 1.9 MB |
| Ether perp (`KXETHPERP`) | 3,579 | 133 | about 0.8 MB |
| Nasdaq-100 perp (`KXUSTECH100PERP`) | 1,370 | 106 | about 0.3 MB |
| An NFL game in play, its busier side (`KXNFLGAME-26NOV29LVCLE-LV`) | about 40,000 (25,000 in its last 37 minutes) | 1,492 | about 9.2 MB |
| The same game, its other side | 12,242 | 277 | about 2.8 MB |

**The cost per trade,** measured on synthetic rows in the recorder's own schema (`storage/store.ts`: the `trades` table, its primary
key and two indexes), in WAL mode with `synchronous=FULL`:
- about 230 bytes on disk;
- 40,000 rows, an hour of the busiest market, insert in 0.55 s in all (in the recorder's batches of 500) and delete in 0.16 s.

What a trade costs on the wire is about 200 bytes in a perp's REST list and about 300 in an event market's. So the busiest market
brings in about 3 KB a second, and about 7.5 KB a second at its busiest minute, which is about 25 trades a second.

**What it means:**
- **The load is negligible** for this PC or the box: well under a second of database work an hour per instrument, at most about 9 MB
  held per instrument, and a few KB a second in. The busiest minute, about 25 messages a second, is light work for one core.
- **The disk writes are about two to three times the bytes held,** since WAL writes each page twice and the delete writes again *(an
  estimate, not measured)*. That's tens of MB an hour for a busy watchlist, far inside an SSD's endurance.
- **The carried recorders keep far more.** The recorder keeps a watched market's trades for 365 days and a book snapshot each minute
  (`DEFAULT_RETENTION`). The raw recorder keeps every frame forever, its order-book deltas included, until a week of real use has
  been measured ([raw-feed.md](raw-feed.md)). Those, not an hour of trades, decide the disk use. *(Since the cut-over's step 2,
  2026-11-30: the recorder keeps a rolling hour of trades and snapshots, and the raw recorder seven days; decisions 18 and 21.)*
- **Perps' trades can come without the margin feed.** Polling `GET /margin/trades` costs 10 tokens a page of up to 1,000 trades, and
  the Bitcoin perp's hour took 9 pages. The feed's `trade` channel is the live path once its signed handshake is verified.

**Decided (decision 18, 2026-11-30):** the points below, and the recorder keeps trades for that rolling hour. The forming bar comes in the
perps money path phase; sub-minute intervals, tick charts, footprint and taker flow come in a parity slice.
- **A rolling 60 minutes rather than a dump at the hour.** A dump would leave a sub-minute chart 60 minutes deep at :59 and empty at
  :01.
- **Hand a minute over to Kalshi's candle only once Kalshi serves it,** since Kalshi never serves the period in progress. Compare the
  minute built from trades with Kalshi's at the seam: a missed trade shows as a difference, and the chart shouldn't jump. (Note,
  2026-12-03: Kalshi does serve the candle in progress, its trades so far, to a read past its period's end; the handover is once the
  minute has ended. Decision 18 carries the same note.)
- **After the handover the chart gains the bid and ask OHLC,** which Kalshi's candles carry and trades don't, and loses the ticks.

## TradingView, area by area, and how improvedbroccoli would build it

Each area gives what TradingView has, what improvedbroccoli would build, where the logic lives, and a rough size (small, medium or
large). Every pure module here gets unit tests against reference values and a batched review. Anything that turns a chart action into an
order was money path; since decision 53 nothing turns a chart action into an order (plan.md, "Testing and process").

### 1. Chart types

- **TradingView:** 20+ types:
  - price-based: Renko, Line break, Kagi, Point and figure, Range;
  - line, line with markers, step line, area, HLC area, baseline;
  - bar, high-low, range bar;
  - candles, hollow candles, volume candles, Heikin Ashi;
  - volume footprint, session volume profile (SVP), TPO;
  - columns.
- **improvedbroccoli:**
  - the library's own types: bars, candles, hollow candles (per-bar colours, as KVoo built them), line, line with markers, step line,
    area, baseline and columns;
  - Heikin Ashi, as a transform of the bars;
  - HLC area and high-low as custom series.
- **Left out:**
  - the price-based types, since the library's horizontal axis is time;
  - volume footprint, TPO and session volume profile, which need every trade, recorded.
- **Where:** a pure module for the transforms and the colour rules; the component picks the series. **Size:** small.

### 2. Indicators

- **TradingView:** "400+ built-in indicators and strategies", "100,000+ public indicators", and Pine Script.
- **improvedbroccoli:** a fixed set, each with TradingView's settings (inputs, style, which intervals show it), in its own pane or over
  the price.
  - **First:** volume, SMA, EMA, VWAP and anchored VWAP, Bollinger bands, RSI, MACD, and ATR, which helps size a stop.
  - **Perps' own:** open interest, the funding rate, the premium index, and the settlement mark, the liquidation mark and the index as
    lines. TradingView's pages show none of these for crypto *(not confirmed either way)*.
  - No scripting.
- **The frame:** the Indicators dialog (`/`), and a legend line for each indicator with hide, settings and remove.
- **Where:** one pure package of indicator math, used by the page to draw and by the core to alert, so an alert fires on exactly what
  the chart shows. Each indicator computes its whole series and updates the forming bar. **Size:** medium for the frame, then small for
  each indicator.

### 3. Drawing tools

- **TradingView:** "110+ smart drawing tools" in groups: cursors, trend tools, Fibonacci and Gann, patterns, forecasting and measurement,
  shapes, annotation. A selected drawing gets a floating toolbar; drawings have templates, can be synced per layout or everywhere, and
  can be locked, hidden and listed in the object tree.
- **improvedbroccoli, first set:** horizontal line and ray, trend line, ray, vertical line, rectangle, parallel channel, Fibonacci
  retracement, text, and a measure.
  - Editing: select, move, delete, magnet, lock, hide, undo and redo.
  - Later: the object tree, drawing templates and favourites.
- **Where:** pure drawing models in time and price (their geometry, hit-testing and snapping), drawn by improvedbroccoli's own series
  primitives. It needs its own hit-testing and dragging anyway, so none of the official plugins is needed.
  - The core keeps the drawings per instrument, so every chart of that instrument shows them (TradingView's "sync everywhere") and the
    core can alert on them.
- **Size:** large. Most of the cost is the editing interaction, not the shapes.

### 4. The long and short position tools

**Not built** (decision 53, 2026-12-02): the owner trades on Kalshi's site, and the chart shows the account read-only. What follows is the
map as it stood before the cut.

- **TradingView:** the tool "shows the profit and loss (PnL) and estimates risk and closing account balance when the price reaches
  your profit target or stop loss levels". It shows the quantity, the target and the stop (as price, % or ticks) and the risk to reward,
  from inputs that include the account size, the risk, the leverage and the entry. An alert can cover its entry, stop and target.
- **improvedbroccoli:** the natural shape of the perps order from the chart.
  - **Drawn,** it shows the quantity, the margin, the liquidation price, and the profit or loss at the stop and at the target, after
    fees.
  - **Placed,** it becomes an entry with a Kalshi-held bracket, since no entry goes without a stop (decision 15).
  - **Its stop and target lines stay draggable,** each drag an exit-trigger update.
  - **Unverified, and settled first in the perps phase:** whether Kalshi accepts a perp's stop before its entry fills. The cross route
    takes an `anchor_order_id`; the isolated route names only the position. If it doesn't, there is a moment between the fill and the
    stop.
- **Where:** a pure intent module, as `ticket/chart-intent.ts` is for event orders: money path and guarded. **Size:** part of the perps
  money path phase, not a parity slice.

### 5. Chart trading

**Not built** (decision 53, 2026-12-02): nothing in the app places, moves or cancels an order; the owner trades on Kalshi's site. What
follows is the map as it stood before the cut (the events' chart trading it names as "already" went with the cut).

- **TradingView:**
  - "Order creation on the chart", "Effortless brackets management", "Future orders preview before execution" and "Orders modification
    by dragging them";
  - a DOM with click-to-order, drag, Flatten, Reverse and cancel-all;
  - confirmations that can be turned off.
- **improvedbroccoli, events (already):** click to order, drag to move, ✕ to cancel, Close, and One-click.
- **improvedbroccoli, perps** (the perps money path, not parity):
  - the same, plus the stop and target lines, and a trailing stop drawn where it stands now (the watermark less the trail);
  - the liquidation price, and the position's profit or loss;
  - the perp book as a ladder to click, TradingView's DOM;
  - "close every position" as its own command (decision 15);
  - no reverse, since the carried rule is never to flip a position.

### 6. Layouts, multi-chart and sync

- **TradingView:** "Up to 16 charts per screen", syncing "the symbol, interval, crosshair, and more" across them. Layouts are saved with
  Ctrl+S or autosave. Indicator templates hold the indicators, with the symbol and interval if asked.
- **improvedbroccoli:**
  - the chart-first window first (plan.md, goal 1);
  - then a grid of charts (1, 2, 4 and so on), with sync groups for the symbol, interval, crosshair and time;
  - named layouts and indicator templates, saved by the core. After the server phase they're saved on the box, so every client sees the
    same ones.
- **Where:** a pure layout model (the grid, the groups, and what each chart holds). The library draws one chart per instance, so
  crosshair and time sync go through each chart's events and setters *(the exact calls unverified)*.
- **Two rules in the way:**
  - the carried screen's "The layout is fixed ... no templates and no link groups" (Kenning's plan, [screen.md](screen.md), "The fit"),
    which these slices replace;
  - CLAUDE.md's "Customization stays global" (decision 2 below).
- **Size:** medium.

### 7. Compare and overlays

- **TradingView:** another symbol on the same percent scale, on a new scale, or in a new pane.
- **improvedbroccoli:** the same, on an overlay price scale in Percent mode or in its own pane. A spread between two perps comes later.
- **Size:** small to medium.

### 8. Alerts

- **TradingView:**
  - alerts on prices, indicators, strategies, drawings and watchlists, with "13 built-in conditions";
  - "The maximum lifetime of a standard alert is two months";
  - delivery in the app, as a toast, by email, by webhook or as a sound.
- **improvedbroccoli:**
  - alerts on prices, indicators and drawings, with TradingView's conditions (crossing, crossing up or down, greater or less than,
    entering or exiting a channel, and the rest);
  - evaluated by the core, so they fire without the window, and on the box while the owner is away (decision 16);
  - delivered in the app, as a Windows notification and as a sound.
  - Email and webhooks would send market data off the PC (the data boundary, CLAUDE.md), so they aren't built without the owner's
    decision.
- **Where:** the core's alert engine, and a pure module for the conditions. **Size:** medium.

### 9. Watchlist and screener

- **TradingView:** watchlists with columns, flags and sections; hotlists; screeners with filters, column sets and saved screens.
- **improvedbroccoli:**
  - favorites already exist (Kenning's decision 58), perps among them since 2026-12-03 (a star and a list, with no columns);
  - for perps, one unsigned read lists all 143 markets with their price, volume, open interest, leverage and funding settings, so a
    perps watchlist and a sortable screener are cheap.
- **Size:** small.

### 10. Replay

- **TradingView:** bar replay at "9 replay speeds", autoplay or step by step, and synchronized across charts.
- **improvedbroccoli:** a replay of the bars already loaded, later, with no simulated fills. Paper trading isn't planned.
- **Size:** medium.

### 11. The keyboard and the look

- **TradingView:** its shortcuts: `/` for indicators, Alt+H for a horizontal line, Alt+T for a trend line, Ctrl+Z to undo.
- **improvedbroccoli:** adds them to the carried keys as each slice lands. There is no global key (the kill switch's hotkey went with
  decision 53). The dark theme exists.

### 12. News

- **TradingView:** a News Flow and news alerts (KVoo's map of 2026-11-09, history; not re-read here).
- **improvedbroccoli** (decision 23, Later): each article's headline and its publisher's own summary line, from approved news feeds
  searched by the event's subject or the perp's underlying, listed for the instrument on screen and marked on the chart's time axis.
  No language model reads, summarises or judges it.

### Not built

- Pine Script and any scripting; strategies and backtesting.
- Any language model's analysis or summaries of the news (decision 23).
- Ideas, chats, publishing and shared links.
- Broker integration and orders of any kind (decision 53): improvedbroccoli reads Kalshi's data, and the owner trades on Kalshi's site.
- Email and webhook alerts (the data boundary).
- TradingView's cloud sync. The box gives one shared state within the owner's network.

## How the work splits

- **Pure modules, with unit tests against reference values:** chart types, indicators, drawings and layouts. The components only draw
  what they return (CLAUDE.md, "Logic stays out of the views").
- **No money path** (decision 53): the position tool's intent, chart trading and the stop and target drags aren't built.
- **New dependencies need the owner.** Indicator math and drawing primitives can be improvedbroccoli's own: the tests are needed either
  way, and the official plugins are new (first released 2026-09-16) and cover little of the drawing set.
- **The lesson.** KVoo built 22 slices of shell and never traded. Each slice here should be one the owner uses while trading on Kalshi's
  site with the chart beside it, in the order of what they use most.

## A suggested order for the parity slices (the owner's to set)

After the chart-first window:

1. **Indicators:** the frame and the first set, perps' own included.
2. **Drawing tools,** the first set, **with alerts** on prices, indicators and drawings.
3. **Chart types.**
4. **Layouts:** multi-chart, sync, saved layouts and indicator templates.
5. **Compare, and the perps watchlist and screener.**
6. **Later:** replay, the object tree, drawing templates and favourites.

## Decisions this map raises

Put to the owner on 2026-11-29. Decision 53 (2026-12-02) struck the order ones.

1. ~~**The perps order from the chart takes the shape of TradingView's long and short position tools** (entry, stop and target, drawn,
   then placed with a Kalshi-held bracket), in the perps money path phase.~~ Struck by decision 53: no order of any kind.
2. **What "Customization stays global" means for parity:** one global set of chart settings (colours, grid, crosshair, scale), while
   each chart's content (instrument, interval, indicators, drawings) is its own, and layouts and indicator templates are named sets of
   content. Per-chart settings dialogs and chart templates aren't built. *For indicators and detectors, decided by decision 55 (170b,
   2026-12-03): each tab's are its own, saved with the workspace. For drawings and alerts, decision 57 (177a, 2026-12-04): each
   instrument's, kept by the core.*
3. **The indicator math is one package, shared by the page and the core** (the detection's, "Detection" above). *Decision 55 (169a):
   one pure package, run by the page on every open tab in the detection phase; the core can run it later.*
4. **No new chart dependencies for now:** improvedbroccoli's own indicator math and drawing primitives, and none of the official plugins.
   *For the indicator math, decision 55 (172a): improvedbroccoli's own, tested against published worked examples.*
5. **The order of the parity slices,** as suggested above or otherwise. *Indicators first was decided on 2026-11-30 (decision 20), and
   the detection phase built most of them (decision 55). Decision 57 (175a, 2026-12-04): drawing tools with alerts first, then the
   rest of the indicators, chart types, layouts, and compare with the perps watchlist and screener; later replay, the object tree and
   drawing templates. Its 178a runs the alerts in the page, on every open tab, not in the core (section 8 above) for now.*
6. **Alerts off the PC** (email, webhook, phone): not built, unless the owner decides what may leave the network.
