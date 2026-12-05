# improvedbroccoli: working notes for Claude Code

improvedbroccoli is a private, single-user chart workstation for Kalshi's markets (Electron + TypeScript + React, Windows 11 x64), built
toward TradingView parity with a detection engine on top. **It places no orders** (decision 53, 2026-12-02): the owner trades on their
brokerage, Kalshi's own site today, and the app shows the account read-only. It is a fork of fluffyfiesta (`NaviCentral/fluffyfiesta`),
imported once at fluffyfiesta's tag `improvedbroccoli-import` (`5824c1d`); fluffyfiesta goes on separately (decision 1).

**Status (2026-12-04):**
- **History:** the import (2026-11-29), the cut-over (2026-11-30, [docs/cutover.md](docs/cutover.md)) and the perps money path
  (2026-11-30 to 12-02, through step 6-2a, commit 78c80f7; [docs/perps-gateway.md](docs/perps-gateway.md),
  [docs/perps-checks.md](docs/perps-checks.md)). improvedbroccoli placed, moved and cancelled orders in production under decisions 30 to 52.
  Those decisions bind nothing now.
- **Decision 53** (2026-12-02): the owner reconsidered. The app is a chart with detection, and every order is the owner's, on Kalshi's
  site. **The cut is done** (2026-12-02; the record under decision 53 in [docs/decisions.md](docs/decisions.md), with 165a: the
  ledger's order half went too): seven commits, about 165,000 lines out; the suite is 8,719 tests, Playwright 190; the app holds one
  key, the read key. Its gate passed on 2026-12-03, when the owner started the packaged app on Kusanagi (decision 56) and it showed a
  perps chart.
- **The chart-first window** (2026-12-02 to 12-03, decision 54): the tabs chart-first, the side panel and its pop-out, the perps
  account on the chart, the resizable sections; its gate passed on 2026-12-03 (the last commits 6b16163 and 85b223b).
- **The detection phase is done** (2026-12-03 to 12-04; its shape is decision 55; [docs/plan.md](docs/plan.md), "The detection phase").
  Its gate passed on 2026-12-04 (the owner: "gate passes"): the four drill perps announcing on Auto and agreeing with
  Show, then perps in production with range breakouts on Show and Auto. In: six indicators (SMA, EMA, Bollinger bands, RSI, MACD,
  ATR) and fifteen detectors in six families (candlestick patterns, swing structure, support and resistance, trendlines and
  channels, divergences, squeezes and range breakouts), by TradingView's definitions where it has them ([docs/screen.md](docs/screen.md),
  "The detectors"); the simulated Kalshi's four drill perps (`KXSYNPATTERNPERP`, `KXSYNSWINGPERP`, `KXSYNDIVPERP`, `KXSYNBREAKPERP`);
  a perp chart's forming candle; a favorite star on perps. Each tab's detector switches are its own, and a new tab starts at the
  interval of the chart tab viewed last (the owner, 2026-12-03; bfe1350, f061483).
