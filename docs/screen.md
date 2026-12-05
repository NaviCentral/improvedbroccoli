# The screen

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

improvedbroccoli's screen is one page per event. This doc holds its rules. It was built in Kenning's page phase (to 2026-12-06): one tab per event
holding KaDesk's sections (the event grid or the ladder, the order book, the ticket (cut by decision 53), the payoff cards and risk graph (cut by decision 19), the account panel and
the market picker) and a new candle chart, laid out by the page itself: nothing on it can be moved, docked or added. What was built, and
where it differs from the rules below, is under As built. **Since decision 53 (2026-12-02) the app places no orders:** the ticket, the one-click
and chart order handles, the ladder's and grid's order clicks, the account panel's Cancel, the kill switch and its markers are gone, and the
page shows the account read-only; the owner trades on Kalshi's own site. Where a rule below named them, the rule says what remains.

**Kenning's seed's page,** which the tabs replaced, was a fixed grid of seven sections always on screen, each view with its own market search,
and nothing about the page saved across a restart (Kenning's decision 41).

Kenning's decisions behind the page are 2 (the tab and layout rules), 3 and 4 (the candle chart) and 7 (guarded changes). See
Kenning's plan and its decision log.

## The fit

improvedbroccoli runs on the primary workstation, the PC the owner trades from, on a screen of at least 1920×1080 at 100% scaling. The owner's two
screens are 2560×1440, so a maximized window gives the page about 2560×1340.

- **The page is laid out for a 1920×1000 inner area,** and scales to the window (Kenning's decision 53): at fit, the default, the zoom factor is
  min(width/1920, height/1000), kept between 0.8 and 2 and fitted again when the window is resized, so the owner's page is that layout at
  about 133%. Ctrl+= and Ctrl+- step the zoom by 10% and Ctrl+0 returns to fit; the choice (fit or a fixed factor) is kept in the window's
  local storage. The development build's View > Zoom menu changes the same factor, but at fit the page fits again at once, so the menu's
  zoom holds only under a fixed choice. The window opens maximized. The Playwright checks run
  at the 1920×1000 inner size, and the packaged checks at the screen's own maximized size (see Testing the window).
- **The window itself never scrolls.** A section whose content is longer than its space (a 40-strike ladder, say) scrolls inside
  itself, as KaDesk's panels do. That also holds on a smaller screen.
- **The layout: one tab in view, or up to four in a grid** (the parity phase's slice 4; decision 60, 194a), chosen from the layout
  menu at the strip's end: two side by side or stacked, three (one on the left, two stacked on the right) or four.
  - Each cell shows an open tab and keeps its place. A tab that replaces the tab in view (a pick), or comes into view as it closes,
    takes its cell; else a tab opened goes to an empty cell, and a tab picked from the strip takes the cell of the tab in view. A cell
    freed (its tab closed, the shape grown) takes the most recently viewed tab not shown, in place, the other charts staying put; one
    nothing can fill goes, the cells after it moving up. A cell with no tab says a tab opened shows there.
  - A press in a cell makes its tab the one in view, outlined in the accent: its keys and the side panel's sections are its.
  - The Account tab shows alone; the grid comes back when another tab is picked.
  - **Sync** (195a), two switches in the layout menu, off to start. **Crosshair:** the pointer on one chart shows a crosshair on each
    other chart in view, at the bar holding its time (a 1h chart's 10:00 bar for a 5m chart's 10:30), at the same price on the same
    instrument and view, else (or pointed at in an indicator's pane) at that bar's close; none on a chart where that bar is out of
    view. **Date range:** a scroll or zoom of the owner's own shows the same span of time on
    each other chart, as TradingView's date range sync does, so a 1h chart beside a 5m one shows the same hours in fewer, wider bars;
    each reads the older bars it lacks, as the owner's own scroll would. A chart's own fit (a new interval, a reload) is not followed:
    the others take its span at the next scroll.
  - **Saved layouts** (196a), in the layout menu: Save layout… keeps the grid's shape and its cells' tabs (one tab in view, that tab)
    under a name, each tab with its instrument, interval, chart type and indicators but not its detectors' switches; a name used again
    replaces the layout (the name box suggests one not yet used, and says when the name typed would replace one); at most 20. Save
    layout… is off while the Account tab is in view. Opening one puts its tabs in its grid, the first in view: an open tab showing the same chart (the
    same instrument, market and view, interval, type and indicators) is used as it is, the others open as new tabs, and every open tab
    stays, so opening a layout twice opens nothing twice. When its new tabs don't fit under the cap, nothing opens and the note says
    so. Delete a layout asks first; its tabs stay open.
  - The shape, the cells' tabs, the sync switches and the saved layouts are kept with the workspace. There are no per-tab layouts and
    no link groups.

  What survives a restart is the open tabs, in order, each with a small state (see Settings), the grid and its sync switches.

## The page

```
┌ [Event or market…  ↵ replaces tab]                    orders 3 · alerts 2            ⚙ ┐
├ [Account] [KXHIGHNY-26NOV23 +2 +$1.30 ●] [KXBTCD-… −1 −$0.40] [KXFED-… ⚠]          ▾ ─┤
│ NYC high temp, Nov 23 ★ · closes in 6h 12m · open │ 1m 5m 15m 1h 4h 1d │ YES NO │ Bid/Ask │ Fit 0–100% │ This market All outcomes │
├─────────────────────────────────────────────────────────────────────────┬────────────────┤
│                                                                         │ ▾ Outcomes     │
│                                                                         │ (ladder, grid  │
│   the chart of the selected market (or all the outcomes)                │  or one row)   │
│                                                                         ├────────────────┤
│                                                                         │ ▾ Book         │
│                                                                         ├────────────────┤
│                                                                         │ ▾ Account      │
│                                                                         ├────────────────┤
│                                                                         │ ▾ Favorites    │
│                                                                         ├────────────────┤
│                                                                         │ ▾ Detections   │
├─────────────────────────────────────────────────────────────────────────┴────────────────┤
│ LIVE  KEYS: READ-ONLY                                                                    │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

- **The top row is the toolbar,** then the tab strip; **the bottom row is the status line** (Kenning's decision 50): the live feed at the far left, the other markers after it: the pause marker (Kalshi's exchange status), the keys chip (KEYS: READ-ONLY, KEYS: PUBLIC DATA ONLY, KEYS UNAVAILABLE or KEY STATUS UNKNOWN) and, in a simulated run, SIMULATED KALSHI. *(Until Kenning's decision 50 the top row was the status band.)* The KILL SWITCH button and its STOPPING chip and note, the order groups' chips (Kenning's decision 62), the TRADING / LOCKED and CAPS widgets (Kenning's decision 55), the ONE-CLICK marker and the tray: removed by decision 53 (2026-12-02).
- **A tab is chart-first** (decision 54, the chart-first window's step 2, 2026-12-02): a top bar across the tab and the chart filling the
  rest of it. The event tab's top bar holds the headline (the title with the favorite star, Kalshi's sub-title when it adds words, the
  close and the status), then the chart's controls: the interval chips, the YES/NO view, the chart type, the Bid/Ask chip, the price axis's Fit / 0–100%
  and, for an event of more than one market, Show: "This market" or "All outcomes". The chart carries no controls of its own.
- **The side panel** (decision 54) is a column at the right of the tab host holding what left the tabs, as sections: first the ones the
  active tab provides, in its order (an event tab's are Outcomes and Book; a perp tab's is Book), then the page's own on every tab
  (the chart-first window's step 3), in this order: Account, Favorites and Detections. So the panel is drawn on every tab, the Account
  tab included, where it shows Favorites and Detections only (that tab is the account). Each section folds shut by its heading; the
  separator under an open section drags up and down (or moves by the arrow keys when focused) to move height between it and the next
  open section, a folded one between them moving along, and a double-click puts both back at their own shares (the chart-first window's
  step 6, the owner's ask of 2026-12-03; kept by section id, as the folds are, each as a multiplier of the section's own default share, so a
  drag means the same on every tab);
  the panel collapses to a thin strip of the sections' titles and its width is dragged at its left edge (or stepped with the arrow keys on
  the separator); the choice is the window's, kept with the workspace. The tab keeps owning the data its sections show: a hidden tab's
  sections leave the panel and read nothing. The page's sections stay as they are across a change of tab.
- **The side panel's pop-out** (decision 54's 167a; the chart-first window's step 4): the panel's top row has a button that pops it out
  into a window of its own, for the second screen, while the main window keeps the chart. The pop-out is the same page in its panel mode
  (`windowKind` "panel", from main's command line): no toolbar and no tab strip; the panel fills the window, with no collapse and no width
  handle, and a Dock button at its top. It shows the sections of the tab in view in the main window, then Account, Favorites and
  Detections, and follows the main window as its tab changes. That tab is drawn in the pop-out too, hidden and panel only (no chart, no
  top bar), so its sections read their own data on the pop-out's own data channel. While the panel is out, the main window draws a thin
  strip in its place with a button that docks it back; closing the pop-out does the same. Its status line holds the live feed and the
  simulated mark only, it keeps its own zoom (the main window's fits the 1920 x 1000 layout), and it raises no alerts and watches no
  favorites: the main window does. **One workspace for both** (`shell/window-link.ts`): the main window loads and saves the workspace as
  before and posts it, whole, on every change and when the pop-out asks (as it starts, "Waiting for the main window…" until then); the
  pop-out loads and saves nothing, takes what the main window posts and posts its own changes (a market picked in Outcomes, a section
  folded, a favorite removed), which the main window takes, saves and posts back, so when both changed at once both end on the main
  window's state; the pop-out never posts back what it took. What the owner opens in the pop-out (a position's Open in the Account
  section, a favorite, a series panel's event) is opened by the main window, as a pick there, with its tabs' stakes and its dialogs; the
  favorites' close times come from the main window's watch. A change to the settings in the main window makes the pop-out read them
  again. The window's place is main's (docs/desktop.md, "Windows
  and pages"): it opens again where it was, and again at the next start if it was open at the quit.
- **Clicking an outcome row** selects that market: the chart and the book follow it.
- **There are no sub-tabs** and no panels to add.
- **Where each section comes from.**
  - Outcomes (the side panel): KaDesk's ladder or event grid, by the event's type (next section).
  - The chart (the tab): written new (see The candle chart).
  - Book (the side panel): KaDesk's order book, one per tab (rule 5). The ticket that sat beside it went with decision 53.
  - Account (the side panel, on every tab but the Account tab): the account panel, read-only, for the whole account (every position and
    resting order), the active tab's markets' rows first (an event's markets, a perp's ticker), each group in the account's own order,
    with the Account tab's positions table, an "If YES" column and a total row. It replaced the event tab's This event (the account panel
    cut to the event, the owner's ask of 2026-11-25) in the chart-first window's step 3.
  - Favorites (the side panel): the starred perps (the owner, 2026-12-03), the starred events and the followed series (Kenning's
    decisions 58 and 63), which were the toolbar star's dropdown until the chart-first window's step 3.
  - Detections (the side panel): the tab's detectors with their switches, and the hits announced (below, "The detectors").
  - The pinned Account tab: the account panel in full, with every position and order.
- **Sections are not panels.** A section is fixed in its place on every tab of a type and has no title-bar menu, no drag and no close; the
  side panel's sections fold, and that is all.
- **History of the layout.** Until the chart-first window (decision 54, 2026-12-02) an event tab was a fixed grid of four sections: Outcomes
  down the left, Candles over Book and This event on the right, each with a heading and a zoom button (This event went in step 3, for
  the side panel's Account section). The ticket went first (decision 53,
  2026-12-02; from 2026-11-29 it ran down both lower rows beside the Book and This event, since in one row its summary, Take, orders and
  Close ran past its height at 1920×1000).

## Event types

The carried event code classes each event (KVoo's D62 and D63):

- **a bracket or a threshold** (markets along one line: ranges, or "above" strikes) gets the ladder;
- **other multi-outcome events** (named outcomes) get the grid;
- **a single market** gets a one-row outcome table, with the owner's position and P&L in it.

The class decides only the Outcomes section. The rest of the page is the same on every tab.

## The rules

These are Kenning's decision 2's twelve rules.

1. **A tab is an event.** Picking a market opens its event with that market selected.
2. **An event that's already open** gets its own tab brought forward, never a duplicate.
   - The field then shows "↵ goes to open tab".
   - This departs from the UI research's "duplicates possible but not the default" (history: with the ticket, two tabs on one event
     would have meant two tickets for one market).
3. **The field always shows what Enter will do:** "↵ replaces tab", "↵ new tab" or "↵ goes to open tab".
   - Ctrl+Enter, or a Ctrl+click or middle-click on a search result, does the opposite of the mode for one pick.
   - Rule 4 wins over the override.
   - The default is Replace.
4. **A tab with something at stake is never replaced.** Something is at stake when the tab holds any of these:
   - a position;
   - a resting order of the account's (the owner's, placed on Kalshi's site).

   A pick then opens a new tab, and the field says "↵ new tab (this tab has an order)" before Enter. A typed ticket and an order
   whose outcome is unknown were stakes too, until decision 53 removed the ticket.
5. **Each tab holds its own sections,** bound to the tab's selected market: the chart in the tab, and the Outcomes and the Book in the
   side panel while the tab is active (decision 54). The panel's Account, Favorites and Detections are the page's, not a tab's.
   - The ticket each tab had (KaDesk's single pending fill reworked per tab, a guarded change under Kenning's decision 7; its click guard
     went in step 6, fluffyfiesta's decision 15 cut 5), and the ladder's and grid's order clicks, went with decision 53 (2026-12-02): a
     click on a ladder or grid price selects the row and fills nothing.
   - Hidden tabs stay mounted, so their feeds survive.
6. **Account-wide state sits outside the tabs:**
   - the status band: PRODUCTION (or SIMULATED in tests), the feed, the pause and the keys chip (now the status line at the bottom, without PRODUCTION: Kenning's decision 50; the kill switch, the trading lock and the caps went with decision 53);
   - the toolbar's summary: the account's open orders and the alerts (the day's cost against its cap went with decision 53);
   - a pinned Account tab with every position and order;
   - the settings dialog.
7. **The tab strip is the overview.**
   - **Each event tab's label** names the event and its selected market in words (Kenning's decision 53), the position in contracts, and its
     P&L.
   - **Marks:** ● for activity since the tab was last viewed, ! for an interrupting alert (rule 8), ⚠ for a stale feed. A ! clears when
     the tab is viewed, and the alert history keeps the entry.
   - **A ▾ at the end of the strip** lists every open tab, searchable.
   - **A tab's right-click** offers Duplicate tab and Close tab (the parity phase's slice 4; decision 60, 193a). A duplicate is a tab of
     the same instrument (an event's with its market and view), interval, chart type and indicators, beside it and in view; its
     detectors' switches are its own (none to start). Two tabs of one instrument are both kept with the workspace, each label adding its
     interval to be told apart; a pick of the instrument goes to its first tab. They share the instrument's drawings and alerts: the page
     holds them once (198a), so a line drawn in one shows in the other at once and is saved once. Each tab's undo is its own: its
     changes since the other tab last changed the drawings (then its undo starts afresh, so it never brings back a list without the
     other's work), and a drag under way when the other tab changes them is dropped. Each tab
     announces its own detections (199a): a detector another tab of the market has on Auto at the same interval says "on in another tab"
     in the Detections section, since each hit would be announced twice.
   - **Open event tabs:** 10 at first, raised once Kalshi's subscription limits are checked.
   - **At the cap:** a new-tab pick offers to close the least recently viewed tab with nothing at stake. If every tab has something at
     stake, it says so and opens nothing.

   This is the UI research's persistent row per watched event, carried on the tab strip rather than a strip of its own. There is no
   separate watchlist of prices: the favorites (Kenning's decision 58) list starred events with their status only.
8. **Alerts.**
   - **What raises one:** a fill, a feed going stale, an event closing within 15 minutes while something is at stake, or a favorite's
     status changing (Kenning's decision 58). A refusal and a tripped order group raised one until decision 53.
   - **What interrupts** (a sound and a taskbar flash): fills and stale feeds. The rest are quiet marks.
9. **The layout is fixed and the same on every tab of a type.** Rows never re-sort on live prices.
10. **Closing a tab never cancels anything,** and since decision 53 nothing of the app's could: the owner's orders are on Kalshi's site.
    - With something at stake, it asks once, naming it ("1 resting order and a position stay on Kalshi").
    - Ctrl+Shift+T reopens the tab.
11. **The keyboard:**
    - Ctrl+L focuses the field. Enter picks; Ctrl+Enter, or a Ctrl+click or middle-click on a result, does the opposite of the mode.
    - Ctrl+Tab and Ctrl+Shift+Tab go to the next and previous tab in order, as browsers do.
    - Ctrl+1 is the pinned Account tab, Ctrl+2 to 8 the event tabs in order, and Ctrl+9 the last. Ctrl+W closes, and Ctrl+Shift+T reopens.
    - The ticket's field order, Delete for the selected order, the kill switch's hotkey and the keys that placed orders: removed by
      decision 53 (2026-12-02).
12. **Confirmations.**
    - **One always asks** in the page: closing a tab with something at stake (rule 10). Kenning's others went before: the Close's "Close
      now / Keep" (fluffyfiesta's decision 15, cut 1), placing a package and quitting while one works (decision 11), re-arming the kill
      switch (decisions 41 and 43), and the status line's widgets' unlock and lift (decision 53).
    - **The native boxes** are the key setup's (deleting the old keys on Kalshi, the quit gate while a setup runs) and the key removal's
      ([desktop.md](desktop.md), "Keys").
    - **No order asks,** since there are no orders (decision 53; before it, fluffyfiesta's decision 15 cut 2 had a check refuse rather than ask).

## Settings

Kept few and global so per-tab customization can't creep back.

- **Global, in ⚙:**
  - the grid's columns: Outcome, Bid, Ask and Last by default (the owner, 2026-12-02: the grid lives in the side panel), and every other
    column a tick away, the owner's Position and "P&L if it wins" included; "Back to the default columns" puts the four back;
  - "Value against": fair, or Mine (the owner's own probabilities);
  - the fair-probability method;
  - the bankroll for Kelly;
  - the replace/new default;
  - alert sounds;
  - the keys.
- **Per tab, saved with it:** the selected market, the YES or NO view, and the chart's interval. (The ticket's Post-only toggle went with
  decision 53.)
- **Per market, the owner's data rather than settings:** Mine probabilities, and followed series (series whose track record is recorded).
- **Cut from what KaDesk carries:** the ladder's own probability-history chart, which the page's candle chart replaces (the chart itself now shows in the chart area's All outcomes), and per-panel
  memory of "Value against".
- **What survives a restart** is a small workspace: the open tabs in order, each with its state above.

## As built

Built in Kenning's page phase, 2026-11-23, in `packages/ui/src`. Where this differs from the rules above, the rules are Kenning's plan's and this is
what the page does.

- **Where it lives.**
  - `shell/`: the page (PageShell), the toolbar, the tab strip, the side panel (`side-panel.tsx`, its model and its registry), the
    keyboard, the workspace and the tab registry.
  - `event-tab/`: an event's tab (`EventTab.tsx`), its top bar (`EventTopBar.tsx`), its P&L and the one-row table of a single market.
  - `account-tab/`: the pinned Account tab.
  - `alerts/`, `settings/` and `chart/` (the candle chart).
  - The workspace (the open tabs in order, each with its selected market, view and interval) is saved by the core
    (`workspace-load`, `workspace-save`), and flushed when the app quits.
- **Hidden tabs stay mounted** (`display: none`) and are told `active: false`, so their feeds survive (rule 5). A tab's stakes
  (rule 4) are reported by the tab to the tab registry, each part in its own slot: its position and its resting orders, both from the
  account view the tab holds (the ticket's two slots went with decision 53).
- **The event tab's sections** (decision 54, 2026-12-02): the tab is a grid of two rows, the top bar (`EventTopBar.tsx`, found by the
  `tab-header` test id; the headline and its star, then the interval chips, the YES/NO view, the Bid/Ask chip, Fit / 0–100% and Show)
  and the chart area, which shows the selected market's candle chart or, at Show's "All outcomes", the outcomes chart. Outcomes and Book
  are rendered by the tab as `PanelSection`s (ids `outcomes`, `book`, in that order) and appear in the side panel while the tab is
  active; inside each, a wrapper keeps the section's old test id (`tab-outcomes`, `tab-book`) and name. The ladder, the grid, the one-row
  table and the order book are the tab's own, fed as before (hidden tabs read nothing); the panel's section content unmounts while the
  tab is hidden and mounts again when it comes back, so the tab's stakes (rule 4: its position and its resting orders) are reported by the
  tab itself from the account view it holds, never from inside a section. This event (`event`, `tab-event`) went in the chart-first
  window's step 3: the panel's Account section lists the tab's markets first. The event tab has no zoom.
- **The side panel's own sections** (decision 54; the chart-first window's step 3): the page (PageShell) renders three
  `PanelSection`s marked `shared`, outside every tab, which the registry (`side-panel-registry.ts`) lists after the active tab's own on
  every tab, in the order they registered: Account (`account`; `except` the Account tab, so it is not drawn there), Favorites
  (`favorites`) and Detections (`detections`). Their content stays mounted across a change of tab (the panel keeps their slots) and
  unmounts while the panel is collapsed, or, for the Account, on the Account tab.
  - Account (`panel-account`): the account panel (`AccountPanel`, compact: no figures, no read-time line, no heading of its own) on the
    one shared account subscription, every position and resting order with the active tab's markets' rows first (`first`, the pure
    `marketsFirst` in `account-model.ts`: an event tab's markets as the tab reported them to the tab registry, a perp tab's ticker),
    each group in the account's own order. It values the positions as the Account tab does (names from the catalog, bids from a
    quote-only subscription per held market for the first 40, only while the section is on screen: not folded, the panel not
    collapsed) and adds an "If YES" column and a total row (below). Open on a position opens or shows its event's tab with the market
    selected, as the Account tab's does. So on every tab but the Account tab it holds up to 40 of the core's 100 live subscriptions
    (where This event held none of its own), and none while it is folded or the panel collapsed.
  - Favorites (`panel-favorites`): the favorites list (`favorites/FavoritesList.tsx`), with what the toolbar's star dropdown was given
    less its unseen count (the list is always on show, so a status change is only the quiet alert).
  - Detections (`panel-detections`): the tab in view's detectors with their switches (none on the Account tab), then the hits announced
    on every open tab, newest first ("The detectors").
- **The ticket per tab, its Post-only toggle, the take order and the Close** (fluffyfiesta's decision 15 cuts 1, 4 and 5, fluffyfiesta's
  decisions 26 and 28, Kenning's decision 46), **the ladder's and grid's order clicks and One-click:** removed by decision 53 (2026-12-02).
  The ladder and the grid still show YES prices, and a click selects the row (open-items.md has the NO view's mapping).
- **A tab's label** names the event in words, shortened (no "?" and no year; a daily high's or low's title as "High temp New York City,
  Nov 25"), then the selected market's own label ("· 49° to 50°"; a row clicked changes it), and the ticker until the words are known
  (Kenning's decision 53). The full title, the label and the market's ticker are in its tooltip, and its accessible name starts with the ticker. When
  the strip is crowded only the event's part clips, never the market's label. The ▾ list shows the same names and finds a tab by its words,
  its market's ticker, its event's ticker or its title. The label shows its contracts (each side's when it holds YES in one market and NO in
  another, as "YES 2 · NO 2") and its P&L marked at the price it could close at now (Kenning's decision 46: a YES held at the YES bid, a NO at the NO
  bid, less its cost). The P&L is "—" with no bid, or while the account, the feed or the event isn't live. A gain rounds down and a loss up.
- **The toolbar's summary** counts the account's open orders (the owner's, on Kalshi's site, and any older ones the ledger holds as improvedbroccoli's).
- **Colour** (the owner's scheme, 2026-11-25; `theme/semantic.tsx` and the tokens): a gain or a loss in the up/down colours (green
  and red, or the colour-blind pair) wherever a P&L or a money result is shown; YES as a side in blue and NO in purple; status words by
  meaning (open green; paused, waiting and settling amber; closed, settled and cancelled grey; errors red); figures, prices and names
  brighter than their labels; section headings a brighter grey. Display only: no word or figure changes.
- **The search history** (Kenning's decision 58): the clock button left of the field lists the last 20 events opened (from the search, the history,
  the favorites, the Account tab or the make-room question), newest first, with the title, the ticker and the status, looked up in the
  local catalog when the list opens. A click opens the event as an event row does (a Ctrl+click or a middle-click does the opposite of the
  mode); ✕ forgets one and "Clear history" all. It is kept in the workspace file.
- **Favorites** (Kenning's decision 58): the star after the title in an event tab's header stars or unstars the event (50 at most). The side
  panel's Favorites section lists them (the toolbar's star button did until the chart-first window's step 3), newest first, each with its
  status from the local catalog ("looking…" before the first look): open,
  paused, closed, settled, or not in the catalog. The statuses are looked at when improvedbroccoli starts, when one is starred and each minute
  (the catalog itself is synced every 15 minutes). A change from a status already seen is a quiet alert ("… is now closed (was open)");
  the star button's dot until the list was opened went with the button. A row opens its event as the history's does; ✕, the tick boxes with "Remove
  selected", "Remove all closed" (closed or settled) and "Remove all settled" take them off. They are kept in the workspace file.
- **Favorite perps** (the owner, 2026-12-03): the same star, after the title and the ticker in a perp tab's top bar
  (`favorites/FavoriteStar.tsx`, the event tab's too), stars or unstars the perp (50 at most; a 51st is refused with a note). The
  Favorites section lists them first, under "Perps" when another group is on show, newest first, each its title over its ticker. A
  perp has no status to watch, so there is no look and no alert. A row opens the perp's tab as a search pick would (a Ctrl+click or a
  middle-click the other way); ✕ and the tick boxes with "Remove selected" take them off. The Show chips hide the events or the
  series, never the perps. They are kept in the workspace file (`favoritePerps`).
- **A series** (Kenning's decision 63): a field holding exactly a series' ticker the catalog knows (any case) shows the series first in the
  results ("series · its events"; the hint says "Enter shows the series' events"); Enter or a click opens its panel. The panel covers
  the page below the toolbar as a zoomed section does, and lists what Kalshi lists when it opens: the open events, earliest closing
  first, then the upcoming ones (listed, not yet open), earliest opening first; each with its title, ticker, status, "closes …" or
  "opens …" and its number of markets (at most 100 of each are read; a line says when the list may be incomplete). A click on a row
  opens the event as the search's event row does, on its busiest market (a Ctrl+click or a middle-click the other way), and closes the
  panel; a star on a row makes the event a favorite. "Follow the series" puts the series in the favorites (20 at most), below the
  events, with how many of its events are open ("looking…" before the first look); a click on it reopens its panel; ✕ and the tick
  boxes take it off. Its open events are looked at in the local catalog with the favorites' statuses, each minute; any not seen before
  are one quiet alert for the series ("… is open, new in …", or "3 new events open in …: …") and a dot on the star button. The
  catalog is up to 15 minutes behind the panel, so an event just seen in the panel can still alert as new; an event whose markets pause
  and reopen alerts again; a series with 200 or more open events raises none. ✕, Esc or a click on the backdrop closes the panel, and
  so does opening anything from the field, the history or the favorites; while it is open the tabs under it can't be reached and the
  window's tab keys wait. The followed series are kept in the workspace file.
- **Sorting** (Kenning's decision 63, point 5): a Sort choice atop the favorites (Added, Name, Closes, Held) and the series panel (Kalshi's
  order, Name, Closes, Held). Name sorts by title; Closes by the earliest close among an event's markets still trading, soonest first
  (in the favorites, closed, settled and not-yet-looked-at ones last; each favorite row shows "closes …" from the minute's look); Held
  by the contracts held in the event, most first, then by close, events not held last. A held event shows its contracts per side
  ("YES 3", "NO 2", "YES 2 · NO 2"), every market of it added, each held market's event looked up in the catalog. The followed
  series sort by name under Name and stay as followed otherwise; the starred perps sort by ticker under Name (a perp's title leads
  with its contract size) and stay as starred otherwise. Each list's choice is kept in the workspace file. A favorite event's
  row has two lines: its title and status, then its ticker, "closes …" and its contracts held, each in its own column aligned down
  the list (no borders); the contracts held are in the sides' colours (YES blue, NO purple), here and in the series panel. The menu is
  as wide as its longest line, from 420 to 900 px (a longer title ends in an ellipsis).
- **Show: Series · Events** (Kenning's decision 63, point 6): beside the favorites' Sort, two chips, each pressed while its group is shown; the
  last group shown can't be turned off; a hidden group's ticks are dropped, and "Remove all closed" and "Remove all settled" are greyed
  while the events are hidden. The chips appear only while both groups have entries (with one empty, the other is shown). The choice is
  kept in the workspace file.
- **Alerts** (rule 8): an interrupting one beeps and flashes the taskbar through main (`alert`), when the setting allows. A fill is a new
  filled order, or a position that changed in a market where an order rested (a part fill); a position that changed with neither, a
  settlement say, is a quiet mark. Marks raised while the window is in the background stay until the tab is viewed.
- **The track record** is in the Account tab (Kenning's decision 46).
- **Records** (Kenning's decisions 65 and 66): a section at the end of the Account tab's status column. First the year's figures ([ledger.md](ledger.md),
  "As built (the year's figures…)"): "Tax year" with a list of the years and Refresh; a table of lots, proceeds, cost basis and gain or
  loss for short term (C), long term (F) and the total, the gains in the up and down colours, money to the cent with the exact figure on
  hover (the owner, 2026-11-25); lines for the gain before fees, the fees,
  the credits and rewards, the lots still open and what isn't counted; the interest from Kalshi's 1099-INT, typed in and saved; and what
  the lots couldn't square, in a list that opens; "Export Form 8949…" (the ledger export's dialog for the year's Form 8949 rows,
  CSV, Excel or both; [ledger.md](ledger.md), "As built (the Form 8949 export…)"); and "Check against Kalshi's file…" (an Open dialog for Kalshi's yearly transactions
  CSV; [ledger.md](ledger.md), "As built (the check against Kalshi's file…)"), whose result shows below it: the counts, the totals
  both ways, the credits, the subtraders, the rows not compared and the lots that need a look. They're asked for again when a read of
  the history this page saw running ends.
  Then "Read my history from Kalshi" runs the
  records backfill (every fill Kalshi has from 1 January 2026 on, decision 7, and the results of markets traded, into the ledger; [ledger.md](ledger.md), "As built (the
  backfill…)"), with its step and counts on a line below, polled each second while it runs, and Cancel. "Export the ledger…": the whole ledger to
  CSV, Excel or both, in a folder the owner picks, named yyyy-mm-dd by default ([ledger.md](ledger.md), "As built (the ledger
  export, Kenning's decision 66)"). The records phase's other parts join it there.
- **Settings** (⚙): Value against, the bankroll and Kelly fraction, the replace/new default, alert sounds, the grid's columns and the keys
  (the caps' line went with decision 53). The fair-probability method is shown, not set: the core keeps it per event, chosen in the event's outcomes (Kenning's decision 46, amended a
  third time).
- **The refinement (Kenning's decision 53, 2026-11-24):**
  - **Right-click in a text box** shows Cut, Copy, Paste and Select all, each enabled only when it can act there; on text selected
    elsewhere, Copy alone; nowhere else a menu. They are Electron's own edit roles (`apps/desktop/src/edit-menu.ts`), so no clipboard
    permission is asked for and no text passes through improvedbroccoli's code.
  - **A section of the Account tab can be zoomed** (Kenning's decision 56): the ⤢ button at the right of its heading, or a double-click on the heading, lifts the same
    section (not a copy: everything in it keeps working and keeps its state) to the middle of its tab, 5% from each edge, over a dimmed
    backdrop that covers the tab only, so the toolbar, the tab strip and the status line stay clear. The ✕ button, the
    double-click, Escape (unless a dialog, menu or list is open on screen) or a click on the backdrop brings it back. One section per tab;
    the zoom belongs to its tab. The Account tab's sections scroll inside themselves, so their button stays in place. The event tab's
    sections zoomed too until the chart-first window (decision 54, 2026-12-02): its chart fills the tab, and the rest is the side panel's.
  - **The toolbar's results lead with events:** one row per event (its title shortened as its tab shortens it, its ticker, its status),
    the events ordered by their busiest market, the event's markets beneath it in words (each with its ticker, small). Picking an event
    row opens the event on its busiest matching market, or, when the event's tab is already open, goes to it and keeps its selected
    market; picking a market opens the event with that market selected. Arrow keys, Enter,
    Ctrl+Enter, a Ctrl+click and a middle-click work through every row. The count line ("2 events, 6 markets shown.") has its own line above the rows.
    The catalog's search returns each market's event title for the list; a search word matches only the market's own words (matching
    the title too cost about a quarter second a search on the real catalog: the owner's choice, 2026-11-24).
  - **The Account tab leads with the figures:** Cash and Portfolio value (Kalshi's balance, from the core's one balance read of the
    primary account across its shards, rounded down, with the read's age; "—" without a good read: the core reads the balance while the
    Account tab or an event tab is open, and a figure over the read interval and a minute old shows "—"); the funding line went with decision 53.
    Positions are a table: the market in words (its ticker in the title), the
    side held and contracts, the cost, the bid on the held side, the value and the unrealised P&L, by the event tab's own marking
    (Kenning's decisions 46 and 54: a YES at the YES bid, a NO at the NO bid, less the cost; "—" unless the account, the feed and the market are
    live; a gain rounds down and a loss up). Quotes are watched only while the tab is in view, for the first 40 positions. Orders are
    named the same way; there is no Cancel (decision 53: the owner cancels on Kalshi's site). The status column is a compact block.
  - **The side panel's Account section shows the same table** for the whole account, the active tab's markets first (the chart-first
    window's step 3; until then the event tab's This event showed it cut to the event, the owner's ask of 2026-11-25, valued from the
    tab's own quotes and named by its markets' labels). Its positions are named and valued as the Account tab's are (the catalog's
    names, each held market's own live bid, marked only while the account and the feed are live); a total row sums the lines' cost,
    value and P&L, each "—" when any line's is. A position is valued only while its market is active (Kenning's decision 59): a paused
    or closed market's reads "—" here, on the tab's label and in the one-market table, as on the Account tab.
    An "If YES" column (the owner's ask, 2026-11-25) shows each market's P&L if it resolves YES (YES shares pay $1 each, NO shares
    nothing, less the cost), the grid's "P&L if it wins"; its total is that figure with one market held and blank with several, since
    only one market of an event can win.
  - **The perps account** (the chart-first window's step 3b; the owner's answer of 2026-12-02 to finding that no perps position showed
    anywhere): the account view also carries Kalshi's margin account, every subaccount's (`GET /margin/positions`, `GET /margin/orders?status=resting`
    and `GET /margin/balance`, signed with the read key, read with the rest every 10 s and again after a perps fill or order update). Its
    resting orders join the one **Resting orders** list after the event account's ("Buy 0.05 at $9.40": what rests and the price per
    contract), counted in its "more" and in the toolbar's "orders N" (a "—" there while either account's orders aren't read; the list says
    "the perps orders can't be read right now" when only theirs can't be). A **Perps** group follows
    Positions on the Account tab and in the Account section: the perp (its ticker), Long or Short and the contracts, the entry per contract
    and Kalshi's own unrealised P&L (before fees; no marking of the page's own), with Open bringing that perp's tab. The balance: the
    Account tab adds a third figure, **Perps equity** (Kalshi's `account_equity` summed over the subaccounts: the figure Kalshi's site shows
    as the perps balance, as the owner compared them in production, 2026-12-02), and the Account section opens with one line, Cash,
    Portfolio and Perps. On the
    perp's own chart each position is a dashed line at its entry (the up colour for a long, the down colour for a short), titled with
    the side and the contracts and labelled on the price axis, and the same in words at the plot's top left ("Long 0.05 at 95,012.00",
    the entry as the underlying's price), so it reads while the entry is off the visible range. The simulated Kalshi has no margin
    account: the perps group reads only in production (and against the fake core's scenario).
  - **The headline** (the top bar's first part) shows the event's title once, Kalshi's sub-title only when it has words the title lacks,
    then the close and status as muted facts; the Outcomes section doesn't repeat the title.
  - **Sizes of resting depth** (the Outcomes table's bid and ask sizes, the book's levels) are whole contracts rounded down, "<1" under
    one, with the exact size in the book cell's title; a position or an order keeps its exact size. The Outcomes table shows Outcome,
    Bid, Ask and Last by default, which fit the side panel without scrolling sideways; the rest (19 columns in all, the owner's Position
    and "P&L if it wins" among them) are chosen in Settings, and the table scrolls sideways when the chosen ones need more than the
    panel's width.
  - **The book** fills its section and shows as many levels a side as fit (3 to 20), asks on the spread and bids hanging from it.
  - **The distribution** fills the Outcomes section (in the side panel) under the table. Its heading names what the plot shows, with a key for the median's
    line and the expected range's band, so no label sits in the plot: "Market-implied (fair, power method) · median: … · expected range:
    … to … · mean, or why there is none (the open-ended outcomes hold X%)"; the expected range is the middle 68%, as its hover says.
- **Not done:** the subscription limits that would raise the 10-tab cap.

## The candle chart

Kenning's decisions 3 and 4.

- **Written new on Lightweight Charts with its defaults,** fed by the candle service carried from KaDesk.
- **Fixed options:**
  - intervals 1m, 5m, 15m, 1h, 4h and 1d;
  - the YES or NO view, its price axis fitted to the visible bars and the live price (10% room each side, at least 4 points, within
    0–100%), or the whole 0–100% at the top bar's Fit / 0–100% toggle, one choice for every chart, kept in local storage (Kenning's decision 53).
    The chart's controls (the intervals, the view, the Bid/Ask chip and the axis toggle) sit in the tab's top bar since the chart-first
    window (decision 54, 2026-12-02); the chart itself is the plot alone;
  - volume;
  - the owner's fills as markers (from the first read's range; older fills need a ranged read, not built);
  - the close time, as a vertical line;
  - **the bid and the ask** (the chart phase, 2026-11-27): each bar's closing bid and ask as two 2 px lines over the candles, in colours
    the candles never use (blue and amber with green/red candles; reddish purple and yellow with blue/orange), outside the axis's fit,
    with a Bid/Ask chip after the intervals to hide them (one choice for every chart, kept in local storage; on by default; its words
    in the lines' colours, so it reads as their legend; the owner's choice at the gate, 2026-11-27). Each side's last close is carried across quiet slots (slots with no bar:
    Kalshi serves a 1-minute bar only for a minute with activity, 196 of 1,440 for a liquid market), as KVoo drew a line (lesson 2's
    note); a gap stays only for an empty side in a bar (lesson 3: never a line at 0 or 100%, never a quote carried over an empty book)
    and before the first bar. That a missing bar means an unchanged quote is an inference, unverified against Kalshi's docs. The NO view
    mirrors them (NO's bid is 100% less YES's ask). Rules in `chart/bar-grid.ts` and `chart/quote-lines.ts`;
  - **the owner's resting orders and position** (2026-11-27; read-only since decision 53, 2026-12-02: the chart shows them and moves none),
    as price lines for the selected market, from the account view the event tab already holds. Each resting
    order is a solid line at its price in the view's terms, 2 px thick for one the ledger holds as improvedbroccoli's own and 1 px for one
    placed elsewhere, as the candles are (a YES buy is a bid and a YES sell an ask; a NO buy
    at p is a YES ask at 100% less p, a NO sell a YES bid there; the NO view mirrors them), in the bid or the ask line's colour
    (`--improvedbroccoli-bid`, `--improvedbroccoli-ask`), labelled beside the line with its side and count ("Bid 1", "Ask 2.5") and on the price
    axis with its price. Orders of one side at one price are one line with their counts summed, improvedbroccoli's apart from those placed
    elsewhere. An order placed elsewhere (the owner's, on Kalshi's site) is dotted and labelled "· elsewhere"
    ("Ask 2 · elsewhere"). The position is a dashed line in the secondary text's grey (`--improvedbroccoli-text-secondary`) at its average
    price (its cost over its size), labelled in its own side's terms ("Position 2 NO @ 30¢"), so a NO position on the YES view (at 70%)
    still reads as bought at 30¢. Nothing is drawn for what has no readable price: a flat position or one with no known cost, or a price
    or an average not strictly between 0 and 100%. The lines are always shown (not under the Bid/Ask chip), outside the axis's fit, and
    faded to 45% opacity while the account view is unavailable (its last lists kept, as the side panel's Account section greys them); a visually hidden list repeats each line
    in words ("Bid 1 at 25%") for screen readers and tests. An order shows at the price and count Kalshi's resting list gives it, so
    one moved on Kalshi's site is drawn where it rests. Rules in `chart/owner-lines.ts`;
  - **the market now** (`chart/market-lines.ts`, with its best worked out in `chart/market-best.ts`; kept at the cut): the live book's
    best bid and ask drawn across the chart as two dashed lines with their prices on the axis, since the bid and ask lines are their
    history;
  - **orders from the chart** (step 6, 2026-11-28; fluffyfiesta's decision 29 point 2): removed by decision 53 (2026-12-02). The click
    that placed or filled the ticket, the ✕ and Close handles, the drag that moved an order, the One-click chip and its marker, and the
    refusal note are gone; the chart shows the account read-only, and the owner trades on Kalshi's site.
  - **history on scroll** (the chart phase): once the owner has scrolled or zoomed (a range change during a press on the chart or
    within 500 ms of a wheel: a plain click or a drag on the price axis doesn't count), a view within 20 bars of the oldest bar held
    asks for the 400 bars before it and merges them in place, one read at a time, until the market's open (a quiet window counts as
    covered when the open is known). A reload (re-shown, back from All outcomes, a lost port, a retry) merges into what is held, unless
    what is held ends before the reload's 400 bars start (a long hide): then it starts again, so no unread stretch is drawn as quiet.
    Rules in `chart/chart-history.ts`.

  **All outcomes** (the chart phase): the top bar's Show chips choose "This market" (the default) or "All outcomes", which draws
  each market's mid over time (stacked areas for a bracket event, one line per market for a threshold event) from the event-history
  read, its slots following the candle chart's interval (1-minute slots for 1m to 15m, hourly for 1h to 1d). A single-market event
  offers no choice. Rules in `event-tab/outcomes-chart-model.ts`.

  Kalshi serves 1-minute, 1-hour and 1-day bars, and the carried service builds 5m, 15m and 4h from them. The chart takes the tab's
  indicators (below, "The indicators"), and since the parity phase its templates, drawings and chart type.
- **KVoo's chart lessons go into this doc instead of its code:** the next section holds them, with their detail.
- **Implied-value candles for numeric events** (temperatures, BTC brackets) come after the records phase.
  - They use Kalshi's event candlesticks, which return every market's bars in one call (1, 60 or 1,440 minutes; no key needed).
  - A call stops at 5,000 candles counted across markets and periods, so the reads page on `adjusted_end_ts` (KVoo's research notes).
  - They're built once rules for missing bars and $0 placeholders are tested.

## The perp tab

The chart phase (2026-11-27), read-only: a Kalshi perpetual on a chart, its top bar and its book. Nothing in it places an order (the small
perps ticket of 5e-3 went with decision 53, 2026-12-02). Chart-first since the chart-first window's step 1 (decision 54, 2026-12-02).

- **Opened from the toolbar's search.** Perps come after the event groups, so an event search keeps its first rows and Enter's
  default: a row has the perp's title in bold, its ticker faint, "perp · <asset class>" on the right, and its status word when it
  isn't open; the count line adds them ("1 event, 1 market, 1 perp shown."). A pick follows the event picks' Enter rules (go to its
  tab, replace the tab in view, or open a new one); the tab cap counts both kinds; perps stay out of the search history. The core
  keeps the list of perps for 5 minutes, and its last good copy through a failed read (`market-search.ts`, `perp-service.ts`).
- **The tab:** labelled with the title, a dot and the ticker (the title clipped first when the strip is crowded; the tooltip adds
  "perp"). It closes without asking (nothing is at stake in it), and Ctrl+Shift+T brings it back with its interval. It is saved with
  the workspace beside the event tabs. A new tab, perp or event, starts at the interval of the chart tab viewed last (the owner,
  2026-12-03), as a tab a pick replaces does; at 15m when none is open.
- **Chart-first** (`perp/PerpTab.tsx`): a top bar across the tab, the chart filling everything under it, and no book column: the book
  is a section of the shell's side panel ("Book"), shown while the tab is active and fed by the tab's own reads.
- **The top bar** (`perp/PerpTopBar.tsx`), in one line that wraps when the tab is narrow: the title and the ticker, with the favorite
  star after them (the owner, 2026-12-03; "Favorite perps" above); the interval chips,
  the chart type, the Bid/Ask chip, the Mark, Liq. and Index chips (below) and the Indicators button (the chart's controls, as the event tab's top bar has them); then the figures, compact (last, mark, liquidation
  mark, index, funding, leverage, 24-hour volume, open interest, status, hours), and the market read's note.
- **The chart type** (the parity phase's slice 3; decision 59; `chart/chart-type.ts`, `chart/display-series.ts`), a select in a perp's
  top bar and an event tab's, TradingView's names in its menu's order: Bars, Candles, Hollow candles, Volume candles, Line, Line with
  markers, Step line, Area, HLC area, Baseline, Columns, High-low, Heikin Ashi (its time-based types; the price-based ones, Renko and
  the rest, later: 189a). The tab's own, as its interval (190a): saved with the workspace (candles, the
  default, aren't), and a new tab starts with the type of the chart tab viewed last. The candle series stays under any other type,
  see-through and with no last-value label, so the drawings, the detections' marks, the price lines and the axis's range stay on the
  real bars (191a); the type's own series draws just under it (so the drawings, the detections' and fills' marks, the price lines, the
  indicators, the volume and the bid and ask lines all draw over the type): bars from each bar's four prices; a line (with a dot at each close, or as steps),
  an area or a baseline from the closes; the HLC area (a series of the app's own, `chart/hlc-area-series.ts`) the band from the highs to
  the closes in the rising colour and from the closes to the lows in the falling one, faintly, the closes a line over them, broken at a
  slot with no candle; hollow
  candles (one that closed above its open hollow, at or below it filled, coloured by the close before; a hollow last candle's label
  on the axis has no fill, the library colouring it as the candle); volume candles (each as wide as its volume among the bars in view,
  `chart/volume-candle-series.ts`); high-low (a body from each high to its low, in the accent, its last value the real close:
  `chart/high-low-series.ts`); Heikin Ashi (its averaged candles, computed from the real bars, which stay under them for the rest; its
  label on the axis the averaged close, as TradingView's by default: its setting for the real price there isn't built) (the baseline's level midway between the lowest and the highest close held, the rising colour above, the falling below);
  columns from the closes, coloured by the close before. Indicators, detectors and alerts read the real bars whatever the type.
- **The marks' and the index's lines** (the parity phase's slice 2, step 7; decision 58, 185a; `perp/perp-marks.ts`): the Mark, Liq. and
  Index chips each draw a horizontal line at the settlement mark's, the liquidation mark's or the index's current value, from the
  market's read (every 5 s with the tab in view), titled on the price axis (Mark in the accent, Liq. mark in the falling colour, Index
  in the secondary text's), with their words in a list for a screen reader. Kalshi serves them only as they are now, so the lines are
  where they are now, with no history. One choice for every perp chart, off to start, kept in local storage as the Bid/Ask chip's.
- **The chart** (`perp/PerpChart.tsx`; rules in `perp/perp-chart-model.ts` and `perp/perp-price.ts`):
  - intervals 1m, 5m, 15m, 1h, 4h and 1d, chosen in the top bar: Kalshi serves 1-minute, hourly and daily candles (daily ones ending at
    New York midnight), and the core builds 5m, 15m and 4h from them as it does for events;
  - candles of the trades, volume, the bid and ask lines (carried across quiet slots, a gap for an empty side, drawn over the
    candles with the Bid/Ask chip, as on the event chart), New York day breaks below 1d, and history on scroll: Kalshi serves no candles while a perp is closed, so an empty window
    is held as quiet and the reads go on, ending only once empty windows in a row cover 5 days;
  - each 30 s poll redraws from the first slot its window reads, so a bar Kalshi serves late is drawn; a hide longer than 400 bars
    reads afresh; a change in the contract's size or multiplier redraws the whole series;
  - prices as the underlying's (the contract price divided by contract size times multiplier, computed exactly and rounded only at
    the shown decimals, which follow the tick); a line at the plot's top right gives the crosshair's price in both terms;
  - the axis is the library's fit of the visible bars: no 0-100% toggle and no YES/NO, which are an event's.
- **The figures** (`perp/perp-header.ts`, the top bar's model): the title and ticker, last, the mark (the settlement mark), the liquidation
  mark, the index, funding (the estimate's rate as a percent, rounded to 4 decimal places, and the time to the next funding), leverage with
  the estimates by notional, 24-hour volume, open interest, status (open, paused or settled, the search's words) and hours ("trades around
  the clock", "open, closes in ...", "closed, opens in ..." or "closed until ..."); each price the underlying's first and the per-contract
  one in grey; a dash for anything absent.
- **The book** (`perp/perp-book-model.ts`, in the side panel's Book section): one ladder, the asks above (best at the bottom), a spread
  row, the bids below (best at the top), each row with a depth bar in its side's colour, the price in both terms, the size and the running total. It says
  "loading" before its first read and "no orders on the book" for an empty one. For a perp Kalshi doesn't have, the chart and the
  book say "no such perp" and the book stops reading.
- **Reads:** REST, polled only while the tab is shown, one read at a time, the last value kept through a failed read: the market
  every 5 s, the book every 2 s, the latest candles every 5 s. The candles' reads reach now, so the last candle is the one in progress,
  with its trades so far (Kalshi serves it to a read whose end reaches past its period's end: [kalshi-facts.md](kalshi-facts.md),
  "Perpetuals"). A hidden tab with a detector on reads its candles every 30 s (169a); its detectors judge only the bars closed 3 s
  before the read was asked, so a slow answer, a clock a little ahead of Kalshi's or a late trade doesn't pass a bar in progress off as its
  close. The core reads perps in
  a bucket of its own at 200 tokens a second, half of Kalshi's Basic perps budget. The margin feed isn't used: its signed
  handshake is unverified ([kalshi-facts.md](kalshi-facts.md), "Perpetuals").

## The indicators

The detection phase's step 1 (decision 55, 2026-12-03): each event or perp tab keeps its own indicators (170b), saved with the workspace
(`indicators` on the saved tab), and its chart draws them; a new tab starts with the indicators of the tab viewed last. The math is the
detection package's (`packages/detect`: the catalog, each indicator's inputs, outputs and computation); the chart's side is in
`chart/indicator-model.ts`, `chart/indicator-layer.ts`, `chart/ChartIndicators.tsx` and `chart/IndicatorDialogs.tsx`.

- **Adding one:** the top bar's Indicators button, or `/` while the tab is in view and the focus isn't in a field (TradingView's key;
  it waits, as the window keys do, while a dialog or the series panel is open), opens the Indicators dialog: the catalog, filtered by what
  is typed in its search; a click adds that indicator at its defaults and the dialog stays open for another, the one added marked Added
  and not clickable again until the dialog is opened again (repeated clicks had stacked identical copies), so a second of the same kind
  (an SMA 9 beside an SMA 50) is a new opening, then its settings. A tab holds at most 10. An
  event tab's indicators are its market chart's: while the candles area shows All outcomes, the button is off and `/` does nothing.
- **Templates** (the parity phase's slice 4; decision 60, 197a): the Templates menu beside the Indicators button. A template is a
  tab's indicators with their settings (inputs, colours, hidden or shown) under a name, kept with the workspace, at most 20, a name
  used again replacing it. Save indicators as template… names the tab's (the prompt suggests their short names, as a name not yet
  used, and says when the name typed would replace one). A template picked replaces the tab's indicators, as TradingView's does; on
  an event market's chart a perp's own (the funding rate, the premium index) is left out, as the Indicators dialog leaves them out,
  and a template of only those is offered disabled there. Delete a template asks first; the charts keep their indicators. While an
  event tab's candles area shows All outcomes there is no Templates menu.
- **Where it draws:** over the price, on the price's scale and in its format (SMA, EMA, Bollinger bands), or in a pane of its own below
  the price, a third of the price pane's height (RSI, MACD, ATR), the panes in the order added; a pane removed, those below it move up. It
  is worked out over the bars the chart shows (a slot with no trade is no bar), the forming one included, in the view shown (an event's
  YES or NO; a perp's underlying price). An indicator over the price takes part in the fitted axis, as TradingView's do, but never
  stretches an event's 0–100% axis. Values that are prices (the averages, the bands, MACD, ATR) are written as the chart writes a price;
  RSI's with two decimals, with dashed lines at 70, 50 and 30. MACD's histogram is in one colour at or above zero and another below.
- **The legend:** a line per indicator at the top left of its pane: its name and inputs ("SMA 20"), then each output's value in its colour
  at the crosshair's bar, or at the last bar when the crosshair is off the chart. Under the pointer or the focus, the line's buttons hide
  or show it (a hidden one keeps its line, greyed, and its pane), set an alert on it (the bell), open its settings, or remove it.
- **Alerts on an indicator** (the parity phase's slice 2, step 1; decision 58, 186a): the legend's bell opens the alert dialog on the
  indicator ("SMA 9 (1m)", with ", NO" on an event market's NO view): the line watched (one of its lines, or the price); a condition
  (crossing, crossing up or down, greater or less than; with two lines or more, entering or exiting); against it, a value (starting
  at the line's latest), the price or another of its lines, or for entering and exiting the two lines the area is between; the
  trigger and Interrupt as a drawing's alert. It starts as TradingView's does: over the price, the price crossing the indicator's
  first line; in a pane of its own, its first line (MACD's, not its histogram) crossing its latest value. OK only for an alert the
  core keeps (a line against itself, or the price against a value, is refused). The alert is the instrument's, listed in the Alerts
  section with the drawings' ("SMA 9: Price crossing MA (1m)"), to edit (on its own indicator and interval) or remove. It keeps the
  indicator's inputs, the interval and the view it was set at, and runs on them whatever the chart shows: on the chart's own bars
  when it shows them, else on the page's own reads of that interval (the chart's lookback, then its latest bars every 5 s with the
  tab in view, 30 s hidden), its indicator computed as the chart computes it. An event market's alerts at another interval read the
  REST bars only, so a bar forming may come late to them (whether Kalshi's event candles carry the bar in progress is unverified).
- **Its settings:** a dialog with its inputs (a value outside an input's bounds is refused, OK greyed, with the bounds said) and each
  colour (each output's, and MACD's histogram below zero; the colour control); OK applies both. A colour left at the catalog's default
  isn't saved, so it follows the default.
- **The indicators** (step 2), TradingView's definitions and defaults, over the closes: Moving Average Simple (SMA 9), Moving Average
  Exponential (EMA 9, started from the simple average of its first 9 bars: StockCharts' start, the owner's choice of 2026-12-03; that
  TradingView's built-in starts the same is unverified, and only the first lengths of a history would differ), Bollinger Bands (20 bars,
  2 deviations; the population's deviation), Relative Strength Index (RSI 14, Wilder's averages), MACD (12, 26 and 9: the line, its
  signal and their histogram) and Average True Range (ATR 14, Wilder's average of the true range). Each is tested against StockCharts
  ChartSchool's worked spreadsheets, and MACD against one worked by hand (`packages/detect/src/reference.test.ts`).
- **VWAP** (the parity phase's slice 2, step 2; decision 58, 182a): Volume Weighted Average Price over the price, TradingView's source
  (hlc3, each bar's typical price, weighted by its volume) and its session anchor: it starts afresh at each of the chart's days,
  New York's (midnight to midnight, as the chart's 1d bars; Kalshi's perp daily candles end at New York's midnight too, 05:00 UTC in
  winter, read 2026-12-04), so on a perp and an event market alike. One pair of bands, at a multiplier of the volume-weighted
  deviation of the typical prices from the VWAP (1 to start; 0 for none). TradingView's VWAP offers three pairs, at multipliers its
  help page doesn't give, and says its deviation is "of the all VWAP values since the last anchor": how its bands are measured, and
  their defaults, are unverified. Null until the day has had volume, and blank on a day the chart holds only from part of the way
  through (its first hours missing), which is only ever the oldest day held: a 1m chart's first read reaches back to New York's midnight
  (up to 1,440 bars) and opens on the newest 400 (the owner's 188b, 2026-12-04), so the day's VWAP shows from the first view, and an
  alert's reads reach back as far. Tested on bars worked by hand (`catalog.test.ts`).
- **Open Interest** (slice 2, step 4): each bar's open interest at its end, in contracts, a line in a pane of its own; on a perp
  from Kalshi's candles (a bar built from several, the last that gives one), and on an event market too, whose bars carry it. Its
  values are written as an oscillator's, with two decimals and no grouping ("5399.00"). It takes alerts as the other indicators do.
- **Funding Rate** (slice 2, step 5), a perp's only (the Indicators dialog offers it on a perp's chart, not an event market's): each
  bar's rate in percent, four decimals ("0.0150"), the last funding's at or before the bar's open, held until the next (Kalshi pays
  every 8 hours from New York's midnight: 05:00, 13:00 and 21:00 UTC in winter, an hour earlier in summer), a line in a pane of its
  own; none before the first funding held. The chart reads the fundings only while the tab has the indicator, or the instrument has an
  alert on it that can still fire: the span its bars reach back to once they are held, the latest every 5 minutes (from
  an hour before, so a funding written late is read again), and older ones as history reaches back. Kalshi's estimate of the next
  funding stays in the tab's header. It takes alerts as the other indicators do (an alert's own reads carry the fundings the chart
  holds).
- **Premium Index** (slice 2, step 6; decision 58, 184a), a perp's only: Kalshi's premium index (what the funding rate is made from,
  "informational" in its spec) in percent, four decimals, each bar's last minute's, a line in a pane of its own; on the 1m and 5m charts
  only, over its last 6 hours: Kalshi serves a second at a time and an hour a read, so the core sends each minute's last value and the
  chart reads the 6 hours in six reads, then the latest every 30 s, while the tab has the indicator (on 1m or 5m) or the instrument has
  an alert on it at one of those. On longer intervals its pane is empty. How late Kalshi's per-second points can come is unverified:
  each read takes the minute before what is held again, so a minute read while still coming in is completed then.

## The detectors

The detection phase's steps 3 to 8 (decision 55, 2026-12-03). The math is the detection package's (`packages/detect`: `detector.ts`,
`candlesticks.ts`, `swings.ts`, `levels.ts`, `trendlines.ts`, `divergences.ts`, `directional.ts`, `breakouts.ts`, `detectors.ts`); the page's side is `chart/detection-model.ts`, `chart/ChartDetections.tsx`,
`chart/DetectorLines.ts`, `detections/detections-store.ts` and `detections/DetectionsSection.tsx`.

- **The candlestick patterns** (step 3), by TradingView's built-in candlestick pattern scripts' definitions (their Pine v6 sources of
  2026-09-29): Engulfing (bullish and bearish, BE), Hammer (H) and Hanging Man (HM), Shooting Star (SS) and Inverted Hammer (IH), Doji
  (D, and the dragonfly DD and gravestone GD), and Morning (MS) and Evening Star (ES). A bullish pattern needs a down trend and a bearish
  one an up trend, the close against its 50-bar average (TradingView's default); the doji family needs none.
- **Swing structure** (step 4), three detectors:
  - **Swing highs and lows:** TradingView's pivots (its built-in "Pivot points high low", 10 bars either side): a high above the 10
    bars before it and the 10 after, marked above its bar, and a low the same below. Each is named against the one before it: Higher
    High (HH), Lower High (LH), Equal High (EH), and Higher Low (HL), Lower Low (LL), Equal Low (EL); the first in the chart's bars is a
    plain Swing High (SH) or Swing Low (SL).
  - **Double Top (DT) and Double Bottom (DB),** and **Head and Shoulders (HS) and Inverse Head and Shoulders (IHS):** Bulkowski's rules
    on the swing points, his percentages read as multiples of the 14-bar ATR. Tops (or shoulders) alike within 1 ATR, a valley (or the
    head over its armpits) at least 3 ATRs deep, a rise into a top (a fall into a bottom), and a close through the valley (or the
    neckline, or the right armpit where the neckline slopes away) within the pattern's width. Marked at the last peak.
- **Support and resistance** (step 5), one detector, **Swing levels**, by improvedbroccoli's own rule (no TradingView built-in of
  horizontal levels was found): the resistance is the latest swing high known, the support the latest swing low known, each from the bar after the swing is
  known until the next swing of its side is. The first close above the resistance is a **Resistance Break** (RB, bullish), the first
  close below the support a **Support Break** (SB, bearish), marked at that bar. A close equal to the level or a wick through it is no
  break, a level breaks once, and a level replaced before it broke is gone.
- **Trendlines and channels** (step 6), two detectors, with what TradingView's built-in "Auto Trendlines" documents (its Help Center
  page, read 2026-12-03), on the same swing points:
  - **Trendlines:** a falling line through the latest two swing highs when the later is lower, a rising one through the latest two
    swing lows when the later is higher. It counts from when its second swing is known, if no close crossed it before, until the next
    swing of its side is known or it has run twice its base (TradingView's limit). Its break is TradingView's: three closes in a row
    beyond it, a **Falling Trendline Break** (FTB, bullish) or a **Rising Trendline Break** (RTB, bearish), marked at the first close
    and known at the third.
  - **Channels** (improvedbroccoli's own; TradingView's chart patterns have none): a trendline and its parallel through the farthest
    bar on the other side between its two swings. Three closes in a row above the top are a **Channel Breakout** (CB, bullish), under
    the bottom a **Channel Breakdown** (CD, bearish).
- **Divergences** (step 7), two detectors, **RSI divergence** and **MACD divergence**, by TradingView's built-in "RSI Divergence
  Indicator" at its defaults (its Pine source, read 2026-12-03): the oscillator's pivots, 5 bars either side, each against the one
  just before it of its kind, if 61 bars or fewer before. A lower low in price with a higher low in the oscillator is a bullish
  divergence (**RSI Bullish Divergence**, **MACD Bullish Divergence**: RD and MD, below the bar), a higher high with a lower high a
  bearish one (above the bar), marked at the later pivot and known 5 bars after it. RSI is 14 bars; MACD's line (12, 26) takes the same
  rules, improvedbroccoli's own, as TradingView's MACD draws no divergences. The hidden divergences (off by default in TradingView's)
  aren't found.
- **Squeezes and breakouts** (step 8), two detectors:
  - **Bollinger squeeze:** Bollinger's Squeeze (StockCharts ChartSchool's "Bollinger Band Squeeze") with TradingView's built-in
    "Bollinger BandWidth" (its Pine source, read 2026-12-03): the bands' width (20 bars, 2 deviations) per 100 of their middle. A bar
    whose BandWidth is at its lowest of the last 125 bars, the bar before's not, begins a **Squeeze** (SQ, neutral), unless one is
    waiting for its break; the first close after it above the upper band is a **Squeeze Breakout** (SBO, bullish), under the lower one
    a **Squeeze Breakdown** (SBD, bearish). None before a chart's 144th bar (125 BandWidths to compare).
  - **Range breakout:** TradingView's built-in strategy "Rob Booker – ADX breakout" at its defaults (its Pine source, read
    2026-12-03): while ADX (14 and 14, TradingView's) is under 18, a close crossing over the highest high of the 20 bars before is a
    **Range Breakout** (RBO, bullish), under their lowest low a **Range Breakdown** (RBD, bearish).
- **Closed bars only, and nothing taken back** (171a): a detector reads the bars whose period has ended (a 1d bar's at its New York
  midnight, a 4h bar's at its own end on a clock-change day); an event chart's forming bar is never judged. A candlestick pattern is known when its last bar closes. A swing point is known 10 bars after it, a double top or a
  head and shoulders at its confirming close: each is announced then, and marked at the bar where it formed. A break of support or
  resistance is known when its bar closes, a trendline's or a channel's at its third close beyond it, marked at the first; a
  divergence 5 bars after its later pivot, marked at the pivot. A squeeze, its break and a range's break are known when their bar
  closes.
- **Each tab's switches** (170b), in the side panel's Detections section, a row per detector under its family: **Auto** announces each
  hit as it becomes known; **Alert** (with Auto) makes the announcement interrupt, a sound and a taskbar flash (173a); **Show** marks every
  hit in the chart's bars (the manual mode). They are saved with the tab and are its own (the owner, 2026-12-03): a new tab, or one a
  pick replaces, starts with none on, though it takes the interval and indicators of the tab viewed last. A tab with a detector on Auto goes on
  reading its bars while hidden (169a: a perp's market and latest candles, an event chart's live bars).
- **On the chart:** a hit is a mark on its bar, with its label: a bullish one below the bar pointing up in the up colour, a bearish one
  above it pointing down in the down colour, a neutral one (the doji, a squeeze) above it as a dot. A detector on Show marks all its hits; one only
  on Auto marks those it announced. A chart's first read (and a new market, interval or YES/NO view) is history: marked when shown, never
  announced. A detector of support and resistance on Show also draws each level as a 1 px line from its swing to its break, the bar the
  next swing replaced it at, or the last closed bar: a resistance in the down colour, a support in the up one. A trendline or a
  channel on Show draws the same way, to its break's third close or the last bar it counted at: a falling line and a channel's top in
  the down colour, a rising line and a channel's bottom in the up one. A divergence on Show draws its line on the candles from its
  earlier pivot to its later, low to low (in the up colour) or high to high (in the down one), once it is known. A range breakout on
  Show draws its box from its first bar to the break, its top in the down colour and its bottom in the up one. The marks and lines
  are also written in lists a screen reader
  reads (`chart-marks`, `chart-lines`; a sloped line with both its prices).
- **Announced:** each hit announced is a line in the Detections section's list (the bar's time, the instrument and interval, the
  pattern in its direction's colour), newest first, up to 100, and a quiet alert on its tab, or an interrupting one where the detector
  is set to Alert. A click on the line brings its tab forward and scrolls its chart to the bar. A closed tab's lines go with it. In the
  pop-out, the main window posts the list, and a click there is asked of the main window.
- **The simulated Kalshi's drill perps** (172a's note): `KXSYNPATTERNPERP` loops the detection package's candlestick drill, every
  candlestick pattern in 73 one-minute bars, and `KXSYNSWINGPERP` its swing drill, a double top and bottom and a head and shoulders and
  its inverse in 188 bars, a swing point every 10 to 14, three breaks of resistance and three of support, and two breaks of falling
  trendlines and two of rising ones, each with its channel; `KXSYNDIVPERP` its divergence drill, a bearish and a bullish divergence
  with RSI and with MACD in 136 bars; `KXSYNBREAKPERP` its breakout drill, a squeeze broken upward with a range breakout and one
  broken downward with a range breakdown in 192 bars. Each loop's bars close one a minute, the loops before are history, and each is placed from the
  minute the simulated Kalshi starts, so its first pattern is announced about 7 minutes after the app starts.

## The drawings

The parity phase's slice 1 (decision 57, 2026-12-04). The pure side is `packages/ui/src/drawing/drawing-model.ts`; the chart's side
`drawing/DrawingLayer.ts` and `drawing/ChartDrawings.tsx`; the core keeps them in `drawings.json` (`packages/core/src/drawings-store.ts`).

- **A drawing belongs to its instrument** (177a), a perp or an event market: every tab and every interval showing the instrument shows
  it, each anchor at its own time and price. An event market's drawings are kept in its YES view's terms and shown turned over in the
  NO view (100 less the price).
- **The tools,** a column down each chart's left edge, beside the plot: the cursor; the trend line (Alt+T) and the ray; the horizontal
  line (Alt+H), the horizontal ray (Alt+J) and the vertical line (Alt+V); the parallel channel; the Fibonacci retracement (Alt+F); the
  anchored VWAP (one click); the rectangle; text; the measure (TradingView's keys, from its shortcut list, while the tab is in view and no dialog is open); the tool in hand clicked
  again, or Escape, gives it up. A horizontal line or ray, or a vertical line, takes one click; a trend line, a ray, a rectangle (two
  opposite corners) or a Fibonacci retracement (its first point, then its second) two; a parallel channel three (its base line's two
  ends, then a point the parallel goes through); the drawing under way is dashed to the pointer. Then the tool goes back to the
  cursor.
- **Anchored VWAP** (the parity phase's slice 2, step 3; decision 58, 183a), the anchor in the column after the Fibonacci retracement:
  one click on a bar, and from the bar holding that time on, the VWAP since it (each bar's typical price, hlc3, weighted by its
  volume), drawn through the bars at every interval, starting in the bar that holds its time at a longer one; its handle at the
  line's start, dragged to move its start; none while its bar is before the bars held (scrolling back draws it once they reach it).
  Kept with the instrument's drawings. No alert on it yet (its line is the bars', which the alerts on drawings don't read).
- **Text:** a click places it and a dialog asks for its words (one line, at most 200 characters); OK keeps it, Cancel or no words
  draws nothing. A double-click on a text asks for its words again (a change like any other: Ctrl+Z gives the old ones back).
- **Magnet, lock and hide** (step 4), at the foot of the column with the bin: the **magnet** puts each anchor placed, or dragged by
  itself, on its bar's nearest open, high, low or close (a drawing dragged whole keeps its shape); a drawing selected can be
  **locked**, then taken but not moved nor its words edited (it can still be removed; its words in the list say "(locked)"); the
  **eye** hides all drawings, as does Ctrl+Alt+H (TradingView's): none drawn nor taken, none selected on any chart, until shown
  again or a drawing tool is picked. The magnet and the hiding are one switch each for every chart, remembered across restarts in the page's storage, as the
  price axis's choice is; a drawing's lock is kept with it.
- **Alerts** (step 5; decision 57, 178a and 179a): the bell in the column sets one, on the drawing selected when it takes alerts (a
  line, a ray or a horizontal one: crossing, crossing up or down, greater or less than; a parallel channel or a rectangle: entering
  or exiting), else on a price (the dialog starts at the last close), with TradingView's triggers (only once, once per bar, once per
  bar close) and Interrupt (a sound, and a taskbar flash while the window isn't in front; ticked to start with) or quiet (only in the
  toolbar's alerts and the tab's mark). On an event market's NO view, an alert means what it says there:
  it is kept in the YES view's terms, its price and its way turned over (NO crossing up is YES crossing down), and reads in each view
  in that view's terms. An alert on a trend line, a ray drawn back in time or a parallel channel reads its line on to the right past
  its last point, so a line drawn over past bars alerts on its break (the owner, 2026-12-04, at slice 1's gate; whether TradingView's
  alerts do is unverified); a rectangle's only within its span. The tab's **Alerts** section in the side panel lists the instrument's, each with its condition and target (its prices as
  the axis shows them) over its trigger and state ("fired: stopped" for an only-once one that fired; "can't fire" for one on a rectangle whose span ends before
  the latest bar, which the dialog says too, since its area isn't there to enter or leave), to
  edit (which restarts it) or remove. They run in the page at each reading of the chart (a perp's latest candles every 5 s in view, 30 s
  hidden; an event market's live bars), the last closed bar judged as detections judge it; one that fires is an alert on its tab, in
  the toolbar's alerts. A hidden tab keeps reading while its instrument has one that can still fire (not stopped, and not ended). At most 50 an instrument; a
  drawing removed takes its alerts with it (an undo brings the drawing back, not its alerts). The Alerts section comes after the
  tab's own sections (the Book; an event's Outcomes) and is the chart's: the popped-out panel, which draws no chart, doesn't show
  it (the alerts still run in the main window).
- **The measure** (TradingView's ruler): two clicks; the box between them in the up or down colour, with the price's change and its
  percent, and the bars and time between, following the pointer after the first click. It is never kept: it goes at the next click,
  Escape or another tool. Also in words for a screen reader (`chart-measure`). An anchor is at the bar under the pointer (past the last bar, the slot there) and the price at its height. A
  drag that scrolls the chart draws nothing. The click is the page's own: Lightweight Charts 5.3.0 drops a second click that comes
  within its double-click time 5 px or more from the first, and a trend line's second anchor was lost.
- **On the chart,** in the accent colour, 2 px: a horizontal line across the plot and a horizontal ray to its right edge, each with
  its price on the price axis; a vertical line down it; a trend line from anchor to anchor, a ray through its second anchor to the
  edge; a rectangle's sides and a parallel channel's two lines, each with its inside faintly filled and the channel's middle dashed; a
  Fibonacci retracement's levels (0, 0.236, 0.382, 0.5, 0.618, 0.786 and 1: 1 at its first point, 0 at its second; TradingView's own
  default set is unverified, its help page naming none) across its span, each with its level and price, its points joined dashed.
  And in a list a screen reader reads (`chart-drawings`).
- **Editing** (step 2), with the cursor in hand: the pointer over a drawing is a move cursor; a press selects it (its handles show: a
  square at each anchor), and a drag moves it by its line (or a rectangle's or a channel's inside), or one of its anchors to the
  pointer (a drawing of two or more), once the pointer has gone 5 px (so a click to select doesn't nudge it), the chart not
  scrolling meanwhile; a click off any drawing, or Escape, lets it go. Delete or Backspace, or the bin at the
  foot of the tools' column, removes the drawing selected. Ctrl+Z undoes the instrument's last change (a drawing added, moved or
  removed) and Ctrl+Y or Ctrl+Shift+Z redoes it, up to 100, back to when the chart started showing the instrument.
- **Kept by the core** in `drawings.json`, with the workspace's safety (whole writes, backups, a damaged file set aside): each
  instrument's list saved whole after each change, at most 200 drawings an instrument and 200 instruments with drawings. The chart's
  corner says so when a read or a save fails (with the core's words), when the core read the drawings from a backup or started with
  none, its file damaged or gone (until a drawing is saved), and when an instrument already has 200 (the click draws nothing).

## The chart's lessons

KVoo built a chart panel on the same library and learned six things. improvedbroccoli's chart is written new, so these are rules for writing it,
not code to carry. Each is cited to KVoo's record.

1. **Times strictly ascend, as whole seconds, and ticks in the same second merge.**
   - Lightweight Charts requires strictly ascending integer times (KVoo's M0 findings, "Other findings"; checked on Lightweight Charts
     5.2.1).
   - Backfill from REST and live ticks that fall within one second are therefore merged into one point before the chart sees them. The
     merge applies where the two meet: the last backfilled bar and the first live ticks.
   - Times in milliseconds are cut to whole seconds first, then merged.
2. **A quiet slot is a blank "whitespace" point, so time stays proportional** (KVoo's D35 point 1).
   - The core sends raw bars. A pure, tested module in the window's code lays them on a regular grid for the chosen interval.
   - A slot with no bar becomes a whitespace point (a time with no value). Without it the library packs bars side by side, and a
     market that trades once an hour looks the same as one that trades every minute.
   - Candles are drawn only for bars that had trades. A bar with no trade is not drawn as a flat candle.
   - KVoo also drew a line by carrying the last price forward (using a bar's `previous` price when it had no trade). improvedbroccoli's chart
     has candles only, so this applies to the line only if one is ever added.
   - A daily point's time is 00:00 UTC of the bar's New York date, not an instant, so daily points sit exactly 24 hours apart (Kalshi
     stamps daily bars 23 or 25 hours apart across a clock change) and the axis, which reads times as UTC, shows the New York date.
3. **Kalshi's $0 placeholder is a different thing from a quiet slot.**
   - A quiet slot is a bar that did not trade, drawn as a blank point (lesson 2).
   - The $0 placeholder is the price a quiet market's bar carries when its book is empty: a $0 bid, or an ask of $0 or $1 (100%), is an
     empty side, not a price (KVoo's D75 point 1).
   - In the bars, an empty side is none (KVoo's D157 points 1 and 11): it is never drawn as a candle at 0 or 100%, and it never feeds
     the NO view's mirror, which would turn a placeholder into a real-looking price.
   - improvedbroccoli's reads of Kalshi follow the same rule for any bar, live or REST. The implied-value candles (see The candle chart) come
     only once rules for these placeholders are tested.
4. **Day-boundary lines sit at New York midnight, a calendar day apart across daylight-saving changes.**
   - KVoo's day breaks were faint vertical lines at the first bar of each Eastern day, drawn only below the 1d interval (KVoo's
     D143 point 6 and D146).
   - improvedbroccoli's rule: a break sits at the first point at or after each New York midnight, so on a clock-change day the lines are 23 or
     25 hours apart in real time and exactly one calendar day apart, with no extra break at the skipped or repeated hour. Tested
     against both 2026 clock changes (`bar-grid.test.ts`).
5. **The first view fits once the REST reply lands, and fits again if the applied range is off by more than a bar** (KVoo's D61 point 7).
   - The chart does not fit on an empty series. It waits for the REST bars, then fits the range it asked for.
   - Lightweight Charts can apply a different range than the one asked for; KVoo saw a narrow-candle case it never reproduced, so it
     fits again when the applied range differs by more than one bar.
   - The newest bar must end up in view. KVoo's stress mode (a 300 ms delay on the reply) checked that.
6. **With no reply after 10 seconds, or a failed one, the chart fits what it holds** (KVoo's D61 point 7).
   - It keeps the old safety net: fit on the first live bar, rather than leave the chart empty and unfitted.
   - The fit never waits for a reply that is not coming. A late REST reply that arrives afterwards still merges under lesson 1.

Two more notes from KVoo's findings apply to the chart's container:

- **The chart skips zero-size resizes** (KVoo's M0 findings, answer 1). A hidden tab's chart has no size. improvedbroccoli keeps hidden tabs
  mounted (rule 5), so the chart sits in a zero-size box and must resize on re-show without a rebuild.

## Testing the window

*From KaDesk's D62 (2026-11-21): the window's code is tested in Playwright, headless, in CI, against a fake core that speaks the same
messages as the real one. The names below are improvedbroccoli's.*

### What runs where

- **The page is the real one.** Playwright's Chromium loads the renderer's dev server (`apps/desktop/vite.renderer.config.mts`, on a
  fixed port, started by Playwright's `webServer`). Nothing in the window's code changes for the tests.
- **A shim stands in for the preload** (`packages/fake-core/src/page-shim.ts`). Playwright adds it as an init script, so it runs before
  the page's own script.
  - It gives the page `window.improvedbroccoli` (the core's environment and state).
  - It hands the page a message port the way the preload does.
  - The page's other APIs (the keys and the pause) are absent unless a test configures them (`deskOptions`: each with its state, and
    the keys' answers).
  - A test then changes them (`desk.setKeys`, `setPause`) and reads which actions the page took (`desk.bridgeCalls()`: the names only,
    never a key ID).
  - Each can also be `'unknown'`: present, with no state until a test sets one, as when main hasn't answered (the page's fail-closed
    branches).
  - The kill switch's, the trading lock's, the caps' and the order groups' bindings and the desk's press went with decision 53. `quit`
    is always there, as in the app.
- **The fake core runs in the test's Node process** (`packages/fake-core/src/`: `fake-core.ts`, `fake-account.ts` (the read-only account's scenario) and
  one file per view). The shim relays the port's messages to it through three Playwright bindings. Its replies go back in order through
  `page.evaluate` (`desk.ts`).
- **It speaks the real core's messages:**
  - the settings, search, one market and live pushes;
  - the account panel's view, pushed at once and every 10 s (the ticket's state, preview and place went with decision 53);
  - the account panel's view, pushed at once and every 10 s;
  - the event grid's: an event's live view (pushed at once, the test's view or, when it has set none, the empty `reading` view, as the
    real core does; pushed at every change; refused with the real core's words when the test says), the value refresh, the owner's
    probabilities and method (recorded, refused while the owner's file isn't ready) and the followed series (limit 200);
  - the ladder's: an event's probability history (one point per slot, the last mid carried forward), from what the test sets, or the
    real core's empty answer; a refusal once when the test asks;
  - the track record's: a series' `track-record` request, answered at once with what the test set for the series (snapshots in the
    store's order, the newest 5,000 at most with `truncated`; settled outcomes only of events whose latest close is an hour past the
    core's clock; `skipped` and `failed` as the test says);
  - a shared limit of 100 live and event subscriptions, refused as `TOO_MANY_LIVE`, as the real channel does; a subscribe for
    an id in use is dropped without an answer;
  - anything else is answered `not in the fake core`.
  - As the real core, after a change the account's state comes 300 ms later (the desk's `refreshMs`; 0 pushes at once).
  - The cross-check (below) keeps its replies' shapes in step with the real core's.
- **Where it differs from the real core, knowingly:**
  - one read again after a change, not the real core's two (300 ms and 2 s);
  - the page's keys and pause APIs are absent unless configured, and their actions change no state by themselves (a test sets the
    state that follows);
  - a search reply is never `filling`, and its hits have no sub-title;
  - the keys' progress lines never come, and their actions answer at once;
  - a reload of the page starts the shim again from its configured values;
  - an event's view is the test's (`eventView` builds a ready one with no pricing: the coverage unproven, the probability and every
    value figure withheld; `emptyEventView` builds the `reading`, `failed` and `not-found` ones); the owner's probabilities and method
    are recorded but change no view;
  - the ladder's history: the 5,000-slot cap (with its second read and `incomplete`) is not played; a $0 bid or $1 ask placeholder
    is not turned into none as the real core does (a script sets none itself);
  - the track record's answer: the snapshots are answered as set, not read back through the snapshot format's parser, and the
    outcomes are the test's, not worked out from markets' results and settlement values;
  - every answer comes at once, so a cancel never meets one in flight.
- **A test scripts the fake core directly:**
  - markets and quotes;
  - positions, orders placed elsewhere, and an order of the app's as the ledger holds it (`addOrder`);
  - a fill, or an order ended outside improvedbroccoli;
  - a list that can't be read;
  - a silent core, a new port (the core restarted), and the core's state;
  - an event's view (`core.events.set` and `clear`, with `eventView`, `emptyEventView` and `eventMarket` to build one), a refused event
    subscription (`refuseEvents`), the value refresh's answer and the owner's file's state;
  - the ladder's answers (`core.ladder.setHistory`, with `failNext` for a refusal);
  - the track record's answers (`core.trackRecord.set` and `clear`, with `failNext` for a refusal, using `TRACK_RECORD_UNAVAILABLE`
    and `TRACK_STORAGE_DOWN` as the real words).
  - Its `received` list shows what the page sent. `desk.flush()` waits until everything the fake core sent has reached the page and
    everything the page sent has reached the fake core, so a click, then `flush()`, then `received` holds the click's messages. What
    the page shows is still checked with Playwright's own waiting assertions (`expect(...).toBeVisible()`).
  - A new port (`desk.connect()`, as when the core restarts) drops whatever the fake core sent for the old one, as a real port's
    undelivered messages die with it.
- **Not money path.** Nothing in `packages/fake-core` or `packages/e2e` is shipped, and the app's own code never imports them. The
  data is synthetic.

### The cross-check

*KaDesk's D62 point 4.* Vitest tests in `packages/core/src/contract` send the same window messages to the real core and to the fake
core, pair what each sends back, and compare the pairs' shapes (`shape.ts`: the same keys holding the same kinds of value all the way
down, the variant fields `type`, `kind`, `how`, `side`, `action` and `state` by value, an empty list matching any list). Where values
must agree too (a result's kind, an order's terms, the lists' lengths), the case says so. They import the fake core without its page
side.

- **The files, by what they cover:**
  - `cross-ticket.test.ts` and `cross-account.test.ts` went with decision 53 (the ticket's and the account view's order half);
    `cross-page.test.ts` and `cross-perps.test.ts` are the page's and the perp tab's;
  - `cross-channel.test.ts`: the real `DataChannel` on the stores' synthetic catalog and the real live hub: the settings, a search, a
    known and an unknown market, an invalid message, the feed on attach, and a live subscription's first push;
  - `cross-event.test.ts`: the real event service and the fake core on the same event: the first push before a read answers
    (`reading`), a failed read and a not-found one, the ready view of a proven and of an unproven event before and after the live
    books (an asymmetric book, so an inverted weight of money fails);
  - `cross-requests.test.ts`: the grid's other requests (the followed series, the value refresh, the owner's probabilities), their
    limits by value, and the replies' shapes and words, the refusals included;
  - `cross-ladder.test.ts`: the real history read over a stand-in Kalshi client beside the fake core given the same data: the grid,
    the carried mid, one-sided and crossed bars, bars out of range, both periods, none, and the refusals (a 404 with its code, a 429);
  - `cross-track-record.test.ts`: the real reader over the real store (in a temporary folder, its rows written by the snapshot
    format's own `toRow`) and a stand-in Kalshi for the outcomes, beside the fake core given the same data: no snapshots, two
    horizons, unreadable rows (`skipped`), more than the 5,000 cap (`truncated`), outcomes that fail (`failed`) or stop at their page
    cap (`partial`), no event settled yet, a snapshot stored twice, and the refusals, whose words are compared.
- **A difference is the fake core's to fix.** The first run found five (the market's series and event, a fresh live subscription's
  empty quote, the ticket's first position (history), the 300 ms re-read), all fixed.
- **Not compared yet:** a cancel Kalshi didn't confirm, a fill, the unreadable lists, a withheld ticket payout, and the second item of any
  list (two non-empty lists compare their first items; an empty list matches any). The Playwright scripts lean on the fake core for
  those.
- **History.** Rule 5's per-tab ticket was a guarded change (Kenning's decision 7), its messages money path (Kenning's decision 21), until decision 53 removed the ticket.

### The scripts

The scripts are `*.e2e.ts` files in `packages/e2e`. They find each seed section by its `data-section` id (`section(page, id)` in
`fixtures.ts`) and scope each of the five market searches to its section. KaDesk's panel-menu, link-group and saved-workspace
scripts are not carried; improvedbroccoli's page replaces them with scripts for the tabs (the last entry below).

- `smoke.e2e.ts`: the window connects and shows the band and the account panel.
- `account-panel.e2e.ts`: the figures above the lists, an order placed elsewhere, Ended today, a fill and Open, a list that can't be
  read, and the side panel's Account section (every position and order, the tab's market's rows first; none on the Account tab) (the
  ticket's order, Cancel and its note went with decision 53).
- `ticket.e2e.ts`, `ladder-trade.e2e.ts` and `chart-orders.e2e.ts` (and `ticket-fill-guard.e2e.ts` before them, fluffyfiesta's decision 15
  cut 5): gone with decision 53.
- `channel.e2e.ts`: a silent core (the panel greys after 30 s, on Playwright's clock), a new port, the core restarting, a refused
  subscription and its retry.
- `book.e2e.ts`: the levels in YES and NO terms, a push, an empty side, placeholder levels, a book resyncing, unreliable, crossed or
  unavailable, no book yet, the feed not live, an unknown and a silent ticker, the live statuses. It reads rows by
  OrderBook.tsx's test ids.
- `picker.e2e.ts`: the rows grouped by event, the count line above them; words, a ticker and an event's ticker; a pick by click and by the keyboard; no hits; every word must match; empty
  and one-character text; Escape; the 30-row limit; the debounce (one search for fast typing).
- `bands.e2e.ts`: no environment marker and the feed first in the status line, the simulated marker, the keys band for each capability (a problem keeps the words and turns the
  border amber; a production status in a simulated window is unknown), the feed band for each state.
- `event-grid.e2e.ts`: picking an event shows its rows; the default four columns fit the side panel without scrolling sideways; a
  refusal and the retry; a live change; a Mine value saved in tenths of a percent; the two owner columns, once chosen; the event's positions in the side panel's Account section with bid, value, P&L, If YES and the total row.
- `ladder.e2e.ts`: opening a market gives its event a tab with a row per market in strike order and both sides (the NO side 100% less
  the YES side); the market opened is the selected row, and a row click moves the selection and the candles; the two owner columns
  (what is held, and what it pays if that market wins, less its cost).
- `window-scroll.e2e.ts`: the page fits at 1920×1000 and at 1264×761, with a long ladder: the window never scrolls, the status line stays
  at the bottom and every part lies inside the window above it (Kenning's decision 50), the side panel and its sections included, on an
  event tab and on the Account tab.
- `track-record.e2e.ts`: a pick reads the series' record once, and with no snapshots the section asks to follow the series (the
  follow toggle sends the change and the record isn't read again); a ready record shows its settled events at the smallest horizon
  with the figures, and the other horizon shows its own; Refresh reads again and shows what changed, and a refused refresh keeps the
  record with a note; a refused first read says so in the core's words; outcomes not read, and partly read.
- `markers.e2e.ts`: the pause marker's states (the exchange and trading pauses); the kill switch's, the trip's, the lock's and the
  groups' tests went with decision 53.
- **Scripts for the tabs (Kenning's page phase):** one script per page section (Kenning's decision 21), on the main path and the one failure that
  matters: a tab with something at stake is never replaced (rule 4), closing a tab asks once with something at stake (rule 10), and
  the sections per tab (rule 5). Every one runs at 1920×1000.

Notes on writing them:

- `page.clock` moves only the page's timers. The fake core's account poll (10 s) and refresh (300 ms) run on Node's real clock, so a
  `fastForward` never makes the fake core poll.
- Key statuses, key IDs and outcomes in the scripts are made up: they go into the init script and the evaluates, so into a failed
  run's trace and report.
- The dev server's page runs in React's StrictMode, which mounts the sections twice at load: a script counts what the page sent from
  after the load.

### The inner size

- **The Playwright checks run at the 1920×1000 inner area** (see The fit). `window-scroll.e2e.ts` also checks a smaller window.
- **The packaged checks run at the screen's maximized size** (settled 2026-11-23): the window opens maximized (`apps/desktop/src/main.ts`)
  and part A doesn't size it, so on this PC's screen the page gets its 1920×1000 area. Part A's clicks don't depend on the size: each is
  aimed at the element's own box, scrolled into view, and made only once the page says the element is under the pointer. Part A checks
  that the toolbar, the strip, the Account tab's sections and an event tab's seven parts are on screen at that size, and that the chart
  draws under the strict style policy (79 of 79 on 2026-11-23, in 29 s).
- A layout rule is checked at that size, so a section that would force the window to scroll fails there. Smaller screens are not tested separately.

### Running them

- `pnpm test:ui` runs the suite (`packages/e2e`, files `*.e2e.ts`; Vitest doesn't pick them up). It starts the dev server itself, or
  reuses one already on its port outside CI.
- The first time on a machine, fetch the browser: `pnpm exec playwright install chromium` (Chromium and its headless shell, about
  750 MB on disk, in `%LOCALAPPDATA%\ms-playwright`).
- One file: `pnpm exec playwright test -c packages/e2e <file>`.
- **Only one Playwright run happens at a time.** Runs share the dev server's port and the `packages/e2e/test-results` folder, and one
  run's clean-up breaks the other's traces. Agents and scripts do not start a second run while one is going.
- To watch a run: `pnpm exec playwright test -c packages/e2e --headed`. A failure keeps its trace in `packages/e2e/test-results`;
  open it with `pnpm exec playwright show-trace <trace.zip>`.
- **CI** runs them on every push, in the Checks workflow's "UI tests (Playwright)" job, on windows-latest. It fetches only the
  headless shell (`--only-shell`). A failed run uploads the report and the traces as `ui-test-report`.
- **Not in the pre-push hook** (KaDesk's D62 point 3): the hook stays at about 20 s, and CI reports a few minutes after the push.
- Playwright's list reporter prints a check mark for a passed test in VS Code's terminal and Windows Terminal, and `ok` in a plain
  console.
