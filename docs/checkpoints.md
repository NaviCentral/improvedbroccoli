# Checkpoints

improvedbroccoli's own checkpoints (CLAUDE.md, "Checkpoints to try by hand") come first, newest first, and in them a bare decision
number is improvedbroccoli's. fluffyfiesta's and Kenning's follow as history, under "fluffyfiesta's checkpoints (history)".

## improvedbroccoli's checkpoints

### 2026-12-05: parity slice 4's gate (step 5): layouts

**What changed:**
- **Slice 4's steps 1 to 4 are in:**
  - Duplicate tab, by a tab's right-click.
  - The grid of up to four tabs.
  - Crosshair and date range sync.
  - Saved layouts.
  - Indicator templates.

  Each step's checkpoint is below.
- **The batched review of steps 1 to 4** found these, now fixed:
  - **Undo across two tabs:** an undo in one tab of a perp brought back its list from before, without the other tab's drawings, and
    dropped their alerts. A change from the other tab now starts this tab's undo afresh.
  - **Grid cells moving:** closing or replacing a tab in a cell moved every chart after it one cell along. A freed cell is now filled in
    place.
  - **Crosshair on the wrong bar:**
    - A synced crosshair stuck to a chart's edge when its time was off screen.
    - It slid to the wrong bar when the chart scrolled.
  - **Smaller fixes:**
    - The save boxes' suggested name could quietly replace a saved layout or template. They now suggest a free name and say when a name
      replaces one.
    - Ctrl+W and Ctrl+Tab acted behind the Save layout box.
    - A template of only perp indicators emptied an event chart.
    - A failed read of a perp's drawings wasn't tried again.
- **Not fixed yet, waiting for you:**
  - **The grid, the sync switches, saved layouts and templates don't survive a restart** of the real app. The core hands the page a copy
    of the workspace without them, and the next save erases them. The browser tests use the fake core, which keeps them. The fix is
    one line in the core's workspace store, a guarded file, so it needs your approval.
  - **An alert on a perp open in two tabs fires once in each tab** when its trigger is once per bar or once per bar close: two sounds
    for one crossing. Only-once alerts fire once.

**To try (the gate, docs/plan.md, slice 4, step 5):**
1. `pnpm start`, open a perp at 1m, duplicate its tab twice, and set the copies to 5m and 1h. Pick **Three** in the layout menu: the
   three charts show at once.
2. Draw a horizontal line on one: it shows on the other two.
3. Tick **Crosshair** and **Date range** in the layout menu. Point at one chart: the others show a crosshair on the bar holding that
   time. Drag one back: the others show the same hours.
4. **Save layout…**, name it. Close two of the tabs, then open the layout from the menu: the three come back in their places.
5. Add an SMA and an RSI to one chart, **Templates → Save indicators as template…**, then apply it on another chart.
6. Until the store fix is in, the layout, the template and the grid are gone after a restart.

**Not done:**
- Symbol and interval sync, and the other later parts of layouts.

### 2026-12-05: parity slice 4, step 4 (second part), indicator templates

**What changed:**
- **A Templates menu sits beside the Indicators button** on every chart's top bar, a perp's and an event market's.
  - **Save indicators as template…** keeps the chart's indicators with their settings under a name. The name box suggests their short
    names, for example "SMA, RSI".
  - **Pick a template** and it replaces the chart's indicators, as TradingView's do. On an event market's chart, a perp-only indicator
    (funding rate, premium index) in the template is left out.
  - **Delete a template** asks first; charts keep their indicators.
- **Templates come back** after a restart.

**To try:**
1. `pnpm start`, open a perp, add an SMA and an RSI, set the SMA's length to 50.
2. **Templates → Save indicators as template…**, name it, Save.
3. Open another perp, add an EMA, then pick the template: the EMA goes, and the SMA 50 and the RSI appear.
4. Open an event market and pick the template there too.
5. **Templates → Delete a template**, then Delete: the template goes, and the charts keep their indicators.

**Not done:**
- The batched review of slice 4 and the slice's gate are next.

### 2026-12-05: parity slice 4, step 4 (first part), saved layouts

**What changed:**
- **The layout menu has a Saved layouts group.**
  - **Save layout…** asks for a name and keeps the tabs in view: the grid's shape and each tab's perp or market, interval, chart type
    and indicators. Detectors aren't kept; each tab's switches are its own.
  - **Each saved layout is listed;** pick one to open it. A tab already open on the same chart is used as it is, the rest open as new
    tabs, and the tabs you have open all stay. Opening a layout twice doesn't open anything twice.
  - **Delete a layout** asks first; its tabs stay open.
- **If the layout's new tabs don't fit** under the 10-tab cap, nothing opens and the note under the toolbar says how many fit.

**To try:**
1. `pnpm start`, open two perps, set one to 5m, and pick **Two, side by side**.
2. Layout menu, **Save layout…**, name it, Save. It appears in the menu.
3. Close both tabs, then pick the layout from the menu: both perps come back side by side, the 5m one still at 5m.
4. Pick it again: no new tabs open.
5. **Delete a layout** → its name → Delete: it leaves the menu, and the tabs stay.

**Not done:**
- Indicator templates are the second part of this step.

### 2026-12-05: parity slice 4, step 3, sync

**What changed:**
- **The layout menu has a Sync group** with two switches, both off to start:
  - **Crosshair:** point at one chart and every other chart in view shows a crosshair at the same time. On a chart at a longer
    interval it sits on the bar holding that time. On another perp it sits at that bar's close.
  - **Date range:** scroll or zoom one chart and the others show the same span of time. A 1h chart beside a 5m one shows the same hours
    in fewer, wider bars, and each reads older bars when it needs them.
- **The switches come back** after a restart.

**To try:**
1. `pnpm start`, open a perp at 5m, duplicate its tab and set the copy to 1h, then pick **Two, side by side** from the layout menu.
2. Move the pointer over one chart: the other shows no crosshair. Open the layout menu and tick **Crosshair**: now it does, on the bar
   holding the time.
3. Tick **Date range**, then drag the 5m chart back a few screens: the 1h chart shows the same hours.
4. Restart: both switches are still ticked.

**Not done:**
- A chart that fits itself (a new interval, a reload) takes the others' span only at the next scroll.
- Saved layouts and indicator templates are the next step.

### 2026-12-05: parity slice 4, step 2, the grid

**What changed:**
- **The layout menu** (the four-squares icon at the end of the tab strip) shows one tab, or two side by side, two stacked, three or
  four tabs at once.
- **Each cell shows an open tab.** A tab you open fills an empty cell; a tab you pick from the strip takes the place of the one
  outlined; a closed tab's cell takes the tab you viewed most recently.
- **Click in a cell** to make it the one outlined in blue: the keys and the side panel's sections are its.
- **The Account tab** shows on its own; pick another tab to get the grid back.
- **The grid comes back** after a restart.

**To try:**
1. `pnpm start`, open two perps, and pick **Two, side by side** from the layout menu: both charts show, the one in view outlined.
2. Click in the other chart: its outline turns blue, and the side panel's book and detections become its.
3. Duplicate a tab and set it to 1h, then pick **Three**: all three show.
4. Pick **Four**: the fourth cell says a tab opened shows there. Open another perp: it fills that cell, and the others stay put.
5. Restart: the same grid and tabs come back. Pick **One tab** to go back.

**Not done:**
- The crosshair and the scroll don't follow from one cell to another yet; that is the next step, sync.

### 2026-12-05: parity slice 4, step 1, one instrument in two tabs

**What changed:**
- **Right-click a tab for Duplicate tab** (and Close tab). The copy shows the same perp or market, interval, chart type and
  indicators, next to the original. Its detectors start off.
- **Each tab's label adds its interval** when two tabs show the same instrument, for example "… · 1m" and "… · 1h".
- **The two tabs share the drawings and alerts:** a line drawn in one is in the other at once.
- **A detector on Auto in both tabs at the same interval** would announce each hit twice, so its row says "on in another tab".

**To try:**
1. `pnpm start`, open a perp at 1m, right-click its tab, and pick **Duplicate tab**. Set the copy to 1h.
2. Draw a horizontal line in the 1h tab, then go back to the 1m tab: the line is there.
3. Turn a detector on Auto in the 1m tab, then set the copy to 1m too: its row says "on in another tab".
4. Restart: both tabs come back.

**Not done:**
- Showing the two tabs side by side is the next step, the grid.

### 2026-12-04: parity slice 3's gate (step 4): chart types; passed on 2026-12-05

**What changed:**
- **Slice 3's steps 1 to 3 are in:** the chart type select in each top bar, a perp's and an event market's, with TradingView's
  thirteen time-based types. Bars, candles, hollow candles, volume candles, line, line with markers, step line, area, HLC area,
  baseline, columns, high-low and Heikin Ashi. Each step's checkpoint is below.
- **The gate** (docs/plan.md, slice 3, step 4): you switch a perp's chart and an event market's through each type; you see the
  indicators, the detections and the drawings stay on the real bars; and a new tab starts with the type viewed last.
- **The batched review of steps 1 to 3** fixed one blocking problem. The type's series was drawn over your drawings, the detections'
  marks, the price lines and the indicators; Columns hid everything under each close. All of those now draw over it. Smaller fixes:
  - the HLC area breaks at a slot with no candle;
  - high-low's label shows the real close;
  - hollow candles and columns follow a change of colours at once.

**To try:**
1. `pnpm start`, open a perp at 1h, add SMA and RSI, draw a horizontal line, and turn a detector on with Show.
2. Go through the chart type select, all thirteen types. Each time:
   - the SMA, RSI, the line and the detection marks stay exactly where they were, drawn over the type;
   - the price axis's range stays the same.
3. On **Heikin Ashi**, turn the magnet on and draw near a candle. The line lands on the real bar's open, high, low or close, not the
   averaged candle's.
4. Open an event market: the same select, and it works the same in the NO view.
5. Pick **Area** on the perp, then open a new tab from the search: it starts on Area. Restart: each tab keeps its own type.

**Not done:**
- **The price-based types** (Renko, line break, Kagi, point & figure, range) come later (189a).
- **Heikin Ashi's label** on the price axis shows the averaged close, as TradingView's does by default. Its setting to show the real
  price there isn't built.
- **A hollow last candle's label** on the axis has no fill.

### 2026-12-04: the batched review of slice 3's steps 1 to 3

**What changed:**
- **The chart type no longer covers your drawings, indicators, marks or lines.** Before, Columns hid everything under each close.
- **The HLC area breaks at a gap** in the bars; high-low's label is the real close; hollow candles and columns follow a change of
  colours at once.

**To try:**
1. `pnpm start`, open a perp, draw a horizontal line, add SMA, pick **Columns**: the line and the SMA show over the columns.

**Not done:**
- The rest is the slice's gate, above.

### 2026-12-04: parity slice 3, step 3, the rest of the candle and bar families

**What changed:**
- **Four more chart types:**
  - **Hollow candles:** a candle that closed above its open is an outline; one that closed at or below it is filled. Each is green
    or red by the close before.
  - **Volume candles:** each candle as wide as its volume among the bars in view.
  - **High-low:** a body from each bar's high to its low.
  - **Heikin Ashi:** the averaged candles.
- **Heikin Ashi only changes the picture.** Indicators, detections, drawings' magnet and alerts still read the real bars.

**To try:**
1. `pnpm start`, open a perp at 1h, and pick each of the four.
2. On Heikin Ashi, add RSI and draw a horizontal line with the magnet on: RSI's values and the magnet's prices are the real bars', not
   the averaged candles'.

**Not done:**
- When the last candle is hollow, its price label on the axis has no fill.

### 2026-12-04: parity slice 3, step 2, the rest of the line family

**What changed:**
- **Three more chart types:**
  - **Line with markers:** the line with a dot at each close.
  - **Step line:** each close held flat until the next.
  - **HLC area:** a faint green band from the highs down to the closes, a faint red one from the closes down to the lows, and the
    closes as a blue line over them.

**To try:**
1. `pnpm start`, open a perp at 1h, and pick each of the three from the chart type select.
2. Zoom in on a few bars in HLC area: each bar's high, low and close are the band's edges and the line.

**Not done:**
- Hollow candles, volume candles, high-low and Heikin Ashi are the next step.

### 2026-12-04: parity slice 3, step 1, the chart type

**What changed:**
- **A chart type select** in each top bar, a perp's and an event market's: Bars, Candles, Line, Area, Baseline, Columns. The rest of
  TradingView's time-based types (hollow and volume candles, Heikin Ashi, high-low, line with markers, step line, HLC area) come next.
- **The type is the tab's,** as its interval is: kept through a restart, and a new tab starts with the type of the tab you viewed
  last.
- **Indicators, detections, drawings and alerts stay on the real bars** whatever the type, and so does the price axis's range.

**To try:**
1. `pnpm start`, open a perp, and pick **Line**: the closes as a blue line, the candles gone from view.
2. Try **Bars**, **Area**, **Baseline** (green above its middle level, red below) and **Columns**.
3. Draw a horizontal line and add RSI: both stay where they were when you change the type.
4. Open an event market: its top bar has the select too. Open a new tab: it starts with the type you picked last.

**Not done:**
- Hollow candles, volume candles, Heikin Ashi, high-low, line with markers, step line and HLC area are the slice's next steps.

### 2026-12-04: a 1m chart holds New York's day, so VWAP shows from the first view (your 188b)

**What changed:**
- **A 1m chart reads back to New York's midnight when it opens,** up to 1,440 bars, and still opens on the newest 400. So the day's
  VWAP is drawn at once; before, it showed only after scrolling back past midnight.
- **VWAP's day is New York's on a perp too** (your 187a): the decision log is corrected to say so.

**To try:**
1. `pnpm start`, open a perp at **1m** and add Volume Weighted Average Price: the line is there at once, for the whole day.
2. Scroll left to the day break: the line starts there, at that bar's typical price.

**Not done:**
- Nothing further for this slice: its gate passed.

### 2026-12-04: parity slice 2's gate (step 8): the rest of the indicators, with alerts on indicators; passed on 2026-12-04

**What changed:**
- **Slice 2's steps 1 to 7 are in:**
  - **Alerts on indicators:** the bell on an indicator's legend line. They run at the interval they were set at, whatever the chart
    shows.
  - **VWAP** with a pair of bands, from New York's midnight.
  - **Anchored VWAP,** a drawing.
  - **The perps' own:** Open Interest, the Funding Rate, the Premium Index (on 1m and 5m), and lines for the marks and the index.

  Each step's checkpoint is below.
- **The gate** (docs/plan.md, slice 2, step 8): you add each new indicator on a perp; you set an alert on an indicator at another
  interval than the chart's and see it fire; you place an anchored VWAP.
- **The batched review of steps 5 to 7** found nothing blocking. Its two fixes:
  - An alert on the funding rate or the premium index keeps getting values even with the indicator gone from the tab.
  - The premium index recovers after about an hour without a read.

**To try** (production; for alerts that fire within minutes, first try steps 1 to 6 on the simulated Kalshi's drill perps:
`$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, then **KXSYNBREAKPERP**):
1. `pnpm start`, and open a perp you follow at **5m**.
2. **The new indicators:** from Indicators, add Volume Weighted Average Price, Open Interest, Funding Rate and Premium Index.
   - VWAP is a blue line with a green band each side, over the price.
   - Open Interest, the Funding Rate and the Premium Index each get a pane below.
   - Each pane's legend gives its latest value: open interest in contracts, the two rates in percent ("0.0150").
3. **The lines:** press **Mark** and **Index** in the top bar. Two lines appear at the header's figures, labelled on the axis.
4. **An alert at another interval:**
   - Hover the SMA or RSI legend line (add RSI if you need it) and click its bell. The dialog reads "RSI 14 (5m)".
   - Choose Crossing, set the value a little above the latest, and leave Interrupt ticked. Click OK.
   - Switch the chart to **1h**. When 5m RSI crosses the value, you get a sound and an entry in the toolbar's alerts, and the Alerts
     section lists it ("RSI 14: RSI crossing … (5m)").
5. **Anchored VWAP:** click the anchor in the drawing tools, then a bar where a move began. A VWAP line starts there and follows the
   bars. Switch intervals: it stays anchored to that time.
6. **On an event market,** Indicators offers Open Interest, but not the Funding Rate or the Premium Index.

**Not done:**
- **VWAP on a 1m chart** showed the day only once the chart held it back to New York's midnight (since your 188b, the chart reads the
  day when it opens: the entry above).
- **VWAP has one pair of bands,** where TradingView has three. It has no week or month anchor.
- **The Premium Index** is drawn on 1m and 5m only, over 6 hours.
- **The lines for the marks and the index** are where they are now; Kalshi keeps no history of them.
- **No alert on an anchored VWAP yet.**

### 2026-12-04: the batched review of slice 2's steps 5 to 7

**What changed:**
- **An alert on the Funding Rate or the Premium Index stays live** after the indicator leaves the tab, or when the chart moves off
  1m and 5m. The chart now reads their values for the alert too.
- **The Premium Index recovers after an hour away.** A tab hidden for about 59 minutes used to ask for just over an hour, which the
  core refuses; now it reads the six hours again.

**To try:**
1. `pnpm start`, open a perp at 1m, add Funding Rate, and set an alert on it (the bell on its legend line).
2. Remove the indicator: the alert stays in the Alerts section and still fires when the next funding crosses its value.

**Not done:**
- The rest is the slice's gate, above.

### 2026-12-04: parity slice 2, step 7, the marks and the index as lines

**What changed:**
- **Three chips in a perp's top bar, Mark, Liq. and Index,** each draw a horizontal line at the current settlement mark, liquidation
  mark or index, labelled on the price axis. They move with the market's read, every 5 seconds.
- They're one choice for every perp chart, off to start, and the app remembers them.

**To try:**
1. `pnpm start`, open a perp, press **Mark** and **Index**: two lines at the header's Mark and Index figures, labelled on the axis.
2. Wait: they follow the header's figures as they change.
3. Open another perp: the same lines are on. Restart: still on.

**Not done:**
- No history of the marks or the index: Kalshi serves them only as they are now.

### 2026-12-04: parity slice 2, step 6, the premium index

**What changed:**
- **Premium Index** is in Indicators on a perp's chart. It's a line in a pane of its own: Kalshi's premium index, which the funding
  rate is made from, in percent with four decimals, for each bar's last minute.
- **It's drawn on 1m and 5m, over the last 6 hours.** Kalshi serves it a second at a time, at most an hour per read, so longer charts
  would need hundreds of reads.

**To try:**
1. `pnpm start`, open a perp at 1m, and add **Premium Index**. A pane fills with the last 6 hours, and the line moves on with the
   bars.
2. Switch to 5m: the same 6 hours, a point every 5 minutes. Switch to 1h: its pane is empty.

**Not done:**
- Nothing on 15m and longer, and nothing older than 6 hours.

### 2026-12-04: parity slice 2, step 5, the funding rate

**What changed:**
- **Funding Rate** is in Indicators on a perp's chart (not on an event market's). It's a line in a pane of its own: the rate of each
  8-hourly funding in percent, held until the next, with four decimals ("0.0150").
- It takes alerts like the other indicators, for example the funding rate crossing 0.

**To try:**
1. `pnpm start`, open a perp at 1h, and add **Funding Rate** from Indicators. A pane opens with a stepped line; the legend gives the
   rate now in effect, which is the last one paid.
2. Scroll back a few days: earlier fundings fill in as the chart reads them.
3. Open an event market's Indicators: Funding Rate isn't offered there.

**Not done:**
- The header's estimate of the next funding isn't drawn at the pane's end.

### 2026-12-04: the batched review of slice 2's steps 1 to 4

**What changed:**
- **VWAP never shows a day it only partly holds.** On a 1m chart, the first 400 bars are under 7 hours, so the day's VWAP used to
  start at the first bar loaded, which is wrong. Now that day is blank until the chart holds it back to New York's midnight: scroll
  back past midnight and it appears. 5m and longer charts hold more than a day, so they're unchanged.
- **An alert on a 1m VWAP reads the whole day itself,** back to midnight, so it fires on the real session VWAP.
- **Switching the chart's interval no longer risks a false indicator alert.** The alert starts afresh on its new source of bars.

**To try:**
1. `pnpm start`, open a perp at **1m**, add Volume Weighted Average Price. If it's more than about 7 hours past New York's midnight,
   the day's line isn't drawn yet. Scroll left past the day break: once the chart has read back that far, the line appears for the
   whole day.
2. Switch to 5m: the line is there at once.

**Not done:**
- The 1m chart doesn't read back to midnight by itself: doing that changed every 1m chart's first view, so it's left as a choice for
  you.

### 2026-12-04: parity slice 2, step 4, open interest

**What changed:**
- **Open Interest** is in Indicators. It's a line in a pane of its own: each bar's open interest at its close, in contracts. It works
  on perps and on event markets.
- It takes alerts like the other indicators, for example open interest crossing a level you set.

**To try:**
1. `pnpm start`, open a perp at 1h, and add **Open Interest** from Indicators. A pane opens below the price; its legend gives the
   last bar's figure, the same as the header's "Open interest".
2. Click its legend's bell, set Crossing a value a little above the latest, and click OK. It fires when open interest rises through it.

**Not done:**
- The legend writes it with two decimals and no thousands separators ("5399.00").

### 2026-12-04: parity slice 2, step 3, anchored VWAP

**What changed:**
- **Anchored VWAP** is a drawing tool: the anchor icon in the column, after the Fibonacci retracement. Click a bar and a VWAP line
  starts there: each bar's typical price, weighted by its volume, since that bar.
- **It belongs to the instrument,** like your other drawings. It shows at every interval, starting in the bar that holds its time.
  Drag its handle, at the line's start, to move where it starts.

**To try:**
1. `pnpm start`, open a perp at 5m.
2. Click the anchor in the drawing tools, then click the bar where a move began: the line starts there and follows the bars.
3. Switch to 1h: the line starts in the hour holding that bar. Switch back.
4. Select the line, drag its handle to an earlier bar: it starts there now. Ctrl+Z puts it back.

**Not done:**
- No alert on an anchored VWAP yet.
- If its start is older than the bars the chart has loaded, it's drawn once you scroll back that far.

### 2026-12-04: parity slice 2, step 2, VWAP with its bands

**What changed:**
- **Volume Weighted Average Price** is in Indicators. It's drawn over the price: each bar's typical price ((high + low + close) / 3),
  weighted by its volume, from the start of the day.
- **The day is New York's,** midnight to midnight, on a perp as on an event market. Kalshi's perp daily candles turn over at New
  York's midnight too, 05:00 UTC in winter, not at 00:00 UTC as I told you for 182a.
- **One pair of bands,** one volume-weighted deviation each side to start. Set the multiplier in its settings; 0 removes them.
  TradingView offers three pairs; its help page doesn't say at what multipliers.
- **VWAP takes alerts** as the other indicators do: the bell on its legend line. For example, the price crossing the VWAP, or entering
  between its bands.

**To try:**
1. `pnpm start`, open a perp at 5m, and add **Volume Weighted Average Price** from Indicators. The legend reads "VWAP 1": a blue line
   with a green band each side.
2. Scroll back to the last day break, the chart's line at New York's midnight: the VWAP starts afresh there, at that bar's typical
   price, and its bands start together.
3. Open its settings and set the multiplier to 2: the bands widen. Set it to 0: they go.

**Not done:**
- No week or month anchor, and no "hide on 1D or above".
- One pair of bands, where TradingView has three.

### 2026-12-04: parity slice 2, step 1, alerts on indicators

**What changed:**
- **A bell on each indicator's legend line** sets an alert on it. Hover the line to see its buttons.
- **What you can alert on:**
  - The price or one of the indicator's lines, crossing (up, down or either), greater than or less than a value, the price, or
    another of its lines. For example: the price crossing an SMA, RSI crossing up 70, or MACD crossing its signal.
  - With two lines or more, the price entering or exiting the area between two of them, such as Bollinger's bands.
- **The alert keeps the interval it was set at.** One set on 1m RSI still runs on 1m bars when the chart shows 1h or the tab is
  hidden. It's listed in the Alerts section with the drawings' alerts, for example "RSI 14: RSI crossing up 70 (1m)", to edit or
  remove.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and open **KXSYNBREAKPERP** at **1m**.
2. Add **Moving Average Simple** from Indicators. Hover its legend line ("SMA 9") and click the bell. The dialog reads "SMA 9 (1m)",
   with Price crossing MA. Choose **Once per bar**, leave Interrupt ticked, and click OK.
3. Switch the chart to **15m**. When the 1m price crosses its 9-bar average, the alert fires: a sound and an entry in the toolbar's
   alerts.
4. Add **Relative Strength Index**, click the bell on its line: RSI crossing its latest value. Set the value a little above, and
   click OK. It fires when RSI rises through it.

**Not done:**
- VWAP, anchored VWAP and the perps' own series are the slice's next steps.
- On an event market, an alert at another interval than the chart's reads only the REST bars, so a bar still forming may reach it
  late.

### 2026-12-04: an alert on a trend line follows it past its end (your choice at slice 1's gate)

**What changed:**
- **An alert on a trend line, a ray drawn back in time or a parallel channel follows the line on to the right past its last point.**
  So a line drawn through two past lows alerts when the price breaks it later. Before, such an alert said "can't fire". A rectangle's
  alert still holds only within its span, and says "can't fire" once the span has passed.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and open **KXSYNBREAKPERP** at 1m.
2. Draw a trend line through two recent bars, both clicks left of the last bar, just under the price. Select it and click the bell:
   the dialog has no "can't fire" note. Choose **Crossing down**, and click OK.
3. When the price falls through the line's continuation: a sound and an entry in the toolbar's alerts.

**Not done:**
- The line drawn on the chart still stops at its second point; only the alert reads past it. TradingView's "extend" setting comes with
  drawing settings, later.

### 2026-12-04: parity slice 1's gate (step 6): drawing tools, with alerts; passed on 2026-12-04

**What changed:**
- **Slice 1's steps 1 to 5 are in:**
  - **Drawings:** the tools' column down the chart's left edge: the trend line, the ray, the horizontal line and ray, the vertical
    line, the parallel channel, the Fibonacci retracement, the rectangle, text and the measure.
  - **Editing:** select, drag, Delete, Ctrl+Z and Ctrl+Y.
  - **Magnet, lock and hide.**
  - **Alerts** on a drawing or on a price.

  Each step's checkpoint is below. A drawing and its alerts belong to the instrument, so they show on every tab and at every
  interval showing it, and the app keeps them across restarts.
- **The gate** (docs/plan.md, slice 1, step 6): you draw on a perp's chart and see each drawing at every interval and after a
  restart; you edit it; you set an alert on it and one on a price, and see each fire.
- **The batched review of steps 4 and 5** made one blocking fix: an alert set on an event market's NO view now fires the way it
  says. Its entry is below.
- **From your first run** (2026-12-04: the line's alert fired with no sound or flash): the alert had been set quiet, the dialog's
  start, so it went only to the toolbar's alerts. **Interrupt now starts ticked**: an alert you set is one you want to hear. Untick it
  for a quiet one. The flash shows only while the window isn't in front; the sound plays either way (unless Settings turns alert
  sounds off). The Alerts section's rows now wrap their words above the trigger, instead of cutting them off, and a line's price reads
  as the axis shows it (133.97, not 133.9674).

**To try** (production; for alerts that fire within minutes, first try steps 1 to 9 on the simulated Kalshi's drill perps:
`$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, then **KXSYNBREAKPERP** at 1m):
1. `pnpm start`, and open a perp you follow at **1m**.
2. **Draw** from the column:
   - a horizontal line (**Alt+H**, one click);
   - a trend line (**Alt+T**, two clicks), with its second click right of the last bar;
   - a rectangle around the last few bars;
   - a parallel channel (three clicks);
   - a Fibonacci retracement (**Alt+F**);
   - a text (**T**: click, type, Enter).

   Each draws where you clicked, and the tool goes back to the cursor.
