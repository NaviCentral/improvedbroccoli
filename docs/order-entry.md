# Placing an order

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

*History (decision 53, 2026-12-02). This describes the order path (the gateway and its checks, the caps, the committed orders, the ticket, the orders from the chart, the one-action Close, the shard funding and the audit log) that improvedbroccoli built and cut on 2026-12-02 when it stopped placing orders (docs/decisions.md, decision 53; docs/plan.md, "The cut"). Nothing in it is in the code now, apart from the account's reads of its orders and fills (`kalshi/orders.ts`), the read-only account panel (orders and positions), the chart's market lines (the best bid and ask across the chart, worked out as the ticket's was in `chart/market-best.ts`) and the ticket's display helpers (`money-text.ts`); the ledger's order half (the order steps, the order events and the committed-order types) is unwired, pending decision 165. It is kept as the record of what was built and checked.*

*What the order gateway checks before an order goes to Kalshi, and what the ticket shows: the checks, the caps, the order ID and retry rule, Kalshi's errors and the clock, `post_only` and orders that fill at once (post-only is the ticket's toggle, off by default: fluffyfiesta's decision 15 cut 4), the slippage limit (native confirmations and price bands are gone: fluffyfiesta's decision 15 cuts 2 and 3), the identical-order rule and the live-feed guard. Sources: KaDesk's plan ("The money path", "The safety layer by phase"), KaDesk's decisions 3, 5, 8, 9, 12 and 15 in KaDesk's decision log, and KVoo's D22, KaDesk's D48 (points 7 and 9), KaDesk's D49, KaDesk's D51 (points 3 and 4), D122 (points 1 and 3) and architecture notes on the order gateway, native orders and rate limiting, restated here so this file stands alone. Written 2026-11-16 for phase 1 (KaDesk's decision 9); revised 2026-11-16 after review (KaDesk's decision 15); the order API and the order calls (money path step 4) added 2026-11-17 (KaDesk's decision 21 points 1, 3 and 8).*

## How to read this file

