# improvedbroccoli: working notes for Claude Code

improvedbroccoli is a private, single-user Kalshi workstation (Electron + TypeScript + React, Windows 11 x64) aiming at TradingView parity,
for perpetuals first (decision 12) and event contracts, on fluffyfiesta's money path. It is a fork of fluffyfiesta (`NaviCentral/fluffyfiesta`), whose tree it
imported once at fluffyfiesta's tag `improvedbroccoli-import` (`5824c1d`). fluffyfiesta goes on separately (decision 1).

**Status (2026-11-30):**
- The import is in: fluffyfiesta's tree, renamed improvedbroccoli, its decision citations marked as fluffyfiesta's, and the clashes with
  fluffyfiesta on Kusanagi, the PC it was made on, fixed (decision 6).
- **The cut-over is complete** (2026-11-30; [docs/cutover.md](docs/cutover.md)). improvedbroccoli has its own keys, made on tara, and
  has placed, moved and cancelled orders in production. The owner accepted its gate without two parts tried in production: the kill
  switch leaving fluffyfiesta's order, and the chart round trip's Close (decision 27). Two fixes came before it closed: a `failed`
  transfer ends the move (decision 28), and the key setup deletes the one-off key itself (decision 29; its production check passed).
- **The perps money path is under way,** started by the owner on 2026-11-30 ([docs/plan.md](docs/plan.md), "The perps money path, in
  detail"). The limits are decided (decision 30), and margin cash is moved by hand (decision 31). The facts the
  safety rules rest on are settled by production checks in the app as the code can make them (decision 32). Step 3's signed margin
  reads and the margin feed's private side are built, and check R passed (2026-11-30): margin is on, both markets have fee rates, the
  perps feed goes live. Step 4, the perps order client, is built: orders, isolated exit triggers and margin order groups
  (`kalshi/orders-margin.ts`, not wired yet). Step 5, the perps gateway, is designed (decisions 34 to 40), and the latch and the
  production-orders switch go from the whole app (decision 41: in the app, the owner means to trade live). Steps 5a and 5b are built
  (the reads its limits need, and the limits). Step 5c removes the latch and the production switch from the whole app, mapped in
  [docs/latch-removal.md](docs/latch-removal.md) with decision 43. Its first commit, 5c-1, is in (2026-12-01): in production the
  app's orders go with no switch, and its production check passed the same day (a far bid placed and cancelled with nothing
  turned on first). Its second, 5c-2, is in too (2026-12-01): a press of the kill switch cancels, triggers and resets the order
  groups, and trading goes on, with no latch and no re-arm; the order groups have a file of their own; the trading lock lets an
  immediate close through. Its production check passed the same day (a far bid cancelled by a press, then another placed).
  Step 5d, the perps gateway, is built in three parts (decision 44). 5d-1, an entry and its stop, is in (2026-12-01;
  `perps/gateway.ts`, not wired yet; three fresh reviews, the owner's 85a to 88a). 5d-2, the closes, is in too (2026-12-01;
  `perps/closer.ts`, decision 45, the owner's 93a and 94a). 5d-3, the start and the margin group, is in too (2026-12-01;
  `perps/margin-group-keeper.ts` and `perps/start-up.ts`, main saving the group; the owner's 96a is 5e's). Step 5e wires the
  gateway, the closer, the keeper and the start-up into the core, in three parts (decision 46; takes only until step 6). 5e-1, the
  reads and the shared error alarm, is in (2026-12-01). Event closes go through the error alarm (decision 47). 5e-2, the perps side
  in the core and main's side of 96a, is in (2026-12-01). The test suite's sprawl is reviewed and its first cuts are in (decision 48).
  5e-3, the small perps ticket, is in (2026-12-01). Decision 32's check found that an API order opens on cross margin, which breaks
  decision 38 (docs/perps-checks.md, "Check 5e-3"). Next: step 5f, perps on cross margin in a subaccount of the app's own with Kalshi's
  cross stop (decisions 49 and 50), in two parts, then decision 32's check again. 5f-1, the subaccount made and funded at the owner's
  command with the limits on it, is in (2026-12-01), and its production check passed the same day. 5f-2, the gateway, the closer,
  the keeper and the start-up on the subaccount with Kalshi's cross stop, is in too (2026-12-02; the owner's 129a to 132a). Decision
  32's check ran again (2026-12-02; docs/perps-checks.md, "Check 5f-2"). The take opened on cross in the app's subaccount, the margin
  group moved there, and Kalshi took the cross stop. But Kalshi refused the stop sent at the fill and took it 0.1 s later, so the app
  closed the position at once. 5f-3 is in (2026-12-02; decision 51, the owner's 134a to 140a): a stop Kalshi refuses is sent
  again for about a second, more of Kalshi's codes are logged, and a close that ends flat reads the stops left. Decision 32's
  check passed the third time (2026-12-02; docs/perps-checks.md, "Check 5f-3"): the position held with Kalshi's cross stop after
  one try refused at the fill (no open position yet), the owner's Close, and no stop left on the flat position. Step 5 is done.
  Step 6, the kill switch for perps and resting entries, is begun (2026-12-02; decision 52, the owner's 142a to 147a), in three parts:
  6-1 main's margin group at a press, 6-2 the core, 6-3 the ticket; then its production check. 6-1 is in (2026-12-02; the owner's
  148a and 149a). Next: 6-2.
- **The primary workstation is tara** (Windows 11 Pro x64; decisions 24 and 26), set up on 2026-11-30. improvedbroccoli's keys are made
  there and the cut-over's production checks run there. Kusanagi, the PC the import was made on, stays a development PC.
- **Perps orders are the primary use** (decisions 12 to 17). The order: the cut-over; the perps money path, which improvedbroccoli builds
  under the perps safety rules; a local server on a Windows 11 x64 box, with thin clients on any OS; the chart-first window; parity.
  Event-contract work beyond what is carried is Later, with YES shown by default.
- **The event tab's Strategy section is cut** (decisions 19 and 22, 2026-11-30). News stays Later, with no language model (decision 23).
- **Open, to settle at the server phase's start:** what the box does when the trading client's link drops, and how the clients are built
  and checked on each OS (decision 16).
- The guarded-paths list (`guarded-paths.txt`), the pre-push hook (`.githooks/pre-push`, which `pnpm install` turns on) and the checks named
  below are in place.
- **To resume on another workstation:** set it up by [docs/workstation-setup.md](docs/workstation-setup.md) (the clone, the commit
  identity, `pnpm install --frozen-lockfile`, which turns on the pre-push hook). Then read this file, the plan's current phase and the
  decision log's latest entries. Nothing lives outside the repo: Claude's memory folder was empty on 2026-11-30 (rule 6 below). Keys
  and data don't travel with a clone; improvedbroccoli's keys are made on the PC that uses them.

## Resume here

1. **The plan is [docs/plan.md](docs/plan.md).** It details only the current phase; later phases get one line each. A decision that changes
   direction deletes the plan items it makes obsolete, in the same commit.
2. **[docs/decisions.md](docs/decisions.md) is the decision log.** The docs in `docs/` are the source of truth: where anything (Claude's memory
   included) disagrees with them, the docs win, and where the plan and the log differ, the log wins.
3. **Citations.**
   - A bare "decision N" is improvedbroccoli's.
   - History keeps its owner: "fluffyfiesta's decision 29", "Kenning's D46", "KaDesk's D53", "KVoo's D56".
   - fluffyfiesta's decisions bind the carried code where it cites them, until one of improvedbroccoli's replaces them (decision 10).
   - Docs carried from fluffyfiesta that record its runs and checks are its history, and say so at their top.
4. **improvedbroccoli stands alone** (decision 8).
   - After the import, never a package, tool, file, process or doc link from KVoo, KaDesk, Kenning or fluffyfiesta in code or
     configuration. Docs may cite them as history.
   - Reading their repos to understand carried code is fine.
   - A money-path fix found in either app is carried to the other by hand, as its own reviewed, owner-approved commit that names the other
     repo's commit as history.
5. **The owner starts each phase.** Approving a plan isn't a start. At a gate or the end of a phase: stop, report, wait.
6. **The repo is Claude's memory** (the owner, 2026-11-29). Claude Code's own memory folder stays on the PC that wrote it, and the project
   continues on another workstation. So whatever Claude would save to memory goes into the repo in the same session, and is pushed:
   - the owner's standing preferences on how Claude works, in this file;
   - decisions, in the log;
   - where the work stands, in the status above and the plan;
   - setup, in [docs/workstation-setup.md](docs/workstation-setup.md).

   Claude's memory folder on any PC holds nothing the repo lacks.

## Production only

- **improvedbroccoli talks only to Kalshi's production API,** even in development. Kalshi's demo isn't a faithful mirror. Tests, CI and the
  import's gate use the simulated Kalshi.
- **Two apps share the account** (decision 5):
  - fluffyfiesta trades on the same Kalshi account, with its own keys.
  - Each app's kill switch cancels only its own orders.
  - The caps are shared: each app counts the other's orders and positions, so the limits hold for the two together.
  - A production check says what the account holds or has resting in its markets, whichever app placed it, when that matters to
    the check.
  - **No production check involves fluffyfiesta** (decision 27, the owner, 2026-11-30): none needs it running, and none places,
    cancels or waits on its orders.
- **Order-placing checks run only in the app on the primary workstation,** with the smallest size the market allows or far resting orders, under the day's cap.
- **Each production check is approved by the owner** with its exact orders and worst-case cost, then run by the owner, or by Claude at the
  owner's word. Its command carries a real, open production ticker that fits the check, found in Kalshi's public market data, with a fallback
  named; never a placeholder.
- **A run sheet keeps apart what to check in the app and what to check in the logs** (the owner, 2026-12-01). Each step says where to
  look: the app's window, or the log (the PowerShell window running the app, `[main]` / `[core]` lines, or the log file
  `%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-YYYY-MM-DD.log`, which Claude may read for the fixed lines the check names).
  A price the ticket fills in by itself is named, so the order goes at the price approved.