3. **Every interval:** switch to 5m, 15m, 1h and 1d, then back to 1m. Each drawing stays at the same times and prices; a short
   drawing may be tiny on 1d.
4. **After a restart:** close the window, `pnpm start` again, and open the same perp. The drawings are all there.
5. **Edit:**
   - Click the trend line to select it: its handles show.
   - Drag it, then drag one of its ends.
   - Press **Delete**: it goes. **Ctrl+Z** brings it back; **Ctrl+Y** removes it again; **Ctrl+Z** once more.
6. **An alert on a drawing:**
   - Select the horizontal line and drag it to just above the last price.
   - Click the **bell**: the dialog names the line. Choose **Crossing** and **Once per bar**, leave **Interrupt** ticked, and click
     OK.
   - The side panel's **Alerts** section lists it.
7. **An alert on a price:**
   - Press **Escape** so nothing is selected, then click the **bell**: the price starts at the last close.
   - Set it a little below that, and choose **Crossing down** and **Only once**. Untick **Interrupt** (quiet), and click OK.
8. **Each fires:**
   - When the price crosses the line: a sound and an entry in the toolbar's alerts, and a taskbar flash if another window is in
     front. It can fire again in a later bar.
   - When the price falls through the price alert: an entry in the toolbar's alerts. Its row in the Alerts section then reads
     "fired: stopped".
9. **On a hidden tab:** set another alert near the price, open another perp in a new tab (a middle-click in the search), and wait.
   The alert still fires, and the first tab is marked.

**Not done:**
- **The popped-out side panel has no Alerts section.** The list is the chart's; the alerts still run in the main window.
- **An undo brings back a drawing without its alerts.**
- **An alert on a rectangle whose span has passed can't fire.** The dialog and the list say so. (Trend lines, rays drawn back and
  channels follow their line on to the right since your choice at the gate, the entry above.)
- **The Fibonacci levels are the classic seven.** TradingView's help names no default set (unverified).
- **A text's words are typed in a dialog,** not on the chart.
- **Alerts run only while the app runs,** with a tab showing their instrument. There is no expiry and no message of your own.
- **One tab shows an instrument.** Two charts of one instrument (the layouts slice) will need their lists kept in step.

### 2026-12-04: the batched review of slice 1's steps 4 and 5

**What changed:**
- **An alert set on an event market's NO view fires the way it says.** Before, the price was turned over to YES terms but the
  direction wasn't: "Crossing up" set while viewing NO fired when NO fell. Now it fires when NO rises. The list says "Crossing up" in
  the NO view and "Crossing down" at the turned-over price in the YES view. Perps have no NO view and weren't affected.
- **Hiding the drawings lets go of the selection on every chart,** so Delete or the lock can't act on a drawing you can't see.
- **An alert on an ended drawing says "can't fire",** in the dialog and the list. That is a trend line, a ray drawn back, a
  rectangle or a channel whose span ends before the latest bar. Such an alert doesn't keep a hidden tab reading.
- **An edited once-per-bar alert can fire again in the same bar.**
- **Remove in the Alerts section no longer undoes a stop just made.**

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, open an event market and switch its chart to **NO**.
2. Click the bell with nothing selected and set the price a cent above NO's last price. Choose **Crossing up**, **Once per bar**,
   and click OK. The list says "Crossing up Price …".
3. Switch the chart to YES: the same alert reads "Crossing down" at 100 less the price. Switch back to NO.
4. When NO rises through it, it fires.
5. Draw a trend line on past bars (both clicks left of the last bar), select it and click the bell. The dialog says it ends before
   the latest bar, and an alert on it can't fire.

**Not done:**
- The rest is the slice's gate, above.

### 2026-12-04: parity slice 1, step 5, alerts on drawings and prices (the slice's last step)

**What changed:**
- **The bell** in the drawing tools sets an alert. With a line, a ray, a channel or a rectangle selected, the alert is on that
  drawing; with nothing selected, it's on a price, starting at the last close.