- **Phases.** Each rule is marked phase 1 or phase 2 to match the safety table in KaDesk's plan. Phase 1 is the money path, and no order reaches Kalshi before the cut-over (Kenning's decision 8).
- **Provenance.** The italic tag after a rule names where it comes from. Where a KaDesk decision replaces a KVoo rule, the rule states KaDesk's version and the tag names what it replaces. KaDesk's decisions win.
- **Numbers.** KaDesk's decision 21 set the numbers that KaDesk's decisions 12 and 15 left open: the bands, the identical-order window, the clock limit, the confirmation's expiry, the `user_data_timestamp` margin, the stale book, the error alarm and the balance read's age (dropped with the ceiling by KaDesk's decision 60). The bands and the confirmation's expiry are gone (fluffyfiesta's decision 15 cuts 3 and 2: "The slippage limit", "Native confirmations: gone"). Each rule below states its number. No order counts as large in phase 1 (KaDesk's decision 34 point 3).
- **Kalshi facts** are as KaDesk's plan and KaDesk's decision log record them. This file's author didn't re-read Kalshi's docs, except for the order API below, which was verified from docs.kalshi.com on 2026-11-17.
- **Other files.** Never-flip, closes and changing orders are in [positions.md](positions.md). The kill switch, the order group, the trading lock, the markers and production are in [stopping.md](stopping.md). The ledger is in [ledger.md](ledger.md).
- **Guarded paths.** The gateway, the caps and the code that feeds them (cost, fee and money arithmetic) and the ticket and its summary are guarded paths: a change needs the owner's approval and a fresh-eyes review first. *(KaDesk's decision 7 point 2; KaDesk's decision 12 point 3)*

## Kalshi's order API (V2)

*Verified from docs.kalshi.com on 2026-11-17.* Phase 1. *(KaDesk's decision 21 point 8, money path step 4)*

The gateway's checks reason in improvedbroccoli's own terms: yes or no, buy or sell, and that side's price. Kalshi's V2 order doesn't, so the mapping happens once, at the edge, in the order client's mapping ("As built (step 4)"). Every check in this file is about the intent, not the wire fields.

- **Paths.** Order writes use the V2 calls under `/portfolio/events/orders`: create, cancel (`/{order_id}`), amend (`/{order_id}/amend`), decrease (`/{order_id}/decrease`) and batch (`/batched`). The old `/portfolio/orders` writes return `410 Gone` (`deprecated_v1_order_endpoint`). Reads stay at `GET /portfolio/orders` and `GET /portfolio/orders/{order_id}`.
- **`side` is `bid` or `ask`, on the YES book only.** There is no yes or no side and no buy or sell action. So improvedbroccoli's intents go out as:

  | improvedbroccoli's intent | On the wire |
  | --- | --- |
  | Buy YES at p | a `bid` at p |
  | Sell YES at p | an `ask` at p |
  | Buy NO at q | an `ask` on YES at 1 − q |
  | Sell NO at q | a `bid` on YES at 1 − q |

  A NO buy and a YES sell are the same order on the wire (see [positions.md](positions.md)).
- **The fields.**
  - `price` is a fixed-point dollar string (`"0.5600"`), and `count` a fixed-point count string (`"1.00"`, minimum 0.01).
  - `self_trade_prevention_type` is required: `taker_at_cross` or `maker`.
  - `time_in_force` is `good_till_canceled`, `immediate_or_cancel` or `fill_or_kill` (the wire spells it with one l; this file's "good-till-cancelled" is the same thing).
  - `reduce_only` needs `immediate_or_cancel`.
  - The expiry field is `expiration_time` (not `expiration_ts`).
- **The answers.**
  - A create's 201 has `order_id`, `fill_count`, `remaining_count` and `ts_ms`. It means accepted, not resting: the order may have filled or ended already.
  - A cancel answers `reduced_by`, and should carry `market_ticker` so Kalshi can route it. A cancel sent to the wrong shard gets a 404 although the order still rests.
  - A batch cancel is not atomic. Each entry has its own result, and a timeout-type entry error doesn't prove the cancel didn't happen.
- **Rate costs.** An order costs 10 write tokens, a cancel 2, a batch cancel 2 per order, and get-order 2. Basic's write budget is 100 tokens a second, with no burst above it.
- **Order groups** (create, get, trigger, reset, delete) live under `/portfolio/order_groups`. Nothing in Kalshi's docs says whether demo supports them, and improvedbroccoli doesn't use demo (Kenning's decision 28).
- **Errors** are in "Kalshi's errors and the clock" below.

## As built (step 4)

*Money path step 4, 2026-11-17.* Phase 1. *(KaDesk's decision 21 points 1, 3 and 8)* The code is the order client (`packages/core/src/kalshi/orders.ts`), the mapping (`orders-map.ts`) and the write queue (`priority-writer.ts`), all written new in KaDesk ([import.md](import.md)). Money-path code is guarded (KaDesk's decision 12 point 3), so the commit that adds it adds it to [guarded-paths.txt](../guarded-paths.txt). **At this step in KaDesk nothing sent through the order client yet:** KaDesk's demo check below, and from step 7b-ii the order reconciler's reads, were its only callers. The gateway (step 9) came after it.

- **The calls.** The client makes create, cancel, batch cancel, get-orders and get-order calls, an amend (fluffyfiesta's decision 26 point 2; the gateway's move from step 5: below, and "As built (step 5): moving a resting order"), and (from step 7b-ii) `GET /historical/orders` and `GET /historical/cutoff`. Writes are signed with the trading key and reads with the read key (the order-group reads of step 8a too: [stopping.md](stopping.md), "As built (step 8a): the calls"). Kalshi's docs give no token cost for these reads (unverified, 2026-11-18): the list and the two historical reads are taken at 10 tokens (Kalshi's default), the single-order read at 2. The key is taken at send time, so a key that changes while a call waits in the queue is the one used. A create's count is capped at 10,000 contracts as a sanity limit; the caps stay primary. *(KaDesk's decision 21 points 1 and 8)*
- **Where it refuses by itself,** before anything is sent:
  - every call, in a simulated run;
  - every write, when there is no trading key;
  - an order's create, when the trading key is held for cancels only: the order client's second guard, asked early and again right before signing, refusing `no-trading-key` with nothing sent. It never touches a cancel, a batch cancel or an order-group call ("As built (cancels-only trading key)", below).
- **A local failure is "not sent",** never "unknown": a stopped queue, or a signer that fails, means nothing went out.
- **An order is never retried.** A create is not resent, whatever the answer. The gateway looks an "unknown" one up before any resend, as "The order ID and the retry rule" says.
- **"Unknown" is wide.** A create is "unknown" on a 5xx, a timeout, a lost connection, a 408, and on any answer, even a 4xx, whose code Kalshi lists as an unknown outcome: `context_canceled`, `deadline_exceeded`, `context_deadline_exceeded`, `service_unavailable` or `internal_server_error`. The exchange may still have processed it. A create counts as refused only for a 400, 401, 403, 404, 409 or 429 without such a code.
- **A 201's averages are read leniently.** `average_fill_price` can carry 6 decimals, and `average_fee_paid` is read too. Neither can fail the read: an odd or missing average never turns an accepted order into "unknown".
- **A create waiting in the queue can be withdrawn.** The caller passes a check that is asked right before the create is sent. In step 9 the gateway's stop checks go there, so an order queued before a press of the kill switch never goes out during it.
- **Cancels are retried,** up to 3 attempts, on a 429, a 5xx or a timeout, and then they give up: the caller, the kill-switch sweep included, loops on an "unknown" and on a refused `exchange_is_paused` itself ([stopping.md](stopping.md)).
  - **A cancel's "not found" is its own outcome.** Kalshi says the order may have closed, or the cancel may have reached the wrong shard. The order counts as gone only after get-order says so.
  - **A batch cancel** drops repeated IDs, and checks Kalshi-issued IDs only for being sane strings, so one odd entry can't refuse a kill-switch sweep. Its entries each have their own result, and an entry with a timeout-type error is not taken as proof that its cancel didn't happen.
- **The amend** (fluffyfiesta's decision 26 point 2; Kalshi's Amend Order V2, read on docs.kalshi.com on 2026-11-27) is in the client (`OrderAmender`, apart from `OrderClient`), and only the gateway's move reaches it (step 5, "As built (step 5): moving a resting order"): core-control hands the client to the gateway as its `amender`. It sends `POST /portfolio/events/orders/{order_id}/amend?subaccount=<n>` with `ticker`, `side`, `price` and `count`, where `count` is the order's **total**, what has filled plus what should rest after the amend (the client adds the two it is given, so a fill count behind Kalshi's can only make less rest, never more), and the order's own and a new client order ID when given; no `expiration_time` and no `exchange_index`. It goes as a create does: the trading key while it may place orders, the orders' priority in the write queue, withdrawable right before the send, and never retried. Its rate-limit cost is taken as 10 tokens (`AMEND_COST`, Kalshi's default: its endpoint-cost list had no entry for the amend on 2026-11-27, [kalshi-facts.md](kalshi-facts.md)). A 200 is amended only when its `order_id` is the one asked for (Kalshi's known defect: an amend's answer can describe another order); a 200 naming another order, or one that can't be read, is **unknown**, as is every answer a create's would be unknown on: the order is looked up before anything else is sent for it, never resent blind. The answer's `fill_count` and `remaining_count` are optional, absent meaning unknown, never 0. A refusal is read with Kalshi's amend codes beside create's (`AmendErrorCode`). Tests: `orders-amend.test.ts`.
- **Get-orders returns the orders it could read** and a count of those it couldn't. So "not found" in its list proves nothing: an order may be among those it couldn't read.
- **The mapping** (`orders-map.ts`) turns an intent (yes or no, buy or sell, that side's price) into the V2 `side` and the YES price, by the table above. Prices and counts go out as exact fixed-point strings.
- **The write queue** (`priority-writer.ts`) is one queue for all writes, kept within the write budget (100 tokens a second at Basic). Kill-switch cancels go first, then cancels, then orders. A 429 halves the rate, and the rate climbs back only after 2xx answers. Main's trigger calls ([stopping.md](stopping.md)) don't go through it.
- **Logging keeps only Kalshi's error code,** from a fixed list. Kalshi's message is never logged. The order-group calls (step 8a) also log Kalshi's own code when it's a plain lowercase word (`^[a-z][a-z0-9_]{1,40}$`) the list doesn't know, as main's key calls do, so a check can name an answer improvedbroccoli doesn't know yet ([stopping.md](stopping.md), "As built (step 8a): the calls").
- **KaDesk's demo check** (KaDesk's decision 21 point 8, owner-approved on 2026-11-17) tried these calls once in Kalshi's demo, bypassing the gateway: one post-only bid for 1 contract at $0.01 with no order group, read back, cancelled and checked gone; an unknown create was looked up (up to 3 times, following every page) and never resent. improvedbroccoli doesn't carry it: Kenning's decision 28 removed the demo checks, and the production checks the cut-over needs (Kenning's decisions 25 and 26) are written later.
- **Confirmed in Kalshi's demo on 2026-11-17** (the owner's run of KaDesk's demo check, market `KXSENMAJ-27-CSCH`): demo accepts a V2 create as built here (a post-only good-till-canceled `bid` for `"1.00"` at `"0.0100"`, with `self_trade_prevention_type: taker_at_cross` and `cancel_order_on_pause`), answers it with the 201 the client parses (0.00 filled, 1.00 resting), reads it back through get-order (`resting`, 1.00 resting, $0.01), cancels it with `market_ticker` (`reduced_by` 1.00), and no longer lists it as resting. A first run on an unfunded demo account was refused `400 insufficient_balance`, which showed the order's shape was valid (Kalshi checks the balance only after the order) and the refusal was mapped and reported as built. A demo account starts with no funds: add mock funds on demo.kalshi.co with Kalshi's test card numbers (help.kalshi.com, "Creating and using a demo account").

## The gateway

**One gateway in the core.** The windows send the core intents, never orders. The core's gateway validates every intent against every check below and refuses what is unsafe, whatever the window sent. Nothing in a window can bypass a check or forge a confirmation. Resting orders that don't fill stay on Kalshi until cancelled. Phase 1. *(Plan, "The money path"; KVoo's D22 and architecture, "The core validates every order")*

**The trading key is in the core.** The gateway signs orders with the trading key, so main passes it to the core over the `keys` message, and the core holds it in memory only (Kenning's decision 38). *(KaDesk's decision 21 point 1, which replaces the protocol's old rule that the trading key never goes to the core; the gateway is in the core by design)*

**An order is refused whole, not trimmed.** An order that would break a check is refused with its reason. The gateway never shrinks it to fit. Phase 1. *(Plan: "refuses unsafe intents"; no source says an order is trimmed)*

**One order at a time, as one step.** The gateway's checks, its read of exposure and cost, and the saving of the order's cost run as one step for one order at a time, so two orders can't both pass on the same exposure or the same day's cost. After a native confirmation, the whole gateway runs again at send time, not only the price band. (The extra press that once ran it again too is gone: fluffyfiesta's decision 15, cut 1.) Phase 1. *(KaDesk's decision 12 point 6; KVoo's D48 point 9 and architecture, "Native confirmations", widened by this file so that a stale approval can't carry an order past a cap)*

### What it checks, in order

An order must pass every check; a failure refuses it, and nothing is sent. The sources set no ranking among the checks (see Open questions). This is the working order, with the absolute stops first and the cheapest checks before the ones that need reads. Cancels are exempt from most of these: they always go through, except where a check below says otherwise. Immediate closes are exempt from some (see "Immediate closes at the gateway").

1. **Environment and production.** In production the app's orders are live, with no switch (decision 41): a simulated run and any environment but production send no order. KaDesk's first lock, a constant in code, and the owner's saved setting that followed it (Kenning's decision 38) are removed. During the gate no production order went while the cash balance (`balance` from `GET /portfolio/balance`) was above $30, or couldn't be read, or was read more than 60 s before; KaDesk's decision 60 dropped that ceiling in step 13b. Right after it comes the trading key's own limit: a key held for cancels only (its stored scopes go beyond the trading list, or its fingerprint doesn't match) places nothing, and every new order, an immediate close included, is refused `cancels-only` ("As built (cancels-only trading key)", below). No marker names the environment (Kenning's decision 50): KEYS: TRADING and the SIMULATED band say whether orders go. Phase 1. See [stopping.md](stopping.md). *(KaDesk's decision 7 point 3; KaDesk's decision 12 point 1; KaDesk's decision 15 point 2; KaDesk's decision 21 points 2 and 4)*
2. **A press of the kill switch under way (`stopping`).** While a press runs (a few seconds, STOPPING), no new order goes, closes included; it ends by itself, with nothing for the owner to clear (decisions 41 and 43). Phase 1. See [stopping.md](stopping.md), "The kill switch". *(KVoo's D24, KaDesk's D50; KaDesk's decision 8 point 1; decision 43, 62a)*
3. **The trading lock.** While it's set, no new order goes but a close: an immediate close, the Close's close and a resend of a stored close go; new orders, takes, amends and the Close's resting put-backs are refused (decision 43, 65a). Cancels and shrinking still go. It survives restarts. Phase 1. See [stopping.md](stopping.md). *(KVoo's D50 point 3)*
4. **The order group.** Before any order but an immediate close, an order group exists and isn't tripped. A tripped group (any group, on any index) stops every new order, closes included, and runs a press of the kill switch, whose resets end the trip (decision 43, 63a). Phase 1. See [stopping.md](stopping.md). **One group per exchange index (Kenning's decision 39).** A group belongs to the exchange index it was made on, so there is one for each of indexes 0, 2 and 3 (index 1 holds Kalshi's combos, which improvedbroccoli doesn't trade). This check refuses early (`no-order-group`) when no index has a saved, untripped group; which group an order carries is picked at check 9, by its market's index. KaDesk's decision 53 (one group, on index 0, and the refusal `other-exchange-index` for a market on another index) is history: that refusal is gone. *(KaDesk's decision 12 point 2 and point 6; KaDesk's decision 15 point 1; Kenning's decisions 6 and 39)*
5. **Pauses.** improvedbroccoli reads `GET /exchange/status` and shows which pause it's in. During a trading pause (every Thursday, 3:00 to 5:00 a.m. ET, and any other) new orders are refused with the reason shown, and cancels still go. During an exchange pause every order request is refused, cancels included, and the kill switch's cancels keep retrying with backoff until Kalshi accepts them. Phase 1. See [stopping.md](stopping.md). *(KaDesk's decision 15 point 3)*
6. **The netting setting.** Netting is Kalshi's per-subaccount setting (`GET /portfolio/subaccounts/netting`), fixed for an event at the first order placed there. It is read and shown before the first order and at each start. While it's on, no order goes in an event improvedbroccoli hasn't traded yet; if the read fails, no order goes in a new event. Phase 1. *(KVoo's D50 point 1; plan's safety table)*
7. **The clock.** If improvedbroccoli's measured offset from Kalshi's clock is more than 5 s, new orders are refused and cancels still go (see "Kalshi's errors and the clock"). So are they while Kalshi's portfolio (`user_data_timestamp`) is more than 30 s behind Kalshi's clock, even with no fill heard. Phase 1. *(KaDesk's decision 12 point 6; KaDesk's decision 21 point 4; KaDesk's decision 38 point 2, built in step 9c)*
8. **The live-feed guard** (see its section). Phase 1. *(KVoo's D48 point 9, KaDesk's D49)*
9. **The order's shape.** The price is on the market's tick grid (the prices the market accepts, which can change during its life). The time in force, `post_only` and the order settings are as set below: a resting order goes `post_only` unless its intent says exactly `postOnly: false` (the ticket's toggle, fluffyfiesta's decision 15 cut 4); before any check, a `postOnly` that isn't a boolean, or any `postOnly` on a take, a close or a closing-only order, makes the intent `malformed`. Phase 1. *(KVoo's architecture, "Price sanity"; fluffyfiesta's decision 15 cut 4)*
10. **The caps** (see "The caps"): per order, per market, per event, open orders and the daily cost. Phase 1. *(KaDesk's decisions 5, 8, 12 and 15)*
11. **The slippage limit and the book** (see "The slippage limit"). A take's or a Close's price must be within 3 ticks through the best opposite price (`slippage`, `nothing-to-fill`, `off-grid`); every order, a resting one included, is refused `book-not-live` on a book that can't be read, or is crossed or locked. A resting order has no band. Phase 1. *(fluffyfiesta's decision 15 cut 3; fluffyfiesta's decision 26 point 3; fluffyfiesta's decision 28 points 1 to 3. The price band it replaces was KVoo's D48 point 9 and KaDesk's decision 15 point 5)*
12. **The identical-order rule** (see its section). Phase 1. *(KaDesk's decision 12 point 2)*
13. **The crossing test** (see "`post_only` and orders that fill at once"). A post-only resting order that would cross the book is refused (`would-cross`), and a take that wouldn't is refused (`not-crossing`). A resting order sent with post-only off isn't judged here: crossing, it fills at once at up to its own limit, with no 3-tick check, and check 10 has counted it filling in full at that limit (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 28 point 4). There is no extra press: one press of Take or Close sends it (fluffyfiesta's decision 15, cut 1), and no native confirmation (fluffyfiesta's decision 15, cut 2: see "Native confirmations: gone"). Phase 1. *(KVoo's D48 point 9; the extra press and the confirmations cut by fluffyfiesta's decision 15)*
    **13, continued: shard funding** (Kenning's decision 42). For a new resting order, when its shard can't pay for it, improvedbroccoli moves the cash there and runs the whole gateway again. An immediate close, a resend and a closing-only order skip it. See "As built (shard funding)", below.
14. **The request rate.** The gateway keeps its writes below the tier's write budget. Kalshi's API tiers set how many requests an account may make: Basic allows 200 read and 100 write tokens a second, and the Advanced tier allows more. An order costs 10 write tokens, a cancel 2, a batch cancel 2 per order, and a get-order read 2 (see "Kalshi's order API (V2)"). Basic's write budget of 100 tokens a second has no burst above it, so it allows 10 orders a second at most. All writes go through one queue, the priority writer, which, when requests wait, sends the kill switch's cancels first, then other cancels, then orders; a 429 halves its rate, and the rate climbs back after each success (see "As built (step 4)"). A 429 gets exponential backoff with bounded retries, and an order is never resent blindly (see "The order ID and the retry rule"). Phase 1. *(Plan, "The money path"; KVoo's architecture, "Rate limiting")*
15. **The daily cost is saved,** then the order is signed and sent. The gateway signs with the trading key, which the core holds in memory only (see "The gateway"). Phase 1. *(KaDesk's decision 12 point 6; KaDesk's decision 21 point 1)*

A resend after an unknown outcome passes every check again (see "The order ID and the retry rule"). *(KaDesk's decision 12 point 6)*

### Immediate closes at the gateway

An immediate close is an order that moves a market's signed position toward zero without passing it and fills at once: it goes as Kalshi's `reduce_only` order (which works only with immediate-or-cancel), with no order group. [positions.md](positions.md) defines closes and never-flip. At the gateway, an immediate close:

- **Is exempt only** from the per-order, open-orders and identical-order rules and from the position and daily cost caps. It adds only its fee to the day's cost.
- **Skips the funding step** (Kenning's decision 42): it only reduces a position, so it needs no new cash on its shard.
- **Still faces** every other check: the environment, the trading key's own limit (`cancels-only`), the trading account, a press of the kill switch, a tripped order group, the pauses, the netting setting, the clock, the live-feed check, the order's shape, the slippage limit, the request rate and the saving of its fee. It needs no extra press (fluffyfiesta's decision 15, cut 1: one press of Close sends it) and asks no confirmation (fluffyfiesta's decision 15, cut 2).
- **Goes at most 3 ticks through the best opposite price** ("The slippage limit"); nothing lets it past that limit.
- **Is capped at the position** by never-flip and by `reduce_only`.

Phase 1. A resting close (such as a take-profit) is not an immediate close: it stays in the order group, and KaDesk's decision 12 names no exemption for it. In phase 1 a resting close placed through the ticket faces every check here; like any resting order it has no band (fluffyfiesta's decision 15 cut 3). *(KaDesk's decision 12 point 2, which amends KaDesk's decision 5 and KaDesk's decision 8 point 1 and replaces KVoo's rule that closes pass the same checks as any order; KaDesk's decision 15 point 6)*

### As built (step 9e-i): the immediate close

*Money path step 9e-i, 2026-11-19* (KaDesk's decision 46 points 2 to 4 and 7). The code is the gateway (`gateway.ts`), the at-once band and the
cross check (`price-band.ts`: then `judgeAtOnceBand`, now `judgeSlippage`, and `wouldCross`), the close's own check (`exposure.ts`, `judgeClose`) and the order group
keeper's `isTripped`.

- **The intent** takes one more field: `close`, an immediate close. It is absent or a boolean, and anything else is `malformed`. Only
  `true` counts. Step 9e-i also added `extraPress`, the owner's extra press, which a close needed (`extra-press` without it); fluffyfiesta's decision 15's
  cut 1 removed it, and an `extraPress` left on an intent is not read, as any other field outside the shape.
- **Where a close's checks differ,** in the working order (a refusal names the first that failed):
  - **4, the order group:** no group needs to be saved, but the keeper's trip refuses the close (`group-tripped`). A keeper that can't
    say, or says anything but a plain no, counts as tripped. The trip holds from the moment the keeper learns of it until the press it ran
    ends (main resets the groups before it ends a press).
  - **10, the caps:** there is no per-order cap. Instead, the close's own check, from the same fresh reads as a resting order's and
    with the same freshness and netting rules:
    - on the position's far side and no larger than the position (`not-a-close`);
    - fitting the position with the far side's other orders, resting or in flight, improvedbroccoli's and not (`never-flip`). improvedbroccoli's other
      immediate closes in flight are left out when nothing else counts on the far side, since each is `reduce_only`.

    The market, event and open-orders caps don't apply. The close's maximum cost and fee are worked out as for any order, and the date
    it counts against is read, but not the day's cost: the daily cap doesn't apply, and the store counts only an immediate close's fee
    in the day.
  - **11, the slippage limit,** on the book read again (fluffyfiesta's decision 15 cut 3; until then the at-once band: "The slippage limit", "History"):
    - no more than 3 steps of the market's price grid through the best opposing price, or `slippage`;
    - the opposing side empty: `nothing-to-fill`;
    - an unreadable grid, or a best opposing price off it: `off-grid`;
    - a crossed or locked book, or a side that isn't a price: `book-not-live`.
  - **12, the identical-order rule:** none, and a close doesn't count toward a later order's.
  - **13:** nothing for a close: there is no extra press (fluffyfiesta's decision 15, cut 1).
  - **Right before the commit,** the trip is looked at again in place of the group's ID.
- **A resting order at 13.** If the core's book, as read at 11, shows a post-only order would cross, it is refused (`would-cross`).
  Crossing means a bid at or above the best ask, or an ask at or below the best bid. (Until fluffyfiesta's decision 15's cut 4 every resting order was
  post-only, so every crossing one was refused; one the owner now sends with post-only off isn't judged here: see "`post_only` and
  orders that fill at once".)
- **The commit and the request.**
  - A close is committed as an immediate close.
  - It is sent immediate-or-cancel and `reduce_only`, with no `post_only`, no `cancel_order_on_pause` and no order group. It carries
    `taker_at_cross`, as every order does.
  - Its send's last look is at the stopping state and the trip; the trading lock (decision 43, 65a) and the error alarm (decision 47) let
    it through.
  - Its lines: `gateway: an immediate close was placed`, and on a resend `gateway: an immediate close was resent and placed`.
- **A resend** (step 9d-i) of a stored immediate close goes as a close, within the resend window (60 s), and its slippage limit is judged again
  with its stored price.
- **No confirmation.** From step 9e-ii until fluffyfiesta's decision 15's cut 2 a close outside the at-once band, or with neither a midpoint nor a
  last trade, asked for a native confirmation; nothing asks now ("Native confirmations: gone"). The one-action Close is step 9e-iii.
- **Not yet known:** whether Kalshi's private feed reports an immediate-or-cancel order that filled nothing. Until it does, or the
  order reconciler reads the order, the store holds it open, and a resting order's never-flip counts it on the far side.

### As built (the take order)

*Money path, 2026-11-23* (Kenning's decision 46 and its amendment; the design was approved by the owner with all nine recommendations). The code is the gateway
(`gateway.ts`), the ticket service (`ticket-service.ts`, `take`, and `ticket-band.ts`, the take's slippage preview), the data channel's `ticket-take` and the
protocol's `ticket-take` request. The window's Take button is a later step; the core's side is built and tested first. Its production check is the
owner's to approve (Kenning's decisions 25 and 26) before the take is used.

A take is an order that **opens or adds and fills at once**: immediate-or-cancel at a limit 3 ticks through the better of the best opposite price the window shows and the core's best at the press (fluffyfiesta's decision 15 cut 3: "The slippage limit"), sent by one
press of Take (fluffyfiesta's decision 15, cut 1: the extra press it once needed is gone). It is neither a resting order nor an immediate close, so it is a resting order in every check except the three named below.

- **The intent** takes a third flag, `take`: absent or a boolean, anything else `malformed`, only `true` counts. `take` together with `close` or with
  `closingOnly` is `malformed` (a take is neither). The window never sets it on `ticket-place` (whose intent is still exactly five fields): it has its own
  request, `ticket-take` with `{ intent }`, answered with `ticket-take-result`. Since fluffyfiesta's decision 15's cut 1 the message carries no `press`: the parser
  refuses one that still does, whatever its value (`ticket-take: unknown field press`), rather than ignoring it. The ticket service hands the gateway the
  five fields with `take: true` and the price set to the take's limit (`slippageLimit` from `slippageBase`), nothing a caller adds (until fluffyfiesta's decision 15's cut 2 it also set `noConfirmation`, which is gone; a leftover one is ignored). A preview of a take is `ticket-preview` with `take: true`.
- **The request to Kalshi:** `time_in_force` immediate-or-cancel, no `post_only`, the intent's price, which is the take's limit (an immediate-or-cancel order
  fills only at that price or better, so the owner never pays more than 3 ticks through the price shown or the core's best; a book that moved further against the order makes it fill nothing; until fluffyfiesta's decision 15's cut 3 it was the price exactly as shown),
  `cancel_order_on_pause` false (nothing rests), the usual `self_trade_prevention_type` (`taker_at_cross`: a take that would trade against the owner's
  own resting order, on either account, fills nothing), the trading account, and a new key committed before the send. **`reduce_only` only when the take
  is on the far side of the position held at the gateway's fresh read** (an ask against a YES position, a bid against a NO position), so a far-side take
  can never open the other side even if the position shrinks between the read and the fill; a near-side or flat take is never `reduce_only`.
- **It carries the market's order group** (Kenning's decision 39: `groupOf(exchangeIndex)`; indexes 0, 2 and 3 each keep one), unlike the Close, because it adds
  exposure and the group's fill limit is Kalshi's own backstop for that. improvedbroccoli's checks stay as for a resting order: no usable group for the market's
  index is `no-order-group` (a tripped group has none to give), the group is looked at again right before the commit, and `mayStillSend` compares the
  group the order carries with the keeper's right before the send (a replaced group withdraws it). `sendOnce` is told what it sends (`SendKind`: a
  resting order, a take or a close, from the commit), never guessing it from `reduce_only` or the group. Kalshi accepts `order_group_id` on an immediate-or-cancel order (the take's
  production check of 2026-11-23, [take-check.md](take-check.md)), so the fallback (a take with no group, as the Close) isn't needed. **Unverified:**
  whether Kalshi counts an immediate-or-cancel fill against the group's limit (it did not in the demo).
- **Where it differs from a resting order** (the whole working order is otherwise the resting order's, with the caps, the day's cost counted in full when
  sent and the unfilled part's cost given back once it ends (as every confirmed cancel), the identical-order rule with the take kept in `recent`, shard funding, the stops and every look again):
  - check 11, the slippage limit (`judgeSlippage`), as the close's: more than 3 ticks through the best opposite price now is `slippage`, an empty
    opposing side is `nothing-to-fill`, an unreadable grid is `off-grid`, an unreadable, crossed or locked book is `book-not-live` (until fluffyfiesta's decision 15's
    cut 3 the at-once band, never confirmable for a take);
  - check 13, crossing, **inverted**: a take must cross. A price that does not reach the best opposing price (`wouldCross` false) is **`not-crossing`**
    (a new word): it would fill nothing, and being immediate-or-cancel, would end. A post-only resting order that crosses is still `would-cross`. (Until
    fluffyfiesta's decision 15's cut 1 the extra press was looked at first, `extra-press` without it);
  - the request, above.
- **Never resent.** A stored take has `immediateClose: false`, so a resend would rebuild it as a resting post-only bid. The gateway keeps this run's take
  keys in memory (as it does the closing-only keys): the lookup ends a take of unknown outcome that Kalshi does not hold as not placed, never resent. The
  owner presses Take again with a fresh book.
- **The outcome.** The gateway answers as for any order (`placed` is "accepted", not "filled"). The ticket service then reads the order back as the Close
  does (`readOrder`, up to `CLOSE_READBACK_TRIES` times, a second apart, until its status is not `resting`) and answers `TicketTakeResult`: `refused`
  (a gateway check; nothing sent), `not-placed` (Kalshi refused; nothing placed), `unknown` (may have gone, never resent), `filled` and `partial`
  (`filled` and `left` in 0.01-contract units: what Kalshi filled and what of the order it did not; nothing rests), `none` (nothing filled: the price
  moved or was taken, or it would have traded against the owner's own order), `unreadable` (placed, but how much filled could not be read: the position
  says). The result carries the limit the take was sent at (fluffyfiesta's decision 15 cut 2), and the window's fill text states it as the bound ("at 49¢ or
  better"), never the price it showed.
- **The read-back ends the order** (Kenning's decision 46, amended a third time). An ended read of the placed order (same order ID, status not
  `resting`) is final for an immediate-or-cancel order, so the service hands it to the order tracker (`stepsFromOrderRead`, as the reconciler
  does): a full fill is `executed`, a part fill or none `canceled` with the unfilled count, whose cost (never its fee) is given back as for
  every confirmed cancel. A take that filled nothing is handed over at once; one with fills only once the private feed has delivered them
  (`TAKE_FEED_FILL_WAIT_MS`, 10 s), so never-flip, which needs Kalshi's positions brought up to date past the latest fill the feed
  delivered, never judges an order while the take no longer counts and its fill isn't in the floor; when the wait runs out nothing is
  recorded. The page's answer doesn't wait. The tracker queues the step behind the order's accepted step and the store ends the row as
  soon as it is written (positions.md). An unreadable or still-resting read records nothing, and a read of another order, an `executed` read
  with fewer fills than the order's count, or a `canceled` read with fewer fills than the feed has already delivered answers `unreadable`
  or records nothing: the take stays counted at full size until the feed or the reconciler ends it.
- **The preview** of a take computes everything a resting order's does, priced at the take's limit, with its `slippage` (`limit` with the price in the
  order's side's terms, `nothing-to-fill`, or `unreadable` for an unreadable grid or book; anything but `limit` turns Take off; until fluffyfiesta's decision 15's cut 3
  the at-once band, `atOnceTicketBand`) and
  `wouldCross` read the other way round by the window (false turns Take off). It decides nothing.
- **Not yet known:** whether Kalshi's private feed reports an immediate-or-cancel order that filled nothing (an un-ended take counts at full size as a
  resting order in the exposure caps and the open-orders cap until the reconciler or a lookup ends it: the safe side); the take's fee against `maxFee`;
  the group's acceptance above. The production check settles them.
- **Tests and mutation entries.** `gateway-take.test.ts` has a behaviour test for each rule above. Mutation: one entry for never resent
  (`mutate-gateway-resend.py`), one for the request going resting (`mutate-gateway-send.py`), and the take's tests added to the shared entries for the
  at-once band, now the slippage limit (the press's entry went with the press, fluffyfiesta's decision 15's cut 1), the per-order cap, the identical rule and the group of the market's index; two entries were cut for them (see the docstring of
  `mutate-gateway-checks.py`). The take's price, its `reduce_only` and the group-based telling of a take from a close have tests but no entries (the
  300 cap).

### As built (step 5): moving a resting order

*Money path, 2026-11-28* (fluffyfiesta's decision 26 point 2, fluffyfiesta's decision 29 point 1; [plan.md](plan.md), step 5). One of improvedbroccoli's own resting orders is moved by
Kalshi's amend to a new price, or made smaller, never larger, keeping its key and its Kalshi order ID. The code is the gateway's `amend`
(`packages/core/src/gateway/gateway.ts`, its head comment's "A move"), the ticket service's `amend` and the protocol's `ticket-amend`. The window
sends a move from the chart's drag of an order's line since step 6 ("As built (step 6): orders from the chart").

- **The message.** `ticket-amend` carries the order's key (a lower-case UUID), its new YES price (as the ticket shows every order, in YES terms) and
  the count that should rest after the move (whole contracts). It carries no side (fluffyfiesta's decision 30): any other field is refused (`ticket-amend: unknown
  field`), `postOnly` and `side` included, and the gateway refuses a move with a `side` as `malformed`, so a NO price is never read as a YES one. The
  market and the book side are always the stored order's, never the message's. The answer is `ticket-amend-result`: `amended` (with what the move
  filled and what rests after it, each null when Kalshi didn't say), `refused` (the gateway's word, nothing sent), `not-amended` (Kalshi refused it
  or it was withdrawn: the order is as it was) or `unknown`.
- **The ticket service** finds the order's market among the store's open orders and watches its book for the move's length, as for a place. A
  throw, or an answer it can't read, is `unknown`, never `amended`.
- **Check 0, the order itself,** from the store, in the gateway's turn: one of improvedbroccoli's (`placed-elsewhere`: an order placed on Kalshi's site
  can't be moved), accepted and resting, not an immediate close or a take (`not-resting`), with an order ID (`not-accepted`), and no move of it in
  flight or unknown (`amend-pending`). A gateway without the amend or the store's `addOrderStep` refuses every move `amend-off`.
- **Then the checks of a new resting order,** in the order's own account (`no-subaccount` otherwise), with these differences:
  - at 9, the order is read fresh from Kalshi by its order ID (2 read tokens). It must still rest as stored: its market, its book side, its own key,
    its account when Kalshi gives one, and counts that can be read (`order-changed`; a read that fails or times out is `orders-unreadable`);
  - at 10, the per-order cap is on what has filled plus what will rest (1 contract; 100 while the caps are lifted). A larger count than rests now is
    `amend-grows`, and the same price and count as Kalshi reads now is `no-change`;
  - at 10, the order is left out of Kalshi's resting lists (by its order ID) and the orders in flight (by its key), and judged at what rests now. So
    it counts once in the open-orders cap and at its larger size in never-flip. A move of an order that never-flip already finds too large is refused,
    even toward a smaller size (fail closed); a cancel still goes;
  - a Close's put-back is judged closing-only again in the run that placed it (`not-a-close` once flat); after a restart, as any resting order;
  - the day's cost: the order's new maximum is worked out over the largest price it has had and its largest count (the store's and the move's), with
    the fee from the order's commit on, and never below what the store counts. Only the raise is added to the day's cost against the daily cap
    (skipped while the caps are lifted), on the later of today, the latest date counted and the order's own date. A move to a lower price frees nothing;
  - at 13, a move that would trade at once (a bid to the best ask or through it, an ask to the best bid or through it) is `would-cross`, whatever
    post-only the order was placed with; a crossed or locked book is `book-not-live`;
  - the identical-order rule applies: the moved order, at its new price and count, is judged against the orders of the last 5 s, and counts for the
    next 5 s as a new order would;
  - no cash is moved between shards: Kalshi refuses an amend its shard can't pay for, and the order stays as it was;
  - right before the commit, the store must still hold the order accepted (`not-resting`), then the looks of a new order.
- **The commit is the amended row,** awaited, straight to the store (not through the tracker), before the amend is sent, so the next order's day's
  cost counts the raise. The store's `repeat` (nothing raised) goes on; `after-end` (the order ended meanwhile) is `not-resting`, and anything else
  is `store-failed`. The row stays whatever Kalshi answers: the day's cost only ever rises. The reconciler's own raise (step 7b-iii) then finds the
  order no larger than counted, so nothing is counted twice, and a cancel of an order with an amended row gives nothing back.
- **The send,** outside the turn: `ticker`, `side`, the new `price`, the order's total `count` (what has filled, from the fresh read, plus what
  should rest) and its own `client_order_id`, never a new client order ID. Right before it is signed come create's looks: the stop, the stopping state, the
  error alarm, the trading lock, the trading account, and the group of the order's market still the one checked (a tripped
  or replaced group means Kalshi is cancelling the group's orders). Never resent.
- **The outcomes.** `amended` and `not-amended` free the order for another move. An unknown outcome (a 408, a 5xx, no answer, an answer naming
  another order) holds the order unmoved for the rest of the run, so it is never moved blind; a cancel still goes, and the amended row already
  counts the larger of its two prices. A failed amend (Kalshi's error, or an unknown outcome; not a withdrawal) counts toward the error alarm.
- **The audit log:** one row per move, an `intent` row with the move's own outcome words (`amended`, `amend-refused` with the reason,
  `not-amended` with Kalshi's code, or `amend-unknown`), the order's key and its market, never a price or a count.
- **Tests:** `gateway-amend-checks.test.ts`, `gateway-amend-read.test.ts`, `gateway-amend-money.test.ts`, `gateway-amend-outcomes.test.ts`,
  `ticket-service-amend.test.ts`, the protocol's validator, and replay sequence 13 (a resting bid moved up a cent, then cancelled: the row before the
  amend, the key kept, the day's cost counting the order once at its largest). Mutation: three entries in `mutate-gateway-checks.py` (the row
  awaited before the send, the raise against the daily cap, an unknown move holding the order).
- **Settled by the production check of 2026-11-29** ([orders-check-2.md](orders-check-2.md), D3): Kalshi keeps the order ID and the client order ID
  after an amend that sends the order's own `client_order_id` and no new one. **Still unverified:** whether an amended post-only order stays
  post-only, which Kalshi doesn't report back ([kalshi-facts.md](kalshi-facts.md), "Amend V2").

### As built (step 6): orders from the chart

*Money path, 2026-11-28* (fluffyfiesta's decision 26 point 5, fluffyfiesta's decision 29 point 2, fluffyfiesta's decision 30; fluffyfiesta's decision 15 cut 5; [plan.md](plan.md), step 6). A click on the
chart, the ladder or the grid fills the ticket, or, with One-click armed, places at once; an own order's line can be dragged to move it, its ✕
cancels it, and the position's Close closes. The chart only reports what was done; a pure module decides, and the components draw what it returns.

**The intent** (`packages/ui/src/ticket/chart-intent.ts`, `chartIntent` and `cellIntent`). It turns one chart action into one order intent, or a
refusal, and `dispatchChartIntent` hands the intent to the one call it names.

- **A click only buys** (fluffyfiesta's decision 26 point 5). Its price is first read in YES terms: in the NO view it is mirrored (100% less the price). Then:
  - at or below the best YES bid, it buys YES at that price;
  - at or above the best YES ask, it buys NO at 100% less the price (an offer on YES);
  - strictly inside the spread, it is refused.
- **The price is rounded to whole cents away from the market** (`CENT_GRID`, 1¢ to 99¢): a bid's YES price down, an offer's up. So the order is
  never more aggressive than the point clicked and never crosses the book it was read against. The gateway still checks the market's own grid.
  A price past 1¢ to 99¢ is refused.
- **No sound book, no click:** both a bid and an ask must be there, the book neither crossed nor locked.
- **The second click of a double click is ignored.**
- **Unarmed, a click fills the ticket and sends nothing;** armed, it places, with the ticket's count and post-only toggle (a count that doesn't parse
  is refused).
- **A drag moves the line's one own order,** armed only, to the new YES price (fluffyfiesta's decision 30: a move carries no side), keeping the count that rests
  now. It is refused:
  - for a line of orders placed elsewhere, or for the position;
  - for a line that merges several orders;
  - while the account view is stale;
  - for a move that would trade at once: a bid to the best ask or through it, an ask to the best bid or through it.
  A drag released at the order's own price does nothing.
- **Grabbing a line** (`chart/order-handles.ts`, `lineGrab`; the owner's note on the gate's run, 2026-11-29: at 4 px a line was hard to grab).
  Armed, a press within 8 px of a line grabs it, the nearest line of own orders first, and is never a click, so a missed grab never places a new
  order (unarmed, a press off a box is a click, which fills the ticket). An own order's line is 2 px thick. The cursor turns to up and down
  arrows within reach of a line a drag would move, and shows not-allowed within reach of one it would refuse.
- **A line's ✕ cancels the line's own orders,** one cancel per order key, armed or not: a cancel only ever reduces what rests.
- **The position's Close,** armed only, is the ticket's one-action Close.
- **A ladder or grid price cell** (`cellIntent`) follows the same rule, at that row's market: the second click of a double click is ignored,
  unarmed it fills, armed it places the cell's buy at the count that market's own ticket reported. A market whose ticket isn't shown has no
  count, so its armed click is refused: a ticket never carries a size to another market.
- **A refusal** shows as a short note on the chart, in plain words with no ticker, key or price ("Inside the spread: click below the bid or above the
  ask."). It sends nothing. An unarmed click that fills the ticket says so in the same place ("Ticket set: buy YES at 48¢; nothing sent."). The
  note is drawn above the chart's canvases and lasts 6 s.
- **The market a click is judged against is drawn across the chart** (`chart/market-lines.ts`): the live book's best bid and ask now, two dashed lines
  in their sides' colours, their prices on the axis, in the view's terms, and only on a book a click is judged against (both sides, the bid below the
  ask). The fitted price axis takes them in, so they are never off the plot. The chart's bid and ask lines are their history, so a click between
  them in the past is not inside the spread now (the owner's checkpoint, 2026-11-28).

**One-click** (`packages/ui/src/ticket/one-click.ts`).

- **One state for the window, for the session:** not per tab, in memory only, never saved. A reload or a restart starts disarmed.
- **The chart toolbar's One-click chip** arms and disarms it (`chart/OneClickChip.tsx`).
- **While armed, a red ONE-CLICK marker** shows in the status line, beside the keys chip (`OneClickMarker.tsx`); a click on it disarms
  ([stopping.md](stopping.md), "The status markers").
- **Any stop disarms it and blocks arming:** a press of the kill switch under way (`stopping`), an order group tripped or not known to be live (a shard
  still being checked, or no shards read, counts), the trading lock, the core not ready. A stop whose state isn't known counts as the stop (fail closed). `App.tsx` watches them through
  `oneClickStopsFromStatus`; a kill switch press disarms at the press (`KillSwitch.tsx`). Clearing a stop never re-arms, so One-click is on only
  when the owner last chose it with every stop clear. The chip arms against the stops as they stand at the press, not as the chip last drew them.

**The ticket controller** (`TicketController` in `ticket/TicketPanel.tsx`) is the tab's, owned by `event-tab/EventTab.tsx` and shared by the ticket,
the chart, the ladder and the grid.

- **An armed click is previewed first** (`oneClickPlace`). It is sent only when the preview of that very order is fresh and ok, says it would not
  fill at once, would let Send, and the tab's post-only toggle hasn't changed since the click, and One-click is still armed once the preview has
  answered (a disarm during the preview stops it). Otherwise nothing is sent and the ticket is filled with the click's side and price, so it
  shows why.
- **A place in flight for the market, or a hold after an unknown outcome, holds the click:** nothing is sent and nothing is filled.
- **The move** (`amend`) sends the protocol's `ticket-amend` ("As built (step 5)"): one move per order at a time, and none while that order's
  cancel is in flight. The market's move note says what the last one came to.
- **The cancel** shares one in-flight set with the ticket's Cancel button, so an order is never cancelled twice at once.
- **The chart's Close** (`closeFromChart`) goes only when the last state heard offered the Close, by the ticket button's rule.

**The 900 ms fill-click guard is gone** (fluffyfiesta's decision 15 cut 5): `FILL_CLICK_GUARD_MS`, its layer and `packages/e2e/ticket-fill-guard.e2e.ts` are
removed. A ladder or grid click fills the ticket when unarmed and places when armed ("Filled from the ladder or the grid").

**The chart's handles** (`chart/CandleChart.tsx`, `chart/order-handles.ts`).

- **Each line of own orders has a ✕ box at the pane's left edge.** The library draws each price line's label at the right edge, over anything
  there. The position line has a Close box there while armed; lines placed elsewhere have none.
- **A handle acts on release, not on press** (the review's blocking fix, approved by the owner on 2026-11-28): the press only remembers it, and it
  acts when the release comes within 3 px with no pan or zoom between and no move past 3 px on the way, on the same handle, on the same market
  and view, a cancel's line still standing for the same orders. A double click's second click does nothing.
- **A press inside two handles' boxes acts on none** (the review's other blocking fix, approved with it): the chart says "Two handles overlap
  here: zoom in or use the ticket." So an order's ✕ drawn over the position's Close can never send the Close.
- **A click** is a press and a release within 3 px, with no pan or zoom between and no move past 3 px on the way; a press on an axis isn't one.
  Every pointer event is read in whole pixels, as the click's own are, so a drag released at a height gives the price a click there would.
- **Armed, a press near any owner line is never a click:** it drags the nearest line of own orders, and a press near only a line placed elsewhere or
  the position is refused on release (`not-own`, with its note). So an armed press on an order's line never places a new order beside it.
- **An armed press on an own line starts a drag.** A dashed ghost line shows the snapped price; the release moves. Escape, a lost pointer, the
  window's blur, a disarm or a change of market or view abort it, a release off the plot does nothing, and every way out restores the chart's pan
  and zoom.

**Where an own order is shown.** The account view (`packages/core/src/account/account-view.ts`) shows each own open order at the price and count
Kalshi's resting list of the same read gives it (its YES price and `remainingCount`), found by its order ID or else a client order ID equal to its
key, resting in its market. So a moved order shows where it rests, and a further move starts from there. When it isn't listed, the list can't be
read, or the listed price or count isn't usable, the stored ones show. The ticket shows its own orders the same way (`ticket/ticket-orders-shown.ts`).
This was step 5's review finding, written into plan step 6.

- **Tests:** `chart-intent.test.ts`, `one-click.test.ts`, `TicketPanel.test.tsx`, `order-handles.test.ts`, `owner-lines.test.ts`,
  `ticket-orders-shown.test.ts`, the account view's tests (`account-view.test.ts`), and the window's script `packages/e2e/chart-orders.e2e.ts`.
  The script's 14 cases include the review fixes: a handle on release, overlapping handles, a press near a line that isn't the owner's, a
  wandering press, a drag released off the plot, the drag's exact price, and a double click on a ✕.
  Mutation: `tools/mutation/mutate-chart-intent.py`, 15 entries in five groups (the click, the NO view, the drag, the arm, the armed click), which
  brings the phase to its cap of 345 (fluffyfiesta's decision 29 point 3); the review fixes are pinned by their unit and Playwright tests. Its
  docstring lists what is left out on purpose and why (the refusals' texts, the cancel's and the Close's armed rules, whose guards have their own
  entries).
- **Unverified until the production check** ([plan.md](plan.md), step 7, part 2): the orders from the chart in production.

### As built (step 9a): the frame

*Money path step 9a, 2026-11-18* (KaDesk's decision 34). The code is the gateway (`packages/core/src/gateway/gateway.ts`). Step 9 comes in five parts (KaDesk's decision 34 point 1); this is the first, so some of the checks above are still to come, as marked.

- **What it takes.** An intent: a market, yes or no, buy or sell, that side's price ($0.0001, 1 to 9999) and a count in whole contracts. Step 9a sends only a resting order: post-only, good-till-cancelled, with `cancel_order_on_pause` and `taker_at_cross`. An intent of any other shape is refused (`malformed`). An order that would fill at once is refused by Kalshi as post-only, never filled; from step 9e-i the gateway also takes an immediate close (see "As built (step 9e-i)"), and from fluffyfiesta's decision 15's cut 4 a resting order goes without post-only when its intent says exactly `postOnly: false` (see "`post_only` and orders that fill at once").
- **Its checks, in the working order** (KaDesk's decision 34 point 4: a refusal names the first that failed):
  1. a simulated run, and any environment but production, sends no order (`simulated`; decision 41: in production the app's orders are live, with no switch; [stopping.md](stopping.md), "Production only"); then the trading key's own limit (`cancels-only`); from step 12b, the trading account, read once for the whole order (`no-subaccount`; see "As built (step 12b)"); from step 13b, the caps' lift, read once with the account ("The caps", "As built (step 13b)"). From step 9c-iii until KaDesk's decision 60 the $30 ceiling was judged here;
  2. a press of the kill switch under way (`stopping`; decision 43); from step 9c-iii, the error alarm (see "As built (step 9c-iii)"), except an immediate close (decision 47);
  3. the trading lock (`locked`): from step 9c-iii, set, or not told yet by main, refuses (fail closed; see [stopping.md](stopping.md), "The trading lock"), except an immediate close (`kind` `close`, a resend of a stored close included; decision 43, 65a);
  4. the order group: some index has a saved, untripped group (`no-order-group`; Kenning's decision 39); the order carries its market's index's group, picked at 9;
  5. to 7. the pauses, the netting setting and the clock: step 9c-i (see "As built (step 9c-i)");
  8. the live-feed guard's private half: the private feed is live (`private-feed-down`). Step 9c-ii adds its freshness and the book's half (see "As built (step 9c-ii)");
  9. the order's shape: the market is read fresh and must be `active` (`market-unreadable`, `market-not-active`); from Kenning's decision 39 an order that isn't an immediate close takes the order group of its market's exchange index, which the market must say: a market that doesn't say its index, or an index with no saved, untripped group, refuses `no-order-group` (KaDesk's decision 53's `other-exchange-index` is gone); with the price on its tick grid as Kalshi takes it, the wire's YES price (`off-grid`; bands that can't be read refuse too);
  10. the caps, all but never-flip and the per-order cap skipped while the caps are lifted (step 13b, KaDesk's decision 59), and the per-order cap then 100 contracts (KaDesk's decision 61): 1 contract an order (`per-order-cap`); then never-flip and the market, event and open-orders caps (step 9b-ii, below); then the day's cost, only once the day's orders are known (the order reconciler is ready: `orders-not-checked`), at the order's maximum cost and fee (`unpriced` when the fee can't be worked out), against $10 (KaDesk's decision 54 point 2, again since step 12b; $30 from the gate's round trip until then; KaDesk's $100 cap in demo, its fluffyfiesta's decision 42, went with the demo code, Kenning's decision 28), counting only the orders of the order's own account (KaDesk's decision 58 point 1), for the local date it counts against: the PC's, or the latest date any order was counted against when that is later, so a clock set back never opens a new day (`daily-cap`; `store-failed` when the store can't be read).
  11. the book read again and guarded (`book-not-live`), then, for a take or a Close, the slippage limit (see "The slippage limit"); from step 9c-ii until fluffyfiesta's decision 15's cut 3 the price band (see "As built (step 9c-ii)");
  12. the identical-order rule: the same market, book side, yes price and count as an order committed within the last 5 s, timed from its commit (`identical`). Comparing on the wire catches a NO buy and the YES sell it equals;
  13. the crossing test (`would-cross`, for a post-only resting order since fluffyfiesta's decision 15's cut 4; a take's `not-crossing`); there is no extra press (fluffyfiesta's decision 15, cut 1; step 9e-i had one); then the shard funding step, for a new resting order (see "As built (shard funding)"). Until fluffyfiesta's decision 15's cut 2 a native confirmation (step 9e-ii) was asked after it (14b), so cash could move for an order the owner then declined; nothing asks now ("Native confirmations: gone");
  14. the request rate: the order client's write queue;
  15. the commit: the stopping state, the group, the private feed and the day's orders are looked at once more (the error alarm, the trading lock and the trading key's own limit too; from step 9c-iii until KaDesk's decision 60, the balance read's age, `balance-stale`), since the reads took time; then the order is committed with its maximum cost and fee (`store-failed` when it can't be), and only then sent.
- **One order at a time.** The checks and the commit run for one intent at a time, in the order they came, so two orders can't pass on the same day's cost. The send runs after the commit, outside that turn: the next order counts a sent one as committed. An order placed elsewhere that the reconciler adds between a check and the commit can take the day a little past the cap ($10); it was placed anyway, and the cap can't stop it.
- **The reads have a deadline.** Each read the checks make (the market, its fee, the day's cost) answers within 20 s, or the order is refused (`market-unreadable`, `unpriced`, `store-failed`) and the late answer is ignored, so a stalled read can't hold every later order. The gateway's market and fee reads go at the order path's own tier, ahead of the owner's interactive reads and the background ones. The commit has no deadline: it is never abandoned.
- **A commit that fails** may still have landed, if the store's call timed out while its worker wrote. The order is looked up once by its key, within 5 s: one the store holds is ended `refused`, code `not-sent` (improvedbroccoli never sent it), and one the lookup can't settle is left to the order lookup (step 9d-i, below), with its own line. Nothing is sent either way.
- **The send.** Right before the create is signed, the order client asks whether it may still go: no press of the kill switch may be under way and the group of the order's market index still the one it carries (Kenning's decision 39), or it's withdrawn, nothing sent. The answer becomes the order's steps, written through the order tracker in order with the private feed's: accepted, refused (only when that proves nothing was placed, KaDesk's decision 27) or unknown. The caller hears `not-placed` only when nothing was placed is proved; any other refusal, an unknown outcome and a throw after the create are `unknown`, as the store has them. A refusal that names the group goes to the keeper too: `exceeded_order_group_contracts_limit` is a trip, `order_group_not_found` a replace of that index's group (at most once a minute, KaDesk's decision 53 point 2, on every index since Kenning's decision 39: the order went to its market's own shard). An unknown outcome is looked up before any resend ("As built (step 9d-i)", below).
- **Cancel.** One of improvedbroccoli's own orders, by its key, once Kalshi has given it an order ID: from the store, or, while the store has no order ID for it yet or can't be read, from what this run's send was answered. An order the store holds as ended isn't cancelled. `cancel-asked` is written, then `canceled` only when Kalshi confirms. Cancels face none of the checks; only a gateway that has stopped (at quit) refuses them.
- **Lines** are fixed phrases: the reason, the outcome and Kalshi's code; never a ticker, a price, an ID or a key.

### As built (Kenning's decision 39): one order group per exchange index

*2026-11-23* (Kenning's decisions 6, 18, 39 and 40). The code is the gateway (`gateway.ts`), the keepers (`packages/core/src/order-group/group-keepers.ts`, one `group-keeper.ts` slot for each of indexes 0, 2 and 3) and the ticket's words (`packages/ui/src/ticket/ticket-model.ts`). The rules for the groups themselves are in [stopping.md](stopping.md), "The order group, Kalshi's backstop".

- **The gateway's `groups`** (what the core gives it) is the keepers' view: `orderGroupId(exchangeIndex)`, that index's saved, untripped group or nothing; `hasGroup()`, whether any index has one; `onOrderRefused(orderGroupId, code)`, a refusal that names a group, which goes to that group's slot; and `isTripped()`, true when any slot is tripped. `hasGroup` and `isTripped` are optional, and a `groups` without `isTripped` counts as tripped (fail closed).
- **Check 4** is early: a resting order, with `hasGroup` answering anything but a plain true or throwing, is refused `no-order-group`. With `hasGroup` absent, check 9 decides.
- **Check 9 picks the group,** once the market is read and its shard is judged not paused:
  - a resting order's market must say its exchange index (`exchangeIndexGiven`) and the index must be a whole number from 0 to 1000, or the order is refused `no-order-group`;
  - the order carries `orderGroupId(index)`; none, or anything but a non-empty string, is `no-order-group`;
  - an immediate close carries no group, as before. `other-exchange-index` is gone from the refusals.
- **The checked order keeps its index.** The look before the commit and the send's last look (`mayStillSend`) compare `orderGroupId(index)` with the group the order carries, and a group that has changed since withdraws the order, nothing sent. A resend reads the market again and picks again, and sends nothing when the group no longer matches.
- **The ticket's preview doesn't judge the group;** the gateway does, at the place. The preview's `other-exchange-index` check is gone.
- **The refusal words** (`ticket-model.ts`):
  - `no-order-group`: "improvedbroccoli has no order group for this market's exchange shard (it keeps them on shards 0, 2 and 3, and the market must say which shard it is on)". It also covers a market that doesn't say its shard, and index 1 (combos), which never get a group;
  - `insufficient_balance`, Kalshi's `400`: "Kalshi says the cash on this market's exchange shard doesn't cover the order (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi's site)";
  - `insufficient_shard_balance`, Kalshi's `404`: "Kalshi says there is no cash on this market's exchange shard (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi's site)".

  Kalshi checks cash per shard and never moves it for an order sent through the API ([kalshi-facts.md](kalshi-facts.md), "Exchange indexes (shards)"). Until the shard-funding step Kenning moved none either, and the owner kept cash on shards 2 and 3 for trading there (Kenning's decision 40); from that step improvedbroccoli moves cash itself ("As built (shard funding)", below), and these two words are what Kalshi says when its own check still refuses (the cash view couldn't be read, or went stale). improvedbroccoli shows both as Kalshi's own words. A `400 insufficient_balance` is a refusal that proves nothing was placed, so the ticket shows it as not placed. A `404 insufficient_shard_balance` doesn't prove that: the gateway keeps it as an unknown outcome and looks it up before any resend ("As built (step 7a)", below), and the ticket's `unknown` place result (and a close's) carries the code when it is a plain lowercase word, so the window says Kalshi's words and still says the order may have gone (look at the orders list before trying again; for a close, check the position).

### As built (shard funding): improvedbroccoli moves cash between shards itself

*2026-11-23, Kenning's decision 42 and its amendment (the owner's answers on the step's design; Kenning's decision log).* Kalshi checks cash per exchange shard and doesn't move it for an order sent through the API ([kalshi-facts.md](kalshi-facts.md), "Exchange indexes (shards)"). So when an order's shard can't pay for it, improvedbroccoli moves the cash there first, and sends the order only once the cash shows. The code is `packages/core/src/funding/` (the limits, the journal, the transfer client, the cash view, the watch, the plan, the mover, the floor, and `funding.ts`, which joins them), the gateway's step (`gateway.ts`), the order client's guard (`kalshi/orders.ts`) and the wiring (`core-control.ts`). All of it is guarded and on the money path. What stops a move is in [stopping.md](stopping.md) ("Shard funding: what stops a move"). The keys are in [desktop.md](desktop.md) ("Keys"). The step's production check is in [checkpoints.md](checkpoints.md).

**What it is, in short.** One kind of move: Kalshi's intra-account transfer (`POST /portfolio/intra_exchange_instance_transfer`), between any two of shards 0, 2 and 3, never shard 1 and never the same shard twice. improvedbroccoli calls no other transfer. It moves cash for two reasons only: an order that its shard can't pay for, and the floor on shards 2 and 3. It never moves cash back by itself.

- **The limits** are constants in `limits.ts`; changing one is the owner's decision, as with the daily cap.
  - **$25** the most in one move. **$100** the most moved in a day (the PC's local date). Amounts are whole centicents ($0.0001, Kalshi's unit).
  - **The floor:** $10 on shards 2 and 3, nothing on shard 0. No move takes a shard below its floor, or below what its resting orders hold.
    **While the caps are lifted** (Kenning's decision 55's lift from the status line), **every floor is none** (Kenning's decision 61, the owner's rule of
    2026-11-25): shards 2 and 3 give all their available cash to an order on another shard, and aren't topped up. When the lift ends the
    floors are $10 again and the top-ups resume from shard 0's free cash. The lift is read fresh at each use (`floorOf` in `limits.ts`);
    one that can't be read keeps the floors, as the gateway keeps the caps. *Production check, 2026-11-25 (`b158694`):* with the caps
    lifted, an order on shard 0 needing more than its cash was funded by a move from a shard at its $10 floor, complete in 0.8 s
    (14:10:31); Kalshi then refused the order for its tripped group (Kenning's decision 62), not for cash.
  - **A top-up fires only when a shard is $1 or more under its floor.**
  - **An order waits 6 s** for its moves, set by the owner from the production check (Kenning's decision 45: each move took 0.7 to 0.8 s, and an order's whole wait about 4 s, mostly cash reads). A move's cash counts as possibly not yet visible for 15 s after the move completes (a guess, for the same check to measure).
  - **Two settings can only lower a limit,** and are for the production check, run by the owner or by Claude at the owner's word: `IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO` (a whole number of micro-dollars from 0 to $10) lowers every floor, and `IMPROVEDBROCCOLI_FUNDING_WAIT_MS` (1 to 6,000) shortens the order's wait. Anything else, a larger value included, is ignored and logged as a fixed phrase.
- **Funding exists only in a real production run with a data folder.** A simulated run has none, and the gateway then has no funding step at all. Whether it acts depends on the keys held at each use.

#### Where the step sits in the gateway

- **After check 13** (the would-cross test; the extra press that was looked at there went with fluffyfiesta's decision 15's cut 1), and after every other check that refuses without moving cash (the caps, the book and the slippage limit, the identical-order rule, the shape), so an order that would be refused anyway moves nothing. Before the last look at the stops and the commit.
- **Only for a new resting order.** It skips an immediate close, a resend (the order was checked once already) and a closing-only order (the one-action Close's put-back: it only reduces a position, so it needs no new cash; the owner's decision, 2026-11-23).
- **The question is `assess`:** does the order's shard hold the order's largest cost plus its largest fee (`maxCost + maxFee`, as check 10 counts them)? An unpriced order never gets here. `assess` runs within the 20 s read deadline.
- **What "holds the cash" means.** The shard's available cash is Kalshi's cash on that shard (the primary account's per-shard balance, read with the read key), less:
  - each resting order on that shard, at its largest cost plus its largest fee;
  - improvedbroccoli's own orders in flight (committed, not yet on Kalshi's list), counted on every shard, since their shard isn't known there (the safe side);
  - cash improvedbroccoli has just moved out of the shard that its balance may not show yet.

  Kalshi's parts are cached for 30 s and read after the latest fill plus a margin. They are dropped at each fill and each ended move. improvedbroccoli's own orders and the journal's pending moves are read on every call, so an order committed, or a move sent, after a cached read is always counted. A resting order with no shard, or a fee that can't be known, makes every shard's view unreadable.
- **Its answers.**
  - **`skip`:** funding doesn't apply and the order goes on exactly as before. The reasons: no money key, the trading account isn't the primary (0), the shard isn't 0, 2 or 3, funding hasn't started, **or the shard's cash can't be read** (the owner's decision, 2026-11-23: Kalshi's own cash check stands, and a move would be a guess). A change to or from "unreadable" is logged once.
  - **`enough`:** go on.
  - **`short`:** the two passes, below.
  - A throw, a timeout or any other answer: `funding-unreadable`.

#### The two passes

1. **Pass 1** finds the shortfall and ends the turn with a request to fund (as, until fluffyfiesta's decision 15's cut 2, a native confirmation ended it with an ask). The move runs outside the gateway's one-at-a-time turn, so other orders aren't held while it waits.
2. **Before the move,** the gateway looks at its own stops. Any of them refuses the order with that stop's word, and nothing moves.
3. **The move** (`moveFor`) has its own deadlines. The gateway gives it 90 s at most; past that it refuses `funding-unknown` (the move may still complete).
4. **Pass 2** is the whole gateway again, marked funded: every read fresh, every stop looked at after the wait. If the shard still shows too little, it refuses `funding-short`. **An order never asks for a second move.** (Until fluffyfiesta's decision 15's cut 2, a confirmation's own second pass was marked funded too.)

An order refused after its cash moved leaves the cash where it went. The floor keeps shards 2 and 3 at their floor, and the owner moves any excess back by hand on Kalshi's site.

The gateway's two lines are fixed: `gateway: an order waits for cash to be moved to its shard` and `gateway: cash was moved for an order; it is checked again`.

#### What an order waits for

The wait is 6 s, counted from the moment the gateway hands the order to the mover. All of this fits in it:

1. A fresh read of the shard's cash. Enough: done. Past the deadline already: `funding-timeout`. A read that fails here (the first look, outside the turn, found the shard short) refuses `funding-unreadable`: only the first look's unreadable view lets the order go on with no move.
2. **Moves already on their way to the shard** (journal states `intended` or `accepted`) are joined, not repeated. A move to the shard whose outcome is unknown refuses `funding-unknown`.
3. **The checks:** a shard that isn't funded, or any stop (below), refuses `funding-off`. The gateway then shows its own stop's word if it sees one.
4. **A move to this shard that completed within 15 s** is cash to wait for, never a reason to move again.
5. **The plan** (below). Then the deadline is looked at again, so a late order sends nothing.
6. **Each move:** the stops again, the deadline again, a last check that the move is allowed (both ends funded and different, at most $25, a whole centicent), the journal write, then the send. Moves go one after another.
7. **Each move must complete** before the deadline. A timeout refuses `funding-timeout`; the move is not abandoned (the watch follows it, and the floor sees its cash). A move that ends `lost` or `refused` refuses `funding-unknown`; one that Kalshi failed (`failed`, decision 28) refuses `funding-refused`.
8. **Then improvedbroccoli reads the shard's cash again** (fresh, every 250 ms) until it shows the need. At the deadline: `funding-short`. Only then is the answer `moved`, and pass 2 runs.

**One planning-and-sending at a time.** Two orders, or an order and the floor, can't plan the same cash twice: the second sees the first's `intended` entry as cash on its way and joins it.

#### The plan: sources, the day, Kalshi's flags

The plan (`plan.ts`, with the split in `limits.ts`) turns the uncovered shortfall into moves, or refuses all of it before any move. It never part-funds an order.

- **The sources** are the funded shards other than the destination. Each is read fresh. A source gives only its free cash: its available cash less its floor (shard 0 has none), down to a whole centicent. A source that can't be read is left out; if none can be read, `funding-unreadable`.
- **The day:** $100 less what has been moved today. A refused move gives its amount back; every other entry counts, `unknown`, `lost` and `failed` ones included (a failed one: the owner's 14a, decision 28). A journal that can't be read is `funding-unreadable`.
- **The split.** The shortfall is rounded up to a whole centicent. If it is more than what is left of the day: `funding-limit` (checked first). Cash is taken from the source with the most free cash first, then the next, in moves of at most $25 (a $60 shortfall from one source is $25, $25 and $10). If the sources can't cover it: `funding-source`.
- **Kalshi's transfer flags** (`GET /exchange/status`, read fresh, once for each distinct source): the top-level flag and the flags of both shards must each be exactly true, with each shard listed once. A false for a shard other than 0 is read once more a second later. Anything else, a failed read included, is `funding-paused`, and no move is made.

#### The floor

A background loop (`floor.ts`) asks the mover to top shards 2 and 3 up to their floor, one after the other, never two checks at once. It makes no move itself.

- **It starts** once the core holds the money key and the primary account, and has read Kalshi's exchange status once.
- **It checks** after each fill, each ended move and each time the order path's pass 2 finds a shard short, at once when the core is told a press started or ended, the trading lock changed or a group tripped, and every 60 s. While moves are stopped it tries again every second, so it resumes within a second of the stop clearing.
- **A top-up** (journal reason `floor`) goes only when the shard is $1 or more under its floor, by a fresh read, and never while the
  caps are lifted (the floor is none then, Kenning's decision 61). It sends nothing while a move to the shard is unresolved, or completed since the read began, or completed within 15 s: the shard is held off until a read that began after the move's cash could show. It doesn't wait for the move to complete.
- **Cash that builds up** on a shard (profits settle there) is returned to shard 0 by hand on Kalshi's site. improvedbroccoli makes no return move.

#### The journal

`<data folder>/funding/journal.json` (`funding-store.ts`) is the write-ahead record of every move, and the only record improvedbroccoli keeps: **there is no audit row for a move** (the audit table has no amount column), and funding writes nothing to the ledger, which keeps its own hourly copy of Kalshi's transfers ([ledger.md](ledger.md)).

- **An entry:** the move's ID (the UUID sent as Kalshi's `client_transfer_id`), from, to, the amount, the date it counts against, when it was asked for, the reason (`floor` or `order`), the state, Kalshi's transfer ID, the time it completed and, for a refusal, Kalshi's code. States: `intended`, `accepted`, `complete`, `refused`, `unknown`, `lost`, `failed`. `complete`, `refused` and `failed` are final.
- **Write-ahead.** An entry is written `intended` and flushed to disk **before** its request is sent. A write that fails sends nothing (`funding-unreadable`). An update that fails after a send leaves the entry counted and the move followed.
- **A refusal gives the amount back only from `intended`,** and only when it proves nothing moved (Kalshi's answer, or a local refusal). `unknown`, `lost` and `failed` stay counted.
- **The date never goes back.** A clock set back doesn't open a new day. The latest date is kept in the file, so pruning (after 14 days, counted from the journal's own latest entry, never the wall clock; an unresolved entry is kept) can't lose it.
- **A damaged journal blocks the day.** One restored from a backup (up to an hour old: recent moves may be missing) or started empty no longer knows the day's total, so moves are blocked for that date (`journal-blocked`), also after a restart. The next date unblocks. The funding line says so.
- **A transfer on Kalshi that differs from its entry** (amount, source or destination) blocks the day in the same way, and is logged once.
- **The file's safety** is the other stores': a temporary file, a flush, a rename, `.bak` copies and a damaged file kept as `.bad`.

#### Idempotency: a move is never resent

- **Each move has a fresh ID,** journalled before it is sent. The transfer client refuses an ID it has already sent in this process.
- **A move is never sent twice,** whatever the answer. The answer is `accepted` (Kalshi gave a transfer ID), `refused` (Kalshi's 400, 401, 403, 404 or 429, or a local refusal: nothing was created) or `unknown` (a timeout, no answer, a refused redirect, a 5xx, a 408, a 409, a body that can't be read, anything else). An unknown move is looked up by its ID and never repeated. A 409 says a transfer with that ID exists; it stays `unknown` until the lookup finds it.
- **The watch** (`watch.ts`) follows each move to its end.
  - An accepted move is polled by its status: every 300 ms for 3 s, then every second for a minute, then every 15 s, never ending while it is pending. Kalshi's states are `pending`, `complete` and, from 2026-12-03, `failed`: refused after it was requested, its amount back on the source shard. A move read or found `failed` ends `failed` (decision 28): never resent, counted against its day, no longer cash leaving its shard; the floor asks for no top-up for 60 s, then looks again (the owner's 15a and 18a).
  - A not-found for an ID Kalshi just gave isn't "gone" (reads lag): it is read three more times, a second apart, before the move is `unknown`.
  - An `intended` or `unknown` move is looked up in Kalshi's transfer list by its ID, every 2 s for 60 s (up to 5 pages of 500; the list's order is unverified). Found, it is followed. Not found in a **whole** read of the list, it is `lost`. A `lost` move is never resent and stays counted.
- **At start,** every unresolved entry is followed again, even with no money key, so the day's total stays true. A move pending over 30 minutes shows as stuck on the funding line.
- **The order's own rules are unchanged** ("The order ID and the retry rule"). Funding adds no resend of an order, and a funded pass is a new pass of the whole gateway.

#### Every fail-closed branch

Anything that can't be read or checked sends no move. The one case where the order goes on is an unreadable cash view, because Kalshi checks the cash itself.

| What | Result |
| --- | --- |
| A stop is set when it is looked at: before the move, before planning, before each move's journal write, inside the transfer client's queue right before the request is signed, and after the wait | No move, or the move is withdrawn with nothing sent. `funding-off`, and the gateway shows its own stop's word |
| A stop that throws, or "not told yet" | Counts as a stop (`stopping`) |
| No money key, or the account isn't 0 | `skip` for an order; no floor |
| The order's shard's cash can't be read | The order goes on with no move |
| Another shard's cash can't be read | That source is left out; none left: `funding-unreadable` |
| The journal can't be read or written, or the day's total isn't known | `funding-unreadable`, nothing sent |
| The journal is blocked for the day | `journal-blocked`: no move |
| Kalshi's flags false, unreadable or listed twice | `funding-paused` |
| The order's wait has run out before sending | `funding-timeout`, nothing sent |
| A planned move that isn't between two funded shards, is over $25 or isn't a whole centicent | `funding-unreadable`, nothing sent |
| An amount over $25 reaching the transfer client | Refused locally (`bad-request`), nothing sent |
| A move's outcome is unknown | `funding-unknown`; followed, never resent |
| The money key can't sign (none, a clock that isn't a number, a signer that throws, a stopped client) | Refused locally, nothing sent |

#### The refusals, and what the ticket says

Nine words, each a `GatewayRefusal`. The ticket's sentences are in `packages/ui/src/ticket/ticket-model.ts`.

| Word | When | The ticket says |
| --- | --- | --- |
| `funding-off` | A stop, no money key, the shard isn't funded, or the journal is blocked | "improvedbroccoli can't move cash to this market's exchange shard right now (its key can't move cash, moves are stopped, or its funding journal was damaged today); the order wasn't sent; move cash by hand on Kalshi's site" |
| `funding-paused` | Kalshi's flags say transfers are paused, or couldn't be read | "Kalshi says cash moves are paused for this market's exchange shard (or improvedbroccoli couldn't read that); the order wasn't sent" |
| `funding-unreadable` | A figure the move needs can't be read (the journal, the day's total, every source), or the gateway's own question failed | "improvedbroccoli couldn't read the cash on this market's exchange shard; the order wasn't sent" |
| `funding-limit` | The shortfall doesn't fit what is left of the $100 day | "this order needs more cash moved than improvedbroccoli may move today ($100) or than its shards can spare; move cash by hand on Kalshi's site" |
| `funding-source` | The other shards' free cash can't cover it | "improvedbroccoli's other exchange shards don't hold enough free cash (above their floors and what their orders hold) to fund this order's shard; the order wasn't sent; move cash by hand on Kalshi's site" |
| `funding-refused` | Kalshi refused the move, or failed it after accepting it (decision 28), or the transfer client refused it locally before sending (a bad request) | "Kalshi refused moving cash to this market's exchange shard; the order wasn't sent" |
| `funding-timeout` | The 6 s wait ran out | "moving cash to this market's exchange shard is taking too long; the order wasn't sent. The move may still complete" |
| `funding-unknown` | A move's outcome is unknown or it ended `lost`, or the gateway's 90 s ran out | "improvedbroccoli couldn't tell whether the cash move went through; it's being looked up, and the order wasn't sent" |
| `funding-short` | The moves are done but the shard doesn't show the cash, or pass 2 found it short | "this market's exchange shard doesn't show enough cash for the order (a cash move may have just finished); the order wasn't sent" |

**Stops win over funding's words.** When an order would be refused with a funding word, the gateway first looks at its own stops, in this order, and refuses with the first it sees: `stopped`, `stopping`, `locked`, `cancels-only`, `group-tripped`. A look that throws counts as the stop it looks for. The audit row of a refused order carries the reason as its code, as every refusal's does.

Kalshi's own two cash refusals, `insufficient_balance` and `insufficient_shard_balance`, still happen when the cash view said `skip` or was stale. Their ticket words now end "improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi's site".

#### The stops

A press of the kill switch, the trading lock, a tripped order group, a missing money key or a key held for cancels only, the journal's block and shutdown each stop every move, the floor's included. A move Kalshi has already accepted can't be stopped. See [stopping.md](stopping.md) ("Shard funding: what stops a move").

#### What is logged

Fixed phrases with the prefix `funding: `: never an amount, a shard with an amount, an ID, a header or a key. Kalshi's code is logged only when it is a plain lowercase word. The lines say that a move was requested, accepted, completed, refused or withdrawn, that an outcome is unknown and being looked up, that the journal couldn't be written, that moves are stopped (with the stop's word), that the floor is kept or a shard is under it, that a lowered floor or a shortened wait is in force, and that a shard's cash can't be read (so orders there go on with no move). Every transfer call and answer is also in the private raw file, never a header ([raw-feed.md](raw-feed.md)).

#### The account section's funding line

One line at the top of the account section shows the state: off (no money key, or not the primary account), waiting to start, stopped (with the plain reason), or on. When on it shows each funded shard's available cash as last read (a dash when unknown) and its floor, what has been moved today of $100, and whether it is topping up, moving cash for an order or has moves in flight. A move pending over 30 minutes and a damaged journal are added. The line only shows; the core decides.

#### Unverified

- Kalshi states no transfer time. The production check measured 0.7 to 0.8 s a move on 2026-11-23 (Kenning's decision 45), which set the 6 s wait; the 15 s settle time stays a guess the check couldn't measure.
- The order of Kalshi's transfer list, and the token cost of the transfer reads (taken at 10, Kalshi's default), are unverified.

### As built (cancels-only trading key)

*2026-11-23, the owner's decision.* A trading key whose stored scopes go beyond the trading list (a broad `write`, an unknown scope, `write::transfer` alone, none), or whose stored fingerprint doesn't match the key loaded, is used for cancels only. Main hands it to the core with `cancelsOnly: true` ([desktop.md](desktop.md), "Keys"). The code is the core's key holder (`trading-keys.ts`), the gateway and the order client.

- **What still works with it:** every cancel, the kill switch's sweep, the never-flip guard and the order groups. They sign with the key as before.
- **What it never does:** place an order. The gateway refuses every new order with it, an immediate close included, as `cancels-only`. It is no money key: it never moves cash (`moneyKey()` needs the key to be allowed to place orders as well).
- **Fail closed.** The key holder counts a key as allowed to place orders only when a trading key is held and the message's `cancelsOnly` was absent or exactly `false`. Anything else (true, a string, a number, null, an object) is cancels only. It is replaced with the keys at each `keys` message, so it can't describe an older key.
- **Where the gateway looks:** right after the environment check (check 1), again in the last look before the commit, and whenever it picks the word for a funding refusal (stops win over funding's words, above). A look that throws refuses. A resend refused `cancels-only` sends nothing.
- **The order client's second guard.** The client takes an optional `ordersAllowed` check. Given, anything but exactly `true` (a throw included) refuses an order's create `no-trading-key` locally, asked early and again right before signing, with nothing sent. A cancel, a batch cancel and an order-group call never ask it. Absent, there is no check.
- **The marker** shows READ-ONLY for such a key ([stopping.md](stopping.md), "The status markers").
- **The ticket says:** "improvedbroccoli uses its trading key only to cancel: the key's saved access isn't what improvedbroccoli set up (set up the keys again); the order wasn't sent".

### As built (step 9c-i): Kalshi's state at each order

*Money path step 9c-i, first commit, 2026-11-19* (KaDesk's decision 40 points 1 and 2; KaDesk's decision 38 point 2). The gateway's checks 5 to 7, read fresh at each order, each with the 20 s deadline:

- **5. The pauses.** `GET /exchange/status` (public). An exchange pause (`exchange-paused`) or a trading pause (`trading-paused`) refuses, and so does a status that can't be read or has a shard that can't be (`status-unreadable`). The whole exchange's is judged at once; the market's own shard (its `exchange_index`) once the market is read, at check 9: when the status lists shards, the market's must be one Kalshi gave and be listed exactly once, or the order is refused (`status-unreadable`). Every market KaDesk read in demo on 2026-11-19 gave its shard. The pause marker is built in step 9c-iii ([stopping.md](stopping.md), "The status markers").
- **6. The netting setting.** `GET /portfolio/subaccounts/netting` with the read key, read alongside the status: the trading account's entries for the market's shard, and those with no shard (the primary account's before step 12b). On when any of them is on, or when there are none; a read that fails counts as on. While it's on, an order in an event the account holds no position in (the event's positions read lists no market and no event) is refused (`netting-new-event`), since that order would fix the event's netting on. It's judged after check 10's reads and their freshness (`portfolio-stale`, `positions-behind`). The core says the setting the first time it's read in a run and whenever it changes (`gateway: netting is off for the trading account`).
- **7. The clock** (`kalshi/clock-offset.ts`). Every answer of both REST clients in a real run gives a sample, from its `Date` header: Kalshi's time at the middle of the second it names, less the PC's time halfway through the request. A request that took more than 2 s, a header not in the HTTP date form, or a cached answer (an `Age` above 0, or an `X-Cache` hit: Kalshi's public reads may be cached for a few seconds and keep their first `Date`) gives none. The offset is the median of the last 7. Not measured yet refuses (`clock-unknown`); more than 5 s either way refuses (`clock-off`).
- **Kalshi's portfolio no more than 30 s old** (KaDesk's decision 38 point 2). After check 10's reads, `user_data_timestamp` more than 30 s behind Kalshi's time now (the PC's clock with the offset) refuses (`portfolio-stale`).
- **Signing with Kalshi's time** (step 9c-i's second part, KaDesk's decision 40 point 2). Every signed request is signed with the PC's clock corrected by the measured offset, or the PC's alone before the first sample (and always in a simulated run):
  - in the core: both REST clients' reads and writes, and both WebSocket feeds' connections (`signNow`, kept apart from the clock that times everything else);
  - in main: the key service's calls (the kill switch's group triggers and resets, and the key setup). The core tells main the offset in a `clock-offset` message when it is first measured, whenever it moves by a quarter of a second, and at least once a minute while answers come (so a lost message is sent again). Main takes any finite figure, keeps the last one when the core dies or restarts until the next core measures one, and signs with its PC's clock plus it (0 until it is told one). Its figure differs from the core's by under a third of a second (the step and the rounding), harmless against Kalshi's 30 s.
  - Every signing time is a whole number of milliseconds (a sample, or a median of two, can be fractional; Kalshi's timestamp header is a whole number).
  - The offset has no age: after a step of the PC's clock, the old one stands until four of the last seven answers are new, which comes within a few answers (a refused request's answer carries a `Date` header too).

  So a PC clock that drifts toward Kalshi's 30 s limit still has its requests accepted, the kill switch's cancels and triggers included, while new orders stop at 5 s.

### As built (step 12b): the trading account

KaDesk's decision 57; the key holder is `packages/core/src/trading-keys.ts`, the gateway `packages/core/src/gateway/gateway.ts`.

- **In improvedbroccoli, and in KaDesk since its fluffyfiesta's decision 59 (step 13a):** main names no subaccount unless the held trading key's metadata names one, so
  the trading account is the primary (0) in production; everything below then reads the primary account (and since KaDesk's decision 60 there is no cash ceiling).
- **One account.** The core trades in the trading account: the subaccount main names in its `keys` message (1 to 63, from the trading key's
  metadata); with none, the primary account (0). A subaccount that is
  anything else leaves none (the trading key is kept, so cancels still work), with a fixed phrase. Before main's first `keys` message there
  is none.
- **Read once per order.** The gateway reads it right after the environment check and the key's own limit (check 1); none, or anything but a whole number from 0
  to 63, refuses (`no-subaccount`: "improvedbroccoli has no account to trade in: restart improvedbroccoli, and if it stays, set up the keys again"; since KaDesk's decision 59 it comes only from a subaccount main sent that isn't one). That one value is used for the
  positions read, the netting entries, the resting-orders reads, the in-flight orders the store holds, the commit and the request
  (`subaccount` in the order's body). A resend is refused if the account has changed since, and the send itself is withdrawn if it changed
  between the commit and the send. (Until fluffyfiesta's decision 15's cut 2 a confirmed order's second pass was refused the same way.)
- **The rest follows it:** the one-action Close and its put-back (refused with `no-subaccount` before anything is read, cancelled or
  sent), the never-flip guard (with no account it checks nothing, and says so once), the ticket's open orders and position, and the order
  groups (each made with `subaccount` and its own `exchange_index`, 0, 2 or 3 since Kenning's decision 39, read with `subaccount=<the account>`, or 0 when there is none; making one with no
  account is refused; a `not_found` for the group, read in the trading account, replaces it on every index, and so does an order's `not_found` once the
  keeper's own read of the group confirms it (the read finds groups on index 2 and 3, checked 2026-11-23, Kenning's decision 39's amendment): [stopping.md](stopping.md), "The order group, Kalshi's backstop"). A put-back sends only the
  offers of the account the Close was made in. The kill switch's sweep reads the trading account's resting orders (every subaccount's when
  the account is the primary or there is none) and targets improvedbroccoli's orders in that account; the re-arm's check (gone since decision 43) read every
  subaccount's ([stopping.md](stopping.md), "As built (step 12b)"). Cancels, triggers, resets and deletes never wait for an account. The
  order lookup reads each order in the account the store holds it in.
- **The $30 ceiling** applied only to an order on the primary account, until KaDesk's decision 60 dropped it (step 13b), and production's day's cost cap is $10 again.

### As built (step 9c-iii): the error alarm and the $30 ceiling

*Money path step 9c-iii, first commit, 2026-11-19* (KaDesk's decision 43 points 2 and 3). The alarm is `packages/core/src/gateway/error-alarm.ts`; both are judged in the gateway (`gateway.ts`).

- **The error alarm** (KaDesk's decision 21 point 4). It counts the order requests that reached Kalshi and failed: a create or a cancel Kalshi answered with an error (a post-only cross included), or whose outcome is unknown. A call refused before anything was sent (no key, withdrawn) doesn't count, nor does a cancel answered "not found" (the order had ended), nor any of the gateway's own refusals.
  - While 5 or more fall within the last 60 s, new orders are refused (`error-alarm`): right after the stopping state, again right before the commit, and once more right before the create is signed (an order committed by then is withdrawn, nothing sent). Nothing latches, and cancels still go.
  - It goes off as the failures age out, on a clock that never steps back; a clock that throws or gives no number counts as on. The core says `gateway: the error alarm is on: ...` whenever a failure turns it on and `gateway: the error alarm is off` when it is next found off.
  - It lives in the core's memory: a core that restarts starts with no failures held.
  - **Decision 47** (2026-12-01): an immediate close goes through it, at all three looks, as it goes through the trading lock; new resting
    orders, takes, moves and a Close's resting put-backs are still refused. From step 5e-1 one alarm serves the event and the perps
    gateways (decision 44's 82a), and it says its own lines (`error alarm: on: ...`, `error alarm: off`). A close doesn't look at it, so
    the off line is said at the next order or move that does.
- **The $30 ceiling** (KaDesk's decision 12 point 1; removed in step 13b by KaDesk's decision 60, with its balance read and its three refusals: what follows is the record of what ran until then). For an order on the primary account (since step 12b, KaDesk's decision 57: production trades only in the subaccount, so this is a second guard), after the production locks (check 1), the primary account's cash balance is read fresh (`GET /portfolio/balance`, the read key, the 20 s deadline, its own bucket of 1 call a second):
  - over $30 refuses (`over-ceiling`);
  - a read that fails, times out or gives no balance refuses (`balance-unreadable`);
  - a read more than 60 s old right before the commit refuses (`balance-stale`, KaDesk's decision 21 point 4): the reads after it can take up to 20 s each. Its age is timed on the gateway's steady clock.

  It sat behind check 1, so its tests ran a production gateway (`gateway-cap-production.test.ts`). In KaDesk it ended once the setup step had moved the money; the setup step was left behind at the import, and the ceiling was dropped (KaDesk's decision 60).

### As built (step 9c-ii): the market's book

*Money path step 9c-ii, 2026-11-19* (KaDesk's decision 41; KaDesk's decision 40 point 3). The rules are in the gateway (`gateway.ts`) and `packages/core/src/gateway/price-band.ts`; the book comes from the live feed (`live/feed.ts`, through `live-wiring.ts` `bookForOrders`).

- **8. The live-feed guard, both halves.** In this order, the first that fails names the refusal:
  1. the private feed is live (`private-feed-down`) and has heard from Kalshi, a message or a ping, within 30 s (`private-feed-stale`);
  2. the market's book is watched (`book-not-watched`): the gateway subscribes to nothing itself (KaDesk's decision 41 point 2). A book stays watched for the live feed's 30 s grace after its last watcher lets it go, still subscribed and kept up to date;
  3. the live feed is live and the book synced (a snapshot since the last resync), not crossed again soon after a resync, agreeing with the ticker's best bid and ask, and not given up (`book-not-live`);
  4. the live feed has heard from Kalshi within 30 s (`book-stale`). A quiet book on a live connection is current: its changes are sequenced, and a gap resyncs it (KaDesk's decision 41 point 1).

  A silence that isn't a number from 0 to 30 s, and a read that throws, refuse (a book that can't be read is `book-not-live`). The guard runs before the market is read, so a market whose book isn't ready costs no reads.

  The silences are timed on the PC's clock, as the feeds' watchdogs are. A step of the clock forward refuses until the next ping (at most about 10 s); a step back while a connection is silently dead hides the silence for as long as the step. That needs two faults at once, and a step of more than 5 s also moves the measured offset from Kalshi's clock within a few answers, which refuses orders (`clock-off`).
- **11. The book, and for a take or a Close the slippage limit.** After the day's cost, the last read before the commit, the book is read again and guarded again (the same reasons). A book that can't be read, or is crossed or locked, refuses every order, a resting one included (`book-not-live`). A take or a Close is then judged against the slippage limit (see "The slippage limit"); a resting order has no band (fluffyfiesta's decision 15 cut 3).

  *History.* Until fluffyfiesta's decision 15's cut 3 this check was the resting band: the order's YES price within 10 cents of the midpoint either way, inclusive, or of the last trade with a side of the book empty (`price-band`), and with neither, or a side that isn't a price, or a crossed or locked book, refused (`no-price-band`; KaDesk's decision 40 point 3), later asked a native confirmation (step 9e-ii). Kenning's decision 69 (2026-11-26) gave a resting order at or behind the best price on its own side no band, and let one inside the spread outside the 10 cents through after a native confirmation. The band for an order that fills at once was built in step 9e-i (KaDesk's decision 46 point 3). Both bands and the confirmations are gone: "The slippage limit", "History: the price bands", and "Native confirmations: gone".
- **Right before the commit,** the reads above took time, so these are looked at again: the stopping state, the error alarm (an immediate close passes it, decision 47), the trading lock (an immediate close passes it, 65a), the trading key's own limit (so keys replaced with a cancels-only one during the reads refuse with `cancels-only`), the group (the trip, for a close), the private feed's guard (its 30 s included), the day's orders known, the positions' age and a stop. Between the commit and the send only the send's own last look is made, `mayStillSend`, right before the create is signed (the order client's own `cancels-only` guard is asked there too: "As built (cancels-only trading key)"): a stop, the stopping state, the error alarm (not for an immediate close, decision 47), the trading lock (not for an immediate close, 65a), the trading account, and the group (the trip, for a close); a create that fails any of them is withdrawn (`withdrawn`, nothing sent). The band and the book are judged at the commit.

### As built (step 9b-ii): never-flip and the exposure caps

*Money path step 9b-ii, 2026-11-19* (KaDesk's decisions 36 point 3 and 37). The rules are `packages/core/src/gateway/exposure.ts`, and the reads are in the gateway (`gateway.ts`).

- **Where they run.** In check 10, after the per-order cap and once the day's orders are known (`orders-not-checked`), before the day's cost. In this order, the first that fails names the refusal: never-flip (`never-flip`), the market (`market-cap`), the event (`event-cap`), the open orders (`open-orders-cap`).
- **The reads, fresh at each order** (KaDesk's decision 36 point 3, with KaDesk's decision 37 point 2's fourth). All are the trading account's (`subaccount=<the account>`; before step 12b, the primary account's, `subaccount=0`), signed with the read key, and each has the 20 s deadline:
  1. `GET /exchange/user_data_timestamp` first, so the reads after it show Kalshi's portfolio at least as it was then;
  2. then, together: the event's positions (`GET /portfolio/positions?event_ticker=`); the account's resting orders and then the event's (`GET /portfolio/orders?status=resting`, without and then with `event_ticker`, 1000 a page, up to 5 pages: in that order, an order the account's list shows is in the event's too, so it counts toward the position caps as well as the open orders); and the store's open orders.

  A read that fails, times out or can't be used refuses the order: `positions-unreadable` (the timestamp or the positions: no read key, a market listed twice, a position that isn't a count), `orders-unreadable` (an orders read that failed, has an order that didn't parse, or runs past 5 pages) or `store-failed`.
- **Caught up with the fills** (KaDesk's decision 36 point 3). The order is refused (`positions-behind`) while Kalshi's portfolio was brought up to date less than 1 s past a floor the core keeps from the private feed: a fill's time may be whole seconds, and Kalshi calls the timestamp approximate. It's looked at after the reads and again right before the commit. The floor only moves forward, from a listener of its own (if it can't be registered, every order is refused this way):
  - a fill moves it to the fill's time, and so does an order update that shows a fill (its last update's time), since the order channel can be heard before the fill's;
  - Kalshi's time counts only within 60 s of the PC's clock; a time further off is a bad value, and the PC's now stands in;
  - a stream start, a missed message or a change of the feed's state may hide a fill Kalshi never replays ([positions.md](positions.md), "As built (step 5)"), so each raises it to the PC's now plus 5 s, the clock check's tolerance. So after every start and reconnect, orders wait until Kalshi's portfolio has caught up with that moment.
- **Orders in flight.** improvedbroccoli's own orders that the store holds open and that neither of Kalshi's lists shows (by order ID, or by `client_order_id`) are in flight: sent and not listed yet, or ended and not heard yet. They count at their largest size, in exposure and in the open orders, on the safe side. Orders placed elsewhere count from Kalshi's lists alone.
- **What counts** (`exposure.ts`). A position is Kalshi's one signed number per market, in 0.01 contracts. On the YES book, a bid adds YES or takes away NO, and an ask adds NO or takes away YES (step 9b-i's answers).
  - **Never-flip:** for a market that holds a position, the orders on its far side (the asks for YES, the bids for NO), resting and in flight, improvedbroccoli's and not, with the new order, must be no larger than the position. A flat market has no far side.
  - **A market's exposure** is the position's size, the orders on its side, and whatever the far side's orders hold beyond the position. A flat market's is every order in it, both sides. An event's is the sum of its markets'.
  - **The position caps** (3 contracts a market, 3 an event) refuse an order that adds exposure and leaves it over the cap. One that adds none, a close within the position, is never refused by them (KaDesk's decision 37 point 3).
  - **The open orders** are every order resting in the account (both lists, once each) and improvedbroccoli's in flight, an immediate close excepted. With the new one they must be at most 3.
- **One order at a time** now covers the exposure too: the next order's reads find the one before committed in the store, in flight until Kalshi lists it. An order placed elsewhere between an order's exposure reads and its commit (the fee and day's-cost reads come between, up to 20 s each) isn't seen; it was placed anyway, as with the day's cost.
- **Unsettled orders.** An order of improvedbroccoli's committed but never sent, or whose outcome is unknown, stays open in the store and counts in full, with an open-order place, until it's looked up and ended: three such orders stop trading, on the safe side. The order lookup ends them (step 9d-i), and a resend counts once: the stored order is left out of the orders in flight while its resend is judged ("As built (step 9d-i)").

### As built (step 9b-i): what KaDesk's demo check of fills found

*Money path step 9b-i, 2026-11-19* (KaDesk's decisions 34 point 5 and 36). KaDesk's demo check of fills (`orders-fill-probe.ts`, not carried: Kenning's decision 28) settled in Kalshi's demo what its docs leave open, before step 9b-ii relied on it: whether a NO buy against a YES position nets it, what an ask's fill cost means (the YES price a contract, or $1 less it; KaDesk's decision 28 point 3), whether an order group trips when its fills reach its limit or only when they pass it, what an ask does when no YES is held, what `reduce_only` does with a close larger than the position, and the primary account's netting setting. improvedbroccoli's own production checks are written later (Kenning's decisions 25 and 26).

- **Its answers** (the owner's run on `KXPGATOUR-THRC26-BJAM`, 2026-11-19, which said done):
  - **A NO buy against a YES position nets it.** The one signed position went from +1.00 to 0.00. So a buy of the other side is a close, as KaDesk's decision 12 point 2 has it ([positions.md](positions.md), "What a position is").
  - **An ask with no YES held opens NO.** From flat, the position read −1.00.
  - **`reduce_only` caps a close at the position,** on either side. A close for one contract more than the position filled the position and no more: 2.00 of 3.00 on a YES position, 1.00 of 2.00 on a NO one. Kalshi didn't refuse it.
  - **The fill costs.** A YES buy's is its YES price a contract. An ask's (the NO buy, and the ask with no YES held) is in the NO side's terms, $1 less the YES price. Each was charged a fee.
  - **Netting is off** for the primary account, and the NO buy netted all the same. So Kalshi's netting setting isn't what makes one market's YES and NO net. What it does is still unverified: Kalshi's docs say only that it applies to an event and is set at the subaccount's first order there. Step 9c's netting check stands.
  - **The order group didn't trip.** At a limit of 2, four orders in the group filled 1 contract each, three of them within 15 s by Kalshi's own times. The feed sent no `triggered`, and the fourth order wasn't refused. Kalshi's docs say a group triggers when the rolling 15-second total exceeds its limit. See [stopping.md](stopping.md), "The order group".
  - **Kalshi's single-order read answered 404** for the check's orders just after they filled. The ledger added them from the private feed's updates, as KaDesk's decision 29 has it, and the check's own reads of the same orders, seconds later, found them.

## The caps

Phase 1's caps, from KaDesk's decision 5. They are the gateway's, and they are on a guarded path.

| Cap | Phase 1 |
| --- | --- |
| Per order | 1 contract |
| Per market | 3 contracts |
| Per event | 3 contracts |
| Open orders | at most 3 at a time |
| Daily cost | $10 (KaDesk's decision 5, again since step 12b: KaDesk's decision 54 point 2; $30 from the gate's round trip until then), fees included; the trading account's orders only (KaDesk's decision 58 point 1); a confirmed cancel gives back the cost of what it took off (KaDesk's decision 58 point 2) |
| While lifted | For 24 hours at the owner's word (KaDesk's decision 59 points 5 to 7): one order at most 100 contracts (KaDesk's decision 61), the other four skipped; never-flip stays ("As built (step 13b)" below) |

The day's cost cap is $10 in every run (KaDesk's decision 54 point 2, since step 12b; KaDesk's $100 cap in demo, its fluffyfiesta's decision 42, went with the demo code, Kenning's decision 28). Raising a cap is the owner's decision. Phase 2 trades under these caps until the owner raises them. Phase 1. *(KaDesk's decision 5, amended by KaDesk's decisions 8, 12, 15, 42 and 54; replaces KVoo's D22 "caps per order and per day in contracts and dollars")*

**Fractional contracts** count at their size. Across markets the daily cost bounds the total. Phase 1. *(Plan, "The money path")*

### As built (step 13b): the caps' 24-hour lift, and no cash ceiling

KaDesk's decision 59 points 5 to 7 as amended by Kenning's decision 55, and KaDesk's decision 60. Main's holder is `apps/desktop/src/caps-lift-holder.ts`
(its requests `caps-lift-ipc.ts`; the page's widget `packages/ui/src/CapsLiftedMarker.tsx`); the core's side is `core-control.ts`, the gateway's `gateway.ts` and `exposure.ts`, the group's `order-group/group-keeper.ts`.

- **Lifting them** (Kenning's decision 55). The status line's CAPS widget, always shown (in every environment; it can't be clicked to lift unless the
  caps are known to hold and no press of the kill switch is known to be under way), then the page's confirmation `Lift the caps for 24 hours?`, which names the
  environment, what lifts, what still holds and how it ends. Cancel is first and the answer to Escape; only `Lift the caps` says yes. Main
  takes the request only from the main window's page, refuses it once a quit has begun, and the holder refuses it while a press of the kill switch is under way (decision 43, 66a). A click
  on `CAPS LIFTED until HH:MM` restores at once, without a confirmation.
- **Never saved.** Main holds the lift in memory only, so every run starts with the caps on. It ends 24 hours after it began
  (`CAPS_LIFT_MS`), at `Caps: restore`, at each press of the kill switch (the owner's or a trip's, before the core is told `kill`; decision 43, 66a), or when improvedbroccoli quits (restored first, so the core is told before its shutdown). A second lift doesn't extend it. The
  holder's timer waits at most 60 s at a time and is looked at when the PC resumes, so a PC that slept past the end doesn't keep it. Each
  change tells the core
  (`{ type: 'caps-lift', until }`, the Unix ms it ends at, or null) and the window, and logs a fixed line
  (`[main] caps: lifted until HH:MM`, `[main] caps: restored (<reason>)`); a core that becomes ready is told again.
- **The core** takes a lift only after a good `init`, while no shutdown has begun, and only for a whole number of ms still to come and no
  more than 24 hours and a minute away; null, or anything else, restores at any time (`caps: lifted`, `caps: restored`,
  `caps lift refused: …`). Its own timer ends the lift at `until` whatever main says (`caps: restored (expired)`). Each change, and only a
  change, tells the order group's keeper, so main's `until: null` at each core start sends nothing to Kalshi.
- **The gateway** reads it once per order, with the account (`capsLifted`: absent, a throw or anything but exactly `true` holds the caps),
  and looks again right before the commit: a lift that ended while the order's reads ran refuses it (`caps-restored`), except an
  immediate close, which the lift doesn't change. While lifted, one
  order is at most 100 contracts (KaDesk's decision 61: the order group's lifted limit), and the order skips the market, event, open-orders and
  daily caps; the reads and their refusals stay. The one-action Close's put-back is a resting order, so it faces the 100 contracts too. Never-flip and every other check stay: a press of the kill switch, the trading lock, the book's guard and the slippage limit on takes and Closes, the error alarm, the order group (the extra press was on this list until fluffyfiesta's decision 15's cut 1 removed it, and the price band and its confirmations until cuts 3 and 2). A resting order has no band, caps lifted or not.
  The order's maximum cost and fee are still committed, so the day's cost still counts it. A resend reads the lift again, so one that
  ended in between refuses as before (until fluffyfiesta's decision 15's cut 2, so did a confirmed order's second pass).
- **The order group, Kalshi's backstop.** While lifted, the keeper raises the held group's limit from 3 contracts (KaDesk's decision 63; 2 before it) to 100 in any 15 s
  (`LIFTED_GROUP_LIMIT`, 10,000 in 0.01-contract units), with `PUT /portfolio/order_groups/{id}/limit?subaccount=<account>` and
  `{ "contracts_limit": <whole contracts> }` (docs.kalshi.com, read 2026-11-21: 200 `{}`; a limit the group's recent fills already pass
  triggers the group), and makes a new group at that limit. When the caps hold again it sets the limit back to 3. A raise or a lowering that
  fails is tried again (5 s, doubling to 5 minutes), each time toward the limit then in force, until it lands; a group replaced while one
  was on its way is brought to the limit in force. While a press runs or the group is tripped the limit isn't changed; the press's end brings
  it to the one in force. A start that can't tell the held group is at exactly 3 (below it, above it, no limit in the answer, or the read
  failing) sets it to 3 while the caps hold, raising a group still at 2 (KaDesk's decision 63). A quit restores the caps first, so the lowering can
  go out during the quit's wait; if it doesn't land, the next start sets it.
- **Orders placed while lifted stay** when the caps come back: restoring stops new orders past the caps and lowers the group's limit, but
  doesn't cancel anything. A resting order larger than 3 contracts that then fills more than 3 in 15 s trips the group, which cancels the
  group's orders and runs a press of the kill switch, as any burst does (decision 43, 63a). So does restoring right after fills of more than 3 contracts within 15 s (the lowered
  limit is already passed); the box says so.
- **The ticket** shows the day line as `Today’s cost: $A → $B (caps lifted until HH:MM)` (local time, with ` tomorrow` when the end
  falls on the next local date) in place of `(cap $X)`, and the window a band `CAPS LIFTED until HH:MM` (the same rule) in the
  status line, in every environment, gone at the end. The count input
  already took up to 10,000 contracts; the core's preview judges the per-order cap at 100 contracts while lifted (KaDesk's decision 61), and the summary
  warns, for more than 1 contract, that one order is at most 100 contracts and the other caps don't apply, that never-flip still does, and that the order is refused if the lift ends first (until fluffyfiesta's decision 15's cut 3 it also named the price band). The CAPS LIFTED marker's list of what still holds is never-flip, the slippage limit on takes and Closes, the kill switch and the error alarm.
- **No cash ceiling (KaDesk's decision 60).** The $30 ceiling, its balance read and its refusals (`over-ceiling`, `balance-unreadable`,
  `balance-stale`) are gone. The day's cost cap ($10), the other caps and the order group bound what's spent
  while the caps hold; while they're lifted, Kalshi's balance and the 24 hours do.
- **For the UI phase** (KaDesk's decision 59 point 8): settings to start with any or all of the caps off.

### How the position caps count

- **Exposure, not orders.** The per-market cap measures exposure: the position's size plus the resting and in-flight orders that would add to it. The per-event cap sums the markets' exposures. This replaces KaDesk's decision 5's wording that counts "resting, in-flight and filled orders". *(KaDesk's decision 8 point 1, KaDesk's decision 12 point 6)*
- **Absolute contracts.** Exposure is the absolute number of contracts per market, summed per event. An order on the far side of a position counts as a close up to the position's size, and only what goes beyond it adds exposure. See [positions.md](positions.md). *(KaDesk's decision 12 point 6)*
- **The whole account.** The caps count the whole account, or the subaccount once there is one, from Kalshi's positions and resting orders, not only improvedbroccoli's orders. *(KaDesk's decision 8 point 1; chosen when recorded)*
- **Orders improvedbroccoli didn't place count too.** improvedbroccoli recognises its own orders by the `client_order_id` it saves before sending, and counts the others in the caps. It shows them and never cancels them. See [positions.md](positions.md). *(KaDesk's decision 15 point 6)*
- **The subaccount is named.** Every read used for the caps must name the subaccount, or the gateway refuses orders. *(KaDesk's decision 12 point 6)*
- **An order counts until its cancel is confirmed.** Fills count from the fill feed until Kalshi's positions catch up. *(KaDesk's decision 12 point 6)*
- **A resend is the same order.** It isn't counted again in the exposure. *(KaDesk's decision 12 point 6; this file's reading of it)*
- **An immediate close isn't refused by these caps,** as above. *(KaDesk's decision 8 point 1)*

### The open-orders cap

The cap counts every order resting or in flight in the account or the subaccount, improvedbroccoli's or not. An immediate close doesn't count, since it never rests. *(KaDesk's decision 15 point 4)*

Phase 1. The caps' own tags are above.

### How the daily cost counts

- **Each order at its maximum cost when it's sent,** its maximum fee included. *(KaDesk's decision 5; KaDesk's decision 8 point 1)*
- **Never given back.** A cancel or a sale doesn't reduce the day's total. *(KaDesk's decision 5)*
- **Saved before the order is sent,** in the same step as the checks. The cost is written to the store first, then the order goes. *(KaDesk's decision 12 point 6)*
- **A resend isn't counted again.** It is the same order (same `client_order_id`), so its cost is in the day's total already. *(KaDesk's decision 12 point 6; this file's reading of it)*
- **Saved across restarts.** If the store can't be read, the day is rebuilt from Kalshi's list of the day's orders (Get Orders, every status, from local midnight), each order at its maximum cost and fee, not from fills. If that list can't be read, there's no trading that day. *(KaDesk's decision 15 point 4)*
- **Reset when the local date moves forward,** at local midnight, and only then. A clock set back never resets it. *(KaDesk's decision 5; KaDesk's decision 12 point 6)*
- **Counted in one total (production),** not per account. Moving to the subaccount doesn't give a second day's cap.
- **$10 in every run** (Kenning's decision 28 removed KaDesk's $100 cap in demo, its fluffyfiesta's decision 42, with the demo code). The cap is $10 again since step 12b (KaDesk's decision 54 point 2): from the gate's round trip until then it was $30 (each order's cost counts when it's placed and isn't given back when it's cancelled, so the gate's attempts used up $10; the $30 cash ceiling bounded what the primary account could lose). Since KaDesk's decision 60 there is no cash ceiling: the caps and the order group bound what's spent. Production's cap ($10) is tested through the whole gateway in a production run (`gateway-cap-production.test.ts`). *(KaDesk's decision 5; KaDesk's decision 12 point 6)*
- **An immediate close adds only its fee.** *(KaDesk's decision 12 point 2)*

Phase 1. These replace KVoo's D22 "caps per day", which counted a replacement order only by what it adds. See Open questions.

### As built (step 7a): the committed orders

The store the caps read is in the ledger file, in a table only ever added to, `order_events` (ledger version 3, version 4 from step 7b-iii; KaDesk's decision 24 points 2 and 3; `packages/core/src/ledger/order-events.ts`). The gateway (step 9) will commit each of improvedbroccoli's orders; step 7b feeds it the private feed's order updates (7b-i) and the orders placed elsewhere, with the check against Kalshi (7b-ii).

- **Committing an order.** Before an order is sent, its row is written: its key, where it came from, its subaccount, market and event, side, price, count, whether it's an immediate close, its maximum cost and maximum fee, the local date it counts against, and the time. The key is the order's `client_order_id`, a lower-case UUID for improvedbroccoli's own; an order Kalshi lists without one (step 7b) is keyed `kalshi:<Kalshi's order ID>`. The gateway must not send an order unless its commit was answered.
- **A resend is the same order.** Committing a key again with the same facts and source writes nothing and counts once, but only while the order awaits a resend (its state is the commit or an unknown outcome, and it hasn't ended); in any other state it's refused (`the order is not awaiting a resend`), since Kalshi refuses a reused ID only while the first order is open. The same key with any fact different is refused (`the order key is taken by another order`), so a key can never carry two orders. A resend uses the stored facts, never facts worked out again (one after local midnight would carry another date).
- **Later steps** are rows of their own, never changes: accepted (with Kalshi's order ID), refused (with Kalshi's error code or improvedbroccoli's reason), outcome unknown, cancel asked, canceled (the cancel confirmed) and executed. An order's state is its latest row, until it ends: once a refused, canceled or executed row is written, the order has ended for good (KaDesk's decision 25). A later row, such as Kalshi's "accepted" reply arriving after the private feed's cancel, is kept but doesn't reopen it, is answered `after-end` so the caller can tell, and a resend of an ended order is refused. An ended order's state is its latest ending row and its time that row's (a later ending report is Kalshi's newer word; two shouldn't happen). So an ending step is written only when it's sure (KaDesk's decision 26 point 4, as KaDesk's decision 27 narrows it): `refused` only when the refusal proves nothing was placed (improvedbroccoli refused it before sending anything; Kalshi answered 400, 401, 403, 404 or 429; or a 409 saying trading or the exchange is paused); `canceled` only when Kalshi confirms the cancel, or the private feed or Kalshi's order read reports it canceled; `executed` only when the feed or an order read reports it. Any other 409 (`order_already_exists` among them), `insufficient_shard_balance`, an unknown outcome or a cancel answer short of confirmed writes `unknown` or nothing, and the order is looked up. The store refuses a `refused` step with the code `order_already_exists`. A step the same as the latest row writes nothing; a step for a key never committed is refused and writes nothing; a step naming a Kalshi order ID when an earlier row named a different one is written and flagged, since one key may then stand for two orders on Kalshi.
- **The day's cost** for a local date and an account is the sum, over that account's orders committed for it (KaDesk's decision 58 point 1), of each one's maximum cost plus maximum fee; an immediate close counts its fee only. Since KaDesk's decision 58 point 2, two later steps give some
  of it back: an order Kalshi refused (its first ending) counts nothing, and a confirmed cancel gives back the cost (never the fee) of the
  contracts it took off, which every cancel step records (`count`: Kalshi's `reduced_by`, or an order's count less its fills), rounded so
  the day never counts less than the part that could fill; with two sources the smaller give-back wins, and a cancel whose count isn't
  known, or doesn't fit the order, gives back nothing, as does any cancel of an order with an amended row (its cost isn't proportional to
  its count). Kalshi's cancel answer can describe another order (positions.md), so its `reduced_by` can overstate a give-back until the
  feed's or a read's smaller count lands, seconds later. Fills, resting orders and unknown outcomes count in full. (From step 7b-iii an order's raises count too, on the day they're counted: see "As built (step 7b-iii)".)
- **The orders not yet done** are those that haven't ended (no refused, canceled or executed row): an order counts until its cancel is confirmed, and an unknown outcome counts.
- **A clock set back** never reopens an earlier day: the store gives the latest local date any order was committed for (or, from step 7b-iii, any raise counted against), and the gateway takes the later of it and today. The store holds to it too: a new order's local date must be within a day of its time's UTC date, and not before the latest date committed (`the order is dated before the latest day committed`).
- **Refused orders count nothing** (KaDesk's decision 58 point 2): an order whose first ending is a refusal Kalshi stands behind, with no unknown outcome or
  acceptance before it, placed nothing. A refusal inferred after an unknown outcome (the lookup found nothing) still counts in full, since the
  order may have been placed. (Until KaDesk's decision 58 an order refused by Kalshi kept its cost, as KaDesk's decision 5 read.)
- **For the gateway (step 9):** the store has no deadline of its own: a commit queued behind a daily backup waits for it, so the gateway bounds its own wait, and a commit it gave up on is looked up by key, never assumed absent. The open orders include immediate closes, which the open-orders cap leaves out.
- **Bounds.** Prices from 1 to 9999 ($0.0001 units), counts from 1 to 1,000,000 (0.01 contracts), costs and fees from 0 to $1,000,000 ($0.000001 units; an order that isn't an immediate close costs at least $0.000001), subaccounts 0 to 63. Anything malformed is refused (`an order could not be read`) and nothing is written.

### As built (step 7b-i): the order steps from the feed

The private feed's order updates are written into the committed orders as they come (KaDesk's decision 26; `packages/core/src/ledger/order-steps.ts` and `order-tracker.ts`). The order client's answers are mapped the same way, ready for the gateway (step 9) to hand over.

- **Which update writes which step** (KaDesk's decision 26 point 4): an update saying resting writes `accepted`, canceled writes `canceled`, executed writes `executed`, each with Kalshi's order ID; an update of unknown status writes nothing. From the order client: placed writes `accepted` (an immediate-or-cancel order's too: the answer doesn't say whether anything rests, so it stays `accepted` until the feed or a lookup ends it); a refusal that proves nothing was placed (KaDesk's decision 27) writes `refused` with its code, and any other refusal writes `unknown`; an unknown outcome writes `unknown`; a cancel sent writes `cancel-asked`, a confirmed cancel `canceled` (each naming the Kalshi order ID), and any other cancel answer nothing; a batch cancel (the kill switch's sweep) writes `canceled` for each order Kalshi confirms and nothing for the rest. An order read writes what Kalshi reports, as the feed does. Once an order has an `accepted` row, a later `unknown` is taken as a repeat and not written, so the order never looks as if it awaited a resend.
- **The order's key** is its `client_order_id` when that is a lower-case UUID (improvedbroccoli's own, or another tool's that uses UUIDs), else `kalshi:<Kalshi's order ID>`. A step that names a Kalshi order ID is first matched to the order whose rows named that order ID, whatever its key (a lookup by order ID, with its own index), so an update that came without improvedbroccoli's `client_order_id` still reaches its order. Else a step whose `client_order_id` the store holds for another Kalshi order ID (reused by a second order) is keyed `kalshi:<order ID>`, kept apart (step 7b-ii). An update for an order the store doesn't hold is handed to the order reconciler, which adds the order (7b-ii); one keyed by a UUID is said in a line too, since improvedbroccoli commits its own orders before it sends them.
- **In order, one at a time.** A step the ledger can't take yet (not ready, a failed write) is tried again after a growing wait (1 s to 30 s), and the steps behind it wait, so none is written out of order. A step refused for good (an order or a request that can't be read, or asked in a way the ledger can't take) is dropped with a line. A fault in handling an answer leaves the step first and tries it again after the wait. At most 10,000 steps wait; past that the newest are dropped with a line, and the order stays open in the store, the safe side.
- **At shutdown** the steps not yet sent to the ledger are counted in a line and dropped (the one in flight may still be written). Step 7b-ii's check at start reads every order the store holds as open and writes what Kalshi reports, which catches them up; the REST reads after a stream start come with step 10.
- **For the gateway (step 9):** it must not act on an order's state (a resend, say) while the tracker still holds a step for that order, and an order whose steps were dropped counts as unresolved until it is looked up. An order committed but never sent, or not found once Kalshi's data has caught up, has no step that ends it yet: it stays open (the safe side) until step 9's lookup ("The order ID and the retry rule", below) settles it.
- **Lines** (fixed, no ID or ticker): `ledger: an order update came after its order had ended; it is kept but does not count`, `ledger: an order update named a second Kalshi order ID for one order`, `ledger: an order update could not be recorded`, and at most once a minute each: `ledger: order updates could not be recorded yet; trying again`, `ledger: order updates are piling up; the newest are dropped`, `ledger: an order update could not be read`, `ledger: an order update had a status improvedbroccoli does not know; nothing was recorded`, `ledger: an order update came for an order keyed like improvedbroccoli's that the store does not hold; it is looked up`; and `ledger: <n> order updates not yet recorded at shutdown`, and from the core `ledger: the order tracker could not be started`.

### As built (step 7b-ii): the day checked against Kalshi

The core checks the day's orders against Kalshi and adds the orders the store lacks (KaDesk's decision 24 point 4, KaDesk's decision 26 points 1 and 2; `packages/core/src/ledger/order-reconciler.ts`, `order-cost.ts`, `order-fee.ts`). Two fresh-eyes reviews shaped it.

- **The check** runs 30 s after start, again after every start of the private feed's order stream (the first included), every message the stream missed and every step the order tracker dropped (rounds asked for that way start at least 2 s apart), and every minute until it succeeds. Once it has, a round that leaves an order to add or a change to price brings the next one 5 s later (KaDesk's decision 38 point 3; never longer than the minute). While the same orders keep waiting, the wait doubles round after round, up to the minute (5, 10, 20, 40, then 60 s), and starts again at 5 s when the orders waiting change, when none wait, or when the day's orders are checked again (the order stream restarts or misses a message, or the order tracker drops a step) (KaDesk's decision 39). Only a round its own timer started, and that ran, counts; a round asked for by a step doesn't. A sooner round replaces a later one, judged on a clock that never steps back. It reads Kalshi's orders from a minute before local midnight (`GET /portfolio/orders` with `min_ts` in Unix seconds, every subaccount and every page) and, when Kalshi's historical cutoff for orders (`GET /historical/cutoff`, `orders_updated_ts`) is after local midnight, `GET /historical/orders` from then too. Kalshi's docs don't say whether `min_ts` filters by creation or last update, in what unit, or whether it is strict (unverified, 2026-11-18); either way the list holds every order created today, and each order's own creation time tells today's from earlier ones. A page with an order that can't be read, a cursor that comes again, or more than 200 pages fails the check. A check begun before the stream's latest start or miss doesn't count, and another begins at once.
  - Each order listed is matched first by its Kalshi order ID (the order whose rows named it), then by its key; a `client_order_id` the store holds for another Kalshi order is kept apart under `kalshi:<order ID>`. An order the store holds gets the step Kalshi reports, through the order tracker, so it stays in order with the feed's steps.
  - An order the store lacks and created today is added, as source `kalshi`, with its subaccount (0 when Kalshi gives none; the day's cost counts each order under its own subaccount, KaDesk's decision 58 point 1, so an order Kalshi reports with no subaccount counts toward the primary account's day, not the subaccount's), dated by its creation time (now, if Kalshi gives none or one later than now), at its maximum cost and fee (below), and then gets its step. One created before local midnight isn't the day's, and is left (and its later updates aren't read again).
  - An order that can't be priced (its fee) or recorded (a price or count the store can't take, such as a yes price of $0 or $1, or more than 10,000 contracts) is kept as lacking, with a line, and tried again at the next round: every minute until the check succeeds, then 5 s later while an order waits, backing off while the same orders keep waiting (KaDesk's decisions 38 point 3 and 39). Any other failure (a read or a write) doesn't stop the others; it fails the check at the end, which is tried again.
  - Each order the store holds as open and the list doesn't name is read by its Kalshi order ID and gets the step Kalshi reports: this catches up the steps a shutdown dropped. One not found is left to the gateway's lookup (step 9).
- **During a run,** a step the private feed reports for an order the store doesn't hold is handed over by the tracker: the core reads that order by its Kalshi order ID and adds it the same way, then writes the feed's own steps for it after the read's (a read can lag the feed; an ending, once written, stays).
- **The maximum cost** of such an order is its paid price at its limit times its whole count: its yes price for a YES buy, $1 less it for a NO buy (an order that would close a position is counted as if it opened one, the larger).
- **The maximum fee** is the most Kalshi can charge it ([market-data.md](market-data.md), "Fees"): priced at the paid price nearest 50 cents it can reach (the fee per contract peaks there), with the fee bound's rounding (up, plus $0.000001 a possible fill, plus a cent), at the largest multiplier that may be in force from the order's creation on. For each fee level (the event's override and the series' fee) that is every value the level may have held from a minute before the creation (local midnight, when Kalshi gives no creation time): the one in force then (the latest change listed at or before it, or the row's when every change listed since was still to come when the row was read), the row's, and every change listed since or to come; the series' values count only when the event may have no override at some point. The fee comes from the market's event, series and both fee-change lists, read fresh, once a round per market. A fee that can't be worked out leaves the order unpriced: a flat fee, one out of date, an unknown type, a multiplier that can't be read, or a level with a change listed after the creation that had already come when the row was read, and none before the creation (the value before that change is nowhere).
- **Ready** (`ready()`, for the gateway, step 9). The gateway may count the day's cost only while the check has succeeded since the order stream last started, no order is known to lack (KaDesk's decision 26 point 2), the tracker holds no step still to write, and the private feed is live (an order placed elsewhere meanwhile would be missed).
- **A simulated run has no order check:** its order client refuses every read. The gateway (step 9) decides what a simulated run's caps count.
- **Each order is dated by the time it is settled**, so a check that runs across local midnight dates an order created just after it to the new day.
- **Lines** (fixed): `ledger: today's orders on Kalshi are checked (<n> added from elsewhere, <m> still to add)`, and at most once every ten minutes each `ledger: an order placed elsewhere is added to the day`, `ledger: today's orders on Kalshi could not be checked yet; trying again`, `ledger: an order placed elsewhere could not be priced (its fee is unknown); no new order goes until it is`, `ledger: an order placed elsewhere could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is`, `ledger: an order placed elsewhere could not be read from Kalshi yet; trying again` and `ledger: an order placed elsewhere could not be added yet; trying again`; from the core, `ledger: the order check could not be started`.
- **Not done yet:** an order placed elsewhere and then amended to a higher price or count keeps the cost and fee it was added with, until step 7b-iii re-prices it (KaDesk's decision 28; done, below); an order on a market Kalshi has moved to its historical tier can't be priced, and holds the gateway back for the day; the fees an ended order actually paid aren't compared with its bound; maker fees are taken to be no more than the taker bound (unverified, [market-data.md](market-data.md), "Fees").

### As built (step 7b-iii): an order changed on Kalshi

An order the store holds that grows on Kalshi afterwards (amended to a higher price or a larger count, on the website say) is counted at its new maximum (KaDesk's decision 28; `packages/core/src/ledger/order-events.ts`, `order-reconciler.ts`). Two fresh-eyes reviews shaped it.

- **What's seen.** Every read of an order (the check's list, an order read because it lacked, an open order caught up) and every private-feed update of one is noted at once: the largest price paid at its limit (the yes price for a YES buy, $1 less it for a NO buy) and the largest count seen for it. An order's count is the larger of Kalshi's initial count and its filled plus remaining count (whether an amend changes the initial count isn't in Kalshi's docs; unverified, 2026-11-18).
- **The comparison.** For an order the store holds, what's seen is compared with what the store counts for it, read again each time: its largest price paid, its largest count, and its counted cost against the two multiplied. A feed update is compared at once, with the fee read fresh; reads are compared in their round. One order's comparisons run one at a time, and an update that raises neither the price nor the count already counted isn't compared again. An order still being added is compared once it's added, with every update seen meanwhile.
- **The new maximum.** An order that grew is priced at the largest price paid and the largest count (of what's seen and what the store holds): the cost is the two multiplied, and the fee is at the worst price it can reach for that count, with the largest multiplier from the order's commit on (as in step 7b-ii). It is written as an `amended` row through the tracker: that largest price (as a yes price) and count, the new maximum cost and fee, and the local date it counts against. A comparison that saw more of the order while it ran starts over (up to ten times, then the next round). An order whose fee can't be worked out, or whose price, count, cost or fee the store can't take, is kept, with a line, and tried again at the next round (every 5 s once the check has succeeded, KaDesk's decision 38 point 3); until then the gateway (step 9) won't send.
- **The store.** An amended row names no order ID or code, and never changes the order's state (its state, the repeat rule and a resend look past it). It is written only when it raises the order's largest maximum cost or fee, or its largest price paid or count (else nothing is written); after the order has ended it is still written, and answered as after its end (the tracker says no line for that). Its local date is the day it is counted (the day the row is written; for a change that waited to be priced across midnight, the new day), never before the order's own day (KaDesk's decision 28 point 2). A PC clock set back more than a day makes the store refuse the row (its date is then more than a day from its time's), and the day is checked again every couple of seconds until the clock is right: set the clock right.
- **The day's cost** counts, for each order of the account asked about, how much its largest maximum cost and its largest maximum fee grew that day: the order's own day counts its largest among its rows dated up to it, and a later day with an amended row counts the rise over the rows dated before it (an immediate close counts its fee only). So a raise adds only itself, to the day it happened, and an order counts once, at its largest, over all its days. The latest local date takes amended rows' dates too, so a new order is never dated before a raise already counted. `getOrder` gives the order's largest values beside the commit's own.
- **A new order** placed elsewhere is added at the larger of its initial count and its filled plus remaining count.
- **Ready** also waits while a change is being compared or waits to be counted.
- **The ledger file** moves to version 4, so an earlier improvedbroccoli, which would leave amended rows out of the day's cost, refuses it ([ledger.md](ledger.md), "As built (step 7b-iii)").
- **Lines** (fixed, each at most once every ten minutes): `ledger: an order changed on Kalshi is counted at its new maximum`, `ledger: an order changed on Kalshi could not be priced (its fee is unknown); no new order goes until it is`, `ledger: an order changed on Kalshi could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is` and `ledger: an order update could not be compared with the store yet; trying again`.
- **Not done yet:** fills at a price improvedbroccoli never saw (an order placed, partly filled and lowered while improvedbroccoli was closed) are counted only at the prices improvedbroccoli saw, until step 7b-iv reads the fills' own costs (KaDesk's decision 28 point 3; done, below).

### As built (step 7b-iv): what the fills have cost, and orders added from the feed

Two refinements of steps 7b-ii and 7b-iii (KaDesk's decision 28 point 3, KaDesk's decision 29; `packages/core/src/ledger/order-reconciler.ts`, `packages/core/src/kalshi/orders.ts`).

- **What the fills have cost.** Kalshi's order reads now give the order's `taker_fill_cost_dollars`, `maker_fill_cost_dollars`, `taker_fees_dollars` and `maker_fees_dollars` (the private feed's updates already did), each read leniently: one that can't be read is unknown, never 0, and the order still counts. A YES buy is counted at least at what its fills have cost plus its remaining count at its limit, and every order's fee at least at the fees charged so far plus the most fee the remaining count can still pay at its limit (with the largest multiplier from its commit on; the largest fees, remaining count and worst fee price seen): so fills at a price improvedbroccoli never saw (an order placed, partly filled and lowered while improvedbroccoli was closed) are counted. A NO buy's or a sell's fill cost gets no floor yet: if Kalshi gives it in YES terms, the floor would count up to nine times its cost and block trading needlessly, so KaDesk's demo check (step 9b-i) settled what it means first. This holds when an order is added and at every comparison (step 7b-iii); a larger cost floor than the store counts is written as an amended row (a larger fee floor goes with it; alone it is within the fee bound but for about a cent of rounding). A part Kalshi doesn't give is left out, so the floor then counts only what it does give; a fill cost above $1 a contract filled is taken as unreadable; the floor never lowers an order's maximum. A fill cost or fee Kalshi gives that can't be read is said in the order client's line `orders: order <read>: <n> fill costs or fees could not be read`.
- **Unverified (Kalshi's docs, 2026-11-18):** the four fields are required in both the order object and the `user_orders` message, but the docs don't say what the fill cost means for a NO buy or a sell (the cash paid, or in YES terms), whether it includes the fees, whether the fees are cumulative, or whether an amend keeps the fills' costs. For a YES buy the cost is the yes price times the contracts filled (taken so; a fill cost that includes fees would count them twice, by cents). **For step 9:** KaDesk's demo check was to fill a YES buy, a NO buy and a sell and compare each order's fill cost and fees with the cash paid (Kalshi's fills list); its result decides whether a NO buy's and a sell's fill cost gets the floor too, before the gateway counts the day's cost.
- **An order Kalshi's read can't find yet** (KaDesk's decision 29). The private feed reports a new order before Kalshi's single-order read has it. An order known to lack whose read finds nothing, or fails, is added from the feed's latest update of it (its market, side, price, counts, fill costs, creation time and subaccount), so an order placed on the website is added within a couple of seconds instead of a minute. An update with a status improvedbroccoli doesn't know, or with no creation time (an order from an earlier day would otherwise be dated today), isn't used: the next round reads the order again. Once the check has succeeded, that next round comes 5 s later, not a minute, and so does one for a change still to price, since the gateway refuses every order meanwhile, backing off while the same orders keep waiting (KaDesk's decisions 38 point 3 and 39; step 9b-ii's first checkpoint run met it: the feed's update of an immediate-or-cancel order seems to lack the creation time). The order's later updates are compared as they come (step 7b-iii), and Kalshi's reads at the next check (a start, a restart or miss of the order stream, a dropped step) confirm it.

## The order ID and the retry rule

- **A UUID for every order.** Each order carries a UUID `client_order_id`, recorded with the order before it's sent. Phase 1. *(KVoo's D22 and architecture, "Order IDs")*
- **What Kalshi does with it.** Kalshi refuses a duplicate while the first order is open (HTTP 409, `order_already_exists`). An ID is unique per subaccount and exchange shard (Kalshi splits order handling into shards, and a subaccount's orders belong to one). Kalshi doesn't promise to refuse it after the order has closed, so the ID protects only while the order is open. *(KVoo's D122 point 1)*
- **After an unknown outcome,** such as a timeout, a 5xx or a dropped connection, **nothing is resent until the order has been looked up.**
  - **Found:** it isn't resent.
  - **Not found, once Kalshi's data has caught up:** it is resent with the same `client_order_id`, so that if the first attempt is open after all, Kalshi refuses the copy with a 409.
  - **A 409:** an open order holds the ID. The response doesn't return the order, so it's looked up.
  - **Never reused without a lookup.**
- **Where the lookup goes.** It uses the `user_orders` stream, or Get Orders in the live and historical tiers, and also the fills, so it covers closed and filled orders too. A fast fill or cancel can't hide an order that went through. *(KaDesk's decision 12 point 6, which widens KVoo's D122 point 1)*
- **"Not found" needs Kalshi's data to have caught up.** `GET /exchange/user_data_timestamp` must be at or after the submission time plus a safety margin of 2 s (KaDesk's decision 21 point 4). The submission time is recorded in Kalshi's server time, with the clock offset below. The result is checked against the `user_orders` feed. *(KVoo's architecture, "Order IDs")*
- **A resend is the same order.** It isn't counted again in exposure or cost, and the identical-order rule doesn't refuse it. It still passes every other check again, the caps and the kill switch's stopping included. *(KaDesk's decision 12 point 6; this file's reading of it)*

Phase 1. *(KVoo's D22 as amended by D122 point 1; KaDesk's decision 12 point 6. This replaces KaDesk's D22's original "a quick retry reuses the same ID")*

### As built (step 9d-i): the lookup and the resend

*Money path step 9d-i, 2026-11-19* (KaDesk's decision 45 points 2 to 4 and 8). The lookup is `packages/core/src/gateway/order-lookup.ts`; the gateway
(`gateway.ts`) asks it and acts on what it finds.

- **Which orders:** improvedbroccoli's own, of any account (since step 12b each is looked up in the account the store holds it in, where it was sent), that the store holds open with no Kalshi order ID, as `unknown` or `committed`.
- **When:** 2 s after an outcome turns unknown (an unknown create, a throw after a commit, a failed commit the store couldn't settle),
  once at start for every such order the store holds, and every 10 s while one is unsettled. Never while the order tracker still holds
  a step for it.
- **A commit this run never sent** (its commit failed and the gateway refused it) is ended `refused`, code `not-sent`, from the store
  alone. One whose send is about to begin or under way is left alone.
- **Looking on Kalshi:**
  - Kalshi's portfolio must have caught up: `user_data_timestamp` at or after the moment the outcome turned unknown (the commit plus 30 s
    for a commit with no later step), in Kalshi's clock, plus 2 s. It waits while the clock offset isn't measured or is over 5 s.
  - Get Orders for the market, every status, the order's own account, from 10 minutes before the commit (Unix seconds), up to 5 pages of
    1000; and the historical orders for the market when Kalshi's cutoff is after that start.
  - The order is matched by its `client_order_id` (the order's key), whatever its case. One match is found; none is absent; two are
    ambiguous. A page that skipped orders, a failed read or a list past 5 pages settles nothing.
- **Right before acting,** the lookup reads the store again and asks the tracker again: a row that changed meanwhile, or a step the
  tracker now holds, waits for the next pass. So a feed update that lands during the lookup is never overridden.
- **Found:** the step Kalshi reports is written (`accepted`, `canceled` or `executed`, with its order ID). A resting one can then be
  cancelled at once.
- **Absent:**
  - **Resent once,** when this run sent it, its outcome is unknown, and the lookup settles within 60 s of its commit. The resend carries
    the same `client_order_id` and the stored facts (`commitOrder` must answer "repeat"), goes in the gateway's turn through every check
    but the identical-order rule, and counts once: the stored order is left out of the orders in flight, and the day's cost isn't added
    again (the day is refused only if it is over the cap already). The resend never ends the order itself: a check that refuses it, a step
    the tracker now holds, or the minute passing during its checks hands it back to the lookup. Its next pass, once Kalshi has caught up
    past that moment, re-reads the store and asks the tracker first: within the minute it may resend; past it, it ends the order. So a
    step that landed meanwhile is never overwritten. A create Kalshi refused `order_already_exists` proves an open order holds the key,
    and that order is never ended as not found.
  - **Otherwise it is ended** `refused`, code `not-found`, with a line: an earlier run's order, one past 60 s, or one whose resend was
    spent. Its day's cost stays counted.
- **What the gateway sees of a resend:** `gateway: an order was resent and placed`, or the outcome as for any send; an audit row
  (`intent`, with `code: 'resend'` when placed).
- **Its lines** (`order lookup: …` and the gateway's) are fixed phrases with counts and reasons only. While some stay unsettled, a line
  at most once a minute gives how many and why (`held`, `store`, `sending`, `clock-unknown`, `timestamp-failed`, `behind`,
  `read-failed`, `skipped`, `too-many-pages`, `ambiguous`, `handler`).

## Kalshi's errors and the clock

Phase 1. *(KVoo's D122 point 3; KaDesk's decision 12 point 6)*

- **The clock.** A request's timestamp must be within 30 seconds of Kalshi's clock, or it's refused. improvedbroccoli measures its offset from Kalshi's clock and signs with the corrected time, in main and in the core.
- **A large offset,** more than 5 s: new orders are refused, and cancels still go. *(KaDesk's decision 21 point 4, which sets the limit KaDesk's decision 12 left open)*
- **A 401 isn't retried.** A retry would fail the same way.
- **A 429 is backed off, not hammered.** Exponential backoff with bounded retries. An order is never resent blindly: it is looked up first, as above. *(KVoo's architecture, "Rate limiting", Agreement section 4.3)*
- **A 500 or 503 is retried with backoff.** For an order, a 5xx is an unknown outcome, so the retry rule above applies first.
- **`PERMISSION_DENIED`** means an IP allowlist is refusing the request.
- **A 409** means the ID is held by an open order, as above. A 409 `trading_is_paused` or `exchange_is_paused` is a pause (see the check on pauses). *(KaDesk's decision 15 point 3)*
- **Kalshi's order errors** come as `{"error": {"code", "message", "details"}}` (verified 2026-11-17). Beside the codes above, two matter to orders: `market_inactive` and `too_many_orders_in_batch`. A post-only order that would cross is `invalid_order` with details "post only cross". The order client keeps only the code, from a fixed list, and never logs the message (see "As built (step 4)").
- **An account holds at most 100 keys that it manages itself.**
- **The audit log and the error-rate alarm.** Every order action goes in the audit log (built in step 9c-iii: see "The audit log" below). An alarm fires on a high error rate: 5 failed order requests in 60 s make the gateway refuse new orders until the rate falls, without latching. Cancels still go. *(KaDesk's decision 21 point 4, which sets the threshold KaDesk's decision 12 left open.)* The recorder keeps the REST responses on the order path too: orders, order group calls, and the position, resting-order and fill reads that reconciliation uses. *(KVoo's D22; KaDesk's decision 8 point 8; plan's safety table)*

## The audit log

*Money path step 9c-iii, 2026-11-19* (KaDesk's decision 40 point 5, KaDesk's decision 43 point 6). The table is the ledger's `audit_log` ([ledger.md](ledger.md)); the core's writer is `packages/core/src/ledger/audit-writer.ts`, the gateway's rows are in `gateway.ts`, and main's outbox is `apps/desktop/src/audit-outbox.ts`.

- **What goes in:**
  - each intent the gateway is given, once its result is known: `placed`, `not-placed` (with Kalshi's code), `unknown` (with Kalshi's code, when there is one), or `refused` (with the check's reason); with the order's key once it was given one, and the market when the intent was readable. From step 9d-i a resend is an intent row too, `placed` with `code: 'resend'` (its other outcomes keep their own code); what the order lookup finds, and an order it ends, are the order's own steps in the committed orders, not audit rows;
  - each cancel the gateway is asked: `canceled`, `not-confirmed`, or `refused` (with the reason it wasn't sent), with the order's key and, when known, its market;
  - main's: the trading lock set (`lock`, `locked`) or cleared (`unlock`, `unlocked`, or `refused`, `not-unlocked` when an unlock ended still locked: its save failed, or a later click overtook it), each press of the kill switch (`latch`, `pressed`, with the code `trip` or `while-closed` when an order group's trip began it, none for the owner's press; decision 43, 69a). The `latch` / `latched` and `rearm` / `rearmed` rows of earlier runs stay readable, with no ledger migration. Rows follow changes: the state main loads at start is not a row, and a lock while locked leaves none; every press makes one.
- **Never** a price, a count, a ticker beyond the order's own row, an ID other than the order's key, or Kalshi's text.
- **How it's written.** The core queues each row and writes it through the ledger's worker, in order, one at a time: a write the ledger can't take yet is tried again (1 s, doubling to 30 s); a row the ledger refuses as malformed is dropped with a line; past 10,000 waiting, the newest are dropped with a line. Rows that come before the ledger is up wait (up to 100). At shutdown, rows not yet written are said.
- **Main's rows** go to the core as they happen; while no core is ready, main keeps up to 100 (the oldest dropped past that, with a line) and sends them at the next core's start, each with its own time.
- **A row that can't be written never changes what an order does:** the gateway's call to the log is guarded, and an order goes or not as it would without it.
- **Rows can be lost, rarely, and written twice, more rarely.** Queued rows live in memory: a core that ends before writing them loses them; rows that come after the shutdown began are not written (said once); rows in main's outbox when main quits are not sent. A row whose write landed but whose answer was lost is written again. The order's own steps stay in the committed orders, so no money record depends on the log.
- **A code that doesn't fit the ledger's form** (`[a-z0-9_-]`, up to 80) is recorded as `other`, and a cancel's key is kept only when it is improvedbroccoli's own form (a lower-case UUID).

## `post_only` and orders that fill at once

- **Post-only is the owner's toggle for a resting order** (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 26 point 4). The ticket's Post-only checkbox, just before Send, is off by default, one per tab, and never saved ([screen.md](screen.md), "As built"). With it on, the order goes `post_only` and Kalshi refuses it if it would fill at once, instead of filling it, which closes the gap left when the core's copy of the book lags Kalshi's. Phase 1. *(fluffyfiesta's decision 15 cut 4 and fluffyfiesta's decision 26 point 4, which replace KVoo's D51 point 4's rule that every order meant to rest goes as `post_only`, on every path; that rule had replaced KaDesk's D48 point 9's that an order sent from the ticket's summary went without it)*
- **Fail closed at every layer: only an explicit `false` drops post-only.** The window always sends the toggle; the protocol takes `ticket-place`'s `postOnly` absent or a boolean and refuses anything else (`ticket-place: bad postOnly`); the ticket service adds `postOnly: false` to the gateway's intent only when told exactly `false`; the gateway reads an absent `postOnly` as post-only and one that isn't a boolean as `malformed`. Phase 1. *(fluffyfiesta's decision 15 cut 4)*
- **With post-only off, a resting order that crosses fills at once,** all or part, at up to its own limit and paying the taker's fee; any part not filled rests at its price, good-till-cancelled. There is no 3-tick check on it: a resting order has no band (fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 28 point 3), and the caps count every order as filling in full at its limit. The same holds for one the preview showed resting if the book moves through its price before it reaches Kalshi. Phase 1. *(fluffyfiesta's decision 28 point 4)* *Production check, 2026-11-28 ([orders-check.md](orders-check.md), C4):* a crossing buy of 1 contract sent without `post_only` filled at once, so Kalshi takes a left-out `post_only` as off, as its docs say.
- **The toggle changes only check 13 and the request's `post_only`.** The identical-order rule (the toggle is no part of its key), the caps, never-flip, shard funding and the day's cost are as for any resting order, and the request is otherwise unchanged: good-till-cancelled, not `reduce_only`, `cancel_order_on_pause`, its market's order group and `taker_at_cross`. *(fluffyfiesta's decision 15 cut 4)*
- **Kalshi's two forms of the post-only refusal:** an `invalid_order` error with details "post only cross" at placing, or a cancel with the reason `PostOnlyCrossCancel`. The gateway treats both as a refusal. *(KVoo's D51 point 4)*
- **A take and a Close never go `post_only`, and a Close's put-backs always do.** A take and an immediate close are immediate-or-cancel, each sent by one press of its own button (fluffyfiesta's decision 15, cut 1); a put-back is a closing-only resting order. So any `postOnly`, true or false, on an intent with `close`, `take` or `closingOnly` true is `malformed`, and a `ticket-take` that carries `postOnly` is refused (`ticket-take: unknown field postOnly`). Until cut 1, a take or a Close needed the extra press, the owner's confirmation that it may fill at once. Phase 1. *(KVoo's D51 point 4, its extra press cut by fluffyfiesta's decision 15; fluffyfiesta's decision 15 cut 4)*
- **Immediate-or-cancel and fill-or-kill orders** always count as filling at once. They never go `post_only`. An immediate close and a take are immediate-or-cancel; neither needs an extra press (fluffyfiesta's decision 15, cut 1). Phase 1 sends no fill-or-kill order at all (see "Order settings"). *(KVoo's D51 point 4; KaDesk's decision 15 point 6; KaDesk's decision 21 point 3)*
- **The crossing test.** The core decides from its own copy of the book whether an order would fill at once (check 13): a post-only resting order that would is refused (`would-cross`), and a take that wouldn't is refused (`not-crossing`). A resting order with post-only off isn't judged there. So a resting order fills at once only when the owner sent it with post-only off; with post-only on, any path gets a refusal, not a fill. Until fluffyfiesta's decision 15's cut 1 the core also refused an order that would fill at once unless it carried the extra press's approval (`extra-press`); that press is gone from the ticket, the protocol and the gateway. Phase 1. *(KVoo's D48 point 9, KaDesk's D49; the extra press cut by fluffyfiesta's decision 15; fluffyfiesta's decision 15 cut 4)*
- **The ticket's summary says whether the order would fill at once.** With post-only on, its warning says the order would be refused ("Turn post-only off or change the price.") and Send is off; an order that crosses by the time it is checked is refused, by the core or by Kalshi. With post-only off, a line (not a warning) says it would fill at once, at the owner's price or better, paying the taker's fee, any part not filled resting, and Send stays on. A preview that can't say whether the order crosses keeps Send off whatever the toggle. Take still fills at once at its slippage limit, on one press while its preview for that exact price is fresh and says it crosses. Phase 1. *(KVoo's D51 point 4; fluffyfiesta's decision 15, cuts 1 and 4; fluffyfiesta's decision 28 point 4)*
- **improvedbroccoli sends no order that would fill at once on its own:** only the owner's press does (Take, Close, or Send with post-only off). The exceptions are resends after an unknown outcome (step 9d-i), of orders the owner sent this way: a stored immediate close is resent within its 60 s, and its slippage limit is judged again with its stored price (KaDesk's decision 46 point 2; until fluffyfiesta's decision 15's cut 3, its at-once band); and a stored resting order goes without post-only again only when this run's memory holds it as sent so (`notPostOnlyKeys`, kept beside the closing-only and take keys). The store doesn't keep the flag, so a resend whose flag isn't known goes post-only, and a put-back is always resent post-only. Phase 1. *(KVoo's D48 point 9; fluffyfiesta's decision 15 cut 4)*
- **One-click and orders that fill at once.** KaDesk's rule was that one-click never skips the extra press; with the press cut (fluffyfiesta's decision 15, cut 1) there is none to skip, and how a click on the chart places is fluffyfiesta's decision 26 point 5: post-only as the toggle says. As built in step 6, an armed click never sends an order that would fill at once: it is a buy priced away from the market, and it is sent only when a fresh preview of that very order says it would not trade at once, whatever the toggle; otherwise it fills the ticket and sends nothing. A drag that would trade at once is refused in the window, and by the gateway (`would-cross`). See "As built (step 6): orders from the chart". *(KaDesk's decision 12 point 6; fluffyfiesta's decision 26 point 5; fluffyfiesta's decision 29 point 2)*

### Order settings

- **Self-trade prevention** is set on every order: `self_trade_prevention_type` is `taker_at_cross` (Kalshi requires the field; the other value is `maker`). With `taker_at_cross`, an incoming order that would match the owner's own resting order is cancelled at the cross, rather than the resting one. *(KaDesk's decision 15 point 7; KVoo's M4 and KaDesk's D48 point 11; plan's safety table)*
- **`cancel_order_on_pause`** is set on every resting order (Kalshi's default is off), so that nothing rests unwatched through a pause. *(KaDesk's decision 15 point 7; KVoo's D48 point 11; plan's safety table)*
- **Constraints between options.** `expiration_time` can't be combined with immediate-or-cancel, and `reduce_only` needs immediate-or-cancel. The order's shape check refuses a combination Kalshi would refuse. *(Kalshi's Create Order page, read on 2026-11-16: a `reduce_only` order "will be rejected unless time_in_force is immediate_or_cancel", and `expiration_time` can't be combined with immediate-or-cancel)*
- **Phase 1's order types are three, and no more.** A resting good-till-cancelled limit order, `post_only` unless the owner's toggle is off (fluffyfiesta's decision 15 cut 4; until then always `post_only`). An immediate-or-cancel order: a close or, from Kenning's decision 46, a take (each sent by one press since fluffyfiesta's decision 15's cut 1; before it, only behind the extra press) (see 'As built (the take order)'). No fill-or-kill order, and no `expiration_time` on any order. The order's shape check refuses the rest, so there are the fewest paths to test before the gate. *(KaDesk's decision 21 point 3)*
- Phase 1. Kalshi has no market orders; the time in force is good-till-cancelled, immediate-or-cancel or fill-or-kill. *(KVoo's architecture, "Native orders")*

## Native confirmations: gone

*fluffyfiesta's decision 15 cut 2 (fluffyfiesta's decision 28 point 5), 2026-11-27.* No order asks the owner a native question any more. With the band gone (cut 3, "The slippage limit", below) nothing at check 11 needs an ask, so the machinery that existed only for one went with it:

- **In the gateway:** no ask, no second pass, no approval, no `not-confirmed` refusal (the cancel result's `not-confirmed`, which means Kalshi didn't confirm a cancel, stays). `OrderIntent` has no `noConfirmation`; a leftover one in an intent is ignored, never malformed.
- **In the core and main:** the core's ask to main and its answer are gone, and main's order box (`apps/desktop/src/order-confirm.ts`) is deleted, with the protocol's `order-confirm` messages.
- **What stays native:** key removal, the pickers, the quit gate during a key setup and the start refusals. The in-page confirmations (the caps' lift, the trading unlock) stay too, and so does the one-off key's own confirmation for a key setup and for transfers ([stopping.md](stopping.md)).
- **Nothing new passes:** every order that a box once let through is now either sent under the slippage limit or has no band to pass (a resting order); every refusal the gateway gave without a box it still gives.

*History.* KVoo's D22 and KaDesk's D48 point 9 asked a native confirmation for a large order, an order with no centre to judge its band by, an immediate close outside the band and (Kenning's decision 69) a resting order inside the spread outside the 10-cent band. Step 9e-ii (2026-11-20, KaDesk's decision 46 point 5) built it: main's warning box with Don't send as its default, a single-use approval bound to a hash of the exact order and expiring after 30 s, and the whole gateway run again on yes. fluffyfiesta's decision 15 cut 2 removed all of it.

### As built (step 9e-iii): the one-action Close

*Money path step 9e-iii, 2026-11-20* (KaDesk's decision 46 point 6). The code is:
- the Close (`packages/core/src/gateway/one-action-close.ts`);
- its price, the slippage limit (`price-band.ts` `slippageLimit`; until fluffyfiesta's decision 15's cut 3 the at-once band's edge, `atOnceEdge`);
- its wiring in the core (`core-control.ts`);

The Close button comes with the ticket.

**The Close**

It closes one market's whole position, in steps, on one press of Close (fluffyfiesta's decision 15, cut 1: the extra press it once needed, `no-press` without it, is gone). One Close or put-back runs at a time; another is
refused (`busy`). Every read and order it makes has the gateway's 20 s deadline.

1. **The reads.** Once Kalshi's portfolio has caught up with the fill floor, it reads the market, the event's positions, Kalshi's
   resting orders in the market, and the store's open orders. Anything unreadable: `unreadable`, and nothing is done.
2. **When it stops at once:**
   - The market is flat: nothing to do.
   - An order improvedbroccoli didn't place rests on the far side: `blocked`, with a line asking the owner to cancel it on Kalshi's site.
   - One of improvedbroccoli's far-side orders is still being placed: `in-flight` (try again in a moment). improvedbroccoli's own immediate closes
     never count as in flight.
   - A listed order whose store row is improvedbroccoli's and already canceled is improvedbroccoli's, waiting to leave Kalshi's list.
3. **Before any cancel,** it checks what it can, so the owner's closing orders aren't cancelled for a Close that can't go:
   - the market active (`not-active`);
   - the book watched, live, reliable, heard from within 30 s and not crossed, with an opposing price, and a close price to be had
     (`no-price`).
4. **The cancels.**
   - improvedbroccoli's own far-side resting orders are cancelled through the gateway. It stops at the first cancel that fails.
   - It then waits, up to 10 s, until Kalshi's list no longer shows any of them.
   - A cancel not answered canceled is read back: it counts only once ended. Canceled is offered for what remains of it;
     executed is not offered.
   - Still listed, or not read back: `cancels-not-confirmed`, and nothing is sent.
5. **The close.**
   - **Fresh reads first.** It reads the position (caught up) and the market again, and sizes the close at the position's whole
     contracts. A fraction left is said, for Kalshi's site.
   - **Its price** is 3 ticks through the far side's best opposite price (`slippageLimit`, fluffyfiesta's decision 15 cut 3 and fluffyfiesta's decision 28
     point 2): a book that moved more than that by check 11 refuses it (`slippage`), the orders kept to put back.
   - **With nothing to price against** (an empty opposite side, or a grid that can't be read) it ends as `no-price` before
     anything is cancelled. Nothing asks the owner (fluffyfiesta's decision 15 cut 2; until then, with no centre, the gateway asked).
   - **How it goes:** an immediate close, in YES terms (an ask is a YES sell, a bid a YES buy).
6. **The answer.**
   - **Not placed:** the cancelled orders are kept to put back.
   - **Placed:** read back from Kalshi for its fill, and the position read again.
   - **A partial fill** is said, and the rest is left to the owner.
   - **Nothing filled:** the offer stays, if the position still reads as before.

**The put-back**

It never opens or flips a position.

- **It reads first,** as the Close does; unreadable: `refused`, and the offer is kept.
- **What it places:** only orders on the position's far side, and only while the far side's orders, with those put back, fit
  the position. It reads the position again before each order. The rest are dropped with a line.
- **The gateway backs it:** each put-back order carries `closingOnly` (and, until fluffyfiesta's decision 15's cut 2, `noConfirmation`). The gateway refuses a resting order
  marked `closingOnly` (`not-a-close`) unless its own fresh position read finds it on the far side of a held position.
  - So a put-back order can't open a position when it is placed, even if the position changed while the put-back ran.
  - A resend after an unknown outcome keeps the mark: the gateway remembers this run's closing-only orders.
  - Once it rests, it is a resting close like any other, which the never-flip guard watches after fills.
- **Offers and whole contracts.** An offer is put back in whole contracts. One that fits Kalshi's listed orders but not improvedbroccoli's
  orders still in flight is kept (try again in a moment). One the gateway refuses as `not-a-close` is dropped.
- **Each is a new resting order** through the whole gateway.
- **What stays offered:** one refused stays offered; one placed or of unknown outcome is dropped.
- **An offer lives 10 minutes.**

## The slippage limit

Phase 1. *fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 26 point 3 and fluffyfiesta's decision 28 points 1 to 3 (2026-11-27).* The code is `packages/core/src/gateway/price-band.ts` (`SLIPPAGE_TICKS`, `slippageLimit`, `slippageBase`, `judgeSlippage`, `bookReadable`), check 11 in `gateway.ts`, the Close's price in `one-action-close.ts`, and the ticket's preview (`packages/core/src/ticket/ticket-band.ts`, `ticket-service.ts`).

- **A take or a Close goes as a limit 3 ticks through the best opposite price** (`slippageLimit`, `SLIPPAGE_TICKS` = 3). An order on the bid side of the YES book (a YES buy or a NO sell) counts up from the best ask; one on the ask side (a YES sell or a NO buy) down from the best bid. So it fills at the best price when the book holds and never pays more than 3 ticks worse. The per-order cap bounds a take; a Close keeps no per-order cap and sells the whole position, bounded by `reduce_only` and never-flip (fluffyfiesta's decision 28 point 2).
- **A tick is a step of the market's own price grid,** not a cent (fluffyfiesta's decision 28 point 1): 1 cent on most markets, 0.1 cent on a tapered market's deci-cent ranges, finer on finer grids. So a take or a Close there may fill nothing against a thin best level. Near 1 or 9999 the limit stops at the grid's end, so it may be fewer ticks, never more.
- **A take's limit counts from the better for the owner** of the price the window showed and the core's best opposite price at the press (`slippageBase`): the lower for a buy on the bid side, the higher for a sell on the ask side. So it is never more than 3 ticks through either. The ticket works it out at the press and sends it as the intent's price; the preview's cost and fee for a take are priced at the limit, not at the shown price, and the take's result carries the limit it was sent at.
- **Check 11 judges it again** (`judgeSlippage`), on the book the gateway reads there: a take's or a Close's price must be at or on the passive side of the limit from the best opposite price now, or it is refused `slippage` ("the price moved more than 3 ticks before the order went; nothing was sent"). The gateway never moves the price: check 10 has already priced the cost and fee from it, and the maximum fee is priced at the worst fill price.
- **Fail closed.** An empty opposite side refuses (`nothing-to-fill`); a grid that can't be read, or a best opposite price off it, refuses (`off-grid`); a book that can't be read, or is crossed or locked, refuses (`book-not-live`). A Close with nothing to price against ends before anything is cancelled, so it cancels none of the owner's orders. After a partial Close the rest is left to the owner.
- **A resting order has no band** (fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 28 point 3), whether or not the caps are lifted, and wherever its price sits. Check 11 still refuses it `book-not-live` on a book that can't be read, or is crossed or locked (`bookReadable`). A resting order with post-only off that crosses the book fills at up to its own limit, with no 3-tick check; the ticket says before Send that it would fill at once (fluffyfiesta's decision 28 point 4).
- **Kalshi's empty-side placeholders are no price.** A live quote with a YES bid of 0 or a YES ask of $1 means that side is empty, never a real price (Kalshi sends these values for an empty book; whether its ticker channel does is unverified, see [market-data.md](market-data.md), "The ticker and trade channels"). The order ticket and the caps take prices from the book, or treat those values as no price, and never trade on a quote while the feed isn't live (the live-feed guard below).
- **Crossed or locked books,** which happen briefly, refuse orders until the live feed has resynced them (KaDesk's decision 41 point 3, which replaced judging them against the last consistent snapshot).
- **The ticket's prices come from the gated quote.** The event view's rows carry the live book's YES bid, YES ask and weight of money even when pricing refuses the market (a status other than `active`); the ticket takes its prices from the gated `state` or `quote`, and only from a view whose state is `ready` (an event Kalshi no longer has is `not-found`, with its prices blanked). Phase 1. *(The batched review of 2026-11-17)*

### History: the price bands

The slippage limit replaces the price bands of KaDesk's decisions 21 point 4, 41 and 46 and Kenning's decision 69 (fluffyfiesta's decision 15 cut 3). They were:

- **A resting order's band:** 10 cents either way of the midpoint, inclusive, or of the last trade when one side of the book was empty (KaDesk's decision 41 point 3). Kenning's decision 69 (2026-11-26) gave a resting order at or behind the best price on its own side no band (`behind`), and let one inside the spread, or on an empty side, outside the 10 cents through after a native confirmation instead of refusing it.
- **The at-once band:** an order that would fill at once had to stay within 5 cents around the midpoint (or the last trade, with its own side empty) and within 3 ticks of the best opposite price (KaDesk's decision 46 point 3, step 9e-i). With neither a midpoint nor a last trade (`no-centre`) it needed a native confirmation; outside the band it was refused `price-band`, and with no readable band `no-price-band`.
- **An immediate close** faced the band like any order and could go outside it after a native confirmation (KaDesk's decision 12 point 2).

*Production check, 2026-11-27 ([band-check.md](band-check.md), "The run of 2026-11-27"):* under Kenning's decision 69, a resting buy 20 cents or more behind the best bid went with no box and was cancelled; one inside the spread and outside the band asked the box, which sent nothing when declined and, sent, rested as the best bid and was cancelled. fluffyfiesta's decision 15 cuts 2 and 3 removed both the band and the box afterwards.

## What the ticket and its summary show

Phase 1. The ticket and its summary are a guarded path. *(KVoo's D48 point 7, KaDesk's D49 point 8 and KaDesk's D51 points 3 and 4; plan's safety table)*

- **Both the contract count and the dollar cost, always,** in the ticket and in its summary, whichever was typed. A quantity typed into the wrong field must show up as a dollar figure. *(Plan's safety table)*
- **Whether the order would fill at once,** as above. With post-only on, Send is off while the summary says the order would fill at once; with it off, the summary says so in a line and Send places it, to fill at once at up to its price (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 28 point 4). Take fills at once at its slippage limit, on one press (fluffyfiesta's decision 15, cut 1). *(Plan's safety table)*
- **The order's fees and its maximum cost.** *(KVoo's D48 point 7)*
- **The amount the order adds to the day's cost, so that a cap isn't a surprise.** *(KaDesk's own addition; no source asks for it)*
- **Payout, profit if right and maximum loss,** as KVoo's D48 point 7 sets for the summary, only for a market that passes the $1-payout test (KVoo's D51 point 3): `market_type` is `binary` and `notional_value_dollars` is 1; `strike_type` isn't `functional`, `functional_strike` is empty and `settlement_bounds_type` is `default`; and its `custom_strike`, if it has one, is a shape known to pay $1. For any other market these three are withheld, and the summary says so. *(KVoo's D51 point 3 and architecture, "Payout types")*
- **A price that follows the best price on the order's own side** (the best bid for a buy) until it's edited, and stops following once the order is sent. It never moves an order that is already resting.

Phase 1's ticket is the minimum to trade one market; the rest of the screen is in KaDesk's plan. The summary's other items from KVoo are an open question.

### As built (ticket-i): the ticket's core side

*The minimal ticket's first part, 2026-11-20* (KaDesk's decision 47). The code is:
- the ticket service (`packages/core/src/ticket/ticket-service.ts`);
- the data channel's requests (`data-channel.ts`), with their checks (`packages/protocol/src/validate.ts`);
- the core's wiring (`core-control.ts`);

The window (ticket-ii) only shows what these give. Every money figure is the core's.

**The intent and the requests**

- **The intent** from a window is exactly five fields: the market, YES or NO, buy or sell, that side's price, and whole contracts.
  - Any other field refuses it at the data channel's border, so a window can never send a close or a flag.
  - The service hands the gateway a fresh object of those five fields only: a resting order, checked by the whole gateway.
  - **Post-only** (fluffyfiesta's decision 15 cut 4) rides beside the intent, never in it: `ticket-place` is `{ intent, postOnly? }`, `postOnly` absent
    or a boolean (anything else is `ticket-place: bad postOnly`), absent meaning post-only. The data channel passes it on, and the service
    adds `postOnly: false` to the gateway's five fields only when told exactly `false`; anything else adds nothing, which the gateway
    reads as post-only. A `ticket-take` that carries `postOnly`, whatever its value, is refused (`ticket-take: unknown field postOnly`).
    The preview carries no toggle: it says whether the order would cross (`wouldCross`), and the window judges Send with the toggle.
- **The Close request** is `ticket-close` with `{ ticker }`: one press of Close sends it (fluffyfiesta's decision 15, cut 1). The parser refuses a
  message that still carries `press`, whatever its value (`ticket-close: unknown field press`), rather than ignoring it. The service
  then calls the one-action Close, which takes no press. (Until the cut the request went on only with `press: true`, the owner's
  confirming click, checked by the parser and again by the channel.)
- **The pools.** The previews have their own pool of 4 requests in flight. The order requests (place, cancel, Close, put-back) have
  theirs, of 8. Neither shares the channel's 32 other requests, so a slow preview can't keep the owner from closing or cancelling.

**The preview**

- **What it reads,** each with a 20 s deadline: the market, which must be active, the fee, and the day's cost.
- **What it gives:**
  - the maximum cost and fee, worked out as the gateway counts them;
  - the day's cost before and after, the cap, and whether the order would pass the cap;
  - whether the order would cross the book, judged on the core's own live book. The book must be live, reliable and heard from
    within 30 s;
  - for a market that passes the $1-payout test, the payout, the profit if right and the maximum loss. These are counted as if the
    order opens a position, as the gateway counts its cost;
  - for a take, its slippage limit (see "As built (ticket-iii)"); a resting order's preview has no band (fluffyfiesta's decision 15 cut 3; from ticket-iii
    until then, the price band).
- **When it gives nothing** (`unavailable`), with a fixed reason: an unreadable or inactive market, an unpriced fee, no live book,
  a count over the per-order cap, or an off-grid price.

**The market's state** is a subscription, up to 4 at once.

- **What it holds:**
  - the signed position (null when it can't be read);
  - improvedbroccoli's own open orders in the market, in YES terms, each at the count it was committed at (the store keeps no fills, so a
    partly filled order still shows its whole size);
  - how many open orders there were placed elsewhere, and from ticket-iii the newest 20 of them (see "As built (ticket-iii)");
  - how many cancelled orders the Close keeps to put back.
- **When it is pushed:** at once; on every fill or order update from the private feed (the orders at once, the position after it,
  read again 300 ms and 2 s later); and every 5 s.

**Answers**

- A Close or a place of unknown outcome is said as `unknown`, never as refused. The window must not offer another Close or a
  put-back until the state shows the position.
- The put-back counts unknown outcomes too.

**The core's wiring**

- The service is built after the one-action Close, in a real run only.
- It is fed by the private feed's fills and order updates.
- It is stopped first at the shutdown, and no window reaches it once the shutdown has begun.

### As built (ticket-ii): the window

*The minimal ticket's second part, 2026-11-20* (KaDesk's decision 47). The code is in `packages/ui/src/ticket/`, all guarded:
- the model (`ticket-model.ts`: the form, the intent, the summary's and the state's text);
- the client (`ticket-client.ts`, over the page's request client; its rules are in [desktop.md](desktop.md), "The page's side of the
  ticket's requests");
- the panel (`TicketPanel.tsx`), which the ticker box shows under the book of the market it watches.

The window does no money arithmetic: every figure is the core's preview, shown as it comes.

**The form**

- **YES or NO, Buy or Sell, a price in cents, and whole contracts.** The price takes at most two decimals, 0.01¢ to 99.99¢; the count
  1 to 10,000.
- **The price follows the best price on the order's own side** until the owner edits it: a YES buy follows the best YES bid, a YES
  sell the best YES ask, a NO buy the best NO bid (100¢ less the YES ask), a NO sell the best NO ask. While the feed is live it
  follows the core's own book when the book is synced, reliable and not crossed (Kalshi's $0 and $1 placeholders dropped), however
  long since the market last changed; otherwise it follows the quote, but only while the quote is under a minute old. A feed that
  isn't live stops it following. Changing the market, the side or the action starts it following again; a Send stops it.
  - *The checkpoint of 2026-11-20:* the first version stopped following whenever the ticker box marked its quote old. In a quiet market
    (no change for a minute) the price then followed nothing, though the book was live, and pressing NO left it blank.

**The summary and Send**

- **The summary** shows the order, its contracts and the dollar cost (always both), the maximum fee, the day's cost before and after
  with the cap, and the payoff (for an order that opens a position) or why it is withheld.
- **Send is on only** for a good intent with a fresh preview of that very intent: ok, saying whether it crosses, not crossing while
  post-only is on, not over the day's cap, and every figure a whole number. A preview older than 6 s counts as being worked out, and a new intent clears the old preview. The guard is
  looked at again at the click. A resting order has no band, so its price never turns Send off (fluffyfiesta's decision 15 cut 3). *(History: from ticket-iii the price also had to be inside the price band, or have no market price to judge it by; Kenning's decision 69 let a resting order's price be behind the best price on its side, or outside the band with Send asking a native confirmation. fluffyfiesta's decision 15 cuts 3 and 2 removed both.)*
- **The post-only toggle** (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 26 point 4) is a checkbox labelled "Post-only" just before Send, held by the
  tab's `TicketController`: off in each new tab and at each start, kept across a market switch inside the tab, never written to the
  workspace save or local storage, and not restored by Ctrl+Shift+T. Send sends it as it is at the click, and `summaryView` judges
  Send with that same value.
- **A crossing price** with post-only on shows the warning "This order would fill at once, and post-only is on, so it would be refused.
  Turn post-only off or change the price." (`CROSSES_POST_ONLY`) with Send off. With post-only off the summary adds the line "This order
  would fill at once, all or part, at your price or better, paying the taker's fee; any part not filled rests at your price."
  (`FILLS_AT_ONCE`, a line, not a warning) and Send stays on (fluffyfiesta's decision 28 point 4). A preview whose `wouldCross` isn't a boolean counts
  as a figure that can't be read: Send is off whatever the toggle. A `would-cross` refusal reads "Not placed: the order would fill at once
  and post-only is on. Turn post-only off or change the price." *(Until fluffyfiesta's decision 15's cut 4 Send placed only resting post-only orders,
  and a crossing price always turned it off with "…a post-only order is refused. Change the price.")*
- **A placed order** reads "Placed: it rests on the book until it fills or you cancel it." when sent post-only, and "Placed: any part
  that did not fill at once rests until it fills or you cancel it." when sent with post-only off (`placeText`).
- **A place of unknown outcome** says the order may have gone and holds Send for that intent until the next state shows the orders list;
  only a state ends it, with no time limit (unlike the Close's 10 s). The hold stays with the intent it was for and a change of intent
  does not clear it (only the "may have gone" note goes): Send is off whenever the current intent equals any held one, so changing the
  form away and back finds Send still held, while other intents can be sent meanwhile. Holds are kept per market, across a market switch.
  A hold keys on the intent's five fields only, so flipping the post-only toggle never releases it (fluffyfiesta's decision 15 cut 4).
  *(The fresh-eyes review of trading from the ladder, 2026-11-22: before, a change of intent released the hold.)*

**The market's state**

- **The position and improvedbroccoli's own orders,** in YES terms: a sell also reads in the other side's terms ("Sell YES 1 @ 60¢ (same as buy
  NO @ 40¢)"). Each order has its Cancel. Before the first state the orders are "not known yet", never "none".
- **Open orders placed elsewhere** are counted, since they count toward the caps and can block the Close. From ticket-iii they are
  listed too (below).
- **A state that is lost or silent for 15 s greys,** with its Cancel, Close and Put back buttons off, until the next push.

**The Close**

- **Close is offered** for a known position of at least one whole contract. A fraction is left for Kalshi's site, and a note says so.
- **One press of Close sends the Close** (fluffyfiesta's decision 15, cut 1), once: the panel marks it closing before it calls the client, so a
  second press before the answer sends nothing. There is no question and no second press (until the cut, pressing Close asked "Close the
  whole position at once?" with "Close now" and "Keep", and only "Close now" sent it).
- **A Close of unknown outcome** holds Close and Put back until a state shows a different position, or for 10 s. (The core's own busy
  flag refuses a second Close while the first still runs.)
- **The result says what happened:** closed and filled; closed some with what is left (the rest of the immediate close has ended:
  close again to finish); filled nothing; or placed, with the position to check.
- **Put back** is offered while the Close keeps cancelled closing orders to put back, and not while a Close is in flight or held.

**The take**

- **One press of Take sends the take** (Kenning's decision 46; fluffyfiesta's decision 15, cut 1), once, while the take preview for that exact intent
  (the best opposite price) is fresh and ok, looked at again at the click; the take's figures show under the button before the press.
  There is no question and no second press (until the cut, pressing Take asked a question and only "Take now" sent it). The panel marks
  it taking before it calls the client, so a second press before the answer sends nothing. Take has no keyboard key and is off while the
  tab is hidden.
- **A take of unknown outcome** holds Take for the market until a state shows a different position, or for 10 s; a take is never resent.

**A market switch** keeps what a place, a Close or a put-back has in flight, said and holds, per market, above the panel. Switching
away and back shows the result, an unknown included, and the hold. The form starts fresh for each market, unless a click on the ladder or
the grid has left a fill for it (below).

**Filled from the ladder or the grid** (2026-11-22, the owner's choice). A plain click on a price in the ladder or the event grid
makes that market the one the ticket shows and fills its ticket in place with an order that rests at that level: a click on a bid buys that side
at the bid; a click on an ask buys the other side at the matching price (a 53¢ YES ask gives buy NO at 47¢, the NO bid; a NO ask gives
buy YES at the YES bid). The cell's hover says what the click puts in the ticket, in these words: "Click: set the Market panel's ticket
to buy YES at 52¢ (sends nothing)" (YES or NO and the price as the click would set them). A price that is missing, or one of Kalshi's $0 and $1
placeholders, fills nothing. The click sends nothing: it sets YES or NO, Buy and the price, marked as edited so it does not follow the
book, and leaves the contracts as they are (1 for a fresh form). The owner sets the size and presses Send, and the preview, Send's guard,
the post-only toggle as the tab has it and every cap and check apply as for a typed order. That is the click while One-click is disarmed; armed, the
same click places at once (see "As built (step 6): orders from the chart"). One fill
is pending at a time, and a later click replaces it. The market's ticket takes it once, within 15 s of the click, the age timed on a
monotonic clock (a change of the system clock cannot make a fill younger or older); an older one is dropped, and one for a market the
ticker box refuses is not kept. The ticket reads a pending fill on mount, for the form it starts with, and takes it, marking it taken,
once, in its effect, never in a render. An open ticket takes a later fill for its own market (it replaces the
side and the price); a fill for another market is left for that market's ticket. Changing the side or the action afterwards starts the
price following again. Send still needs its own press. The code is `ticket/ticket-fill.ts`, `withFill` in `ticket-model.ts`, and
the panel's `initialFormFor` and `listenForFills`; the window (`App.tsx`) has the ticker box watch the fill's market, as the account panel's Open does.

*History (2026-11-22 until step 6).* For a while after a fill was applied (`FILL_CLICK_GUARD_MS`: 500 ms at first, then 900 ms, kept per tab)
the ticket ignored pointer clicks on its own controls, through a transparent layer over its section (`data-testid="ticket-fill-guard"`), so
the second click of a double click aimed at the ladder couldn't land on a control and change the order the fill had just set. fluffyfiesta's decision 15's
cut 5 removed it in step 6 (fluffyfiesta's decision 26 point 5): the constant, the layer and `packages/e2e/ticket-fill-guard.e2e.ts` are gone. A ladder or
grid click now ignores the second click of a double click itself (`cellIntent`, below).

### As built (ticket-iii): the take's limit in the preview, the orders placed elsewhere, the labels

*The minimal ticket's third part, 2026-11-20; its band rewritten for the take's slippage limit by fluffyfiesta's decision 15 cuts 3 and 2, 2026-11-27.* The
owner chose these three after ticket-ii's checkpoint. Each answers something seen there: the 30¢ bid that Send offered and the gateway refused
(the band, since gone), an order placed on Kalshi's site that the panel only counted, and the ticket's YES/NO taken for the order book's view
toggle.

**The take's limit in the preview** (fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 28; see "The slippage limit")

- **The core works it out** as the gateway does (`slippageBase`, then `slippageLimit`), on the same live book as the cross check and with the
  market's grid from the preview's market read. `packages/core/src/ticket/ticket-band.ts` (`takeLimit`) works it out once, for the press (the
  price the gateway is handed) and for the preview (the price the take's cost and fee are counted at), so the two can't disagree. The preview
  gives it as `slippage`, only on a take's: `limit`, with the price in the order's own side's terms (a NO order's is $1 less the YES limit);
  `nothing-to-fill`, an empty opposite side; or `unreadable`, a grid or book that can't be read, such as a crossed or locked book. Anything but
  `limit` turns Take off, with a warning.
- **The take's button** reads "Take: buy YES at 50¢, at most 53¢" (the price the window shows and the preview's limit; "at least" for a
  sell), and its summary's first line says the most it pays, or the least it gets, a contract.
- **A resting order's preview has no band line,** and its price never turns Send off: a resting order has no band (fluffyfiesta's decision 15 cut 3).
- **It decides nothing.** The gateway judges the slippage limit again at the place, on the book as it is then. Like the rest of the preview,
  it has no mutation entries (Kenning's decision 22).

*History (ticket-iii until fluffyfiesta's decision 15's cut 3).* The core judged the resting band in the preview as the gateway did (`judgeRestingBand`), on
the live book and the market's last trade, and `ticket-band.ts` gave the band's edges in the order's own side's terms (an edge could fall
between two prices of the grid: a midpoint of 50.5¢ gave 40.5¢ to 60.5¢). Its answers were `inside`; `outside` (Send off); `no-centre` (Send
on, the gateway then asking a native confirmation); and `unreadable` (Send off, as the gateway would refuse `no-price-band`). Kenning's
fluffyfiesta's decision 69 (2026-11-26) added `behind` (no band, Send on) and `confirm` (outside the band and improving on the best price: Send on, a
warning, and a native confirmation), leaving `outside` to a take's at-once band. The summary showed "Price band now: 40.5¢ to 60.5¢", or
"Price band: none (the price is at or behind the best price on its side)", with a warning outside the band. A take was sent at the price the
window showed, and its fill text claimed "at 46¢ or better" from that price.

**The orders placed elsewhere**

- **The state lists them,** the newest 20, in YES terms at the count they were committed at, as improvedbroccoli's own orders are shown, with
  `others` still counting them all. The newest, so an order just placed on the site is listed. They carry no key, so the window can't cancel them: they are cancelled on Kalshi's site, as KaDesk's decision 46 sets.
- **The panel** shows them under improvedbroccoli's own orders, "Orders placed elsewhere (cancel them on Kalshi's site)", with no button, and
  "and 3 more placed elsewhere" past the 20.

**The labels.** The YES/NO and Buy/Sell toggles have visible "Side" and "Action" headings, as the price and the contracts have.

## The identical-order rule

An order the owner sends that matches one the owner sent within the last 5 s, by market, side, price and size, is refused (KaDesk's decision 21 point 4, which sets the "few seconds" KaDesk's decision 12 left open). Immediate closes are exempt, and so is a resend after an unknown outcome, which is the same order. This is separate from a retry, which reuses the order's `client_order_id`. Phase 1. *(KVoo's D48 point 9, KaDesk's D49 point 3; KaDesk's decision 12 point 2)*

KVoo also exempts its own follow-up orders (such as take-profits) and compares a replacement only with orders still resting or in flight, never with the one it replaces. Those apply when phase 2 adds them; see [positions.md](positions.md).

## The live-feed guard

Orders go only while both the market's book and the owner's private order-and-fill feed (`fill`, `user_orders`) are live, since never-flip and the caps are kept from its fills and order events. No order goes while either is down, or while the market's book is stale, resyncing, marked unreliable or unavailable. A feed that hasn't heard from Kalshi (a message or a ping) for 30 s is stale, and so is its book (KaDesk's decision 21 point 4, as KaDesk's decision 41 point 1 reads it). Built in step 9c-ii: see "As built (step 9c-ii)" under "The gateway". Cancels always go through, and so does shrinking an order. The guard applies to immediate closes too. Phase 1. *(KVoo's D48 point 9, KaDesk's D49 point 9; KaDesk's decision 12 point 2)*

**As built (step 5).** The private feed ([market-data.md](market-data.md), "The private channels") parses each `user_orders` message: the order's status (`resting`, `canceled`, `executed` or `unknown`), its counts, `client_order_id`, `order_group_id` and `last_update_reason`. It offers these as events and, for the gateway's guard, "private feed live", which is true only once Kalshi has confirmed `fill`, `user_orders` and `order_group_updates` on the connection. In `no-key`, `connecting`, `reconnecting`, `auth-failed`, `refused` and `stopped` it is false. Nothing uses them yet: committed orders are step 7 and the gateway step 9. Three points for them:

- **The order lookup** can use `user_orders`, but the stream has no `seq`, so an update missed while disconnected is invisible. "Not found" still needs `GET /exchange/user_data_timestamp` to have caught up and the REST reads ("Where the lookup goes", above). Every stream start (the first included) and every missed signal says that orders, fills and order groups must be read again over REST.
- **The guard** treats `reconnecting` as not live, and every stream start and missed signal as a point where messages may have been missed. It can't rely on "private feed live" alone: that flag can stay true for up to about 35 s of a silently lost connection (the watchdog fires after 30 s with no ping or message, checked every 5 s; Kalshi pings every 10 s). *(KaDesk's decision 21 point 8)*
- **An order update's fill costs and fees,** when absent, are unknown, never 0, and the update has no fallback to the legacy `side`.

## Phase 2 additions

- **One-click trading.** *Built in step 6, 2026-11-28* (fluffyfiesta's decision 29 point 2; "As built (step 6): orders from the chart"), armed per window and session, with a ONE-CLICK marker in the status line. It skips only the ticket step, so the caps and the gateway's checks still apply (the price band and the confirmations it once named are gone: fluffyfiesta's decision 15 cuts 3 and 2) (KaDesk's rule that it never skips the extra press has nothing left to hold: fluffyfiesta's decision 15, cut 1; fluffyfiesta's decision 26 point 5 sets how a click on the chart places). *(KVoo's D50 point 2, KaDesk's D48 point 9; KaDesk's decision 12 point 6)*
- **The mouse-release rule.** *Built on the chart in step 6:* a click counts only when the press and the release are within 3 px, with no pan or zoom between, and a press on the axes is none. The ladder and the grid act on the browser's click on a price cell. A click just after a menu closes isn't asked about (not built). *(KVoo's D48 point 9)*
- **Drag to change an order.** *Built in step 6:* an armed drag of an own order's line on the chart moves it by Kalshi's amend ("As built (step 5)" and "As built (step 6)"). **The keyboard trading keys** are not built. They are a phase 2 row of the safety table in KaDesk's plan. *(KVoo's D48 point 10)*
- **Batches** (placing again after a pause, take-profits offered at start-up) hold back any order that would fill at once and list it for the owner. *(KVoo's D48 point 9)*

All phase 2 in KaDesk's plan. Phase 1 changed an order only by cancelling it and placing a new one (plan, "The safety layer by phase"); improvedbroccoli moves one by amend since step 5.

## Open questions

Where KVoo's rule and improvedbroccoli's docs don't settle a point, it's listed here, not chosen.

1. **The order of the checks.** *(Decided, KaDesk's decision 34 point 4.)* The working order above stands, and a refusal names the first check that failed.
2. **A replacement and the daily cost.** KVoo counts a replacement only by what it adds over the order it replaces. KaDesk's decision 5 says cancels never give cost back. In phase 1 a change is a cancel and a new order, which on KaDesk's decision 5's reading counts in full, and phase 1 counts it in full. Whether phase 2 keeps KVoo's rule needs a decision. Settled at phase 2's start.
3. **A resting close and the price band.** *(Decided, fluffyfiesta's decision 15 cut 3.)* No resting order has a band, a resting close included; an immediate close goes under the slippage limit ("The slippage limit"). KVoo exempted take-profits from the band for resting orders, and KaDesk's decision 12 said only that an immediate close still faces the band.
4. **What phase 1's summary shows beyond the items above.** KVoo's D48 point 7 also adds the cash spendable and a "what if" for each outcome. Settled when the ticket is built.
5. **Expiry on the ticket.** *(Decided, KaDesk's decision 21 point 3.)* Phase 1's ticket has no expiry buttons: its orders are good-till-cancelled and carry no `expiration_time`. KVoo's D26 buttons that set `expiration_time` wait for a later phase.
6. **Whether the read key opens the private channels.** KVoo saw a read key's subscriptions on `fill`, `user_orders` and `order_group_updates` acknowledged, but never saw private data arrive, and Kalshi states no scope per channel (a key without access gets error 9). improvedbroccoli's private feed uses the read key. This is the plan's open item on the `fill` and `user_orders` channels. **Answered for `user_orders` in Kalshi's demo on 2026-11-17** (the owner's run of KaDesk's step 5 checkpoint): the read key's private feed went live with the subscriptions of all three channels acknowledged, and KaDesk's demo check's order arrived over it as `user_orders` data, `resting` and then `canceled`. No fill and no `order_group_updates` message arrived then, so `fill` data is still to be seen (step 6a's checkpoint) and `order_group_updates` data too (step 8). In production the feed's going live can be seen with the read key before the gate (reads are allowed before it), but the data only at the gate's first order. *(Confirmed in Kalshi's demo for `user_orders` only; the subscriptions of the other two were acknowledged.)*

## The book the ticket reads

- The page's ladder (`packages/ui/src/ladder.ts`, `buildLadder`) does not sort: it takes each side's first level as the best bid or ask, so it relies on the core sending the book's levels best first, as the live hub does. Whatever the ticket reads from the book must come from the core's ordered book, never from levels reordered on the page. Kalshi's empty-side placeholders (a $0 bid, a $1 ask) are dropped on the page before the ladder (`order-book-model.ts`, `realLevels`).
- **The core's book does not drop them.** It keeps any level with a size above zero, and its best bid and ask and its crossed check use the levels unfiltered. So the ticket must apply the same placeholder rule on the core side ("Kalshi's empty-side placeholders are no price", above) before it reads a best price or judges a book crossed. Whether the book channel sends such placeholders is unverified ([market-data.md](market-data.md), "Order books").
- **The level order (best first) is pinned** by a core test of `live/order-book.ts`, so the ladder's reliance on it is tested, not only assumed.
