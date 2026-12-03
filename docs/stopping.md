# Stopping trading

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

*History (decision 53, 2026-12-02). This describes the kill switch, the order group as Kalshi's backstop, the trading lock, their status markers and the production rules for orders that improvedbroccoli built and cut on 2026-12-02 when it stopped placing orders (docs/decisions.md, decision 53; docs/plan.md, "The cut"). Nothing in it is in the code now, apart from the pause marker, the app's own read of Kalshi's exchange status (`pause-watch.ts`, `PauseMarker.tsx`). It is kept as the record of what was built and checked.*

*What stops improvedbroccoli from trading: the kill switch, the order group as Kalshi's backstop, the trading lock, the status markers, and the production rules (Kenning's decision 28 removed the demo environment). Sources: KaDesk's plan ("The money path", "The safety layer by phase", "Phases"), KaDesk's decisions 3, 5, 7, 8, 12 and 15 in KaDesk's decision log, and KVoo's D23, KaDesk's D24, KaDesk's D48 point 10, KaDesk's D50 points 2 and 3 and its architecture notes on keys and order safety, restated here so no rule needs KVoo (KaDesk's decision 9). Written 2026-11-16 for phase 1 (KaDesk's decision 9); revised on 2026-11-16 after review (KaDesk's decision 15). The Kalshi facts are as Kenning's plan and decision log record them; KaDesk's decision 15's pause facts were read from docs.kalshi.com on 2026-11-16.*

Two other files hold what this one points to: [order-entry.md](order-entry.md) has the gateway's checks and the caps, and [positions.md](positions.md) has closes and never-flip.

## How the parts fit

Every protection here is phase 1 unless a rule says otherwise. There are three separate stops, and each does something different. There
is no production-orders switch (in production the app's orders are live, decision 41, "Production only" below), and nothing latches
(decisions 41 and 43):

| Stop | Set by | What it blocks | Cancels resting orders? | Ends |
| --- | --- | --- | --- | --- |
| **A press of the kill switch** | The owner, through main; or an order group's trip (63a) | Every new order, closes included, while the press runs (a few seconds, STOPPING) | Yes: main triggers the order groups, the core sweeps, then main resets the groups | By itself, once the core's cancels are done and Kalshi has confirmed every reset |
| **The trading lock** | The owner | Every new order but an immediate close (65a) | No | The owner unlocks it |
| **A tripped order group** | Kalshi, on a burst of fills | New orders in that group, on Kalshi's side; main runs a press, on the core's report (63a) | Kalshi cancels the group's orders, and the press the rest | With the press its trip ran, whose resets cover the group |

Cancels go through every stop. Nothing in this file stops the owner cancelling their own orders. *(KVoo's D24 and KaDesk's D50)*

**There is no re-arm** (decisions 41 and 43, the owner, 2026-11-30). A press, or a trip, ends by itself once its cancels and resets are
confirmed, and trading goes on; nothing waits on the owner, and nothing of a press outlives a restart. What that costs: one press no longer
stops a bug that keeps sending orders. Decision 30's limits, the event caps, the error alarm and the order groups' limits still bound one.
*History:* from KaDesk's decision 15 to decision 41, a press latched improvedbroccoli until the owner's "re-arm after review": a native
confirmation, a check with Kalshi that none of improvedbroccoli's orders rested (step 8b-ii, KaDesk's decision 33), the reset of every group,
then the latch cleared. The latch lived in `latch-<environment>.json`, which failed closed (a missing file read latched); that file is left
on disk, unread (decision 43).

## The kill switch

The kill switch cancels every resting order improvedbroccoli placed, event contracts and perps, triggers its order groups and then resets
them; trading goes on once it's done. Main owns the press, not the core, so the triggers go even when the core is hung or dead. *(Phase 1;
KVoo's D24, replaced in part by KaDesk's decisions 8 and 12, which add main's own trigger of the order group; decisions 41 and 43, 62a)*

**What sets it off.** The tray menu, a button at the status line's far right (Kenning's decision 50) and a global hotkey, Ctrl+Alt+Shift+J
by default; and an order group that trips on its own ("A trip runs a press" below). The hotkey is the only key that works without a window
having the focus. The owner can remap it but never turn it off. The button only asks main to press, and is there because the tray is easy
to miss. If the hotkey can't be registered (another program holds the key), the tray and the button still work and the app warns. A press
is always safe, so it asks for no confirmation. **Built:** the button (step 2), and the tray menu and the hotkey (step 3, "As built (step 3)" below). Remapping the hotkey waits for the settings panel. *(Phase 1; KVoo's D48 point 10 and KaDesk's D24; KaDesk's decision 12
point 6.)* *(KaDesk's decision 21 points 4 and 5: KaDesk's plan named the tray and the hotkey only; the button and the default key are the
owner's choice.)*

**A press, end to end** (decision 43, 62a; built in step 5c-2: main's `apps/desktop/src/kill-switch.ts`, the core's `core-control.ts`,
`kill-switch/sweep.ts` and `gateway/stopping-state.ts`). Main's kill switch is the press's one owner, in memory only.

1. **The press.** Main logs which control pressed it, takes a new id (1, 2, ...) and sets `stopping`. Before anything else the caps' lift
   ends and the audit gets its row (both below). Then main tells the core `kill` with the id, and starts the triggers.
2. **The triggers.** Main triggers every order group it holds, each on its own exchange index
   (`PUT /portfolio/order_groups/{id}/trigger?exchange_index=<n>`, signed with the trading key), until Kalshi confirms each. A trigger
   makes Kalshi cancel the group's orders and refuse new ones in it. The triggers go in rounds: each round calls the groups held now that
   aren't confirmed yet, so a group the core makes during the press is triggered too, and one main no longer holds is dropped. A round that
   leaves one unconfirmed is followed by another after 1 s, doubling to 30 s. Each call is cut off at 10 s, and a throw, a timeout or
   anything but "confirmed" counts as "try again". A group already triggered (a trip) confirms again. *(KaDesk's decision 8 point 2;
   KaDesk's decision 12 point 6; Kenning's decision 39)* **The margin group** (decision 52's 142a; step 6-1) is called with them, last,
   in the app's perps subaccount (`PUT /margin/order_groups/{id}/trigger?subaccount=<n>`, then `/reset`, signed with the trading key;
   `kill-switch-groups.ts`, `order-group-calls.ts`, the key service's `marginGroupCall`), while main knows that subaccount; Kalshi's
   `not_found` or `order_group_not_found` there confirms. So is it at the start reset. A margin group that trips on its own runs a press
   as an event group does (the core's margin group keeper tells main `order-group-tripped`, again every 30 s until a press), and a
   press's end ends the trip and the keeper's hold on entries, so a missed feed `reset` can't hold them back.
3. **The core stops and sweeps.** The core's `kill` sets its stopping state, after a good `init` and even after a shutdown began (the safe
   direction). While it is set, the gateway refuses every new order, closes included, with the word `stopping` (it looks first, again
   right before the commit, and right before the send); cancels still go. The never-flip guard skips, funding moves nothing, and the group
   keepers read a `triggered` as main's own trigger, no trip. A value that isn't exactly a boolean counts as stopping. The core then sweeps
   ("As built (step 9d-ii): the sweep" below): only a sweep that began after the newest `kill` counts. When one is done, the core answers main `kill-swept` with
   the newest id; a sweep that began before that `kill` is followed by a fresh one. No order is committed while stopping, so the orders
   placed before the press are every one the sweep finds. A simulated run places nothing, so it answers at once. **Perps** (decision
   52's 143a; step 6-2a): each `kill` also asks the perps side for a sweep of the app's resting perps orders (those carrying its margin
   groups, in its subaccount, at the `kill` priority), the start-up's rounds afresh for each press; `kill-swept` goes only once both
   sweeps have ended for the newest `kill`. When the press ends, each open perps position's stop is read and set again if it is gone
   (144a).
4. **The resets.** Once every trigger is confirmed and the core's `kill-swept` names the press's id, main resets every group it holds
   (`PUT /portfolio/order_groups/{id}/reset?exchange_index=<n>`), in rounds as the triggers go, until Kalshi confirms each (a group Kalshi
   no longer has counts as confirmed).
5. **The end.** Main clears `stopping`, records `done` (the time and how many groups it reset) and tells the core `kill-over` with the id.
   The core takes `kill-over` only after a good `init`, before a shutdown, and only for the newest `kill`'s id; then it takes orders again.

`waitingFor` says what the press waits on: `triggers` while a trigger isn't confirmed, then `cancels` until the core's answer, then
`resets`. *(Why the pause, 62a: without it the sweep could catch an order placed a moment after the press, and Kalshi refuses an order sent
between a group's trigger and its reset.)*

- **A press during a press starts over** at its first step, with a new id: the earlier press's rounds are dropped, their answers ignored,
  and its `kill-over` is never sent. A call of the earlier press still in flight may land after the new press's own: a late reset leaves a
  group untriggered during the new press, which the core's refusal and the new sweep cover and the new resets end anyway; a late trigger
  after the new resets reaches the group keeper as a trip, which runs a press of its own.
- **No core, or a core that restarts.** A press with no core running waits at `cancels`. The core's stopping state starts clear at every
  core start (there is no `init` field for it), so main sends `kill` right after `init` to a core that starts while a press is under way, so
  no order can slip in first, and `kill-over` only to a core that has had the press's `kill`.
- **Nothing is saved.** A press lives in main's memory only. A quit ends it (every round, timer and call; nothing is sent after it), and
  the next start resets every group ("The order groups' file and the reset at every start" below), so a press cut short never leaves a
  group triggered.
- **Nothing waits on the owner:** no confirmation before, no re-arm after.
- **Lines** are fixed phrases with counts only, never a group ID. A listener, the logger or a send to the core that throws harms nothing.
- **Pauses don't stop it.** improvedbroccoli reads `GET /exchange/status` and shows which pause it's in. In a trading pause (every Thursday
  3:00 to 5:00 a.m. ET, and any other) Kalshi accepts cancels and decreases and refuses new orders and amends (409 `trading_is_paused`). In
  an exchange pause every order request is refused, cancels included (409 `exchange_is_paused`). In both, the kill switch's cancels,
  triggers and resets keep retrying with backoff until Kalshi accepts them, and the press stays STOPPING meanwhile. *(KaDesk's decision 15
  point 3)*

**A trip runs a press** (decision 43, 63a). An order group that trips on its own (Kalshi's contracts limit hit, seen live, or a trip the
start-up check finds) makes the core tell main `order-group-tripped`, and main runs a press's steps (source `trip`, cause `trip` or
`while-closed`): the triggers, the core's cancels, then the resets. It alarms: the press's audit row carries the cause, the alerts list
shows it, and the note after it says an order group tripped. Trading goes on once its resets are confirmed. So a group's limit caps a
runaway at its contracts per 15 s rather than stopping it. A trip that lands while a press is already under way is read as main's own
trigger: it raises no alarm of its own, and that press's resets cover the group. Details: "What a trip does" under the order group below.

**The order groups' file and the reset at every start** (decision 43, 64a; `apps/desktop/src/order-groups-file.ts`,
`order-groups-holder.ts`, `order-group-start-reset.ts`).

- **The file.** Main keeps the IDs of improvedbroccoli's order groups, each with its exchange index, in a file of their own, one per
  environment: `order-groups-<environment>.json` in the user-data folder, or `order-groups-synthetic-<environment>.json` for a simulated
  run, so a simulated run never changes what a real run reads. It holds `{"version":1,"groups":[{"id":"...","exchangeIndex":0}, ...]}`,
  oldest first, and nothing else. A group is saved there, with its index, before the core lets an order carry it, so main can trigger and
  reset every group an order of improvedbroccoli's carries.
- **It doesn't fail closed,** as the latch's file did: a read that can't be trusted gives no groups, and no groups held only weakens the
  backstop. A missing file is no groups; a file that can't be read is no groups for now (a change is then refused, so nothing it holds is
  written over, and main reads it again in the background, 1 s doubling to 30 s, merging what it finds); a damaged one loses its groups and
  is replaced at the next change. A temporary file a crash left behind adds its groups. The sweep still finds and cancels the app's orders
  by their keys; what is lost is main's trigger and reset of a group it no longer holds.
- **The holder** keeps the groups in memory: a change is made there at once, then saved, and a save that fails is tried again in the
  background (1 s, doubling to 30 s) until it lands. A group whose add isn't saved yet is never handed to a core in `init`.
- **The latch file's groups weren't carried over.** The first start after 5c-2 made new groups; the old ones stay on Kalshi, reset and
  empty, as the cut-over's first ones do.
- **Every group is reset at every start**, so a press cut short by a quit never leaves one triggered. When the core's start-up check finds
  no group tripped while improvedbroccoli was closed, it tells main `order-groups-clean`, and main resets every group it holds, re-reading
  before each reset whether a press is under way (a press's own resets cover the groups, and a reset sent before its cancels are done
  would undo its triggers); an answer that can't be read counts as one under way. A trip found at start runs a press instead, whose resets
  cover every group. Only on the app's first core run: a core restarted mid-session may have missed a trip the dead core never reported. A
  reset that isn't confirmed is tried again, 1 s then doubling to 30 s, until Kalshi confirms it, a press begins, main no longer holds the
  group, or the app quits.

**The trading lock lets a close through** (decision 43, 65a): an immediate close, the Close's close and a resend of a stored close go while
the lock is set, in event contracts as in perps; new orders, takes, amends and the Close's resting put-backs are refused ("The trading lock"
below).