- **Headroom:** before a check that sends or cancels orders or moves cash, every limit it could hit is temporarily well above what it needs, so
  it never stops part-way for a new approval. A limit that can't be raised is named in the run sheet.
- **No order reaches Kalshi before improvedbroccoli's cut-over.**

## Process

- **Ask the owner first for:**
  - scope creep (beyond the plan's current phase);
  - a blocking review fix that touches money, or any fix done otherwise than the review recommended;
  - commits that change a guarded path (`guarded-paths.txt`), each with an `Owner-approved:` trailer saying where the owner approved it, plus its
    production check where it touches the money path;
  - changes to these rules, the plan's scope or the decision log (recording the owner's own decisions excepted, citing them in the trailer);
  - decisions touching money: P&L, sizing, fees, orders, caps, margin, leverage, and any lever removed from the order path;
  - each production check, with its exact orders and worst-case cost.
- **Everything else goes ahead without asking:**
  - the next piece of work in the current phase;
  - decisions within the plan, recorded in the log when expensive to reverse;
  - every review fix as the review recommends;
  - reviews, checks and doc updates;
  - commits off guarded paths, to `main` and pushed once the pre-push hook passes.

  Report what was decided and done.
- **Never push past the hook with `--no-verify`** without the owner's say. A red `main` gets the fix or a revert next.
- **Reviews follow risk** (the plan's "Testing and process" table):
  - The money path gets fresh-eyes review at `effort: xhigh`, unit and replay tests against the simulated Kalshi, mutation tests, production
    checks and the owner's approval of each commit.
  - Everything else gets Playwright against the fake core, and a batched fresh-eyes review daily or every 10 commits.
- **Tests go where money is.** The money path gets a behaviour test for every decision, limit and fail-closed branch. Everything else gets tests
  of what the owner would notice, and a rare-case test only as the regression test for a bug actually seen. Raising a test budget is the
  owner's decision.
- **Validate once, at the process boundary** (decision 48, the owner's 106a). A message is checked where it crosses into a process (main to
  core, the data channel, a worker); inside a process a module trusts its typed options. No new guard or test for a getter that throws or
  changes its answer, a callback that re-enters, or a non-plain object inside a process. Real failures still fail closed and are tested:
  I/O, Kalshi's answers, timers, the clock. Existing tests stay.
- **Logic stays out of the views.** Bars, timeframes, indicators, drawings, layouts and the turning of a chart action into an order intent are
  pure modules with their own tests; a component draws what they return.
- **Tooling and test infrastructure need a named use** (who runs it, and when) before they're built. Customization stays global.
- **Dependencies.** A new one is put to the owner with its facts: whether the stack already covers it, its size, its maintenance, its advisories
  and its license. Versions are pinned exactly. An upgrade is one dependency per commit.
- **After a refactor or a cut:** list the code it left unused, and ask the owner before deleting anything that wasn't part of the planned
  change.
- **Checkpoints to try by hand.** Whenever something becomes usable for the first time, at each batched review and before each gate, write one in
  `docs/checkpoints.md`, newest first, and in the chat. Each has:
  - what changed, in plain words;
  - numbered steps, with exact commands and what each should show;
  - what isn't done or is known broken.
- **Screen choices are explained in commit messages;** the decision log holds only what's expensive to reverse.
- **Commits by Claude end with the `Co-Authored-By` line the harness provides.**

## Briefing agents

- **Split work across parallel subagents by file,** so no two edit the same file. Each brief names the agent's own files and the files others are
  editing, and spells out any interface that must match. Check the combined result before reporting.
- **Every agent finishes in under 5 minutes.** Split further to fit.
- **Fresh-eyes reviewers** are new, non-fork agents given the diff or files and the relevant docs, never your conclusions. Their brief says:
  check each finding against the callers, guards and tests that reach the changed code; zero findings is a valid result; label a defect that
  was already there apart from one the change introduces; a missing test is a finding only for a decision, a limit or a fail-closed branch
  that real inputs can reach, and an input that can't reach the module inside its process (decision 48) is a note, not a finding.
- **Every brief says in so many words:**
  - never copy the repo or files elsewhere;
  - never create junctions or symbolic links;
  - don't run any mutation script;
  - don't load the machine;
  - run tests with `pnpm -s test <file>`;
  - finish in under 5 minutes.
- **Only one agent at a time runs Playwright.** No agents during a packaged run.
- **Mutation scripts run only while no agent is reading or testing the tree** (the owner's 34a, 2026-11-30). The runner changes source
  files in place, so a reviewer or a test run at the same time could see a mutant and report on code that isn't the real code.

## Working with the owner

- **Present decisions as numbered options with a recommendation.** Every numbered decision or finding gets its own one-sentence "Why:" line. The
  owner usually answers per item.
- **Record every decision that's expensive to reverse in `docs/decisions.md`** (dated, with the reasoning), and update the other docs to match.
- **Verify external facts** (Kalshi's API, libraries) against primary sources, docs.kalshi.com especially (index: docs.kalshi.com/llms.txt; the
  perps specs are `perps_openapi.yaml` and `perps_asyncapi.yaml`). Mark anything unverified. kalshi.com's marketing pages often return HTTP 429;
  don't retry them.

## Data boundary, which applies to Claude itself

- **Allowed:** reading code, docs, synthetic data, Kalshi's public market data, and the output of tests and checks run against Kalshi.
- **Don't read or upload in bulk:** improvedbroccoli's, fluffyfiesta's or Kenning's databases, recordings or data logs.
- **Never:** private keys, key IDs together with signatures or auth headers, encrypted key files, key-generation responses, and any copy of them
  in a file or the environment. Redact them in all output.
- **No production data in the repo, CI or any hosted service.** Committed test data is synthetic.
- **The owner's account data never enters a model prompt.**
- **Logging** records events and errors, not data contents.
- **If the boundary starts hampering debugging, raise it with the owner.**

## Machine and repo

- **The primary workstation is tara** (Windows 11 x64; decisions 24 and 26), from its setup on 2026-11-30: development, the packaged
  checks and every production check run there, improvedbroccoli's keys are made there, and the owner trades from there. Kusanagi (the PC
  the import was made on) stays a development PC, and nothing of improvedbroccoli's runs in production on it. Before writing in the repo, `git fetch` and check `git status -sb` against the remote.
- **Wherever fluffyfiesta runs on the same PC** (decision 6; it does on Kusanagi), improvedbroccoli keeps its own:
  - data and keys folder, `%APPDATA%\improvedbroccoli`;
  - environment-variable prefix, `IMPROVEDBROCCOLI_`;
  - Playwright port, 5299;
  - mutation worktree folder;
  - kill-switch hotkey, **Ctrl+Alt+Shift+J**.

  Never point either app at the other's folder or settings.
- **GitHub:** `NaviCentral/improvedbroccoli`, the same name as the local folder; `gh` is signed in as NaviCentral. The repo is public (decision
  4).
- **Commit identity, always** (fluffyfiesta's decision 14): `NaviCentral` / `351657433+NaviCentral@users.noreply.github.com`, set per repo. Run
  `git config user.email` before any commit; a PC's global setting may be a personal address (Kusanagi's is).