- **The parity phase is the current phase** (started by the owner on 2026-12-04, "begin next phase"; its shape is decision 57;
  [docs/plan.md](docs/plan.md), "The parity phase, in detail"). The slices in the owner's order: drawing tools with alerts, then the
  rest of the indicators, chart types, layouts, and compare with the perps watchlist and screener. A drawing belongs to its
  instrument, kept by the core in a guarded store of its own; alerts run in the page, as detection does. Slice 1's step 1 is in
  (2026-12-04): the tools' column with the horizontal line and the trend line, each instrument's drawings in `drawings.json`. Step 2,
  editing, is in (2026-12-04): select, drag a drawing or an anchor, Delete, undo and redo. Step 3 is in (2026-12-04): the ray, the
  horizontal ray, the vertical line, the parallel channel, the Fibonacci retracement, the rectangle, text and the measure. The
  batched review of steps 1 to 3 is in (2026-12-04), its fixes made. Step 4 is in (2026-12-04): magnet, lock and hide. Step 5 is in
  (2026-12-04): alerts on drawings and prices, kept with each instrument's drawings, set by the bell, listed in the tab's Alerts
  section, run on every open tab showing the instrument. The batched review of steps 4 and 5 is in (2026-12-04), its fixes made (an
  alert set in the NO view now fires its way). **Slice 1's gate passed on 2026-12-04** (the owner: "gate run is fine"), with the
  owner's choice there: an alert on a trend line, a ray drawn back or a channel reads its line on to the right past its last point.
  **Slice 2** (decision 58, the owner's "all as recommended" on 2026-12-04): alerts on indicators first, then VWAP, anchored VWAP
  and the perps' own (open interest, funding, the premium index, the marks and the index as lines). Step 1 is in (2026-12-04): alerts
  on indicators, set by the bell on a legend line, run at the interval they were set at whatever the chart shows. Step 2 is in
  (2026-12-04): VWAP from the start of each New York day, with one pair of bands (182a's "00:00 UTC on a perp" was a mistaken fact:
  Kalshi's perp daily candles end at New York's midnight; the log's correction waits for the owner). Step 3 is in (2026-12-04):
  anchored VWAP, a drawing. Step 4 is in (2026-12-04): Open Interest, a pane. The batched review of steps 1 to 4 is in (2026-12-04),
  its fixes made. Step 5 is in (2026-12-04): the Funding Rate, a perp's pane. Step 6 is in (2026-12-04): the Premium Index, on 1m and
  5m over 6 hours. Step 7 is in (2026-12-04): the marks and the index as lines, by chips in the perp's top bar. The batched review of
  steps 5 to 7 is in (2026-12-04), its fixes made. **Slice 2's gate passed on 2026-12-04** (the owner: "consider the gate passed"), with
  187a (VWAP's day New York's on a perp too, decision 58 corrected) and 188b (a 1m chart reads back to New York's midnight).
  **Slice 3, chart types** (decision 59, the owner's "all as recommended" on 2026-12-04): the time-based types, per tab, on both kinds
  of market, the indicators and the rest on the real bars. Step 1 is in (2026-12-04): the chart type select (bars, candles, line,
  area, baseline, columns), per tab. Step 2 is in (2026-12-04): line with markers, step line, HLC area. Step 3 is in (2026-12-04):
  hollow candles, volume candles, high-low, Heikin Ashi. The batched review of steps 1 to 3 is in (2026-12-04), its fixes made. Next:
  **Slice 3's gate passed on 2026-12-05** (the owner: "all good proceed"). **Slice 4, layouts** (decision 60, the owner's "all as
  recommended" on 2026-12-05): up to four tabs in a grid, a tab duplicated, the instrument's drawings shared, crosshair and date range
  sync, saved layouts and indicator templates. Step 1 is in (2026-12-05): a tab duplicated by its right-click, the instrument's drawings
  and alerts held once in the page. Step 2 is in (2026-12-05): the grid, one to four tabs in view, kept with the workspace. Step 3 is
  in (2026-12-05): crosshair and date range sync. Step 4 is in (2026-12-05): saved layouts, then indicator templates. The batched review
  of steps 1 to 4 is in (2026-12-05), its fixes made but one: the core's workspace store drops the grid, the sync switches, the
  layouts and the templates on a restart; its fix, a guarded change, waits for the owner. Next: slice 4's gate (step 5).
- **Kusanagi is the primary workstation** (decision 56; the owner, 2026-12-03: "kusanagi is now primary"), in place of tara.
  Development, the packaged checks and the checks in production run there, and the read-only key is made there. Its clone was
  brought up to date on 2026-12-03 (`2a673b1`, the suite green). The packaged app's first start there, on 2026-12-03, made a fresh
  data folder (tara's is not copied) and showed a perps chart. The owner: "everything looks good". The owner then set up the
  read-only key there, from a new one-off full-access key (2026-12-03: "the read only key is set up"; decision 56).
- **Open, to settle at the server phase's start:** how the clients are built and checked on each OS (decision 16, its data half).

## Resume here

1. **The plan is [docs/plan.md](docs/plan.md).** It details only the current phase; later phases get one line each. A decision that changes
   direction deletes the plan items it makes obsolete, in the same commit.
2. **[docs/decisions.md](docs/decisions.md) is the decision log.** The docs in `docs/` are the source of truth: where anything (Claude's memory
   included) disagrees with them, the docs win, and where the plan and the log differ, the log wins.
3. **Citations.**
   - A bare "decision N" is improvedbroccoli's.
   - History keeps its owner: "fluffyfiesta's decision 29", "Kenning's D46", "KaDesk's D53", "KVoo's D56".
   - fluffyfiesta's decisions bind the carried code where it cites them, until one of improvedbroccoli's replaces them (decision 10).
   - Docs carried from fluffyfiesta that record its runs and checks are its history, and say so at their top. So do improvedbroccoli's own
     money-path docs (decision 53).
4. **improvedbroccoli stands alone** (decision 8).
   - After the import, never a package, tool, file, process or doc link from KVoo, KaDesk, Kenning or fluffyfiesta in code or
     configuration. Docs may cite them as history.
   - Reading their repos to understand carried code is fine.
5. **The owner starts each phase.** Approving a plan isn't a start. At a gate or the end of a phase: stop, report, wait.
6. **The repo is Claude's memory** (the owner, 2026-11-29). Claude Code's own memory folder stays on the PC that wrote it, and the project
   continues on another workstation. So whatever Claude would save to memory goes into the repo in the same session, and is pushed:
   - the owner's standing preferences on how Claude works, in this file;
   - decisions, in the log;
   - where the work stands, in the status above and the plan;
   - setup, in [docs/workstation-setup.md](docs/workstation-setup.md).

   Claude's memory folder on any PC holds nothing the repo lacks.
7. **To resume on another workstation:** set it up by [docs/workstation-setup.md](docs/workstation-setup.md) (the clone, the commit
   identity, `pnpm install --frozen-lockfile`, which turns on the pre-push hook). Then read this file, the plan's current phase and the
   decision log's latest entries. Keys and data don't travel with a clone; the read-only key is made on the PC that uses it.

## No orders, and Kalshi's data

- **The app never places, changes or cancels an order, moves money, or holds a key that can** (decision 53). A dependency, a message or a
  code path that could is refused, and so is a request to add one, until the owner records a decision that says otherwise.
- **The app talks only to Kalshi's production API,** even in development: Kalshi's demo isn't a faithful mirror. Tests, CI and the fake
  core use the simulated Kalshi.
- **The read-only key** signs the account's reads (positions, fills, resting orders, exit triggers, the margin feed's private side). It is
  made on the PC that uses it and never leaves it.
- **Wherever fluffyfiesta runs on the same PC** (decision 6; it does on Kusanagi), improvedbroccoli keeps its own data and keys folder
  (`%APPDATA%\improvedbroccoli`), environment-variable prefix (`IMPROVEDBROCCOLI_`), Playwright port (5299) and mutation worktree folder.
  Never point either app at the other's folder or settings.

## Process

- **Ask the owner first for:**
  - scope creep (beyond the plan's current phase);
  - a blocking review fix done otherwise than the review recommended;
  - commits that change a guarded path (`guarded-paths.txt`), each with an `Owner-approved:` trailer saying where the owner approved it.
    The cut's six slices carry the owner's blanket approval (decision 53, 164a), and so do parity slice 1's commits to the drawings
    store, each still with the high-effort review and mutation tests (decision 57's note, 2026-12-04);
  - changes to these rules, the plan's scope or the decision log (recording the owner's own decisions excepted, citing them in the trailer);
  - deleting code that wasn't part of the planned change (list what a refactor or a cut left unused, then ask);
  - a new dependency, with its facts: whether the stack already covers it, its size, its maintenance, its advisories and its license.
    Versions are pinned exactly; an upgrade is one dependency per commit.
- **Everything else goes ahead without asking:** the next piece of work in the current phase; decisions within the plan, recorded in the
  log when expensive to reverse; every review fix as the review recommends; reviews, checks and doc updates; commits off guarded paths,
  to `main` and pushed once the pre-push hook passes. Report what was decided and done.
- **Cut hard** (the owner, 2026-12-02: "be aggressive with code cutting and refactoring so we leave a minimum of cruft behind"). When
  code goes, what it leaves awkward is refactored, not stubbed; no dead options, empty branches, orphaned messages or tests of nothing.
- **Never push past the hook with `--no-verify`** without the owner's say. A red `main` gets the fix or a revert next.
- **Reviews follow risk** (the plan's "Testing and process" table): the guarded paths (keys, stores, the recorder, the ledger, the
  packaged protections, the checks) get fresh-eyes review at `effort: high`, mutation tests and the owner's approval of each commit;
  detectors and indicators get tests against reference values and hand-marked recordings; everything else gets Playwright against the
  fake core and a batched fresh-eyes review daily or every 10 commits.
- **Tests go where a wrong answer costs.** A detector gets a test for every pattern it claims, positive and negative, on reference bars
  and on a hand-marked recording, and a replay test that its live run and its run over history agree. Everything else gets tests of what
  the owner would notice, and a rare-case test only as the regression test for a bug actually seen. Raising a test budget is the owner's
  decision.
- **Validate once, at the process boundary** (decision 48). A message is checked where it crosses into a process (main to core, the data
  channel, a worker); inside a process a module trusts its typed options. Real failures still fail closed and are tested: I/O, Kalshi's
  answers, timers, the clock.
- **Logic stays out of the views.** Bars, timeframes, indicators, detectors, drawings and layouts are pure modules with their own tests; a
  component draws what they return.
- **Tooling and test infrastructure need a named use** (who runs it, and when) before they're built. Customization stays global,
  apart from each tab's indicators and detectors, which are the tab's (decision 55, 170b), and each instrument's drawings and alerts,
  which are the instrument's (decision 57, 177a).
- **Checkpoints to try by hand.** Whenever something becomes usable for the first time, at each batched review and before each gate, write one
  in `docs/checkpoints.md`, newest first, and in the chat: what changed, in plain words; numbered steps, with exact commands and what each
  should show; what isn't done or is known broken.
- **Screen choices are explained in commit messages;** the decision log holds only what's expensive to reverse.
- **Commits by Claude end with the `Co-Authored-By` line the harness provides.**

## Briefing agents

- **Split work across parallel subagents by file,** so no two edit the same file. Each brief names the agent's own files and the files others are
  editing, and spells out any interface that must match. Check the combined result before reporting.
- **Every agent finishes in under 5 minutes.** Split further to fit.
- **Fresh-eyes reviewers** are new, non-fork agents given the diff or files and the relevant docs, never your conclusions. Their brief says:
  check each finding against the callers, guards and tests that reach the changed code; zero findings is a valid result; label a defect that
  was already there apart from one the change introduces; an input that can't reach the module inside its process (decision 48) is a note,
  not a finding.
- **Every brief says in so many words:** never copy the repo or files elsewhere; never create junctions or symbolic links; don't run any
  mutation script; don't load the machine; run tests with `pnpm -s test <file>`; finish in under 5 minutes.
- **Only one agent at a time runs Playwright.** No agents during a packaged run.
- **Mutation scripts run only while no agent is reading or testing the tree** (the owner's 34a, 2026-11-30), in the mutation worktree
  (`tools/mutation/worktrees.py`), never in the main tree.

## Working with the owner

- **Present decisions as numbered options with a recommendation.** Every numbered decision or finding gets its own one-sentence "Why:" line. The
  owner usually answers per item ("all as recommended" means as recommended).
- **Record every decision that's expensive to reverse in `docs/decisions.md`** (dated, with the reasoning), and update the other docs to match.
- **Verify external facts** (Kalshi's API, libraries) against primary sources, docs.kalshi.com especially (index: docs.kalshi.com/llms.txt; the
  perps specs are `perps_openapi.yaml` and `perps_asyncapi.yaml`). Mark anything unverified. kalshi.com's marketing pages often return HTTP 429;
  don't retry them.

## Data boundary, which applies to Claude itself

- **Allowed:** reading code, docs, synthetic data, Kalshi's public market data, and the output of tests run against Kalshi.
- **Don't read or upload in bulk:** improvedbroccoli's, fluffyfiesta's or Kenning's databases, recordings or data logs. Claude may read the
  app's log file (`%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-YYYY-MM-DD.log`) for the fixed lines a check names.
- **Never:** private keys, key IDs together with signatures or auth headers, encrypted key files, key-generation responses, and any copy of them
  in a file or the environment. Redact them in all output.
- **No production data in the repo, CI or any hosted service.** Committed test data is synthetic.
- **The owner's account data never enters a model prompt.**
- **Logging** records events and errors, not data contents.
- **If the boundary starts hampering debugging, raise it with the owner.**

## Machine and repo

- **The primary workstation is Kusanagi** (Windows 11 Pro x64; decision 56, from 2026-12-03), the PC the import was made on.
  Development, the packaged checks and the checks in production run there, and the read-only key is made there. fluffyfiesta runs there
  too (decision 6, above).
- **tara** was the primary from 2026-11-30 to 12-03 (decisions 24 and 26) and holds what improvedbroccoli made there
  ([docs/workstation-setup.md](docs/workstation-setup.md), "The machine").
- Before writing in the repo, `git fetch` and check `git status -sb` against the remote.
- **GitHub:** `NaviCentral/improvedbroccoli`, the same name as the local folder; `gh` is signed in as NaviCentral. The repo is public (decision
  4).
- **Commit identity, always** (fluffyfiesta's decision 14): `NaviCentral` / `351657433+NaviCentral@users.noreply.github.com`, set per repo. Run
  `git config user.email` before any commit; a PC's global setting may be a personal address (Kusanagi's is).
- **The guarded-paths list** (`guarded-paths.txt`), the pre-push hook (`.githooks/pre-push`, which `pnpm install` turns on) and the checks
  (`pnpm typecheck`, `pnpm test`, `check:links`, `check:standalone`, `check:guarded`, `check:budgets`, `check:mutation`) are in place.