**The caps' lift ends at a press** (decision 43, 66a). Every press, the owner's or a trip's, restores the caps at once (the order groups'
limits go back to 3 contracts), and a lift asked for while a press is under way is refused. [order-entry.md](order-entry.md), "The caps".

**The audit row** (decision 43, 69a). A press writes one row of the kind `latch` with the outcome `pressed`; a trip's carries the code
`trip` or `while-closed`, the owner's none. No `rearm` row is made. The `latch` / `latched` and `rearm` rows of earlier runs stay readable,
with no ledger migration.

**As built (step 9d-ii): the sweep** (`packages/core/src/kill-switch/sweep.ts`; money path step 9d-ii, KaDesk's decision 45 points 5, 6 and 8; decision 43). The
core builds it in `core-control.ts`.

- **When:** at each `kill`, once the order client, the order writer, the ledger, the order tracker and the REST client exist; a `kill`
  that comes before it is built is swept at its build. Not in a simulated run, which answers `kill-swept` at once. It ends when nothing of
  improvedbroccoli's rests (done: the core answers `kill-swept`), when the press ends (`kill-over` halts it), or at the shutdown.
- **What it cancels:** only improvedbroccoli's own orders: those Kalshi lists as resting whose `client_order_id` is a key the store holds as improvedbroccoli's (an ended row included) or whose order ID is one of the store's orders of improvedbroccoli's, those in an order group main holds, and the store's `accepted` or `cancel-asked` orders of improvedbroccoli's that the list doesn't show (Kalshi's reads lag). An order improvedbroccoli didn't place is never cancelled.
- **How:** it batch-cancels (`DELETE /portfolio/events/orders/batched`) in batches of half the write bucket (a batch cancel costs 2 tokens per order; Basic's bucket is 100 tokens a second with no burst above it, so about 50 cancels a call), each entry with its `market_ticker` (a cancel sent to the wrong shard gets a 404 although the order still rests), at the kill priority, ahead of every other write ([order-entry.md](order-entry.md), "Kalshi's order API (V2)" and "As built (step 4)", verified 2026-11-17). A batch cancel isn't atomic: every entry has its own result. A canceled entry writes `canceled`; a not-found one is checked with Get Order (canceled or executed writes that step; resting is kept; not found proves nothing); unknown, a pause and any refusal are kept for the next round. A batch refused whole for a reason about the batch itself (its size, or one odd entry: a bad request, too large, `too_many_orders_in_batch`, `invalid_parameters`, `invalid_order`, an unlisted code) is halved for the rest of the sweep, down to single cancels, and sent again at once; any other refusal (a pause, a rate limit, a missing key) waits whole for the next round. The order client gives up after 3 attempts, so the rounds are the loop. *(Phase 1; KVoo's D24 and its order-safety notes; Kenning's plan)*
- **A moved order** (fluffyfiesta's decision 29 point 1, [order-entry.md](order-entry.md), "As built (step 5)") keeps its key and order ID, so the sweep finds and cancels it as any other. A move waits behind the sweep in the write queue (an order's priority), and the stopping state withdraws it right before it is signed.
- **Done** only when Kalshi's resting list was read whole, Kalshi's portfolio has caught up past the sweep's start (2 s margin, in Kalshi's clock), none of improvedbroccoli's orders is listed, every target was cancelled or proved gone, and the store holds none of improvedbroccoli's orders as committed or unknown (the order lookup settles those, and the next round cancels them). Otherwise another round, 1 s doubling to 30 s.
- **Lines** (fixed phrases with counts only): `kill switch: sweep: <n> of improvedbroccoli's orders cancelled, <m> still to cancel or check (<k> not found on Kalshi); again in <s> s` (only when its counts change; the parenthesis only when some cancel and Get Order both answered not found), `kill switch: sweep: nothing of improvedbroccoli's rests`, and a line when the press ends before the sweep is done. The press's end halts the sweep; the next `kill` begins a fresh one.
- **The quit:** when the owner's own quit begins (main's `shutdown` message says `reason: 'user'`) while stopping with a sweep under way, the core runs the next round at once if one is only armed, and waits for it, up to 2 s, before it stops the gateway and the order writer; a session end (1.5 s), a message with no reason and a lost main don't wait, and a session end that comes during the wait ends it; if it is still sweeping then: `kill switch: the sweep was cut short by the quit; check Kalshi for resting orders`. Main's grace for the owner's quit is 7 s from this step, so the core's 4 s for the ledger's flush stays after it; a session end keeps 1.5 s. A quit doesn't press.
- **Known limits:**
  - an order whose cancel and Get Order both answer not found stays a target, tried every 30 s, so the press stays at `cancels` (STOPPING) until a round proves it gone, or a quit ends the press;
  - the sweep needs the ledger to know improvedbroccoli's orders: without it no sweep is built, so a press stays at `cancels` until a quit, and main's trigger of the order groups is the only cancel;
  - with no trading key in the core, only main's trigger cancels (the sweep and the core's cancels sign with that key; a cancels-only key is still held in the core, so the sweep works with it).
- **KaDesk's demo check of the sweep (history).** It placed two far bids through the gateway, checked both rested, and had the owner press the kill switch; once latched, it waited for the sweep to end and then for neither bid to rest on Kalshi and both to be canceled in the store. Main's trigger of the order group cancels the bids too, and races the sweep: either winning is right. Kenning's copy was deleted in the demo cut (Kenning's decision 28); the production checks the cut-over needs are written later (Kenning's decisions 25 and 26).

**As built (step 3): the hotkey and the tray** (main's hotkey is `apps/desktop/src/hotkey.ts` and its tray is `apps/desktop/src/tray.ts`). *(Phase 1, money path step 3; KaDesk's decision 21 points 4 and 5, and KaDesk's decision 12 point 6; decision 43, 67a)*

- **The hotkey.** Main registers Ctrl+Alt+Shift+J as a global shortcut once the kill switch is built. It works without any improvedbroccoli window having the focus, and calls the kill switch's press with the source "hotkey". The key is fixed at the default until the settings panel exists. The owner will be able to remap it but never turn it off (KaDesk's decision 21 point 4).
  - **If another program holds the key,** the registration fails. improvedbroccoli tries again every 60 s, and the tray and the button still work. The app warns in three places: a log line; the tray's tooltip and menu ("Hotkey Ctrl+Alt+Shift+J unavailable: another program holds it"); and an amber line on the page, in the bar beside the KILL SWITCH button: "The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray." Holding the keys down is one press however long they are held: a press counts only after a second with no key event, so a key held down can't send a burst of presses. The first press always goes through at once. (Electron repeats the shortcut while the keys are held, seen on the owner's machine on 2026-11-17; the second covers Windows' delay before a held key repeats.)
  - **The hotkey is released at quit.**
- **The tray.** A red tray icon.
  - **The tooltip** names improvedbroccoli and PRODUCTION ("SIMULATED " before the environment in a simulated run), says when a press is under way, and adds " · HOTKEY UNAVAILABLE" when it is.
  - **The menu,** top to bottom:
    1. "Kill switch: cancel everything now", which presses the kill switch with the source "tray";
    2. the kill switch's state, a line that can't be clicked;
    3. the hotkey line;
    4. "Show improvedbroccoli";
    5. "Quit improvedbroccoli".
  - **A left click** shows improvedbroccoli.
  - **The tray is removed at quit.**
  - **The tray keeps itself right.** It builds its menu before it changes anything, and an update that fails is tried again every 5 s until it lands. A tray that couldn't be made is tried again every 60 s. Windows 11 puts a new tray icon among the hidden icons: pin it (Settings, Personalization, Taskbar, Other system tray icons) so it is one click away.
- **Main** builds the hotkey and the tray right after the kill switch; a failure to build either is logged and doesn't stop the start. The kill switch state main answers and broadcasts carries the hotkey's status (`hotkey`), which the page and the tray both show. At quit, the hotkey and the tray go before the kill switch stops ([desktop.md](desktop.md), "Shutting down"). A start that fails releases the hotkey, removes the tray and stops the kill switch before it exits, as a quit does.
- **Who may ask.** Main believes only the main window's page (the main frame, at the app's origin) and answers anything else with null or false. The page's bridge is `window.improvedbroccoli.killSwitch`, with `state`, `onState` and `press`, and main broadcasts the state on `improvedbroccoli:kill-switch-state` ([desktop.md](desktop.md), "Windows and pages").
- **The page.** A press that main refuses says: "Main didn't accept the kill switch. Use the tray or the hotkey Ctrl+Alt+Shift+J." While the hotkey is unavailable it says "Use the tray." only.

