# improvedbroccoli: the decision log

Dated, with the reasoning. A bare "decision N" is improvedbroccoli's. History keeps its owner: "fluffyfiesta's decision 29",
"Kenning's D46", "KaDesk's D53", "KVoo's D56".

## The founding decisions (2026-11-29)

The owner, 2026-11-29, in fluffyfiesta's chat:
- "Prepare to fork this as a project to make a TradingView parity project, while also continuing this project."
- "Both will use the already-validated, robust money path that has been refined over the last few projecs."
- On the eight points put to them: "All correct, however do not migrate #6. The structure and functions can stay, but the existing exports
  should not port and the new project will begin only with tranactions from 2026 and forward. Use this repo:
  https://github.com/NaviCentral/improvedbroccoli".

fluffyfiesta records the fork as its decision 31.

1. **improvedbroccoli is built: TradingView parity for Kalshi's products,** event contracts and perpetuals, on fluffyfiesta's money path.
   - fluffyfiesta keeps TradingView parity as a non-goal; here it is the goal.
   - The chart-first window comes here: the chart filling the window, and a narrow side panel with favorites, orders and the ticket that pops
     out to a second screen while the main window stays open.
   - fluffyfiesta continues with its own plan.

   Why: the owner's instruction.
2. **The name is `improvedbroccoli`,** lowercase, no dash. The repo is `NaviCentral/improvedbroccoli`, and the local folder
   `c:\Users\stebe\dev\improvedbroccoli`.
3. **The import.** improvedbroccoli's first commit is fluffyfiesta's tree at `5824c1d` (tagged `improvedbroccoli-import` in fluffyfiesta's
   repo), verbatim and without its history, except CLAUDE.md, `docs/plan.md` and `docs/decisions.md`, which are improvedbroccoli's. Then:
   - fluffyfiesta is renamed improvedbroccoli in code, configuration and the docs that describe the app;
   - the carried code's bare decision citations are marked as fluffyfiesta's;
   - the clashes of point 6 are fixed.

   Why: fluffyfiesta's import of Kenning, and Kenning's of KaDesk, worked, and their tests and mutation scripts arrived still valid.
4. **The repo is public,** like fluffyfiesta's (fluffyfiesta's decision 18). It publishes what fluffyfiesta's tree holds: the production run
   records in its docs (tickers, fills, prices and dates), the workstation's hostname and the Windows username in its paths.

   Why: a public repo's Actions minutes are free.
5. **The same Kalshi account as fluffyfiesta, with improvedbroccoli's own key pair, and each app's caps as they stand.** Read in the
   carried code on 2026-11-29, after the owner's answer:
   - **Each app's kill switch cancels only its own orders.** Its sweep targets the keys in its own store, and its order groups are its own.
     Neither uses Kalshi's account-wide Cancel All. To stop everything, press both kill switches, or cancel on Kalshi's site.
   - **The caps are shared, not doubled.** The day's cost cap adds each order placed elsewhere to the day (the order check, step 7b-ii).
     The open-orders, market and event caps and never-flip read the account's resting orders and positions. So whichever app asks, the
     limits are $10 a day, 3 open orders and 3 contracts a market for the two apps together.
   - **One app's orders take up the other's room.** An order placed elsewhere that an app can't price or record stops that app's new orders
     until it can.
   - **Each app shows the other's orders as placed elsewhere.**
   - (The fork was first put to the owner with the caps "doubled, to $20 a day and 6 open orders". That was wrong, and was corrected here
     before improvedbroccoli held keys.)

   Why: it works as built. A Kalshi subaccount for improvedbroccoli was the alternative; whether the carried code works with a key
   restricted to a subaccount is unverified.
6. **No clashes with fluffyfiesta on this PC.** improvedbroccoli has its own:
   - data and keys folder (`%APPDATA%\improvedbroccoli`), app ID and protocol scheme;
   - environment-variable prefix, `IMPROVEDBROCCOLI_`, and mutation worktree folder;
   - Playwright port, 5299, so neither project's tests run against the other's dev server;
   - kill-switch hotkey, **Ctrl+Alt+Shift+J** (fluffyfiesta keeps Ctrl+Alt+Shift+K).

   The `pnpm start` dev server takes the next free port when 5173 is busy.

   Why: Windows gives a global hotkey to one program only, and a setting meant for one app must never change the other.
7. **The records come as code, without data.**
   - The ledger, the records and their exports are carried as structure and functions.
   - Nothing of fluffyfiesta's records, ledger data or exports is ported, and no import tool is run.
   - improvedbroccoli's records begin with transactions from 2026 onward.
   - The 2026 tax report stays fluffyfiesta's. fluffyfiesta's records are account-wide (read in its code on 2026-11-29): its live fills,
     its hourly catch-up and its backfill take every fill on the account, whoever placed it, and its Form 8949 and year-end values are built
     from them. So improvedbroccoli's trades are in fluffyfiesta's 2026 report, and nothing is lost.
   - **To settle before improvedbroccoli trades.** The carried records are account-wide too, and the carried backfill reads every fill
     since the account began. That would bring fluffyfiesta's and Kenning's history in, which this decision rules out. So:
     - improvedbroccoli's backfill and records must start at 2026-01-01;
     - and the owner decides which app's report is filed for each year from 2027 on, since both would hold the same account-wide trades.

   Why: the owner, "do not migrate #6".
8. **The money path is carried, and the two copies stay independent.** No package, tool or file is shared with fluffyfiesta. A money-path
   fix in either is carried to the other by hand, as its own reviewed, owner-approved commit that names the other repo's commit as history.

   Why: it keeps the stand-alone rule (fluffyfiesta's decision 4), where a shared package would tie the two apps' releases together.
9. **fluffyfiesta's working rules are carried** as they stood in its CLAUDE.md on 2026-11-29:
   - production only, each production check approved;
   - the data boundary;
   - guarded paths with `Owner-approved:` trailers, and the pre-push hook;
   - reviews and tests by risk;
   - phases with gates and no time boxes, the owner starting each;
   - numbered options with a "Why:" line;
   - the commit identity (fluffyfiesta's decision 14).

   They are written in [CLAUDE.md](../CLAUDE.md).
10. **fluffyfiesta's decisions stand as history and bind the carried code** where it cites them ("fluffyfiesta's decision 29"), until one of
    improvedbroccoli's replaces them. fluffyfiesta's decision log is read in fluffyfiesta's repo.

## No synthetic options (2026-11-29)

The owner, 2026-11-29, in this repo's chat: "remove the plan for "synthetic options" in the plan".

11. **improvedbroccoli doesn't build synthetic options.** The payoff preview's legs are never placed as a package. This replaces Kenning's
    decision 5's package plan wherever the carried docs cite it:
    - the Phase A packages built from the preset cards (vertical spreads, butterflies and condors, range-inside and range-outside, short
      calls and puts);
    - Phase B's staircase approximations of calls, puts and straddles;
    - the execution path that was to be written first in its own spec: netting, positions already held, funding, durability, the Patient
      fill policy and the package limits;
    - the screen's packages: in This event, in the alerts, the Strategy section's Place button, and the two confirmations about packages.

    None of it was built, so no code changes. The payoff preview and its preset cards stay as built: they price legs and place no orders.

    Why: the owner, "remove the plan for "synthetic options"".

## Perps first (2026-11-29)

The owner, 2026-11-29, in this repo's chat: "Change: Perp orders are now the primary use case."

12. **Perps orders are improvedbroccoli's primary use.** Until now they were a "Later" line, to be carried from fluffyfiesta once its perps
    phase passed, or built here.
    - **No project has a perps order path.** improvedbroccoli carries fluffyfiesta's perps reads, chart and book, all read-only: the margin
      client makes unsigned reads only, with no order and no signed read of positions or balance (`packages/core/src/kalshi/margin-client.ts`).
      fluffyfiesta's own perps phase hasn't started.
    - **fluffyfiesta's decision 10 still holds:** perps get their own limits, decided at the start of their phase, since one perp contract
      isn't a $1 worst case.
    - **Put to the owner the same day, and open:** where the perps phase falls in the plan's order, which repo builds the perps money path,
      and the perps safety rules.

    Why: the owner, "Perp orders are now the primary use case".

## The perps phase, its rules and the server; event contracts later (2026-11-29)

The owner, 2026-11-29, in this repo's chat, answering the five options put to them that day: "1a, 2a, 3a, 4a, 5a. Additionally, make the
event plans still a later plan". Earlier the same day, on the box: "The box will run Win11 64 latest release."

13. **The order: the cut-over, the perps money path, the server, the chart-first window, then parity.** Event-contract work beyond what is
    carried is Later.
    - The cut-over stays as planned, with event-contract orders, since they are the only order path there is. It sets up improvedbroccoli's
      own keys and proves its kill switch alongside fluffyfiesta, and perps build on both.
    - The core's perps code then moves to the box unchanged.

    Why: the owner, 1a and "make the event plans still a later plan".
14. **improvedbroccoli builds the perps money path,** and fluffyfiesta's perps phase is deferred (recorded in fluffyfiesta's repo the same
    day). If fluffyfiesta ever trades perps, the path is carried to it by hand (decision 8).

    Why: the owner, 2a. Perps are this repo's primary use, building the path twice would double the largest piece of new money-path work, and
    with one app trading perps the margin belongs to one app.
15. **The perps safety rules.** The limits themselves are set at the perps phase's start (fluffyfiesta's decision 10).
    - **Isolated margin only.**
    - **Every perps position carries a Kalshi-held stop** (a bracket or a trailing exit trigger) from its entry to its close. The gateway
      refuses an entry without one. On isolated margin the stop can go on only once the entry first fills: decision 33 says what the
      gateway does then.
    - **The first production checks use the minimum quantity.**
    - **The kill switch cancels improvedbroccoli's own perps orders and leaves the Kalshi-held stops.** Closing every position is a separate
      command the owner presses.
    - **Unverified, and settled first in the phase:** how an order chooses isolated margin, and whether a gap can lose more than the posted
      margin.

    Why: the owner, 3a and 4a. Kalshi's stops keep working when nothing of improvedbroccoli's does, so a position's loss is bounded with no
    unattended logic of its own. Isolated margin keeps one position from drawing on the others. Closing out at a kill-switch press would sell
    into whatever book there is, at the worst moment.
16. **A local server, with attended trading,** after the perps phase.
    - **The box** runs Windows 11 x64, its latest release, and today's main and core. The keys, the ledger, the safety layer and the money
      path stay on one machine and one OS.
    - **Clients on any OS are thin:** the page, the hotkey and the alerts. They hold no keys and no ledger.
    - **The box records around the clock and trades only while a client holds a live session,** one client trading at a time.
    - **As put to the owner, it needs** the local network only, and mutually authenticated TLS with each paired client's certificate pinned.
    - **To settle at the server phase's start:** what the box does when the trading client's link drops (recommended to the owner: it
      latches, cancelling its own resting orders and leaving the Kalshi-held stops, decision 15), and how the clients are built and checked
      on each OS.

    Why: the owner, 5a and the box's OS. Crypto perps trade around the clock and fund every 8 hours, so a box that is always on watches and
    records while the owner is away, and keeps keys off laptops. With decision 15, losses are bounded without it.