- **Conditions:** on a price or a line, crossing, crossing up, crossing down, greater than or less than; on a channel or a rectangle,
  entering or exiting. **Triggers:** only once, once per bar, or once per bar close (TradingView's). Tick **Interrupt** for a sound
  and a taskbar flash; otherwise it's quiet.
- **The Alerts section** in the side panel lists the chart's alerts, each with Edit and Remove. An only-once alert that has fired
  shows "fired: stopped".
- **A fired alert** appears in the toolbar's alerts, marked on its tab. A hidden tab keeps reading while it has an alert that can
  still fire. The app keeps the alerts with the drawings.

**To try:**
1. `pnpm start` (the synthetic Kalshi is easiest: `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`), open a perp at 1m.
2. Click the bell with nothing selected, set the price a little above the last close, keep Crossing and Only once, tick Interrupt,
   OK. The Alerts section lists it.
3. When the price crosses it: a sound, a flash, an entry in the toolbar's alerts, and "fired: stopped" in the list.
4. Draw a rectangle around the recent bars, select it, click the bell: choose Exiting, Once per bar close. It fires at the close of
   the first bar outside it.
5. Switch to another tab and wait: an alert on the hidden tab still fires.

**Not done:**
- Alerts run while the app runs and a tab shows their instrument (decision 57, 178a); with the app closed they don't. The server
  phase can move them to the box.
- No expiry, and no message of your own, as TradingView's alerts have.
- The popped-out side panel has no Alerts section: the list is in the docked panel only (the alerts still run while popped out).

### 2026-12-04: parity slice 1, step 4, magnet, lock and hide

**What changed:**
- **The magnet** (at the foot of the tools' column): while it's on, each point you place, or each end you drag, lands on the nearest
  open, high, low or close of its bar. A drawing dragged whole keeps its shape.
- **Lock:** select a drawing and click the lock. It can't be moved or its words changed until unlocked; it can still be removed.
- **Hide:** the eye, or **Ctrl+Alt+H**, hides all drawings on every chart, and shows them again. Picking a drawing tool shows them too.
- The magnet and hide are one switch each for all charts, and the app remembers them.

**To try:**
1. `pnpm start`, open a perp at 1m.
2. Click the magnet, then Alt+H and click near a candle's top: the line sits exactly on its high.
3. Select the line, click the lock, try to drag it: it stays. Click the lock again: it moves.
4. Press **Ctrl+Alt+H**: the drawings go, on every chart. Press it again: they're back.

**Not done:**
- Alerts on drawings and prices are step 5, the slice's last.

### 2026-12-04: the batched review of slice 1's steps 1 to 3

**What changed:**
- **A text's dialog closes when the chart's market changes,** and its words go only to the market it was opened on. Before, with
  the side panel popped out, picking another outcome while the dialog was open could put the words on the other market's drawing.
- **The dashed line of a drawing under way, and the measure's box, stay on the price pane:** moving over an indicator's pane below no
  longer makes them jump.
- **A click to select a drawing no longer nudges it:** a drag starts once the pointer has moved 5 px.
- **The chart always scrolls again after a drag,** however the drag ends.

**To try:**
1. `pnpm start`, open a perp, add RSI from Indicators.
2. Press Alt+T, click once on the price, then move the pointer down over the RSI pane: the dashed line stops following there rather
   than jumping to a wrong price.
3. Click a drawing to select it, without moving: it stays exactly where it was (Ctrl+Z has nothing to undo).

**Not done:**
- Magnet, lock and hide are step 4, next.

### 2026-12-04: parity slice 1, step 3 done, text and the measure

**What changed:**
- **Text** (the T in the column): click where it goes, type its words in the box that opens, and press Enter or OK. Double-click a
  text to change its words; Ctrl+Z gives the old words back.
- **The measure** (the ruler in the column): click two points. A box between them shows the price change and its percent, and the
  bars and time between, green for a rise and red for a fall. It isn't kept: the next click, Escape or another tool clears it.

**To try:**
1. `pnpm start`, open a perp.
2. Click the T, click on the chart, type "Support", press Enter: the word sits there.
3. Double-click the word, change it to "Resistance", press Enter. Ctrl+Z: "Support" again.
4. Click the ruler, click a low then a high: the box shows the rise, its percent, the bars and the time. Click anywhere: it goes.

**Not done:**
- Magnet, lock and hide are step 4; alerts step 5.
- No settings yet: a text's size and colour are fixed.

### 2026-12-04: parity slice 1, step 3 (but text and the measure), the rest of the first drawing tools

**What changed:**
- **Six more tools in the column:** the ray, the horizontal ray (Alt+J), the vertical line (Alt+V), the parallel channel, the
  Fibonacci retracement (Alt+F) and the rectangle. The keys are TradingView's.
- **A ray** starts at its first click and runs through the second to the chart's edge. **A horizontal ray** runs right from its
  click, with its price on the axis. **A vertical line** marks a time.
- **A parallel channel takes three clicks:** the base line's two ends, then a point the parallel line goes through. Its middle is
  dashed and its inside lightly filled.
- **A Fibonacci retracement:** the first click is level 1, the second level 0. It shows the classic levels (0, 0.236, 0.382, 0.5,
  0.618, 0.786, 1), each with its price. TradingView's help doesn't say which levels it shows by default, so its set may differ.
- **A rectangle:** two opposite corners. Its inside is lightly filled, and a click inside selects it.
- All of them select, drag (whole, or by an end), delete and undo like the first two.

**To try:**
1. `pnpm start`, open a perp at 1m or 5m.
2. Draw one of each from the column: ray (two clicks), Alt+J, Alt+V, the channel (three clicks), Alt+F (from a low to a high),
   the rectangle (two clicks).
3. Click inside the rectangle: it's selected; drag it. Drag the channel's third handle up: the channel widens.
4. Switch interval and restart: everything is where you left it.

**Not done:**
- Text and the measure come next (the rest of step 3).
- No settings yet: the Fibonacci levels, colours and line styles are fixed.

### 2026-12-04: parity slice 1, step 2, editing the drawings

**What changed:**
- **With the cursor in hand, a drawing can be taken:** the pointer over it turns into a move cursor, and a click selects it. Its
  handles show: a square at each end of a trend line, one on a horizontal line.
- **A drag moves it:** by its line, the whole drawing; by a trend line's end, just that end. The chart doesn't scroll while you drag
  a drawing. Letting go saves it.
- **Delete** (or Backspace, or the bin at the foot of the tools) removes the drawing selected.
- **Ctrl+Z undoes** the last change to the instrument's drawings (added, moved or removed), **Ctrl+Y** (or Ctrl+Shift+Z) redoes it.
- A click off any drawing, or Escape, lets the selection go.

**To try:**
1. `pnpm start`, open a perp, and draw a horizontal line and a trend line (Alt+H, Alt+T).
2. Hover the trend line: the pointer becomes a move cursor. Click it: squares at both ends.
3. Drag the line: it moves whole, and the chart stays still. Drag one end: only that end moves.
4. Press **Ctrl+Z**: the end goes back. **Ctrl+Y**: it moves again.
5. Press **Delete**: the trend line goes. **Ctrl+Z** brings it back.
6. Restart the app: the drawings are as you left them.

**Not done:**
- Undo covers only the changes since the chart started showing the instrument; a restart starts afresh.
- The rest of the first set (rays, the vertical line, the rectangle, the channel, Fibonacci, text, the measure) is step 3.

### 2026-12-04: parity slice 1, step 1, the first drawing tools

**What changed:**
- **A column of drawing tools down each chart's left edge:** Cursor, Horizontal line (Alt+H) and Trend line (Alt+T), TradingView's
  keys.
  - A horizontal line takes one click; a trend line takes two, shown dashed from the first click to the pointer until the second.
  - Then the tool goes back to the cursor. Escape, or clicking the tool again, gives it up.
  - A drag that scrolls the chart draws nothing.
- **A drawing belongs to its instrument** (decision 57): it shows at every interval and on whichever tab shows that perp or market,
  and the app keeps it across restarts, in a file of its own (`drawings.json`).
- **On an event market,** a drawing is kept in the YES view's terms; in the NO view it shows at 100 less the price.
- **A horizontal line shows its price on the price axis,** as TradingView's does.
- **If the drawings file is ever damaged or goes missing,** the app reads its backup (up to an hour old) and the chart's corner says
  "drawings from a backup: the latest may be missing", until the next drawing is saved.

**To try:**
1. `pnpm start` (with or without the synthetic Kalshi).
2. Open a perp, KXBTCPERP for one: the column of three buttons is at the chart's left.
3. Press **Alt+H** (or click the second button) and click on the chart: a line across it at that price, with the price on the right
   axis. The tool goes back to the cursor.
4. Press **Alt+T** and click two points: a trend line between them, dashed until the second click.
5. Switch the interval (1m to 1h, say): the lines stay at the same prices and times.
6. Quit and start again: the drawings are back. Another perp has none of them.
7. On an event market, draw a horizontal line in the YES view, then switch to NO: it sits at 100 less the price.

**Not done:**
- **A drawing can't be selected, moved or deleted yet;** that is step 2, next. Until then each drawing stays.
- The rest of the first set (rays, the vertical line, the rectangle, the channel, Fibonacci, text, the measure) is step 3; magnet,
  lock and hide step 4; alerts step 5.

### 2026-12-03: the detection phase's gate (step 9), passed on 2026-12-04

**What changed:**
- **The detection phase's steps 0 to 8 are in:** six indicators (SMA, EMA, Bollinger Bands, RSI, MACD, ATR) and fifteen detectors
  in six families: candlestick patterns; swing structure; support and resistance; trendlines and channels; divergences; squeezes
  and breakouts. Each step's checkpoint is below.
- **The gate** (docs/plan.md, the phases' table): you turn a detector on and see its hits marked as new bars arrive; you pick one by
  hand and see every hit in view; and the two agree. Then the same on a real perp.
- **Each tab's switches are its own** (your report, 2026-12-03, that they were shared): a new tab, or one a pick from search replaces,
  starts with every Auto, Alert and Show off. Before, it took the switches of the tab viewed last, so opening the drills one after
  another piled each one's switches onto the next. It still takes that tab's indicators.
- **A new tab starts at the interval of the tab viewed last** (your choice, 2026-12-03), as a tab a pick replaces already did: set
  1m once and the next tabs open at 1m. Before, every new tab opened at 15m, and on 15m the 1-minute drills announce nothing for many
  minutes.
- **The batched review of steps 7 and 8** found no blocking defect. It added tests: a pivot's 5 bars on each side, and RSI's 14 bars,
  each pinned by a case that turns over if the number changes. It corrected three comments in step 8's tests and recording.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and note the time the window opens.
2. Open the four drill perps, each in its own tab at **1m** (set it on the first; the others open at it): **KXSYNPATTERNPERP**,
   **KXSYNSWINGPERP**, **KXSYNDIVPERP** and **KXSYNBREAKPERP** (each new tab's switches all off). On each, turn **Auto** on (not Show) for its family's detectors: Candlestick patterns; Swing structure, Support
   and resistance, and Trendlines and channels; Divergences; Squeezes and breakouts.
3. **Automatic:** leave them about 50 minutes, on any tab. Hits are announced as their bars close, each a line in the Detections
   section and a quiet alert, its mark on its chart. The first come about 7 minutes after the start: Bullish Engulfing and Equal High;
   Rising Trendline Break and Channel Breakdown; RSI and MACD Bearish Divergence; Squeeze. Then the times in each step's checkpoint
   below.
4. **By hand:** on each tab, turn **Show** on for the same detectors. Every hit in the chart's bars is marked, the past loops' too.
5. **The two agree:** every mark Auto put there is among Show's, at the same bar, and every Show mark since step 2's time was
   announced. Nothing Auto announced moves or goes when Show comes on.
6. **In production:** quit, start without the variable (`Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC; pnpm start`, or the packaged
   app), open a perp you follow at 1m or 5m, and turn **Show** and **Auto** on for a few detectors. The history's hits are marked at
   once; new ones are announced as their bars close (real data, so on no schedule).

**Not done:**
- Detection runs on the chart's own interval only; a detector can't watch another timeframe than the one shown.
- Detectors take their defaults (TradingView's, or improvedbroccoli's where TradingView has none); unlike the indicators, they have
  no settings yet.
- Scrolling back loads older bars, and that can move a squeeze's or a level's marks near where the chart's bars began: what is
  waiting depends on the first bar held, until the next break or swing. A hit announced live stays as it was announced. For step 5,
  don't scroll back first.

### 2026-12-03: detection step 8, volatility squeezes and range breakouts

**What changed:**
- **Two new detectors under a new family, Squeezes and breakouts:**
  - **Bollinger squeeze:** a **Squeeze** (SQ, a dot over the bar) begins when the Bollinger bands are at their narrowest of the last
    125 bars. Its break is the first close outside a band after it: a **Squeeze Breakout** (SBO, up arrow) or a **Squeeze Breakdown**
    (SBD, down arrow). A squeeze waits for its break, and breaks once.
  - **Range breakout:** while ADX is under 18 (no trend), a close crossing over the highest high of the 20 bars before is a **Range
    Breakout** (RBO); under their lowest low, a **Range Breakdown** (RBD).
- **Where the rules come from:**
  - The squeeze is Bollinger's own, as StockCharts ChartSchool describes it, with the 125 bars of TradingView's built-in Bollinger
    BandWidth.
  - The range breakout is TradingView's built-in strategy "Rob Booker – ADX breakout", at its defaults. Its ADX is TradingView's,
    checked against ChartSchool's worked spreadsheet.
- **With Show on, each range break draws its box:** its top (red) and bottom (green) from the box's first bar to the break.
- **A new simulated perp, KXSYNBREAKPERP,** loops a 192-minute drill: a squeeze broken upward with a range breakout, then one broken
  downward with a range breakdown, every loop.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and note the time the window opens.
2. Search `SYNBREAK`, open **KXSYNBREAKPERP**, set **1m**, and turn **Show** and **Auto** on for **Bollinger squeeze** and **Range
   breakout**. The past loop's squeezes and breaks are marked, and each range break's box is drawn.
3. About 7 minutes after the start, **Squeeze** is announced: a dot over the bar, as the price settles into a zigzag.
4. Then, about these many minutes after the start: Squeeze Breakout and Range Breakout 46; Squeeze 96; Squeeze Breakdown and Range
   Breakdown 136; then the loop again (199).
5. Optional: add **Bollinger Bands** from Indicators. At each squeeze the bands are at their narrowest, and at each break the close
   is outside them.

**Not done:**
- BandWidth and ADX aren't in Indicators; the detectors work them out for themselves.
- The squeeze of Bollinger bands inside Keltner channels (TTM's) isn't found; this is Bollinger's own.
- A squeeze waits for its break however long that takes.
- No squeeze is found in a chart's first 143 bars: BandWidth needs 125 values to compare.

### 2026-12-03: detection step 7, divergences

**What changed:**
- **Two new detectors under a new family, Divergences: RSI divergence and MACD divergence.**
  - A **bullish divergence** is a lower low in price while the oscillator makes a higher low. A **bearish divergence** is a higher
    high in price while the oscillator makes a lower high.
  - Labels: RD for RSI, MD for MACD. A bullish one is an up arrow under the bar, a bearish one a down arrow over it.
  - The oscillator's turns are its pivots, 5 bars either side. Each turn is compared with the one just before it on its side, if that
    one is no more than 61 bars back. The divergence is marked at the later turn and announced 5 bars after it.
- **Where the rules come from:**
  - TradingView's built-in RSI Divergence Indicator, its source read today, at its defaults: regular divergences only.
  - TradingView's MACD has no divergences. The MACD detector applies the same rules to the MACD line (12, 26): improvedbroccoli's
    own choice.
- **With Show on, each divergence draws a line on the candles:** from the earlier turn's low to the later's (green), or high to high
  (red).
- **A new simulated perp, KXSYNDIVPERP,** loops a 136-minute drill: a bearish and a bullish divergence with each oscillator, every loop.
- **The batched review of steps 5 and 6** (3509ea2) found no blocking defect.
  - It fixed a rounding case: a trendline could be thrown away when the bar at its second swing closed exactly on the line.
  - KXSYNSWINGPERP's loop now starts a bar earlier, so its first patterns come about 7 minutes after the start, as written. Its later
    times are a minute later than first written; the checkpoints below are corrected.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and note the time the window opens.
2. Search `SYNDIV`, open **KXSYNDIVPERP**, set **1m**, and turn **Show** and **Auto** on for **RSI divergence** and **MACD
   divergence**. The past loops' divergences are marked, each with a line joining its two lows or its two highs.
3. About 7 minutes after the start, **RSI Bearish Divergence** is announced, and a minute later **MACD Bearish Divergence**. Their
   marks are 5 bars back, on the second top, and red lines join the two tops.
4. Then, about these many minutes after the start: RSI Bullish Divergence 51, MACD Bullish Divergence 52; then the loop again
   (143 and 144).
5. Optional: add **RSI** from Indicators. Under the bullish divergence's lower low, the RSI's low is higher than the one before.

**Not done:**
- Hidden divergences (a higher low in price with a lower one in the oscillator, and the reverse). TradingView's are off by default.
- The line is drawn on the candles, not in the RSI or MACD pane.
- Two marks on neighbouring bars (here RSI's and MACD's bearish ones) overlap until the chart is zoomed in.

### 2026-12-03: detection step 6, trendlines and channels

**What changed:**
- **Two new detectors under a new family, Trendlines and channels:**
  - **Trendlines:**
    - A falling line through the latest two swing highs when the later one is lower; a rising line through the latest two swing
      lows when the later one is higher.
    - A line counts only if no close crossed it before its second swing was confirmed. It stops counting when the next swing on its
      side is confirmed, or once it has run twice the distance between its two swings.
    - Its break is **three closes in a row** beyond it: a **Falling Trendline Break** (FTB, up arrow) or a **Rising Trendline
      Break** (RTB, down arrow). It is announced at the third close and marked at the first.
  - **Channels:** the trendline plus a parallel line through the farthest bar on the other side between the two swings. Three closes
    above the top are a **Channel Breakout** (CB); three under the bottom, a **Channel Breakdown** (CD).
- **Where the rules come from:**
  - The 3 closes and the twice-the-base limit are TradingView's built-in Auto Trendlines', from its help page.
  - Its page doesn't say which pivots it joins or how it picks among many lines, so the lines sit on the same swing points as steps
    4 and 5, one line a side.
  - Channels are improvedbroccoli's own: TradingView's chart patterns have none.
- **With Show on, the lines are drawn:** falling lines and channel tops in red, rising lines and channel bottoms in green.
- **KXSYNSWINGPERP's drill breaks two falling and two rising trendlines a loop,** each with its channel.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and note the time the window opens.
2. Open **KXSYNSWINGPERP**, set **1m**, and turn **Show** and **Auto** on for **Trendlines** and **Channels**. Sloped lines appear
   through the past loops' swings: each trendline in a channel with a parallel line.
3. About 7 minutes after the start, **Rising Trendline Break** and **Channel Breakdown** are announced. The marks are 2 bars before
   the bar that confirmed them.
4. Then, about these many minutes after the start: Falling Trendline Break and Channel Breakout 41; Rising Trendline Break and
   Channel Breakdown 80; Falling Trendline Break and Channel Breakout 140; then the loop again (195).
5. Turn **Show** off for both: the lines go, and the breaks announced since step 2 stay marked.

**Not done:**
- One line a side: the latest pair of swings. Not TradingView's choice of the best among many lines by touches, length and slope,
  which its page describes only in outline.
- Step 5's levels still break at the first close beyond them, not three. Whether they should match is a question for the owner.

### 2026-12-03: detection step 5, support and resistance

**What changed:**
- **A new detector, Swing levels,** under a new family, Support and resistance, in the Detections section:
  - The resistance is the latest swing high known (step 4's swing points, 10 bars either side) and the support the latest swing low.
  - The first close above the resistance is a **Resistance Break** (RB, an up arrow under the bar). The first close below the support
    is a **Support Break** (SB, a down arrow over the bar).
  - A close exactly at the level, or a wick through it that closes back inside, is no break. Each level breaks once. A level replaced
    by a newer swing before it broke is gone.
  - The rule is improvedbroccoli's own. TradingView has a built-in "Auto Trendlines" (sloped support and resistance lines between
    Zig Zag pivots), which step 6 follows, but no built-in of horizontal levels from swings was found to match.
- **With Show on, the levels are drawn as lines:** each from its swing to where it broke, where the next swing replaced it, or the
  latest closed bar. Resistance is in the down colour (red), support in the up colour (green).
- **KXSYNSWINGPERP's drill breaks each side three times a loop.**
- **A fix in the Detections section:** a long detector name ("Double Top and Bottom") made the section wider than the panel, so
  clicking a switch scrolled the panel sideways and cut the names' first letters. Names now shorten with an ellipsis instead.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and note the time the window opens.
2. Open **KXSYNSWINGPERP**, set **1m**, and turn **Show** and **Auto** on for **Swing levels** (under Support and resistance). Green
   and red horizontal lines appear at the past loops' swing lows and highs, each ending at its break or at the next swing. The
   section's names are whole, not cut on the left.
3. About 8 minutes after the start, **Support Break** is announced (with the Double Top, if it is on). The support line it broke now
   ends at that bar.
4. Then, about these many minutes after the start: Resistance Break 42 and 66, Support Break 102 and 126, Resistance Break 162,
   Support Break 196, then the loop again.
5. Turn **Show** off: the lines and the past breaks' marks go; the breaks announced since step 2 stay marked, as Auto is on.

**Not done:**
- No level is drawn while Swing levels is only on Auto: the breaks are marked, the lines only with Show.
- The levels are the latest swing on each side only. An older level the price comes back to isn't drawn again.

### 2026-12-03: the simulated perps loop short drills from the app's start

**What changed:**
- **The two simulated pattern perps loop short drills,** not the long test recordings:
  - `KXSYNPATTERNPERP` has all 11 candlestick patterns in a 73-minute loop;
  - `KXSYNSWINGPERP` has a double top, a double bottom, a head and shoulders and an inverse one in a 188-minute loop, with a swing
    point every 10 to 14 minutes and every label (HH, LH, EH, HL, LL, EL) in each loop.
- **The loops start from when the app starts,** so each perp's first pattern is announced about 7 minutes after `pnpm start`, and again
  every loop.
- **The long hand-marked recordings,** with their look-alikes, are still what the detectors are tested on, in the unit tests and
  Playwright.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, and note the time the window opens.
2. Search `SYNPATTERN`, open **KXSYNPATTERNPERP**, set **1m** and turn **Auto** on for all five candlestick detectors. Open
   **KXSYNSWINGPERP** in a tab of its own, set **1m** and turn **Auto** on for the three swing detectors. Then switch to the Account tab.
3. About 6 to 7 minutes after the start, the Detections list announces **Bullish Engulfing** (SYNPATTERN) and an **Equal High**
   (SYNSWING), and a minute later **Double Top** (SYNSWING), each with a quiet alert. Swing points (HH, EL and the rest) are announced
   every 10 to 14 minutes.
4. On SYNPATTERN, about these many minutes after the start: Hammer 13, Inverted Hammer 17, Morning Star 23, Bearish Engulfing 41,
   Shooting Star 45, Hanging Man 49, Evening Star 55, Doji 59, Dragonfly Doji 61, Gravestone Doji 63, then the loop again (Bullish
   Engulfing at 80). On SYNSWING: Double Bottom 42, Head and Shoulders 102, Inverse Head and Shoulders 162, Double Top again at 196.
   With a tab hidden, each comes up to half a minute later.
5. Click a line in the Detections list: its tab comes forward, scrolled to the bar, the hit marked.
6. Turn **Show** on for the detectors: the past loops' hits are marked as well.

**Not done:**
- The look-alikes are no longer on the simulated perps; the drills have only patterns that fire.

### 2026-12-03: the batched review of the forming candle and swing structure

**What changed:**
- **A perp chart's detectors wait 3 s past a bar's end.** They judge a bar closed only by a read asked at least 3 s after it ends, in case
  the PC's clock runs a little ahead of Kalshi's or a last trade lands late. A read asked just after the close could otherwise bring the
  bar as it stood before, and a hit on it would be announced for good (171a). An announcement now comes 3 to 8 s after its bar's close
  with the tab shown, up to 33 s with it hidden.
- **A 1d bar counts as closed at its New York midnight.** Before, it counted as closed from 00:00 UTC, 4 or 5 hours early, so a hit on
  the day in progress could be announced. On the fall-back day, the last 4h bar is 5 hours long and now counts as closed at its own end.
  This holds on event charts too.
- **The swing recording is 720 bars.** It adds an inverse head and shoulders with its shoulders too far apart, and two turns too short
  to be swings, so every pattern has a look-alike that finds nothing.
- **The simulated equity perp serves no candle in progress before it opens.**

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Open **KXSYNPATTERNPERP** at **1m**, turn **Auto** on for **Engulfing**, keep the
   tab in view and watch the clock. Each engulfing is announced 3 to 8 s after its bar's minute ends, never on the minute (the first
   about 7 minutes after the start: the checkpoint above). The swing recording's look-alikes are checked by its unit tests; the
   simulated perps no longer serve it.
2. Optional, on a weekday before 14:30 UTC (07:30 MST): open **KXSYNSHAREPERP** at **1h**. Its last candle is the previous weekday's last
   hour (20:00 to 21:00 UTC); the hour in progress appears only after the open.

**Not done:**
- The event chart has no grace: it judges its bars when it draws them, and the core re-reads the newest finished event bar itself.
- In the first hour of the fall-back day (next on 2027-11-07, 04:00 to 05:00 UTC), the simulated Kalshi fails a recorded perp's daily
  read that reaches the next midnight. The app's reads stop short of it.

### 2026-12-03: swing structure (the detection phase, step 4)

**What changed:**
- **A new family in the Detections section, Swing structure,** with three detectors:
  - **Swing highs and lows** marks every swing point: a high above the 10 bars on each side (TradingView's "Pivot points high low"),
    or a low below them. Each is labelled against the one before it: HH, LH or EH above the bar, HL, LL or EL below it. The first in
    the chart's bars is SH or SL.
  - **Double Top and Bottom** (DT, DB).
  - **Head and Shoulders** (HS, and IHS for the inverse).
- **A swing point is known 10 bars after it,** so it's announced then. A double top or a head and shoulders is announced when a close
  breaks its valley or neckline. Each is marked at the bar where it formed: the swing point itself, the second top or the right shoulder.
- **The pattern rules** are Bulkowski's, with his percentages (meant for daily stocks) turned into multiples of the 14-bar ATR:
  - tops or shoulders count as alike within 1 ATR;
  - the valley, or the head above its armpits, must be at least 3 ATRs deep;
  - price must have risen into a top, or fallen into a bottom;
  - the break must come within the pattern's own width.
- **A second recorded perp, `KXSYNSWINGPERP`** (since the checkpoint "the simulated perps loop short drills", a 188-minute drill).

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Search `SYNSWING`, open **KXSYNSWINGPERP** and set the interval to **1m**.
2. Turn **Show** on for **Swing highs and lows**. Every turn of the zigzag gets a label: HH, LH or EH above the highs, HL, LL or EL
   below the lows. The newest turn shows up only 10 bars after it.
3. Turn **Show** on for the other two: DT, DB, HS and IHS each sit on the past loops' bars, at the second top, the second bottom or
   the right shoulder.
4. The announcements, the first about 7 minutes after the start: the checkpoint "the simulated perps loop short drills".
5. On a real perp (production), turn **Show** on for Swing highs and lows at 5m. The labels should sit where TradingView's "Pivot
   points high low" indicator, at its defaults, puts its pivots on the same prices. Where two highs in a row are equal, improvedbroccoli
   marks the first; whether TradingView does is unconfirmed, so note any bar where they differ.

**Not done:**
- Only marks are drawn: no neckline, valley or zigzag lines.
- There are no settings: 10 bars either side, 1 ATR and 3 ATRs are fixed.
- Step 5, support and resistance from the swing points, is next.

### 2026-12-03: a perp chart's forming candle

**What changed:**
- **A perp chart's last candle is the one in progress.** It shows the trades so far, and it's read again every 5 s while the tab is in
  view (it was every 30 s). Kalshi serves that candle only to a read that reaches past its period's end, and the app's reads already
  did. So production showed it before, but it moved only every 30 s. The other intervals' candles in progress (5m, 15m, 4h, 1d) move the
  same way.
- **A hidden tab with a detector on still reads every 30 s.**
- **Detection is unchanged: it judges closed bars only.** A bar counts as closed when the read that brought it was asked, not when the
  answer came. So a slow answer can't make a bar still in progress count as closed.
- **The simulated Kalshi serves the candle in progress too,** as Kalshi does. The pattern perp's minute forms on a path: from its open
  to one extreme by 20 s, to the other by 40 s, and to its close at the minute's end.

**To try:**
1. Rebuild and start the packaged app: `pnpm --filter @improvedbroccoli/desktop package`, then double-click
   `C:\Users\stebe\dev\improvedbroccoli\apps\desktop\out\improvedbroccoli-win32-x64\improvedbroccoli.exe`. Or run `pnpm start` from the
   repo.
2. On the KXBTCPERP tab, pick **1m** and watch the rightmost candle for half a minute. It changes every 5 s or so as trades come in.
3. Wait for the minute to turn. Within about 5 s a new candle starts on the right, and the one before keeps its last close.
4. Pick **15m**. The rightmost candle is the quarter hour in progress, and it moves the same way.
5. Simulated: `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Open **KXSYNPATTERNPERP** at **1m** and turn **Show** on for every
   detector. Over each minute, the rightmost candle grows from its open to one extreme, then the other, then its close. A mark lands
   on a pattern's bar only after that bar's minute has ended (within about 5 s), never while the bar is still forming. For example,
   the doji at 2:45 into a cycle is marked just after 2:45.

**Not done:** the candle moves at each 5 s read, not trade by trade. That would need the margin feed, whose signed handshake is
unverified. Swing structure (step 4) is next.

### 2026-12-03: favorite perps

**What changed:**
- **A perp's top bar has the favorite star,** after its title and ticker, as an event's top bar has. It stars or unstars the perp.
- **The side panel's Favorites section lists the starred perps first,** under "Perps" when events or series are also listed. Each row
  shows the title over the ticker.
  - A click opens the perp's tab, or brings it forward if it's already open.
  - A Ctrl+click or a middle-click opens it the other way (a new tab instead of replacing, or the reverse).
  - ✕ removes one, and the tick boxes with "Remove selected" remove several.
  - Sort by Name orders them by ticker.
  - The Show chips still hide only the events or the series.
- **The stars are kept** with the workspace, so they survive a restart.

**To try:**
1. Rebuild and start the packaged app: `pnpm --filter @improvedbroccoli/desktop package`, then double-click
   `C:\Users\stebe\dev\improvedbroccoli\apps\desktop\out\improvedbroccoli-win32-x64\improvedbroccoli.exe`. Or run `pnpm start` from the
   repo.
2. On the KXBTCPERP tab, click the star after "0.0001 BTC KXBTCPERP". It fills in, and the Favorites section shows "1 perp" with
   a row reading "0.0001 BTC" over "KXBTCPERP".
3. Open another perp in a new tab (search `ETH`, then Ctrl+Enter on KXETHPERP). Its star is empty. Click the KXBTCPERP row in Favorites:
   the KXBTCPERP tab comes forward.
4. Star an event from its tab. Favorites now has a "Perps" heading over KXBTCPERP and an "Events" heading over the event.
5. Close the window and start the app again: the star and both rows are still there.
6. Click ✕ on the KXBTCPERP row: it goes, and the perp's star is empty again.

**Not done:** a perp row shows no price, change or funding. Those columns are the parity slice's perps watchlist (parity.md, item 9).

### 2026-12-03: the packaged app on Kusanagi, the primary (the cut's last gate step), and the read-only key

**What changed:**
- **Kusanagi is the primary workstation** (decision 56), in place of tara. Its clone is up to date, and the packaged app is built from
  `f5bba79`.
- **Kusanagi starts with a fresh data folder;** nothing is copied from tara (the owner's answer 1). The app makes the folder at its
  first start.
- **The read-only key is made here** from a new one-off full-access key (answer 2).
- **The cut's last gate step runs here** (answer 3): the packaged app starts and shows a chart.

**To try:**
1. **Start the packaged app.** In File Explorer, double-click
   `C:\Users\stebe\dev\improvedbroccoli\apps\desktop\out\improvedbroccoli-win32-x64\improvedbroccoli.exe`. To rebuild it after a pull,
   run `pnpm --filter @improvedbroccoli/desktop package`. To start it from a VS Code terminal instead, first run
   `Remove-Item Env:ELECTRON_RUN_AS_NODE`.

   **The gate step passes when:**
   - the window opens on a perps chart filling it, with the symbol and timeframes in the top bar;
   - the status line shows the live feed, the pause marker and `KEYS: PUBLIC DATA ONLY`, with no `SIMULATED KALSHI`.
2. **Check the data folder.** `Test-Path "$env:APPDATA\improvedbroccoli\data\production"` prints `True`.
3. **Make the one-off key.** On Kalshi's API keys page, make a full-access key for this setup. Keep its private-key file on Kusanagi,
   and never paste it or its ID into a chat.
4. **Start the setup.** Ctrl+1 opens the Account tab, whose Keys section says "No key on this computer". Type the key's ID into
   "Full-access key ID", click **Set up the read key**, and pick the private-key file.
5. **Answer the deletion box.** If Kalshi lists other improvedbroccoli keys, one box asks "Delete the N old improvedbroccoli PRODUCTION
   keys on Kalshi?". It covers tara's "improvedbroccoli read", and the old "improvedbroccoli trading" if it's still there.
   Recommended: Delete. The trading key is the last improvedbroccoli key on Kalshi that can trade, which decision 53 rules out. tara's
   read key is replaced by this one.
6. **Check the result.**
   - The result line says `Read key set up.`, the Keys section shows `Read key …` and four characters, and the status line shows
     `KEYS: READ-ONLY`.
   - Kalshi's API keys page lists the new "improvedbroccoli read", and no longer lists the one-off key: the setup deletes that key
     itself (decision 29). If the result line says the one-off key may still be on Kalshi, delete it there.
   - Then delete the one-off key's private-key file from Kusanagi.
7. **Check the account.** Back on a perps chart, your perps position, if you hold one, shows on the chart. The side panel's Account
   section lists your positions and resting orders.
8. **Optional: refill the ledger.** The new ledger is empty. On the Account tab, the Records section's **Read my history from Kalshi**
   reads every fill from 1 January 2026 on, and the results of the markets traded.
9. **End the run** by closing the window, not with Ctrl+C.

**Not done:** tara still holds its own key files. If you deleted its read key at step 5, its app's account reads fail there. **Remove
the read key from this computer** in tara's Keys section tidies that up. The forming candle on perps is the detection phase's next
piece.

### 2026-12-03: detectors, the candlestick patterns (the detection phase, step 3)

**What changed:**
- **The side panel's Detections section** lists the detectors for the tab in view, each with three switches: **Auto** (announce each hit
  as its bar closes), **Alert** (with Auto: the announcement interrupts, a sound and a taskbar flash) and **Show** (mark every hit on the
  chart). Each tab keeps its own switches; a tab you open takes those of the tab you were on.
- **The first detectors are TradingView's candlestick patterns:** Engulfing (BE), Hammer (H) and Hanging Man (HM), Shooting Star (SS) and
  Inverted Hammer (IH), Doji (D, DD, GD), Morning Star (MS) and Evening Star (ES), with TradingView's rules and labels.
- **Hits are decided on closed bars only,** and a hit once announced stays.
- **Announced hits** are listed in the section, newest first; a click brings the tab forward and scrolls to the bar. Each is also an
  alert (quiet, unless the detector is set to Alert). A tab with Auto on keeps reading while hidden, so hits on other tabs are announced.
- **A simulated perp, `KXSYNPATTERNPERP`,** replays a hand-built series of 180 one-minute bars with 11 marked patterns, one bar a minute,
  in three-hour cycles.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Search `SYNPATTERN` and open **KXSYNPATTERNPERP**; set the interval to **1m**.
2. In the Detections section, turn **Show** on for each detector: the marks appear on the past cycles' bars, one of each pattern per
   cycle (BE twice, H, IH, MS, HM, SS, ES, D, DD, GD).
3. Turn **Auto** on for every detector. The series starts again every three hours, at UTC midnight, 03:00, 06:00 and so on, and each
   pattern's bar closes at the same minute into every cycle: the bullish engulfing at 0:57, the hammer at 1:03, the inverted hammer at
   1:11, the morning star at 1:17, the bearish engulfing at 2:25, the shooting star at 2:29, the hanging man at 2:33, the evening star at
   2:41, the doji at 2:45, the dragonfly at 2:48 and the gravestone at 2:51 (so, in MST, 17:57 is a bullish engulfing). Each is
   announced in the list and as an alert as its bar closes (the poll reads every 30 s).
4. Open another perp in a new tab (Ctrl+Enter) with the pattern perp's Auto still on: its hits are still announced while its tab is hidden.
   Click a line in the list: its tab comes forward, scrolled to the bar.
5. On a real perp (production), turn **Show** on for Engulfing at 5m: the marks fall where TradingView's "Engulfing" indicators mark them,
   given Kalshi's prices.

**Not done:** the forming candle on perps comes next (your "1. as recommended"); swing structure is step 4.

### 2026-12-03: EMA, Bollinger bands, RSI, MACD and ATR (the detection phase, step 2)

**What changed:**
- **The Indicators dialog lists six:** SMA, EMA and Bollinger bands over the price; RSI, MACD and ATR each in a pane of its own below
  it, a third of the price pane's height, in the order added. TradingView's defaults: EMA 9, BB 20 and 2, RSI 14 (with dashed lines at
  70, 50 and 30), MACD 12, 26 and 9 (its histogram green at or above zero, red below), ATR 14.
- **Each pane's legend** sits at its pane's top left, with the same buttons. Remove a pane's indicator and the panes below move up.
- **The values are checked against StockCharts' published worked examples** (EMA, Bollinger bands, RSI, ATR) to nine decimal places.
- On an event tab in 0–100% mode, an indicator never stretches the axis past 0 or 100.

**To try:**
1. `pnpm start`, open BTC's perp at 5m.
2. Indicators: add **Relative Strength Index**, **MACD** and **Bollinger Bands** in one go, then Close. The bands wrap the candles; RSI and
   MACD each get a pane below, RSI's with its 70, 50 and 30 lines.
3. Compare with TradingView's BTC chart at the same interval: RSI 14 and MACD 12, 26 and 9 should read the same at the same bar (the
   prices are Kalshi's, so small differences follow the prices; the shapes should match).
4. Hover RSI's legend line and remove it: MACD's pane moves up.
5. **One check for the EMA, on TradingView itself:** on any symbol, add EMA 9 and scroll to the very first bar of its history. If the line
   starts on the 9th bar, TradingView starts it as improvedbroccoli does (from the average of the first 9); if it starts on the first
   bar, it starts from the first close: tell me and I'll switch (only the first few dozen bars of a history differ).

**Not done:** detectors (step 3). Bollinger bands have no fill between the bands yet.

### 2026-12-03: indicators on the chart (the detection phase, step 1)

**What changed:**
- **Each tab's chart takes indicators.** The top bar's **Indicators** button (or `/`, when you aren't typing in a field) opens a dialog
  listing them; a click adds one. The first is the simple moving average (SMA, length 9); step 2 adds EMA, Bollinger bands, RSI, MACD
  and ATR.
- **A legend line per indicator** at the chart's top left: its name and length ("SMA 9") and its value at the bar under the crosshair, or
  at the last bar. Hover the line for its buttons: hide or show, settings (the length and the colour), remove.
- **Each tab keeps its own** (your 170b), saved with the workspace; a tab you open starts with the indicators of the tab you were on.
- A refused event now says why (the core's words) in Outcomes, the grid and the ladder (step 0).

**To try:**
1. `pnpm start` (production, or simulated). Open a perp.
2. Click **Indicators** in the top bar, then **Moving Average Simple**, then **Close**: a blue line follows the closes, and the legend
   says "SMA 9" with a price.
3. Move the mouse over the chart: the legend's value follows the bar under the crosshair; off the chart it shows the last bar's.
4. Hover the legend line and click the gear: set the length to 50, OK. The legend says "SMA 50" and the line is smoother. Try 0: OK greys
   out and the bounds are said.
5. Hover the legend line: the eye hides the line (the legend stays, greyed), and shows it again; the ✕ removes it.
6. Add one again, then open another perp from the search in a new tab (Ctrl+Enter): it has the same SMA. Quit and restart: both tabs keep
   theirs.
7. On an event tab, the same button adds an SMA over the YES (or NO) candles.

**Not done:** only the SMA so far (step 2 brings the rest, with panes below the price); detectors come in step 3.

### 2026-12-03: the side panel's sections resize (the chart-first window, step 6)

**What changed:**
- **The separators between the side panel's sections drag up and down.** Dragging the one under a section moves height between it and the
  next open section; a folded section between them moves along. The new sizes are saved and kept across a restart, and they hold when the
  window is resized (they are shares of the height, not pixels).
- **A double-click on a separator** puts both sections back at their usual sizes.
- **The arrow keys** move a separator 16 px when it has the focus (Tab to it).
- **Detections shares the height too** (your note, the same day: the line above it didn't move). It was a fixed one-line section, so it
  had no separator; now it has the least share of the sections (Book 3, Account 2, Favorites 2, Detections 1), and the line above it
  drags like the others.
- The grid's value line ("Value against", "Refresh") shows only with a value column ticked in Settings.

**To try:**
1. `pnpm start` (production, or simulated). Open a perp: the panel shows Book, Account, Favorites, Detections.
2. Hover the line under Book: it lights up and the pointer becomes an up-down arrow. Drag it down: Book grows, Account shrinks.
3. Pop the panel out: the pop-out has the same sizes, and its separators drag too.
4. Quit and start again: the sizes are as you left them. Double-click the separator: both go back.

**Not done:** the phase is complete; the detection phase is yours to start.

### 2026-12-03: the side panel pops out into its own window (the chart-first window, step 4)

**What changed:**
- **The side panel pops out.** The arrow-out button at the top of the side panel opens it as a window of its own, `improvedbroccoli
  panel`, on your other screen (at its left edge, full height), while the main window keeps the chart. The main window shows a thin
  strip in the panel's place with a button that docks it back.
- **The pop-out follows the main window:** it shows the sections of the tab in view (an event's Outcomes and Book, a perp's Book), then
  Account, Favorites and Detections. Picking a market in its Outcomes moves the main window's chart; folding a section or removing a
  favorite there is saved as if done in the main window.
- **Dock** (the button at the pop-out's top, or the main window's strip), or closing the pop-out, puts the panel back.
- **It remembers:** the pop-out opens again where you left it, and if it was open when you quit, it opens again at the next start.
- **The event grid's own search** (unused since the grid moved into the panel) is gone.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Open SYNCOIN (search `SYNCOIN`): the side panel shows Book, Account, Favorites,
   Detections.
2. Click the arrow-out button at the side panel's top right. A window "improvedbroccoli panel" opens on your other screen with the same
   sections, filling it; the main window's chart widens, with a thin strip at its right edge.
3. In the main window, open "Synthetic busy index close" (search `busy`): the pop-out switches to its Outcomes and Book. Click another
   strike in the pop-out's Outcomes: the main window's chart follows it. (If the pop-out stays on "Waiting for the main window…", the two
   windows can't reach each other: tell me.)
4. Move and resize the pop-out, quit (close the main window) and start again: the pop-out opens where you left it.
5. Click Dock in the pop-out: it closes and the panel is back in the main window, sections as they were.

**Not done:** the phase's gate (step 5) is yours to try: a perps chart filling the window at start, the symbol and timeframe switched from
the top bar, your Kalshi position on the chart, and the panel popped out to the second screen.

### 2026-12-02: your resting perps orders; the grid's four columns (the chart-first window, step 3b's follow-ups)

**What changed:**
- **Your resting perps orders** join the Account section's "Resting orders" list, after the event orders, as "Buy 0.05 at $9.40" (what
  rests, and the price per contract). The toolbar's "orders N" counts them too.
- **The event grid** (an event tab's Outcomes, in the side panel) shows Outcome, Bid, Ask and Last, so it fits the panel without
  scrolling sideways. Every other column (Fair, Mine, the value columns, Volume, your Position and "P&L if it wins", and the rest) is a
  tick in Settings, and "Back to the default columns" returns to the four. The Mine sum line hides while the Mine column does.
- **The perps reads the old trading limits used** (fills, funding history, risk, fee rates, the API tier) are gone from the code.

**To try:**
1. On tara, in production (`pnpm start` in a fresh PowerShell window). If you have a resting perps order on Kalshi, it shows in the
   Account section's "Resting orders" with its size and price, and the toolbar's count includes it. With none, place nothing: the list
   reads as before.
2. Open an event (simulated is fine: `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`, search `busy`): Outcomes shows four
   columns and no sideways scroll bar.
3. Settings (the gear): the column list has Outcome, Bid, Ask and Last ticked. Tick Volume: the grid gains it. "Back to the default
   columns" takes it away again.

**Known:** if you had already chosen your own columns in Settings, your list is kept, and the tab's Position and "P&L if it wins" (always
shown before) are now off in it: tick them once if you want them. "Back to the default columns" gives the four.

**Not done:** no pop-out yet (step 4).

### 2026-12-02: your perps position and balance (the chart-first window, step 3b)

**What changed:**
- **The app now reads your perps account.** Before this, nothing asked Kalshi for it, so a perps position showed nowhere. Every 10 s, and
  right after a perps fill or order update, it reads your open perps positions and the perps balance, across all your subaccounts.
- **The Account section** (side panel) opens with one line: Cash, Portfolio and Perps. A **Perps** table follows Positions: the perp,
  Long or Short and the contracts, the entry per contract and Kalshi's unrealised P&L (before fees), with Open bringing that perp's tab.
  The Account tab shows the same table and a third figure, **Perps equity**.
- **On the perp's chart** each position is a dashed line at its entry (green for a long, red for a short), titled on the line and
  labelled on the price axis, and the same in words at the plot's top left ("Long 0.05 at 95,012.00"), so you see it even when the entry
  is off screen.
- **The three leftover order files** in `%APPDATA%\improvedbroccoli` (`latch-production.json`, `order-groups-production.json`,
  `production-orders.json`) are deleted at start.

**To try** (production only: the simulated Kalshi has no perps account):
1. Run `pnpm start` in a fresh PowerShell window, so the simulated setting isn't still set. Open your BTC perpetual (search `BTC`).
2. The chart shows a dashed line at your entry, and at the top left "Long … at …" (or Short) with your contracts and entry.
3. The side panel's Account section opens with "Cash … · Portfolio … · Perps …", and its Perps table lists the position with its
   entry and P&L. Compare the P&L with Kalshi's site (it is Kalshi's own figure, read every 10 s).
4. Compare "Perps" with the balance Kalshi's site shows for your perps account. It is Kalshi's `account_equity` summed over your
   subaccounts; whether that is the same figure the site calls your balance is unverified. Tell me if it differs.
5. Click the Account tab: "Perps equity" is the third figure, and the Perps table's Open brings the perp's tab back.
6. In `%APPDATA%\improvedbroccoli`, the three files above are gone; the log for today
   (`%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-2026-12-02.log`) has the line "the order files from before decision 53 are
   removed from this computer" once.

**Not done:** the perps account's resting orders aren't read (only its positions and balance); no pop-out yet (step 4); the event grid is
wide for the panel (a question for the owner).

### 2026-12-02: the side panel on every tab; a fresh start on a perps chart (the chart-first window, step 3)

**What changed:**
- **The panel is on every tab.** After the tab's own sections come Account (your positions and resting orders, the tab's markets
  first), Favorites (out of the toolbar's star dropdown, which is gone) and Detections ("No detectors yet."). On the Account tab the
  panel holds Favorites and Detections only.
- **This event is gone from the event tab:** the Account section shows the same rows, the event's first.
- **Sections share the panel's height by weight:** Outcomes and a perp's Book get the most, Detections only its line; fold one and the
  others take its room.
- **A first start with no saved workspace opens a perps chart** (the first open perp Kalshi lists). With a workspace saved, nothing
  changes.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Open "Synthetic busy index close" (search `busy`): the panel shows Outcomes,
   Book, Account, Favorites, Detections. Star the event in its top bar: it appears in Favorites.
2. Open SYNCOIN (search `SYNCOIN`): Book, Account, Favorites, Detections. Click the Account tab: Favorites and Detections only.
3. Fold Outcomes on the event tab: the sections below grow into its room.
4. The fresh start, on the simulated run's data only (your production data is in another folder and isn't touched): quit, then set the
   simulated workspace aside with `Rename-Item "$env:APPDATA\improvedbroccoli\data-synthetic\production" production.keep` (renaming the
   file alone won't do: the store keeps backups and treats a missing file as damage, not a first start). Start it simulated again: the
   window opens on KXSYNCOINPERP's chart. To put it back: quit, `Remove-Item -Recurse "$env:APPDATA\improvedbroccoli\data-synthetic\production"`,
   then `Rename-Item "$env:APPDATA\improvedbroccoli\data-synthetic\production.keep" production`.
5. On tara, in production: your positions and resting orders are in the Account section on a perp or event tab.

**Not done:** no pop-out yet (step 4); the event grid is wide for the panel (it scrolls sideways at 340 px; its columns are a question
for the owner).

### 2026-12-02: the event tab chart-first (the chart-first window, step 2; the batched review of steps 1 and 2)

**What changed:**
- **An event tab is a chart.** A top bar across the tab holds the headline and the star, then the interval chips, YES/NO, Bid/Ask, Fit /
  0-100%, and (for an event of several markets) This market / All outcomes; the candles fill the rest.
- **Outcomes, Book and This event are the side panel's sections**, in that order. Picking a row in Outcomes selects the market as before.
- **The zoom buttons are gone from the event tab** (the chart fills it; the panel's sections fold). The Account tab still zooms.
- From the review: a hidden event tab still knows its resting orders, so closing it from the strip asks when it should.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Search `busy` and pick "Synthetic busy index close": the tab is a chart under
   a top bar; the panel shows Outcomes (five strikes), Book and This event.
2. Pick another strike in Outcomes: the chart and the Book follow it.
3. In the top bar: change the interval, switch to NO, hide Bid/Ask, switch Fit and 0-100%, and choose All outcomes, then This market.
4. Fold Outcomes; open a perp (search `SYNCOIN`): the perp's panel shows Book; back on the event tab, Outcomes is still folded (folds are
   the window's, by section).
5. Quit and start again: the tabs, the selected strike, the interval and the panel come back as you left them.

**Not done:** the panel holds only a tab's own sections (favorites, the account and detections come in step 3); no pop-out yet (step 4);
a fresh start still opens the Account tab (step 3, decision 54's 168a).

### 2026-12-02: the perp tab chart-first, with the side panel (the chart-first window, step 1)

**What changed:**
- **A perp tab is a chart.** A top bar across the tab holds the title and ticker, the interval chips, the Bid/Ask chip and the figures
  (Last, Mark, Liquidation mark, Index, Funding, Leverage, Volume 24h, Open interest, Status, Hours); the chart fills the rest.
- **The side panel** (decision 54) is a column at the right of the window while the tab in view has something for it: for a perp tab,
  its Book. Each section folds by its heading; the panel collapses to a thin strip by the chevron at its top and expands by it or by a
  section's vertical title; its left edge drags the width (280 to 520 px). Collapsed, folded and width are saved with the workspace.
- On the Account tab the panel isn't there and the tab takes the width.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. Search `SYNCOIN` and pick the perp (the simulated Kalshi's three perps are
   KXSYNCOINPERP, KXSYNSHAREPERP and the inactive KXSYNFXPERP; `TOYCOIN` is Playwright's fake core's, not the simulated Kalshi's): its tab
   opens as a chart under a top bar, and the panel at the right shows Book.
2. Click an interval chip in the top bar: the chart redraws at that interval; the Bid/Ask chip hides and shows the quote lines.
3. Fold Book by its heading; collapse the panel by the chevron; drag the panel's left edge. Quit and start again: the panel is as you
   left it.
4. Click the Account tab: no panel; back to the perp: the panel returns.
5. On tara, in production: the same with KXBTCPERP or KXETHPERP.

**Not done:** the event tab is still its four-section grid (step 2); the panel holds only a tab's own sections (favorites, the account
and detections come in step 3); no pop-out yet (step 4).

### 2026-12-02: the cut (decision 53): a chart that places no orders

**What changed:**
- **improvedbroccoli places no orders.** The owner trades on Kalshi's own site. Everything that placed, previewed, amended, cancelled,
  grouped or killed an order, moved money or held a key that could is gone: the event ticket, the perps ticket, one-click and the chart's
  order handles, the ladder's and grid's order clicks, the account panel's Cancel, the kill switch (button, hotkey, tray, STOPPING
  marker), the order groups, the trading lock, the caps lift, the funding manager, the gateways, the trading key and the money key, the
  perps subaccount. Roughly 143,000 lines went in six commits (d94e43e, 62998a5, 0357464, fdd29a6 and this one, after 257bebb).
- **What stays:** the event tab (Outcomes, Candles, Book, This event), the perp tab (chart, header, book), the chart with its candles,
  bid and ask history, the live best bid and ask across it, and the owner's position and fill lines read from the account; the
  read-only account panel; the ledger's fills, records and exports; the track record; the pause marker; the keys chip and the read key's
  setup and removal; the alerts for fills, positions, a stale feed, closing events and favorites.
- **The app holds one key, the read key.** On a computer set up before (tara), the first start removes the old trading key's files and
  logs one line; a new "Set up the read key" offers to delete the old keys on Kalshi.

**To try:**
1. `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`: the window opens on the Account tab; the status line is the feed, the pause,
   `KEYS: PUBLIC DATA ONLY` and `SIMULATED KALSHI`. No KILL SWITCH button, no ONE-CLICK, LOCKED or CAPS marker anywhere.
2. Open an event: the tab has Outcomes, Candles, Book and This event, and no Ticket. Clicking a ladder or grid price does nothing.
3. Open a perp: the chart, the header and the book, and no ticket under the book.
4. The Account tab: the keys panel says "Set up the read key" and shows no trading key; the account panel lists orders and positions with
   no Cancel button.
5. On tara, in production (`pnpm start`): the first start's log holds one line `the saved keys from before decision 53 included a
   trading key; it is removed from this computer`, and the keys chip reads `KEYS: READ-ONLY`. The owner's positions show on the chart.

**Not done:** the ledger's order half (decision 165, the owner's); the core's ledger wiring lost its behaviour tests with the order
tests (a file is owed); no mutation script covers the key library; the chart-first window and detection are the next phases.

### 2026-12-02: a perps position held with Kalshi's stop (step 5f-3)

**What changed:**
- **A take from the Perps ticket now stays open with its stop** (decision 51). Kalshi refuses a stop sent at the very moment of the fill
  (it has no position yet), so improvedbroccoli sends it again, up to 5 tries 250 ms apart. Only if every try is refused does it close
  the position at once, as before. A stop the mark has already passed is never sent again.
- **Close** closes it. About 3 s later the log says whether a stop is left on the flat position.
- In production (check 5f-3): one minimum-quantity ETH long, its stop set on the second try, held a minute, closed by the owner.

**To try:** with the simulated Kalshi (`$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`), the perp tab shows the ticket, and a take is
refused `unavailable` (no perps side in a simulated run). In production, only by an approved run sheet
([perps-checks.md](perps-checks.md), "Check 5f-3").

**Not done:** the take-profit leg, a trailing stop and resting entries (step 8 and step 6); the kill switch doesn't yet trigger and
reset the margin group (step 6); a position left without a stop by a quit isn't yet closed at the next start (step 6, 140a).

### 2026-12-02: perps in the app's subaccount, with Kalshi's cross stop (step 5f-2)

**What changed:**
- **Every perps order of the app's goes in its own subaccount** (decisions 49 and 50): the Perps ticket's take, its stop, its Close,
  the margin group and the start's cancels all name the subaccount 5f-1 made. With no subaccount, a take and a Close are refused.
- **The stop is Kalshi's cross stop** on the whole position in the subaccount, set at the take's first fill. A trailing stop is
  refused until step 8.
- **The alert "A perps position of improvedbroccoli's is outside its subaccount: improvedbroccoli is closing it"** replaces the
  isolated-margin one: if a fill of the app's lands anywhere but its subaccount, the app closes it at once, at most what its own fills
  put there (130a).
- **The ticket's Position** lists every subaccount's positions in the market again; Close acts only on the app's own.

**To try:** the production steps are decision 32's check again, in [perps-checks.md](perps-checks.md), to be written and approved
before it runs. Its first start must show, in the log, the margin group's move to the subaccount (131a). With the simulated Kalshi
(`$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`), the perp tab shows the ticket, and a take is refused `unavailable`: no perps side
is built in a simulated run.

**Not done:** the take-profit leg, a trailing stop and resting entries (step 8 and step 6); a press of the kill switch doesn't yet
trigger and reset the margin group in the subaccount (step 6); whether Kalshi ever puts an order that names the subaccount somewhere
else is decision 32's check's to show.

### 2026-12-01: the small perps ticket (step 5e-3)

**What changed:**
- **A Perps ticket under the book in each perp tab** (decision 46): Long or Short, a quantity in contracts, a limit price and a
  stop-loss price, all typed by the owner (nothing is filled in), and **Take**, an immediate-or-cancel take with Kalshi's stop-loss on
  the position. Takes only, until step 6.
- **Position:** every position in the market, from every subaccount, read when the tab opens, after each take and Close, and every
  5 s while the tab shows; **Close** acts only on improvedbroccoli's own position, and is offered when one shows or the read failed.
- **Two interrupting alerts** from the core: a position not on isolated margin (decision 38) and a close that isn't filling (decision 45).

**To try:** the production steps are decision 32's check, [perps-checks.md](perps-checks.md), "Check 5e-3". With the simulated
Kalshi (`$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`), the perp tab shows the ticket, and a take is refused `unavailable`:
no perps side is built in a simulated run.

**Not done:** the take-profit leg, a trailing stop and resting entries (step 8 and step 6); the ticket shows on every perp tab, and
the core refuses a market other than `KXBTCPERP` and `KXETHPERP` (`not-a-perps-market`); an alert isn't sent again to a page that
attaches later.

### 2026-12-01: the kill switch without a latch (step 5c-2)

**What changed:**
- **A press no longer latches** (decisions 41 and 43). The KILL SWITCH button, the tray's "Kill switch: cancel everything now" and the
  hotkey (Ctrl+Alt+Shift+J) each press: the status line shows a red STOPPING chip while improvedbroccoli triggers its order groups,
  cancels its resting orders and resets the groups (new orders, closes included, are refused meanwhile, a few seconds); then the chip
  goes and a note says "Kill switch at HH:MM: improvedbroccoli's resting orders cancelled; N order group(s) reset". Trading goes on:
  there is no LATCHED band and no Re-arm.
- **An order group that trips on its own runs a press** and raises an alert (63a).
- **The order groups have a file of their own** (64a), and every group is reset at every start. The first start after this change
  makes three new groups (index 0, 2 and 3); the old ones stay on Kalshi, reset and empty.
- **The trading lock lets an immediate close through** (65a): the Close and a close from the ticket go while locked; new orders, takes
  and moves don't.

**Try it** (production; this is 5c-2's proposed production check; it places two far orders):
1. In a new PowerShell window at `c:\Users\stebe\dev\improvedbroccoli`: `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction
   SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`. No LATCHED band; the window logs `order groups:
   no saved file; starting with none`, then for each of index 0, 2 and 3 `order group: a group is made` and `main saved the group`, and
   `order group: reset at start-up (confirmed)`; G0, G2 and G3 turn green.
2. Type `KXNFLMVP-27` in the toolbar's field, press Enter, pick "Brock Purdy" (`KXNFLMVP-27-BPUR`; 22¢ / 23¢ at 17:30 UTC), and in the
   ticket buy 1 YES, **Post-only**, at **1¢**: `Placed:`, and the order is on Kalshi's site.
3. Press **KILL SWITCH**. STOPPING shows for a few seconds; the window logs `kill switch pressed (button)`, `kill switch: every order
   group is triggered`, `kill switch: nothing of improvedbroccoli's rests; main resets the order groups` and `kill switch: done; 3 order
   group(s) reset; trading goes on`. The chip goes, the note shows, and the bid is gone from the app's orders and from Kalshi's site.
4. Place the same 1¢ bid again: `Placed:` with nothing to re-arm (the reset groups take orders). Then its Cancel: `Cancelled.`, gone
   from Kalshi's site.
5. Close improvedbroccoli, then the PowerShell window.

Fallback market: `KXNFLMVP-27-JBUR`, "Joe Burrow" (48¢ / 49¢), the same orders. Worst case, if both bids filled: 2 × (1¢ plus a 1¢
fee), **$0.04**. A filled far order is a 1-contract position, closed with the one-action Close; the worst case already counts it as lost.

**Run on 2026-12-01: passed** ([perps-checks.md](perps-checks.md), "Check 5c-2"). The log lines in steps 1 and 3 are in the PowerShell
window running the app, and in `%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-2026-12-01.log`; the rest is the app's window.

**Not done, or known:**
- Packaged part A, reworked to check a press by its STOPPING chip and note (68a), hasn't run yet; its next run is at the perps gate.
- A press ends only when the sweep is done; an order Kalshi answers "not found" to both its cancel and Get Order would keep it at
  STOPPING until a quit ([latch-removal.md](latch-removal.md), "As built").
- Perps orders aren't wired yet (step 5e).

### 2026-12-01: production orders go with no switch (step 5c-1)

**What changed:**
- **There is no production-orders switch** (decisions 41 and 43). In production the app's orders are live once the keys are in; the
  PRODUCTION ORDERS chip and its saved setting are gone (the setting's file is left on disk, unread). A simulated run,
  or any environment but production, still sends nothing.
- **The kill switch's latch is still there** until 5c-2: a start may show LATCHED, and nothing is sent until the Re-arm.

**Try it** (production; this is 5c-1's production check, the owner's 72a; it places one far order):
1. In a new PowerShell window at `c:\Users\stebe\dev\improvedbroccoli`: `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction
   SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`. No SIMULATED KALSHI band and **no PRODUCTION
   ORDERS chip**; the status line says TRADING; the window logs `funding: a lowered floor is in force` (so no cash moves) and `live feed
   live: connected`.
2. If LATCHED shows: the LATCHED chip's Re-arm and its confirmation, ending `re-arm: done`, and LATCHED is gone.
3. Type `KXNFLMVP-27` in the toolbar's field, press Enter, and pick "Brock Purdy" (`KXNFLMVP-27-BPUR`; 23¢ / 24¢ at 15:56 UTC). In the
   ticket: buy 1 YES, **Post-only** ticked, at **1¢**. Send: `Placed:`, with nothing turned on first, and the order is on Kalshi's site.
4. Its Cancel: `Cancelled.`, and it's gone from the app's orders and from Kalshi's site.
5. Close improvedbroccoli, then the PowerShell window (which clears the floor setting).

Fallback market: `KXNFLMVP-27-JBUR`, "Joe Burrow" (48¢ / 49¢), the same order. Worst case, if it filled before the cancel: 1¢ plus a
1¢ fee, **$0.02**. A filled far order is a 1-contract position, closed with the one-action Close; the worst case already counts it as lost.

**Run on 2026-12-01: passed** ([perps-checks.md](perps-checks.md), "Check 5c-1").

**Not done, or known:**
- The latch, the re-arm and the rest check go in 5c-2 (the kill switch without a latch).
- `order-steps.test.ts`'s list of local refusals doesn't name `no-subaccount` (it was already so before 5c-1).

### 2026-11-30: the cut-over's gate is complete

**What changed** since the checkpoint below:
- **A cash move Kalshi fails ends there** (decision 28): it isn't sent again, it counts against the day's $100, an order waiting on it
  is refused with "Kalshi refused moving cash to this market's exchange shard", and the floor tops up nothing for a minute after it.
- **The key setup deletes the full-access key itself** (decision 29), as its last step, against Kalshi; it was tried in production.
  If it can't confirm the delete, the page says the key may still be on Kalshi.

**Try it** (production; nothing is sent while LATCHED and PRODUCTION ORDERS OFF):
1. In a new PowerShell window at `c:\Users\stebe\dev\improvedbroccoli`: `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction
   SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`. No SIMULATED KALSHI band; LATCHED and
   PRODUCTION ORDERS OFF; the window logs `live feed live: connected` within a few seconds, and no `auth-failed` line.
2. The Account tab's Keys: the intro ends "then deletes the full-access key on Kalshi, so use one made for this."
3. Close improvedbroccoli, then the PowerShell window.

**Not done, or known:**
- Not tried in production: the kill switch leaving another app's order, and the chart round trip's Close (decision 27); a transfer
  Kalshi fails (it can't be made to on purpose).
- A key change's result line may vanish if the key status changes soon after ([open-items.md](open-items.md), unverified).
- The first order groups made on index 2 and 3 at the cut-over stay on Kalshi, empty.

### 2026-11-30: improvedbroccoli trades in production on its own keys (the cut-over)

**What changed:**
- **improvedbroccoli has its own keys** on tara, "improvedbroccoli read" and "improvedbroccoli trading", and has placed, moved and
  cancelled orders on Kalshi ([cutover.md](cutover.md), "The run of 2026-11-30").
- **Its records start at 2026-01-01** (decisions 7 and 25); **the recorders keep a rolling hour,** and the raw feed seven days
  (decisions 18 and 21).
- **It starts latched,** with production orders off: the kill switch was its last act, and it wasn't re-armed.

**Try it** (production; nothing is sent unless you re-arm and turn production orders on):
1. In a new PowerShell window at `c:\Users\stebe\dev\improvedbroccoli`: `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction
   SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`. There is no SIMULATED KALSHI band; the
   status line shows LATCHED and PRODUCTION ORDERS OFF; the window logs `funding: a lowered floor is in force` and `latch at start:
   latched`.
2. The Account tab's Keys doesn't say "No keys on this computer".
3. Type `KXNHL-27` in the toolbar's field, press Enter and pick a team: the chart and the book fill from Kalshi's live data.
4. Close improvedbroccoli, then that PowerShell window.

**Not done, or known:**
- Not tried in production: the kill switch leaving another app's order, and the chart round trip's Close (decision 27).
- The one-off full-access key is left on Kalshi by the key setup, for the owner to delete on Kalshi's site.
- Kalshi's `failed` transfer status, from 2026-12-03, isn't read yet ([open-items.md](open-items.md)). A start without the lowered
  floor keeps $10 on each of shards 2 and 3, moving cash from shard 0 once it is re-armed with production orders on.
- `perps: margin market: "volume_notional_value_dollars" is not a usable number` shows in the log ([open-items.md](open-items.md)).
- The first order groups made on index 2 and 3 stay on Kalshi, empty.

### 2026-11-30: the Strategy section is gone (decision 19)

**What changed:**
- **The event tab has no Strategy section.** Outcomes (the ladder or the grid) now runs down the whole left column; Candles, Book,
  Ticket and This event are where they were.
- **A Shift+click on a price cell** in the grid or the ladder does nothing now; it used to add a payoff leg. A plain click still fills
  the ticket, or places with One-click armed, as before, so a Shift+click never became a new way to send an order.
- **The payoff preview's messages are gone** from the core, the page and the fake core. The ticket's own payout line (payout, profit if
  right, maximum loss) is unchanged.

**Try it** (the simulated Kalshi, no keys):
1. In PowerShell at `c:\Users\stebe\dev\improvedbroccoli`: `$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`. The window opens with
   the SIMULATED KALSHI band.
2. Type `KXSYNBUSY` in the toolbar field and pick `KXSYNBUSY-TODAY-T50`. The tab shows Outcomes (the ladder of five strikes) down the
   whole left side, Candles at the top right, Book and Ticket under it, and This event under Book. There is no Strategy section, and no
   empty space where it was.
3. Hover a YES ask in the ladder: the tooltip's first line reads "Click: set this tab's ticket to buy YES at …", with no Shift+click
   line. Click it: the ticket shows that buy, and nothing is sent.
4. Clear the ticket, then Shift+click the same cell: the ticket doesn't change.
5. Arm One-click with its chip in the chart's toolbar, then Shift+click a price cell: nothing is placed, and This event lists no new
   order. Disarm One-click.

**Not done, or known:**
- The interest-rate setting stays in the settings file with no reader (its one reader was the payoff preview).
- The recorders' retention (decisions 18 and 21) is listed before the cut-over and not built yet.

## fluffyfiesta's checkpoints (history)

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

fluffyfiesta's checkpoints (CLAUDE.md, "Checkpoints to try by hand") come first, newest first. Kenning's follow as
history, under their own heading.

### 2026-11-29: an order's line is easier to grab (the owner's note on the gate's run)

**What changed** ([order-entry.md](order-entry.md), "As built (step 6)"; [screen.md](screen.md), the drag):
- **A wider reach.** With One-click armed, a press within 8 px of an order's line grabs it (it was 4 px). A press that misses the line by a
  little now still grabs it, where it used to be a click that placed a new order beside the line.
- **A thicker line.** fluffyfiesta's own order lines are 2 px thick, and so is the dashed line that shows where a drag would put the order.
  Orders placed elsewhere and the position stay 1 px.
- **A cursor that says what a press would do:**
  - up and down arrows within reach of a line you can drag;
  - not-allowed within reach of a line you can't (the position, an order placed elsewhere, a line merging several orders, or any line while
    the account view is out of date) and where two boxes overlap;
  - a hand over a ✕ or Close box.
- **How it was checked:** unit tests of the reach, the grab and the cursor; the chart's Playwright scripts, including a press 6 px off a line
  that drags it and places nothing; a fresh-eyes review at xhigh.

**Steps.** These need One-click armed, so production orders on and a resting order of yours. That makes this a production check: it
needs your approval of its exact order and worst case first, like part 2's D2 to D4.
1. Place a far resting order from the chart, as in part 2's D2. Its line is visibly thicker than before.
2. Move the pointer slowly toward the line from above. A few pixels before it reaches the line, the cursor turns into up and down arrows.
3. Press there, not on the line itself, and drag. The dashed line follows the pointer. Release: "Moved.".
4. Hover over the position line, if you hold one: the cursor shows not-allowed. Hover over a ✕: a hand.
5. Cancel the order with its ✕.

**Not done or known.**
- On a short chart with the full 0–100% axis, 8 px can be several cents. Armed, a click that near a line grabs it rather than placing; zoom
  in, or click farther from the line.

### 2026-11-28: orders from the chart (steps 5 and 6 built)

**Tried by the owner** on 2026-11-28: all six steps work ("looks good now"). Step 4 first looked broken: the owner had clicked between
the chart's historical bid and ask lines, below the bid at that moment. `42b7694` then drew the market now across the chart, and the
ticket-fill note.

**What changed** ([order-entry.md](order-entry.md), "As built (step 5): moving a resting order" and "As built (step 6): orders from the
chart"; decisions 29 points 1 and 2, and 30):
- **Moving an order.** A resting order of fluffyfiesta's can be moved by Kalshi's amend: a new price, or a smaller size, never larger, keeping its
  key and order ID. A move that would trade at once is refused. Its price is the YES price, with no side.
- **The chart.** A click on the event chart's plot buys below the market (YES at that price) or above it (NO at 100% less), rounded to whole
  cents away from the market. A click inside the spread is refused with a note.
  - **Unarmed,** a click only fills the ticket.
  - **Armed** (the chart toolbar's One-click chip; a red ONE-CLICK marker in the status line), a click places at once, but only after a clean
    preview that says it would not fill at once; a drag of an order's line moves it; the position's Close closes.
  - **A line's ✕,** at the plot's left edge, cancels its orders, armed or not. A handle acts on release, and two overlapping handles act on none.
- **The ladder and the grid** place on a price-cell click while armed, and fill the ticket otherwise. The 900 ms click guard is gone.
- **What disarms One-click.** Any stop disarms it and blocks arming: the kill switch (at the press), the latch, a tripped or unchecked order
  group, the trading lock, production orders off, the core not ready, or any of these unknown. Clearing a stop never re-arms it, and a
  restart starts disarmed.
- **Moved orders are shown where they rest:** the account view and the ticket show each own order at the price and size Kalshi lists it
  resting.
- **How it was checked:**
  - Fresh-eyes reviews at xhigh. Their findings were fixed as they recommended, including the owner-approved blocking fixes to the handles
    (decision 29 point 2's review).
  - The unit tests, and replay sequence 13 (a bid moved up a cent, then cancelled).
  - 345 mutation entries, all caught.
  - The Playwright suite, with `chart-orders.e2e.ts`.

**Steps.** These are in PowerShell at `c:\Users\stebe\dev\fluffyfiesta` and take about 5 minutes. Nothing here places an order: production
orders stay off, which also keeps One-click from arming.
1. `pnpm start`. If the status line says PRODUCTION ORDERS ON, click it to turn production orders off.
2. Open an event market with a live book. In the Candles section's toolbar, the **One-click** chip is greyed out, and its tooltip names the
   stop ("production orders are off"). There is no ONE-CLICK marker in the status line.
3. Two dashed lines run across the chart, in the bid's and the ask's colours, with their prices on the axis: the market now (the live book's
   best bid and ask). A click is judged against these, not against the blue and orange lines, which are the bid's and the ask's history.
   Click below the lower dashed line. The ticket fills with buy YES at that price, rounded down to a whole cent, and the chart says "Ticket
   set: buy YES at …¢; nothing sent.". Click above the upper dashed line: the ticket fills with buy NO at 100% less that price, rounded the
   other way.
4. Click between the two dashed lines (on a 1¢ spread, a narrow band). The chart shows "Inside the spread: click below the bid or above the
   ask." and the ticket doesn't change.
5. In the Outcomes ladder or grid, click a price cell. The ticket fills at once: there is no pause, as there was with the old click guard.
   Hover over a cell: its tooltip says the click sets the ticket and sends nothing.
6. If you hold a resting order there (from the account panel), its line on the chart has a small ✕ box at the plot's **left** edge.
   Don't press it unless you mean to cancel that order: a ✕ cancels whether One-click is armed or not.

**Not done or known.**
- Arming One-click, placing from the chart, the drag-to-move and the chart's Close all need production orders on, so they come with the
  phase gate's production check (plan step 7, part 2: [orders-check-2.md](orders-check-2.md)): a 1-contract round trip placed and closed
  from the chart, and a far resting order dragged to a new price and cancelled. Until then they are proven against the simulated Kalshi and the fake core only.
- Kalshi keeping the order ID and the client order ID across an amend, and an amended post-only order staying post-only, are unverified until
  that check ([kalshi-facts.md](kalshi-facts.md), "Amend V2").

### 2026-11-27: post-only is a toggle in the ticket (step 4 built)

**What changed** ([order-entry.md](order-entry.md), "`post_only` and orders that fill at once"; decisions 15 cut 4, 26 point 4, 28
point 4): the ticket has a **Post-only** checkbox just before Send, off by default, held per tab and never saved. With it off, a resting
order that crosses the book fills at once at up to your price; the summary says so before Send. With it on, such an order is held
back as before. Takes and Closes never go post-only, and the orders a Close puts back always do. Checked by two fresh-eyes reviews at
xhigh (clean after their minor fixes), the unit tests, a replay of a crossing order with post-only off, 326 mutation entries all
caught, and 313 Playwright scripts.

**Steps** (in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, about 5 minutes; nothing here places an order):

1. `pnpm start`. If the status line says PRODUCTION ORDERS ON, click it to turn production orders off.
2. Open an event market. The ticket shows **Post-only**, unticked, just before Send.
3. Type a buy price above the best ask. The summary adds "This order would fill at once, all or part, at your price or better,
   paying the taker’s fee; any part not filled rests at your price.", and Send stays on.
4. Tick **Post-only**. The summary warns that it would be refused, and Send is off. Untick it: Send is on again.
5. Tick it, then pick another market in the same event: it stays ticked. Open another event in a new tab: its Post-only is
   unticked. Close a tab and press Ctrl+Shift+T: the reopened ticket's Post-only is unticked.
6. With production orders off, press Send once: "Not placed: production orders are switched off." Nothing is sent.

**Not done or known.**
- Moving a resting order by amend and orders from a chart click are the next steps.
- That Kalshi takes an order with `post_only` left out as not post-only rests on its docs; production has only ever taken
  post-only orders, so the cut's production check confirms it. *(Confirmed by that check on 2026-11-28, [orders-check.md](orders-check.md), C4.)*

### 2026-11-27: orders from the chart, steps 1 to 3 built

**What changed** ([order-entry.md](order-entry.md), "The slippage limit" and "Native confirmations: gone"; decisions 15, 26 to 28):
- **Production orders stay on across restarts** once turned on (cut 6), and shard funding waits at start for the check of a group
  tripped while closed (decision 27 point 1).
- **One press sends a take or a Close** (cut 1): no "Take now / Keep" or "Close now / Keep".
- **A take or a Close goes at a limit 3 steps of the market's own price grid through the best price** (cut 3). The Take button says
  so before the press, and the fill text states the limit sent.
- **A resting order has no price band** (a book that can't be read still refuses it), and **no order asks a native question** (cut 2).
- **The event chart draws your resting orders and position** as price lines.
- Checked by fresh-eyes reviews at xhigh (all clean after their minor fixes), 18,596 unit tests, 309 Playwright scripts against
  the fake core, 321 mutation entries all caught, and the packaged set's part C (the saved setting across restarts, 81 of 81).

**Steps** (in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, about 10 minutes; nothing here places an order):

1. `pnpm start`. A saved "on" now carries across restarts, so look at the status line first: if it says PRODUCTION ORDERS ON,
   click it to turn production orders off. It says PRODUCTION ORDERS OFF.
2. **The chart:** open an event market where you hold a position or have a resting order. Your resting orders are thin lines at
   their prices, labelled with side and count (those placed on Kalshi's site dotted, "· elsewhere"). Your position is a dashed
   grey line at its average price, labelled "Position 2 NO @ 30¢" or the like.
3. **The take's label:** in the ticket, the Take button reads "Take: buy YES at 50¢, at most 53¢" (the book's own prices; "at
   least" for a sell). Under it are the cost and fee at that limit.
4. **No band:** type a resting price far from the market. The summary has no "Price band" line, and Send is held only by a price
   that would cross the book or by the caps.
5. **One press:** with production orders off, press Take once. It shows "Not taken: production orders are switched off" at once,
   with no second step. Nothing is sent.
6. **The Close:** if you hold a position, the Close button reads "Close the whole position". One press, with production orders
   off, is refused the same way.
7. **Funding:** the Account tab's funding line says "Funding stopped (production orders off)".

**Not done or known.**
- Post-only as a toggle (cut 4), moving a resting order by amend, and orders from a chart click are the phase's next steps.
- The production checks for these cuts are not run yet: their run sheet comes for your approval, order by order.
- With production orders on at start, the funding line reads "Funding waiting for the start-up check" for the first 30 s or so.

### 2026-11-27: the chart, read-only, passed its gate

**The gate passed:** the owner tried the screen in the app and approved it ("yes, it looks good"). At the gate the owner asked
for the bid and ask lines to be easier to see and to be switched off: they are drawn over the candles in colours of their own,
with a Bid/Ask chip to hide them, remembered for every chart. The test ceilings raised for the phase (decisions 24 and 25) are
frozen at their sizes: the core's at 74,814 lines, the fake core's at 4,495. Orders from the chart are next, at the owner's go.

The entry as written before the gate:


**What changed.** The chart is where an event market or a perp is read ([screen.md](screen.md), "The candle chart" and "The perp
tab"). Nothing on the order path changed.
- **An event market's chart** loads older history as you scroll it back, draws the bid and the ask as two thin lines with the trade
  candles, and, from the Candles heading's "All outcomes", shows every outcome of the event together.
- **A perp** opens from the toolbar's search in a tab of its own, chart-first: candles at 1m to 1d with the bid and ask and history on
  scroll, its price as the underlying's, the marks, the index, funding and leverage above it, and its book beside it. Read from
  Kalshi's public margin data, polled while the tab is shown.
- Checked by 299 Playwright scripts against the fake core and the unit tests, and by fresh-eyes reviews (the guarded perp wiring, and
  the phase's batched review, whose findings are all fixed).

**Steps** (in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, about 10 minutes; this is the phase's gate):

1. `pnpm start`: the window shows TRADING and PRODUCTION ORDERS OFF. Leave production orders off: nothing here places an order.
2. **An event market:** type an event's ticker in the toolbar's field (one with several outcomes, such as a bracket or a threshold
   event) and press Enter. Its Candles section draws candles, with the bid in the up colour and the ask in the down colour as thin lines.
3. **Timeframes:** click 1m, 5m, 15m, 1h, 4h and 1d in turn: each redraws.
4. **Scroll back:** drag the chart to the right, or turn the mouse wheel over it: older bars load at the left, and the view stays where
   you put it.
5. **The outcomes together:** click "All outcomes" on the Candles heading: each market's price over time, stacked for a bracket event
   or one line per market for a threshold event. Click "This market" to go back.
6. **A perp:** type `BTC` (or another underlying) in the toolbar's field: the perps come after the events, each "perp · <asset class>".
   Pick one: its tab opens, labelled with its title and ticker. The header shows the mark, the index, funding with the time to the
   next, and leverage; the chart draws in the underlying's price; the book shows the asks above the spread and the bids below.
7. **Its timeframes and history:** click its intervals, and drag its chart back: older candles load.
8. **It stays:** close the perp tab and press Ctrl+Shift+T: it comes back on its interval. Quit and start again: it is still there.

**Not done or known broken.**
- **Perps are read by polling** (the market every 5 s, the book every 2 s, candles every 30 s): the margin feed's signed handshake is
  unverified, so the live feed waits.
- **The owner's fills** on an event chart are drawn from the first read's range only, not in scrolled-back history.
- **The bid and ask are carried across minutes with no bar,** on the inference that no bar means an unchanged quote (unverified).
- **Implied-value candles** for numeric events, and orders from the chart, are later phases.
- **Tests left out for want of budget,** and four margin reads with no caller yet: in the report for your decision.

### 2026-11-27: the cut-over

**What changed.** fluffyfiesta is the app that trades. Its gate passed in production ([cutover.md](cutover.md), "The run of
2026-11-27"): far bids on shards 0, 2 and 3 placed and cancelled; the kill switch over the three order groups, with Kalshi confirming
each trigger and reset; and a 1-contract round trip closed with the one-action Close. Kenning's ledger and recordings are in
fluffyfiesta, with each older-app order's stored source rewritten to fluffyfiesta's (decision 22), so the 2026 records' runs are
fluffyfiesta's now. fluffyfiesta has its own keys, and Kenning's are deleted: Kenning is retired, its folder kept as the backup.

**Steps** (in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, about 5 minutes):

1. `git log --oneline -1` shows "The cut-over passed (2026-11-27)".
2. On Kalshi's API keys page: "fluffyfiesta read" and "fluffyfiesta trading" are listed, and no key of Kenning's.
3. `pnpm start` (in a new terminal, with no floor setting): the window shows TRADING and PRODUCTION ORDERS OFF. With production orders
   off, funding moves nothing.
4. The Account tab's Records, "Tax year 2026": the year's figures, now from the ledger Kenning kept and fluffyfiesta carries on.
5. Quit fluffyfiesta from the tray.

**Not done or known broken.**
- **The chart, read-only, is next,** at your go.
- **With production orders on, the $10 floors on shards 2 and 3 are back:** fluffyfiesta tops each up from shard 0's free cash when it
  is $1 or more under (Kenning's D42); the cash stays in your account.
- **An empty order group stays on Kalshi** on shard 2, from the start's first try ([kalshi-facts.md](kalshi-facts.md), "Order groups").
- **CLAUDE.md's status line** still says the cut-over is next: a guarded file, so its update waits for your word.
- **The records' runs keep their dates:** the December dry run once Kalshi's November statement is out, fluffyfiesta running over New
  Year's Eve, and the final run from 2027-01-01.

### 2026-11-27: the seed's gate

**What changed.** The seed is done, and its gate passed on the final tree (`ab38653`), against the simulated Kalshi, with no order
reaching Kalshi:
- **The carried tests:** 18,917 unit tests (40 s) and 287 Playwright tests pass.
- **The packaged set:** part A, 79 of 79, in 34 s on a fresh build (the fuses, a fresh profile, the strict page policy, the app ID,
  the kill switch from the tray and from the hotkey with a re-arm each, a key setup, removal and replacement, and a clean quit).
- **The money path's mutation run:** 33 scripts, 307 entries, all caught (four worktrees, about 3 minutes).

The seed brought: Kenning's tree at `7a756b1`, imported verbatim; its decision citations marked as Kenning's; the rename to
fluffyfiesta (packages, the data folder `%APPDATA%\fluffyfiesta`, the keys "fluffyfiesta read" and "fluffyfiesta trading", the app ID,
the variables); the docs carried as fluffyfiesta's, Kenning's records as history, and the perps facts in
[kalshi-facts.md](kalshi-facts.md); the research cut (decision 7); the stand-alone check extended to Kenning; decisions 18 to 22.

**Steps** (in PowerShell at `c:\Users\stebe\dev\fluffyfiesta`, about 10 minutes):

1. `git log --oneline -1` shows "The seed's gate passed (2026-11-27)" (this entry's commit).
2. `pnpm test` ends with "Tests 18917 passed | 4 skipped" in under a minute.
3. `pnpm test:ui` ends with "287 passed" (about 5 minutes).
4. `pnpm --filter @fluffyfiesta/desktop package`, then `node tools/checks/packaged/run.mts` (leave the mouse and keyboard alone for
   about a minute): it ends with "79 passed, 0 failed" and "All passed".
5. `pnpm check:mutation` ends with "33 scripts, 307 entries: 0 problem(s)".
6. `$env:FLUFFYFIESTA_SYNTHETIC = '1'; pnpm start`: fluffyfiesta opens against the simulated Kalshi. Open an event: its page has no
   Research section; Strategy sits under the outcomes and This event under the book and the ticket. Settings has no Research field.

**Not done or known broken.**
- **The cut-over is next, at your go:** new keys, the production checks, and Kenning's ledger imported with each order's stored source
  rewritten (decision 22). The import tool still reads its source folder from an argument and is retargeted then.
- **Code the cut left unused** is deleted at your word (2026-11-27), except the lockfile's optional `@opentelemetry/api`, which
  pnpm keeps as vitest's optional peer.
- **307 mutation entries,** above Kenning's cap of 300 "whenever possible" (decision 21), as carried.
- **Six code comments still cite plan sections fluffyfiesta's plan doesn't have** (in the protocol, the records requests and section,
  and the key setup); the nine in the ledger now cite docs/ledger.md.

## Kenning's checkpoints (carried as history)

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo).*

Steps the owner tries by hand (decision 7, carrying KaDesk's D7 point 8), newest first. A checkpoint is written at each batched
review, whenever something becomes usable for the first time, and before each gate. Each says what changed in plain words, gives
numbered steps with the exact commands and what each should show (about 10 minutes, against the simulated Kalshi or the fake core,
never production unless it's a production check the owner approved with its orders and worst-case cost, decision 26), and lists
what isn't done or is known to be broken. KaDesk's checkpoints stay in KaDesk's repo.

### 2026-11-27: the benchmark's live research, built (decision 71, arm B)

**What changed.** `node tools/research/claude-benchmark.mts live` lists coming events of the approved series (from Kalshi's public
data) for you to pick. At each pick's forecast time it notes Kalshi's quotes on this PC and asks Claude Haiku 5.5, Sonnet 5.5 and
Opus 5.5 to research the event on the web (Kalshi's, Polymarket's, PredictIt's and Manifold's sites blocked) and submit a forecast;
once the events have settled, `collect` scores them beside Kalshi's price at that moment and Friday's block made nearest it
(Kenning's plan, "Benchmarking Claude against Friday, in detail", "Built (arm B)"). Also today: a crypto block asked before its
event opens now holds the markets nearest Friday's own price (Friday updated to `c0567f6`), and the replay leaves out blocks with no
market quoted.

**Try it** (about 10 minutes of your time; the tool then runs until the last pick's forecast is sent; it spends real money on your
Anthropic account, $5 reserved an event while it runs and likely well under that spent, and places no order):

1. With Kenning open, in PowerShell at `c:\Users\stebe\dev\Kenning`: `node tools/research/claude-benchmark.mts live`. It lists up to 6
   coming closes a series, numbered, each with its close and when its forecast would be sent: "now", or for an hourly crypto event 15
   minutes after it opens.
2. Pick a small first sample: say one 5 PM ET crypto event (KXBTCD's, KXETHD's, KXBTC's or KXETH's, forecast "now"), the next hourly
   KXBTCD event and tomorrow's KXHIGHNY event. Type their numbers, such as `1,4,9`.
3. It checks the prompts hold no Kalshi text and shows what each event reserves and what's spent of the $25 cap. Answer `y`, then
   type your Anthropic API key at the hidden prompt.
4. As each forecast is sent, open that event's tab in Kenning, so Friday makes a block for `collect` to pair. Each model's line shows
   its outcome, its searches and fetches and its cost. If a line reads `errored (the API answered 400: ...)` on every model, paste it
   to Claude: the tool has already tried the other request shapes.
5. Once the events have settled (crypto minutes after its close, a daily high the morning after):
   `node tools/research/claude-benchmark.mts collect <the run file it named>`. It needs no key. Paste the summary: the scores per
   category, Friday paired with how many events, and per model the average searches, fetches, tokens and cost a forecast.

**Not done.** The docs don't settle whether Haiku 5.5 takes the web tools' newer versions: the tool tries them first and falls back
on a refusal, and the summary says which each model used. A first sample this small says nothing about which forecaster is better; it
sets the cost of a larger one. Each model's conversation is held to its budget (Haiku $0.50, Sonnet $1.50, Opus $3); Ctrl+C stops the
run and keeps what was sent, and an event cut off mid-way keeps its $5 reserved as spent.

### 2026-11-27: the Claude benchmark's replay, built (decision 71)

**What changed.** A tool that asks Claude Haiku 5.5, Sonnet 5.5 and Opus 5.5 to forecast the events Friday has already researched and
Kalshi has settled, and scores them beside Friday's code and Kalshi's price (Kenning's plan, "Benchmarking Claude against Friday, in
detail", "Built"). Each model gets the same facts Friday's code had, Kalshi's removed, as of when Friday made the block; code prices each
market from the forecast; nothing reaches a block, a suggestion or an order. This first try is the handful the plan asks for: two events a
category, to see what a reply costs before the full run.

**Try it** (about 10 minutes, on this PC; it spends real money on your Anthropic account, at most about $1 here, and places no order):

1. In PowerShell at `c:\Users\stebe\dev\Kenning`: `node tools/research/claude-benchmark.mts replay --handful`. Kenning can be running:
   the research store is only read. It lists, per category, how many settled events it found and why others were left out (weather and
   crypto should have some; economics has none settled before December).
2. Answer `y` to count the tokens, and type your Anthropic API key at the hidden prompt (the one you used for the Haiku comparison). It
   checks the requests hold no Kalshi text, then shows the inputs' cost, the worst case (every reply at its 12,000-token limit) and what
   is spent so far of the $25 cap.
3. Answer `y` to send. It waits for the three batches (a handful usually takes minutes; up to an hour is normal). Ctrl+C is safe: then
   `node tools/research/claude-benchmark.mts collect <the run file it named>` finishes it.
4. The summary: per category, each forecaster's Brier score and log loss (lower is better), each model minus Friday and minus Kalshi's
   price with its ± spread, the 90% ranges held, the refusals, each model's average tokens a reply and what was spent. Paste it to Claude:
   it has totals only. The average output tokens set the full run's cost.

**Not done.** Arm B, the live research with web search, comes after this measurement. Two blocks a category say nothing about which
forecaster is better: the full replay (20 a category) waits for weather and economics to have settled events enough, from mid-December.

### 2026-11-27: Bitcoin's and Ether's range events proven, so their figures show

**What changed.** A range event (one market per price band, KXBTC and KXETH) shows its fair chances, the payoff preview and the
Strategy section's cards only once Kenning proves its bands cover every possible settled value exactly once. That needs the series'
resolution, how finely the value is reported. The resolutions file now gives KXBTC and KXETH $0.01: the contract terms don't say the
60-second average is rounded, but every settled value of their newest 10 events is to the cent, and the proof checks that on the past
results it reads once a run ([kalshi-facts.md](kalshi-facts.md), "The value's resolution"). Before trusting the cent, the proof reads the series' past
results. It read one page of 200 settled markets (and one older page), which on events of 188 to 300 markets reached 2 to 4 events
of the 10 it needs. It now follows Kalshi's pages until it has 10 events, up to 20 pages: about 10 for KXBTC and 15 for KXETH, once
per series per run, in the background. A series of a few markets an event, such as the temperature series, still reads one page.

**Try it** (about 2 minutes, in your usual run of Kenning: viewing only, no orders). The simulated Kalshi has no proven range event
to try it on: its second set, which has one (`KXSYNCOIN`), is served only to tests, since nothing reads the `KENNING_SYNTHETIC_EVENTS`
switch its comments name, and none of the default set's series has a resolution (corrected 2026-11-27; this step first sent the owner
to `KXSYNCOIN-DAY`, which the search doesn't find).

1. Open `KXBTC-26NOV2717` (fallback: the next hourly KXBTC event, or `KXETH-26NOV2717`). For a few seconds, while the past results
   come in, the Strategy section may say "Not supported"; then the fair chances and the cards show.
2. On a range event "above" and "below" take one leg per band. The 5 PM event has $500 bands (50 markets), so every card prices:
   "above" from $62,000 was 24 legs (seen 2026-11-27). An hourly event (`KXBTC-26NOV27HH`) has $100 bands (188 markets): there the
   default "above" and "below" targets, about 94 bands, are more than a payoff's 40 legs, so those two cards show "more legs than the
   preview takes (40)" where the best and worst case would be, and their narrowing rows price the narrower targets from 40 bands
   down. A one-leg "above $X" is KXBTCD's market.

**Not done.** Other range series (the S&P 500, CPI and so on) still need their entries ([open-items.md](open-items.md)).

### 2026-11-26: research's crypto unit, built (decision 70)

**What changed.** Friday can now research Kalshi's Bitcoin and Ether markets, hourly and at 5 PM, above a strike or in a range
(Kenning's research.md, "As built (the crypto unit)"). Code rebuilds a stand-in for CF Benchmarks' index from five exchanges'
public prices (Coinbase, Kraken, Bitstamp, Gemini, Crypto.com; Bullish refuses this country and LMAX Digital's book isn't public),
measures the volatility from Bitstamp's candles, and reads Deribit's implied volatility from Coinbase's copy for a second column,
"Implied". It keeps a record of Kalshi's settled value at each hour's close against each exchange's price, which corrects each one's
offset and measures the stand-in's own error. Every source waits for your approval with its terms (five are terms risks). The model
proposes each series' mapping from Kalshi's rules, checked against code's table and against the rules' own words. Code makes the
chances (uncalibrated). Nothing here places or changes an order.

**Steps** (about 15 minutes; step 2 by Claude at your word; the rest by you):

1. **Kenning's side against the fake core:** `pnpm -s test:ui research-crypto.e2e.ts`. 1 passed: the proposed mapping's lines (Index,
   Asset: Bitcoin, Rounding: to the cent), approving it, then the chances, the "Implied" column and dollar values such as $60,455.38.
2. **Update Friday** (Claude, at your word): `powershell -File deploy\friday\update.ps1` on this PC. It ends with the service answering
   `401` on `/v1/health`.
3. **The extraction test, twice** (you, on Friday's screen, signed in as Strata's account):
   `& "C:\Program Files\KenningResearch\node\node.exe" "C:\Program Files\KenningResearch\service.mjs" extraction-test`, twice. Each
   ends `PASS: …` with its report. The jobs are `research-jobs-11` (14 crypto mapping items and 3 context items join the set): until
   two passes stand, the model proposes no mapping and writes no context.
4. **The Haiku comparison** (you, on this PC): `node tools/research/haiku-compare.mts <the first report, copied from Friday>`, with the
   Anthropic API key at its hidden prompt (a few cents). Friday's run no more than 3 points below Haiku on the critical fields.
5. **Bitcoin above a strike** (you): `pnpm start` at `c:\Users\stebe\dev\Kenning` (or the installed app). Type `KXBTCD` in the toolbar's
   field: the series panel lists its open events; pick the next hour's. Research lists the sources waiting: read each one's terms and
   approve Coinbase, Kraken, Bitstamp, Gemini, Crypto.com and Deribit's volatility index (all but Bitstamp are terms risks: a second
   click each; at least three exchanges are needed). Kalshi's data is already approved. Refresh: the mapping for `KXBTCD` is proposed:
   "Index: CF Benchmarks' Bitcoin Real-Time Index (BRTI)", "Asset: Bitcoin", how the value is made (the simple average of the sixty
   seconds before the close), how the markets read, "Rounding: to the cent", "Settles on: CF Benchmarks", and the rules' sentence
   quoted. Approve it if it matches Kalshi's rules. Refresh: about 60 markets around the money, each with its chance and range, the
   "Implied" column beside them, "uncalibrated", the method "Stand-in $… from 5 venues, spread …% to the close", and the facts naming
   each exchange's mid price. The first asks are graded thin (a short volatility history and no record yet), so no suggestions.
6. **Ether in a range:** type `KXETH`, pick the next hour's event; approve its mapping ("Index: CF Benchmarks' Ethereum Real-Time Index
   (ERTI)", markets "between the two strikes, both included"); Refresh: chances on the ranges, the edge markets included.
7. **After an hour's close:** Refresh again: the facts gain "A settled value" and each exchange's "price in the minute before a close";
   after two days of volatility history the grade rises to moderate and suggestions can appear.

**Not done or known limits.**
- The record's report for the gate (the stand-in's error, the ranges held, the paper record): built the same day, run on Friday with
  `& "C:\Program Files\KenningResearch\node\node.exe" "C:\Program Files\KenningResearch\service.mjs" record-report` (it needs no
  key, so Claude can run it over SSH at your word); the blocks made before that update carry no 90% range.
- The chances are uncalibrated until the record scores them; the volatility cap and the held level are the first things to change if
  the 90% ranges hold too rarely (Kenning's research.md, "To watch in the record").
- The 15-minute markets, the monthly and yearly highs and lows, other coins and the crypto news feeds aren't built.

### 2026-11-26: the Form 8949 export (the records phase's step 5)

**What changed.** "Export Form 8949…" in the Records section writes the year's Form 8949 rows to CSV, Excel or both ([ledger.md](ledger.md),
"As built (the Form 8949 export, the records phase's step 5)"; decision 67): each row rounded to the cent, dates mm/dd/yyyy, box C then
box F, then the totals. It uses the ledger export's dialog; nothing is sent to Kalshi.

**Steps** (in Kenning on this PC, with your own ledger; no orders; about 10 minutes):

1. Close Kenning if it's running, then at `c:\Users\stebe\dev\Kenning`: `pnpm start`. Account tab, Records, "Tax year 2026".
2. Click "Export Form 8949…": the dialog is headed "Export Form 8949 for 2026", the name is `form-8949-2026`, both formats are ticked,
   and the line reads "N rows for 2026" (N should be the year's "Lots" total in the table above), with a count of the year's problems
   after it if there are any (they're the ones in the year's list).
3. Export. The done line names `form-8949-2026.csv` and `form-8949-2026.xlsx`; "Show in folder" opens Explorer on them.
4. Open the Excel file: the header kept in view, one row per lot (box C first), mm/dd/yyyy dates, the money as numbers to two decimals,
   then a blank row and three bold totals (box C, box F, in all).
5. The total row's (h) gain or loss should be within a few cents of the year's "Gain or loss" total on the page (the export sums the
   rows' cents; the page's figure is exact). Its (d) and (e) likewise against the page's proceeds and cost basis.
6. Open the CSV in a text editor: the same rows, comma-separated.
7. Choose 2025 and export: the dialog is headed for 2025 and named `form-8949-2025` (it may have few or no rows).
8. Tell me: the row count from step 2, whether the totals in step 5 are within a few cents, and anything that looks wrong (no figures).

**The run of 2026-11-26** (the owner's; verdicts only): the export's totals right against the page; checked again after the records
cleanup (decision 68: the Records requests in one module), with the year's figures, the check and the export all answering as before.
Complete.

**Not done or known limits.**
- The records phase's runs: the December dry run (the backfill, the check and this export), the year's end, and the final run in January.
- No tax advice: the files are data for you and your tax preparer.

### 2026-11-25: the check against Kalshi's file (the records phase's step 4)

**What changed.** The Records section can check a year's lots against Kalshi's yearly transactions CSV ([ledger.md](ledger.md), "As
built (the check against Kalshi's file, the records phase's step 4)"). Main opens the file, the core reads it and matches each of
Kalshi's rows to one of Kenning's lots; nothing is written, and nothing from the file is logged or kept.
1. "Check against Kalshi's file…" at the end of the year's figures: an Open dialog for a .csv file (20 MB at most).
2. The result: the file's rows for the year and the last day it covers (the end of the month of its latest close, since Kalshi updates
   its statement on the first of each month), the counts (matched, different, only Kalshi's, only Kenning's), the totals both ways
   with whether they agree within $0.01, the credits with what Kalshi's Tax Info page should show, Kalshi's subtrader IDs and the
   subaccounts they matched, the rows not compared, and the lots that need a look (with what differs).

**Steps** (in Kenning on this PC, with your own file from Kalshi's site; no orders; about 10 minutes):

1. On kalshi.com, under Account, the Tax Info page: download the 2026 transactions file (the CSV). Keep it on this PC.
2. Close Kenning if it's running, then at `c:\Users\stebe\dev\Kenning`: `pnpm start`. Account tab, Records, "Tax year 2026".
3. Click "Check against Kalshi's file…", choose the file. The line shows "Checking <name>…", then the result.
4. The first line: "<name>: N rows for 2026, through 2026-10-31." (October, since November's statement comes on December 1st), and how
   many of Kenning's lots closed after it aren't compared (your November trades).
5. The counts line: matched, different, only Kalshi's, only Kenning's. A first run may show differences: they're what the dry run is
   for.
6. The totals: Kalshi's and Kenning's P&L with fees, before fees, and the fees, and whether they agree within $0.01. Compare
   "Kalshi's Tax Info page should show …" with that page's figure.
7. The subtrader line(s): which subaccount Kalshi's rows matched (0, if you've only used the main account).
8. Open "N lots need a look", if it's there. Tell me how many of each kind (different, only Kalshi's, only Kenning's) and, for the
   different ones, which figures differ (entry or exit price, open or close fee, P&L, opened or closed time) and roughly by how much
   (for example "close fee, by about $0.0001", or "closed, by a few seconds"), without tickers.
9. Open "N rows couldn't be compared", if it's there: the reasons, without the values.
10. Tell me the counts from steps 4 to 9 (counts and kinds only, no rows).

**The run of 2026-11-25** (the owner's, against Kalshi's 2026 file downloaded that day; counts only): 29 rows for 2026, through
2026-11-30 (the file held November's closes), every row read; 29 matched, none different, none only Kalshi's or only Kenning's; the
totals agree within $0.01; two subtraders, 28 rows matched to subaccount 0 and 1 row to subaccount 1. The
two subtrader IDs shared their first 8 characters, so the page now shows the first 8 and the last 4 (the whole ID on hover).

**Not done or known limits.**
- The Form 8949 export is next (the records phase's step 5).
- Unverified until this run: whether Kalshi's times carry fractions of a second, whether a settled lot's close time is the settlement
  time Kenning holds, and how Kalshi orders fills with the same time.
- Matched lots are counted, not listed.

### 2026-11-25: the year's figures (the records phase's step 3)

**What changed.** The Records section shows a tax year's figures, worked out from the whole ledger each time ([ledger.md](ledger.md),
"As built (the year's figures, the records phase's step 3)"). Nothing is sent to Kalshi; the one thing written is the interest you type in.
1. "Tax year" (2026 first) with Refresh, and a table: lots, proceeds, cost basis and gain or loss, for short term (C), long term (F) and the
   total. Gains and losses are in the up and down colours.
2. Lines under it: the gain before fees, the fees, the credits and rewards (only applied credits are added; pending or failed ones are
   counted beside them), the lots still open, and that deposits, withdrawals and transfers aren't counted.
3. The interest from Kalshi's 1099-INT: type it in and Save. It's kept in the ledger, and each save is a new version.
4. What the lots couldn't square in the whole history, if anything, in a list that opens.

**Steps** (in Kenning on this PC, against your own ledger; no orders, about 10 minutes):

1. Close Kenning if it's running, then at `c:\Users\stebe\dev\Kenning`: `pnpm start`. Open the Account tab. The Records section starts with
   "Tax year 2026", the table and the lines under it. Note roughly how long "Working out the year's figures…" shows (the core reads the
   whole ledger each time).
2. The total row's "Lots" is the number of 2026 Form 8949 rows (a lot closed in parts is several). Compare the 2026 "Gain or loss" total with
   Kalshi's Tax Info page for 2026 (it runs through the end of October until December 1st's update). They won't match exactly yet: Kalshi's
   figure includes credits, and November's trades aren't in it. The check against Kalshi's file comes next.
3. "Gain or loss before fees" less "Fees" equals the total's "Gain or loss".
4. The credits line: its total and how many are applied. If Kalshi shows rewards on your account, they should be here.
5. "Still open": the lots behind what you hold now (a position bought in several fills is several lots; 2026 is the current year).
6. Open the list under the lines, if there is one ("N things the lots couldn't square"). Tell me how many, and which kinds of sentence
   appear (for example "couldn't be read", "appears twice", "Kalshi settled … the lots held …", "still open after the market settled"),
   without the tickers or IDs.
7. If you held anything in 2025, choose 2025 in the list: its figures show, and "Still open at the year's end" counts what you held over
   New Year.
8. Back on 2026, type 1.23 in the interest box and Save: "Typed in on <today>." Then clear the box and Save: "Not typed in yet." (The real
   figure goes in when Kalshi's 1099-INT arrives.) Type 1.234 and Save: the line asks for dollars and cents, and nothing is saved.
9. Click "Read my history from Kalshi": when it finishes, the figures are worked out again (the status line shows "Working out the year's
   figures…" for a moment).
10. Tell me the counts from steps 2, 4, 5 and 6 (counts only), the time from step 1, and anything that looks wrong.

**Not done or known limits.**
- The Form 8949 export and the check against Kalshi's transactions file are the next steps.
- The page shows money to the cent; hover over a figure with more than cents for the exact one. How the Form 8949 export rounds is
  decided with it.
- Kalshi's Tax Info figure includes credits; the check adds them before comparing (decision 65 point 4).

### 2026-11-25: the records backfill (the records phase's step 2)

**What changed.** The ledger can read your whole history from Kalshi ([ledger.md](ledger.md), "As built (the backfill, the records
phase's step 2)"). It only reads from Kalshi and only adds to the ledger; no order is placed and no row already there changes.
1. "Read my history from Kalshi" in the Account tab's Records section: every fill Kalshi has (both its tiers, all subaccounts, back to
   the first), recorded as the fill catch-up records one; then, for each market you traded with no settlement record, the market's result.
2. A line below the button shows the step while it runs (polled each second), with Cancel; then the counts.

**Steps** (in Kenning on this PC; a read of your own production data, no orders; the run takes a few minutes, mostly one read per market):

1. Close Kenning if it's running, then at `c:\Users\stebe\dev\Kenning`: `pnpm start`. In the Account tab's Records section: "Read my
   history from Kalshi" and the line "Reads every fill Kalshi has, and the results of markets you traded, into the ledger. Only reads from
   Kalshi."
2. Click it. The line moves through "Reading fills from Kalshi: N so far…", "Reading fills from Kalshi's older records: N so far…" and
   "Reading market results: X of Y"; Cancel shows; the button greys.
3. When it ends: "Read N fills (M new) and K market results (S not settled yet or not found), at HH:MM." M is the fills from before the
   ledger began (your trading before KaDesk). Extra sentences appear only if there are fills Kalshi sent that couldn't be read, market
   reads that failed (read again for those) or results dated from a market's close.
4. Click it again: the fills are all known now ("0 new") and no market is read twice.
5. "Export the ledger…" and open the file: your fills now start with your first trade on Kalshi, and there are more settlements. (The
   lots, the report and the check against Kalshi's file come in the next steps.)
6. Tell me the counts from step 3 (only the counts), and whether any extra sentence appeared.

**Not done or known limits.**
- The lots, the Form 8949 rows and the summary aren't on the page yet (steps 3 to 5 of the records phase).
- A market still open has no result yet; it's counted as not settled and read again by a later run.
- If Kalshi can't be reached, five failed market reads in a row stop the run; read again later.

### 2026-11-25: the ledger export (decision 66)

**What changed.** The whole ledger can be exported at any time from the Account tab ([ledger.md](ledger.md), "As built (the ledger
export, Kenning's decision 66)"). Nothing changes what an order does; the files stay on this PC.
1. A Records section at the end of the Account tab's status column, with "Export the ledger…".
2. The dialog: CSV and Excel boxes (at least one stays ticked), the folder (the last used, else Documents; Browse…), the name as
   today's date, the row count. An existing file asks before it's replaced; afterwards "Show in folder".
3. One table of every fill, settlement, credit, deposit, withdrawal and transfer, oldest first, with its time in Eastern and UTC.

**Steps** (about 10 minutes, in Kenning on this PC; no step places an order):

1. With Kenning closed, at `c:\Users\stebe\dev\Kenning`: `pnpm start`. Open the Account tab: "Records" is at the end of the status
   column, with "Export the ledger…".
2. Click it. Both formats are ticked, the folder is your Documents folder, the name is today's date, and the files line reads
   "→ <date>.csv, <date>.xlsx"; the count line gives the ledger's rows and their first and last dates.
3. Untick CSV: the Excel box greys (one must stay). Tick CSV again. Click Browse…, pick a folder of your own (say a new
   `Documents\Kenning exports`): it shows in the Folder line.
4. Click Export: "Exported N rows: <date>.csv, <date>.xlsx". Click "Show in folder": Explorer opens on the CSV.
5. Open the .xlsx in Excel: one sheet, "Ledger", a bold header row, your fills, settlements and other records oldest first; Count,
   Price, Amount and Fee are numbers. Open the .csv in Excel: the same table.
6. In the sheet, check a sale you remember: its Side is the side you sold, at your price. Fills Kenning read back from Kalshi (not
   heard live) show the note "buy or sale not recorded; …" with Action blank; settlements have Fee blank and "trade fees already paid …"
   in the note.
7. Export again with the same name: it asks "Replace <date>.csv and <date>.xlsx?"; Back returns to the form; Export then Replace
   writes them again.
8. Type a name with a colon (`a:b`): Export greys, with a line saying why. Close the dialog.
9. Close Kenning and export again after a restart: the folder is the one you used last.

**Not done or known limits.**
- Fills read back from Kalshi's REST API carry no buy or sale; they're flagged in the note until the records phase's lots work it out.
- At most 100,000 rows (the Excel writer holds the app while it works, about 3 s at that size).
- Nothing from the files reaches Claude: say how the export looked, never paste rows.

### 2026-11-25: a series panel and following a series (decision 63)

**What changed.** A series can be opened and followed from the search (Kenning's plan, "A series panel and following a series, in
detail"; [screen.md](screen.md), "As built"). Display, one read of Kalshi's public events when a panel opens, and the workspace file:
nothing changes what an order does.
1. Typing a series' ticker (`KXHIGHNY`, any case) shows the series as the first row of the results; Enter opens its panel over the page:
   its open events, then its upcoming ones, read from Kalshi, each with its status, when it closes or opens, and its number of markets.
2. A click on a row opens that event on its busiest market (a Ctrl+click the other way) and closes the panel; the star on a row makes
   the event a favorite.
3. "Follow the series" puts it in the favorites, below the events, with how many of its events are open; a click there reopens its panel.
   A new event of it opening is a quiet alert and a dot on the star button (looked at each minute in the catalog, which is up to 15
   minutes behind Kalshi).
4. Both lists sort (decision 63 point 5): Added or Kalshi's order, Name, Closes (soonest first; favorite rows show "closes …") and
   Held (most contracts first; a held event shows "YES 3", "NO 2" or "YES 2 · NO 2"). Each choice is kept.

**Steps** (about 10 minutes, in Kenning on this PC; no step places an order):

1. With Kenning closed, at `c:\Users\stebe\dev\Kenning`: `pnpm start`.
2. Type `kxhighny` in the search field. The first row is the series ("series · its events"), and beside the field: "Enter shows the
   series' events". Press Enter: the panel covers the page under the toolbar, headed by New York's daily high series, listing
   `KXHIGHNY-26NOV25` and `KXHIGHNY-26NOV26`, each "open" with "closes …" and its markets (Kalshi lists no upcoming one for this series
   today).
3. Click `KXHIGHNY-26NOV26`'s name: the panel closes and its tab opens on its busiest market, with the chart drawn.
4. Type `KXBTC15M` and press Enter: one open event, then the upcoming ones ("opens …", a quarter of an hour apart), and a line saying the
   list may be incomplete (Kalshi lists more than 100 ahead). Press Esc: the panel closes.
5. Open `KXHIGHNY`'s panel again. Click "Follow the series": its star fills. Click a row's star: it fills. Close the panel with ✕.
6. Open the favorites (the star button beside the alerts): "Series" lists `KXHIGHNY` with "looking…", then "2 open" (or however many are
   open) within a minute; the starred event is listed under "Events". Click the series' name: its panel opens, "Follow the series" filled.
7. In the favorites, tick `KXHIGHNY` and click "Remove selected": it goes, and in its panel "Follow the series" is empty again. Follow it
   once more for step 12.
8. Close Kenning and start it again: the followed series and the starred event are kept.
9. Star `KXCPI-26NOV` and `KXFEDDECISION-26DEC` too (from their tabs), and any event you hold contracts in (the Account tab lists your
   positions). In the favorites, "Sort:" sits at the top with Added pressed. Closes: the soonest-closing event first, each row with
   "closes …". Name: by title. Held: the event you hold first, with its contracts per side ("YES 3", say), the others after.
10. In `KXBTC15M`'s panel: Closes and Name reorder the rows; Kalshi's order puts them back. Leave Held chosen in the favorites and
    Name in the panel, restart Kenning: both choices are kept.
11. In the favorites, the events come first and the series after. "Show: Series · Events" sits beside Sort, both pressed. Click
    Events: only the series are left, and clicking Series then does nothing (the last group shown). Click Events again: both are back.
    Click Series and restart Kenning: only the events show, Series still off.
12. Later (no need to wait now): when Kalshi opens `KXHIGHNY-26NOV27` and the catalog's next sync sees it (within 15 minutes), Alerts holds
    a quiet "… is open, new in …" and the star button a dot until you open the list.

**Not done or known limits.**
- A followed series' open events come from the catalog, up to 15 minutes behind the panel, so an event seen open in the panel can
  still alert as new shortly after following.
- An event whose markets pause and reopen alerts again; a series with 200 or more open events raises no alert.
- The panel reads at most 100 open and 100 upcoming events.

### 2026-11-25: search history and favorites (decision 58)

**What changed.** Two additions to the toolbar (Kenning's plan, "Search history and favorites, in detail"; [screen.md](screen.md),
"As built"). Display and the workspace file only: nothing changes what an order does.
1. A clock button left of the search field lists the last 20 events you opened, newest first, with title, ticker and status. A click
   opens one (a Ctrl+click or a middle-click the other way); ✕ forgets one; "Clear history" empties it.
2. A star after the title in an event tab's header makes the event a favorite. A star button beside the alerts lists them (50 at most)
   with each one's status; ✕, tick boxes with "Remove selected", "Remove all closed" and "Remove all settled".
3. Statuses come from Kenning's catalog (synced from Kalshi every 15 minutes), looked at each minute; a change is a quiet alert and a dot
   on the star button. Both lists are kept with your tabs.
Also today: a Ctrl+click on a search result opens the other way (`2481d63`), and economics blocks list FRED without its key (`c1027db`).

**Steps** (about 10 minutes, in Kenning on this PC; no step places an order):

1. With Kenning closed, at `c:\Users\stebe\dev\Kenning`: `pnpm start`. Left of the search field: a clock button; beside the alerts: a
   star button.
2. Open `KXCPI-26NOV`, then `KXU3-26NOV`, from the field. Click the clock: `KXU3-26NOV` first, then `KXCPI-26NOV`, each with its title
   and "open".
3. Click the `KXCPI-26NOV` row: it comes back (in the tab in view, with Replace). Ctrl+click the `KXU3-26NOV` row: it opens in a new tab.
4. ✕ on one row: it goes. "Clear history": "No events opened yet." Open an event again: it's listed.
5. On `KXCPI-26NOV`'s tab, click the star after the title: it fills. Click the star button in the toolbar: `KXCPI-26NOV` is listed,
   "looking…" and then "open" within a few seconds.
6. Open and star `KXFEDDECISION-26DEC` too. In the favorites list, tick it and click "Remove selected": it goes, and the star on its
   tab empties. "Remove all closed" and "Remove all settled" are greyed while every favorite is open.
7. Open and star `KXHIGHNY-26NOV25` (New York's high today; it closes at 23:00 your time). After the close and the catalog's next sync
   (within 15 minutes), with Kenning running or at its next start: Alerts holds a quiet "… is now closed (was open)", the star button has
   a dot until you open the list, and the list says "closed". "Remove all closed" then takes it off.
8. Close Kenning and start it again: the history and the favorites are kept.

**Not done or known limits.**
- A status is as fresh as the catalog's last sync (every 15 minutes), not the live feed.
- The history lists only events opened since this change; an event opened before it isn't there.
- A history row's status is looked up each time the list opens; nothing raises an alert for the history.

### 2026-11-25: research's economics cut, built (decision 57)

**What changed.** Friday can now research Kalshi's CPI, jobs and Fed events as it does New York's daily high (Kenning's research.md,
"As built (the economics cut)"). Code reads seven sources, each waiting for your approval with its terms (three are recorded risks:
the Chicago Fed's "not for private gain", the Atlanta Fed's "personal and educational purposes only", Forex Factory's unread terms).
The model proposes each series' mapping from Kalshi's rules, checked against code's table. Code makes the chances (uncalibrated).
The Fed's markets show two estimates side by side: the Atlanta Fed tracker's, and "Bills". Rows graded thin show their chance with no
suggestion. Nothing here places or changes an order.

**Steps** (about 15 minutes; steps 1 and 2, and the restart after step 3, by Claude at your word; the rest by you):

1. **Update Friday** (Claude, at your word): `powershell -File deploy\friday\update.ps1` on this PC. It ends with the service answering
   `401` on `/v1/health`.
2. **The contact address** (Claude, over `ssh friday`, after step 1): `"contact"` in `C:\Program Files\KenningResearch\config.json` (kept
   by every update) set to the address you chose, then the task restarted (`schtasks /End` and `/Run` on
   "Kenning research (start at boot)"). The service starts (`401` again).
3. **FRED's key** (you, on Friday's own screen, signed in as Strata's account, PowerShell not elevated; not over SSH, which can't
   unseal the keys): paste this line, then type the key at the hidden prompt:
   `$s = Read-Host "FRED key" -AsSecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) | & "C:\Program Files\KenningResearch\node\node.exe" "C:\Program Files\KenningResearch\service.mjs" store-secret fred-key } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }`
   It says the secret is stored; a malformed key is refused without being shown. Then Claude restarts the task as in step 2.
4. **The extraction test, twice** (you, on Friday's screen as in step 3):
   `& "C:\Program Files\KenningResearch\node\node.exe" "C:\Program Files\KenningResearch\service.mjs" extraction-test`, twice. Each
   ends `PASS: …` with its report. The jobs are `research-jobs-10`: until two passes stand, the model proposes no mapping and writes no
   context.
5. **The Haiku comparison** (you, on this PC): `node tools/research/haiku-compare.mts <the first report, copied from Friday>`, with the
   Anthropic API key at its hidden prompt (a few cents). Friday's run no more than 3 points below Haiku on the critical fields.
6. **Kenning** (you): `pnpm start` at `c:\Users\stebe\dev\Kenning` (or the installed app). Type `KXCPI-26NOV` in the toolbar's field
   and pick it. Research lists the sources waiting: approve the Cleveland Fed and FRED after reading their terms (Kalshi's data is
   already approved). Refresh: the mapping for `KXCPI` is proposed: "CPI-U all items, one-month change", BLS's CPI release, seasonally
   adjusted, one decimal, "the single-decimal value BLS publishes", with the rules' words quoted. Approve it if it matches Kalshi's
   rules. Refresh: each market's chance and range, "uncalibrated", the method "Cleveland Fed nowcast …, spread from N past misses",
   and the sources with FRED's notice and the Cleveland Fed's credit beneath.
7. **Jobs:** `KXU3-26NOV`: approve the Chicago Fed (a terms risk: a second click) and Forex Factory (also a risk) or refuse it (U-3
   runs without it); approve the mapping; Refresh: chances centred on the Chicago Fed's forecast, graded thin with no suggestion until
   its history is long enough. Fallback: `KXPAYROLLS-26NOV` (needs Forex Factory's consensus).
8. **The Fed:** `KXFEDDECISION-26DEC` (the meeting of 2026-12-09): approve the Fed Board and the Atlanta Fed (a risk); approve the
   mapping; Refresh: five outcomes, each with the tracker's chance and, in the "Bills" column, the bills' chance. Fallback: `KXFED-26DEC`.

**Not done or known limits.**
- The track record isn't scoring economics yet, so every chance is uncalibrated.
- Payrolls has no consensus log until Forex Factory has been read for some weeks, so its spread uses the no-change forecast's misses
  (wider, thin, no suggestion).
- The Fed's tracker estimate is thin when its window starts more than 7 days after the meeting (it then spans a later meeting).
- BLS's API is in the table but nothing reads it yet. *(Since decision 60, 2026-11-25: it cross-checks FRED's newest first print.)*
- The Chicago Fed forecast's history began in 2025-09: 14 months, enough to size U-3's spread but thin.

### 2026-11-24: the UI/UX refinement, all ten items (decision 53)

**What changed.** The screens you trade from, as you picked them from the review of 2026-11-24 (Kenning's plan, "The UI/UX
refinement, in detail"; [screen.md](screen.md), "As built", "The refinement"). Display only: nothing changes what an order does.
1. The page zooms to fill the window (about 133% on yours); Ctrl+= and Ctrl+- step it, Ctrl+0 fits again, and it's remembered.
2. The event's header says its title once; the Outcomes heading doesn't repeat it.
3. Tabs are named in words ("High temp New York City, Nov 25 · 49° to 50°").
4. Research leads with the chances and the suggestion; an approved mapping and the sources fold into a line; "uncalibrated" once.
5. The distribution fills its space, with its labels in the heading (no overlaps) and plainer words.
6. The candle chart's axis fits the market (a 3¢ market is no longer a flat line); "0–100%" is one click away, beside YES/NO.
7. The book fills its section with as many levels as fit; depth sizes are whole contracts ("14,117", "<1", "123k").
8. Strategy says "Best case" and "Worst case".
9. The Account tab opens with Cash and Portfolio value, then positions by name with the bid, value and unrealised P&L (at the best
   bid, decision 54), and orders by name; Cancel is unchanged.
10. Search lists events, each with its markets in words beneath.
Also: the event's chart and Strategy no longer blank with "missed a message" while the feed is live (the lifecycle fix, 338a8cc).

**Steps** (about 10 minutes, in Kenning on this PC; no step places an order; step 9 is the Account commit's approved check):

1. With Kenning closed, at `c:\Users\stebe\dev\Kenning`: `pnpm start`. The page fills the window; the text is larger than before.
2. Press Ctrl+- twice: the page shrinks in steps. Ctrl+0: it fills the window again. Close and restart later: your choice is kept.
3. Type `new york high` in the toolbar's field: one row per event (its words, ticker and status), its markets beneath in words; the
   count line sits above the rows. Pick an event row: its tab opens; its label reads in words.
4. On that tab: the header says the title once. The Outcomes table fits without scrolling sideways; sizes are whole numbers.
5. The distribution under the table fills the rest of the section; its heading reads "Market-implied … median … expected range …";
   nothing overlaps in the plot. Leave it a few minutes: it no longer blanks with "missed a message" while the status line says LIVE.
6. The candle chart: a cheap market's candles fill the chart's height. Click "0–100%": the whole scale; click "Fit": back.
7. The book fills its section, best levels on the spread. Strategy's cards say "Best case" and "Worst case".
8. Research: the chances and the suggestion come first; "Mapping approved ▸" and "N sources ▸" open on a click.
9. The Account tab: Cash and Portfolio value at the top, with their age. Compare them with Kalshi's site (Portfolio). Compare one
   position's value (contracts × the bid on your side) and P&L with the site's. Should one differ, say which and by how much.
10. Search for the event again and pick its row with its tab open: the tab comes forward and keeps the market you had selected.

**Not done or known:**
- The figures need the core's balance read: a second or two after the Account tab first opens they show "—", then the amounts.
- Search still takes about half a second on the full catalog (it did before); matching the event's title too was left out for speed.
- A position beyond the first 40 shows no value; names beyond the first 60 show their ticker.
- The test budgets were raised for this phase (decision 54) and are frozen again when it ends.

### 2026-11-24: research's first cut, built and tried against the fake core

**What changed.** Kenning has its research service and a Research section on each event's page (Kenning's research.md, "As built
(the first cut)"; decision 48). Weather's daily highs are the first category. Nothing is installed on Friday yet, and no block has
been made from real data.
- **The service** (`apps/research`, for Friday): an HTTP door behind a service key; fetching through a fixed source table, with address
  checks, politeness and a health tracker; the weather collector and estimate (always marked uncalibrated); the model's three jobs with
  code checking each answer; and the extraction test. Every source, Kalshi's public data included, waits for your approval in Kenning.
- **Kalshi's real rules:** on 2026-11-24 all 24 daily-high series settle "according to The Weather Company" on the high at the station
  whose climate-report code they name ([kalshi-facts.md](kalshi-facts.md)). The mapping's checks now take that form (the estimate
  still reads the NWS report, which TWC's figure equalled on 410 of 411 station-days), and 24 of the extraction test's plain mapping
  items are in it. All 48 rules texts read that day pass the checks with a correct answer.
- **Kenning's side:** a research client process that alone holds Friday's address and key, ⚙'s Research (Friday) settings, the Research
  section (the mapping and sources to approve, the chances and ranges, the context, the suggestions, the sources), and a note to Friday
  of each order placed from a tab (an exit is noted as "none", decision 49).
- **The setup package** (`deploy/friday`): `build.mts` builds the bundle with a pinned Node; `setup.ps1` installs it on Friday;
  `update.ps1` updates it at your word.

**Steps** (about 10 minutes, on this PC; nothing reaches Friday or Kalshi):

1. The service's and the client's unit tests: `pnpm -s test apps/research packages/research-client` at `c:\Users\stebe\dev\Kenning`.
   All pass.
2. The mapping's checks on Kalshi's form: `pnpm -s test apps/research/src/model/jobs.test.ts`. All pass, among them "passes Kalshi's
   form" and eight "refuses Kalshi's form with ..." (among them a minimum temperature, a low with the high set aside, a dew point,
   The Weather Company as a reference only, two settlement sources, a company of a like name and a place that isn't the code's station).
3. The Research section against the fake core: `pnpm -s test:ui research.e2e.ts`. 4 passed: the block (uncalibrated, a chance and
   range, the context, a source, a suggestion), approving a proposed mapping, a category with no estimate, and answers held back
   while an ask is on its way.
4. In PowerShell: `$env:KENNING_SYNTHETIC = '1'; pnpm start`. Type `KXSYNBUSY`, pick `KXSYNBUSY-TODAY-T50`. The tab's Research section
   says Friday isn't set up in Kenning (Settings: Research).
5. Click ⚙. Under Research (Friday), type the address `http://127.0.0.1:8091` and the key `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`
   (43 a's, a made-up key; the simulated run keeps its own folder, so your real settings aren't touched). Save: "Saved." and "Key set".
6. Close ⚙ and click Refresh in the Research section: "Friday couldn't be reached" (nothing listens there).
7. Back in ⚙, click "Remove key and address" twice: "Cleared." and "No key". Close the window, then `Remove-Item Env:KENNING_SYNTHETIC`.
8. Build the setup package: `node deploy/friday/build.mts`. It downloads Node v24.22.3 (or uses its cached copy), says its hash matches
   the pin, and ends with "bundle ready: ...\deploy\friday\out\bundle". Don't copy it to Friday yet: that's the gate's first step.

**Not done or known broken.**
- **The gate** isn't run: the service installed on Friday, the sources and a weather mapping approved in Kenning, the extraction test
  passed twice on Friday (plus the Haiku comparison here), and a weather event's block on its page with sources, context and an
  estimate marked uncalibrated.
- **Strata's identity** in Friday's config is a placeholder until setup reads it from Strata and you confirm it; until then the service
  refuses the model.
- **The packaged set** hasn't been run with the new research client process.
- **The estimate is uncalibrated** and stays marked so until the scores phase has a record to judge it by (decision 36).

### 2026-11-23: the page of tabs, built and tried against the simulated Kalshi

**What changed.** The window is now one tab per event ([screen.md](screen.md), "As built"), and it replaces the seed's grid of seven
sections. Nothing in it has been tried in production.
- **The page:** a toolbar with one market field (its label says what Enter does), a strip of tabs (the pinned Account tab, then up to
  10 event tabs), and one page per event: the outcomes (the ladder, the grid or a one-row table), the candles, the book, the ticket, the
  strategy, a research placeholder and This event. Hidden tabs stay mounted, so a typed ticket or legs survive a switch. The open tabs
  come back after a restart.
- **The candle chart** (new, on Lightweight Charts): six intervals, a YES/NO view, and your fills as markers at their price.
- **The take order** (decision 46): a Take button beside Send that buys at the best ask or sells at the best bid at once, behind its own
  "Take now / Keep" step. Built and tested against the fake core only; its production check ([take-check.md](take-check.md)) is still
  to be approved.
- **Each tab's label** shows its contracts and its P&L marked at the price you could close at now; **the toolbar** counts open orders and
  the day's cost against its cap; **alerts** mark tabs (● activity, ! interrupting, ⚠ stale feed), and fills, refusals, trips and stale
  feeds beep and flash the taskbar; **⚙** holds the global settings; the track record moved to the Account tab.
- **Review fixes:** each part of a tab reports what it has at stake in its own slot (an account update could clear the ticket's), a stale
  P&L shows "—", settings can't be saved before they're read, and a position closed by a settlement is a quiet mark. A take that filled
  nothing stops counting as open at once; one with fills once the feed has delivered them (decision 46, amended a third time).

**Steps** (about 10 minutes, against the simulated Kalshi; no order reaches Kalshi):

1. The page's unit tests: `pnpm -s test packages/ui` at `c:\Users\stebe\dev\Kenning`. All pass.
2. The take's core tests: `pnpm -s test packages/core/src/ticket/ticket-take-end.test.ts packages/core/src/gateway`. All pass: a take
   that fills in full, in part or not at all ends its order in the store at once, and a take is never resent.
3. In PowerShell at `c:\Users\stebe\dev\Kenning`: `$env:KENNING_SYNTHETIC = '1'; pnpm start`. The window opens maximized, with the
   SIMULATED KALSHI band and the Account tab (status, account, track record). The field's label reads "↵ new tab".
4. Type `KXSYNBUSY` in the toolbar field and pick `KXSYNBUSY-TODAY-T50`. A tab for `KXSYNBUSY-TODAY` opens with the ladder of five
   strikes, the candles of T50, its book and its ticket. Click 1h, then 1d: the candles redraw. Click NO: every candle flips.
5. Click another strike's row in the ladder: the chart, the book and the ticket follow it. Click a price in the ladder: the ticket fills
   with it, and a click on the ticket in the next second does nothing.
6. Type `KXSYNQUIET` and press Ctrl+Enter: a second tab opens (Ctrl+Enter does the opposite of the label for one pick). Ctrl+1 shows the
   Account tab, Ctrl+Tab goes on to the next tab.
7. Type a price in the second tab's ticket, then Ctrl+W: it asks once, naming the typed ticket. Close it, then Ctrl+Shift+T: the tab comes
   back, without the typed ticket.
8. Click ⚙: the settings open. Set "A pick in the field" to "Open a new tab": the field's label reads "↵ new tab".
9. Close the window and run step 3's command again: the open tabs come back, in order, with their markets and intervals.
10. Clear the setting before any real run: `Remove-Item Env:KENNING_SYNTHETIC`.

**Not done or known broken.**
- **The take's production check** isn't approved or run. Whether Kalshi accepts the order group on an immediate-or-cancel order, and
  whether it counts such a fill against the group, are unverified until then ([order-entry.md](order-entry.md)).
- **The page phase's gate** (a production trade from a tab's ladder, with candles on screen and a second tab showing its mark; the
  packaged set under 5 minutes) isn't run. Part A of the packaged set passes on the new page (79 of 79, in 29 s); part C hasn't been run
  since the page changed.
- **Research** is a placeholder until the research phase, and packages (in This event and the alerts) come with the synthetic options
  phase. The fair-probability method is shown in ⚙, not set there: the core keeps it per event.
- **The take has 2 mutation entries,** not the 5 planned, to stay within the cap of 300 (the owner accepted the 2).

### 2026-11-23: shard funding, built and tried against the simulated Kalshi

**What changed.** Kenning can now move cash between shards 0, 2 and 3 itself (decision 42, D44), and the trading key has a new, safer
fallback. Both are built and tested against the simulated Kalshi; nothing has been tried in production, and funding stays off until you
set up the keys again with the money key.
- **Funding:** a floor of $10 on shards 2 and 3 topped up as needed, and an order that its shard can't pay for waits (up to 10 s) while
  Kenning moves the shortfall, then goes only if the shard shows the cash; a move that is refused, over a limit or too slow leaves the
  order unsent with the reason on the ticket. Limits: $25 a move, $100 a day, shards 0, 2 and 3 only, and every move waits for the
  production-orders setting. The latch, the trading lock and a missing money key stop every move. The account section has a funding line.
- **The trading key's cancels-only use:** a trading key whose saved scopes go beyond the trading list, or whose fingerprint doesn't match,
  is used for cancels only (D44): cancels, the kill switch's sweep and the never-flip guard still work, and every new order is refused
  `cancels-only`.
- **Review fixes** (D44): cash leaving a source shard is counted, the cash view counts Kenning's own orders and moves since it was read,
  the read load is cut, and the floor never tops a shard up twice.

**Steps** (about 10 minutes, no order reaches Kalshi):

1. The funding unit tests: `pnpm -s test packages/core/src/funding` at `c:\Users\stebe\dev\Kenning`. All pass (nine files: the limits,
   the journal, the transfer client, the cash view, the mover, the plan, the watch, the floor and the assembled object).
2. The gateway's funding and cancels-only tests: `pnpm -s test packages/core/src/gateway/gateway-funding.test.ts
   packages/core/src/gateway/gateway-cancels-only.test.ts`. All pass: an order on a short shard waits for its move and is re-checked, a
   refused, late or over-limit move leaves it unsent, a closing-only order skips funding, and a cancels-only key sends no new order.
3. The funding line in the page: `pnpm -s test:ui funding.e2e.ts` (nothing else running; Playwright uses the dev server's port). It passes: the
   line shows the shards' cash and what was moved today, then "Funding stopped (latched)", then "Funding off: ...", then no line at all.
4. Start Kenning as it is today: `pnpm start` at `c:\Users\stebe\dev\Kenning`, with the trade-only key you have now. In the account section
   the funding line reads "Funding off: Kenning's key can't move cash between shards, or the account isn't the primary one (set up the
   keys again to turn it on)". Orders work as before (the ticket's checks, the PRODUCTION ORDERS OFF band until you turn them on from the
   tray), and no cash moves.

**Not done or known broken.**
- **The key rotation and the production check F1 to F4** (the floor's first top-up and its timing, an order on a short shard, a move that
  takes too long, and the stops) are not done. They are approved (decision 45; [funding-check.md](funding-check.md), with a shard-2
  market and its fallback) and run by you (decision 26); until the rotation funding is off in every real run.
- **F3b's wait** (how long an order waits for its move) starts at 10 s and is to be chosen from F2's measured latency.
- **The ticket's waiting sentence isn't built:** while an order waits for its move only the funding line says so ("moving cash for an
  order"); the ticket shows its refusals (`funding-short`, `funding-timeout`, `funding-source`, `funding-limit`, `funding-off`) but not the wait.
- **The one-action Close with a cancels-only key** cancels the far-side orders before it refuses the close (the Close's cancels are allowed
  with that key, and its sell is not).
- **Whether Kalshi's `balance` subtracts resting orders, when a move's source is debited and how long a move takes** are unverified until F2
  and F3a ([kalshi-facts.md](kalshi-facts.md), "Exchange indexes").

### 2026-11-23: the log file for CMTrace

**What changed.** Every line main prints to its terminal, main's own and the core's, also goes to a daily file,
`%LOCALAPPDATA%\Kenning\logs\kenning-YYYY-MM-DD.log`, in CMTrace's line format: the time, the part that wrote it (main or core) and a
severity (errors red, refusals and warnings yellow). Event lines only, never account data; files older than 30 days are deleted. A
simulated run writes nothing. The file never holds anything up: the kill switch, the hotkey, quitting and the core never wait on it.
The core's lines reach main as messages (its own output stays on its console), so the core can't stall on main.

**Steps** (about 5 minutes):

1. Start Kenning as usual (`pnpm start` at `c:\Users\stebe\dev\Kenning`).
2. Open `%LOCALAPPDATA%\Kenning\logs\kenning-<today>.log` in CMTrace: the start-up lines show with component `main` or `core`, the same text
   as the terminal; `latch at start: not latched` is plain, not yellow.
3. Press the kill switch and re-arm (no order resting): the `kill switch pressed`, trigger and reset lines appear in CMTrace as they happen,
   the latch line yellow.
4. Quit Kenning: the last lines of the run (the shutdown) are in the file.

**Not done or known broken.**
- **The very last `[main] exiting` line** may not reach the file: writing it would mean waiting on the file at the exit.
- **Uncaught exceptions and direct writes to standard output** aren't in the file; only `console.log`, `error`, `warn` and `info` are.

### 2026-11-23: the cut-over

**What changed.** Kenning is the app you trade from (decision 8). KaDesk is closed down, its data imported, its keys deleted on Kalshi's
site. Kenning holds its own keys and a group on each of shards 0, 2 and 3, and passed every check of the cut-over's gate in production:
far orders on three shards; the kill switch tripping all three groups, confirmed by Kalshi, and the re-arm resetting them; Kalshi's read
finding the groups on shards 2 and 3; and a real round trip closed with the one-action Close, recorded in the ledger
([cutover.md](cutover.md), "The run of 2026-11-23").

**Steps** (about 5 minutes, no orders):

1. `pnpm start` in a terminal at `c:\Users\stebe\dev\Kenning`: the window shows PRODUCTION, TRADING and LIVE, and starts not latched (the
   latch file now exists). The terminal shows `order group: Kalshi still has the group main holds` for index 0, 2 and 3.
2. Production orders start off: the band says PRODUCTION ORDERS OFF until you turn them on from the tray.
3. The account section shows your positions and today's ended orders as Kalshi lists them.

**Not done or known broken.**
- **The ticket can't buy at the ask:** it sends only resting post-only orders; only the Close fills at once. A decision for the page
  phase's ticket. (Superseded 2026-11-27 by decision 15's cut 4; the take, Kenning's decision 46, had already filled at once from the ticket.)
- **Cash on shards 2 and 3 is moved by hand** until the shard-funding step (decision 42), next.
- **Logs go only to the terminal;** a log file for CMTrace is proposed.
- **A group on shard 2 or 3 that a read can't find is still kept, never replaced** (decision 39); check C showed reads do find them, so
  that rule can change (a change brought to you; [open-items.md](open-items.md)). Changed later the same day: decision 39's amendment.

### 2026-11-23: the seed's gate

**What changed.** The seed is done, and its gate passed on the final tree (`2fe3bad`), against the simulated Kalshi, with no order
reaching Kalshi:
- **The carried tests:** 17,332 unit tests and 174 Playwright tests pass.
- **The packaged set:** part A, 75 of 75, in 25 s on a fresh build (the bands, all seven sections, the kill switch from the button and the
  hotkey with a re-arm each, a key setup, removal and replacement, and a clean quit).
- **The money path's mutation run:** 31 scripts, 299 entries, all caught.

The seed brought: the import and the rename; decisions 38 to 43; the cuts (the production-orders constant, the mutation scripts, the
subaccount steps, the demo environment, Dockview); one order group per exchange index; the cut-over's run sheet and data import tool;
and the `ws` security update.

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 10 minutes):

1. `git log --oneline -1` shows "The seed's gate passed (2026-11-23)" (this entry's commit), and the one before it "The ws security update:
   8.23.0".
2. `pnpm test` ends with "Tests 17332 passed | 4 skipped" in under a minute.
3. `pnpm test:ui` ends with "174 passed".
4. `pnpm --filter @kenning/desktop package`, then `node tools/checks/packaged/run.mts` (leave the mouse and keyboard alone for about a
   minute): it ends with "All passed" and "75 passed, 0 failed".
5. `pnpm check:mutation` ends with "31 scripts, 299 entries: 0 problem(s)".

**Not done or known broken.**
- **The cut-over is next** ([cutover.md](cutover.md), approved, decision 43). Before it, your part: $2 on each of shards 2 and 3 on
  Kalshi's Exchange Indexes page, the one-off full-access key ready, and no position held in the gate's markets.
- **The non-money tests aren't trimmed to the budgets yet:** the hook reports them through the page phase and enforces them from its gate
  (decision 23).
- **The packaged checks run at the window's default 1280×800**, not 1920×1000 ([open-items.md](open-items.md)), to settle before the page
  phase's gate.

### 2026-11-23: the cut-over's data import tool

**What changed.** The one-off tool that brings KaDesk's production data into Kenning at the cut-over (decisions 8 and 43;
`tools/import/data-import.mts`, run by you once, in step 2 of [cutover.md](cutover.md)).
- **What it copies:** KaDesk's ledger, its market data (with the track record's snapshots and the recorded depth), the snapshots file and
  the raw recordings. None of your state files (your choice), no keys, latch, lock, settings or backups.
- **How:** each database is copied whole and consistently through a staging copy, never opened in KaDesk's folder, which is never
  written to. Everything is built beside Kenning's folder and moved into place only when every check is equal: counts, sums, a digest of
  every ledger row, the schema, and each file's size and hash.
- **When it refuses:** Kenning already has production data, the source has no ledger, a file is from another environment or a newer
  version, a database wasn't closed cleanly, or a source file changes during the run (KaDesk still running).

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 5 minutes):

1. `git log --oneline -1` shows "The cut-over's data import tool (decisions 8 and 43)".
2. `pnpm -s test tools/import/data-import.test.mts` ends with "41 passed": every refusal, a full import on synthetic data with every check
   equal, and KaDesk's side left byte for byte as it was.
3. Optional, a rehearsal on your real data: quit KaDesk (tray: Quit), then
   `node tools/import/data-import.mts --from "$env:APPDATA\KaDesk" --dry-run`. It lists ledger.db, marketdata.db, snapshots.jsonl and the
   raw files, and ends with `import: dry run, N files would be copied`. It writes nothing in either folder (it checks the databases on a
   temporary copy it deletes). The numbers are yours to read.

**Not done or known broken.**
- **The real import waits for the cut-over** (step 2 of the run sheet), after KaDesk's kill switch and quit, and before Kenning's first
  start in production.
- **A staging folder whose removal fails** is named on screen and in the report rather than tested; Windows wouldn't refuse a delete on cue
  in a test.

### 2026-11-23: one order group per exchange index

**What changed.** Kenning keeps an order group on each of Kalshi's exchange shards 0, 2 and 3, each at 3 contracts in any 15 seconds
(decisions 6, 18 and 39).
- **Every resting order carries the group of its own market's shard,** so markets on shards 2 and 3 (crypto and commodities; tennis,
  baseball and basketball) take resting orders. A market that doesn't say its shard, or one on shard 1 (combos), is refused.
- **Every group call names its shard,** and main keeps each group's shard beside its ID (the latch file's version 2), so the kill switch
  triggers, and the re-arm resets, every group on its own shard. The signature covers the path, never the shard.
- **Any group's trip stops every new order at once.**
- **Kalshi's cash refusals read in plain words** (decision 40). You keep cash on shards 2 and 3 yourself, on Kalshi's Exchange Indexes page.

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 5 minutes):

1. `git log --oneline -1` shows "One order group per exchange index (decisions 6, 18, 39 and 40)".
2. `pnpm test` ends with "Tests 17291 passed | 4 skipped" in under a minute.
3. `pnpm -s test packages/core/src/test-support/replay/order-replay-11.test.ts` ends with "1 passed": the core makes a group on shards 0
   and 3, and each resting order carries its own market's group.
4. `pnpm -s test apps/desktop/src/order-group-calls.test.ts apps/desktop/src/key-service.test.ts` ends with "217 passed": the trigger and
   the reset name the group's shard, the signature leaves it out, and a shard that isn't known is never counted done.
5. `pnpm check:mutation` ends with "31 scripts, 299 entries: 0 problem(s)" (the run before this commit caught all 299).
6. `pnpm test:ui` ends with "174 passed".

**Not done or known broken.**
- **Nothing has been tried against Kalshi.** The production check decision 39 waits on ([open-items.md](open-items.md)) comes at the
  cut-over: whether a read with no shard finds a group on shard 2 or 3, and whether a trigger reaches a group on shard 2. Until then a group
  on shard 2 or 3 that a read can't find is kept, never replaced.
- **Fund shards 2 and 3 before trading there** (decision 40): Kalshi refuses an order on a shard without cash.
- **Still to come in the seed:** the `ws` update (2026-11-26), the packaged set, and the gate.

### 2026-11-23: the fixed page (the Dockview cut)

**What changed.** The window's movable panels are gone (decision 41).
- **Gone:** Dockview, the "+" panel menu, the tabs, the colour link groups and the saved layouts. Nothing about the page is saved across
  a restart; an old `workspaces.json` is left on disk and never read.
- **The page:** below the bands, a fixed grid of seven sections, always visible, each scrolling inside itself; the window never scrolls.
  Top left, the market (ticker box, book and ticket); in the middle, the event grid over the payoff preview; on the right, the ladder.
  Along the bottom: the keys and status, the track record and the account.
- **Each view has its own market search,** and the views no longer follow each other.
- **The one link left:** a Shift+click on a price in the grid or the ladder adds a leg to the payoff preview, which moves to that event.
  A plain click fills the ticket, as before.

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 10 minutes):

1. `git log --oneline -1` shows "The Dockview cut: a fixed page of seven sections (decision 41)".
2. `pnpm test` ends with "Tests 17161 passed | 4 skipped" in under a minute.
3. `git grep -n -i dockview -- packages apps tools pnpm-lock.yaml pnpm-workspace.yaml` prints nothing.
4. `pnpm test:ui` ends with "174 passed".
5. `pnpm test:ui window-scroll.e2e.ts --headed` opens a browser twice for a few seconds, at 1920×1000 and at 1264×761: the bands on
   top and the seven sections below, with a 40-row ladder scrolling inside its own section. It ends with "2 passed".

**Not done or known broken.**
- **The ticket's Send button can sit below the market section's fold** at 1920×1000 when every band shows, so that section scrolls to
  reach it. The page phase replaces this grid with the page screen.md describes.
- **The packaged checks run at the window's default 1280×800,** not at the 1920×1000 the plan names ([open-items.md](open-items.md),
  "The window"). Found in this cut's review; not changed.
- **Still to come in the seed:** one order group per exchange index (decisions 6 and 39, to you before it's committed), the `ws` update
  (2026-11-26), the packaged set, and the gate.

### 2026-11-23: production only

**What changed.** The demo environment's code is gone (decision 28): Kenning knows one environment, production, and tests use the
simulated Kalshi.
- **Gone:** the environment file and switch, the DEMO band, demo's $100 cap (the day's cap is $10 in every run), and every demo check.
- **The packaged set:** part B (a real demo order) is gone too. Part A now runs as simulated production.
- **Still refused at run time:** a demo address (`kalshi.co`) and an environment that isn't production.
- **Kept for the cut-over's import:** the production folders and file names, and the ledger's acceptance of KaDesk's demo rows.

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 5 minutes):

1. `git log --oneline -1` shows "The demo cut: production only (decision 28)".
2. `pnpm test` ends with "Tests 17381 passed | 4 skipped" in under a minute.
3. `git grep -n -E "DEMO_DAILY_CAP|switchEnvironment|environment\.json|KENNING_DEMO_|gateway-demo-" -- packages apps tools` prints
   nothing.
4. `pnpm test:ui` ends with "178 passed": every window test runs in production, with the red PRODUCTION band.
5. `pnpm check:mutation` still ends with "29 scripts, 293 entries: 0 problem(s)".

**Not done or known broken.**
- **The app hasn't been started since the cut.** The packaged set's part A (simulated production) runs before the gate. Until Kenning
  has its keys (the cut-over's step 4), start it only against the simulated Kalshi.
- **Still to come in the seed:** the Dockview cut, one order group per exchange index (decision 6, to the owner), the `ws` update
  (2026-11-26), the packaged set, and the gate.

### 2026-11-23: the constant, the mutation cut and the subaccount steps

**What changed.** Three changes since the import, each reviewed fresh-eyes:
- **The production-orders constant is gone** (decision 38). Production orders go only while your tray setting is on, and it starts off
  in every run. The app behaves as before, since the constant was on.
- **The mutation scripts cover the money path only** (decision 22): 29 scripts, 293 entries, all caught in the last run. That run
  takes about 4 minutes in two worktrees.
- **KaDesk's retired subaccount steps are gone:** no setup or return step in the Keys panel, the quit box, the IPC or main. The key
  setup, removal and trading account are as before; with no subaccount named, Kenning trades in the primary account.

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 5 minutes):

1. `git log --oneline -4` shows "The subaccount steps are cut", "The mutation cut: 293 entries on the money path (decision 22)" and
   "Decision 38: the production-orders constant is removed" on top.
2. `pnpm test` ends with "Tests 19772 passed | 5 skipped" in under a minute.
3. `pnpm check:mutation` ends with "29 scripts, 293 entries: 0 problem(s)".
4. `git grep -n -i -E "PRODUCTION_ORDERS_ENABLED|setupStep|returnStep" -- packages apps` prints nothing.
5. `pnpm test:ui markers.e2e.ts bands.e2e.ts` ends with "67 passed": the page's production-orders marker follows your setting alone.

**Not done or known broken.**
- **Still to cut:** the demo environment's code (decision 28) and Dockview with its link groups and saved workspaces. **Don't start
  the app yet** (`pnpm start`): the demo environment is still in.
- **Still to come in the seed:** one order group per exchange index (decision 6, to the owner), the `ws` update (2026-11-26), the
  packaged set against the simulated Kalshi, and the gate.
- **CI runs again** while the repo is public (your temporary fix for GitHub billing).

### 2026-11-23: the seed's import

**What changed.** Kenning's repo exists (`NaviCentral/Kenning`, private). Its first commit is KaDesk's code at `c5186a8`, byte for
byte; the next two mark KaDesk's decision citations as history and rename everything to Kenning. The docs are Kenning's own
([import.md](import.md) says where each came from). Nothing runs differently from KaDesk yet: the demo environment's code, Dockview
and the subaccount steps are still in, and are cut next.

**Steps** (in a terminal at `c:\Users\stebe\dev\Kenning`, about 5 minutes):

1. `git log --oneline` shows three commits, starting with "The import: KaDesk's tree at c5186a8 (tag kenning-import), verbatim".
2. `git rev-parse 1333645^{tree}` and `git -C c:/Users/stebe/dev/KaDesk rev-parse kenning-import^{tree}` print the same hash
   (`342ce73…`): the import is KaDesk's tree, byte for byte.
3. `pnpm install --frozen-lockfile --prefer-offline` ends with "Done", and `node_modules/@kenning` holds the eight packages.
4. `pnpm typecheck` prints nothing past its command line.
5. `pnpm test` ends with "Tests 20459 passed | 5 skipped" in under a minute.
6. `pnpm check:links`, `pnpm check:standalone` and `pnpm check:mutation` each end with "0 broken link(s)" or "0 problem(s)".

**Not done or known broken.**
- **CI doesn't run:** GitHub refused to start the jobs on 2026-11-23 ("recent account payments have failed or your spending limit
  needs to be increased"). The pre-push hook runs the same checks locally.
- **Don't start the app yet** (`pnpm start`): it still carries KaDesk's demo environment and subaccount steps until the cuts land.
