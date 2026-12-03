# The import

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3), unchanged, as history. Where this record doesn't say otherwise, "fluffyfiesta" is the app that ran it, and a bare decision number is fluffyfiesta's (its log is in fluffyfiesta's repo).*

*The order path the import brought in (the gateway, the ticket, the kill switch, the order groups, the caps and the shard funding) is gone from improvedbroccoli too: cut on 2026-12-02 when it stopped placing orders (improvedbroccoli's decision 53; docs/plan.md, "The cut").*

fluffyfiesta's import of Kenning comes first. Kenning's record of its own import, of KaDesk, follows as history, under its
own heading.

## fluffyfiesta's import (2026-11-27)

- **fluffyfiesta's first code commit, `8bc9b2a`, is Kenning's tree at `7a756b1`** (tagged `fluffyfiesta-import`), verbatim and
  without Kenning's history, except CLAUDE.md, `docs/plan.md` and `docs/decisions.md`, which stay fluffyfiesta's (decisions 3
  and 17). Kenning's own plan and log are read in Kenning's repo.
- **Then the seed changes it:** Kenning's bare decision citations are marked as Kenning's ("decision 42" reads "Kenning's
  decision 42"), Kenning is renamed fluffyfiesta, and the research service, its client, its section on the page and Friday's
  setup package are cut (decision 7).

## Kenning's import of KaDesk (carried as history)

*Kenning's record, carried into fluffyfiesta as history on 2026-11-27. "Kenning" here is the app before its rename to fluffyfiesta, and a bare decision number is Kenning's (D1 to D71, in Kenning's repo).*

*The one-time import of KaDesk's code into Kenning (decision 1), and the record of what came in, what was left behind and where
each doc went. Nothing moves between the repos after the import. The cut-over's import of KaDesk's data (decision 8, step 3) is
recorded here too when it's done.*

### The commit it came from

- **KaDesk is frozen at `c5186a8`,** tagged `kenning-import` in KaDesk's repo, with a closing note (KaDesk's D69, 2026-11-23).
- **Kenning's first commit, `1333645`, is that commit's tree byte for byte** (tree `342ce73`), without KaDesk's history. Every later
  change to the carried code is a plain diff against it.
- **At the import,** measured on the primary workstation: the typecheck passed, the unit tests passed (20,459 in 22 seconds), and so did the
  docs links, the stand-alone check and the mutation scripts' static check (79 scripts, 16,078 entries).

### The commits that follow

Each is a guarded commit approved by the owner in advance on 2026-11-23, and each was checked by script as well as by the tests.

| Commit | What it does |
| --- | --- |
| `0bd8df4` | **Citations.** Every citation of KaDesk's decision log in code, tests, configuration and tools (1,301 in 299 files) is marked as history: "decision 47" reads "KaDesk's decision 47", and "D45" reads "KaDesk's D45". A bare "decision N" now means Kenning's. |
| `06f3942` | **The rename.** KaDesk becomes Kenning in all code and configuration (654 files): the `@kenning/…` packages, the product name (so the data folder is `%APPDATA%\Kenning` and the app `Kenning.exe`), the keys "Kenning read" and "Kenning trading", the app user model ID `com.kenning.app`, the page's bridge `window.kenning`, and the `KENNING_…` variables. |
| `9d22f30` | **The docs.** Kenning's plan, decision log, Kalshi facts, pricing, screen, research, open items, setup and checkpoints, and this record; KaDesk's money-path rule docs carried and renamed. |
| `6116e85` | **The checks.** The stand-alone check covers both older projects, letting only decision citations through; the pre-push hook reports the test budgets (decision 23), without enforcing them yet. |
| `5845fcd` | **The mutation cut** (decision 22). 50 scripts outside the money path deleted; the 29 kept go to 293 entries, one per rule that guards money (the gateway's refusals and limits, never-flip, the kill switch and latch, order-group trips). All 293 caught in the run against that tree. |
| `4c454f5` | **The subaccount steps** (KaDesk's decisions 56 and 59, left behind). The setup and return steps, their stores, IPC, quit boxes, panel text and protocol types are gone, with what only they used; the trading account plumbing stays (no subaccount named means the primary account). |
| `ba4f618` | **The demo cut** (decision 28). Production only: the environment file and switch, the DEMO band, demo's $100 cap, the gateway's fault hook and every demo check are gone; run-time values are still checked and Kalshi's demo domain is still refused. The production paths and the ledger's SQL check stay for the cut-over's import; the packaged set's part B is gone. |
| `ebc01aa` | **The Dockview cut** (decision 41). Dockview, its panel menu, tabs, link groups and saved layouts are gone, with the core's workspace store and the five workspace messages; the page is a fixed grid of seven sections, each view with its own search, and a Shift+click in the grid or the ladder adds a leg to the Payoff section. The dependency and its overrides leave the lockfile. |

### How the demo cut was done (decision 28)

Mapped on 2026-11-23 across the whole tree, and done the same day as designed here. The environment is a parameter that runs through every layer, so narrowing the shared
types to production makes the typecheck list every demo branch, and the cut lands as one commit that compiles, built in parallel by
area and reviewed by area.

- **The types narrowed to `'production'`:** `KalshiEnvironment` (kalshi-sign), `Environment` (protocol), and the core's
  `LedgerEnvironment`, `DataEnvironment` and `RawEnvironment`, and main's `MainRawEnvironment`. Run-time checks stay, as
  `!== 'production'` refusals. A demo address (`kalshi.co`) is still refused explicitly, never just "unknown".
- **Removed:** the environment file and switch (`environment.json`, the switch's box and IPC, `switchEnvironment` on the page's
  bridge, the switcher in the window); demo's $100 daily cap (`DEMO_DAILY_CAP`, so the cap is always $10); the demo-only fault
  hook in the gateway (`createFault`); the DEMO band and every DEMO wording; the demo smoke test.
- **The demo checks are deleted:** the gateway's eight-part check (`gateway-demo-*`), the order, order-group, fill, sweep and
  catch-up probes, their switches (`KENNING_DEMO_*`) and their protocol messages. Their far-price helper is kept under a production
  name. The production checks the cut-over needs (the plan's import table: KaDesk's demo checks rewritten as 1-contract and far
  post-only orders) are written from them separately, as money-path work brought to the owner with their exact orders and
  worst-case cost (decision 26).
- **Kept exactly, for the cut-over's import of KaDesk's data:** `keys/production/`, `latch-production.json`,
  `trading-lock-production.json` (and their `-synthetic-` variants), `<data>/production/` with `marketdata.db` and `ledger.db`
  and their `environment` meta of `production`, `<data>/production/raw/`, and the ledger's SQL check, which still admits `'demo'`
  so KaDesk's file needs no migration.
- **Kept fail-closed (money):** `ordersAllowedIn` loses its demo branch and never treats an unknown environment as allowed; the
  daily cap stays $10 for every run; a box that can't read the environment never shows a calmer word than PRODUCTION; the
  owner's setting still gates production orders (decision 38 removed the constant that was a second gate).
- **Tests and checks:** tests that ran in demo run in production with the simulated Kalshi, with the owner's setting turned on where
  an order is placed and caps at $10; tests of demo-only behaviour go. The packaged set's part A runs as simulated production; part
  B (a real order) leaves the seed's gate and becomes a production check; part C is unchanged. Mutation scripts follow their code,
  and scripts whose code is deleted go.

### What came in

| Source | What | Status |
| --- | --- | --- |
| **KaDesk's core** | The Kalshi client, live feed, storage, candle service, recorders, pricing, value, payoff and presets, track record, gateway and caps, order group, kill switch, ledger, reconciliation | Carried with their tests and the money path's rule docs, renamed |
| **KaDesk's shared packages** | The message contract, signing and keys | Carried, renamed |
| **KaDesk's main process** | Supervision, the latch, tray and hotkey, the window guards, native confirmations, the caps' lift | Carried, renamed |
| **KaDesk's tools** | CI and the pre-push hook; the mutation runner and the money path's scripts; the packaged checks; the fake core and Playwright | Carried, renamed; the mutation scripts are cut to the money path, the packaged checks run against the simulated Kalshi, and the demo checks are rewritten as production checks (decisions 25 and 26) |
| **KaDesk's screen parts** | The event grid, the ladder, the payoff cards and risk graph, the ticket, the account panel, the market picker | Carried; cut loose from Dockview and link groups as page sections |
| **KVoo** | Knowledge only: the Kalshi research notes, the package and fill-policy design, the pricing spec, the news design, the chart lessons, the open items | Written into the docs below |

**The import tool** (`tools/import`), which fluffyfiesta's and Kenning's cut-overs ran, was deleted on 2026-11-30 (the owner's 36a): improvedbroccoli never runs it (decision 7), and it is in git history.

**Left behind** (the plan's list): KaDesk's Dockview layout, link groups, saved workspaces and panel menu; its retired subaccount
steps (setup and return); its parked replay of a recorded session (the replay tests on synthetic sequences stay); KVoo's chart
shell and its TradingView map.

### Where the docs went

| Kenning's doc | From |
| --- | --- |
| Kenning's plan.md and decisions.md | The founding plan (2026-11-23) and its 37 decisions |
| [kalshi-facts.md](kalshi-facts.md) | KVoo's research notes and findings, and the Kalshi facts in KaDesk's docs and decisions |
| [order-entry.md](order-entry.md), [positions.md](positions.md), [stopping.md](stopping.md), [ledger.md](ledger.md) | KaDesk's money path's rule docs, carried and renamed |
| [desktop.md](desktop.md), [market-data.md](market-data.md), [raw-feed.md](raw-feed.md), [track-record.md](track-record.md) | KaDesk's, carried and renamed. **Why kept:** carried code cites them by path (18 to 62 times each), and they hold the rules of guarded code (keys, the latch, the recorders, the snapshots) |
| [pricing.md](pricing.md) | KaDesk's event-grid.md, ladder.md and payoff.md, with KVoo's pricing-spec.md |
| [screen.md](screen.md) | The plan's screen, KVoo's chart lessons, and KaDesk's ui-tests.md |
| research.md | The plan's research service, and KVoo's D56 and news-research.md |
| [open-items.md](open-items.md) | KVoo's open-items.md, and KaDesk's reuse record, checkpoints and decisions |
| research/ui-practices.md | The UI research report behind the screen |
| [workstation-setup.md](workstation-setup.md) | KaDesk's and KVoo's |
| [checkpoints.md](checkpoints.md) | Started fresh; KaDesk's checkpoints stay in KaDesk's repo |
| This file | KaDesk's reuse.md, for the passages carried code still cites (below) |

In the carried docs, KaDesk's decision citations are marked "KaDesk's", and links to KaDesk's plan, decision log and checkpoints
became plain citations, since those files are KaDesk's and Kenning's own replace them.

### Carried from KaDesk's reuse record

KaDesk copied KVoo's tested modules at KVoo's `20c85d6` (KaDesk's D4) and kept a file-by-file record of each copy in its
reuse.md, which stays in KaDesk's repo. Carried code cites these passages of it, so they're kept here.

#### The recorder

The recorder of derived data, `packages/core/src/live/recorder.ts`, keeps a watched market's trades, an order-book snapshot every
minute, and the spans when recording was on, in storage; its tests are `recorder.test.ts`, `recorder-integration.test.ts` and
`feed-recorder.test.ts` (recorders have no mutation entries, decision 22). The raw recorder (every message, unparsed, in
append-only daily files) is separate: [raw-feed.md](raw-feed.md).

#### Wiring rules

The core builds the recorder with `retentionUntilConfigured: true` and gives it no retention (`configure`) until how long
recordings are kept is decided, since its default would delete rows that can't be rebuilt; whatever later passes a retention
checks the numbers (a negative or missing number is refused). The recorder's store and the feed it listens to are for the same
environment (KaDesk's D16): both come from `init`, and the store refuses another environment's file, so the wiring makes no
comparison of its own (since the demo cut, decision 28, there is one environment).

#### Credit: Lightweight Charts

Kenning's charts are drawn with TradingView's Lightweight Charts™ (Apache License 2.0, https://www.tradingview.com/). Kenning
isn't distributed, so the credit is kept here rather than as the chart's logo (the owner's choice in KaDesk, 2026-11-22): the
library's README asks for its attribution notice and a link to tradingview.com on a page its users see, and names the logo as one
way to give the link. The chart's attribution logo is off (`attributionLogo: false`), because Lightweight Charts styles it through
a `<style>` element, which the packaged window's policy refuses.

### Stand-alone

Kenning's code and configuration never name KVoo or KaDesk except as a history citation ("KaDesk's D53"); the stand-alone check
fails on anything else. The docs may cite both as history (KaDesk's D9).
