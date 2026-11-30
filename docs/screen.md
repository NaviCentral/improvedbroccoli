# The screen

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

improvedbroccoli's screen is one page per event. This doc holds its rules. It was built in Kenning's page phase (to 2026-12-06): one tab per event
holding KaDesk's sections (the event grid or the ladder, the order book, the ticket, the payoff cards and risk graph, the account panel and
the market picker) and a new candle chart, laid out by the page itself: nothing on it can be moved, docked or added. What was built, and
where it differs from the rules below, is under As built.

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
- **The layout is fixed.** There are no user-arranged layouts, no per-tab layouts, no templates and no link groups (the plan's
  non-goals). What survives a restart is the open tabs, in order, each with a small state (see Settings).

## The page

```
┌ [Event or market…  ↵ replaces tab]      orders 3 · day $4.10 of $10 · alerts 2       ⚙ ┐
├ [Account] [KXHIGHNY-26NOV23 +2 +$1.30 ●] [KXBTCD-… −1 −$0.40] [KXFED-… ⚠]          ▾ ─┤
│ NYC high temp, Nov 23 · closes in 6h 12m · open                                         │
├──────────────────────────────────┬───────────────────────────────────────────────────────┤
│ Outcomes (ladder or grid)        │ Candles: 58–59° YES      1m 5m 15m 1h 4h 1d   YES/NO  │
│ bid · ask · fair · EV · Kelly ·  │                                                       │
│ position · P&L if it wins        ├───────────────────────────┬───────────────────────────┤
│                                  │ Book                      │ Ticket                    │
├──────────────────────────────────┼───────────────────────────┤                           │
│ Strategy: cards, legs,           │ This event: orders,       │                           │
│ payoff graph, Place              │ fills, packages           │                           │
├──────────────────────────────────┴───────────────────────────┴───────────────────────────┤
│ LIVE  PRODUCTION ORDERS OFF  TRADING                                         KILL SWITCH │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

- **The top row is the toolbar,** then the tab strip; **the bottom row is the status line** (Kenning's decision 50): the live feed at the far left, the other markers after it, the KILL SWITCH at the far right. *(Until Kenning's decision 50 the top row was the status band.)* The order groups' chips, G0, G2 and G3 (Kenning's decision 62; [stopping.md](stopping.md), "The status markers"), sit next to the pause marker.
  Three of the markers are widgets (Kenning's decision 55): TRADING / LOCKED, PRODUCTION ORDERS ON / OFF and CAPS (always shown; CAPS LIFTED until
  HH:MM while lifted). A click sets what each shows: the safe direction at once (lock, turn off, restore), the other after the page's
  confirmation, Cancel first (unlock, turn on, lift for 24 hours); one that can't act now ([stopping.md](stopping.md)) can't be clicked,
  and a refusal says why beside it. The tray keeps the kill switch, the latch's state, Show and Quit.
- **Clicking an outcome row** selects that market: the chart, the book and the ticket follow it.
- **There are no sub-tabs** and no panels to add.
- **Where each section comes from.**
  - Outcomes: KaDesk's ladder or event grid, by the event's type (next section).
  - Candles: written new (see The candle chart).
  - Book and Ticket: KaDesk's order book and ticket, one pair per tab (rule 5).
  - Strategy: KaDesk's payoff cards and risk graph, with their Place button.
  - This event: the account panel's orders, fills and packages, cut to the event on the tab, with the Account tab's positions table and
    a total row (the owner's ask, 2026-11-25).
  - The pinned Account tab: the account panel in full, with every position and order.
- **Sections are not panels.** A section is fixed in its place on every tab of a type and has no title-bar menu, no drag and no close.
- **The ticket runs down both lower rows,** beside the book and then This event (the owner's note, 2026-11-29). In one row, its summary,
  Take, orders and Close ran past its height at 1920×1000 and needed a scroll, while This event's table used half of two columns' width. At
  1920×1000 the ticket now shows whole, with a position and resting orders, and This event fits its one column (`window-scroll.e2e.ts`). In
  a smaller window, 1264×761, the ticket still scrolls, less than before, and This event's positions table is a little wider than its column
  and scrolls sideways.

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
   - This departs from the UI research's "duplicates possible but not the default",
     because two tabs on one event would mean two tickets for one market.
3. **The field always shows what Enter will do:** "↵ replaces tab", "↵ new tab" or "↵ goes to open tab".
   - Ctrl+Enter, or a Ctrl+click or middle-click on a search result, does the opposite of the mode for one pick.
   - Rule 4 wins over the override.
   - The default is Replace.
4. **A tab with something at stake is never replaced.** Something is at stake when the tab holds any of these:
   - a typed ticket;
   - payoff legs;
   - a resting order;
   - a position;
   - a working or held package;
   - an order whose outcome is unknown.

   A pick then opens a new tab, and the field says "↵ new tab (this tab has an order)" before Enter.
5. **Each tab has its own ticket,** bound to the tab's selected market.
   - A click on a ladder or grid price fills it on the same page; with One-click armed, it places at once instead (fluffyfiesta's decision 29 point 2).
   - A ticket never carries a price or size to another market.
   - KaDesk's single pending fill was written for one shared Market panel, so it's reworked per tab. That's a guarded change (Kenning's
     fluffyfiesta's decision 7). Its click guard went in step 6 (fluffyfiesta's decision 15 cut 5).
   - Hidden tabs stay mounted, so their drafts and their feeds survive.
6. **Account-wide state sits outside the tabs:**
   - the status band: PRODUCTION (or SIMULATED in tests), the kill switch, the trading lock, the caps and the feed (now the status line at the bottom, without PRODUCTION: Kenning's decision 50);
   - the toolbar's summary: open orders, the day's cost against its cap, and the alerts;
   - a pinned Account tab with every position and order;
   - the settings dialog.
7. **The tab strip is the overview.**
   - **Each event tab's label** names the event and its selected market in words (Kenning's decision 53), the position in contracts, and its
     P&L.
   - **Marks:** ● for activity since the tab was last viewed, ! for an interrupting alert (rule 8), ⚠ for a stale feed. A ! clears when
     the tab is viewed, and the alert history keeps the entry.
   - **A ▾ at the end of the strip** lists every open tab, searchable.
   - **Open event tabs:** 10 at first, raised once Kalshi's subscription limits are checked.
   - **At the cap:** a new-tab pick offers to close the least recently viewed tab with nothing at stake. If every tab has something at
     stake, it says so and opens nothing.

   This is the UI research's persistent row per watched event, carried on the tab strip rather than a strip of its own. There is no
   separate watchlist of prices: the favorites (Kenning's decision 58) list starred events with their status only.
8. **Alerts.**
   - **What raises one:** a fill, a refusal, a tripped order group, a package needing attention, a feed going stale, an event closing
     within 15 minutes while something is at stake, or a favorite's status changing (Kenning's decision 58).
   - **What interrupts** (a sound and a taskbar flash): fills, refusals, trips, packages needing attention and stale feeds. The rest are
     quiet marks.
9. **The layout is fixed and the same on every tab of a type.** Rows never re-sort on live prices.
10. **Closing a tab never cancels anything.**
    - With something at stake, it asks once, naming it ("1 resting order and a position stay on Kalshi").
    - Ctrl+Shift+T reopens the tab, but a typed ticket or legs aren't restored, and its ticket's Post-only starts off.
11. **The keyboard:**
    - Ctrl+L focuses the field. Enter picks; Ctrl+Enter, or a Ctrl+click or middle-click on a result, does the opposite of the mode.
    - Ctrl+Tab and Ctrl+Shift+Tab go to the next and previous tab in order, as browsers do.
    - Ctrl+1 is the pinned Account tab, Ctrl+2 to 8 the event tabs in order, and Ctrl+9 the last. Ctrl+W closes, and Ctrl+Shift+T reopens.
    - The ticket takes its fields in a fixed order: side, price, contracts, Post-only, Send (the Post-only checkbox sits just before
      Send: fluffyfiesta's decision 15, cut 4).
    - Delete cancels the selected order in the event's list. The kill switch's hotkey stops everything.
    - Keys that place orders work only once the owner turns them on.
12. **Confirmations.**
    - **Four always ask** (Kenning's five less the Close's "Close now / Keep", as KaDesk's was: fluffyfiesta's decision 15, cut 1, sends a Close at
      the first press):
      - placing a package (once), the only one of the four on the order path, and packages aren't built yet;
      - re-arming the kill switch;
      - closing a tab with something at stake (rule 10);
      - quitting while a package works.
    - **No order asks otherwise** (fluffyfiesta's decision 15, cut 2): a check that fires refuses the order and names why; no box asks to let an
      order through. The status line's widgets still ask in the page before their other direction (unlock, turn on, lift).
    - **The ticket's cost** always comes from the core, and reads "unavailable" rather than showing a default, as KaDesk's already does.

## Settings

Kept few and global so per-tab customization can't creep back.

- **Global, in ⚙:**
  - the grid's columns;
  - "Value against": fair, or Mine (the owner's own probabilities);
  - the fair-probability method;
  - the bankroll for Kelly;
  - the replace/new default;
  - alert sounds;
  - keys, and the caps' 24-hour lift.
- **Per tab, saved with it:** the selected market, the YES or NO view, and the chart's interval. The ticket's Post-only toggle is per
  tab too, but never saved: it starts off in each new tab and at each start (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 26 point 4).
- **Per market, the owner's data rather than settings:** Mine probabilities, and followed series (series whose track record is recorded).
- **Cut from what KaDesk carries:** the ladder's own probability-history chart, which the page's candle chart replaces (the chart itself now shows in the Candles section's All outcomes), and per-panel
  memory of "Value against".
- **What survives a restart** is a small workspace: the open tabs in order, each with its state above.

## As built

Built in Kenning's page phase, 2026-11-23, in `packages/ui/src`. Where this differs from the rules above, the rules are Kenning's plan's and this is
what the page does.

- **Where it lives.**
  - `shell/`: the page (PageShell), the toolbar, the tab strip, the keyboard, the workspace and the tab registry.
  - `event-tab/`: an event's tab, its P&L and the one-row table of a single market.
  - `account-tab/`: the pinned Account tab.
  - `alerts/`, `settings/` and `chart/` (the candle chart).
  - The workspace (the open tabs in order, each with its selected market, view and interval) is saved by the core
    (`workspace-load`, `workspace-save`), and flushed when the app quits.
- **Hidden tabs stay mounted** (`display: none`) and are told `active: false`, so their drafts and feeds survive (rule 5). A tab's stakes
  (rule 4) are reported by its parts to the tab registry, each part in its own slot: the ticket's typed ticket and its order of unknown
  outcome, the Strategy's legs, the tab's position, and This event's resting orders and orders of unknown outcome.
- **The ticket is per tab** (rule 5): a ladder or grid click fills that tab's ticket only, or, with One-click armed, places at that row's
  market with the count its own ticket reported; the second click of a double click is ignored. The 900 ms click guard is gone (fluffyfiesta's decision 15
  cut 5, step 6; [order-entry.md](order-entry.md), "As built (step 6): orders from the chart"). The ladder and the grid show YES prices and
  read a click in YES terms, whatever the tab's view (open-items.md has the NO view's mapping).
- **The Post-only toggle** (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decisions 26 point 4 and 28 point 4; [order-entry.md](order-entry.md), "`post_only` and
  orders that fill at once") is a checkbox labelled "Post-only" just before Send, so the keyboard goes side, price, contracts, Post-only,
  Send. It belongs to the tab's ticket (its `TicketController`): off in each new tab and at each start, kept across a market switch
  inside the tab, never written to the workspace save or local storage, and not restored when Ctrl+Shift+T reopens a tab. Send sends
  the toggle as it is at the click. For a price that crosses the book:
  - **Post-only off:** the summary adds a line, not a warning, "This order would fill at once, all or part, at your price or better,
    paying the taker's fee; any part not filled rests at your price.", and Send stays on.
  - **Post-only on:** the warning "This order would fill at once, and post-only is on, so it would be refused. Turn post-only off or
    change the price." shows, and Send is off. If the core refuses it anyway (the book moved), the place reads "Not placed: the order would
    fill at once and post-only is on. Turn post-only off or change the price."

  A placed order reads "Placed: it rests on the book until it fills or you cancel it." with post-only on, and "Placed: any part that
  did not fill at once rests until it fills or you cancel it." with it off. A Send held after an unknown outcome stays held whichever
  way the toggle is flipped. Until cut 4 Send placed only post-only orders, and a crossing price always turned it off.
- **The take order** (Kenning's decision 46; [order-entry.md](order-entry.md), "As built (the take order)") is the Take button beside Send,
  and one press sends it (fluffyfiesta's decision 15, cut 1): there is no "Take now / Keep" step. A take goes as a limit 3 steps of the market's own
  grid through the best opposite price (fluffyfiesta's decisions 26 point 3 and 28 point 1), and the button names both prices: "Take: buy YES at 50¢,
  at most 53¢" ("at least" for a sell). While Take is on, what the take would do shows under the button before the press: its side,
  count and the limit it pays at most (or gets at least), the core's cost and fee priced at that limit ("Cost: up to $0.53 for 1
  contract", "Fee: up to $0.00"), and "Fills now or not at all. Nothing is left resting."; a Take that is off shows only why. After a
  fill the result states the limit ("at 53¢ or better"), never the price the window showed. A resting order shows no band line.
  The Close is one press too: its button reads "Close the whole position" ("Closing…" while it is out), with no "Close now / Keep". A
  double press sends one take or one Close, and after an outcome that is unknown the button is held until a state shows another
  position or 10 seconds pass (never resent blind). There is no take on a ladder or grid click and no key for it.
- **A tab's label** names the event in words, shortened (no "?" and no year; a daily high's or low's title as "High temp New York City,
  Nov 25"), then the selected market's own label ("· 49° to 50°"; a row clicked changes it), and the ticker until the words are known
  (Kenning's decision 53). The full title, the label and the market's ticker are in its tooltip, and its accessible name starts with the ticker. When
  the strip is crowded only the event's part clips, never the market's label. The ▾ list shows the same names and finds a tab by its words,
  its market's ticker, its event's ticker or its title. The label shows its contracts (each side's when it holds YES in one market and NO in
  another, as "YES 2 · NO 2") and its P&L marked at the price it could close at now (Kenning's decision 46: a YES held at the YES bid, a NO at the NO
  bid, less its cost). The P&L is "—" with no bid, or while the account, the feed or the event isn't live. A gain rounds down and a loss up.
- **The toolbar's summary** counts improvedbroccoli's open orders and those placed elsewhere, and the day's cost (rounded up) against its cap.
- **Colour** (the owner's scheme, 2026-11-25; `theme/semantic.tsx` and the tokens): a gain or a loss in the up/down colours (green
  and red, or the colour-blind pair) wherever a P&L or a money result is shown; YES as a side in blue and NO in purple; status words by
  meaning (open green; paused, waiting and settling amber; closed, settled and cancelled grey; errors red); figures, prices and names
  brighter than their labels; section headings a brighter grey. Display only: no word or figure changes.
- **The search history** (Kenning's decision 58): the clock button left of the field lists the last 20 events opened (from the search, the history,
  the favorites, the Account tab or the make-room question), newest first, with the title, the ticker and the status, looked up in the
  local catalog when the list opens. A click opens the event as an event row does (a Ctrl+click or a middle-click does the opposite of the
  mode); ✕ forgets one and "Clear history" all. It is kept in the workspace file.
- **Favorites** (Kenning's decision 58): the star after the title in an event tab's header stars or unstars the event (50 at most). The star button
  beside the alerts lists them, newest first, each with its status from the local catalog ("looking…" before the first look): open,
  paused, closed, settled, or not in the catalog. The statuses are looked at when improvedbroccoli starts, when one is starred and each minute
  (the catalog itself is synced every 15 minutes). A change from a status already seen is a quiet alert ("… is now closed (was open)")
  and a dot on the star button until the list is opened. A row opens its event as the history's does; ✕, the tick boxes with "Remove
  selected", "Remove all closed" (closed or settled) and "Remove all settled" take them off. They are kept in the workspace file.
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
  series sort by name under Name and stay as followed otherwise. Each list's choice is kept in the workspace file. A favorite event's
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
  records backfill (every fill Kalshi has and the results of markets traded, into the ledger; [ledger.md](ledger.md), "As built (the
  backfill…)"), with its step and counts on a line below, polled each second while it runs, and Cancel. "Export the ledger…": the whole ledger to
  CSV, Excel or both, in a folder the owner picks, named yyyy-mm-dd by default ([ledger.md](ledger.md), "As built (the ledger
  export, Kenning's decision 66)"). The records phase's other parts join it there.
- **Settings** (⚙): Value against, the bankroll and Kelly fraction, the replace/new default, alert sounds, the grid's columns, the keys
  and the caps' lift. The fair-probability method is shown, not set: the core keeps it per event, chosen in the event's outcomes (Kenning's decision 46, amended a
  third time).
- **The refinement (Kenning's decision 53, 2026-11-24):**
  - **Right-click in a text box** shows Cut, Copy, Paste and Select all, each enabled only when it can act there; on text selected
    elsewhere, Copy alone; nowhere else a menu. They are Electron's own edit roles (`apps/desktop/src/edit-menu.ts`), so no clipboard
    permission is asked for and no text passes through improvedbroccoli's code.
  - **A section can be zoomed** (Kenning's decision 56): the ⤢ button at the right of its heading, or a double-click on the heading, lifts the same
    section (not a copy: everything in it keeps working and keeps its state) to the middle of its tab, 5% from each edge, over a dimmed
    backdrop that covers the tab only, so the toolbar, the tab strip and the status line (the kill switch) stay clear. The ✕ button, the
    double-click, Escape (unless a dialog, menu or list is open on screen) or a click on the backdrop brings it back. One section per tab;
    the zoom belongs to its tab. The Account tab's sections scroll inside themselves, so their button stays in place.
  - **The toolbar's results lead with events:** one row per event (its title shortened as its tab shortens it, its ticker, its status),
    the events ordered by their busiest market, the event's markets beneath it in words (each with its ticker, small). Picking an event
    row opens the event on its busiest matching market, or, when the event's tab is already open, goes to it and keeps its selected
    market; picking a market opens the event with that market selected. Arrow keys, Enter,
    Ctrl+Enter, a Ctrl+click and a middle-click work through every row. The count line ("2 events, 6 markets shown.") has its own line above the rows.
    The catalog's search returns each market's event title for the list; a search word matches only the market's own words (matching
    the title too cost about a quarter second a search on the real catalog: the owner's choice, 2026-11-24).
  - **The Account tab leads with the figures:** Cash and Portfolio value (Kalshi's balance, from the core's one balance read of the
    primary account across its shards, rounded down, with the read's age; "—" without a good read: the core reads the balance while the
    Account tab or an event tab is open, and a figure over the read interval and a minute old shows "—"), then the funding line.
    Positions are a table: the market in words (its ticker in the title), the
    side held and contracts, the cost, the bid on the held side, the value and the unrealised P&L, by the event tab's own marking
    (Kenning's decisions 46 and 54: a YES at the YES bid, a NO at the NO bid, less the cost; "—" unless the account, the feed and the market are
    live; a gain rounds down and a loss up). Quotes are watched only while the tab is in view, for the first 40 positions. Orders are
    named the same way; Cancel is unchanged. The status column is a compact block.
  - **This event shows the same table, cut to the event** (the owner's ask, 2026-11-25): its orders and positions named by the
    markets' labels, the positions valued from the tab's own quotes (no second subscription) and marked only while the account, the
    feed and the event are live, as the tab's label is; a total row sums the lines' cost, value and P&L, each "—" when any line's is,
    so the total P&L is the tab label's. A position is valued only while its market is active (Kenning's decision 59): a paused or closed
    market's reads "—" here, on the tab's label and in the one-market table, as on the Account tab.
    An "If YES" column (the owner's ask, 2026-11-25) shows each market's P&L if it resolves YES (YES shares pay $1 each, NO shares
    nothing, less the cost), the grid's "P&L if it wins"; its total is that figure with one market held and blank with several, since
    only one market of an event can win.
  - **The header** shows the event's title once, Kalshi's sub-title only when it has words the title lacks, then the close and status
    as muted facts; the Outcomes heading doesn't repeat the title.
  - **Sizes of resting depth** (the Outcomes table's bid and ask sizes, the book's levels) are whole contracts rounded down, "<1" under
    one, with the exact size in the book cell's title; a position or an order keeps its exact size. The Outcomes table's 13 columns fit
    the section without scrolling sideways.
  - **The book** fills its section and shows as many levels a side as fit (3 to 20), asks on the spread and bids hanging from it.
  - **The distribution** fills the Outcomes section under the table. Its heading names what the plot shows, with a key for the median's
    line and the expected range's band, so no label sits in the plot: "Market-implied (fair, power method) · median: … · expected range:
    … to … · mean, or why there is none (the open-ended outcomes hold X%)"; the expected range is the middle 68%, as its hover says.
  - **The Strategy figures** are "Best case" and "Worst case" (the cards, the build table, the summary and the graph's lines), each
    signed and coloured by its own sign.
- **Not done:** packages, in This event and in the alerts (Kenning's synthetic options phase), and the subscription limits that would raise the
  10-tab cap.

## The candle chart

Kenning's decisions 3 and 4.

- **Written new on Lightweight Charts with its defaults,** fed by the candle service carried from KaDesk.
- **Fixed options:**
  - intervals 1m, 5m, 15m, 1h, 4h and 1d;
  - the YES or NO view, its price axis fitted to the visible bars and the live price (10% room each side, at least 4 points, within
    0–100%), or the whole 0–100% at the toolbar's Fit / 0–100% toggle, one choice for every chart, kept in local storage (Kenning's decision 53);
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
  - **the owner's resting orders and position** (orders from the chart, 2026-11-27; orders are placed, moved and cancelled from the chart
    since step 6, below), as price lines for the selected market, from the account view the event tab already holds. Each resting
    order is a solid line at its price in the view's terms, 2 px thick for improvedbroccoli's own (so it is easy to find and grab; the owner's
    note on the gate's run, 2026-11-29) and 1 px for one placed elsewhere, as the candles are (a YES buy is a bid and a YES sell an ask; a NO buy
    at p is a YES ask at 100% less p, a NO sell a YES bid there; the NO view mirrors them), in the bid or the ask line's colour
    (`--improvedbroccoli-bid`, `--improvedbroccoli-ask`), labelled beside the line with its side and count ("Bid 1", "Ask 2.5") and on the price
    axis with its price. Orders of one side at one price are one line with their counts summed, improvedbroccoli's apart from those placed
    elsewhere. An order placed elsewhere (the owner's, but improvedbroccoli can't move or cancel it) is dotted and labelled "· elsewhere"
    ("Ask 2 · elsewhere"). The position is a dashed line in the secondary text's grey (`--improvedbroccoli-text-secondary`) at its average
    price (its cost over its size), labelled in its own side's terms ("Position 2 NO @ 30¢"), so a NO position on the YES view (at 70%)
    still reads as bought at 30¢. Nothing is drawn for what has no readable price: a flat position or one with no known cost, or a price
    or an average not strictly between 0 and 100%. The lines are always shown (not under the Bid/Ask chip), outside the axis's fit, and
    faded to 45% opacity while the account view is unavailable (its last lists kept, as This event greys them); a visually hidden list repeats each line
    in words ("Bid 1 at 25%") for screen readers and tests. An own order shows at the price and count Kalshi's resting list gives it, so
    a moved order is drawn where it rests (the account view's, step 6). Rules in `chart/owner-lines.ts`;
  - **orders from the chart** (step 6, 2026-11-28; fluffyfiesta's decision 29 point 2; the rules are [order-entry.md](order-entry.md), "As built (step 6):
    orders from the chart", in `ticket/chart-intent.ts`):
    - **a click** (a press and release within 3 px, no pan or zoom between, not on an axis) at or below the bid buys YES there, at or above
      the ask buys NO at 100% less, rounded to whole cents away from the market; inside the spread, or with no sound book, it is refused.
      Unarmed it fills the ticket and sends nothing (the chart says so); armed it places, previewed first. The market it is judged against,
      the live book's best bid and ask now, is drawn across the chart as two dashed lines with their prices on the axis (`market-lines.ts`),
      since the bid and ask lines are their history;
    - **the handles** (`chart/order-handles.ts`): each line of own orders has a ✕ box at the pane's left edge (the library draws each price
      line's label at the right edge, over anything there), which cancels the line's own orders, armed or not; the position line has a
      Close box there while armed; lines placed elsewhere have none;
    - **the drag,** armed only: a press within 8 px of a line of one own order drags it, a dashed ghost line showing the snapped price,
      and the release moves the order by amend. Armed, a press within 8 px of any line is never a click, so it never places a new order
      beside a line. The cursor shows what a press would do (`hoverCursor`): up and down arrows within reach of a line a drag may move
      (one own order, the account view fresh), not-allowed within reach of one it may not (the position, an order placed elsewhere, a line
      merging several orders, any while the account view is stale) and where two boxes overlap, and a hand over a box. At 4 px the line was hard to grab, and a missed grab was a click (the owner's note on the gate's run, 2026-11-29). Escape, a lost pointer, the window's blur, a disarm or a change of market or view abort it, and pan and zoom
      are restored on every exit;
    - **the One-click chip** in the chart's toolbar (`chart/OneClickChip.tsx`) arms and disarms One-click, for the whole window and the
      session, never saved; while armed, a red ONE-CLICK marker shows in the status line beside the keys chip, and a click on it disarms
      ([stopping.md](stopping.md), "The status markers"). Any stop disarms it and blocks arming;
    - **a refusal** shows as a short note on the chart.
  - **history on scroll** (the chart phase): once the owner has scrolled or zoomed (a range change during a press on the chart or
    within 500 ms of a wheel: a plain click or a drag on the price axis doesn't count), a view within 20 bars of the oldest bar held
    asks for the 400 bars before it and merges them in place, one read at a time, until the market's open (a quiet window counts as
    covered when the open is known). A reload (re-shown, back from All outcomes, a lost port, a retry) merges into what is held, unless
    what is held ends before the reload's 400 bars start (a long hide): then it starts again, so no unread stretch is drawn as quiet.
    Rules in `chart/chart-history.ts`.

  **All outcomes** (the chart phase): the Candles heading's chips choose "This market" (the default) or "All outcomes", which draws
  each market's mid over time (stacked areas for a bracket event, one line per market for a threshold event) from the event-history
  read, its slots following the candle chart's interval (1-minute slots for 1m to 15m, hourly for 1h to 1d). A single-market event
  offers no choice. Rules in `event-tab/outcomes-chart-model.ts`.

  Kalshi serves 1-minute, 1-hour and 1-day bars, and the carried service builds 5m, 15m and 4h from them. There are no templates, no
  indicator settings, no drawing tools and no chart-type menu.
- **KVoo's chart lessons go into this doc instead of its code:** the next section holds them, with their detail.
- **Implied-value candles for numeric events** (temperatures, BTC brackets) come after the records phase.
  - They use Kalshi's event candlesticks, which return every market's bars in one call (1, 60 or 1,440 minutes; no key needed).
  - A call stops at 5,000 candles counted across markets and periods, so the reads page on `adjusted_end_ts` (KVoo's research notes).
  - They're built once rules for missing bars and $0 placeholders are tested.

## The perp tab

The chart phase (2026-11-27), read-only: a Kalshi perpetual on a chart, its header and its book. Nothing in it places an order.

- **Opened from the toolbar's search.** Perps come after the event groups, so an event search keeps its first rows and Enter's
  default: a row has the perp's title in bold, its ticker faint, "perp · <asset class>" on the right, and its status word when it
  isn't open; the count line adds them ("1 event, 1 market, 1 perp shown."). A pick follows the event picks' Enter rules (go to its
  tab, replace the tab in view, or open a new one); the tab cap counts both kinds; perps stay out of the search history. The core
  keeps the list of perps for 5 minutes, and its last good copy through a failed read (`market-search.ts`, `perp-service.ts`).
- **The tab:** labelled with the title, a dot and the ticker (the title clipped first when the strip is crowded; the tooltip adds
  "perp"). It closes without asking (nothing is at stake in it), and Ctrl+Shift+T brings it back with its interval. It is saved with
  the workspace beside the event tabs.
- **Chart-first:** the header line across the top, the chart in the rest of the width, the book a column beside it (300 to 380 px).
- **The chart** (`perp/PerpChart.tsx`; rules in `perp/perp-chart-model.ts` and `perp/perp-price.ts`):
  - intervals 1m, 5m, 15m, 1h, 4h and 1d: Kalshi serves 1-minute, hourly and daily candles (daily ones ending at New York midnight),
    and the core builds 5m, 15m and 4h from them as it does for events;
  - candles of the trades, volume, the bid and ask lines (carried across quiet slots, a gap for an empty side, drawn over the
    candles with the Bid/Ask chip, as on the event chart), New York day breaks below 1d, and history on scroll: Kalshi serves no candles while a perp is closed, so an empty window
    is held as quiet and the reads go on, ending only once empty windows in a row cover 5 days;
  - each 30 s poll redraws from the first slot its window reads, so a bar Kalshi serves late is drawn; a hide longer than 400 bars
    reads afresh; a change in the contract's size or multiplier redraws the whole series;
  - prices as the underlying's (the contract price divided by contract size times multiplier, computed exactly and rounded only at
    the shown decimals, which follow the tick); a line at the plot's top right gives the crosshair's price in both terms;
  - the axis is the library's fit of the visible bars: no 0-100% toggle and no YES/NO, which are an event's.
- **The header** (`perp/perp-header.ts`): the title and ticker, status (open, paused or settled, the search's words), hours ("trades around the clock", "open, closes in ...",
  "closed, opens in ..." or "closed until ..."), last, the mark (the settlement mark), the liquidation mark, the index, funding (the
  estimate's rate as a percent, rounded to 4 decimal places, and the time to the next funding), leverage with the estimates by notional, 24-hour volume and open
  interest; each price the underlying's first and the per-contract one in grey; a dash for anything absent.
- **The book** (`perp/perp-book-model.ts`): one ladder, the asks above (best at the bottom), a spread row, the bids below (best at
  the top), each row with a depth bar in its side's colour, the price in both terms, the size and the running total. It says
  "loading" before its first read and "no orders on the book" for an empty one. For a perp Kalshi doesn't have, the chart and the
  book say "no such perp" and the book stops reading.
- **Reads:** REST, polled only while the tab is shown, one read at a time, the last value kept through a failed read: the market
  every 5 s, the book every 2 s, the latest candles every 30 s (Kalshi never serves the period in progress). The core reads perps in
  a bucket of its own at 200 tokens a second, half of Kalshi's Basic perps budget. The margin feed isn't used: its signed
  handshake is unverified ([kalshi-facts.md](kalshi-facts.md), "Perpetuals").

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
  - It gives the page `window.improvedbroccoli` (the core's environment and state, and the caps' lift only when a test sets one).
  - It hands the page a message port the way the preload does.
  - The page's other APIs (the keys, the kill switch, the trading lock, the pause, production orders) are absent unless a test
    configures them (`deskOptions`: each with its state, and the keys' and the kill switch's answers).
  - A test then changes them (`desk.setKeys`, `setKillSwitch`, `setTradingLock`, `setPause`, `setProductionOrders`) and reads which
    actions the page took (`desk.bridgeCalls()`: the names only, never a key ID).
  - Each can also be `'unknown'`: present, with no state until a test sets one, as when main hasn't answered (the page's fail-closed
    branches).
  - A test can give the kill switch the state a press or a re-arm leads to (`pressState`, `rearmState`). `quit` is always there, as in
    the app.
- **The fake core runs in the test's Node process** (`packages/fake-core/src/`: `fake-core.ts`, `fake-trading.ts`, `fake-checks.ts` and
  one file per view). The shim relays the port's messages to it through two Playwright bindings. Its replies go back in order through
  `page.evaluate` (`desk.ts`).
- **It speaks the real core's messages:**
  - the settings, search, one market and live pushes;
  - the ticket's state (pushed at once and every 5 s), its preview and place (judged as the ticket service and the gateway judge
    them: the per-order and day's caps, the market's status and price grid, the live book, a take's slippage limit, the crossing test as the place's post-only says; a resting order has no band), and its cancel (Close and
    put-back: Close is refused `not-in-fake-core`, and a put-back answers that nothing waits to be put back);
  - the account panel's view, pushed at once and every 10 s;
  - the event grid's: an event's live view (pushed at once, the test's view or, when it has set none, the empty `reading` view, as the
    real core does; pushed at every change; refused with the real core's words when the test says), the value refresh, the owner's
    probabilities and method (recorded, refused while the owner's file isn't ready) and the followed series (limit 200);
  - the ladder's: a series' next events (the event in view left out, only those closing after `afterTs`, earliest close first, cut to
    `limit`) and an event's probability history (one point per slot, the last mid carried forward), from what the test sets, or the
    real core's empty answers; a refusal once when the test asks;
  - the payoff preview's: a payoff subscription (subscribe, legs, presets, unsubscribe) pushed at once and at each change that changes
    the view, always carrying the subscription's event and the legs the page last sent; the rest is what the test sets for the event,
    or the real core's view of an event it has no fresh read of (every figure withheld `no-fresh-event-read`);
  - the track record's: a series' `track-record` request, answered at once with what the test set for the series (snapshots in the
    store's order, the newest 5,000 at most with `truncated`; settled outcomes only of events whose latest close is an hour past the
    core's clock; `skipped` and `failed` as the test says);
  - a shared limit of 100 live, event and payoff subscriptions, refused as `TOO_MANY_LIVE`, as the real channel does; a subscribe for
    an id in use is dropped without an answer;
  - anything else is answered `not in the fake core`.
  - As the real core, a ticket's first state says `position: null` (not read yet) and the next one has the position; after a change
    the ticket's and the account's states come 300 ms later (the desk's `refreshMs`; 0 pushes at once).
  - The cross-check (below) keeps its replies' shapes in step with the real core's.
- **Where it differs from the real core, knowingly:**
  - one read again after a change, not the real core's two (300 ms and 2 s);
  - the ticket's fee is a stand-in, 0 unless a test sets one; the caps' lift isn't judged (the band shows, the caps don't lift);
  - the preview's payoff is always a value; the real core withholds it for a market that doesn't settle the usual way;
  - the payoff builders' cards always have one build (YES on the A market) whatever the target, and no "Fewer legs" table, where the
    real core's depend on the target;
  - the page's keys, kill switch, trading lock, pause and production-orders APIs are absent unless configured, and their actions
    change no state by themselves (a test sets the state that follows);
  - a search reply is never `filling`, and its hits have no sub-title;
  - the keys' progress lines never come, and their actions answer at once;
  - a reload of the page starts the shim again from its configured values, where main keeps the latch and the lock across a reload;
  - an event's view is the test's (`eventView` builds a ready one with no pricing: the coverage unproven, the probability and every
    value figure withheld; `emptyEventView` builds the `reading`, `failed` and `not-found` ones); the owner's probabilities and method
    are recorded but change no view;
  - the payoff preview's figures are the test's (the fake never prices); every push is at once, so the real core's cap of 4 a second
    and its once-a-second rebuild are not played;
  - the ladder's reads: the 5,000-slot cap on the history (with its second read and `incomplete`) and each list read's 4-event cap
    are not played; an event closing exactly at `afterTs` is left out (the stand-in's reading of Kalshi's `min_close_ts`,
    **unverified**); a $0 bid or $1 ask placeholder is not turned into none as the real core does (a script sets none itself);
  - the track record's answer: the snapshots are answered as set, not read back through the snapshot format's parser, and the
    outcomes are the test's, not worked out from markets' results and settlement values;
  - every answer comes at once, so a cancel never meets one in flight.
- **A test scripts the fake core directly:**
  - markets and quotes;
  - positions, and orders placed elsewhere;
  - a fill, or an order ended outside improvedbroccoli;
  - the next place's or cancel's answer, a preview, a list that can't be read;
  - a silent core, a new port (the core restarted), and the core's state;
  - an event's view (`core.events.set` and `clear`, with `eventView`, `emptyEventView` and `eventMarket` to build one), a refused event
    subscription (`refuseEvents`), the value refresh's answer and the owner's file's state;
  - the ladder's answers (`core.ladder.setNextEvents` and `setHistory`, with `failNext` for a refusal, of either read or only of the
    `kind` named);
  - the payoff preview's answers (`core.payoff.set` and `clear`, with `refusePayoff` for a refusal);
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
  - `cross-ticket.test.ts`: the replay harness's real core playing a place and a place with its cancel: the ticket's first state, an ok
    preview and one over the per-order cap, the place's and the cancel's results, a place refused `per-order-cap`, and the state after
    each;
  - `cross-account.test.ts`: the account view after the subscribe (an order placed elsewhere, a position and its cost basis), after a
    place and after its cancel (the ended order's terms and `how`);
  - `cross-channel.test.ts`: the real `DataChannel` on the stores' synthetic catalog and the real live hub: the settings, a search, a
    known and an unknown market, an invalid message, the feed on attach, and a live subscription's first push;
  - `cross-event.test.ts`: the real event service and the fake core on the same event: the first push before a read answers
    (`reading`), a failed read and a not-found one, the ready view of a proven and of an unproven event before and after the live
    books (an asymmetric book, so an inverted weight of money fails);
  - `cross-requests.test.ts`: the grid's other requests (the followed series, the value refresh, the owner's probabilities), their
    limits by value, and the replies' shapes and words, the refusals included;
  - `cross-ladder.test.ts`: the real ladder reads over a stand-in Kalshi client beside the fake core given the same data: the next
    events (order, limit, exclusion, `afterTs`, a null close, none), the history (the grid, the carried mid, one-sided and crossed
    bars, bars out of range, both periods, none) and the refusals (a 404 with its code, a 429, no ladder service);
  - `cross-payoff.test.ts`: the real event service beside the fake core given the same event and the same page messages: the view
    before any read, no legs, one leg priced, the preset cards on the real view's line, a legs update, and the refusal of a core with
    no event service; a table test sends every kind with ends null, -1, 0, 1, n-1 and n on lines of 2 to 5 outcomes, with and without
    probabilities, and compares the targets by value;
  - `cross-track-record.test.ts`: the real reader over the real store (in a temporary folder, its rows written by the snapshot
    format's own `toRow`) and a stand-in Kalshi for the outcomes, beside the fake core given the same data: no snapshots, two
    horizons, unreadable rows (`skipped`), more than the 5,000 cap (`truncated`), outcomes that fail (`failed`) or stop at their page
    cap (`partial`), no event settled yet, a snapshot stored twice, and the refusals, whose words are compared.
- **A difference is the fake core's to fix.** The first run found five (the market's series and event, a fresh live subscription's
  empty quote, the ticket's first position, the 300 ms re-read), all fixed.
- **Not compared yet:** a cancel Kalshi didn't confirm, a fill, the unreadable lists, a withheld payoff, and the second item of any
  list (two non-empty lists compare their first items; an empty list matches any). The Playwright scripts lean on the fake core for
  those.
- **The cross-check in improvedbroccoli.** Rule 5's per-tab ticket is a guarded change (Kenning's decision 7). Any ticket message that changes shape for it
  changes its cross-check case in the same change, since the ticket's messages are money path (Kenning's decision 21).

### The scripts

The scripts are `*.e2e.ts` files in `packages/e2e`. They find each seed section by its `data-section` id (`section(page, id)` in
`fixtures.ts`) and scope each of the five market searches to its section. KaDesk's panel-menu, link-group and saved-workspace
scripts are not carried; improvedbroccoli's page replaces them with scripts for the tabs (the last entry below).

- `smoke.e2e.ts`: the window connects and shows the band and the account panel.
- `account-panel.e2e.ts`: the figures above the lists, an order placed through the ticket, one placed elsewhere, Cancel and its note,
  Ended today, a fill and Open, a list that can't be read, a cancel Kalshi didn't confirm.
- `ticket.e2e.ts`: the preview's figures, Send, a refused place, the per-order cap, a cancel, a fill, the caps' lift band, and the
  Post-only toggle (off at first, a crossing price sent without it, ticked a crossing price held back, kept across a market switch, off
  in a new tab).
- `channel.e2e.ts`: a silent core (the panel greys after 30 s, on Playwright's clock), a new port, the core restarting, a refused
  subscription and its retry.
- `book.e2e.ts`: the levels in YES and NO terms, a push, an empty side, placeholder levels, a book resyncing, unreliable, crossed or
  unavailable, no book yet, the feed not live (Send off), an unknown and a silent ticker, the live statuses. It reads rows by
  OrderBook.tsx's test ids.
- `picker.e2e.ts`: the rows grouped by event, the count line above them; words, a ticker and an event's ticker; a pick by click and by the keyboard; no hits; every word must match; empty
  and one-character text; Escape; the 30-row limit; the debounce (one search for fast typing).
- `bands.e2e.ts`: no environment marker and the feed first in the status line, the simulated marker, the keys band for each capability (a problem keeps the words and turns the
  border amber; a production status in a simulated window is unknown), the feed band for each state.
- `event-grid.e2e.ts`: picking an event shows its rows; a refusal and the retry; a live change; a Mine value saved in tenths of a
  percent.
- `ladder.e2e.ts`: a pick shows the event's rows in strike order with both sides; the next events' columns and a move to one; the
  history's legend (until the candle chart replaces it); a refused read of each kind, the other read answered.
- `payoff.e2e.ts`: a pick subscribes to the event; a leg from the add row, its size and "what if" price, and its removal, each sent and
  shown in the legs, the summary and the outcomes; a refusal and the section's own retry; the five preset cards, a stepper and a
  card's size sent, and "Use these legs".
- `payoff-links.e2e.ts`: a Shift+click on a ladder or grid bid or ask adds a leg to the Payoff, which shows that event; a plain click adds
  no leg and fills the ticket.
- `window-scroll.e2e.ts`: the page fits at 1920×1000 and at 1264×761, with a long ladder: the window never scrolls, the status line stays
  at the bottom and every part lies inside the window above it (Kenning's decision 50).
- `ladder-trade.e2e.ts`: a plain click on a ladder or event grid price cell fills the ticket on that market (the cell's hover
  words, `data-fills`, the price kept when the book moves, nothing placed); the four ladder cells' mapping (a bid buys that side at the
  bid, an ask the other side); Send after a click places exactly the order the click set; the grid's bid and ask; a one-sided book's
  cell filling nothing; a click on another market giving a fresh form, and a click on the same market's other side keeping the count.
- `chart-orders.e2e.ts`: orders from the chart (step 6), with One-click armed and not, against the fake core.
  `ticket-fill-guard.e2e.ts` went with the 900 ms click guard (fluffyfiesta's decision 15 cut 5).
- `track-record.e2e.ts`: a pick reads the series' record once, and with no snapshots the section asks to follow the series (the
  follow toggle sends the change and the record isn't read again); a ready record shows its settled events at the smallest horizon
  with the figures, and the other horizon shows its own; Refresh reads again and shows what changed, and a refused refresh keeps the
  record with a note; a refused first read says so in the core's words; outcomes not read, and partly read.
- `markers.e2e.ts`: the kill switch's states, its press (taken or refused) and every re-arm outcome's words; the trading lock;
  production orders (on, off, simulated); the exchange and trading pauses.
- **Scripts for the tabs (Kenning's page phase):** one script per page section (Kenning's decision 21), on the main path and the one failure that
  matters. Where an order could be touched, they are thorough: a tab with something at stake is never replaced (rule 4), a ticket per
  tab (rule 5), closing a tab cancels nothing (rule 10) and the confirmations that always ask (rule 12). Every one runs at 1920×1000.

Notes on writing them:

- `page.clock` moves only the page's timers. The fake core's ticket poll (5 s), account poll (10 s) and refresh (300 ms) run on Node's
  real clock, so a `fastForward` never makes the fake core poll.
- A field that follows the book (the ticket's price) is typed in one step, not with `fill()`: `fill()` selects, then types, and a
  followed price landing between the two gives "4742" (the page is right: no keystroke had come yet).
- The production-orders marker says ON only while the owner's setting is on (Kenning's decision 38):
  `markers.e2e.ts` sets it with `desk.setProductionOrders`.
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
