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