**As built (step 8a): the trigger and the reset.** *(Phase 1, money path step 8a; KaDesk's decision 30 points 1 and 5)*

- **The calls.** Main's `apps/desktop/src/order-group-calls.ts` gives the kill switch its trigger and its reset. Each signs `PUT /portfolio/order_groups/{id}/trigger?exchange_index=<n>` or `PUT /portfolio/order_groups/{id}/reset?exchange_index=<n>` with the trading key, through the key service's `orderGroupCall(action, id, exchangeIndex)` (`apps/desktop/src/key-service.ts`; Kenning's decision 39). The index is the one main saved with the group: the calls look it up first (the order groups holder's `groupIndex`), and a group with no saved index, or one that can't be looked up, counts as "try again" with no call sent, never as confirmed. An index that isn't a whole number from 0 to 1000 is `failed` with nothing sent. The query is sent but never signed: Kalshi signs the path without its query, and `signed-request.ts` refuses a path that carries a `?` or a `#`, so a query comes only through its own field. That decrypts the trading key for the one call and drops it when the call ends. Main signs nothing else with the trading key ([desktop.md](desktop.md), "Keys").
  - **The key service is looked up at each call.** It's built after the kill switch, so a call made before then counts as "try again".
  - **The key is always tried.** Each call loads the trading key from its file, whatever the service's cached list of keys says, so a list that couldn't be read at start doesn't stop the trigger. From step 9c-i each call is signed with Kalshi's time, the PC's clock plus the offset the core last measured, so a PC clock far off doesn't get the trigger refused ([order-entry.md](order-entry.md), "As built (step 9c-i)"). A group ID must be letters, digits, `_` and `-` (Kalshi's are UUID-like), so no ID can reach another route.
  - **A trigger is main's own call** and isn't in the core's write queue, so it never waits behind orders. It shares the account's write bucket with the core, though: a 429 counts as "try again". Kalshi's docs give no token cost for these calls (unverified; the default is 10).
- **What counts as confirmed.** Kalshi's 200, and its 404 with the code `order_group_not_found`: a group Kalshi no longer has holds no order and takes none (the call named the group's saved index, so Kalshi has no such group there, Kenning's decision 39). Any other 404 (another subaccount's group, a route Kalshi lacks) and anything else counts as "try again": a refusal, no trading key, an error, or a call aborted by the 10 s timeout or by the quit. **A trigger and a reset are sent with an empty JSON body** (`{}`, with `Content-Type: application/json`): Kalshi refused both when they were sent with no body (400 `invalid_content_type`, KaDesk's demo check's second run, 2026-11-18), though its docs mark the body optional. **KaDesk's third run (2026-11-18) settled what main counts:**
  - a second trigger of a triggered group answers 200;
  - a reset of a group that isn't triggered answers 200;
  - a trigger and a reset of a deleted group answer 404 `order_group_not_found`.

  All of these count as confirmed, as built.
- **Main's trigger and reset are recorded** (KaDesk's decision 65 point 2, amending KaDesk's decision 49 point 3; `apps/desktop/src/main-raw-recorder.ts`). Each call is written, after it has returned or failed, as a `rest` line in main's own daily file, `<data>/<environment>/raw/YYYY-MM-DD.main.jsonl`, with a `start` line when main first writes in a run and a `stop` line at a clean shutdown ([raw-feed.md](raw-feed.md), "Where" and "The format"). The line holds the method, the path and query, the status (0 when no answer came), the time it took, the body as sent (`{}`), the answer's text as received and, when no answer came, `network` or `aborted`; never a request header. **It never holds the kill switch back:** the key service hands the call's fetch through the recorder's wrapper, which gives the caller the answer (or the error) it would have had and only then queues the line; nothing waits for the write and nothing in it can throw into the trigger, a write that fails, hangs or finds its queue full loses the line quietly (one fixed log line at most), and the audit log still holds the press. Nothing is written in a simulated run or when main has no data folder. The answers hold account data, so they stay in that file and never reach a log. It also keeps one write in flight at most: after a write has timed out, the file system is not called again until that write has settled, so a hung file can never hold the threads the kill switch's own key read shares; the lines that come meanwhile are dropped, counted, and written as a `dropped` gap before the next line or the `stop`. The `stop` line is written after the core has confirmed its shutdown (also when the shutdown failed), and the stop waits at most 2 seconds (up to a second for the line in flight, then up to a second for its own write). A call that returns after the stop line is not recorded (the press's loops retry until the exit).
- **In production the groups exist once improvedbroccoli holds its keys.** The core makes one group for each index once it holds the trading key and the account; before the cut-over made improvedbroccoli's keys (Kenning's decision 8, step 4) there was none, so nothing was triggered or reset.

**Which orders it cancels.**

- **Only improvedbroccoli's own.** It never cancels an order improvedbroccoli didn't place, and it never uses Kalshi's account-wide cancel-all. The group's trigger reaches only the orders in that group. *(KVoo's D24; KaDesk's decision 8 point 2)*
- **A subaccount-scoped cancel-all** (`DELETE /portfolio/events/orders` with `subaccount`) may replace the sweep once improvedbroccoli trades in its own subaccount (phase 2 in KaDesk's plan, after its setup step, which Kenning left behind). It reaches only the orders in that subaccount, which are improvedbroccoli's while nothing else trades there. The account-wide form stays banned. *(KaDesk's decision 8 point 2; Kenning's plan)*

**What it doesn't do.** It doesn't clear the lock, and it isn't the same as the cancel keys, which cancel the owner's own last order, or the orders in a market or an event, without stopping anything. The kill switch is the only way to cancel everything at once. *(KVoo's D24 and KaDesk's D48 point 10; the cancel keys are phase 2, with the keyboard keys)*

**History: the latch, steps 1 to 8b-ii** (KaDesk's decisions 8, 12, 15, 21, 30 to 33; removed by decisions 41 and 43). A press latched improvedbroccoli: main saved the latch first, in `latch-<environment>.json` with a "trigger pending" flag and the live groups, behind fallback markers (`.latched`, `.latched2`) so a failed save still read latched, and a missing, damaged or unreadable file read latched (the owner's decision of 2026-11-17), so a fresh install started latched. The core refused every order while latched, and the sweep ran until the owner re-armed. The re-arm took a native confirmation ("Re-arm trading in PRODUCTION?"), Kalshi's list showing none of improvedbroccoli's orders resting (the core's `rest-check`, step 8b-ii), the reset of every group, and only then cleared the latch; a trip latched improvedbroccoli as a press did. The code was `latch.ts`, `latch-holder.ts`, `latch-node-io.ts`, `kill-switch-rest-check.ts` and the core's `gateway/latch-state.ts` and `kill-switch/rest-check.ts`.

## The order group, Kalshi's backstop

Every order except an immediate close (a take included, Kenning's decision 46) carries the `order_group_id` of a Kalshi order group with a `contracts_limit`. When the contracts filled in a rolling 15-second window exceed the limit, Kalshi's docs say, it cancels the group's orders and refuses new ones in it until it's reset. This stops a burst of fills even if improvedbroccoli hangs. In KaDesk's demo it didn't stop a burst of immediate-or-cancel fills ("The trip in demo", below). *(Phase 1; KaDesk's decisions 5 and 8; KVoo's D24 had no group, so this is new in KaDesk)*

**What it is not.** It's a burst backstop, not a position cap and not a dead-man switch. If the core hangs, resting orders that don't fill stay until cancelled. The gateway's caps stay primary ([order-entry.md](order-entry.md)). *(Plan.md, "The money path")*

- **One group per exchange index: 0, 2 and 3** (Kenning's decisions 6 and 39), each at **3 contracts**, made when the core starts (the limit below is each group's own, Kenning's decision 18). Index 1 holds Kalshi's combos, which improvedbroccoli doesn't trade. The core keeps one slot for each index (`group-keepers.ts`, each a `group-keeper.ts`): its own group, trip, limit and retries, so one slot's trouble stops none of the others. A slot's group is saved by main, with its index, before any order carries it. A resting order carries the group of its market's index ([order-entry.md](order-entry.md), "As built (Kenning's decision 39)"). What the kill switch, the lift and the start check do with the groups is below.
- **The limit is 3 contracts** in any 15 s, from phase 2's start (KaDesk's decision 63, the review KaDesk's decision 8 point 5 set; phase 1's was 2,
  set after a demo probe at a limit of 1, KaDesk's decision 5). At 3, a fast move that fills every order the caps allow (at most 3 one-contract
  orders resting) doesn't trip it, and any fill past the caps does. Whether Kalshi trips on reaching the limit or only on passing it
  isn't proven ("The trip in demo", below). The limit is looked at again whenever the caps change.
  - **At start** each keeper sets its held group to exactly 3: one still at 2 (made before KaDesk's decision 63) is raised, one above it, unreadable
    or whose read failed is set to 3, and one at 3 is left alone (a read refused for want of a read key waits for the keys). A raise that fails leaves the group at its lower limit and is tried again.
  - **While the caps are lifted** (step 13b, KaDesk's decision 59 point 6) it is 100 contracts in any 15 s: every keeper raises its held group's
    limit (each call naming the group's index), makes a new one at it, and sets it back to 3 when the caps hold again, retrying either until it lands. A press of the kill switch
    ends the lift (decision 43, 66a), and nothing changes the limit while a press runs or a group is tripped; a press's end brings it to the one in force. Details:
    [order-entry.md](order-entry.md), "The caps", "As built (step 13b)".
- **The limit counts only fills of the group's own orders.** An immediate close carries no group, so closing a position can't trip it, however quickly it follows a fill. A resting close in the group (take-profits, phase 2) can. **So can a far-side take** (Kenning's decision 46): an immediate-or-cancel order that is reduce-only against a held position is not an immediate close. It carries the market's group and counts toward its limit, so it can trip it. The take is never resent. Whether Kalshi counts an immediate-or-cancel fill toward the limit is unverified ([kalshi-facts.md](kalshi-facts.md), "Order groups"). *(KaDesk's decision 12 point 2; take-profits are phase 2; Kenning's decision 46)*
- **A group belongs to one subaccount and one exchange shard,** so moving to the subaccount means a new group. Main's list of live groups follows. *(Plan.md)*
  - **Found at the gate's first run (KaDesk's decision 53), history:** KaDesk's one group was on exchange index 0, and about a quarter of production's markets are on index 2 or 3; an order there was refused `404 order_group_not_found`, and the keeper took that for the group gone and made another per Send. KaDesk then refused such an order in its gateway (`other-exchange-index`) and let an order's `order_group_not_found` remake the group at most once a minute.
  - **What improvedbroccoli does now (Kenning's decision 39):** a group on each of indexes 0, 2 and 3, and a resting order carries the group of its market's index; `other-exchange-index` is gone. An order's own `order_group_not_found` still remakes that index's group at most once a minute, on every index, since the order went to its market's own shard.
  - **Every group call names the group's index:** the create takes `exchange_index` in its body; the trigger, the reset, the limit change and the delete take it in the query (`?exchange_index=<n>`). A call that names none reaches index 0, where a group on another index answers "not found".
  - **A "not found" confirms a trigger or a reset only on the group's saved index.** Main's saved index is what the call names, so Kalshi's 404 `order_group_not_found` then means the group is gone there.
  - **A group on any index that Kalshi's read can't find is replaced, as on index 0** (Kenning's decision 39's amendment). Until the cut-over's production check of 2026-11-23, a group on index 2 or 3 that the read couldn't find was kept, never replaced, because the get takes no index and Kalshi's docs don't say which shard it reads; the check showed that the get finds a group on index 2 and 3 ([kalshi-facts.md](kalshi-facts.md), "A get with no index finds a group on index 2 or 3", [production]), so a not-found answer is taken as the group gone on every index: the start's check, and an order's `not_found` once the keeper's own read confirms it (at most once a minute), make another group on the slot's index, and the old one leaves main's list once the new one is saved. A read that finds a group and says it is on another index replaces it too, on every index, with the old one kept in main's list.
- **An order group must exist and not be tripped before any order is sent, except an immediate close.** *(Phase 1; KaDesk's decision 12 point 2; KaDesk's decision 21 point 8)* A take, far-side or not, is not an immediate close: it needs the group (`no-order-group` when there is none) and carries it (Kenning's decision 46; [order-entry.md](order-entry.md), "As built (the take order)"). From step 9e-i, the gateway sends an immediate close with no group and refuses it while the keeper knows of a trip (`group-tripped`); the keeper's trip holds until the press it ran ends ([order-entry.md](order-entry.md), "As built (step 9e-i)").
- **The `order_group_updates` channel** tells the core when a group has fired. *(Plan.md)*
  - **As built (step 5).** The private feed ([market-data.md](market-data.md), "The private channels") subscribes it, account-wide (the channel ignores markets), and parses its messages: `event_type` (`created`, `triggered`, `reset`, `deleted` or `limit_updated`), `order_group_id`, `contracts_limit_fp` and `ts_ms`. It logs each as `private feed: an order group update (<event>)`, with no group ID, and offers it as an event. Nothing acts on it yet: the core's trip handling and the order group's calls are step 8. This is the one private channel with a `seq`, so the feed checks it: a gap is delivered, logged, recorded in the raw file and signalled; a repeated `seq` is dropped and counted; a step back is dropped, counted and signalled as missed. A gap, a step back, any other missed signal or a stream start (Kalshi replays nothing) means a `triggered` may have been missed. A read can't show it (KaDesk's step 8a demo check: a reset group reads as a tripped one), so the core changes nothing then: if the group did trip, the next order in it is refused with `exceeded_order_group_contracts_limit`, and that refusal is the trip (KaDesk's decision 31, amending KaDesk's decision 30 point 3 and KaDesk's plan's read again over REST). The user host can't carry this channel (it serves `fill` and `user_orders` only), which is one reason the feed uses the main host. *(KaDesk's decision 21 point 8)*
- **What a trip does** (decision 43, 63a). It runs a press of the kill switch: nothing new is sent, closes included, while the press's cancels and resets run, and trading goes on once Kalshi has confirmed the resets. It alarms (the alerts list, the note after the press, the audit row's code). So a group's limit caps a runaway at its contracts per 15 s rather than stopping it. The core holds closes back too because Kalshi's docs don't say whether a tripped group blocks closing orders. *(Plan.md; KaDesk's decision 12 point 2; decisions 41 and 43; until decision 41 a trip latched improvedbroccoli until the owner's re-arm, KaDesk's decision 15 point 1)*
- **KaDesk's demo probes (history).** Before production, KaDesk's demo was to settle two things the docs leave open. First, whether the limit trips when the filled contracts reach it or only when they exceed it (the docs say both; still unverified, [open-items.md](open-items.md)). Second, whether demo supports order groups at all (Kalshi's docs don't say, checked 2026-11-17): it does (KaDesk's run of 2026-11-18, below). improvedbroccoli has no demo; its trigger is exercised as "Production only" says. *(KaDesk's decisions 3, 5 and 15 point 1; Kenning's plan)*
  - **As built (step 8a): the calls.** The core's order client (`packages/core/src/kalshi/orders.ts`) has Kalshi's order-group calls, on the primary account:
    - create (`POST /portfolio/order_groups/create` with `contracts_limit`; the client takes 0.01-contract units, whole contracts only), get, list, trigger, reset and delete;
    - **since Kenning's decision 39 the calls name the group's exchange index:** the create's body has `exchange_index`; the limit change, the trigger, the reset and the delete send `?exchange_index=<n>` (the query isn't signed). An index that isn't a whole number from 0 to 1000 is refused locally (`bad-request`), nothing sent. The get and the list take no index (Kalshi's reads don't), and the client reads an `exchange_index` from the answer when it is a valid index;
    - the reads ask for `subaccount=0`, since without it Kalshi reads every subaccount while its writes default to the primary;
    - since step 12b (KaDesk's decision 57), the create names the trading account (and, until Kenning's decision 39, always `exchange_index: 0`), and the reads name the trading account
      (0 when there is none); making a group with no trading account is refused (`no-subaccount`), the writes name none;
    - the writes signed with the trading key, the get and the list with the read key (the trade-only trading key can't read groups: Kalshi answered 403 in KaDesk's demo check's first run), so the reads also go in production, as improvedbroccoli's other reads do;
    - each sent through the write queue: a trigger at the kill switch's priority, a get, a list and a delete at a cancel's, a create and a reset at an order's;
    - each logged with Kalshi's own error code too when it's a plain lowercase word improvedbroccoli's list doesn't know, never its message;
    - the reads, the trigger, the reset and the delete retried as a cancel is, and any 4xx after a lost attempt read as unknown; a create retried only after a 429, since a second attempt could make a second group;
    - a 404 carries its code, and only `order_group_not_found` means Kalshi has no such group;
    - an account with no group reads as an empty list, and a group with no order as an empty one.

    The trigger, the reset and the delete sit apart from the calls the trading code gets (`OrderGroupAdmin`), so the gateway and reconciliation can't undo the backstop. Only KaDesk's demo check took them. Kalshi's group reads give no triggered state (verified 2026-11-18): a get gives `is_auto_cancel_enabled`, the group's order IDs and `contracts_limit_fp`. *(KaDesk's decision 30 point 1)*
  - **KaDesk's step 8a demo check of the order-group calls (history; Kenning's copy was deleted by Kenning's decision 28).** KaDesk ran it once in a development run in demo, with a market ticker.
    - **What it does.**
      1. It creates a group at a limit of 1, reads it and lists the groups.
      2. It places one far post-only bid in the group, reads the group, triggers it, and checks that the bid was cancelled. It reads the group again and triggers it a second time.
      3. It tries a bid in the triggered group. That bid is expected to be refused with `exceeded_order_group_contracts_limit`, the code KaDesk's decision 30 point 3 counts as a trip.
      4. It resets the group, reads it, and resets it again.
      5. It places a third bid, cancels it and checks that it's gone.
      6. It deletes the group, then reads, triggers and resets it once deleted.
    - **What it reports.** It logs what each read shows and what Kalshi answers at each step. That settles whether demo supports groups, what a read shows after a trigger, and the answers main relies on (a second trigger, a reset of a group not triggered, a 404 once deleted).
    - **Its safeguards.** Every bid it places is cancelled and checked gone. A bid whose create stays unknown, or whose cancel fails, is cleared by triggering the group before it's deleted. When the trigger doesn't prove the first bid cancelled, it places no more. It said "done" only when every expectation held.
    - **What it leaves out.** Whether the limit trips on reaching it or only on passing it needs a fill. That probe came with KaDesk's step 9 demo check, when KaDesk could close the position: step 9b-i's ("The trip in demo", below). *(KaDesk's decision 30 point 1)*
    - **Its first run (2026-11-18)** was given an event's ticker, not a market's, so its first bid was refused (404 `not_found`) and it stopped. It still showed three things:
      - demo supports order groups: a create, a delete, and the private feed's `deleted` update;
      - Kalshi refuses a group read signed with the trade-only trading key (403), so the reads now use the read key;
      - a trigger and a reset of a deleted group were refused with a 400 whose code Kenning's list didn't know, so the client now logs Kalshi's own code.
    - **Its second run (2026-11-18)**, on a market:
      - the reads worked with the read key (a new group read as auto-cancel off, no orders and a limit of 1; with the bid, as holding it);
      - the bid went into the group;
      - Kalshi refused the trigger, and the reset of the deleted group, with 400 `invalid_content_type`, since they were sent with no body. They now carry `{}`.
      - The check stopped once the trigger failed: it cancelled the bid, proved it gone, and deleted the group.
      - A read right after the delete still returned the group, though the private feed had reported it deleted: step 8b mustn't trust a read just after a delete.

    - **Its third run (2026-11-18)** said done. Every expectation held, and it settled what Kalshi does in demo:
      - **A trigger cancels the group's resting orders** (200; the private feed reports `triggered`, then the bid's `canceled`).
      - **A triggered group refuses a new order** with 400 `exceeded_order_group_contracts_limit`.
      - **A second trigger answers 200,** and the feed reports `triggered` again.
      - **A reset answers 200** (the feed reports `reset`), and so does a reset of a group that isn't triggered. A reset group takes orders again.
      - **A trigger and a reset of a deleted group answer 404 `order_group_not_found`.**
      - **A read can't tell a tripped group from one reset since.** `is_auto_cancel_enabled` was off on the new group, on after the trigger, and still on after the reset.
      - **A read just after the delete returned the group's first state.**

      So KaDesk's decision 30 point 3's third source, a read after a missed message, can't show a trip. KaDesk's decision 31 drops it: the core learns of a trip from the feed's `triggered` and from a refused order.
  - **As built (step 8b-i): the core's group** (`packages/core/src/order-group/group-keeper.ts`; KaDesk's decisions 30 point 2, 31 and 32).
    - **One group per index and environment, kept across runs** (Kenning's decision 39; KaDesk had one per environment). Main hands the core, in `init`, the groups its order groups file is known to hold, with each one's index (`groupIndexes`): a group whose save hasn't succeeded yet isn't handed over. The core splits them by index, and each slot uses its newest. A slot makes one, at KaDesk's decision 63's limit of 3 contracts (KaDesk's decision 5's 2 before it), only when main holds none for its index. A held group whose index is missing or invalid in a present map, or has no slot, goes to no slot and is logged: it stays in main's list, still triggered, reset and swept. With no `groupIndexes` at all every held group counts as index 0.
    - **Checked once at start, per group.** Each slot reads its held group once, with the read key, when that key is there. If Kalshi answers `order_group_not_found` (it was deleted while improvedbroccoli was closed, say) for a group on any index (the read was shown on 2026-11-23 to find groups on index 2 and 3; Kenning's decision 39's amendment), the keeper replaces it, as it does a plain `not_found`, the trading account's answer for a group of another account. A group the read finds on another index than its slot's is replaced by one on the slot's index. Any other answer leaves it in use, and an order refused with `order_group_not_found` still replaces it, at most once a minute (KaDesk's decision 53 point 2), on every index. The read is never used to learn of a trip (KaDesk's decision 31).
    - **Saved before any order carries it.** A group the core makes goes to main (`order-group`, with its `exchangeIndex`), which saves its ID and index in the order groups file and answers `order-group-saved`. Until then, no order may carry it. The core repeats the report every 30 s until it's saved, so main can always trigger every group an order carries.
    - **Retries.** A make Kalshi refuses, or whose outcome is unknown, is tried again after 30 s, doubling up to 10 minutes. One refused before it was sent (no trading key, a simulated run) waits for the keys to change. A change of the keys also cuts a wait short. So in production no group is made before the cut-over makes improvedbroccoli's keys (Kenning's decision 8, step 4); after it, one is made at every start that holds none.
    - **A trip** (KaDesk's decision 31) is the private feed's `triggered` for the group while no press is under way, or an order in it refused with `exceeded_order_group_contracts_limit`.
      - The core then holds the group back from orders (any group's trip holds back every order, closes included), and tells main (`order-group-tripped`), again while no press is under way.
      - Main runs a press of the kill switch (source `trip`; decision 43, 63a): it triggers every group, the core cancels, and main resets every group.
      - While a press is under way (the core's stopping state), a `triggered` is main's own trigger and no trip.
      - The press's end (`kill-over`, after main has reset the groups) ends the trip.
    - **The group gone.** When the feed reports it `deleted`, or an order is refused with `order_group_not_found` (at most once a minute from an order's refusal, KaDesk's decision 53 point 2), the core makes another. It reports the new one with the list of every group it reported and has replaced since main last confirmed a save, since main may have saved one whose answer is still on its way. Main drops those once the new one is saved, never before.
    - **Known edges, all on the safe side:**
      - An order groups file that can't be read at start gives the core no group, so it makes one. Main then holds two once the file reads again. Both are triggered and reset, and an older one Kalshi no longer has answers 404, which counts as confirmed.
      - A make whose outcome is unknown may leave an empty group on Kalshi, outside main's list. It holds no order.
      - A `triggered` that reaches the core while no press is under way is a trip even when it's the echo of main's own trigger: one that beats the `kill` message, or a press's late trigger landing after its resets. It runs another press, which ends by itself.
    - **A trip while improvedbroccoli was closed** (Kenning's decision 62). Kalshi trips a group whatever improvedbroccoli is doing, but a trip while it is closed
      sends nothing to hear, and a read can't show it. So at the run's first fill catch-up round (`order-group/closed-trips.ts`) the
      fills improvedbroccoli hadn't heard of from before the run began are looked at: its own grouped orders' fills (an immediate close and an
      order placed elsewhere don't count; one the ledger doesn't know does) totalling 3 contracts or more within 15 s on a shard may
      have tripped that shard's group (the 15 s edge counts; only shards 0, 2 and 3, where improvedbroccoli keeps groups). The keeper then trips as
      for a live trip, telling main `why: 'while-closed'`; main runs a press (cause `while-closed`), and the note after it says fills while improvedbroccoli was closed may have tripped a group. The snapshot
      of the fills already held is taken at the first round that finds the ledger ready, before it records anything; a ledger that can't
      be read leaves the groups as they are. Known edges: the run's start is the PC's clock until Kalshi's offset is measured, and a fill
      between the start and the private feed's subscription counts as one from before the run (the safe side).
    - **The start-up reset** (Kenning's decision 62). When the check finds nothing and no group is tripped, the core tells
      main `order-groups-clean`, and main resets the groups it holds unless a press is under way (`order-group-start-reset.ts`), re-checking
      that before each group's reset, and only on the app's first core run (a core restarted mid-session may have missed a trip the dead
      core never reported). *Production check, 2026-11-25 (`d6ccccb`):* after a re-arm and a restart with nothing resting, the check found
      nothing that could have tripped a group, main confirmed three start-up resets (15:02:11), and G0, G2 and G3 went green.
    - **The core never triggers, resets or deletes its group.** Those are main's (KaDesk's decision 30 point 5): a press's triggers and resets,
      and since Kenning's decision 62 the start-up reset after a clean check (at every start, decision 43, 64a).
  - **What waits.**
    - **Every order but an immediate close carrying the group** is built (step 9a): the gateway carries the group on each order, and a refusal that names it goes to the keeper ([order-entry.md](order-entry.md), "The send"). A take carries it too, far-side takes included, and counts toward the limit; if Kalshi refuses the group on an immediate-or-cancel order, the take goes with no group, as the Close (Kenning's decision 46's amendment).
- **The trip in demo (KaDesk's check; history)** (step 9b-i's check, the owner's run of 2026-11-19). In the check's own group at a limit of 2, four orders filled 1 contract each, immediate-or-cancel, three of them within 15 s by Kalshi's own times. The feed sent no `triggered`, and the fourth order wasn't refused. So in demo the limit didn't stop a burst of taker fills, against Kalshi's docs ("If the rolling total exceeds the limit, the group is triggered"). Whether it counts fills of resting orders, and whether production behaves as demo does, is unverified. Meanwhile the caps bound a burst: 1 contract an order, 3 in a market and in an event, 3 open orders and $10 a day (then; $30 in production since KaDesk's decision 54, $100 in demo since KaDesk's decision 42; [order-entry.md](order-entry.md), "The caps"). KaDesk's decision 37 point 1: the group stays on every order but an immediate close, and a trip still latched KaDesk (here it runs a press, decision 43, 63a), but phase 1 doesn't count on it; the owner asks Kalshi's support whether the limit counts immediate-or-cancel fills and whether demo enforces it, and the answer is recorded before the gate.
- **The limit is looked at again at phase 2's start,** from KaDesk's demo probe and phase 1's trading, since by Kalshi's docs a limit of 2 trips on a third contract filled in the group within 15 seconds, a resting close included. Changing it is the owner's decision *(done: 3 contracts, KaDesk's decision 63)*. *(Phase 2's start; KaDesk's decision 8 point 5)*
- **The gate can't trip it.** At phase 1's gate the 1-contract fill is closed more than 15 seconds later, by an immediate close that carries no group. *(Plan.md, "Phases")*

## The trading lock

The owner sets the lock to stop new orders without the kill switch's cancels. *(Phase 1; KVoo's D50 point 3)*

- **It blocks every new order but a close** (decision 43, 65a, in event contracts as in perps; decision 41's 56a): an immediate close, the Close's close and a resend of a stored close go; new orders, takes, amends and the Close's resting put-backs are refused. With no latch, the lock is what the owner sets to stop trading for a while, and a position must still be closable under it. *(Decisions 41 and 43; until then KVoo's D50 point 3 and KaDesk's decision 12 point 2 held the lock to closes too)*
- **Cancels still go through.** Orders resting stay where they are.
- **It survives a restart.** Main saves it in its own file and sends it to the core.
- **The owner unlocks it** to trade.
- **It shows as LOCKED** in the status markers, in a chip of its own (Kenning's decision 50).

**As built (step 9c-iii, second part; KaDesk's decision 43 point 4).**
- **Main keeps it** in a file of its own, one per environment (a simulated run has its own): `trading-lock-<environment>.json`, written to a temporary file and renamed over the old one (`apps/desktop/src/trading-lock.ts`, with the file pieces in `state-file.ts`). A missing file (never locked) reads unlocked, with a line; a file that can't be read, or isn't a saved lock, reads locked, with a line. A leftover temporary file is read too, and the stricter wins.
- **Locking is at once; unlocking waits for the save.** A click on the TRADING widget locks in memory at once and tells the core, then saves, trying again (1 s, doubling to 30 s) until saved, with SAVING shown meanwhile. A click on LOCKED asks the page's confirmation ("Unlock trading in PRODUCTION?", Cancel first and the answer to Escape), then main unlocks only once "unlocked" is saved: a save that fails leaves it locked, is audited as refused, and the status line says so (`apps/desktop/src/trading-lock-holder.ts`, `trading-lock-ipc.ts`). Main takes the request only from the main window's page, and refuses an unlock once a quit has begun (Kenning's decision 55).
- **At quit, a lock not yet saved is written** synchronously to the temporary file, which the next start reads (the stricter wins): a lock never reads unlocked at the next start because its save was still being retried.
- **The core counts it as set until main has told it otherwise** (fail closed), and so does a value that isn't a boolean: the gateway refuses `locked` right after the stopping state and the error alarm, again right before the commit, and right before the create is signed; each of the three lets an immediate close through (`kind` `close`, a resend of a stored close included; decision 43, 65a). Main sends it after every core start and whenever locked or unlocked changes. Cancels still go.
- **Where it shows and is set:** the page's status line, in a widget of its own (UNLOCKED or LOCKED, not TRADING, which is the keys chip's word; LOCK STATUS UNKNOWN when the page can't get it from main, and then it can't be clicked), which sets and clears it (Kenning's decision 55). The tray no longer shows or sets it, so while the page hangs the lock waits for it; the kill switch stays in the tray and on the hotkey.
- **The widgets' production check passed on 2026-11-24** (Kenning's decision 55; the owner's approval, no order, $0): in production the owner
  used each widget once, each risky direction cancelled once first. Main logged, 23:21:52 to 23:22:06, production orders on (after the
  confirmation), the trading lock locked, the caps lifted (all three order groups raised to 100 contracts, Kalshi confirming), the lock
  unlocked (after the confirmation), production orders off and the caps restored (the groups back to 3), with no refusal or failure; the
  Cancels left no line, as a page Cancel never reaches main. The tray showed only the kill switch, the latch's state, the hotkey, Show and Quit.

## The status markers

Every window shows the status markers all the time. They're display only: the core decides what's allowed, and nothing trusts a marker or the file behind it. *(Phase 1; KVoo's D23 and KaDesk's D38, restated)*

**Keys are production's.** improvedbroccoli holds a read key and a trading key, both for production (KaDesk's demo keys worked only against demo). Production reads use the production read key. A key setup makes both keys, the read key and the trading key, the money key with `write::trade` and `write::transfer` (Kenning's D42 point 1; [desktop.md](desktop.md), "Keys"; Kenning's decision 38 removed the constant that once held it to the read key alone). *(Phase 1; KaDesk's decisions 3, 7 point 3, 12 point 4 and 20)*

**The capability marker** says what the keys held for the current environment allow, shown after "KEYS: " (KEYS: TRADING), so its word is never read as the trading lock's (the owner's choice, 2026-11-24):

| Keys present (current environment) | Marker |
| --- | --- |
| No keys | PUBLIC DATA ONLY |
| The read key only | READ-ONLY |
| The read key and the trading key | TRADING |
| The read key and a trading key held for cancels only (its saved access goes beyond the trading list, or its fingerprint doesn't match) | READ-ONLY |
| A trading key without a read key | Not allowed, shown as PUBLIC DATA ONLY |
| Keys saved but unreadable (secure storage unavailable, a file missing) | KEYS UNAVAILABLE |
| The page can't get the key status from main, or the status it has is for the other environment | KEY STATUS UNKNOWN |

The read key signs every read and the authenticated feed. The trading key signs order and order-group writes and, as the money key, the funding step's transfers (Kenning's D42 point 1), and is used only by the gateway, main's trigger and the funding step's mover. **The trading key reaches the core,** held in memory, over the `keys` message, since the gateway that signs orders is in the core. **Built in KaDesk's step 4 (history):** in demo, main loaded the trading key and sent it to the core in the `keys` message beside the read key, then dropped it; in production, main never loaded it until the gate; the core held both keys as signers, in memory only. *(KaDesk's decision 21 points 1 and 8)* **From step 11b** main loads the production trading key for the core and the core takes it (KaDesk's decision 51 point 5); Kenning removed the constant that held this back until the gate (Kenning's decision 38). The one exception to "never loads it" is older: the kill switch's trigger and reset of an order group load the trading key whenever a group exists, whatever scopes it lists, so main's trigger cancels what rests in the groups main holds. The core's sweep and its cancels need the trading key in the core: a key whose stored scopes aren't the trading list, or whose fingerprint doesn't match, is handed over for cancels only (`cancelsOnly`, the owner's decision of 2026-11-23; [desktop.md](desktop.md), "Keys"), which the core still holds, so they keep working while the gateway refuses every new order. improvedbroccoli's trading key holds `write::transfer` from the shard-funding rotation on (Kenning's D42 point 1, replacing KaDesk's decisions 5 and 10: the key is the money key, and only the funding step's mover calls the transfer), which is why KVoo's TRADING (NO TRANSFERS) state doesn't exist here; a trade-only key from before the rotation still trades, with funding off (`canMove` false, [desktop.md](desktop.md), "Keys"). *(Phase 1; KVoo's D23 with KaDesk's decision 5's trade-only key replacing its trade-and-transfer key; the other states as KVoo's architecture lists them)*

**The extra markers:**

- **The keys' chip says whether orders go.** A window shows the capability of the keys it holds (KEYS: TRADING with both keys), and a simulated run says SIMULATED KALSHI: with no production-orders switch (decision 41), a production run holding KEYS: TRADING sends live orders, and no marker may suggest that a run that can't trade can. *(Phase 1; KaDesk's decision 21 point 6; decisions 41 and 43)*
- **STOPPING** shows while a press of the kill switch is under way, as a red chip in the status line at the bottom of the window (Kenning's decision 50; decision 43, 67a). Its tooltip says what the press waits for ("Waiting for Kalshi to confirm the order groups' triggers", "Cancelling improvedbroccoli's resting orders" or "Waiting for Kalshi to confirm the order groups' resets") and that new orders, closes included, are refused until it ends. It reads main's own press, which holds when the core is hung or dead. Only a state that says plainly "not stopping" shows no chip: one the page can't get from main, or can't read, shows KILL SWITCH STATUS UNKNOWN (amber), so the page never hides a press by guessing. There is no LATCHED band and no Re-arm. *(Phase 1, steps 2 and 3; KVoo's D23; KaDesk's decisions 12 point 6 and 21; decision 43)*
  - **After a press, a note** says what the last one did, in local time: "Kill switch at HH:MM: improvedbroccoli's resting orders cancelled; N order group(s) reset". A press a trip began says "An order group tripped at HH:MM: ...", and one the start-up check began "Fills while improvedbroccoli was closed may have tripped an order group; at HH:MM: ...". Nothing of it is saved, so a restart starts with no note.
  - **A trip alarms** (63a): a press whose cause is a trip puts a page-wide trip alert in the alerts list, with the alerts' sound and taskbar flash.
  - **The KILL SWITCH button** sits at the status line's far right, so it never moves. The hotkey note (step 3) sits beside it: while the hotkey can't be registered it shows an amber line there, "The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray.", and the tray's tooltip adds " · HOTKEY UNAVAILABLE".
  - **A bridge without the kill switch** shows KILL SWITCH STATUS UNKNOWN and the button, so the owner can still press it.
- **A tripped order group** shows on its shard's group chip, red (below). A tripped group runs a press, so STOPPING shows too while the press runs. *(Phase 1; KaDesk's decisions 8 point 2 and 12 point 6; decision 43, 63a)*
- **LOCKED** shows while the trading lock is set. *(Phase 1; KVoo's D50 point 3)*
- **The order groups** (Kenning's decision 62): chips G0, G2 and G3 after the pause marker, green when the shard's group is known live, red
  tripped (or while a press runs: it triggers every group), amber while checking after a start, grey with no group yet. The core's
  keepers say each change (`order-group-status`); main keeps the latest and forgets it when the core goes. A group the core made, a
  feed's `created` or `reset`, a press's end (after its resets) and the start-up reset make it live; a group found at start is checking until one of them.
  Display only.
- **A pause marker** shows which pause Kalshi is in, a trading pause or an exchange pause. *(Phase 1; KaDesk's decision 15 point 3)*
  - **As built (step 9c-iii; KaDesk's decision 43 point 5).** The core reads `GET /exchange/status` every 60 s at the background priority (`packages/core/src/pause-watch.ts`), and also takes every status the gateway reads at each order, so a pause shows at once after an order meets it. It tells main the pause the whole exchange is in when it changes: TRADING PAUSED (amber) or EXCHANGE PAUSED (red) in a chip after the trading lock's. Each read takes a sequence first, so a slow answer never overwrites a newer one. A pause already known stands through two failed reads, and a third in a row makes it unknown (amending KaDesk's decision 43 point 5: a pause is when Kalshi's reads are likeliest to fail); a status unknown from the start, and a core that has gone, show nothing (main forgets the status until the next core says one). Only the whole exchange's pause shows: a pause of the market's own shard alone shows nothing here, though the gateway refuses that market's orders (`trading-paused`). Display only: the gateway reads the status itself at each order.
- **ONE-CLICK** shows beside TRADING while one-click is armed for the session. One-click changes what a click does, so it's as visible as TRADING. Armed, a click on the chart, the ladder or the grid places at once, and a click only ever buys (fluffyfiesta's decision 26 point 5); there is no extra press left to skip since fluffyfiesta's decision 15's cut 1. *(Orders from the chart, with one-click; KVoo's D50 point 2)*
  - **As built (step 6, 2026-11-28; fluffyfiesta's decision 29 point 2).** A red ONE-CLICK chip in the status line, beside the keys chip (KEYS: TRADING), shown only while armed (`packages/ui/src/OneClickMarker.tsx`); a click on it disarms at once. One-click is armed by the chart toolbar's One-click chip. It is one state for the window, for the session, in memory only and never saved, so a reload or a restart starts disarmed (`ticket/one-click.ts`).
  - **What disarms it and blocks arming:** a press of the kill switch under way (`stopping`), an order group tripped (any shard's), the trading lock, and the core not ready. Any of these not known counts as set (fail closed); until main has told the window, every one does. `App.tsx` watches them through `oneClickStopsFromStatus`, and a press of the kill switch disarms at the press (`KillSwitch.tsx`), before its answer. Clearing a stop never re-arms: the owner arms it again.
- **No environment marker** (Kenning's decision 50, amending KaDesk's decision 12 point 1). improvedbroccoli talks only to Kalshi's production (Kenning's decisions 24 to 28), and the page refuses a bridge whose environment isn't production (`readBridge`), so the window shows no PRODUCTION marker: KEYS: TRADING says whether orders can reach production, and a simulated run says SIMULATED KALSHI (decision 43).
- **The status line** (Kenning's decision 50). The markers are chips in one thin, colour-coded line at the bottom of the window, which never scrolls, so what the keys can do, whether live data is coming and every stop are never out of sight. The live feed's chip is always at the far left, the KILL SWITCH button always at the far right, and the other markers follow the feed, left-justified; a line too full for the window wraps rather than hide a marker. Each chip keeps its marker's colours, role, label and words.
- **The feed band** (`packages/ui/src/feed-marker.ts`) says LIVE only when the core is ready and its feed, on the page's current data channel, says live. Otherwise: WAITING FOR THE CORE while the core starts or restarts; CONNECTING or RECONNECTING (amber); FEED REFUSED when Kalshi refuses the key (red, with a hint to check the PC's clock, which is the usual cause); and NO LIVE FEED, with a short reason, for no read key, a stopped feed under a ready core (orange: it happens at a shutdown, or when the feed refuses an address that isn't its environment's), a core that stopped, a core that is stopping, an unknown core state, an unknown feed state, or no word from the core (which is also what it shows when the live module could not start). Hovering the band shows the core's own words for the feed, only while the core is ready. LIVE is never a default: a new data channel (a core restart or a page reload) starts unknown.
- **The feed band is state-driven, not a heartbeat.** It follows the core's state and the feed's messages, so a hung core stays LIVE until the supervisor's missed pings take it down, about 6 s. Like the feed's state itself, the band is not safe to read for orders.
- **The live feed's state and market status are not safe to read for orders yet.** The feed's state reaches main as fixed phrases only. The hub's forming bars are built from trades alone until the catalog is up and the candle service answers, and a market's status comes only from Kalshi's lifecycle messages or a scheduled time passing (the hub takes a status from the catalog only for a settled market). The ticker box's STATUS also uses the catalog's status, read fresh from Kalshi when a market is watched, for display only: Kalshi's own word from the feed wins, and a status Kalshi gave is never replaced by an older catalog one. The ticket must still check the status over REST. At the order gate the gateway, the caps and the reconciliation must refuse to act when live data is unavailable.
- **A key status that belongs to another environment** is no status for this one: the capability band shows KEY STATUS UNKNOWN whatever capability that status holds (`KeyStatus.environment`, `capabilityLabel` in `packages/ui/src/capability-label.ts`).

## Shard funding: what stops a move

*2026-11-23, Kenning's decision 42 point 4 and its amendment.* improvedbroccoli moves cash between exchange shards itself ([order-entry.md](order-entry.md), "As built (shard funding)"). A move is real money, so every stop that blocks an order blocks a move too, the floor's top-ups included. The code is `packages/core/src/funding/funding.ts` (`stopped()`) and the mover.

- **The caps' lift stops no move;** while it lasts the floors on shards 2 and 3 are none (Kenning's decision 61), so their cash funds orders on
  other shards and no top-up runs. When it ends the floors are back at once and the funding looks again.
- **What stops every move,** in the order `stopped()` looks at them:
  1. **Shutdown:** the core is shutting down, or funding has been stopped.
  2. **A press of the kill switch** is under way (`stopping`).
  3. **The trading lock** is set.
  4. **A tripped order group** (any index), **then, at start, the check for a group tripped while closed** (Kenning's decision 62; fluffyfiesta's decision 27 point 1), in that order. Funding moves no cash until that check has settled, and until then counts as stopped. A trip already seen (one seen live in the run's first seconds) is named first, `group-tripped`; with none, the wait has its own word, `start-up-check`, which the funding line reads as "Funding waiting for the start-up check" (fluffyfiesta's decision 28 point 6), so the line claims no tripped group the group chips don't show and hides none they do. Settled means the check ran to an answer, clean or finding a trip; it runs at the fill catch-up's first round that finds the ledger ready: when the fill stream starts or 30 s after the start, whichever is first, and later when the ledger isn't ready yet or a round fails ("A trip while improvedbroccoli was closed" above). A check that never settles leaves funding stopped for the run.
  5. **No money key:** no trading key in the core, the key isn't the money key (`canMove` isn't exactly `true`), the key is held for cancels only, or the trading account isn't the primary (0).
  6. **The journal's block** (`journal-blocked`): the funding journal lost its record of the day, or Kalshi showed a transfer that differs from the journal. No move is made for that date.
- **Fail closed.** Anything that isn't a plain "not stopped" counts as stopped: a throw (as `stopping`), "not told yet" by main, a value that isn't exactly `false` for the stopping state, the lock and a tripped group, or exactly `true` for the start-up check's settled (not told yet, or any other value, is still waiting). Nothing waits on a production setting: there is none (decision 41), and in production the floor fills within seconds of the start-up check settling.
- **Where a stop is looked at:** before the order's move starts (the gateway), before the cash is planned, before each move's journal write, and inside the transfer client's own queue right before the request is signed (a move that waits there when a stop is set is withdrawn and sends nothing), and again after the wait. The floor asks before each top-up, and while stopped tries again every second.
- **What the owner sees.** An order refused because of a stop gets the stop's own word (`stopping`, `locked`, `cancels-only`, `group-tripped`, `stopped`), never a funding word: the gateway looks at its own stops first. The account section's funding line says "Funding stopped" with the plain reason, or "Funding waiting for the start-up check" while item 4's start-up check hasn't settled.
- **What can't be stopped.** A move Kalshi has already accepted. improvedbroccoli can't take it back, and it isn't cancelled by anything here. It is followed to its end and counted in the day's total. The same goes for a request already on the wire when the stop is set. After a stop clears, the floor's next check sees the cash where it landed.
- **The funding line and the log notice a stop at once.** The core tells funding when a press starts or ends, the lock changes, or a group trips, and the floor checks within a second, so `funding: moves are stopped (<reason>)` and the line follow the stop (the run of 2026-11-23 showed a 39 s lag before this). The stop itself never waited: it is looked at before every move.
- **The kill switch doesn't undo moves.** It stops new ones. Cash already moved stays on its shard; the owner moves any excess by hand on Kalshi's site.
- **Reads are never stopped.** Following a move's status, looking up an unknown one and reading the cash go on whatever is set, so the journal and the day's total stay true.
- **A trading key held for cancels only** can't be the money key, so funding is off with it ([order-entry.md](order-entry.md), "As built (cancels-only trading key)").

## Production only

KVoo had no demo and tested its order code with real money; KaDesk proved the order path in Kalshi's demo first (KaDesk's decision 3). improvedbroccoli talks only to Kalshi's production API, even in development, and proves the order path against the simulated Kalshi and, at the cut-over, in production checks the owner approves (Kenning's decisions 24 to 28). Demo keys worked only against demo endpoints, and demo markets may not reflect real ones, so demo proved mechanics, not the market. *(KaDesk's decision 3; Kenning's plan)*

- **One environment, production, with no switch.** KaDesk's environment file and its switch (KaDesk's decision 19) were removed by Kenning's decision 28.
- **Orders were demo-only until KaDesk's phase 1 gate (history).** The trading key was demo-only too: the production trading key for the primary account was made before the gate's orders, and KaDesk's setup step deleted it. *(Phase 1; KaDesk's decisions 7 point 3 and 12 point 4)*
- **The order client refuses by itself,** in addition to the gateway's checks: every call in a simulated run, and every write when there is no trading key ([order-entry.md](order-entry.md), "As built (step 4)"). *(Phase 1; KaDesk's decision 21 points 2 and 8)*
- **Production reads are allowed before the gate:** the public market feed, which the recorder keeps from the first day, and reads with the production read key. *(Phase 1; KaDesk's decision 12 point 4, which amends KaDesk's decision 7 point 3)*
- **Recordings are kept for an hour.** The derived recorder keeps the trades of the markets a page watches or a watchlist flags Record, an order-book snapshot every interval (60 s by default) for the markets recorded with their book, and the spans when recording was on, in the environment's market-data file. The watchlist's Record flags are limited to 25, and the markets a page watches are bounded by the page's shared 100 subscriptions (`MAX_LIVE_SUBSCRIPTIONS` in `data-channel.ts`); a market the ticker box watches is recorded with its book (trades and book snapshots), since the box subscribes with `{ book: true, record: true }`. Since 2026-11-30 it keeps a rolling hour of trades and book snapshots, cleaned up every minute (decisions 18 and 21; [desktop.md](desktop.md), "A rolling hour is kept"), and no setting changes that. Until then it was built with no retention and the wiring refused the store's clean-up step, so nothing was deleted. *(Phase 1; KaDesk's decision 16, the owner's approval of 2026-11-17; decisions 18 and 21)*
- **In production the app's orders are live, with no switch** (decision 41, the owner, 2026-11-30: if the owner is in the app, the intent is to trade
  live). The gateway's check 1 refuses a simulated run and any environment but production (`simulated`); in production nothing else holds orders
  back but the stops and limits each check names. The core trades in the trading account main names (the primary account when the key names no
  subaccount). What says whether orders go is the keys' chip (KEYS: TRADING) and, in a simulated run, the SIMULATED band; there is no
  production-orders chip (decision 43). *(Phase 1; KaDesk's decisions 7 point 3 and 12 point 1; KaDesk's decision 21 point 2; decisions 41 and 43)*
  - **History.** KaDesk had a constant in code, `PRODUCTION_ORDERS_ENABLED`, as a first lock, changed only by a guarded commit; Kenning's
    decision 38 removed it and left a saved setting the owner turned on from a status-line widget (KaDesk's decision 51, step 11b), which
    fluffyfiesta's decision 15 (cut 6) let carry across restarts. Decision 41 removed that setting, its widget and its audit rows, and its file is left on disk, unread; old
    rows with the code `production-orders` stay in the audit log as history.
  - **The keys:** a production setup makes both keys (KaDesk's decision 20) and main hands the trading key to the core; Kenning's decision 38 removed
    the constant that once held a production setup to the read key alone.
- **A trigger is exercised.** With orders resting in two order groups and the core stopped, the kill switch makes main trigger both and Kalshi confirms the cancels; the press then waits at `cancels` until a core answers `kill-swept`, and ends once its resets are confirmed (before decision 43, a re-arm ended it). It's a checkpoint, run against the simulated Kalshi (the packaged set's part A presses with no group and no order resting); before production orders first went it was also a production check on a post-only order far from the market (Kenning's decisions 25 and 26). *(Phase 1; KaDesk's decisions 12 point 6 and 15 point 1; KaDesk's decision 21 point 7)*
- **The $30 ceiling during the gate** (dropped by KaDesk's decision 60 in step 13b; the record follows). Built in step 9c-iii, read fresh at each order (since step 12b, only for an order on the primary account, which production no longer trades: KaDesk's decision 57) ([order-entry.md](order-entry.md), "As built (step 9c-iii)"). The ceiling measures the cash balance, the `balance` from `GET /portfolio/balance`. While it's over $30, the app refuses production orders, and it refuses them while the balance can't be read or is stale. $30 is enough for the gate and for the subaccount's $25. The owner brings the balance down before the gate, and the ceiling was to end once KaDesk's setup step had moved the money. *(Phase 1; KaDesk's decisions 8 point 4, 12 point 1 and 15 point 2)*
- **The gate's order (KaDesk's plan; history).** Fill and close in demo first. Then, when the owner says, one post-only order far from the market is placed in production and cancelled, and one deliberate 1-contract fill is closed again more than 15 seconds later. *(Plan.md, "Phases")*
- **The daily cost counts the day's orders in one total,** capped at $10 in every run (Kenning's decision 28; KaDesk counted it per environment, KaDesk's decision 12 point 6).
- **Market data is kept in the production folder.** The data folder is `production`, under the app's data folder (the name is kept for the cut-over's import of KaDesk's data, Kenning's decision 28), and the market-data file records the environment it was made for when it's first opened. That record never changes. Opening the file as another environment is refused before it's migrated or written to, by the store's writer and its reader alike. The ledger is the exception: one file, with the environment on each row (KaDesk's decision 15 point 8). *(Phase 1; KaDesk's decision 16)*
- **The owner's files that name markets** (the watchlists, the followed series, and the owner's probabilities with their history) are kept in the production folder too. The settings are shared, the bankroll setting included: a typed bankroll sizes every order, a blank one uses the account's own value. *(Phase 1; KaDesk's decision 18)*
- **The Kalshi client is built for production,** with no default: it takes Kalshi's documented production address (docs.kalshi.com, "API Environments", checked 2026-11-16), and takes only an `https:` address on Kalshi's production domain (kalshi.com), or an `http:` address on this PC (loopback) for a test's fake, with no user name, password, query or fragment (not even an empty `?` or `#`). Any other address is refused before anything is sent (Kalshi's demo domain, kalshi.co, which `environmentOfHost` still recognises and `addressVerdict` refuses as `other-environment`; a host that is not Kalshi's, such as a mistyped or look-alike one that would get the signed headers; plain `http:` to Kalshi), with a fixed phrase that names no address; the live feed takes its addresses by the same rule (`addressVerdict` in `kalshi-sign/src/hosts.ts`). No request follows a redirect, signed or not: it would leave those addresses (tightened on 2026-11-17, the owner's approval and the review that followed). The catalog sync and the candle service refuse a client whose environment isn't the one their store's file records, before asking Kalshi anything. *(Phase 1; KaDesk's decision 16, the owner's follow-up of 2026-11-16)*
- **The live feed is built for production too,** with no default: it checks every address before connecting, and takes only a `wss:` address on Kalshi's production domain, or a `ws:` address on this PC (loopback) for a test's fake, with no user name, password, query or fragment, by the rule the Kalshi client uses too. Any other address is refused (Kalshi's demo domain, a host that is not Kalshi's, such as a mistyped or look-alike one that would get the signed headers), and the feed stops with a fixed phrase that names no address (tightened after the batched review of 2026-11-17). The recorder's store and the feed share the run's environment by construction: both come from `init`, and the store refuses the other environment's file. *(Phase 1; KaDesk's decision 16, the owner's approval of 2026-11-16)*
- **The feed's address for a run** is chosen by the core (`createKalshiFeedSide`, `packages/core/src/kalshi-wiring.ts`; the table is `KALSHI_FEED_URLS` in `packages/kalshi-sign/src/hosts.ts`, beside the REST addresses). The environment must be exactly production, and `synthetic` exactly true or false, or it is refused. *(Phase 1; KaDesk's decision 16, the owner's approval of 2026-11-17)*

  | Run | The feed's address |
  | --- | --- |
  | Production | `wss://external-api-ws.kalshi.com/trade-api/ws/v2` |
  | Simulated | the simulated Kalshi's, on this PC (loopback) |

  - **A simulated run never reaches Kalshi.** The core starts the simulated Kalshi for the run's environment (a REST fake and a WebSocket fake that tell one story) and gives the feed its loopback address. If the fake can't start, the core's step rejects with a fixed phrase and the caller gives the feed no key. The feed's address is never replaced by a real one.
  - **The address is read at every connection attempt, and after the fake is stopped it throws,** so a feed that outlives the fake can't redial a port another program may hold. Stopping the fake is bounded at 1.5 s.
  - **A key's public half, never a private key,** is registered with both fakes, so they check signatures as Kalshi does. Against Kalshi itself nothing is registered. The logs say which kind of address is in use, never the address with its port or a key ID.
- **The REST address for a run** is chosen the same way (`createKalshiRest`, `packages/core/src/rest-wiring.ts`), from the run's environment and the `synthetic` flag, which must be exactly production and exactly true or false, or it is refused. *(Phase 1; KaDesk's decision 16, the owner's approval of 2026-11-17)*

  | Run | The REST address |
  | --- | --- |
  | Production | `https://external-api.kalshi.com/trade-api/v2` |
  | Simulated | the simulated Kalshi's, on this PC (a port `fetch` refuses, so a slip reaches nothing) |

  - **A real run gives the client only the environment** and the one limiter, so the client takes Kalshi's documented address by the rule above and the global `fetch`; it is never given an address of its own.
  - **A simulated run takes the feed's fake.** It gives the client the simulated Kalshi's own `fetch` and address, the same fake the feed uses, so the REST reads and the feed tell one story. It refuses a missing fake and a fake in a real run: nothing falls back to a real address or to the global `fetch`.
  - **One limiter for every REST read** (the catalog sync, the candle service and the owner's reads): 100 tokens a second, halving on each 429, with the sync behind the owner's reads ([market-data.md](market-data.md), "The catalog and its incremental sync"). The logs say which kind of address is in use, never the address.
- **The read key is checked when it is loaded** (`loadReadKey`, `packages/core/src/read-signer.ts`), not on every connection. The message from main must be a plain object with exactly `keyId` and `pem` (a third field, a getter or another shape is `malformed`). The key ID is trimmed and must have Kalshi's key-ID form (letters, digits and hyphens, 8 to 64), so nothing else can reach the `KALSHI-ACCESS-KEY` header. The key must sign a fixed probe text that verifies with its own public half, so a key file that mixes halves of two keys is refused (`unusable`). The loader never throws, logs or keeps the key. The core's live module takes main's `keys` message only after a good `init` and before a shutdown, and gives the feed no key after any problem (`null`, or a key that can't be loaded, which also sends main a fixed phrase), so a bad key never leaves an older one in use: the feed waits with PUBLIC DATA ONLY, as when there is no read key. Only a good key is registered (its public half) with the simulated Kalshi, and then given to the feed. The module doesn't keep or log the message ([desktop.md](desktop.md), "Core supervision"). *(Phase 1; KaDesk's decisions 12 point 4 and 16)*
- **The key setup's signed calls take their address by the same rule,** for the environment the keys are for, which the call must name (no default; exactly production, checked when the call is made): `https:` on Kalshi's production domain, or `http:` on this PC for a test's fake, with no user name, password, query or fragment, and a route that starts with `/`. Anything else fails at the setup's first step with a fixed phrase that names no address, before anything is signed or sent (`signedCall` in `kalshi-keys`; the one-off full-access key goes through it). *(Phase 1; the owner's answer of 2026-11-17)*

## Phase 1's gate, step by step

Steps 1, 4 and 6 are KaDesk's as they were; improvedbroccoli has no constant to open (Kenning's decision 38).

**Passed on 2026-11-21** (KaDesk's checkpoints, "Phase 1's gate: passed"). Afterwards KaDesk's first lock is closed again (`PRODUCTION_ORDERS_ENABLED = false`) until phase 2 trades in the subaccount (KaDesk's decision 56 point 1): Kenning never trades on the primary account after the gate (KaDesk's decision 12 point 1). It was opened again, for the subaccount only, by KaDesk's decision 57 point 3's commit, after 12b's demo rehearsal. Kenning removed the constant (Kenning's decision 38).

*KaDesk's decision 51, step 11b-iii. The gate is the owner's: turning production orders on, the day, the market and the prices are the owner's
calls. KaDesk's plan's gate: a fill and a close in demo (done, ticket-ii's checkpoint), then in production one post-only order far from the
market, cancelled, and one deliberate 1-contract fill, closed again more than 15 s later. The time box ends 2026-12-07 (KaDesk's decision 14).*

**Before the gate day** (KaDesk's list, as it was; history)
1. **The packaged set passes,** parts A and B on the build the gate will use (KaDesk's decision 50; part B is KaDesk's, improvedbroccoli's packaged set has none, Kenning's decision 28), and part C, the turn-on rehearsal, on a build
   with the constant on made in a worktree ([workstation-setup.md](workstation-setup.md)). Part C first passed on 2026-11-20; since Kenning's decision 55 it
   turns production orders on and off from the status line's widget and the page's confirmation, and it passed so on 2026-11-24 (65 of 65).
2. **The primary account holds $30 or less in cash** (KaDesk's decision 12): the gateway refuses every production order above it (`over-ceiling`),
   and the ceiling is read fresh at each order.
3. **A one-off full-access key** for production, made by the owner on Kalshi's site for the key setup, its file kept by the owner (KaDesk's decision
   20). It is deleted on Kalshi's site once the setup is done.

**On the gate day**
4. **The gate commit:** `PRODUCTION_ORDERS_ENABLED = true` in `packages/protocol/src/index.ts`, a guarded commit with the owner's approval;
   the checks pass, it's pushed, and the app is packaged again. *Done 2026-11-21, with the owner's "go":* it also changed the test that
   pins the value, two mutation entries, the PRODUCTION box's line about the gate, and four tests that had still assumed the constant
   off (they now follow it).
5. **KaDesk in PRODUCTION:** the owner switches to production (its native box). The window shows PRODUCTION, READ-ONLY and PRODUCTION
   ORDERS OFF.
6. **The production keys:** a key setup in production with the one-off key's ID and file. With the constant on, it makes the read key and the
   trade-only trading key, checks them with Kalshi, saves them, and offers to delete the old production read key. The window then says
   TRADING, still with PRODUCTION ORDERS OFF. The owner deletes the one-off key on Kalshi's site.
7. **The order group:** the core makes the production group by itself once it holds the trading key, and main saves it (`order group:` lines); since Kenning's decision 39 there is one for each of indexes 0, 2 and 3.
   Until then the gateway refuses `no-order-group`.
8. **Production orders on:** from the status line, the PRODUCTION ORDERS OFF widget and its confirmation (Kenning's decision 55). The window shows
   PRODUCTION ORDERS ON, in red.
9. **The far order:** in the ticket, a 1-contract YES bid, post-only, far from the market but inside the price band: the band's low edge,
   rounded up to a whole cent, which the summary shows (KaDesk's decision 52 point 3). Send: `Placed:`, and the order is on Kalshi's site.
   Then its Cancel: `Cancelled.`, and it's gone from the site.
10. **The deliberate fill:** a 1-contract YES bid, post-only, at the best bid (KaDesk's decision 47 point 4). If it doesn't fill, cancel it and bid a
    cent higher, still post-only (a post-only order that would cross is refused). Once filled, wait more than 15 s, then Close and Close now:
    `Closed and filled.`, and the position is flat on Kalshi's site.
11. **Production orders off:** a click on the PRODUCTION ORDERS ON widget. Check that the ledger holds both fills with their fees.
12. **Then:** KaDesk's decision 1's review (KaDesk continues, or work returns to KVoo), and KaDesk's setup step, before any phase 2 order (left behind at the import; see "KaDesk's setup step" below).

**Still the owner's at the gate:** the day, within December 1 to 3 (KaDesk's decision 52 point 2, with December 4 to 7 spare); the market (a liquid
one, open well past the run, with a tight two-sided book); whether to turn production orders off between the two orders. Production
orders then started off in every run (KaDesk's decision 52 point 1): after any restart during the gate, step 8 was done again. *(Since
fluffyfiesta's decision 15 (cut 6), 2026-11-27, improvedbroccoli keeps a saved on across restarts: "A saved on carries across restarts" above.)*

## KaDesk's setup step (left behind)

After KaDesk's phase 1 gate, KaDesk ran a one-off setup step outside the trading code (step 12a; KaDesk's decisions 5, 12 point 1 and 56). With a one-off full-access key held in memory only, it made the Advanced tier's upgrade call, made a subaccount, moved $25 to it, made a trading key restricted to it, and deleted phase 1's trading key and order groups. A return step (step 13a, KaDesk's decision 59) later moved the cash back and made a trading key for the primary account, since a subaccount's orders and positions show only through Kalshi's API. **Kenning left both steps behind at the import** ([import.md](import.md), "Left behind"): it has no step, no button, form or progress file for one, no IPC channel for one, and no quit box for one. Its key setup makes the read key and the trading key as [desktop.md](desktop.md) says, and nothing sets a subaccount, so the trading account is the primary.

What the steps taught stays true of Kalshi. A request with no fields carries `{}` with `Content-Type: application/json`: KaDesk's demo sitting of 2026-11-21 sent a create with no body and Kalshi refused it with a 400, probably `invalid_content_type`, and the simulated Kalshi now refuses any POST or PUT without that content type, a refusal's phrase carrying Kalshi's code when it is a plain token ("Kalshi refused the request (400, invalid_content_type)"). Deleting an order group cancels any orders resting in it ([kalshi-facts.md](kalshi-facts.md)). The record of how the steps were built is in KaDesk's repo (its fluffyfiesta's decisions 56 and 59).

**As built in KaDesk (step 13a, KaDesk's decision 59): back to the primary account (history).** KaDesk retired its setup step and returned to the
primary account, and improvedbroccoli carries the result: main names no subaccount unless the held trading key's metadata names one (nothing sets one now), the
core's trading account is the primary (0) in production, a key setup made an unrestricted trade-only key (improvedbroccoli: the setup makes the money key, `write::trade` and `write::transfer`, also unrestricted, Kenning's D42 point 1), the $30 cash ceiling that KaDesk's decision 59 point 3
applied to every production order was dropped by KaDesk's decision 60, and the day's cost counts every order in the primary account (point 4). KaDesk's return step
moved a subaccount's cash back and swapped the keys; improvedbroccoli has neither step. The subaccount itself stays, empty (Kalshi has no call to delete one).

**As built (step 12b, KaDesk's decision 57): trading in the subaccount.** The core trades in one account, the trading account: the subaccount
main names in its `keys` message (since KaDesk's decision 59 the held trading key's own subaccount, from its metadata; with none, the
primary account in production; before KaDesk's decision 59, none in production, where every
order and order group was then refused, `no-subaccount`). The gateway reads it once per order and uses it for every read, filter, commit
and request of that order; the order group is made in it with `exchange_index: 0` (one per index since Kenning's decision 39); the kill switch's sweep reads and cancels in it, while
the re-arm's check of what rests read every subaccount (until decision 43 removed it); the $30 ceiling applied only to an order on the primary account (until KaDesk's decision 60); production's
day's cap is $10 (KaDesk's decision 54 point 2). Details: [order-entry.md](order-entry.md), "As built (step 12b)".

- **Opened after KaDesk's demo rehearsal:** production orders' first lock (`PRODUCTION_ORDERS_ENABLED`, removed by Kenning's decision 38) and KaDesk's setup step in production
  (`SETUP_STEP_IN_PRODUCTION`, left behind), both true since one guarded commit (KaDesk's decision 57 point 3). Until a subaccount was named, the
  core refused every production order and group (`no-subaccount`); a trading key with no subaccount now means the primary account. The owner's setting that was then the switch in each run (Kenning's decision 38) is removed: in production the app's orders are live (decision 41).
- **When the trading account is a subaccount**, the core's check of the group main holds (at the start, and again at each change of the keys) reads the trading
  account: a group left from the primary account reads `not_found` there (the demo rehearsal of 2026-11-21), and since 12b that replaces it,
  as `order_group_not_found` does. An order carrying it is refused `not_found` too (Kalshi's Order Errors docs: "also returned when the
  order's order_group_id belongs to another subaccount"); since improvedbroccoli reads any 404 it doesn't know as `not_found` (an unknown market, a
  route Kalshi lacks), the keeper first reads the group in the trading account and replaces it only if that read doesn't find it, at most
  once a minute (KaDesk's decision 53 point 2). A replaced group leaves main's list, so the keeper never replaces one it can still find. When the old groups are deleted, the feed's `deleted` normally comes first and the core makes the new group in the
  subaccount once main sends the new keys; a group made while the keys changed is checked again at once.
- **Self-trades across accounts:** Kalshi's self-trade prevention counts the primary account and its subaccount as one. In demo on
  2026-11-21, a NO buy from the site (the primary account) at 50¢ against KaDesk's 50¢ YES bid in subaccount 1, the only order at that
  price, ended "Order not filled", and the bid stayed. So the owner's orders on Kalshi's site never trade with improvedbroccoli's.
- **Cancels, triggers, resets and deletes name no subaccount:** Kalshi applies the key's own account, a restricted key's subaccount (an
  unrestricted key's would be the primary). So they act in the trading account only while main's trading key is restricted to the
  subaccount it names, which main keeps true by naming the subaccount from the trading key's metadata (KaDesk's setup step set it; nothing does now, and absent means the primary account). The core can't check it. A subaccount from main that isn't one leaves no trading account (no order, no group) but
  keeps the trading key, so cancels and the sweep still work.
- **The sweep** reads the trading account's resting orders (every subaccount's when the account is the primary or there is none) and
  targets only the orders of improvedbroccoli's the store holds in that account; an order whose outcome is unsettled still holds it back in any
  account, until the order lookup settles it in its own.

## Open questions

1. **A kill-switch button in the top bar.** *(Decided, KaDesk's decision 21 point 5; at the status line's far right since Kenning's decision 50.)* improvedbroccoli has the button, beside the tray and the hotkey. It only asks main to press.
2. **The marker when production is off.** *(Decided, KaDesk's decision 21 point 6.)* READ-ONLY plus PRODUCTION OFF.
3. **Whether the kill switch still blocks transfers.** KVoo's latch blocked transfers and expiry amends. KaDesk's transfers used a one-off key behind a native confirmation (KaDesk's decision 10). improvedbroccoli: the trading key is the money key and signs the funding step's transfers (Kenning's D42 point 1; the stop rule is Kenning's D42 point 4), and phase 1 has no amends. *(Decided, Kenning's D42 point 4, built in the shard-funding step.)* A press of the kill switch, the trading lock and a tripped group stop every move, the floor's included (the latch and the production setting did, until decision 41): see "Shard funding: what stops a move".
4. **The hotkey's default key.** *(Decided, KaDesk's decision 21 point 4; improvedbroccoli's is J, not K, by its decision 6, since fluffyfiesta holds Ctrl+Alt+Shift+K on the same PC.)* Ctrl+Alt+Shift+J. It's remappable but never off.