17. **Event contracts: YES by default.** Trading on event contracts will typically follow a YES signal. By default an event shows each
    market's YES only; NO is hidden and can be revealed. An NFL game, for one, shows each team's YES. It comes with the event-contract work,
    Later (decision 13). The carried screen already shows YES prices in its ladder and grid, with a YES or NO view per tab
    ([screen.md](screen.md)).

    Why: the owner, "in order to simplify the default trading chart view".

## A rolling hour of trades (2026-11-30)

The owner, 2026-11-30, in this repo's chat, answering the four points put to them on keeping a watched instrument's trades: "1a, 2a, 3a,
4a".

18. **A watched instrument's trades are kept for a rolling 60 minutes; past that, Kalshi's 1-minute candles stand for them.**
    - **Rolling, not dumped at the hour,** so a sub-minute chart is always an hour deep.
    - **A minute goes over to Kalshi's candle only once Kalshi serves it.** The minute built from the trades is compared with Kalshi's at
      the seam, so a missed trade shows and the chart doesn't jump.
    - **The carried recorder keeps trades for that hour,** where it now keeps them for 365 days (`DEFAULT_RETENTION`,
      `packages/core/src/storage/recorder-store.ts`). Nothing reads the recorded trades back today. The change is listed before the
      cut-over in plan.md, since the cut-over's runs record. How long the book snapshots and the raw messages are kept was put to the owner
      the same day.
    - **Where it's built:** the live forming bar, which needs live trades, in the perps money path phase. Sub-minute intervals, tick
      charts, footprint and taker flow come in a parity slice.
    - **The load is negligible:** measured in [parity.md](parity.md), "Keeping the last hour of trades".

    Why: the owner, 1a to 4a. Kalshi never serves the bar in progress, so a live perps chart needs live trades first, and past the hour
    Kalshi's candles serve.

    (Note, 2026-12-03, the owner's "add 1.": Kalshi does serve a perp's candle in progress, with its trades so far, to a read whose
    `end_ts` reaches past its period's end ([kalshi-facts.md](kalshi-facts.md), "Perpetuals", verified in production that day). The
    perp chart reads it every 5 s. The decision stands; only its reason's fact changed.)

## The Strategy section cut, indicators first, and the recorders' retention (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the four options put to them: "1-4 as recommended".

19. **The event tab's Strategy section is cut,** as its own change before the cut-over. It goes with everything that only it uses:
    - the payoff preview, its legs, the five preset cards and their builds, the risk graph and the summary;
    - the Shift+click that adds a leg from the grid or the ladder;
    - the payoff subscription and its messages, on the page, the data channel and the fake core.

    The grid's and the ladder's plain click, which fills the ticket, stays, and so does the ticket's own payout preview. Code it leaves
    unused beyond the section is listed for the owner before it's deleted (CLAUDE.md). It stays recoverable from git history.

    Why: the owner, 1a. It works on event contracts only, which are Later (decision 13), and it can't place anything since decision 11.
    A perp's payoff is a straight line, so perps have no use for it. Cut before the cut-over, the cut-over checks the app that is built on,
    and the server phase never carries its messages.
20. **Indicators are the first parity slice,** as [parity.md](parity.md) suggests. The rest of the slices' order is still the owner's
    to set.

    Why: the owner, 2a. Indicators are the most-used analysis for perps, and Kalshi's data adds open interest, funding and the marks.
21. **The recorders keep little.**
    - **Book snapshots** are kept for the same rolling hour as trades (decision 18), where they're now kept 14 days in full and thinned
      to 180 (`DEFAULT_RETENTION`).
    - **The raw feed files** are kept for seven days, rolling, one day's file deleted at a time. This replaces KaDesk's decision 17,
      "kept forever, uncompressed, until a week of real use has been measured" ([raw-feed.md](raw-feed.md)).
    - Both changes are listed before the cut-over in plan.md, with decision 18's.

    Why: the owner, 3a and 4a. Nothing reads either today (replay is parked, KaDesk's decision 68). A week is enough to look into a feed
    problem afterwards, and the private file holds the account's own orders and fills, which the ledger keeps anyway.

## After the Strategy cut (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the four points the cut's fresh-eyes review left: "1-4 as recommended".

22. **What the Strategy cut leaves.**
    - **A Shift+click on a grid or ladder price cell fills and places nothing,** armed or not. It used to add a payoff leg and never an
      order, so the cut opens no new way to place. A plain click fills the ticket, or places with One-click armed, as before. A
      Playwright test holds it, for the ladder and the grid (`chart-orders.e2e.ts`).
    - **`sideBids` (`pricing/value.ts`) is deleted:** its only caller was the payoff legs.
    - **The event service's re-read for unreadable price steps is deleted.** Its only use was the payoff legs' typed-price check. The
      $1 test ignores a mark on the steps, and the gateway and the ticket take the steps from their own market reads, so no view or
      order needs it.
    - **The interest-rate setting stays in the settings file,** with no reader, so the file's format doesn't change.

    Why: the owner, 1a to 4a. Shift+click was a money-path behaviour, and the cut must not add an order path. The rest is code the cut
    left unused.

## News without a language model (2026-11-30)

The owner, 2026-11-30, in this repo's chat: "we do still want to have some sort of "news" fetching, just not the LLM analysis that we had
previously considered and tested".

23. **improvedbroccoli fetches news, and no language model reads, summarises or judges it.**
    - **What it shows:** each article's headline and its publisher's own summary line, from news feeds searched by the event's subject or
      the perp's underlying, listed for the instrument on screen and marked on the chart's time axis. This is fluffyfiesta's decisions 7
      and 16, carried.
    - **What it doesn't:** no model-written summaries, estimates, sentiment or analysis. That closes fluffyfiesta's decision 16's
      "model-written summaries are a later option" for improvedbroccoli. It also keeps out Kenning's research service, the language model
      on Friday that was built and tested there, which fluffyfiesta's decision 7 cut.
    - **Sources are approved with their terms** at the start of the news work, as fluffyfiesta's plan has it. A source sees which
      instruments interest the owner, so the queries are built from the instrument's subject, never from the owner's account data.
    - **When:** Later in the plan, as before (decision 13's order).

    Why: the owner. News shows what moved a market; the model's analysis is what the owner doesn't want. With no model there's no model
    key, running cost or prompt for the data boundary to guard.

## The primary workstation moves (2026-11-30)

The owner, 2026-11-30, in this repo's chat, choosing "a. The next workstation, if it runs Windows 11 x64 and you'll trade from it until
the box exists" for the PC that holds improvedbroccoli's keys and runs the cut-over's production checks: "a".

24. **The next workstation becomes the primary workstation.** It runs Windows 11 x64. From its setup on:
    - development, the packaged checks and every production check run there, the cut-over's included (its step 3);
    - improvedbroccoli's keys are made there, since they're bound to the PC that makes them;
    - the owner trades from there until the box takes over (decision 16).

    Its hostname is noted in [workstation-setup.md](workstation-setup.md) at its setup.
    - **Kusanagi,** the PC the import was made on, stays a development PC until the move. Nothing of improvedbroccoli's runs in
      production on it, and no key of improvedbroccoli's is made there. Nothing needs copying: improvedbroccoli has no keys, ledger or
      owner's files of its own yet.
    - **fluffyfiesta:** wherever it runs on the same PC as improvedbroccoli, decision 6's separation holds there. The cut-over's check B
      needs one far order of fluffyfiesta's resting, which can be placed from whichever PC fluffyfiesta runs on, since both apps share the
      one Kalshi account (decision 5).

    Why: the owner, a. The keys are made once, where the owner will trade, and the production checks need Windows, which it runs.

## The records' start reaches the hourly reader, and tara (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the two points put to them that day: "1a" (the guarded-paths test's time limit, a commit of its
own) and "2a" (decision 25); on the point step 1's fresh-eyes review left: "3a" (decision 25, the fill catch-up); and, asked whether this
PC is the next workstation of decision 24: "Yes, tara is primary" (decision 26).

25. **The hourly records reader starts at 2026-01-01 too,** in the cut-over's step 1 with the backfill. Decision 7's start covers every list
    the core copies from Kalshi's history, not only the backfill's fills.
    - **The start** is 2026-01-01 00:00 US Eastern, the clock the year's figures use, kept in one place (`ledger/records-start.ts`) for the
      backfill and the reader.
    - **The reader** (`ledger/account-records.ts`) asks for settlements and credits from no earlier than the start, and from the start when
      nothing is kept. Deposits, withdrawals and the two transfer lists have no time filter at Kalshi (its docs, read 2026-11-30), so the
      core keeps no item of any list that is timed before the start. How an item with no time is treated is in [ledger.md](ledger.md).
    - **The fill catch-up is bounded at the same start** (the owner's 3a, on step 1's fresh-eyes review the same day). With an empty
      ledger it starts at the local midnight of the day it first runs. But after a records backfill and before its first stored mark, it
      starts at the local midnight of the earliest fill's day, which on a PC west of US Eastern can be in 2025, and it had no exact cut of
      its own. So its `min_ts` is never before the start, and it records no fill timed before it.

    Why: the owner, 2a and 3a. Without it, the first hourly round after the key setup on the cut-over day would copy every settlement,
    credit, deposit, withdrawal and transfer since the account opened, and the catch-up could copy fills from the end of 2025, which
    decision 7 rules out.
26. **tara is the next workstation of decision 24,** and so the primary workstation: Windows 11 Pro x64, set up on 2026-11-30 by
    [workstation-setup.md](workstation-setup.md). improvedbroccoli's keys are made on it and the cut-over's production checks run on it.
    Kusanagi stays a development PC. (Replaced by decision 56: Kusanagi is the primary from 2026-12-03.)

    Why: the owner, "Yes, tara is primary".

## The cut-over's run, and fluffyfiesta kept out of the checks (2026-11-30)

The owner, 2026-11-30, in this repo's chat, after the cut-over's run that day ([cutover.md](cutover.md), "The run of 2026-11-30"): on
check C, "the last "one click" market is too illiquid, but that's okay, the functionality seems to be correct and equivalent in
broccoli to that in fiesta"; on the kill switch's clause about fluffyfiesta's order, put to them as point 12: "12b"; and "don't put any
more tests that involve fluffy".

27. **No production check involves fluffyfiesta from now on.** None needs it running, and none places, cancels or waits on its orders.
    The two apps still share the account and its caps (decision 5), so a check still says what the account holds or has resting in its
    markets, whichever app placed it, as read on Kalshi's site.
    - **The cut-over's gate is accepted without two of its parts tried in production.**
      - The kill switch leaving fluffyfiesta's order (the owner's 12b): nothing of fluffyfiesta's rested at the press. That the sweep
        leaves another app's order rests on its unit tests: it cancels only orders the store holds as improvedbroccoli's, or in
        improvedbroccoli's own order groups (`kill-switch/sweep.ts`).
      - The round trip's Close: check C's bids, placed and moved from the chart, found no seller and were cancelled. The Close is the
        code fluffyfiesta tried in production on 2026-11-29.

    Why: the owner, in the words above. The checks so far showed improvedbroccoli's money path working as fluffyfiesta's does, and tying
    a check to the other app costs a second PC and a second app's run each time.

## Two fixes before the cut-over's gate is complete (2026-11-30)

The owner, 2026-11-30, in this repo's chat: "9a, 13b after those fixes, consider the cut-over gate complete", then, on the points
put to them for 9a and 13b: "14a, 15a, 17a"; and on the points the fresh-eyes reviews raised, with the two commits: "18a, 19a, 20, 21".

28. **A transfer Kalshi reports `failed` ends the move,** in a commit of its own before improvedbroccoli next moves cash (the owner's
    9a). From 2026-12-03 Kalshi can answer a move between shards with `status: failed`: refused after it was requested, its amount back
    on the source shard ([kalshi-facts.md](kalshi-facts.md); its API reference lists `pending`, `complete` and `failed`, read
    2026-11-30). The carried funding code reads only the first two, so a failed move was never ended, and stayed counted as cash
    leaving its shard.
    - **A failed move is ended in a state of its own, `failed`,** never sent again, and no longer counted as leaving its shard. An order
      waiting on it is refused as Kalshi's refusal of a move is (`funding-refused`: "Kalshi refused moving cash to this market's
      exchange shard"), not as after a lost move, whose words say the move is being looked up (the owner's 19a).
    - **It counts toward the day's maximum of moved cash,** as a lost move does (the owner's 14a), so a Kalshi that keeps failing gets
      at most the day's maximum in tries.
    - **Funding tries again** (the owner's 15a), within the day's maximum, but the floor asks for no top-up for 60 s after a failed move,
      then looks again (the owner's 18a). So a Kalshi that fails every move gets about one try a minute from the floor, not ten in a row.
    - **A failed transfer in Kalshi's list is read,** whichever app made it, so a lookup that meets one can still be complete.
    - **No production check** can show it: Kalshi can't be made to fail a transfer on purpose. The simulated Kalshi's failed path and
      the tests stand in.

    Why: the owner, 9a, 14a and 15a. A failed move left in flight would keep its amount counted against its shard and hold the shard's
    top-up; counting it toward the day bounds the retries a failing Kalshi can draw.
29. **The key setup deletes the one-off key itself,** as its last step, once the new keys are verified and stored (the owner's 13b). It
    deletes it with the one-off key's own signature (Kalshi's `DELETE /api_keys/{id}` needs the `write` scope, which a full-access
    key has; whether a key may delete itself is unverified in Kalshi's docs, read 2026-11-30). If Kalshi refuses, the page says so and
    asks the owner to delete it on Kalshi's site, as before.
    - **Its production check** (the owner's 17a): a key setup on tara with a new one-off key, once built. It replaces the two keys,
      deleting the old ones after the owner confirms, and deletes the one-off key. No order, no cost.

    Why: the owner, 13b and 17a. At the cut-over the one-off key, the account's most powerful key, was left on Kalshi after the setup:
    a step left to memory can be missed.

## The perps limits, the margin cash and how step 1 is settled (2026-11-30)

The owner, 2026-11-30, in this repo's chat, at the perps phase's start, on the three points put to them: "23a, 24a, 25b".

30. **The perps limits** (fluffyfiesta's decision 10; decision 15), enforced by the perps gateway:
    - **Markets:** `KXBTCPERP` and `KXETHPERP` only.
    - **Each position:** at most $150 notional, and at most $10 lost if its stop fills, fees included.
    - **At once:** one position open, and at most 2 resting perps orders.
    - **The day:** no new entry after $20 lost in a day, fees and funding included.
    - **The margin balance:** at most $100.

    Why: the owner, 23a. Crypto perps trade around the clock without the equities' session bands and have the busiest books, and while
    a gap's worst case is unverified (decision 32) these sizes keep it small.
31. **Cash reaches the margin balance by hand,** moved by the owner on Kalshi's site, up to decision 30's $100. The app moves none.

    Why: the owner, 24a. Kalshi's API transfer from event contracts to margin is "not yet available" (its margin guide, read 2026-11-30),
    and moving it by hand keeps one more money lever out of the app.
32. **Step 1's facts are settled by production checks in the app,** not by asking Kalshi's support (the owner's 25b). Order-placing
    checks run only in the app (CLAUDE.md), so the margin client and a gateway holding decision 30's limits come first, and the checks
    follow, each put to the owner with its exact orders and worst case:
    - a read-only check: whether margin is on for the account, its perps tier and fees;
    - a minimum-quantity check: how an API order opens an isolated position, and whether a margin order group's trigger leaves the
      position's Kalshi-held stop.

    Whether a gap can lose more than an isolated position's margin can't be shown by a check; it stays unverified unless Kalshi's docs
    come to say.

    Why: the owner, 25b, knowing the first orders then come before the worst case is known.

## The isolated stop goes on at the entry's first fill (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the points put to them with the order client's exit triggers (step 4b): "all as
recommended, then commit" (47a; 45a gated a trigger delete as a set is gated, and 46a approved the commit).

33. **On isolated margin, the stop goes on the moment the entry first fills** (decision 15). Kalshi takes an isolated position's exit
    trigger only on an open position ("Requires an open position", its perps spec, read 2026-11-30), and no trigger can wait on an
    isolated entry. So a position has no stop between its entry's first fill and the stop's set, normally under a second. The gateway:
    - sets the stop as soon as the entry first fills (the stop closes the whole position, so the entry's later fills are covered);
    - closes the position at once with a reduce-only immediate-or-cancel order if Kalshi refuses the stop, or a read of the triggers
      can't confirm it.

    Why: the owner, 47a. It is the shortest bare time Kalshi allows, and a position that can't get its stop doesn't stay open.

## The perps gateway, and no latch (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the perps gateway's design put to them (49 to 56): "all as recommended except I want to
do away with the latching concept. assume that if I am in the application my intent is to trade live"; and on the two points that
followed (57 and 58): "57a, 58a".

34. **What the perps gateway sends** (49a). An entry is a limit order sent with its stop as one intent: a take (immediate-or-cancel) or
    a resting post-only order. The stop is a bracket's stop-loss or a trailing stop; a take-profit is only the bracket's other leg, never
    a resting close order (Kalshi refuses an isolated stop while one rests). An add (the same market and direction while a position is
    open) is an entry, covered by the position's stop. A close is reduce-only immediate-or-cancel. Nothing else is sent.

    Why: the gate needs a resting perps order beside a protected position, and an add is the natural one.
35. **How decision 30's limits are counted** (50a), at every entry, from fresh reads, every app's and hand-placed orders and positions
    included:
    - **notional:** the position, the same side's resting entries and the order, at the higher of the order's price and the mark: at
      most $150;
    - **loss to the stop:** each part from its own price to the stop, with taker fees on every entry and on the stop's exit: at most $10,
      with no allowance for a gap past the stop;
    - **the day:** each fill's realized P&L less its fees, plus funding payments, by the PC's local date: no entry once it is $20 down;
    - **one position:** no entry while any other perps market holds a position or a resting entry;
    - **resting perps orders:** at most 2, account-wide;
    - **the margin balance:** no entry while the account's settled margin funds exceed $100.

    Decision 42 refines two of these: a short take's notional, and a trailing stop's one uncounted case.

    Why: each limit is read at its worst case for the whole position, as the event caps are.
36. **A take's slippage limit** (51a): a take whose limit is more than 0.2% through the best opposite price is refused.

    Why: a perp tick is tiny (the event takes' 3 ticks would be 0.005% here), and a percentage bounds a stale price alike in both markets.
37. **A close** (52a, with decision 41). The Close and decision 33's close at once go reduce-only immediate-or-cancel for the whole
    position, at up to 1% through the best opposite price. What doesn't fill is tried again on a fresh book, up to 3 times; then the
    gateway alarms and goes on trying while the position stands. A close at once first cancels the entry's resting part.

    Why: a close has to fill, and 1% keeps a thin book from costing much of the $10.
38. **Isolated margin only** (53a, with decision 41; replaced by decision 49: API orders open on cross margin). Nothing on an order chooses isolated margin (decision 32's check settles how).
    After the first fill the gateway reads the position: one not in an isolated subaccount is closed at once, as for a failed stop, and
    alarmed.

    Why: the check needs one real fill to learn how isolated margin is chosen, and decision 15 holds even if that fill lands on cross.
39. **A position with no stop** (54a). One the app's own orders opened is closed at once (decision 33). Any other (a hand order on
    Kalshi's site, another app) is never touched, but shown, and no entry goes while it has no stop. At start, the app cancels its own
    resting entries left from an earlier run.

    Why: until the perps ledger (the phase's step 7), each entry's stop is kept in memory, so after a restart the app can't know them; it
    closes only what it opened.
40. **The perps order group** (55a). Every entry carries the app's margin order group, and with no group there is no entry. One group
    for both markets, at 100 contracts per 15 s.

    Why: a group trigger stops every resting order at once even if the kill switch's sweep can't, and 100 trips only on a runaway (a full
    ETH position is 88 contracts at today's prices).
41. **No latch and no production switch, in the whole app** (57a, 58a). If the owner is in the app, the intent is to trade live.
    - **The kill switch no longer latches.** It cancels the app's resting orders, event and perps, and triggers its order groups, then
      resets the groups; trading can go on at once. Nothing is re-armed, and nothing of it outlives a restart.
    - **The production-orders switch is removed:** while the app runs in production, its orders are live. Kenning's decision 38 and
      fluffyfiesta's decision 15 cut 6 no longer bind (decision 10).
    - **The trading lock and the error alarm stay.** While the lock is set, entries are refused, but the stop's set at the first fill,
      decision 33's close at once and the Close still go (56a). A simulated run, and a key held for cancels only, stop all of them.
    - **Nothing else latches:** a close that doesn't fill alarms and goes on trying (decision 37), and a position closed for not being
      isolated is alarmed (decision 38); neither leaves anything for the owner to clear.

    Why: the owner, 57a and 58a. What it costs: one press no longer stops a bug that keeps sending orders. Decision 30's limits, the
    event caps, the error alarm and the order groups' limits still bound one.

## The limits' two refinements (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the two points the limits' review raised (59 and 60) with the commits of steps 5a and 5b
(61): "all as recommended".

42. **Two refinements of decision 35's counting.**
    - **A short take's notional** is counted at the best bid too, when that is higher than the order's price and the mark: a short take
      sells to the bids at or above its limit (59a).
    - **A trailing stop's loss** is its distance plus how far each part's price is beyond today's mark. A fill whose own mark lies further
      off than today's is left uncounted: at most about half the spread, about a cent at a full position (60a).

    Why: the first is the true worst case and costs at most the gap between the bid and the mark; the second is tiny beside the $10
    limit, and an allowance for it would refuse entries at the edge for a fraction of a cent.

## The kill switch without a latch (2026-11-30)

The owner, 2026-11-30, in this repo's chat, on the points the map of decision 41's removal raised (62 to 69): "all as recommended".

43. **How decision 41's kill switch works** (62a to 69a):
    - **A press** (62a): the core cancels the app's resting orders placed before the press, and refuses new orders while the press runs
      (a few seconds, shown STOPPING); main triggers each of the app's order groups, then resets each once the cancels are done,
      retrying a reset that doesn't confirm; then trading goes on. Nothing is saved, and a press during a press starts over.
    - **A group that trips on its own** (63a), Kalshi's contracts limit hit or a trip found at start, runs a press's steps itself
      (cancel, then reset), and alarms; trading goes on. A group's limit then caps a runaway at its contracts per 15 s rather than
      stopping it.
    - **The app's order groups** (64a) are still saved, in a file of their own (the latch file goes), and every group is reset at each
      start, so a press cut short by a quit never leaves one triggered.
    - **Closes while the trading lock is set** (65a) go in event contracts as in perps: an immediate close, the Close's close and a resend
      of a stored close; new orders, amends and the Close's resting put-backs are refused.
    - **The event caps' 24-hour lift** (66a) still ends at a press, and can't start during one.
    - **The screen** (67a): the KILL SWITCH button and the hotkey stay; while a press runs a STOPPING chip, after it a note of what it
      did or what failed; no LATCHED band, no Re-arm. The production-orders chip goes with nothing in its place (KEYS: TRADING and the
      SIMULATED band say whether orders go). The tray reads "Kill switch: cancel everything now".
    - **The packaged checks** (68a): part C, the rehearsal of turning production orders on, goes; part A checks a press by its STOPPING
      chip and note. The owner's 40a, the packaged set's named use, now covers part A alone (corrected at the owner's 70a,
      2026-12-01: this read "parts A and B", but improvedbroccoli's packaged set has no part B).
    - **The audit log** (69a): a press writes one row of the kind `latch` with the outcome `pressed`; old `latch` and `rearm` rows stay
      readable, with no ledger migration.

    Why: without the press's pause, its cancels could catch an order placed a moment after it and Kalshi refuses an order sent between
    a group's trigger and its reset; with no latch nothing else would reset a tripped group; and one lock and one kill switch behave the
    same in both markets. Shard funding moves cash once the start-up check settles, with no switch in front of it; the old saved
    production-orders and latch files stay on disk, unread.

## How the perps gateway is built (2026-12-01)

The owner, 2026-12-01, in this repo's chat, on the points put to them at step 5d's start (77 to 84): "all as recommended".

44. **The perps gateway's build** (77a to 84a):
    - **In three parts** (77a), each reviewed at xhigh, mutation-tested and committed with the owner's approval: **5d-1** an entry and
      its stop (the checks, fresh reads, decision 35's limits, the create with the app's margin group, and at the first fill the stop set
      and confirmed active and the position confirmed isolated, or a close at once); **5d-2** the closes (decisions 33, 37 and 38, the
      Close, never-flip); **5d-3** the start and the group (the margin order group made, saved and checked; decision 39 at start).
    - **The app's own perps orders are those carrying its margin order group** (78a): at start it cancels the resting ones (decision 39).
      There is no perps ledger before step 7, and Kalshi holds the group on each order, so a hand-placed order is never taken for the app's.
    - **Self-trade prevention** (79a): entries go `taker_at_cross` (the entry is cancelled, as event orders do); closes go `maker` (the
      account's own resting order is cancelled and the close goes on). A long's close sells into the bids, which can hold the entry's own
      remainder, and an entry should never cancel an order placed by hand.
    - **A resting entry goes with `cancel_order_on_pause`** (80a): a pause cancels it, so it can't fill on a stale price.
    - **A resting entry's first fill** (81a): a resting entry is placed only while the margin feed is live; the gateway reads each one
      every 5 seconds as the feed's backstop; when the feed drops, the app cancels its resting entries. The stop goes on at the first fill
      (decision 33), so a missed fill would be a position with no stop.
    - **One error alarm for both gateways** (82a): 5 failed order requests within 60 seconds, in either market, stop new orders in both.
    - **The margin group** (83a, decision 40's one group at 100 contracts per 15 s) is saved in main's order groups file, marked as the
      margin group; main triggers and resets it with the event groups at a press (step 6 wires that); with no saved group, no entry goes.
    - **The production checks** (84a): none for 5d-1 and 5d-2 alone, since nothing places a perps order before step 5e wires the gateway
      in; decision 32's minimum-quantity check at 5e is the first perps order, put to the owner with its exact orders and worst case.

    Why: the owner, 77a to 84a. Each keeps a position's bare time short, or a money lever on the safe side, without new state to store
    before the perps ledger.

## How a perps close goes (2026-12-01)

The owner, 2026-12-01, in this repo's chat, on the points put to them at step 5d-2's start (89 to 92): "all as recommended". Decisions
33, 37, 38 and 41 already set the rest: reduce-only immediate-or-cancel for the whole position, at up to 1% through the best opposite
price, tried again on a fresh book up to 3 times, then alarmed and still tried; the entry's resting part cancelled first; `maker`
self-trade prevention (decision 44); never more than a fresh read of the position.

45. **A perps close** (89a to 92a):
    - **It acts on the app's own position** (89a): the market's position in the subaccount the feed named on the app's own entry fills,
      sized from a fresh read; with none named yet, the market's positions on isolated margin, and any on cross too when decision 38 is
      what asked for the close. A hand-placed position is never closed (decision 39). It is sent as the entry was (no `subaccount`);
      whether that reaches the position's subaccount is unverified, and decision 32's first perps check, which includes a close, settles it.
    - **It goes whatever the press, the lock or the error alarm say** (90a): only a simulated run and a key held for cancels only stop it
      (decision 41). A close only reduces risk, and a position waiting for one may have no stop.
    - **It carries no margin group** (91a): Kalshi refuses orders in a triggered group, and a press or a runaway's trip must never block a
      close.
    - **The alarm** (92a): after the third try that leaves the position open, the page's alert sounds once ("A close isn't filling:
      improvedbroccoli keeps trying"), and the close goes on trying every 5 seconds, on a fresh book each time, while the position stands.
      New entries in that market are refused (`closing`) until the close ends.

    Why: the owner, 89a to 92a. Each keeps a close from being blocked by anything but a run that can't trade, and keeps it to the app's
    own position.

## How the perps side is wired in (2026-12-01)

The owner, 2026-12-01, in this repo's chat, on the points put to them at step 5e's start (98 to 100): "all as recommended". 5e also
carries the owner's 96a (the core waits for the margin group while main can't read its order groups file; docs/perps-gateway.md, "For 5e
and step 6").

46. **The perps side's wiring** (98a to 100a):
    - **In three parts** (98a), each reviewed at xhigh, mutation-tested and committed with the owner's approval: **5e-1** the perps reads
      the gateway and the closer take (the market's view, positions and resting orders in every subaccount, the taker rate, the day's
      loss, the settled funds) and the one error alarm both gateways share (decision 44's 82a); **5e-2** the perps side in the core (the
      margin order client with its own writer for the perps write budget, the gateway, the closer, the group keeper and the start-up; the
      margin feed's events routed to them; the keys, shutdown and 96a; nothing built in a simulated run); **5e-3** the way to place an
      order, the page's alerts (decisions 38 and 45), and decision 32's minimum-quantity check's run sheet.
    - **A small perps ticket in the app's window** (99a) places the check's order before step 8's chart tool: the market, side, quantity,
      limit price and stop price, the app's position with its Close, and each order's result. The core's messages and handlers stay for
      step 8; the form gives way to the chart tool.
    - **Takes only, until step 6** (100a): the core refuses a resting perps entry, and the ticket offers none. Step 6 lifts it, with the
      press's sweep of the app's resting perps orders. Until then a press refuses new perps entries but cancels none, so nothing of the
      app's may rest; the stop on a position is Kalshi's own exit trigger. Decision 32's check opens and closes a minimum-quantity
      position with takes; whether a cancelled margin order reads as "not found", and whether the margin order list gives a resting
      entry's group, move to step 6's check.

    Why: the owner, 98a to 100a. Each part fits one fresh review; the owner checks perps in the app as they will trade; and no app's
    perps order can rest while a press can't cancel it.

## Event closes and the error alarm (2026-12-01)

The owner, 2026-12-01, in this repo's chat, on the third finding of step 5e-1's review (101): "all as recommended".

47. **An immediate close goes through the error alarm** (101a), in the event gateway as a perps close already does (decision 45's 90a):
    at the first look, at the look before the commit and at the signing, as it goes through the trading lock (decision 43's 65a). The
    alarm still refuses new resting orders, takes, moves and a Close's resting put-backs, in both markets (decision 44's 82a); a press
    of the kill switch under way still refuses a close.

    Why: the owner, 101a. One alarm serves both gateways, and a perps close Kalshi keeps refusing (tried every 5 seconds) would otherwise
    keep it on and stop every event close. A close only reduces risk, and a close sent through a run of failures can't grow a position.

## Taming the test suite (2026-12-01)

The owner, 2026-12-01, in this repo's chat, after step 5e-2's commit ("our testing suite has started to sprawl again"), on the points put
to them (106 to 109): "all as recommended". The suite then: 18,546 tests in 437 files, 214,000 test lines against 112,000 source, the
hook's run at 52 s of its 60 s budget (once 74 s); its wall time set by the slowest files (three ledger-store files at 19 to 23 s on
real database files, the guarded-paths test at 15 s on real git repos, `core-control.test.ts` at 14 s).

48. **Taming the test suite** (106a to 109a):
    - **Validate once, at the process boundary** (106a): a message is checked where it crosses into a process; inside it, a module trusts
      its typed options. No new guard or test for a getter that throws or changes its answer, a callback that re-enters, or a non-plain
      object inside a process; a review finding of that kind is a note. Real failures (I/O, Kalshi's answers, timers, the clock) still
      fail closed and are tested. Existing tests and guards stay. CLAUDE.md and every brief say so.
    - **One harness for the core-control tests** (107a), shared from `test-support`, and `core-control.test.ts` split by area: a
      test-only refactor, behaviour unchanged, with the line counts before and after.
    - **The minute** (108a): the five slowest files are profiled and their setup cut, and they stay in the hook.
    - **When** (109a): the rule at once; the harness and the profiling before step 5e-3.

    Why: the owner, 106a to 109a. The money path's rule (a test per decision, limit and fail-closed branch) is unchanged; what grew was
    tests of inputs that can't happen, copied harnesses, and disk work in the unit run.


## Perps on cross margin, in a subaccount of the app's own (2026-12-01)

The owner, 2026-12-01, in this repo's chat, on the point put to them when decision 32's check settled its main fact (116): "sounds good.
move forward with that build structure." The fact: an API order that names no subaccount opens a **cross** position in the primary
account, and Kalshi's API has no call that sets a margin mode or opens an isolated subaccount (an order's `subaccount` is 0 to 63, all
cross); the owner found no setting on Kalshi's site ([perps-checks.md](perps-checks.md), "Check 5e-3", the fourth try).

49. **Perps trade on cross margin in a numbered subaccount of the app's own, with Kalshi's cross stop** (116a). It replaces decision 38's
    isolated margin only, and changes decision 33's stop and the gateway, the closer and the reads that rest on isolated margin:
    - The app's perps orders, closes and stops name one numbered subaccount (1 to 63) that holds only the app's positions and the cash
      the owner moves there; its cross margin reaches only that cash, which bounds a loss as isolated margin was to.
    - The stop is Kalshi's cross exit trigger (`PUT /margin/cross/positions/{ticker}/exit_trigger`), which can be tied to the entry order
      before it fills (`anchor_order_id`), so a position never exists without its stop.
    - Decision 38's rule becomes: a position of the app's outside its subaccount is closed at once, as for a failed stop, and alarmed.
    - The details (the subaccount, how it is made and funded, the anchored stop, the limits on that subaccount's balance, and what
      changes in each part) are put to the owner before the build; decision 32's check runs again after it.

    Why: the owner, 116a. Through the API the app's positions open on cross; in a subaccount of its own a loss stays bounded by cash the
    owner chooses and never mixes with positions placed by hand, and an anchored stop goes on before the first fill.

## Step 5f's details (2026-12-01)

The owner, 2026-12-01, in this repo's chat, on the points put to them for decision 49's build (117 to 123): "all as recommended". The
facts behind them (Kalshi's docs, read 2026-12-01; docs/kalshi-facts.md): perps subaccounts are API-only (not on Kalshi's site); one is
made by `POST /portfolio/margin/subaccounts` (numbered in order from 1, at most 63, never chosen or reused), which needs the broad `write`
scope; cash moves from the perps primary to a numbered one by `POST /portfolio/margin/subaccounts/transfer` (`write::transfer`, in
cents, refused around each settlement or funding run); reads, order groups and the cross stop each take a subaccount.

50. **Step 5f's details** (117a to 123a):
    - **The perps subaccount is made by a one-off action in the Account tab** (117a), as the key setup is: the owner types a one-off
      full-access key, improvedbroccoli makes one perps subaccount, records its number, and deletes the one-off key. The money key keeps
      its narrow scopes (Kenning's decision 42). Whether Kalshi needs its Advanced API tier for it is unverified; if it does, the action
      fails with Kalshi's code, and an upgrade is a separate choice for the owner.
    - **Cash moves between the perps primary and the app's subaccount only at the owner's command** (118a): an amount typed in the
      Account tab, never automatic, capped so the subaccount's balance stays under decision 30's $100, with the money key. Predictions to
      Investments stays by hand on Kalshi's site; this replaces decision 31 for the one hop the site can't make.
    - **The stop is a whole-position cross stop, set at the first fill** (119a), naming the app's subaccount, as decision 33 does today.
      A stop anchored to the entry order comes back with resting entries in step 6 (a take has ended by the time its order ID returns).
    - **Decision 38's replacement** (120a): after the first fill, the feed's fill or a read of the app's subaccount must show the position
      there; otherwise it is closed at once and the alert sounds.
    - **The limits read the app's subaccount** (121a): the $100 cap and the settled funds are its; so are the positions, the resting
      orders, and the fills and funding behind the day's loss. Other subaccounts' positions show in the ticket but are never the app's.
    - **The margin order group is made in the app's subaccount** (122a); the one in the primary is left empty.
    - **In two parts** (123a), each reviewed and committed with the owner's approval: **5f-1** the subaccount's action, its cash moves,
      and the reads and limits on it, with a production check (make the subaccount, move $5 in); **5f-2** the gateway, the closer, the
      keeper and the start-up on it, with the cross stop. Then decision 32's check again.

    Why: the owner, 117a to 123a. The site can't make or fund a perps subaccount; the money key stays narrow; every dollar moved is the
    owner's choice; and the caps bound exactly the cash at risk.

    **5f-1's review** (the owner, 2026-12-01, "all as recommended" for 124a to 126a):
    - **The money key's code is on the test budgets' money-path list** (124a): `packages/kalshi-keys/**` and main's
      `apps/desktop/src/key-*` (`tools/checks/budgets.mts`), as 104a did for the perps files; no ceiling went up.
    - **The perps subaccount's number has a file of its own** (125a, from a blocking finding: removing both keys deleted it), which
      neither a key rotation nor a removal touches; it is saved before the one-off key is deleted.
    - **The cash mover guards the cap against a lagging read** (126a) with a floor it raises by the balance it checked plus the move (the
      review's wording, the balance read plus the move, would let three quick moves pass $100); and no move in goes while the subaccount
      holds a position (its equity would hide an open loss).

    **5f-2's build** (the owner, 2026-12-01, on the points put to them during the build: "Delete them" for 129, "Cap at the app's
    fills" for 130; and 2026-12-02, "all as recommended" for 131 and 132):
    - **The isolated exit-trigger calls are deleted** (129a): the order client's `setExitTrigger`, `getExitTriggers` and
      `deleteExitTriggers`, with their tests and mutation entries, left with no caller once the gateway set Kalshi's cross stop. Why:
      decision 49 retired isolated margin, and step 8's trailing stop will be a cross trigger too.
    - **A close outside the app's subaccount takes at most what the app's own fills put there** (130a): the gateway counts, per market
      and subaccount, the app's own entry fills the feed named outside its subaccount, less its close orders' fills there, and the
      closer takes at most that, reduce-only, and only when it is on the position's side. Why: decisions 5 and 45, the app never closes
      a position it didn't open; a hand position or fluffyfiesta's netted with the app's fill in the primary stays.
    - **The held margin group's move to the subaccount is checked by hand, once** (131a): no code change. The group main holds was made
      in the primary; on the first start after 5f-2, the keeper reads it in the subaccount and replaces it on Kalshi's "not found". If
      that one read fails, 5d-3's rule keeps the old group for the run and the app's entries likely fail for it. So decision 32's check
      confirms the log line "Kalshi no longer has the group main holds; another is made" on its first start, and stops if it is
      missing. Why: the switch happens once, and after it every group is made and checked in the subaccount; retrying the read until
      it answers (131b) would change a decided rule, and recording each group's subaccount in main's file (131c) would change a
      guarded file's format for a one-time switch.
    - **5f-2 committed as one commit** (132a).

## After check 5f-2: a stop sent at the fill (2026-12-02)

The owner, 2026-12-02, in this repo's chat, on the points put to them when decision 32's check ran again (134 to 137): "all as
recommended". The fact ([perps-checks.md](perps-checks.md), "Check 5f-2"): Kalshi refused the cross stop sent at the fill (a 400 whose
code the log couldn't name) and accepted the same request about 0.1 s later; Kalshi's spec says the cross exit trigger "Requires an open
position unless `anchor_order_id` is supplied", so the stop likely reached Kalshi before the position was open there (unverified). By
decision 33's rule the gateway closed the position at once.

51. **A stop Kalshi refuses at the fill is sent again** (134a to 137a):
    - **Sent again, up to 5 tries 250 ms apart** (134a): a stop Kalshi refuses is sent again, the same request in the same subaccount,
      up to 5 tries in all; only when every try is refused is the position closed at once (`stop-refused`), as decision 33 says. The
      order client's own refusal (status 0) and an unknown outcome are not sent again (the reads decide an unknown one, as before). The
      shared error alarm is told once, when every try is refused: a refusal the next try clears is the fill's race, not a failure, and
      five notes would put the alarm on (5 failures in 60 s). Why: Kalshi took the same stop 0.1 s later; a close at once takes over a
      second anyway, so this adds at most about a second without a stop, and a stop about 3% away rarely matters in a second. Waiting
      for the feed's fill (134b) may still be too early (the feed told of the fill 2 ms after the stop was sent), and a stop tied to the
      entry order (134c) waits for step 6 (119a).
    - **The order client names more of Kalshi's codes in its log lines** (135a): besides a plain word (114a), a code of letters, digits,
      spaces and `_-.:`, up to 80 characters, lower-cased. Only the line names it; what a refusal maps to is unchanged. Why: the next
      refusal tells its cause; a code is Kalshi's word, not the account's data.
    - **The stops left on a flat position are read, not deleted** (136a): 3 s after a close ends flat (reads lag writes), the closer
      reads the market's stops in the app's subaccount and logs one fixed line: a stop is still set, none is left, or they couldn't be
      read; while the entry part knows of a position there, it says that instead. Why: whether Kalshi keeps a whole-position stop once
      its position is flat is unverified; if it does, a later short could open under the old long's stop and be closed by it at once.
      The next check settles it before a delete is weighed (136b), since a delete could race a new entry's stop.
    - **The market's lifetime notional isn't read** (137a): `volume_notional_value_dollars` (KXETHPERP's, $45 billion) passed the largest
      whole number in $0.000001 units, so the market read warned of it every 5 s; nothing used it. Why: the line buried a check's lines.

    The order: 134a to 136a as one money-path commit (a fresh review, tests, mutations and the owner's approval), 137a as its own, then
    decision 32's check a third time.

    **5f-3's build** (the owner, 2026-12-02, "all as recommended" for 138 to 140, on the points from its reviews):
    - **A refusal a resend can't clear closes at once on the first** (138a): Kalshi's `stop_loss_already_breached`,
      `take_profit_already_breached` and `stop_loss_past_liquidation` are never sent again; every other refusal of Kalshi's is. Why: the
      gateway's review found that after a stop fills in part, the same stop set on what is left can be refused as breached on every
      try, leaving the remainder unprotected about a second longer while the mark is already past its stop.
    - **5f-3 committed as one commit** (139a), then decision 32's check a third time.
    - **A position left without a stop at a quit is closed at the next start** (140a), built with step 6: an open position in the app's
      subaccount with no active stop is closed at once, as a refused stop is. Why: a quit while the gateway sets a stop (during any of
      its waits, the tries' gaps included) leaves the position with neither a stop nor a close, the start-up cancels resting orders but
      reads no positions, and the app keeps no intended stop price across a restart.

## Step 6: the kill switch for perps, and resting entries (2026-12-02)

The owner, 2026-12-02, in this repo's chat: "begin step 6, draft the points", then on the points put to them (142 to 147): "all as
recommended". Already settled and not asked again: the margin group's trigger and reset name the app's subaccount (5f-2); a press's
confirmed reset clears the keeper's hold on entries, so a missed feed `reset` can't hold them back for the rest of the run
(docs/perps-gateway.md, "For 5e and step 6"); the gateway's `feedLive` also checks how long the margin feed has been silent before a
resting entry goes (docs/perps-gateway.md, "5e-2"); and decision 51's 140a.

52. **The kill switch for perps, and resting entries** (142a to 147a):
    - **Main triggers and resets the margin group** (142a) with the event groups, in the kill switch's one loop (the triggers, the core's
      cancels, the resets), through its key service, naming the app's perps subaccount. So does main's reset of every group at each
      start (64a), and a margin group that trips on its own runs a press, as an event group does (63a). Why: the trigger goes even when
      the core has stopped answering, and one loop keeps every group in the same order.
    - **A press cancels the app's resting perps orders** (143a): the core cancels every resting perps order that carries the app's margin
      group in its subaccount, in rounds until Kalshi's list shows none, and answers `kill-swept` only when both its sweeps are done.
      Positions and their stops stay (decision 15). Why: the event sweep's contract, so a press means one thing in both markets.
    - **A position's stop is checked after a press** (144a): when each press ends, the gateway reads the stop on each open position of
      the app's; one that isn't active is set again at the price the gateway holds, and one it can't set closes at once, as a refused stop
      does. Step 6's check also settles whether a margin group's trigger takes a position's exit trigger away (unverified). Why: if it
      does, every press would leave positions without a stop until the owner noticed.
    - **Resting entries** (145a, lifting decision 46's 100a): the ticket offers **Place**, a resting limit entry, beside Take, good until
      cancelled and cancelled by Kalshi at a pause (80a); it lists the app's resting entries, each with **Cancel**, at most 2 (decision
      30). An entry rests only while the margin feed is live and not silent; it is cancelled when the feed drops (81a), at a press and at
      start (39). Why: step 6's check needs a resting order to cancel, and step 8's chart tool reuses the core's messages.
    - **A resting entry's stop is the whole-position stop at its first fill** (146a), as a take's (decision 33, sent again up to 5 tries
      by 134a), which replaces 119a's stop anchored to the entry order. Why: Kalshi refuses an anchored bracket beside a whole-position
      one, so adds would need a second kind of stop, and the whole-position stop is the one checked in production. Accepted: a resting
      fill is without a stop for the feed's delay and about 0.3 s, or up to the 5 s backstop read when the feed misses the fill.
    - **In three parts** (147a), each reviewed fresh at xhigh, mutation-tested and committed with the owner's approval: **6-1** main (the
      margin group's trigger and reset at a press and at start, and its trip running a press); **6-2** the core (the perps sweep, the
      stop's check after a press, the feed's silence check, resting entries, 140a's close at start, the keeper's hold cleared by a
      confirmed reset); **6-3** the ticket (Place, and the resting entries with Cancel; Playwright against the fake core). Then step 6's
      production check, its run sheet put to the owner with its exact orders: a far resting long placed and cancelled by Cancel; another
      placed and swept by a press, with the margin group triggered and reset; a take with its stop, then a press, the stop still active
      after it; the owner's Close.

    **6-1's build** (the owner, 2026-12-02, "all as recommended" for 148 and 149, on the points from its reviews):
    - **A margin group's trigger or reset answered 404 `not_found` or `order_group_not_found` counts as confirmed** (148a), unlike an
      event group's (only `order_group_not_found`); step 6's production check settles what Kalshi answers. Why: refusing `not_found`
      could hold a press at its triggers for good, and a false confirm leaves the group untriggered while the core's sweep (143a) still
      cancels its resting orders.
    - **6-1 committed as one commit** (149a), then 6-2.

    **6-2's points** (the owner, 2026-12-02, "all as recommended" for 150 to 152):
    - **An entry refused for the margin group's limit runs a press** (150a): an entry Kalshi refuses `exceeded_order_group_contracts_limit`
      trips the margin keeper, as an event group's order does (KaDesk's decision 31): main runs a press, and its reset clears the group.
      Why: 6-1's review found a press can end with the group still triggered on Kalshi, and entries would be refused until the next press
      or start; this way they recover after one press.
    - **No press at start for a margin group that tripped while the app was closed** (151a), until step 7's perps ledger: the start
      already cancels the app's resting perps orders (decision 39) and main resets the margin group at every start. Why: the event side
      finds such a trip in the fills that came while closed, which perps have no record of yet, and a read of the group can't tell.
    - **6-2 in two parts** (152a): **6-2a** the press and the start (the perps sweep at a press, 143a, reusing the start-up's rounds; the
      stop's check when a press ends, 144a; 140a's close at start; 150a's trip); **6-2b** resting entries in the core (the feed's silence
      check, takes only lifted, and the core's messages to place, list and cancel a resting entry; the ticket's buttons are 6-3's).

    **6-2a's build** (the owner, 2026-12-02, "go ahead" on the points from its two reviews, 153 to 156, taken as recommended):
    - **The start's check for a position without a stop runs on its own** (153a): in its own rounds, as soon as the trading key is held,
      not after the start's cancels (which wait on main's file, the margin group and every cancel); the start is done only when both are.
      Why: the check needs nothing the cancels wait on, and one that never ran would leave a bare position bare for the run.
    - **A press's end reads Kalshi's positions** (154a): each open position in the app's subaccount the gateway holds a stop for has it
      read and set again (144a); each it doesn't (an earlier run's) is closed at once if it has no active stop, as at the start; the
      check is tried again until its reads are whole, or another press begins. Why: 144a says each open position of the app's, and a
      position the gateway only remembers could be flat (a stop that fired while the feed was down).
    - **An entry that ends with nothing filled gives the market its earlier stop back** (155a), unless a later entry set another meanwhile.
      Why: 86a adopts an add's stop before it is sent; a refused add's stop would otherwise be set at a press's end or the next fill,
      and one the mark has passed would close the position for an add that never went.
    - **Two gaps that matter only with resting entries are fixed in 6-2b, before one can rest** (156a): the press's sweep also cancels
      the entries the gateway knows resting and needs each settled, and isn't done before a read begun 2 s after the press (Kalshi's list
      can lag a new order); and at the start, a round that cancelled an order isn't done, nor is the start before a stop check begun 5 s
      after the last cancel (a fill just before the cancel may not show in the positions yet).

    **155a's two gaps** (the owner, 2026-12-02, "all as recommended" for 157 and 158, from a focused review of 153a to 155a):
    - **An entry with no stop before it that ends with nothing filled leaves the app no stop in the market** (157a): a press's end then
      takes the position as one the gateway holds no stop for (Kalshi's own stop left alone, or the position closed at once if it has
      none, as at the start), and a system fill there sets nothing, as before the entry. Why: an add refused on an earlier run's position
      (one refusal is enough; a refusal for the group's limit runs a press by itself, 150a) kept its own stop, which a press's end then
      set over Kalshi's, closing the position at once if the mark had passed it, for an add that never went.
    - **An entry found filled after it gave its stop back takes its own again** (158a), unless a later entry set another meanwhile.
      Why: its fill makes the position the size its stop was judged for (86a); an add whose lookups gave up (about 60 s) and whose fill
      came later would otherwise give the larger position the stop judged for the smaller, a loss beyond what the add was approved for.

## The reconsideration: a chart with detection; orders on Kalshi's own site (2026-12-02)

The owner, 2026-12-02, in this repo's chat, after 6-2a was built: "we are spending a very large amount of time on order entry and not a
lot on the actual goal of presenting a tradingview-like interface that also presents technical indicators as an overlay. present an
alternative wherein we can use Kalshi's existing order tools while also implementing our customized interface / overlays. Present 3
options." Of the three (A: freeze the order path at the checked take-with-stop and start the chart; B: a read-only workstation, no
orders; C: Kalshi's web trading page embedded beside the chart), the owner chose B: "assume that we are going to emulate TradingView
interface, but a use case where the user would be using their own brokerage to place the trades. Retain the ability to detect technical
indicators (not just moving averages but more complex patterns) as either automatic (presented to the user 'as they happen') and as
selectible 'manual' detections. If need be, let me know if we need to fork the project into a new repo. Excise all the existing order
handling code." On the cut's points (159 to 164): "all as recommended. Be aggressive with code cutting and refactoring so we leave a
minimum of cruft behind."

What the perps money path had cost: the three days since the cut-over (2026-11-30 to 12-02); the gateway alone 1,351 lines with 4,251
lines of tests and 136 mutation entries; and step 6 still had 6-2b, 6-3 and a production check ahead, then the ledger, the chart's
order actions and the gate, each slice with a fresh review, mutations and a production check. The chart-first window had not started.

53. **improvedbroccoli places no orders. It is a TradingView-like chart of Kalshi's markets with technical detection on top, and the
    owner trades on Kalshi's own site** (option B; 159a to 164a).
    - **The goal.** The chart-first window and the parity slices ([plan.md](plan.md)), with a detection engine the old plan lacked: not
      only moving averages but patterns (candlestick patterns, swing structure, support and resistance, trendline and channel breaks,
      divergences, volatility squeezes), in two modes the owner named: **automatic**, each new bar running the enabled detectors and a
      hit shown as it happens, marked on the chart with an alert; and **manual**, the owner picking a detector and seeing every hit in
      the visible range. The owner places every trade on their brokerage, Kalshi's own site today; the chart may show the account's
      positions and fills from a read-only key (160a). Why: the owner's goal is the chart, and the order path was eating the time it
      needed; Kalshi's own order tools are enough for a hand trader.
    - **Replaced:** decision 5 (two apps sharing the account: improvedbroccoli has nothing to cancel, so fluffyfiesta's kill switch is
      alone), decisions 12 to 15 and 30 to 52 as far as they govern orders, margin, limits, stops, the kill switch and production checks
      (history now, binding nothing), decision 16's trading half (the server will serve data and detection only; its client questions
      stay open), and decision 41's whole-app switch. Standing: decisions 1 to 4 and 6 to 11 (the fork, the name, the public repo, the
      records' start, stand-alone, fluffyfiesta's citations), 17 to 23, 24 to 26 (the workstation) and 48 (validate once).
    - **The cut** (160a, 161a; the owner: excise all the order handling code, aggressively): everything that sends, changes, cancels,
      groups or kills an order, moves money, or holds a key that can: the perps path (`core/perps`, the margin order client, the perps
      ticket), the event-contract order path carried from fluffyfiesta (`core/gateway`, `order-group`, `kill-switch`, the core and UI
      tickets, the chart's order handles and one-click orders, the ladder's orders, the account panel's Cancel), main's kill switch,
      order groups, hotkey, trading key and funding manager (161a: money movement, which the owner does by hand on Kalshi's site), the
      protocol's order messages, the fake core's order simulation, their Playwright, their mutation scripts, and their guarded paths.
      Roughly 25,000 source lines and twice that in tests. What the cut leaves awkward is refactored, not stubbed: `core-control.ts`,
      `main.ts`, the data channel, the key service and the key panel keep only what the read side needs.
    - **Kept** (160a): the read-only key, its signing and its reads (positions, fills, resting orders and exit triggers, the margin
      feed's private side) for the chart's account overlays; the ledger and the track record as read-only records, to be judged in the
      new plan; the chart, the candle and perp bar services, the catalog, the live feed, the order book, the recorder and the stores.
      Why: a key that cannot place an order is the whole safety story, and the position overlay is TradingView parity.
    - **This repo, not a fork** (159a). Nothing in the repo's identity blocks the goal, only its plan and rules, rewritten here; the
      tooling (hooks, checks, the worktree setup on tara, Playwright against the fake core, the docs) carries over; a fork would have the
      same history anyway. Why: a new clone, data folder and CLAUDE.md on tara for no gain.
    - **6-2a committed before the cut** (162a, 78c80f7): built and reviewed, never checked in production; its check is dropped. Why:
      deleting reviewed, green work uncommitted was the one irreversible choice.
    - **The rules** (163a): CLAUDE.md's production-check and money-path rules go; production API only for data, the data boundary, the
      owner starting each phase, numbered options and the repo as memory stay; the guarded paths shrink to the keys, the stores, the
      recorder, the ledger, the packaged protections and the checks; the mutation harness stays for those alone. A new standing rule:
      the app never places, changes or cancels an order, moves money or holds a key that can, and a dependency, message or code path
      that could is refused.
    - **The commits** (164a): one slice per package, each green (typecheck, the suite, Playwright): perps; the event order path in the
      core; main; the UI; the protocol and the fake core; the mutation scripts, `guarded-paths.txt` and the docs marked as history. The
      owner's "all as recommended" for 159 to 164 is the `Owner-approved` line of every slice (cited as "decision 53, 164a"), and each
      slice's deletions are reported as it lands. Why: a 50,000-line cut in one commit can't be reviewed; per package it can.

    **The cut's record** (2026-12-02; the owner: "commit and push slice 1, then start slice 2"):
    - **Slice 1** (d94e43e): the perps order path; 79 files, 26,142 lines out.
    - **Slice 2** (62998a5): the event order path in the core, the protocol's ticket messages, the UI's ticket, chart order actions,
      ladder and grid clicks, the account panel's Cancel, the fake core's ticket half; the plan's slices 2, 4 and 5 taken together so
      each end of a message went at once; 271 files, 90,606 lines out. The chart's "market now" lines (the live best bid and ask) had
      gone with the click-to-order code and were restored as a display feature (`chart/market-lines.ts`, `chart/market-best.ts`).
    - **Slice 3a** (0357464): the desktop app's kill switch, hotkey, tray, order groups, trading lock, caps lift, audit and trading key;
      the main-core protocol down to six messages; the markers; 126 files, 23,681 lines out. **Slice 3b** (fdd29a6): the key library
      holds one key, with `cleanLegacy()` for a computer set up before (tara); a fresh-eyes review at high effort found nothing blocking
      and four should-fixes, applied. Its notes: a `remove()` within the first milliseconds of a legacy start could race the clean-up's
      rewrite (not worth code); a leftover trading.enc that survives is reported at every start; the owner's keys.json keeps nothing of
      the trading key after the first start.
    - **Slice 6** (this record's commit): the guarded list reduced (163a), the money path's docs marked as history, the screen, desktop,
      parity and setup docs for what remains, the open items pruned, the checkpoint.
    - **Left for the owner:** decision 165 (the ledger's order half, unwired and compiling: `order-tracker`, `audit-writer`,
      `order-steps`, `order-events`, `order-cost`, the committed-order types, the account view's "own vs elsewhere" split, and the write
      outcome types kept in `kalshi/orders.ts` for them); the gate's last step, the packaged app started on tara; the old trading key on
      Kalshi (a new read-key setup offers to delete it). **Owed:** behaviour tests of the core's ledger wiring (they went with
      `core-control-orders.test.ts`); a mutation script for the key library (a guarded path without one, as before the cut).
    - **Judgment calls the agents made, kept:** the account the app reads is the primary (0), since no key names a subaccount; the
      `shutdown` message carries no reason (both served the sweep's wait); the 'closing' alert (an event closing with a stake) stays.

    **165a, the ledger's order half** (the owner, 2026-12-02: "165a, go ahead; then start the chart-first window"). The order tracker, the
    order steps and events, the order cost, the audit writer and the order reconciler go, with the committed-order types and the write
    outcome types `kalshi/orders.ts` kept for them. The ledger keeps fills, lots, P&L, records and exports. Its two order tables
    (`order_events`, `audit_log`) stay in the owner's file, created and copied by the backup but never written or read: they hold the
    record of the app's past orders, and no migration drops the owner's data. The account view shows every resting order as the account's
    (`orders`, by Kalshi's order id; no "own vs elsewhere", no "ended today"); the chart's order lines are all one kind. The 'fill' alert
    goes with its source (the app's own orders ending filled); a fill alert from the feed's fills is the chart phase's to bring back if
    wanted. Why: with no app orders there was nothing for that half to track, and leaving it compiled against stubs was the cruft the
    owner ruled out.

## The chart-first window's shape (2026-12-02)

The owner, 2026-12-02, "165a, go ahead; then start the chart-first window", then on the three points put to them (166 to 168): "all as
recommended".

54. **The chart-first window's shape** (166a to 168a):
    - **Tabs stay, one chart per tab, each tab chart-first** (166a). The perp tab's chart fills the tab with the header's figures in a top
      bar; the event tab's Candles fill the tab, and Outcomes, Book and This event move into the side panel as sections. The tab strip is
      the symbol switch; the search goes into the top bar. Why: an event needs its outcomes list to pick a market, the tab model and its
      saved workspace already work, and multi-chart layouts are a parity slice.
    - **The side panel pops out as a second Electron window loading the same page in a panel mode** (167a), named so main can raise it,
      with its own port to the core; the main window keeps the chart; closing the pop-out docks the panel back; one workspace for both.
      Why: the rule that only the main window's page may send messages was about orders, which are gone; one page in two modes is one
      codebase to test.
    - **A fresh start opens a perps chart; the saved workspace wins when there is one** (168a): a real open perp read from the catalog,
      never a hard-coded ticker. Why: the goal is a chart in front of the owner when the app opens.

## The detection phase's shape (2026-12-03)

The owner, 2026-12-03, "start the detection phase", then on the six points put to them (169 to 174): "all as recommended except for
170b".

55. **The detection phase's shape** (169a, 170b, 171a to 174a):
    - **Detection runs in the page, on every open tab** (169a). An open tab's bars keep coming while it is hidden, and its detectors run
      on them, so a hit on a tab not in view is announced. The indicator and detector math is one pure package, so the core (and the
      box, decision 16) can run it later, for alerts with the window closed. Why: it is what the gate asks and touches no guarded path;
      the tab in view alone would miss the others' hits; the core now would wire bar series and hits through the guarded core for what
      the alerts slice and the server phase need later.
    - **Each tab keeps its own indicators and detectors, saved with the workspace** (170b, the owner's choice over one set for every
      chart): TradingView's way, a chart's content its own (the parity map's point 2). CLAUDE.md's "Customization stays global" excepts
      them from now on. Why: the owner's.
    - **A hit is decided on closed bars, and none is taken back** (171a). A pattern that needs later bars to prove it (a swing point) is
      announced when it is proven and marked at the bar where it formed; the bar still forming is never judged. Why: a replay bar by bar
      then marks exactly what a run over the history marks (the gate's test), and a perp has no forming bar anyway (Kalshi serves none).
      (Note, 2026-12-03, the owner's "add 1.": Kalshi does serve a perp's candle in progress to a read whose `end_ts` reaches past its
      period's end ([kalshi-facts.md](kalshi-facts.md), "Perpetuals"), and the perp chart shows it. The decision stands: the forming bar
      is still never judged, and a bar is closed as of the time the read that brought it was asked.)
    - **What the tests are checked against** (172a). Indicators follow TradingView's definitions (Wilder's smoothing for RSI and ATR,
      for instance) and are tested against published worked examples, each cited in its test. Detectors are tested on synthetic bar
      series in the repo, their hits marked by hand as each series is built and before its detector, with patterns and near-misses;
      the simulated Kalshi serves the series as perps, for the checkpoints and for the gate's replay. No new dependency. Why: CLAUDE.md's
      reference values and hand-marked recordings, with committed data synthetic.
      (Note, 2026-12-03, the owner's "1, plus make the simulated cycles shorter. there's no reason to make them many minutes long if
      we're just testing alerting fires": the simulated Kalshi serves short hand-marked drills instead of the detectors' test series, a
      loop of every pattern of a family, 73 minutes for the candlestick patterns and 188 for swing structure, placed from the minute it
      starts so the first is announced about 7 minutes after the app starts. The test series, with their look-alikes, are still what the
      detectors are tested on.)
    - **An automatic hit is a mark, a line and a quiet alert** (173a): a labelled mark on the chart, a line in the Detections section (a
      click goes to its bar) and a quiet alert; each detector can be set to interrupt (a sound and a taskbar flash). Why: several
      detectors on several tabs make many hits, so interrupting is the owner's choice, detector by detector.
    - **The steps** (174a): [plan.md](plan.md), "The detection phase, in detail": the two leftovers, the indicator frame, the first
      indicators, the detector frame and both modes with candlestick patterns, then swing structure, support and resistance, trendlines
      and channels, divergences, squeezes and range breakouts, and the gate. Why: the indicators feed the divergence and squeeze
      detectors, and indicators were already the first chart slice (decision 20); each step is usable as it lands.

## Kusanagi becomes the primary workstation (2026-12-03)

The owner, 2026-12-03, in this repo's chat, on the question CLAUDE.md's status had left open that day (2a673b1): "kusanagi is now
primary".

56. **Kusanagi is the primary workstation, in place of tara** (replacing decision 26; decision 24 still says what the primary is).
    Kusanagi is the PC the import was made on, Windows 11 Pro x64, brought up to date on 2026-12-03 by
    [workstation-setup.md](workstation-setup.md). From 2026-12-03:
    - development, the packaged checks and every check in production run there (a check in production reads and never trades, decision
      53);
    - improvedbroccoli's read-only key is made there, since a key is bound to the PC that makes it;
    - the owner trades from there, on Kalshi's own site (decision 53).

    Two more points:
    - **fluffyfiesta runs on Kusanagi too,** so decision 6's separation holds there.
    - **tara stops being the primary.** It holds what improvedbroccoli made there from 2026-11-30: its data folder, its read key, and
      the old trading key's leftovers.

    Why: the owner, "kusanagi is now primary".

    **The owner's answers to the three questions put the same day:**
    1. **Kusanagi's data folder starts fresh;** nothing is copied from tara. The owner: "the folder contains nothing in terms of
       production or real money, so we can recreate it here". The app makes the folder at its first start. tara's ledger keeps the record
       of the app's past orders, in its two order tables (165a), and stays on tara.
    2. **The read-only key is made on Kusanagi from a new one-off full-access key,** once the app has made its data folder. The owner:
       "once we recreate the data folder I will launch the app and set the new read key via a new one-off full permissions". The setup
       then offers to delete the other improvedbroccoli keys Kalshi lists, in one box: tara's "improvedbroccoli read", and the old
       "improvedbroccoli trading" if it is still there. That choice is the owner's, at the box.
    3. **The cut's last gate step runs on Kusanagi** (the owner: "as recommended"): the packaged app starts there and shows a chart. Why:
       the gate is about the app the owner uses, which is on Kusanagi now. The old key files' clean-up, which a start on tara would also
       have run, is covered by the key library's tests.

## The parity phase's shape (2026-12-04)

The owner, 2026-12-04, "begin next phase", then on the six points put to them (175 to 180): "all as recommended".

57. **The parity phase's shape** (175a to 180a):
    - **The slices, in order** (175a): drawing tools with alerts; the rest of the indicators (VWAP and anchored VWAP, and perps' own:
      open interest, funding, the premium index, the marks as lines), with alerts on indicators; chart types; layouts (multi-chart,
      sync, saved layouts and indicator templates); compare, and the perps watchlist and screener. Later: replay, the object tree and
      drawing templates. Each slice's gate is the owner's: they try it and approve. This settles the parity map's point 5. Why: a level
      drawn, and an alert when price gets there, is a hand trader's everyday TradingView use, and the detection phase built most of the
      indicators (decision 55).
    - **The first slice's drawings, in steps** (176a): the horizontal line, the trend line and editing first (select, move, delete,
      undo and redo); then the horizontal ray, the ray, the vertical line, the rectangle, the parallel channel, the Fibonacci
      retracement, text and a measure; then magnet, lock and hide. Why: the first step is usable alone, and each next one adds to it.
    - **A drawing belongs to its instrument** (177a): every tab and every interval showing the instrument shows it, as TradingView ties
      a drawing to its symbol at every interval. The core keeps each instrument's drawings, in a store of their own: a guarded path,
      each of its commits approved by the owner. Why: a level is about the market, not the window, and an alert on it shouldn't go
      with a tab.
    - **Alerts run in the page, on every open tab** (178a), as detection does (169a): an alert fires while the app runs and a tab shows
      its instrument. Why: it reuses what detection proved and adds no core path; the server phase can move detection and alerts to
      the box together (decision 16).
    - **The alerts' conditions** (179a): TradingView's that fit the drawings in the set (crossing, crossing up, crossing down, greater
      than and less than a line; entering and exiting a channel or a rectangle), each once only or once per bar, on the bar's close or
      as it happens; delivered as a detection is, a quiet alert or an interrupting one where set (173a). Why: TradingView's own
      conditions, and a delivery that exists.
    - **Step 5's level breaks stay one close beyond the level** (180a; decision 55's detection phase, step 5). Why: a close beyond a
      swing high or low is the plain reading of a level broken, and it alerts two bars sooner than three would.

    (Note, 2026-12-04, the owner's "as proposed" on step 1's commit and on the store's later ones: slice 1's commits to the drawings
    store (`packages/core/src/drawings-store.ts`, a guarded path) carry the owner's approval given in advance, each still with the
    fresh-eyes review at high effort and the mutation tests (`tools/mutation/mutate-drawings-store.py`), and each reported.)

## Parity slice 2's shape (2026-12-04)

The owner, 2026-12-04, slice 1's gate passed ("gate run is fine"), then on the six points put to them for slice 2 (181 to 186): "all
as recommended". What Kalshi serves for the perps' own series is from its perps spec (`perps_openapi.yaml`), read in part through a
summary: open interest on every candle; each funding's time, rate and mark (`/margin/funding_rates/historical`, which names no funding
interval); the premium index's points at most an hour a read (`/margin/funding_rates/premium_index`, "informational"); the settlement
and liquidation marks and the index only as they are now.

58. **Parity slice 2's shape** (181a to 186a):
    - **The order** (181a): alerts on indicators first; then VWAP with its bands; anchored VWAP; open interest; the funding rate; the
      premium index; the marks and the index as lines; the gate. Why: alerts on indicators build on slice 1's alerts, and the six
      indicators the chart has take alerts at once.
    - **VWAP's session** (182a): from the start of each of the chart's days (00:00 UTC on a perp, TradingView's day for a market that
      trades around the clock; midnight New York on an event market, as its 1d bars), with TradingView's bands, checked at the step.
      Why: TradingView's default anchor is the session, and this one lines up with the chart's 1d bars.
    - **Anchored VWAP is a drawing** (183a): one click picks its first bar, and it is kept with the instrument's drawings (177a). Why:
      TradingView's is a drawing tool, and a start tied to a market event belongs to the instrument.
    - **The premium index** (184a): a pane over its last 6 hours, on the 1m and 5m charts only. Why: Kalshi serves its points at most an
      hour a read, so a longer chart would need hundreds of reads.
    - **The marks and the index** (185a): horizontal lines at their current values, each with its switch, refreshed with the market's
      read. Why: Kalshi serves no history of them, and recording one would be a new guarded store for a line that starts empty.
    - **Alerts on indicators** (186a): kept with the instrument's alerts (177a), each with its indicator's settings and the interval it
      was set at, and run at that interval whatever the chart shows, the page reading that interval's bars for it as a hidden tab
      reads; TradingView's conditions: crossing, crossing up or down, greater or less than a value, the price or another of the
      indicator's lines (RSI against 70, MACD against its signal), and entering or exiting between two lines (Bollinger bands, VWAP's
      bands). Why: an alert keeps meaning what it meant when set, as TradingView's does, and an instrument's alerts stay together.

    (Note, 2026-12-04, the owner at slice 2's gate: "consider the gate passed. 187 and 188 as recommended". 187a: 182a's "00:00 UTC on a
    perp" was a mistaken fact: Kalshi's perp daily candles end at New York's midnight (05:00 UTC in winter; its public candles for
    KXBTCPERP, read 2026-12-04), so the chart's day, and VWAP's, is New York's on a perp as on an event market, as built. 188b: a 1m
    chart's first read reaches back to New York's midnight (up to 1,440 bars, 1,500 on the clock change's day; `MAX_PERP_CANDLE_BARS`
    raised to 1,500 for it) and opens on the newest 400 bars, so the day's VWAP shows from the first view.)

## Parity slice 3's shape: chart types (2026-12-04)

The owner, 2026-12-04, slice 2's gate passed, then on the four points put to them for slice 3 (189 to 192): "all as recommended".
TradingView's chart types (its help page, "Chart types available on TradingView", read 2026-12-04): time-based, the line family (line,
line with markers, step line, area, HLC area, baseline), the bar family (bars, high-low), the candle family (candles, hollow candles,
volume candles, Heikin Ashi) and columns; price-based, Renko, line break, Kagi, point & figure and range.

59. **Parity slice 3's shape** (189a to 192a):
    - **The time-based types first** (189a): candles, hollow candles, volume candles, Heikin Ashi, bars, high-low, line, line with
      markers, step line, area, HLC area, baseline and columns; the price-based ones later. Why: the chart library draws most of the
      time-based ones, and the price-based ones give up the time axis the drawings, the detections and the alerts all rest on.
    - **The chart type is the tab's** (190a), as its interval is: saved with the workspace, and a new tab starts with the type of the
      chart tab viewed last. Why: TradingView keeps a chart's type with the chart, and the tabs already keep their interval so.
    - **Indicators, detectors, alerts and drawings read the real bars** (191a), whatever the type: only what is drawn changes (Heikin
      Ashi's averaged candles included). Why: an average is no price that traded, and a detection or an alert on one would fire on a
      price that never was.
    - **Both kinds of market** (192a): a perp's chart and an event market's take the types alike. Why: both draw the same candles, so
      one switch serves both.

## Parity slice 4's shape: layouts (2026-12-05)

The owner, 2026-12-05, slice 3's gate passed ("all good proceed"), then on the seven points put to them for slice 4 (193 to 199): "all
as recommended". TradingView's layouts (its help pages, read 2026-12-05): a layout's charts sync by symbol, interval, crosshair, time and
date range; up to 8 charts a layout in its charting library; drawings belong to their symbol, not to the layout's sync; one symbol at
several intervals is its common use.

60. **Parity slice 4's shape** (193a to 199a):
    - **A layout shows tabs** (193a): up to four of the open tabs side by side, each keeping all a tab has (its top bar, interval, chart
      type, indicators, detectors, alerts); the side panel follows the one last clicked. A tab can be duplicated, so an instrument can
      be open in more than one tab (one perp at 1m, 5m and 1h). Why: every chart's feature is reused, and only the grid is new.
    - **Up to four** (194a): one; two side by side or stacked; three (one large and two); four (two by two). Why: each tab in view reads
      Kalshi every few seconds, so four is four times the reads.
    - **Crosshair and date range sync first** (195a), each a switch, off to start; symbol and interval sync later. Why: they change only
      what is seen; the others change the tabs' own state.
    - **Saved layouts** (196a): the grid and its tabs under a name, kept in the workspace file; opening one reopens its tabs (each with
      its instrument, interval, type and indicators) in its grid, the tabs open staying. Why: it never closes what is being watched.
    - **Indicator templates** (197a): a tab's indicators with their settings under a name, kept in the workspace file; applying one
      replaces the tab's, as TradingView's does. Why: TradingView's way, and no duplicates.
    - **One instrument in two tabs** (198a): the page holds each instrument's drawings and alerts once, shared by every tab showing it,
      a change shown in all at once and saved once. Why: it is what lets an instrument be open twice (slice 1's review's warning).
    - **Each tab announces its own detections** (199a), as now; a detector switched on where another tab of the instrument at the same
      interval already has it is told so. Why: each tab's switches stay its own (the owner, 2026-12-03).
