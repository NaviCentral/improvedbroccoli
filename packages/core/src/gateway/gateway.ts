/**
 * The order gateway (GUARDED: the gateway and the caps; steps 9a to 9e-ii, KaDesk's decisions 12, 21, 24 to 27, 34, 36 to 38 and 40 to 46;
 * docs/order-entry.md, "The gateway" and its "As built" sections from step 9a). Every new order goes through `place`: it checks the intent, commits the order (its maximum cost and fee, so the day's
 * cost counts it) and only then sends it, carrying the core's order group, and writes what Kalshi answered as the order's later steps.
 *
 * **An immediate close** (step 9e-i, KaDesk's decision 46; KaDesk's decision 12 point 2 and KaDesk's decision 15 point 6): an intent with `close: true` goes as an
 * immediate-or-cancel, `reduce_only` order with no order group, and differs from a resting order only where the list below says so: it goes
 * through while the trading lock is set (3; decision 43's 65a) and while the error alarm is on (2; decision 47), it needs no saved group but is refused while the group is tripped (4), it skips the per-order cap and the position and open-orders caps (10: `judgeClose`
 * in their place), adds only its fee to the day's cost (no daily cap), faces the slippage limit (3 ticks through the best opposite price; 11), is exempt from the identical-order
 * rule (12). It needs no extra press (fluffyfiesta's decision 15, cut 1: one press of Close sends it). A post-only resting order is refused when it would cross
 * the book (`would-cross`); one sent without post-only is not (13).
 *
 * **Post-only is the owner's toggle** (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 26 point 4, fluffyfiesta's decision 28 point 4): in the ticket it is off by default and never
 * saved, but the gateway fails closed: a resting order goes post-only unless its intent says exactly `postOnly: false`. Absent is post-only, and
 * anything but a boolean is malformed. A resting order sent without post-only that crosses the book fills at once, at up to its own limit, with no
 * 3-tick check: the caps at 10 count every order as filling in full at its limit. The toggle changes only check 13 and the request: the
 * identical-order rule, the caps, never-flip, funding and the day's cost are as for any resting order.
 *
 * **A take** (Kenning's decision 46; order-entry.md, "As built (the take order)"): an intent with `take: true` opens or adds and fills at once, so it is a resting order in every
 * check but three: the slippage limit (3 ticks through the best opposite price) at 11, the inverted crossing test at 13 (a take that does not cross is `not-crossing`; one press
 * of Take sends it, with no extra press: fluffyfiesta's decision 15, cut 1) and the request (immediate-or-cancel at exactly the intent's price, its limit, never `post_only`, the market's group, `reduce_only` only against a
 * held position on the other side). It is never resent: its key is kept in memory and the lookup ends it as not placed.
 *
 * **The checks of steps 9a and 9b-ii, in the working order of order-entry.md** (KaDesk's decision 34 point 4: a refusal names the first check that failed; the checks of
 * later parts are marked where they will go):
 *  0. the intent itself: a market ticker, yes or no, buy or sell, that side's price ($0.0001, 1 to 9999) and a count (0.01 contracts, whole
 *     contracts only), and its flags `close`, `closingOnly`, `take` and `postOnly`, each absent or a boolean. A resting order is
 *     good-till-cancelled, with `cancel_order_on_pause` and self-trade prevention (`taker_at_cross`, the order client's), and post-only unless the
 *     intent says exactly `postOnly: false` (the owner's toggle, off by default in the ticket; absent here is post-only). A post-only order that
 *     would fill at once is refused by Kalshi, never filled. Any `postOnly`, true or false, together with `close`, `take` or `closingOnly` true is
 *     malformed: takes and closes are immediate-or-cancel and never post-only, and a Close's put-backs are always post-only;
 *  1. the environment: a simulated run sends no order, and nor does any environment but production (`simulated`); in production the orders are
 *     live, with no switch (decision 41; Kenning's decision 38's switch is gone); then the trading key's own limit (`ordersAllowed`: absent, no check; given, anything
 *     but exactly `true` or a throw refuses `cancels-only`, an immediate close included, and again right before the commit); then the trading account (step 12b, KaDesk's decisions 54 point 2 and
 *     56 point 2), read ONCE here with `account` and used for the whole order (every read, the in-flight filter, the commit and the
 *     request): undefined, a throw or anything but an integer 0 to 63 refuses (`no-subaccount`), and so does a resend whose stored order
 *     is in another account; then the caps' lift (step 13b, KaDesk's decision 59 points 5 to 7), read ONCE with the account for the checks, and looked at once
 *     more right before the commit (`capsLifted`: absent, a throw or anything but exactly `true` is off; while on, the per-order cap is 100
 *     contracts (KaDesk's decision 61), the market, event, open-orders and daily caps are skipped, and never-flip and every other check stay;
 *     restored meanwhile: `caps-restored`);
 *  2. a press of the kill switch under way (`stopping`; decisions 41 and 43: main sets it with `kill` and clears it with `kill-over`, and there is
 *     no latch and no re-arm): while it is set, every new order is refused, closes included (fail closed: anything but a plain false is
 *     stopping); then the error alarm (step 9c-iii, error-alarm.ts, KaDesk's decision 43 point 2): 5 order requests that reached Kalshi
 *     and failed within 60 s, in either market (decision 44's 82a), refuse new orders (`error-alarm`) until they age out, every order but
 *     an immediate close, which goes through (decision 47: a close only reduces risk, and a perps close Kalshi keeps refusing must not
 *     stop an event position's close; a resend of a stored close is one). New resting orders, takes, moves and a Close's resting
 *     put-backs are refused;
 *  3. the trading lock (step 9c-iii, KaDesk's decision 43 point 4): set, or not told yet, refuses (`locked`; fail closed: anything but a plain false)
 *     every order but an immediate close, which goes through (decision 43's 65a; a resend of a stored close is one). New resting orders, takes,
 *     moves and a Close's resting put-backs are refused;
 *  4. the order group (Kenning's decision 39): a resting order needs a group on some exchange index, so `hasGroup` (when given) answering anything but a plain true, or
 *     throwing, refuses early (`no-order-group`); which group it carries is picked at 9, by the market's own index. An immediate close carries none and
 *     needs none, but a tripped group refuses it (`group-tripped`): the keeper's `isTripped`, where absent, a throw or anything but a plain false counts as tripped;
 *  5. the pauses (step 9c-i): Kalshi's exchange status, read fresh: an exchange pause (`exchange-paused`) or a trading pause
 *     (`trading-paused`) refuses, and so does a status that can't be read (`status-unreadable`). The market's own shard is looked at too, once
 *     the market is read (9): when the status lists shards, it must list the market's exactly once, and the market must say which shard it
 *     is on (`status-unreadable` otherwise);
 *  6. the netting setting (step 9c-i): the trading account's entries, read alongside the status (a read that fails counts as on), judged for
 *     the market's shard (its entries and those with no shard; none counts as on). While it is on, no order goes in an event the account
 *     holds no position in yet (`netting-new-event`), judged after the reads of 10 and their freshness;
 *  7. the clock (step 9c-i, KaDesk's decision 40 point 2): improvedbroccoli's offset from Kalshi's clock, measured from Kalshi's answers (kalshi/clock-offset.ts):
 *     not measured yet (`clock-unknown`) or more than 5 s (`clock-off`) refuses. Kalshi's portfolio more than 30 s behind Kalshi's clock
 *     refuses too (`portfolio-stale`, KaDesk's decision 38 point 2), judged after the reads (10);
 *  8. the live-feed guard (step 9c-ii completes it, KaDesk's decision 41 point 1): the private feed is live (`private-feed-down`) and has heard from
 *     Kalshi (a message or a ping) within 30 s (`private-feed-stale`); then the market's book is watched (`book-not-watched`), the live feed
 *     is live and the book synced and reliable (`book-not-live`), and the live feed has heard from Kalshi within 30 s (`book-stale`). A quiet
 *     book on a live connection is current: its changes are sequenced, and a gap resyncs it;
 *  9. the order's shape: the market is read fresh and must be `active`, and, for a resting order (an immediate close carries no group), on
 *     an exchange index Kalshi gives, whose order group the order carries (Kenning's decision 39: one group per exchange index; a market that doesn't say its index, or an index with no saved, untripped group, refuses `no-order-group`), with the price on its tick grid (`priceValidity`; unknown bands refuse);
 *  10. the caps (while the caps are lifted, KaDesk's decision 59, the market, event, open-orders and daily caps are skipped, and the per-order cap rises to 100 contracts, KaDesk's decision 61; never-flip and the reads and their refusals stay): per order (1 contract, KaDesk's decision 5; 100 while lifted; not for an immediate close); then, only once the day's orders are known (the order
 *      reconciler is ready, KaDesk's decision 24 point 4):
 *      - never-flip and the market, event and open-orders caps (exposure.ts; KaDesk's decisions 36 point 3 and 37), from fresh reads made at each order;
 *        an immediate close faces `judgeClose` instead (`not-a-close` when it doesn't move the position toward zero within it, `never-flip`
 *        when the far side's orders and it together pass the position), and none of those three caps (KaDesk's decision 12 point 2):
 *        Kalshi's `user_data_timestamp` first, then the event's positions, the account's resting orders and then the event's (in that
 *        order, so an order the account's list shows counts toward the position caps too), all for the trading account, signed with the
 *        read key, and the store's open orders (improvedbroccoli's own in that account). improvedbroccoli's own orders the store holds open that
 *        neither of Kalshi's lists shows are in flight, and count at their largest size. A read that fails, times out or can't be used
 *        refuses the order (`positions-unreadable`, `orders-unreadable`). So does a portfolio Kalshi hasn't brought up to date with the
 *        latest fill the private feed delivered (`positions-behind`: `user_data_timestamp` must be at least 1 s past that fill, since a
 *        fill's time may be whole seconds and the timestamp is approximate);
 *      - the day's cost (KaDesk's decision 5, $10 with fees again since the subaccount, KaDesk's decision 54 point 2), at the order's maximum cost and fee (order-cost.ts; the fee as the reconciler prices one,
 *        KaDesk's decision 26 point 2), against the day's cost of the local date it counts against (the PC's date, or the latest date any order was
 *        counted against when that is later: a clock set back never opens a new day). An immediate close reads the date but not the day's
 *        cost, and the daily cap doesn't apply to it: it adds only its fee, and the store counts only an immediate close's fee (KaDesk's decision 12 point 2).
 *  11. the slippage limit (fluffyfiesta's decisions 26 point 3 and 28, price-band.ts `judgeSlippage`): the book's guard again, after the last read, then, for an
 *      immediate close or a take, the slippage limit (3 ticks through the best opposite price): its YES price at most `SLIPPAGE_TICKS` steps of the
 *      market's own price grid (the market's read at 9) through the book's best opposite price as it stands then, or on the passive side of that
 *      (fewer steps where the grid ends first). Past it is `slippage`; an empty opposite side `nothing-to-fill`; a grid that can't be read, or a best
 *      opposite price off it, `off-grid`; a book that can't be read, or is crossed or locked, `book-not-live`. The price is never moved here: 10 has
 *      priced the cost and fee from it. There is no band for a resting order, whether or not the caps are lifted (fluffyfiesta's decision 28 points 3 and 4), but it
 *      still fails closed on a book that can't be read, or is crossed or locked (`book-not-live`, price-band.ts `bookReadable`). Nothing here asks the
 *      owner: there are no native confirmations (fluffyfiesta's decision 15, cut 2), so every verdict is a pass or a refusal. No read follows it before the commit;
 *  12. the identical-order rule: the same market, book side, yes price and count as an order committed within the last 5 s (KaDesk's decision 21 point 4;
 *      not for an immediate close, which isn't kept in the list either), post-only or not: the toggle is no part of it;
 *  13. the crossing test (there is no extra press, fluffyfiesta's decision 15 cut 1, and no confirmation, cut 2), on the book 11 read: a take that does not cross is `not-crossing` (the book
 *      moved away from its price); a post-only resting order that would cross the book is refused (`would-cross`). A resting order sent without
 *      post-only (the intent's `postOnly: false`) is not judged here: crossing, it fills at once at up to its own limit, with no 3-tick check
 *      (fluffyfiesta's decision 28 point 4), and 10 has counted it filling in full at that limit;
 *  13, continued: shard funding (Kenning's decision 42; only with `funding`, and only for a new resting order: never an immediate close, a resend or a closing-only order): `assess` (within the read
 *      deadline; a throw, a timeout or an answer that isn't one of its four: `funding-unreadable`) says whether the order's shard holds its maximum cost
 *      and fee. `skip` and `enough` go on; `refused` refuses its word; `short` on the first funding pass ends the turn with `{ fund }`, for `place` to have
 *      the cash moved outside the turn (`moveFor`, within `FUNDING_MOVE_DEADLINE_MS`: past it, `funding-unknown`) and run the whole gateway again, marked
 *      funded; `short` on a funded pass is `funding-short` (never a second move). A closing-only order (step 9e-iii) skips the step, as a close does
 *      (owner's decision, 2026-11-23): it only reduces a position, so it needs no new cash on its shard.
 *      Whenever an order is refused with a funding word, the gateway's own stops come first (`stopped`, `stopping`, `locked`, `cancels-only`,
 *      `group-tripped`: the first it sees is the reason);
 *  14. the request rate: the order client's write queue;
 *  15. the commit (the day's cost saved, a lifted order's included), then the send. Right before it, a press of the kill switch under way
 *      (`stopping`), the error alarm and the trading lock (neither for an immediate close), the key's own limit (`cancels-only`), the caps' lift (an order checked while lifted is refused `caps-restored` if the caps were restored meanwhile), the group (for an immediate close: not tripped), the private feed and the day's orders are looked
 *      at once more; then the order is committed with a new key and sent.
 *
 * **No native confirmation** (fluffyfiesta's decision 15, cut 2): the gateway never asks the owner about an order. `place` runs the checks and the commit in one
 * pass (a second only after a cash move, above, which never asks either), so each intent is placed or refused on its own checks. A
 * `noConfirmation` left on an intent is not read, as any other field outside the shape: it neither refuses nor lets anything through.
 *
 * **One order at a time.** The checks and the commit run for one intent at a time, in the order the intents came, so two orders can't both
 * pass on the same day's cost or the same exposure. The send runs after the commit, outside that turn: the next order's checks count a sent
 * order as committed, and as in flight until Kalshi lists it. An
 * order placed elsewhere that the reconciler adds between a check and the commit can take the day a little past $10; it was placed anyway, and
 * the cap can't stop it (KaDesk's decision 24 point 4). Each read the checks make (the market, the portfolio, the store's open orders, its fee, the day's
 * cost) has a deadline of 20 s (`READ_DEADLINE_MS`): one that doesn't answer refuses the order and its late answer is ignored, so a stalled read
 * can't hold every later order. The commit has none: it is never abandoned. Right before the commit, a press of the kill switch under way (stopping), the group, the private feed,
 * the day's orders and the latest fill are looked at again, since the reads took time.
 *
 * **A commit that fails** may still have landed (the store's call timed out while its worker wrote). The order is then looked up once by its key
 * (5 s): one the store holds is ended `refused`, code `not-sent` (improvedbroccoli never sent it, so KaDesk's decision 27 allows it); one the lookup can't settle is
 * left to the order lookup (order-lookup.ts, step 9d-i), which ends it `not-sent` once the store can be read. Either way nothing is sent, the
 * key is kept as abandoned, and the intent is refused `store-failed`.
 *
 * **The send.** Right before the create is signed, the order client asks `mayStillSend`: no press of the kill switch under way (stopping), the error alarm off and the trading lock off
 * (an immediate close goes while either is set: decisions 43's 65a and 47), the trading account
 * (read again; a throw is no) still the request's `subaccount`, and the keeper's group
 * for the order's exchange index (its market's) still the one the order carries (an immediate close carries none: the group must not be tripped), or the create is withdrawn (refused, `withdrawn`, nothing sent). The answer becomes the order's steps
 * (order-steps.ts `stepsFromCreate`), written through the order tracker so they stay in order with the private feed's. The caller is told
 * `not-placed` only when the refusal proves nothing was placed (KaDesk's decision 27, `provesNothingPlaced`); any other refusal, an unknown outcome and a
 * throw after the create are `unknown`, as the store has them, and are not resent by `place` (the lookup, then the resend, below). A refusal
 * that names the group (`exceeded_order_group_contracts_limit`, `order_group_not_found`, and `not_found`, which Kalshi answers an order whose group is another subaccount's) also goes to the keeper (a trip, or a replace, at most once a minute: KaDesk's decision 53 point 2).
 *
 * **The lookup and the resend** (step 9d-i, KaDesk's decision 45 points 2 to 4). Each time an order's outcome turns unknown (a `send` that returns
 * `unknown`, a throw after a commit, a failed commit the store can't be read about) the order lookup (order-lookup.ts) is asked to look it up on
 * Kalshi, and `lookUpOpen` has it take up every open order of improvedbroccoli's at start. Its verdicts come back through three handlers: found on
 * Kalshi (its steps are written; a resting one is also kept for `cancel`), committed by this run and never sent (ended `refused`, `not-sent`),
 * and not on Kalshi. An order not on Kalshi is resent once when its send began this run, its outcome is `unknown` and it is within
 * `RESEND_WITHIN_MS` of its commit, by the same checks as a new order (one body, `checkAndCommit`) with four differences: the stored order is
 * left out of the orders in flight, the day's cost does not add it again, the identical-order rule is skipped, and the commit is the stored
 * one, which the store must answer `repeat`. A stored immediate close (`immediateClose`) is resent as one: a close's request, and the slippage limit
 * judged again on the fresh book with its stored price (step 9e-i), within the resend window (step 9d-i's 60 s). A stored resting order is resent
 * post-only unless this run's memory holds it as sent without (`notPostOnlyKeys`; the store doesn't keep the flag), so one whose flag isn't known
 * goes post-only. A resend refused by its checks within the window is tried again (the handler throws and the
 * lookup keeps the order); past it, or when it can't be resent, the order is ended `refused`, `not-found`. After the checks and the commit,
 * right before the send, the window and the tracker are looked at once more (past the window: ended `not-found`, nothing sent; the tracker
 * holds a step for the order: tried again). The lookup acts only on an order the tracker holds nothing for, and a tracker with no `holds`
 * holds every order, so it never acts. The gateway tells the lookup when each order's latest outcome turned unknown (`notBefore`, the PC's
 * clock: the lookup waits for Kalshi to catch up past it, a resend's included, which writes no new store row) and which orders' sends have
 * returned (`sendFinished`: an order the store still shows `committed` after that is looked up on Kalshi, not left `sending`). An order Kalshi
 * refused a create for with `order_already_exists` is never ended as not found: an open order holds its ID, so the handler throws and the lookup
 * looks again once Kalshi has caught up.
 *
 * **Cancel** (`cancel`): one of improvedbroccoli's own orders, by its key, once Kalshi has given it an order ID. It is never refused by the checks above
 * (cancels always go through), only once the gateway has stopped. The order ID and the market come from the store, or, when the store has no
 * order ID for it yet (its `accepted` step still on its way) or can't be read, from what this run's sends were answered; an order the store holds
 * as ended is not cancelled. `cancel-asked` is written first, then `canceled` only when Kalshi confirms (order-steps.ts).
 *
 * **A move** (`amend`; fluffyfiesta's decision 26 point 2, fluffyfiesta's decision 29 point 1; plan step 5): one of improvedbroccoli's own resting orders moved by Kalshi's amend, to a new
 * price or a smaller count, never more, keeping its key and order ID. Its intent carries the new YES price and no side (fluffyfiesta's decision 30; one with a
 * `side` is malformed). Its check 0 is the order itself, from the store, in the turn: one of
 * improvedbroccoli's (`placed-elsewhere`: an order placed on Kalshi's site can't be moved), accepted and resting, not an immediate close or a take
 * (`not-resting`), with an order ID (`not-accepted`) and no move of it in flight or unknown (`amend-pending`). Then it runs the checks of a new
 * resting order (`checkAndCommit`'s move), in the order's own account, with the market's order group saved and untripped, the caps lifted or not as for
 * any order, and a Close's put-back judged closing-only again in the run that placed it. Its differences: at 9 the order is read fresh from Kalshi
 * and must still rest as stored (`order-changed`; a read that fails `orders-unreadable`); at 10 the per-order cap is on what has filled plus what
 * will rest, a larger count is `amend-grows`, the same price and count `no-change`, the order is left out of Kalshi's lists and judged at what rests
 * now, and the day's cost adds only its raise (the largest price the order has had at its largest count, the fee from its commit on, over what the
 * store counts: a move to a lower price frees nothing); at 13 a move that would trade at once is `would-cross` whatever post-only says; no cash
 * is moved; and right before the commit the store must still hold it accepted (`not-resting`). The commit is the amended row, awaited straight to
 * the store before the send, so the next order's day's cost counts it; it stays whatever Kalshi answers. The amend is sent outside the turn with
 * a resting order's last looks, the trading lock's included (a move is never let through while locked), and the group of the order's market still the one checked; never resent. Kalshi's `amended` and `not-amended` (a
 * refusal or a withdrawal: the order as it was) free the order for another move; an unknown outcome holds it unmoved for the run, and a
 * cancel still goes. A failed amend counts toward the error alarm. Each move gives one audit row, an intent's, with the outcome `amended`,
 * `amend-refused`, `not-amended` or `amend-unknown`.
 *
 * **The audit log** (step 9c-iii, KaDesk's decision 43 point 6): every `place` and every `cancel` gives the `audit` option exactly one row once its result
 * is known (`kind` `intent` or `cancel`, the order's key when it has one, the market when the intent or the order was readable, the outcome and
 * the reason or Kalshi's code), never a price or a count. A row that can't be handed over (a throw) is lost; the result stands.
 *
 * Lines are fixed phrases: a check's reason, an outcome, Kalshi's error code; never a ticker, a price, an ID or a key. Never throws.
 */
import { randomUUID } from 'node:crypto';
import type { Environment } from '@improvedbroccoli/protocol';
import type { GatewayFunding } from '../funding/funding';
import type { ExchangeStatus } from '../kalshi/client';
import type { AmendOutcome, AmendRequest, CreateOutcome, CutoffRead, OrderAmender, OrderClient, OrderRead, OrdersRead, CancelOutcome, KalshiOrder } from '../kalshi/orders';
import { toBookOrder, type BookSide } from '../kalshi/orders-map';
import type { Market, Positions } from '../kalshi/types';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import { LOWER_UUID } from '../ledger/order-events';
import type { MarketFee } from '../ledger/order-fee';
import { pcLocalDate } from '../ledger/order-reconciler';
import { provesNothingPlaced, stepCancelAsked, stepsFromCancel, stepsFromCreate, stepsFromOrderRead } from '../ledger/order-steps';
import type { AuditInput, CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput, OrderStepResult } from '../ledger/types';
import { priceValidity } from '../pricing/ticks';
import { amendFailed, cancelFailed, createFailed, ErrorAlarm } from './error-alarm';
import { farSide, judgeClose, judgeExposure, type CountedOrder } from './exposure';
import { createOrderLookup } from './order-lookup';
import { bookReadable, judgeSlippage, wouldCross } from './price-band';
import type { StoppingView } from './stopping-state';

/**
 * An exchange index Kalshi's answers may name: a whole number from 0 to 1000. A group takes only orders on markets of its own exchange index (an order
 * naming a group of another index is refused `order_group_not_found`), so improvedbroccoli keeps one group per index (Kenning's decision 39) and a resting order
 * carries the group of its market's index.
 */
const validExchangeIndex = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1000;

/** The form of a code in the ledger's audit rows. */
const AUDIT_CODE = /^[a-z0-9_-]{1,80}$/;

/** What the owner asks for (from the ticket). */
export interface OrderIntent {
  ticker: string;
  side: 'yes' | 'no';
  action: 'buy' | 'sell';
  /** That side's price, $0.0001 units, 1 to 9999. */
  price: number;
  /** 0.01-contract units: whole contracts only (a multiple of 100). */
  count: number;
  /**
   * An immediate close (step 9e-i, KaDesk's decision 46; KaDesk's decision 12 point 2): sent immediate-or-cancel and `reduce_only`, with no order group. Absent or
   * false is a resting order; anything but a boolean makes the intent malformed.
   */
  close?: boolean;
  /**
   * A resting order meant only to close (step 9e-iii, KaDesk's decision 46 point 6: the one-action Close puts back the closing orders it cancelled, and a
   * put-back must never open or flip a position). With it, at check 10, from the fresh position read the exposure check uses, the order is
   * refused `not-a-close` when the market is flat or the order isn't on the position's far side; never-flip applies as for any order. An
   * immediate close (`close: true`) is closing-only by nature, so the field changes nothing for it. Absent or false is no rule; anything but a
   * boolean makes the intent malformed. Only `true` counts.
   */
  closingOnly?: boolean;
  /**
   * A take (Kenning's decision 46): an order that opens or adds and fills at once, sent immediate-or-cancel at exactly `price`, never `post_only`, carrying the market's
   * group, `reduce_only` only when it is on the far side of a held position. It is a resting order in every check except four: the slippage limit (3 ticks
   * through the best opposite price) at 11, `not-crossing` at 13 (a take must cross), and the request. Never resent. Absent or false is no take;
   * anything but a boolean, or `true` together with `close` or `closingOnly`, makes the intent malformed. Only `true` counts.
   */
  take?: boolean;
  /**
   * Post-only (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 26 point 4, fluffyfiesta's decision 28 point 4): the owner's toggle for a resting order. Only an explicit `false` sends
   * it without post-only, so that, crossing the book, it fills at once at up to its own limit; absent or `true` is post-only (check 13 refuses it
   * `would-cross` when it crosses). Anything but a boolean, or any value together with `close`, `take` or `closingOnly` true, makes the intent
   * malformed. Only `false` counts.
   */
  postOnly?: boolean;
}

/** What the checks decided an order is, handed to `send`: a resting order, a take (Kenning's decision 46) or an immediate close. */
type SendKind = 'resting' | 'take' | 'close';

/** Why the gateway refused an intent before sending anything (each a fixed reason; nothing was sent, and only a commit that failed may have been written). */
export type GatewayRefusal =
  | 'malformed'
  | 'simulated'
  | 'no-subaccount'
  | 'caps-restored'
  // A press of the kill switch is under way (decision 43): every new order is refused, closes included.
  | 'stopping'
  | 'locked'
  | 'error-alarm'
  | 'no-order-group'
  | 'group-tripped'
  | 'status-unreadable'
  | 'exchange-paused'
  | 'trading-paused'
  | 'clock-unknown'
  | 'clock-off'
  | 'private-feed-down'
  | 'private-feed-stale'
  | 'book-not-watched'
  | 'book-not-live'
  | 'book-stale'
  | 'market-unreadable'
  | 'market-not-active'
  | 'off-grid'
  | 'per-order-cap'
  | 'orders-not-checked'
  | 'positions-unreadable'
  | 'orders-unreadable'
  | 'positions-behind'
  | 'portfolio-stale'
  | 'netting-new-event'
  | 'not-a-close'
  | 'never-flip'
  | 'market-cap'
  | 'event-cap'
  | 'open-orders-cap'
  | 'unpriced'
  | 'daily-cap'
  // A take's or a Close's price is more than 3 ticks through the best opposite price on the gateway's last read (fluffyfiesta's decisions 26 point 3 and 28).
  | 'slippage'
  | 'nothing-to-fill'
  | 'identical'
  | 'would-cross'
  | 'not-crossing'
  | 'store-failed'
  | 'stopped'
  // The trading key is held for cancels only (cancels-only contract, 2026-11-23): `ordersAllowed` says no.
  | 'cancels-only'
  // Shard funding (Kenning's decision 42; funding/plan.ts `FundingRefusal`): the cash for the order could not be put on its shard.
  | 'funding-off'
  | 'funding-paused'
  | 'funding-unreadable'
  | 'funding-limit'
  | 'funding-source'
  | 'funding-refused'
  | 'funding-timeout'
  | 'funding-unknown'
  | 'funding-short'
  // A move's (fluffyfiesta's decision 29 point 1), from the checks it shares with a new order: the order read fresh from Kalshi no longer rests as stored, the
  // move would grow it or change nothing, or the store no longer holds it resting right before the commit.
  | 'order-changed'
  | 'amend-grows'
  | 'no-change'
  | 'not-resting';

/**
 * A move of one of improvedbroccoli's own resting orders by Kalshi's amend (fluffyfiesta's decision 26 point 2, fluffyfiesta's decision 29 point 1; plan step 5): a new price, or a
 * smaller count, never more. The order's market and book side are the stored order's, never the intent's.
 */
export interface AmendIntent {
  /** The order's key: its client order ID, a lower-case UUID. */
  orderKey: string;
  /** The order's new YES price, $0.0001 units, 1 to 9999, as the ticket shows every order (fluffyfiesta's decision 30: a move carries no side). */
  price: number;
  /** What should rest after the move: 0.01-contract units, whole contracts only, never more than rests now. */
  count: number;
}

/** Why a move was refused before anything was sent, beside the checks' own words (`GatewayRefusal`). */
export type AmendRefusal =
  | 'no-such-order'
  | 'placed-elsewhere'
  | 'not-resting'
  | 'not-accepted'
  | 'amend-pending'
  | 'order-changed'
  | 'amend-grows'
  | 'no-change'
  | 'amend-off';

export type AmendResult =
  /** Nothing was sent; the amended row may have been written, and its raise stays in the day's cost (fluffyfiesta's decision 29 point 1). */
  | { kind: 'refused'; reason: GatewayRefusal | AmendRefusal }
  /** Kalshi moved it. `filledByAmend` (what the move itself filled) and `remainingCount` (what rests after it) are left out when Kalshi didn't say: unknown, never 0. */
  | { kind: 'amended'; orderKey: string; filledByAmend?: number; remainingCount?: number }
  /** Kalshi refused it, or it was withdrawn before the send: the order is as it was. Its raise stays in the day's cost. */
  | { kind: 'not-amended'; orderKey: string; code: string }
  /** It may or may not have been moved: the order is never moved again this run (a cancel still goes), and its raise stays counted. */
  | { kind: 'unknown'; orderKey: string; code?: string };

export type PlaceResult =
  /** Nothing was committed or sent. */
  | { kind: 'refused'; reason: GatewayRefusal }
  /** Kalshi placed it (accepted: it may have filled or ended already; the feed tells). */
  | { kind: 'placed'; orderKey: string; orderId: string }
  /** Nothing was placed, proved (KaDesk's decision 27): Kalshi refused it before the exchange, or the order client did not send it (`code` says which). Ended `refused` in the store. */
  | { kind: 'not-placed'; orderKey: string; code: string }
  /** It may or may not have been placed (an unknown outcome, or a refusal that doesn't prove nothing was placed: `code`): written `unknown`, never resent here (the order lookup looks it up, and may resend it). */
  | { kind: 'unknown'; orderKey: string; code?: string };

export type CancelResult =
  | { kind: 'canceled' }
  /** Kalshi did not confirm it (not found, refused, unknown): nothing ended; the order is looked up (reconciliation). */
  | { kind: 'not-confirmed' }
  /** The cancel was not sent: no such order of improvedbroccoli's, no Kalshi order ID yet, an order already ended, or the store could not be read. */
  | { kind: 'not-sent'; reason: 'no-such-order' | 'not-accepted' | 'ended' | 'store-failed' | 'stopped' };

/** What the gateway uses of the ledger service. */
export interface GatewayLedger {
  isReady(): boolean;
  commitOrder(input: OrderCommitInput): Promise<OrderCommitResult>;
  dayCost(localDate: string, subaccount: number): Promise<number>;
  latestLocalDate(): Promise<string | undefined>;
  getOrder(orderKey: string): Promise<CommittedOrder | undefined>;
  /** The orders not yet done, improvedbroccoli's and those added from elsewhere (order-events.ts `openOrders`). */
  openOrders(): Promise<CommittedOrder[]>;
  /**
   * A move's amended row (fluffyfiesta's decision 29 point 1), written straight to the store and awaited before the amend is sent, so the next order's day's cost
   * counts it. Absent: every move is refused `amend-off`.
   */
  addOrderStep?(input: OrderStepInput): Promise<OrderStepResult>;
}

/**
 * A market's book from the live feed, as the live-feed guard and check 11 judge it (step 9c-ii; live-wiring.ts `bookForOrders`, the same
 * shape).
 */
export interface GatewayBook {
  /** The live feed is live. */
  feedLive: boolean;
  /** How long since the live feed last heard from Kalshi (a message or a ping), in ms; undefined unless it is live on an open connection. */
  silentMs: number | undefined;
  /** Synced (a snapshot since the last resync), not crossed again soon after a resync, agreeing with the ticker, and not given up. */
  reliable: boolean;
  /** The best YES bid and the best YES ask, $0.0001; null for an empty side. */
  bestBid: number | null;
  bestAsk: number | null;
}

/** Kalshi's portfolio, read for the exposure checks: the trading account's, signed with the read key. Each rejects when it can't be read. */
export interface GatewayPortfolio {
  /** The trading account's positions in one event (`subaccount=<subaccount>`, the account the order is placed in). */
  positions(eventTicker: string, subaccount: number): Promise<Positions>;
  /** When Kalshi last brought its portfolio reads up to date (`user_data_timestamp`), Unix milliseconds. */
  userDataTimestamp(): Promise<number>;
}

export interface GatewayOptions {
  environment: Environment;
  synthetic: boolean;
  /** The order client. The historical reads are the lookup's: without either, the lookup settles nothing and an unknown order stays counted. */
  orders: Pick<OrderClient, 'create' | 'cancel' | 'getOrders'> & Partial<Pick<OrderClient, 'getHistoricalOrders' | 'historicalCutoff'>>;
  /** The order client's amend and its single-order read, for a move (fluffyfiesta's decision 29 point 1). Absent: every move is refused `amend-off`. */
  amender?: OrderAmender & Pick<OrderClient, 'getOrder'>;
  /**
   * Whether a press of the kill switch is under way (decision 43; stopping-state.ts): main sets it with `kill` and clears it with `kill-over`.
   * While it is set every new order is refused (`stopping`), closes included; cancels still go. Anything but a plain false counts as
   * stopping, and a throw refuses the order too.
   */
  stopping: StoppingView;
  /**
   * Whether the trading lock is set (step 9c-iii): main's lock, as the core was last told it; true until it is told. Anything but a plain false
   * counts as locked, and so does a throw. While it is set an immediate close still goes (decision 43's 65a); every other order is refused.
   */
  tradingLocked: () => boolean;
  /**
   * Whether the core's trading key may place orders (`keys.ordersAllowed()`): false when main handed the key for cancels only (its saved access isn't what
   * improvedbroccoli set up). Read fresh at each order, and again in the last look before the commit. Absent: no check. Given, anything but exactly `true`, or a throw,
   * refuses every new order (an immediate close included) as `cancels-only`, with nothing committed. A cancel never asks it.
   */
  ordersAllowed?: () => boolean;
  /**
   * The order groups' keepers (group-keepers.ts), one group per exchange index (Kenning's decision 39). `orderGroupId(exchangeIndex)` is that index's saved, untripped
   * group (undefined when it has none); a resting order carries the one of its market's index. `hasGroup` (step 4): whether any index has one;
   * absent, step 9's pick decides; anything but a plain true, or a throw, refuses a resting order early. `isTripped` (step 9e-i, KaDesk's decision 46): an
   * immediate close needs no group (KaDesk's decision 12 point 2), but a trip refuses it (KaDesk's decision 15 point 1). Absent, a throw, or anything
   * but a plain `false` counts as tripped (fail closed): a `groups` without `isTripped` refuses every immediate close as `group-tripped`, so a wrapper
   * around the keepers must pass `isTripped` on.
   */
  groups: {
    orderGroupId(exchangeIndex: number): string | undefined;
    hasGroup?(): boolean;
    onOrderRefused(orderGroupId: string, code: string): void;
    isTripped?(): boolean;
  };
  ledger: GatewayLedger;
  /**
   * The order tracker: the steps go through it, in order with the private feed's. `holds` says whether it still holds a step for the order
   * (the lookup acts on none it holds; a throw counts as held). A tracker without `holds` counts as holding every order: the lookup never acts.
   */
  steps: { record(steps: readonly OrderStepInput[]): void; holds?(orderKey: string): boolean };
  /** Whether the day's orders are known (order-reconciler.ts `ready()`). */
  ordersChecked: () => boolean;
  /** Whether the private feed is live (live-wiring.ts `privateLive()`). */
  privateLive: () => boolean;
  /** How long since the private feed last heard from Kalshi, in ms; undefined unless it is live (live-wiring.ts `privateSilentMs()`). */
  privateSilentMs: () => number | undefined;
  /** The market's book from the live feed, or undefined when its book isn't watched (live-wiring.ts `bookForOrders`). A throw refuses. */
  book: (ticker: string) => GatewayBook | undefined;
  /** A fresh read of the market (the REST client's `market`). */
  market: (ticker: string) => Promise<Market>;
  /** The market's fee (order-fee.ts `feeOfMarket`). */
  feeOf: (ticker: string) => Promise<MarketFee | undefined>;
  /** Kalshi's portfolio, for the exposure checks. */
  portfolio: GatewayPortfolio;
  /**
   * The trading account (step 12b, KaDesk's decisions 54 point 2, 56 point 2 and 57): the one account the core places orders in, asked once at each
   * order, right after the environment and the key (check 1). Undefined, a throw, or anything but an integer 0 to 63 refuses the order
   * (`no-subaccount`). That one value is the account of every read, filter, commit and request of the order.
   */
  account: () => number | undefined;
  /**
   * Whether the caps are lifted (KaDesk's decision 59 points 5 to 7): main's 24-hour lift, as the core was last told it. Read ONCE at each order, with the
   * account, for its checks, and looked at once more right before the commit (restored meanwhile: `caps-restored`). While it answers exactly `true` the order skips the market, event, open-orders and daily caps and faces the per-order cap at 100 contracts (KaDesk's decision 61); never-flip and every
   * other check stay. Absent, a throw and anything but exactly `true`: the caps hold.
   */
  capsLifted?: () => boolean;
  /** Kalshi's exchange status, read fresh (the REST client's `exchangeStatus`); rejects when it can't be read. */
  exchangeStatus: () => Promise<ExchangeStatus>;
  /** The trading account's netting entries (`exchangeIndex` null when Kalshi gives none), read fresh with the read key; rejects when it can't be read. */
  netting: (subaccount: number) => Promise<{ exchangeIndex: number | null; enabled: boolean }[]>;
  /** improvedbroccoli's offset from Kalshi's clock (kalshi/clock-offset.ts): each undefined before it is measured. */
  clock: { offsetMs(): number | undefined; kalshiNow(): number | undefined };
  /**
   * How far Kalshi's portfolio must have been brought up to date, Unix milliseconds: the time of the latest fill (or order update with a fill) the
   * private feed delivered this run, raised past any moment fills may have gone unheard (a stream start, a missed message, a change of the
   * feed's state); undefined before any. Throws when the core can't know it (orders are then refused).
   */
  lastFillMs: () => number | undefined;
  log: (line: string) => void;
  /**
   * The audit log (step 9c-iii): one row for each `place` and each `cancel`, once its result is known. Called through a guard: a throw is
   * lost and never changes a result. Without it nothing is written.
   */
  audit?: (row: AuditInput) => void;
  now?: () => number;
  /** The gateway's clock that never steps back: the error alarm's, and the start of a cash move's wait. Default `performance.now`. */
  alarmNow?: () => number;
  /**
   * The error alarm both gateways share (decision 44's 82a: 5 failed order requests within 60 s, in either market, stop new orders in
   * both; decision 46). Left out, the gateway makes its own on `alarmNow`. Its `note` and `on` are called as the gateway's own would be:
   * an `on` that throws, or gives anything but a plain false, counts as on. A given alarm says its own on and off lines
   * (`createSharedErrorAlarm`); the gateway says none for it.
   */
  alarm?: { on(): boolean; note(): void };
  /** The PC's local date of an instant (`YYYY-MM-DD`). */
  localDate?: (ms: number) => string;
  /** A new `client_order_id` (a lower-case UUID). */
  newOrderKey?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /**
   * Shard funding (Kenning's decision 42): for a new resting order, after check 13, `assess` says whether its shard holds the cash the order needs
   * (its maximum cost and fee); when it is short, `place` has the cash moved outside the turn (`moveFor`) and runs the whole gateway again, once. Absent:
   * no step at all, and every check is as before funding existed.
   */
  funding?: GatewayFunding;
  /** The order lookup's timers (tests give fakes); the lookup's own defaults without them. */
  lookupTimers?: { setTimer(fn: () => void, ms: number): unknown; clearTimer(handle: unknown): void };
}

export interface Gateway {
  /** Never rejects. */
  place(intent: unknown): Promise<PlaceResult>;
  /** Never rejects. */
  cancel(orderKey: string): Promise<CancelResult>;
  /** A move of a resting order by Kalshi's amend (fluffyfiesta's decision 29 point 1; the head comment's "A move"). Never rejects. */
  amend(intent: unknown): Promise<AmendResult>;
  /** Takes up every open order of improvedbroccoli's the store holds and looks them up (the order lookup's scan). Never throws or rejects. */
  lookUpOpen(): Promise<void>;
  /** Asks for one order's lookup now-ish (2 s on). Never throws. */
  lookUp(orderKey: string): void;
  /** No more orders: every `place` and `cancel` from now on is refused (`stopped`), and one waiting its turn too. */
  stop(): void;
}

/** KaDesk's decision 5: 1 contract an order (0.01-contract units). */
export const PER_ORDER_CAP = 100;
/** KaDesk's decision 61: 100 contracts an order while the caps are lifted (0.01-contract units), the order group's lifted limit. */
export const LIFTED_PER_ORDER_CAP = 10_000;
/**
 * KaDesk's decision 5, back to $10 a day by KaDesk's decision 54 point 2 (step 12b; it was $30 for a time before), fees included ($0.000001 units):
 * the cap in every run.
 */
export const DAILY_CAP = 10_000_000;
/** KaDesk's decision 21 point 4: an identical order within this long is refused. */
export const IDENTICAL_WINDOW_MS = 5_000;
/** Each read the checks make (the market, its fee, the day's cost) answers within this long, or the order is refused. */
export const READ_DEADLINE_MS = 20_000;
/** The longest an order waits for its cash to be moved (shard funding, Kenning's decision 42): past it the order is refused `funding-unknown` and the move may still complete. */
export const FUNDING_MOVE_DEADLINE_MS = 90_000;
/** The lookup of a commit that failed. */
export const COMMIT_LOOKUP_MS = 5_000;
/** KaDesk's decision 45 point 4: an order not found on Kalshi is resent only within this long of its commit (checked again right before the send). */
export const RESEND_WITHIN_MS = 60_000;
/** Kalshi's portfolio must be brought up to date at least this long past the latest fill the private feed delivered (a fill's time may be whole seconds). */
export const FILL_MARGIN_MS = 1_000;
/** KaDesk's decision 21 point 4: more than this off Kalshi's clock, new orders are refused. */
export const CLOCK_LIMIT_MS = 5_000;
/** KaDesk's decision 38 point 2: Kalshi's portfolio more than this behind Kalshi's clock refuses orders. */
export const PORTFOLIO_MAX_AGE_MS = 30_000;
/** KaDesk's decision 21 point 4 and KaDesk's decision 41 point 1: a feed that hasn't heard from Kalshi (a message or a ping) for longer than this is stale. */
export const FEED_SILENCE_LIMIT_MS = 30_000;
/** A resting-orders read takes this many orders a page, and at most this many pages (more refuses the order: it can't count them all). */
export const ORDER_PAGE_LIMIT = 1000;
export const MAX_ORDER_PAGES = 5;

/** Whole contracts only, in 0.01-contract units. */
const CONTRACT = 100;
/** $1 in $0.0001 units: a NO price is $1 less the YES price. */
const DOLLAR = 10_000;
const TICKER = /^[A-Z0-9._-]{1,64}$/;

/**
 * A move's intent, checked (fluffyfiesta's decision 29 point 1): anything that is not exactly its shape is undefined. Its price is the YES price (fluffyfiesta's decision 30): an
 * intent that carries a `side`, whatever its value, is written the old way, with a price that may be a NO price, so it is refused, never read as
 * YES. Other fields are not read.
 */
function readAmendIntent(v: unknown): AmendIntent | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  if (Object.hasOwn(v, 'side')) return undefined;
  const { orderKey, price, count } = v as Record<string, unknown>;
  if (typeof orderKey !== 'string' || !LOWER_UUID.test(orderKey)) return undefined;
  if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 1 || price > 9999) return undefined;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < CONTRACT || count % CONTRACT !== 0) return undefined;
  return { orderKey, price, count };
}

/** The intent, checked: anything that is not exactly the shape step 9a takes is undefined. */
function readIntent(v: unknown): OrderIntent | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const { ticker, side, action, price, count } = o;
  if (typeof ticker !== 'string' || !TICKER.test(ticker)) return undefined;
  if (side !== 'yes' && side !== 'no') return undefined;
  if (action !== 'buy' && action !== 'sell') return undefined;
  if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 1 || price > 9999) return undefined;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < CONTRACT || count % CONTRACT !== 0) return undefined;
  // The flags of steps 9e-i and 9e-iii and of a take: absent or a boolean, nothing else; only `true` counts.
  // There is no extra press (fluffyfiesta's decision 15, cut 1) and no native confirmation (cut 2): an `extraPress` or a `noConfirmation` left on an intent is
  // not read, as any other field outside the shape, so it never makes the intent malformed.
  const { close, closingOnly, take } = o;
  if (close !== undefined && typeof close !== 'boolean') return undefined;
  // A take (Kenning's decision 46) is a boolean, and is neither a close nor a put-back: the combinations are malformed.
  if (take !== undefined && typeof take !== 'boolean') return undefined;
  if (take === true && (close === true || closingOnly === true)) return undefined;
  if (closingOnly !== undefined && typeof closingOnly !== 'boolean') return undefined;
  // Post-only (fluffyfiesta's decision 15 cut 4): absent or a boolean, and only on a plain resting order. A take and a close are immediate-or-cancel, never
  // post-only, and a closing-only put-back is always post-only, so any `postOnly` on them, true or false, is malformed. Only `false` counts.
  const { postOnly } = o;
  if (postOnly !== undefined && typeof postOnly !== 'boolean') return undefined;
  if (postOnly !== undefined && (close === true || take === true || closingOnly === true)) return undefined;
  return {
    ticker,
    side,
    action,
    price,
    count,
    ...(close === true ? { close: true } : {}),
    ...(closingOnly === true ? { closingOnly: true } : {}),
    ...(take === true ? { take: true } : {}),
    ...(postOnly === false ? { postOnly: false } : {}),
  };
}

const REFUSED_LINE = (reason: GatewayRefusal): string => `gateway: an order was refused (${reason})`;

export function createGateway(o: GatewayOptions): Gateway {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; the order's outcome stands
    }
  };
  const now = o.now ?? Date.now;
  /** Hands one audit row over: the row is built inside the guard, and a throw (or a rejection) is lost. */
  const audit = (build: () => Omit<AuditInput, 'atMs' | 'source'>): void => {
    if (o.audit === undefined) return;
    try {
      const sentRow = o.audit({ atMs: now(), source: 'core', ...build() }) as unknown;
      if (typeof sentRow === 'object' && sentRow !== null && typeof (sentRow as { then?: unknown }).then === 'function') {
        void Promise.resolve(sentRow).catch(() => undefined);
      }
    } catch {
      // a row that can't be written is lost; the result stands
    }
  };
  const localDate = o.localDate ?? pcLocalDate;
  const newOrderKey = o.newOrderKey ?? ((): string => randomUUID());
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  let stopped = false;
  /** What this run's sends were answered, for a cancel the store can't serve yet: each placed order's Kalshi order ID and market. */
  const sent = new Map<string, { orderId: string; ticker: string }>();
  /** The orders committed in the last few seconds, for the identical-order rule. */
  const recent: { ticker: string; bookSide: BookSide; yesPrice: number; count: number; atMs: number }[] = [];
  /** Every key whose commit this run's gateway attempted (added right before the commit is called, so a failed commit that may have landed counts). */
  const committedThisRun = new Set<string>();
  /**
   * Every key of a closing-only order (step 9e-iii) whose commit this run attempted (added with `committedThisRun`): its resend is judged as
   * a closing-only order again, since the store doesn't keep the flag. The lookup resends only orders whose send began this run, so this is complete.
   */
  const closingOnlyKeys = new Set<string>();
  /** Every key of a take (Kenning's decision 46) whose commit this run attempted: a take is never resent (its press and price are stale after an unknown outcome). */
  const takeKeys = new Set<string>();
  /**
   * Every key of a resting order sent without post-only (fluffyfiesta's decision 15 cut 4) whose commit this run attempted (added with `committedThisRun`): its
   * resend goes without post-only again, since the store doesn't keep the flag. A key not in it is resent post-only (fail closed).
   */
  const notPostOnlyKeys = new Set<string>();
  /**
   * Every key with a move in flight, or one whose outcome is unknown (fluffyfiesta's decision 29 point 1): added at the move's commit, in the turn, and taken out
   * once Kalshi's answer says what happened. A move of a key held here is refused `amend-pending`; an unknown one stays for the run, so an order
   * is never moved blind (a cancel still goes, and the amended row already counts the larger of its two prices).
   */
  const amendPending = new Set<string>();
  /** Every key whose `send` began. */
  const sendBegan = new Set<string>();
  /** Every key whose commit this run attempted and then refused: the gateway will never send it. */
  const abandoned = new Set<string>();
  /** Every key whose resend reached `send`: an order is resent once. */
  const resent = new Set<string>();
  /**
   * The PC's clock at each order's latest unknown outcome (a send's, a resend's, or a throw after a commit): the lookup waits for Kalshi to
   * catch up past it. A resend's own unknown outcome writes no new store row (the store answers "repeat" to a second `unknown`), so the
   * store's own time of the outcome stays at the first one.
   */
  const unknownAt = new Map<string, number>();
  /** Every key whose create (first or resend) Kalshi refused `order_already_exists`: an open order holds the ID, so "not found" never ends it. */
  const existsProved = new Set<string>();
  /** The keys whose `existsProved` line was said (once an order). */
  const existsSaid = new Set<string>();
  /** Every key whose `send` returned (whatever the outcome), or was cut short by a throw after the commit. */
  const sendFinished = new Set<string>();
  /** The subjects of the passes that may not ask for another move (shard funding): the pass after a move. */
  const fundedSubjects = new WeakSet<object>();
  /** The turn: each intent's checks and commit wait for the one before. */
  let turn: Promise<unknown> = Promise.resolve();

  const refuse = (reason: GatewayRefusal): PlaceResult => {
    log(REFUSED_LINE(reason));
    return { kind: 'refused', reason };
  };

  const record = (steps: readonly OrderStepInput[]): void => {
    if (steps.length === 0) return;
    try {
      o.steps.record(steps);
    } catch {
      log('gateway: an order step could not be handed to the tracker');
    }
  };

  /** A read with a deadline: its answer, or `TIMED_OUT` when it hasn't answered in time (its late answer is ignored). A rejection rejects. */
  const TIMED_OUT = Symbol('timed out');
  const within = <T>(read: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise<T | typeof TIMED_OUT>((resolve, reject) => {
      let done = false;
      let t: unknown;
      let hasT = false;
      const finish = (): boolean => {
        if (done) return false;
        done = true;
        if (hasT) {
          try {
            clearTimer(t);
          } catch {
            // a deadline that fires later finds the read answered
          }
        }
        return true;
      };
      try {
        t = setTimer(() => {
          if (finish()) resolve(TIMED_OUT);
        }, ms);
        hasT = true;
      } catch {
        // without a deadline the read is still awaited
      }
      let p: Promise<T>;
      try {
        p = read();
      } catch (err) {
        p = Promise.reject(err);
      }
      p.then(
        (v) => {
          if (finish()) resolve(v);
        },
        (err: unknown) => {
          if (finish()) reject(err);
        },
      );
    });

  /** A read with a deadline, settled: its answer, or undefined when it timed out or rejected. Never rejects. */
  const settled = <T>(p: Promise<T | typeof TIMED_OUT>): Promise<T | undefined> =>
    p.then(
      (v) => (v === TIMED_OUT ? undefined : v),
      () => undefined,
    );

  /** improvedbroccoli's offset from Kalshi's clock, and Kalshi's time now: undefined when not measured, not a finite number, or the read throws. */
  const clockOffset = (): number | undefined => {
    try {
      const v = o.clock.offsetMs();
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const clockNow = (): number | undefined => {
    try {
      const v = o.clock.kalshiNow();
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };

  /** The error alarm (KaDesk's decision 43 point 2): it says when it turns on and when it is found off again. */
  const monoNow = o.alarmNow ?? ((): number => performance.now());
  const alarm = o.alarm ?? new ErrorAlarm(monoNow);
  /** The gateway's own alarm says its lines here; a shared one says its own. */
  const ownAlarm = o.alarm === undefined;
  let alarmWasOn = false;
  /** One order request that reached Kalshi and failed. Never throws. */
  const noteFailure = (): void => {
    try {
      // judged from the alarm itself, before and after, so a turn on after the failures aged out unseen is said too
      if (!ownAlarm) {
        alarm.note();
        return;
      }
      const before = alarm.on();
      alarm.note();
      if (!before && alarm.on()) {
        alarmWasOn = true;
        log('gateway: the error alarm is on: 5 order requests failed within 60 s; new orders are refused until the rate falls');
      }
    } catch {
      // a clock that throws: the next look at the alarm refuses
    }
  };
  /** Whether the alarm is on now; a clock that throws counts as on. */
  const alarmOn = (): boolean => {
    let on: boolean;
    try {
      on = alarm.on() !== false;
    } catch {
      return true;
    }
    if (ownAlarm && alarmWasOn && !on) {
      alarmWasOn = false;
      log('gateway: the error alarm is off');
    }
    return on;
  };

  /** Whether the trading lock is set: anything but a plain false, and a throw, count as set (fail closed). */
  const lockSet = (): boolean => {
    try {
      return o.tradingLocked() !== false;
    } catch {
      return true;
    }
  };

  /**
   * The trading account, asked of `account` (step 12b): an integer 0 to 63, else undefined (undefined, a throw, a fraction, a negative number,
   * 64 or more, a string: fail closed). Asked once at each order (a pass of one, see `checkAndCommit`).
   */
  const tradingAccount = (): number | undefined => {
    try {
      const a = o.account() as unknown;
      return typeof a === 'number' && Number.isInteger(a) && a >= 0 && a <= 63 ? a : undefined;
    } catch {
      return undefined;
    }
  };

  /** Whether the caps are lifted (KaDesk's decision 59 points 5 to 7): only when `capsLifted` answers exactly `true`; absent, a throw and anything else: the caps hold. */
  const capsAreLifted = (): boolean => {
    try {
      return (o.capsLifted?.() as unknown) === true;
    } catch {
      return false;
    }
  };

  /** Whether new orders may go with the key held: absent means no check; given, only exactly `true` allows, and a throw refuses (fail closed). */
  const ordersKeyAllows = (): boolean => {
    if (o.ordersAllowed === undefined) return true;
    try {
      return (o.ordersAllowed() as unknown) === true;
    } catch {
      return false;
    }
  };

  /** The saved, untripped group of an exchange index, or undefined when it has none or the keepers throw (fail closed). */
  const groupOf = (exchangeIndex: number): string | undefined => {
    try {
      const id = o.groups.orderGroupId(exchangeIndex);
      return typeof id === 'string' && id !== '' ? id : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * Whether the order group is tripped, for an immediate close (step 9e-i): the keepers' `isTripped`. Fail closed: no `isTripped`, a throw, and
   * anything but a plain false count as tripped.
   */
  const groupTripped = (): boolean => {
    try {
      return o.groups.isTripped?.() !== false;
    } catch {
      return true;
    }
  };

  /** The funding words (funding/plan.ts `FundingRefusal`): an answer from `funding` naming any other word is not one. */
  const FUNDING_WORDS: readonly string[] = [
    'funding-off',
    'funding-paused',
    'funding-unreadable',
    'funding-limit',
    'funding-source',
    'funding-refused',
    'funding-timeout',
    'funding-unknown',
    'funding-short',
  ];

  /**
   * The reason an order refused with a funding word is refused with: the gateway's own stops come first (shard funding), in this order,
   * the first found: `stopped`, `stopping` (a press of the kill switch under way), `locked`, `cancels-only` (the key is held for cancels only), `group-tripped`; else the
   * funding word. A look that throws counts as the stop it looks for (fail closed).
   */
  const fundingRefusalReason = (word: GatewayRefusal): GatewayRefusal => {
    if (stopped) return 'stopped';
    try {
      if (o.stopping.isStopping() !== false) return 'stopping';
    } catch {
      return 'stopping';
    }
    if (lockSet()) return 'locked';
    if (!ordersKeyAllows()) return 'cancels-only';
    if (groupTripped()) return 'group-tripped';
    return word;
  };

  /** Whether a feed's silence is a time it may have: a finite number of ms, from 0 to the limit. Anything else is stale. */
  const heardLately = (ms: unknown): boolean => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= FEED_SILENCE_LIMIT_MS;

  /** The live-feed guard's private half (8): live, and heard from lately. A throw refuses. */
  const privateFeedGuard = (): GatewayRefusal | undefined => {
    try {
      if (o.privateLive() !== true) return 'private-feed-down';
      return heardLately(o.privateSilentMs()) ? undefined : 'private-feed-stale';
    } catch {
      return 'private-feed-down';
    }
  };

  /** The live-feed guard's book half (8, and again at 11): the market's book watched, live, reliable and heard from lately, and its best prices. */
  const bookGuard = (ticker: string): { refused: GatewayRefusal } | { bestBid: unknown; bestAsk: unknown } => {
    let b: GatewayBook | undefined;
    try {
      b = o.book(ticker);
    } catch {
      return { refused: 'book-not-live' };
    }
    if (b === undefined) return { refused: 'book-not-watched' };
    if (typeof b !== 'object' || b === null || b.feedLive !== true || b.reliable !== true) return { refused: 'book-not-live' };
    if (!heardLately(b.silentMs)) return { refused: 'book-stale' };
    return { bestBid: b.bestBid, bestAsk: b.bestAsk };
  };

  /** Whether Kalshi's portfolio, brought up to date at `asOfMs`, may lack the latest fill the private feed delivered. A throw counts as behind. */
  const portfolioBehind = (asOfMs: number): boolean => {
    let last: number | undefined;
    try {
      last = o.lastFillMs();
    } catch {
      return true;
    }
    if (last === undefined) return false;
    if (typeof last !== 'number' || !Number.isFinite(last)) return true;
    return asOfMs < last + FILL_MARGIN_MS;
  };

  /** Every resting order of the trading account, or of one event of it, page by page; undefined when the list can't be read whole. */
  async function restingOrders(eventTicker: string | undefined, account: number): Promise<KalshiOrder[] | undefined> {
    const out: KalshiOrder[] = [];
    const seen = new Set<string>();
    let cursor = '';
    for (let page = 0; page < MAX_ORDER_PAGES; page++) {
      const read = await o.orders.getOrders({
        status: 'resting',
        limit: ORDER_PAGE_LIMIT,
        subaccount: account,
        ...(eventTicker === undefined ? {} : { eventTicker }),
        ...(cursor === '' ? {} : { cursor }),
      });
      // An order that didn't parse could be one that counts: the list is not whole.
      if (read.kind !== 'ok' || read.skipped > 0) return undefined;
      out.push(...read.orders);
      if (read.cursor === '') return out;
      if (seen.has(read.cursor)) return undefined; // it would page for ever
      seen.add(read.cursor);
      cursor = read.cursor;
    }
    return undefined;
  }

  /** The event's positions as a map of market to signed position, or undefined when the read can't be used (a market listed twice, a count that isn't one). */
  const positionsOf = (read: Positions): Map<string, number> | undefined => {
    if (typeof read !== 'object' || read === null || !Array.isArray(read.markets)) return undefined;
    const out = new Map<string, number>();
    for (const p of read.markets) {
      if (typeof p !== 'object' || p === null || typeof p.ticker !== 'string' || p.ticker === '' || !Number.isSafeInteger(p.position)) return undefined;
      if (out.has(p.ticker)) return undefined;
      out.set(p.ticker, p.position);
    }
    return out;
  };

  /**
   * Never-flip and the market, event and open-orders caps for one order, from fresh reads: the refusal, or when Kalshi's portfolio was last
   * brought up to date (looked at again right before the commit). An immediate close (`close`, step 9e-i, KaDesk's decision 12 point 2) is judged by
   * `judgeClose` in their place, from the same reads and the same counted orders. Never throws.
   */
  async function exposureCheck(
    account: number,
    eventTicker: string,
    ticker: string,
    bookSide: BookSide,
    count: number,
    nettingRead: Promise<{ exchangeIndex: number | null; enabled: boolean }[] | undefined>,
    shardIndex: number,
    exclude?: string,
    close = false,
    closingOnly = false,
    lifted = false,
    excludeOrderId?: string,
  ): Promise<{ refused: GatewayRefusal } | { asOfMs: number; farSide: boolean }> {
    // The timestamp first: the reads after it show Kalshi's portfolio at least as it was then.
    let asOf: number | typeof TIMED_OUT;
    try {
      asOf = await within(() => o.portfolio.userDataTimestamp(), READ_DEADLINE_MS);
    } catch {
      return { refused: 'positions-unreadable' };
    }
    if (asOf === TIMED_OUT || typeof asOf !== 'number' || !Number.isFinite(asOf)) return { refused: 'positions-unreadable' };
    const asOfMs = asOf;
    const settle = <T>(p: Promise<T | typeof TIMED_OUT>): Promise<T | undefined> =>
      p.then(
        (v) => (v === TIMED_OUT ? undefined : v),
        () => undefined,
      );
    const [positionsRead, lists, open] = await Promise.all([
      settle(within(() => o.portfolio.positions(eventTicker, account), READ_DEADLINE_MS)),
      (async (): Promise<{ account: KalshiOrder[]; event: KalshiOrder[] } | undefined> => {
        // The account's list first, then the event's: an order the first shows is in the second too (unless it ended between), so it counts
        // toward the position caps as well as the open orders.
        const accountOrders = await settle(within(() => restingOrders(undefined, account), READ_DEADLINE_MS));
        if (accountOrders === undefined) return undefined;
        const event = await settle(within(() => restingOrders(eventTicker, account), READ_DEADLINE_MS));
        return event === undefined ? undefined : { account: accountOrders, event };
      })(),
      settle(within(() => o.ledger.openOrders(), READ_DEADLINE_MS)),
    ]);
    const positions = positionsRead === undefined ? undefined : positionsOf(positionsRead);
    if (positions === undefined || positionsRead === undefined) return { refused: 'positions-unreadable' };
    if (lists === undefined) return { refused: 'orders-unreadable' };
    // A move (fluffyfiesta's decision 29 point 1) leaves its own order out of Kalshi's lists by its order ID, as it leaves it out of the orders in flight by its
    // key (`exclude`): the caller judges it as the order at its larger size, so it counts once.
    const eventList = lists.event.filter((k) => excludeOrderId === undefined || k.orderId !== excludeOrderId);
    const accountList = lists.account.filter((k) => excludeOrderId === undefined || k.orderId !== excludeOrderId);
    if (!Array.isArray(open)) return { refused: 'store-failed' };
    // 7, for Kalshi's portfolio: no more than 30 s behind Kalshi's clock (KaDesk's decision 38 point 2).
    const kalshiNow = clockNow();
    if (kalshiNow === undefined || kalshiNow - asOfMs > PORTFOLIO_MAX_AGE_MS) return { refused: 'portfolio-stale' };
    // Kalshi's portfolio must have caught up with every fill the feed delivered (KaDesk's decision 36 point 3), looked at after the reads.
    if (portfolioBehind(asOfMs)) return { refused: 'positions-behind' };
    // 6, judged once the reads are trusted: while netting is on for the market's shard (its entries and those with no shard; none, or a read
    // that failed, counts as on), an order in an event the account holds no position in would fix the event's netting on (KaDesk's decision 40).
    const entries = await nettingRead;
    const forShard = Array.isArray(entries) ? entries.filter((e) => e.exchangeIndex === shardIndex || e.exchangeIndex === null) : undefined;
    const nettingOn = forShard === undefined || forShard.length === 0 || forShard.some((e) => e.enabled !== false);
    const eventHeld = positionsRead.markets.length > 0 || (Array.isArray(positionsRead.events) && positionsRead.events.length > 0);
    if (nettingOn && !eventHeld) return { refused: 'netting-new-event' };

    // improvedbroccoli's own open orders that neither of Kalshi's lists shows are in flight (sent and not listed yet, or ended and not heard yet). A
    // resend and a move leave their own stored order out (`exclude`): the order's count goes in as the new order's, so it counts once.
    const listedIds = new Set<string>();
    const listedKeys = new Set<string>();
    for (const k of [...eventList, ...accountList]) {
      listedIds.add(k.orderId);
      if (k.clientOrderId !== '') listedKeys.add(k.clientOrderId);
    }
    const inFlight = open.filter(
      (c) =>
        c.source === 'improvedbroccoli' &&
        c.subaccount === account &&
        c.orderKey !== exclude &&
        !listedKeys.has(c.orderKey) &&
        (c.orderId === undefined || !listedIds.has(c.orderId)),
    );
    const eventOrders: CountedOrder[] = [
      ...eventList.map((k) => ({ ticker: k.ticker, bookSide: k.bookSide, count: k.remainingCount })),
      // improvedbroccoli's own in-flight immediate closes are marked (KaDesk's decision 46 point 2): Kalshi never lists an immediate-or-cancel order (it never
      // rests), so a close sent a moment ago shows only here, and `judgeClose` lets a close pass beside other closes (all `reduce_only`) but
      // counts them against a resting far-side order. Kalshi's listed orders are resting ones, so they are never marked.
      ...inFlight
        .filter((c) => c.eventTicker === eventTicker)
        .map((c) => ({ ticker: c.ticker, bookSide: c.bookSide, count: Math.max(c.count, c.largestCount), immediateClose: c.immediateClose === true })),
    ];
    const listed = new Set<string>([...eventList.map((k) => k.orderId), ...accountList.map((k) => k.orderId)]);
    const openOrders = listed.size + inFlight.filter((c) => !c.immediateClose).length;
    // A closing-only resting order (step 9e-iii, KaDesk's decision 46 point 6: the one-action Close's put-back must never open or flip a position) is
    // judged here, from the same fresh position read as the checks above, not from the caller's: flat, or the near side, is `not-a-close`.
    // Past it, never-flip applies as for any resting order (`judgeExposure`: the far side's orders with this one must fit the position). An
    // immediate close is closing-only by nature (`judgeClose`), so the flag changes nothing for it.
    if (closingOnly && !close) {
      const far = farSide(positions.get(ticker) ?? 0);
      if (far === undefined || bookSide !== far) return { refused: 'not-a-close' };
    }
    const verdict = close ? judgeClose({ ticker, bookSide, count, positions, eventOrders }) : judgeExposure({ ticker, bookSide, count, positions, eventOrders, openOrders, capsLifted: lifted });
    if (verdict !== 'ok') return { refused: verdict };
    // Whether the order is on the far side of the position held at this fresh read (a take there goes `reduce_only`, Kenning's decision 46).
    return { asOfMs, farSide: farSide(positions.get(ticker) ?? 0) === bookSide };
  }

  /**
   * The checks and the commit, in their turn. A refusal, or the committed order ready to send. `subject` is the order's market, book side, yes
   * price and count: an intent's, or a stored order's when `resendOf` is that order (a resend, step 9d-i), which differs in four ways: its own
   * stored order is left out of the orders in flight, the day's cost does not add it again, the identical-order rule is skipped, and the commit
   * is the stored one, which the store must answer `repeat`.
   *
   * `subject.close` makes it an immediate close (step 9e-i, KaDesk's decision 46; see the head comment): no group (`groupId` undefined), the close's
   * rules at 4, 10, 11 and 12, and the close's request. A resend of a stored immediate close is one (the caller sets `close` from the stored
   * order), within the resend window (step 9d-i's 60 s); its slippage limit is judged again on the fresh book with its stored price.
   *
   * Nothing here asks the owner (no native confirmation: fluffyfiesta's decision 15, cut 2): the answer is a refusal, the committed order, or, for a new resting
   * order whose shard is short of cash, `{ fund }` for `place` to have the cash moved.
   *
   * `subject.postOnly` (fluffyfiesta's decision 15 cut 4): a resting order goes post-only unless it is exactly `false`; it changes only check 13 and the request.
   *
   * `amendOf` makes it a move (fluffyfiesta's decision 29 point 1; the head comment's "A move"): `subject` is the stored order's market and book side at the new
   * yes price and the count that should rest. It is a resting order in every check, with these differences: the order's own account (1); the
   * order read fresh from Kalshi at 9; the per-order cap on what has filled plus what will rest, and no growing and no empty move (10); the order
   * left out of Kalshi's lists and judged at what rests now (10); the day's cost counting only the raise (10); `would-cross` whatever post-only
   * says (13); no shard funding; the store read again right before the commit; and the commit is the amended row, with the key kept.
   */
  async function checkAndCommit(
    subject: { ticker: string; bookSide: BookSide; yesPrice: number; count: number; close?: boolean; closingOnly?: boolean; take?: boolean; postOnly?: boolean },
    resendOf?: CommittedOrder,
    amendOf?: { held: CommittedOrder; orderId: string },
  ): Promise<
    | { refused: GatewayRefusal }
    | { fund: { exchangeIndex: number; needMicro: number; account: number } }
    | { request: Parameters<OrderClient['create']>[0]; groupId: string | undefined; exchangeIndex: number | undefined; kind: SendKind }
    | { amend: AmendRequest; groupId: string; exchangeIndex: number }
  > {
    const { ticker, bookSide, yesPrice, count } = subject;
    const close = subject.close === true;
    const take = subject.take === true;
    // Post-only (fluffyfiesta's decision 15 cut 4): only a resting order can be, and it is unless told exactly `false` (fail closed: absent or unknown is post-only).
    const postOnly = !close && !take && subject.postOnly !== false;
    // What `send` is told the order is (never worked out from the request: a far-side take without a group could not be taken for a close).
    const kind: SendKind = close ? 'close' : take ? 'take' : 'resting';
    // Shard funding: the pass after a move never asks for another move (`place` marks the subject in `fundedSubjects`).
    const funded = fundedSubjects.has(subject);
    // 1. The environment: production only, and never a simulated run (decision 41: in production the app's orders are live, with no switch).
    if (o.synthetic !== false || (o.environment as unknown) !== 'production') return { refused: 'simulated' };
    // 1, continued: a trading key held for cancels only places nothing (an immediate close included).
    if (!ordersKeyAllows()) return { refused: 'cancels-only' };
    // 1, continued: the trading account (step 12b), read ONCE, right after the environment and the key (check 1), before anything else is read: this one
    // value is the account of the whole order, so no read, filter, commit or request can name another one. Undefined (no subaccount told yet,
    // or none that is usable), a throw and anything but an integer 0 to 63 refuse (fail closed).
    const accountRead = tradingAccount();
    if (accountRead === undefined) return { refused: 'no-subaccount' };
    // (a constant of its own, so the narrowing holds inside `requestOf` below)
    const account: number = accountRead;
    // A resend goes in the account its stored order was committed in: an order of another account than the current one is never sent from it
    // (the lookup keeps it, and settles it where it was sent).
    if (resendOf !== undefined && resendOf.subaccount !== account) return { refused: 'no-subaccount' };
    // A move likewise: an order is moved only in the account it was committed in.
    if (amendOf !== undefined && amendOf.held.subaccount !== account) return { refused: 'no-subaccount' };
    // 1, continued: whether the caps are lifted (KaDesk's decision 59 points 5 to 7), read ONCE here with the account and used for the whole order.
    const lifted = capsAreLifted();
    // 2. A press of the kill switch under way (decision 43; fail closed: anything but a plain false is stopping), closes included, then the error
    // alarm, for every order but an immediate close (decision 47).
    if (o.stopping.isStopping() !== false) return { refused: 'stopping' };
    if (kind !== 'close' && alarmOn()) return { refused: 'error-alarm' };
    // 3. The trading lock (fail closed), for every order but an immediate close (decision 43's 65a: a close, a resend of a stored one included,
    // goes through while it is set; a take, a move and a Close's resting put-back are refused).
    if (kind !== 'close' && lockSet()) return { refused: 'locked' };
    // 4. The order group. An immediate close carries none and needs none, but a tripped group refuses it (KaDesk's decision 15 point 1; fail closed).
    // A resting order needs some index's group: `hasGroup` anything but a plain true, or a throw, refuses early; which group is picked at 9 (Kenning's decision 39).
    let groupId: string | undefined;
    let exchangeIndex: number | undefined;
    if (close) {
      if (groupTripped()) return { refused: 'group-tripped' };
    } else if (o.groups.hasGroup !== undefined) {
      let has: unknown;
      try {
        has = o.groups.hasGroup();
      } catch {
        return { refused: 'no-order-group' };
      }
      if (has !== true) return { refused: 'no-order-group' };
    }
    // 5. The pauses: Kalshi's exchange status, read fresh (the market's own shard is looked at once the market is read, in 9).
    const nettingRead = settled(within(() => o.netting(account), READ_DEADLINE_MS));
    let status: ExchangeStatus | typeof TIMED_OUT;
    try {
      status = await within(() => o.exchangeStatus(), READ_DEADLINE_MS);
    } catch {
      return { refused: 'status-unreadable' };
    }
    if (status === TIMED_OUT || typeof status !== 'object' || status === null || !Array.isArray(status.shards)) return { refused: 'status-unreadable' };
    if (status.exchangeActive !== true) return { refused: 'exchange-paused' };
    if (status.tradingActive !== true) return { refused: 'trading-paused' };
    // 6. The netting setting: read alongside the status, judged for the market's shard and the event once the reads of 10 are trusted.
    // 7. The clock: improvedbroccoli's offset from Kalshi's clock, measured from Kalshi's answers.
    const offset = clockOffset();
    if (offset === undefined) return { refused: 'clock-unknown' };
    if (Math.abs(offset) > CLOCK_LIMIT_MS) return { refused: 'clock-off' };
    // 8. The live-feed guard: the private feed, then the market's book (step 9c-ii).
    const privateRefusal = privateFeedGuard();
    if (privateRefusal !== undefined) return { refused: privateRefusal };
    const early = bookGuard(ticker);
    if ('refused' in early) return early;
    // 9. The order's shape: the market, fresh, and the price on its grid as Kalshi takes it (the YES price on the wire).
    let market: Market | typeof TIMED_OUT;
    try {
      market = await within(() => o.market(ticker), READ_DEADLINE_MS);
    } catch {
      return { refused: 'market-unreadable' };
    }
    if (market === TIMED_OUT || typeof market !== 'object' || market === null || market.ticker !== ticker) return { refused: 'market-unreadable' };
    if (market.status !== 'active') return { refused: 'market-not-active' };
    // 5, for the market's own shard: when the status lists shards, the market's must be one Kalshi gave, listed exactly once.
    if (status.shards.length > 0) {
      const own = status.shards.filter((s) => s.index === market.exchangeIndex);
      if (market.exchangeIndexGiven !== true || own.length !== 1) return { refused: 'status-unreadable' };
      if (own[0]?.exchangeActive !== true) return { refused: 'exchange-paused' };
      if (own[0]?.tradingActive !== true) return { refused: 'trading-paused' };
    }
    // 9, for the order group (Kenning's decision 39): a resting order carries the group of its market's own exchange index, which the market must say; none
    // saved for that index refuses. An immediate close carries no group.
    if (!close) {
      if (market.exchangeIndexGiven !== true || !validExchangeIndex(market.exchangeIndex)) return { refused: 'no-order-group' };
      exchangeIndex = market.exchangeIndex;
      groupId = groupOf(exchangeIndex);
      if (groupId === undefined) return { refused: 'no-order-group' };
    }
    if (priceValidity(yesPrice, Array.isArray(market.priceRanges) ? market.priceRanges : null) !== 'valid') return { refused: 'off-grid' };
    const eventTicker = market.eventTicker;
    if (typeof eventTicker !== 'string' || eventTicker === '') return { refused: 'market-unreadable' };
    // 9, for a move (fluffyfiesta's decision 29 point 1): the order read fresh from Kalshi, by its order ID. It must still rest, as the store has it (its market,
    // its book side, its own key, and its account when Kalshi says one), with counts that can be read; anything else is `order-changed`, and a
    // read that fails `orders-unreadable`. What has filled and what rests now come from this read.
    let amendNow: { fillCount: number; remainingCount: number; yesPrice: number } | undefined;
    if (amendOf !== undefined) {
      const amender = o.amender;
      if (amender === undefined) return { refused: 'orders-unreadable' };
      let read: OrderRead | typeof TIMED_OUT;
      try {
        read = await within(() => amender.getOrder(amendOf.orderId), READ_DEADLINE_MS);
      } catch {
        return { refused: 'orders-unreadable' };
      }
      if (read === TIMED_OUT || typeof read !== 'object' || read === null || read.kind === 'failed') return { refused: 'orders-unreadable' };
      if (read.kind !== 'ok') return { refused: 'order-changed' };
      const k = read.order;
      if (
        k.orderId !== amendOf.orderId ||
        k.status !== 'resting' ||
        k.ticker !== ticker ||
        k.bookSide !== bookSide ||
        k.clientOrderId !== amendOf.held.orderKey ||
        (k.subaccount !== undefined && k.subaccount !== account) ||
        !Number.isSafeInteger(k.fillCount) ||
        k.fillCount < 0 ||
        !Number.isSafeInteger(k.remainingCount) ||
        k.remainingCount <= 0 ||
        !Number.isSafeInteger(k.yesPrice)
      ) {
        return { refused: 'order-changed' };
      }
      amendNow = { fillCount: k.fillCount, remainingCount: k.remainingCount, yesPrice: k.yesPrice };
    }
    // 10. The caps: per order (not for an immediate close, KaDesk's decision 12 point 2; 100 contracts while the caps are lifted, KaDesk's decisions 59 and 61), then the day's cost.
    if (!close && count > (lifted ? LIFTED_PER_ORDER_CAP : PER_ORDER_CAP)) return { refused: 'per-order-cap' };
    if (amendNow !== undefined) {
      // A move (fluffyfiesta's decision 29 point 1): the per-order cap is on the order's total on Kalshi, what has filled plus what will rest; it may make the
      // order smaller, never larger; and a move that changes nothing is refused here rather than sent.
      if (amendNow.fillCount + count > (lifted ? LIFTED_PER_ORDER_CAP : PER_ORDER_CAP)) return { refused: 'per-order-cap' };
      if (count > amendNow.remainingCount) return { refused: 'amend-grows' };
      if (count === amendNow.remainingCount && yesPrice === amendNow.yesPrice) return { refused: 'no-change' };
    }
    if (o.ordersChecked() !== true || o.ledger.isReady() !== true) return { refused: 'orders-not-checked' };
    // 10. The caps, continued: never-flip, the market, the event and the open orders, from fresh reads (KaDesk's decisions 36 point 3 and 37). A move
    // leaves its own order out of every list and is judged at what rests now, the larger of its two sizes while the amend is in flight.
    const exposure = await exposureCheck(
      account,
      eventTicker,
      ticker,
      bookSide,
      amendNow !== undefined ? amendNow.remainingCount : count,
      nettingRead,
      market.exchangeIndex,
      resendOf?.orderKey ?? amendOf?.held.orderKey,
      close,
      subject.closingOnly === true,
      lifted,
      amendOf?.orderId,
    );
    if ('refused' in exposure) return exposure;
    // A take on the far side of the held position goes `reduce_only` (Kenning's decision 46), so it can never open the other side; on the near side or a flat market it must not.
    const takeReduceOnly = take && exposure.farSide;
    const atMs = now();
    let multiplier: ReturnType<MarketFee['largestSince']>;
    try {
      const fee = await within(() => o.feeOf(ticker), READ_DEADLINE_MS);
      // A move prices its fee from the order's commit on, as the reconciler prices a raise (order-reconciler.ts `amendIfGrown`), so it never finds the order grown afterwards.
      multiplier = fee === TIMED_OUT || fee === undefined ? undefined : fee.largestSince(amendOf !== undefined ? amendOf.held.committedAtMs : atMs);
    } catch {
      multiplier = undefined;
    }
    if (multiplier === undefined) return { refused: 'unpriced' };
    // A resend keeps the stored order's maximum cost and fee (the fee read above only has to answer).
    let maxCost: number;
    let maxFee: number | undefined;
    /** A move's amended row: the largest price the order has had (as a yes price) and its largest count. */
    let amendRow: { yesPrice: number; count: number } | undefined;
    if (resendOf !== undefined) {
      maxCost = resendOf.maxCost;
      maxFee = resendOf.maxFee;
    } else if (amendOf !== undefined) {
      // A move (fluffyfiesta's decision 29 point 1): the order's new maximum, over the largest price it has had and its largest count (the store's and the
      // move's), never below what the store counts already; the day's cost adds only the raise (below). A move to a lower price frees nothing.
      const held = amendOf.held;
      if (amendNow === undefined || ![held.largestPaid, held.largestCount, held.countedCost, held.countedFee].every((n) => Number.isSafeInteger(n) && n >= 0)) {
        return { refused: 'store-failed' };
      }
      const largestPaid = Math.max(held.largestPaid, bookSide === 'bid' ? yesPrice : DOLLAR - yesPrice);
      const largestCount = Math.max(held.largestCount, amendNow.fillCount + count);
      const yesAtLargest = bookSide === 'bid' ? largestPaid : DOLLAR - largestPaid;
      try {
        maxCost = Math.max(maxOrderCost(bookSide, yesAtLargest, largestCount), held.countedCost);
        const fee = maxOrderFee(multiplier, bookSide, yesAtLargest, largestCount);
        maxFee = fee === undefined ? undefined : Math.max(fee, held.countedFee);
      } catch {
        return { refused: 'unpriced' };
      }
      amendRow = { yesPrice: yesAtLargest, count: largestCount };
    } else {
      try {
        maxCost = maxOrderCost(bookSide, yesPrice, count);
        maxFee = maxOrderFee(multiplier, bookSide, yesPrice, count);
      } catch {
        return { refused: 'unpriced' };
      }
    }
    if (maxFee === undefined) return { refused: 'unpriced' };
    let date: string;
    let spent = 0;
    try {
      if (resendOf !== undefined) {
        // The stored order is in the day's cost of its own date already.
        date = resendOf.localDate;
      } else {
        const today = localDate(atMs);
        const latest = await within(() => o.ledger.latestLocalDate(), READ_DEADLINE_MS);
        if (latest === TIMED_OUT) return { refused: 'store-failed' };
        date = latest !== undefined && latest > today ? latest : today;
        // A move's raise counts against the day it is made, never before the order's own day (order-events.ts refuses a row dated before it).
        if (amendOf !== undefined && amendOf.held.localDate > date) date = amendOf.held.localDate;
      }
      // An immediate close reads no day's cost and has no daily cap: it adds only its fee, and the store counts only that (KaDesk's decision 12 point 2).
      // The day's cost counts the order's own account only (the owner's choice of 2026-11-21): the subaccount's $10 day leaves the primary account's orders out.
      if (!close) {
        const day = await within(() => o.ledger.dayCost(date, account), READ_DEADLINE_MS);
        if (day === TIMED_OUT) return { refused: 'store-failed' };
        spent = day;
      }
    } catch {
      return { refused: 'store-failed' };
    }
    if (!close) {
      if (!Number.isSafeInteger(spent) || spent < 0) return { refused: 'store-failed' };
      // The caps' lift (KaDesk's decision 59) skips the daily cap; the order's maximum cost is still committed below, so the day's cost counts it.
      // A resend adds nothing (its order is counted already) and a move only its raise over what the store counts (fluffyfiesta's decision 29 point 1).
      const adds = resendOf !== undefined ? 0 : amendOf !== undefined ? maxCost - amendOf.held.countedCost + (maxFee - amendOf.held.countedFee) : maxCost + maxFee;
      if (!lifted && spent + adds > DAILY_CAP) return { refused: 'daily-cap' };
    }
    // 11. The slippage limit (fluffyfiesta's decisions 26 point 3 and 28): the book as it stands now, after the last read, guarded again (13 reads it too).
    const book = bookGuard(ticker);
    if ('refused' in book) return book;
    // Every verdict here is a pass or a refusal: nothing asks the owner (no native confirmation: fluffyfiesta's decision 15, cut 2).
    if (close || take) {
      // A take or an immediate close: its price at most SLIPPAGE_TICKS steps of the market's grid (as read at 9) through the best opposite price
      // now. The price is judged, never moved: 10 priced the cost and fee from it. Anything but `ok` refuses; an unreadable book is `book-not-live`.
      const verdict = judgeSlippage({ bookSide, yesPrice, bestBid: book.bestBid, bestAsk: book.bestAsk, priceRanges: market.priceRanges });
      if (verdict === 'unreadable') return { refused: 'book-not-live' };
      if (verdict !== 'ok') return { refused: verdict };
    } else if (!bookReadable({ bestBid: book.bestBid, bestAsk: book.bestAsk })) {
      // A resting order has no band (fluffyfiesta's decisions 15 and 26; fluffyfiesta's decision 28 points 3 and 4), caps lifted or not, but fails closed on a book that can't be
      // read: a side that is neither a price nor null, or a crossed or locked book, refuses it `book-not-live`. Nothing else is judged here.
      return { refused: 'book-not-live' };
    }
    // 12. The identical-order rule (not for a resend: its own order is the one in `recent`, if any; and not for an immediate close).
    if (resendOf === undefined && !close) {
      const since = now() - IDENTICAL_WINDOW_MS;
      while (recent.length > 0 && (recent[0]?.atMs ?? since) <= since) recent.shift();
      if (recent.some((r) => r.atMs > since && r.ticker === ticker && r.bookSide === bookSide && r.yesPrice === yesPrice && r.count === count)) {
        return { refused: 'identical' };
      }
    }
    // 13. The crossing test. There is no extra press (fluffyfiesta's decision 15, cut 1: one press of Take or Close sends it). A post-only resting order that would
    // cross the book is refused. One sent without post-only (fluffyfiesta's decision 15 cut 4) is not judged: crossing, it fills at once at up to its own limit,
    // with no 3-tick check (fluffyfiesta's decision 28 point 4), and 10 has counted it filling in full at that limit.
    if (close || take) {
      // A take must cross (Kenning's decision 46): a price that doesn't reach the best opposing price would fill nothing, so it is refused. A post-only resting order that crosses is refused below.
      if (take && !wouldCross({ bookSide, yesPrice, bestBid: book.bestBid, bestAsk: book.bestAsk })) return { refused: 'not-crossing' };
    } else if ((postOnly || amendOf !== undefined) && wouldCross({ bookSide, yesPrice, bestBid: book.bestBid, bestAsk: book.bestAsk })) {
      // A move that would trade at once is refused whatever the order's post-only (fluffyfiesta's decision 29 point 1): a move changes a price, it never trades.
      return { refused: 'would-cross' };
    }
    // 13, continued: shard funding (Kenning's decision 42), for a new resting order only (never a close, a resend or a closing-only order), after every cheap and read-based refusal so no order
    // that would be refused anyway moves cash, and before the looks below so a stop set while the cash moved refuses the order. `funded` (the pass
    // after a move) never asks for a second move.
    const funding = o.funding;
    // A move moves no cash either: Kalshi refuses an amend its shard can't pay for, and a refused amend leaves the order as it was.
    if (funding !== undefined && !close && resendOf === undefined && amendOf === undefined && subject.closingOnly !== true) {
      const needMicro = maxCost + maxFee;
      if (exchangeIndex === undefined || !Number.isSafeInteger(needMicro) || needMicro < 0) return { refused: 'unpriced' };
      const shardIndex = exchangeIndex;
      let answer: unknown;
      try {
        answer = await within(() => funding.assess({ exchangeIndex: shardIndex, account, needMicro }), READ_DEADLINE_MS);
      } catch {
        return { refused: fundingRefusalReason('funding-unreadable') };
      }
      const kind = typeof answer === 'object' && answer !== null ? (answer as { kind?: unknown }).kind : undefined;
      if (kind === 'refused') {
        const reason = (answer as { reason?: unknown }).reason;
        return { refused: fundingRefusalReason(typeof reason === 'string' && FUNDING_WORDS.includes(reason) ? (reason as GatewayRefusal) : 'funding-unreadable') };
      }
      if (kind === 'short') {
        if (funded) return { refused: fundingRefusalReason('funding-short') };
        return { fund: { exchangeIndex: shardIndex, needMicro, account } };
      }
      // anything but 'skip' and 'enough' (a timeout included) is an unreadable cash view
      if (kind !== 'skip' && kind !== 'enough') return { refused: fundingRefusalReason('funding-unreadable') };
    }
    // A move: the store again, before the looks below, so a cancel asked or an end written while the reads ran refuses it (`not-resting`).
    if (amendOf !== undefined) {
      let again: CommittedOrder | undefined | typeof TIMED_OUT;
      try {
        again = await within(() => o.ledger.getOrder(amendOf.held.orderKey), READ_DEADLINE_MS);
      } catch {
        return { refused: 'store-failed' };
      }
      if (again === TIMED_OUT) return { refused: 'store-failed' };
      if (again === undefined || again.state !== 'accepted') return { refused: 'not-resting' };
    }
    // A press of the kill switch under way (stopping), the error alarm and the trading lock (neither for an immediate close: decisions 47 and
    // 43's 65a), the group, the private feed and the day's orders again, right before the commit: the reads above took time.
    if (o.stopping.isStopping() !== false) return { refused: 'stopping' };
    if (kind !== 'close' && alarmOn()) return { refused: 'error-alarm' };
    if (kind !== 'close' && lockSet()) return { refused: 'locked' };
    // The key's own limit too: the keys may have been replaced with a cancels-only one while the reads ran.
    if (!ordersKeyAllows()) return { refused: 'cancels-only' };
    // The caps' lift too (KaDesk's decision 59): an order checked while lifted does not go on if the caps were restored while the reads ran.
    if (lifted && !close && !capsAreLifted()) return { refused: 'caps-restored' };
    if (close) {
      if (groupTripped()) return { refused: 'group-tripped' };
    } else if (exchangeIndex === undefined || groupOf(exchangeIndex) !== groupId) return { refused: 'no-order-group' };
    const privateAgain = privateFeedGuard();
    if (privateAgain !== undefined) return { refused: privateAgain };
    if (o.ordersChecked() !== true || o.ledger.isReady() !== true) return { refused: 'orders-not-checked' };
    if (portfolioBehind(exposure.asOfMs)) return { refused: 'positions-behind' };
    if (stopped) return { refused: 'stopped' };
    // 15. The commit: the day's cost is saved before anything is sent.
    if (amendOf !== undefined) {
      // A move (fluffyfiesta's decision 29 point 1): the amended row, awaited, straight to the store (not through the tracker), so the next order's day's cost
      // counts the raise before the amend can land. `added`, or `repeat` when it raises nothing (a lower price), goes on; an order that ended
      // meanwhile (`after-end`: the row counts, nothing is sent) is `not-resting`; anything else, or a throw, is `store-failed`. The row stays
      // whatever Kalshi answers: the day's cost only ever rises. The key is held in `amendPending` from here, so no second move of the order
      // starts until this one's answer is known.
      const key = amendOf.held.orderKey;
      if (amendRow === undefined || amendNow === undefined || exchangeIndex === undefined || groupId === undefined) return { refused: 'store-failed' };
      amendPending.add(key);
      let wrote: OrderStepResult | undefined;
      try {
        wrote = await o.ledger.addOrderStep?.({
          orderKey: key,
          kind: 'amended',
          atMs,
          yesPrice: amendRow.yesPrice,
          count: amendRow.count,
          maxCost,
          maxFee,
          localDate: date,
        });
      } catch {
        wrote = undefined;
      }
      if (wrote !== 'added' && wrote !== 'repeat') {
        amendPending.delete(key);
        return { refused: wrote === 'after-end' ? 'not-resting' : 'store-failed' };
      }
      // The moved order faces the identical-order rule from now, as a new order does.
      recent.push({ ticker, bookSide, yesPrice, count, atMs: now() });
      // The key is kept (no `updatedClientOrderId`): the ledger, the reconciler and the lookup all match on it, and Kalshi checks it against the order ID.
      return {
        amend: { orderId: amendOf.orderId, ticker, bookSide, yesPrice, filledCount: amendNow.fillCount, remainingCount: count, clientOrderId: key, subaccount: account },
        groupId,
        exchangeIndex,
      };
    }
    if (resendOf !== undefined) {
      // A resend: the stored commit again, with the stored facts. The store answers `repeat` for an order it holds awaiting a resend; anything
      // else, or a throw, refuses (the key is held already, so there is no failed-commit lookup and the order is not abandoned).
      const key = resendOf.orderKey;
      committedThisRun.add(key);
      let again: OrderCommitResult;
      try {
        again = await o.ledger.commitOrder({
          orderKey: key,
          source: resendOf.source,
          // The stored order's own account, which is the current one (refused above otherwise).
          subaccount: account,
          ticker: resendOf.ticker,
          eventTicker: resendOf.eventTicker,
          bookSide: resendOf.bookSide,
          yesPrice: resendOf.yesPrice,
          count: resendOf.count,
          immediateClose: resendOf.immediateClose,
          maxCost: resendOf.maxCost,
          maxFee: resendOf.maxFee,
          localDate: resendOf.localDate,
          atMs: resendOf.committedAtMs,
        });
      } catch {
        return { refused: 'store-failed' };
      }
      if (again !== 'repeat') return { refused: 'store-failed' };
      return { groupId, exchangeIndex, request: requestOf(resendOf.orderKey), kind };
    }
    // A new order draws its key here, at the commit.
    const orderKey = newOrderKey();
    committedThisRun.add(orderKey);
    if (subject.closingOnly === true) closingOnlyKeys.add(orderKey);
    if (take) takeKeys.add(orderKey);
    if (kind === 'resting' && !postOnly) notPostOnlyKeys.add(orderKey);
    let committed: OrderCommitResult;
    try {
      committed = await o.ledger.commitOrder({
        orderKey,
        source: 'improvedbroccoli',
        subaccount: account,
        ticker,
        eventTicker,
        bookSide,
        yesPrice,
        count,
        immediateClose: close,
        maxCost,
        maxFee,
        localDate: date,
        atMs,
      });
    } catch {
      abandoned.add(orderKey);
      await settleFailedCommit(orderKey);
      return { refused: 'store-failed' };
    }
    if (committed !== 'committed') {
      abandoned.add(orderKey);
      return { refused: 'store-failed' };
    }
    // An immediate close isn't kept for the identical-order rule (it is exempt from it).
    if (!close) recent.push({ ticker, bookSide, yesPrice, count, atMs: now() });
    return { groupId, exchangeIndex, request: requestOf(orderKey), kind };

    function requestOf(clientOrderId: string): Parameters<OrderClient['create']>[0] {
      if (take) {
        // A take (Kenning's decision 46): immediate-or-cancel at exactly the intent's price, its limit (an IOC fills only at that price or better), never `post_only`, nothing
        // rests (so nothing to cancel on a pause), the market's group, and `reduce_only` only against a held position on the other side.
        const request: Parameters<OrderClient['create']>[0] = {
          ticker,
          bookSide,
          yesPrice,
          count,
          timeInForce: 'immediate_or_cancel',
          postOnly: false,
          reduceOnly: takeReduceOnly,
          cancelOrderOnPause: false,
          clientOrderId,
          subaccount: account,
        };
        if (groupId !== undefined) request.orderGroupId = groupId;
        return request;
      }
      if (close) {
        // An immediate close (KaDesk's decision 12 point 2): immediate-or-cancel and `reduce_only` (Kalshi takes `reduce_only` only with
        // immediate-or-cancel), never `post_only`, never resting (so nothing to cancel on a pause), and no order group at all.
        return {
          ticker,
          bookSide,
          yesPrice,
          count,
          timeInForce: 'immediate_or_cancel',
          postOnly: false,
          reduceOnly: true,
          cancelOrderOnPause: false,
          clientOrderId,
          subaccount: account,
        };
      }
      // A resting order: good-till-cancelled, cancelled on a pause, in its market's group, post-only as `postOnly` says (fluffyfiesta's decision 15 cut 4: only an
      // intent's explicit `false`, or a resend of an order this run sent so, goes without); self-trade prevention is the order client's.
      return {
        ticker,
        bookSide,
        yesPrice,
        count,
        timeInForce: 'good_till_canceled',
        postOnly,
        reduceOnly: false,
        cancelOrderOnPause: true,
        clientOrderId,
        subaccount: account,
        ...(groupId === undefined ? {} : { orderGroupId: groupId }),
      };
    }
  }

  /** Whether the tracker holds a step for the order. A tracker without `holds` holds every order; a throw is the caller's to treat as held. */
  const trackerHolds = (orderKey: string): boolean => {
    if (o.steps.holds === undefined) return true;
    return o.steps.holds(orderKey);
  };

  /** An order's outcome is unknown after a send (or a throw after a commit): the time is kept, and the lookup is asked. Never throws. */
  const unknownOutcome = (orderKey: string): void => {
    try {
      unknownAt.set(orderKey, now());
    } catch {
      // a clock that throws: the lookup waits on the store's own time
    }
    afterUnknown(orderKey);
  };

  /** Sends a committed order and writes what Kalshi answered. Whatever happens, the key is marked finished when it returns. */
  async function send(
    request: Parameters<OrderClient['create']>[0],
    groupId: string | undefined,
    exchangeIndex: number | undefined,
    kind: SendKind,
    resending = false,
  ): Promise<PlaceResult> {
    try {
      return await sendOnce(request, groupId, exchangeIndex, kind, resending);
    } finally {
      sendFinished.add(request.clientOrderId);
    }
  }

  /** `groupId` is the group the order carries, on its market's `exchangeIndex`; both undefined for an immediate close (step 9e-i), which carries none. */
  async function sendOnce(
    request: Parameters<OrderClient['create']>[0],
    groupId: string | undefined,
    exchangeIndex: number | undefined,
    kind: SendKind,
    resending: boolean,
  ): Promise<PlaceResult> {
    const orderKey = request.clientOrderId;
    // The kind the checks gave the order: an immediate close carries no group and is judged on the trip alone; a take (Kenning's decision 46, which may be
    // `reduce_only` too) and a resting order must still carry their market's group, and fail closed below without one.
    const close = kind === 'close';
    // A key this run's commit was refused for is never sent.
    if (abandoned.has(orderKey)) {
      afterUnknown(orderKey);
      return { kind: 'unknown', orderKey };
    }
    sendBegan.add(orderKey);
    let outcome: CreateOutcome;
    try {
      outcome = await o.orders.create(request, {
        // The group again: a resting order's must still be the one it carries; an immediate close carries none, and its group must not be tripped.
        // The account again too (step 12b): main's keys may have changed it since the commit, and the order goes only to the account it was committed for.
        // No press of the kill switch under way (stopping), closes included; the error alarm and the trading lock refuse all but an immediate close
        // (decisions 47 and 43's 65a).
        mayStillSend: () =>
          !stopped &&
          o.stopping.isStopping() === false &&
          (close || !alarmOn()) &&
          (close || !lockSet()) &&
          tradingAccount() === request.subaccount &&
          (close ? !groupTripped() : groupId !== undefined && exchangeIndex !== undefined && groupOf(exchangeIndex) === groupId),
      });
    } catch {
      outcome = { kind: 'unknown' };
    }
    if (outcome.kind === 'placed') sent.set(orderKey, { orderId: outcome.orderId, ticker: request.ticker });
    if (createFailed(outcome)) noteFailure();
    record(stepsFromCreate(orderKey, outcome, now()));
    if (outcome.kind === 'placed') {
      if (close) log(resending ? 'gateway: an immediate close was resent and placed' : 'gateway: an immediate close was placed');
      else log(resending ? 'gateway: an order was resent and placed' : 'gateway: an order was placed');
      return { kind: 'placed', orderKey, orderId: outcome.orderId };
    }
    if (outcome.kind === 'refused') {
      const code = String(outcome.code);
      // An open order holds the ID: "not found" can't end it, however long Kalshi's lists lag.
      if (code === 'order_already_exists') existsProved.add(orderKey);
      // Told only when the order carried a group (an immediate close carries none). `not_found` is what Kalshi answers an order whose group
      // belongs to another subaccount (Order Errors); the keeper treats it as `order_group_not_found`.
      if (groupId !== undefined && (code === 'exceeded_order_group_contracts_limit' || code === 'order_group_not_found' || code === 'not_found')) {
        try {
          o.groups.onOrderRefused(groupId, code);
        } catch {
          log('gateway: the order group keeper could not be told of a refusal');
        }
      }
      if (provesNothingPlaced(outcome.status, code)) {
        log(`gateway: an order was not placed (${code})`);
        return { kind: 'not-placed', orderKey, code };
      }
      log(`gateway: an order was refused in a way that doesn't prove nothing was placed (${code}); its outcome is unknown and it is looked up before any resend`);
      unknownOutcome(orderKey);
      return { kind: 'unknown', orderKey, code };
    }
    log('gateway: an order was sent and its outcome is unknown; it is looked up before any resend');
    unknownOutcome(orderKey);
    return { kind: 'unknown', orderKey };
  }

  /** The order lookup is asked to look an order up (2 s on). Never throws. */
  const afterUnknown = (orderKey: string): void => {
    try {
      lookup.afterUnknown(orderKey);
    } catch {
      // the lookup never throws; a stand-in that did is not the order's concern
    }
  };

  /**
   * After a commit that failed: the order is looked up once by its key (it may have landed while the store's call timed out). One the store holds
   * is ended `refused`, `not-sent`; one the lookup can't settle is left to the order lookup, which ends it `not-sent` once the store can be
   * read (the key is abandoned). Never throws.
   */
  async function settleFailedCommit(orderKey: string): Promise<void> {
    try {
      const held = await within(() => o.ledger.getOrder(orderKey), COMMIT_LOOKUP_MS);
      if (held === TIMED_OUT) throw new Error('timed out');
      if (held === undefined) return;
      record([{ orderKey, kind: 'refused', atMs: now(), code: 'not-sent' }]);
      log('gateway: a commit that failed had landed; the order is ended, never sent');
    } catch {
      log('gateway: a commit that failed could not be looked up; the order is not sent, and is looked up later');
      afterUnknown(orderKey);
    }
  }

  const place = async (raw: unknown): Promise<PlaceResult> => {
    const intent = readIntent(raw);
    if (intent === undefined) return refuse('malformed');
    if (stopped) return refuse('stopped');
    // The turn: this intent's checks and commit start once the one before has committed or been refused.
    const subject = {
      ticker: intent.ticker,
      ...toBookOrder(intent),
      count: intent.count,
      close: intent.close === true,
      closingOnly: intent.closingOnly === true,
      take: intent.take === true,
      // Post-only unless the intent said exactly `false` (fluffyfiesta's decision 15 cut 4; fail closed).
      postOnly: intent.postOnly !== false,
    };
    /**
     * One run of the whole gateway in its own turn: the first, or the funded one after a cash move. A subject in `fundedSubjects` may not ask
     * for another move (shard funding).
     */
    const runTurn = async (): Promise<Awaited<ReturnType<typeof checkAndCommit>>> => {
      const mine = turn.then(() => (stopped ? ({ refused: 'stopped' } as const) : checkAndCommit(subject)));
      turn = mine.catch(() => undefined);
      try {
        return await mine;
      } catch {
        return { refused: 'store-failed' };
      }
    };
    let checked = await runTurn();
    if ('fund' in checked) {
      // The shard is short of the cash the order needs (shard funding, Kenning's decision 42). The move is made here, outside the turn, so other orders
      // aren't held while it waits; then the whole gateway runs again, marked funded: fresh reads, every stop looked at after the wait, and never
      // a second move. Any refusal of a funding word reports the gateway's own stops first.
      const asked = checked.fund;
      if (stopped) return refuse('stopped');
      // Any other stop set while the cash was read refuses the order before its cash is moved.
      const stopWord = fundingRefusalReason('funding-unknown');
      if (stopWord !== 'funding-unknown') return refuse(stopWord);
      const funding = o.funding;
      let startedMono: number;
      try {
        startedMono = monoNow();
      } catch {
        return refuse(fundingRefusalReason('funding-unreadable'));
      }
      if (funding === undefined || !Number.isFinite(startedMono)) return refuse(fundingRefusalReason('funding-unreadable'));
      log('gateway: an order waits for cash to be moved to its shard');
      let answer: unknown;
      try {
        // `moveFor` has its own deadlines; this one is the gateway's own last word (a late answer is ignored: the order is refused, the move may still complete)
        answer = await within(() => funding.moveFor({ exchangeIndex: asked.exchangeIndex, account: asked.account, needMicro: asked.needMicro, startedMono }), FUNDING_MOVE_DEADLINE_MS);
      } catch {
        // `moveFor` never rejects; one that did leaves the move's outcome unknown
        return refuse(fundingRefusalReason('funding-unknown'));
      }
      const kind = typeof answer === 'object' && answer !== null ? (answer as { kind?: unknown }).kind : undefined;
      if (kind === 'refused') {
        const reason = (answer as { reason?: unknown }).reason;
        return refuse(fundingRefusalReason(typeof reason === 'string' && FUNDING_WORDS.includes(reason) ? (reason as GatewayRefusal) : 'funding-unknown'));
      }
      if (kind !== 'moved') return refuse(fundingRefusalReason('funding-unknown'));
      if (stopped) return refuse('stopped');
      log('gateway: cash was moved for an order; it is checked again');
      fundedSubjects.add(subject);
      checked = await runTurn();
      // The funded pass never asks for a second move.
      if ('fund' in checked) return refuse(fundingRefusalReason('funding-short'));
    }
    if ('refused' in checked) return refuse(checked.refused);
    // Only a move's checks answer a move's commit (never `place`'s); were one to come here, nothing is sent.
    if (!('request' in checked)) return refuse('store-failed');
    try {
      return await send(checked.request, checked.groupId, checked.exchangeIndex, checked.kind);
    } catch {
      // The create may have gone: never "refused" after a commit.
      log('gateway: an order was sent and its outcome is unknown; it is looked up before any resend');
      sendFinished.add(checked.request.clientOrderId);
      unknownOutcome(checked.request.clientOrderId);
      return { kind: 'unknown', orderKey: checked.request.clientOrderId };
    }
  };

  /** The ticker of a cancel's order once it is known (for its audit row). */
  const cancel = async (orderKey: string, known: { ticker?: string }): Promise<CancelResult> => {
    const notSent = (reason: Extract<CancelResult, { kind: 'not-sent' }>['reason']): CancelResult => {
      log(`gateway: a cancel was not sent (${reason})`);
      return { kind: 'not-sent', reason };
    };
    if (stopped) return notSent('stopped');
    if (typeof orderKey !== 'string') return notSent('no-such-order');
    const fromSends = sent.get(orderKey);
    let held: CommittedOrder | undefined;
    let storeRead = true;
    try {
      held = await o.ledger.getOrder(orderKey);
    } catch {
      storeRead = false;
    }
    if (storeRead && held !== undefined) {
      if (held.source !== 'improvedbroccoli') return notSent('no-such-order');
      if (typeof held.ticker === 'string') known.ticker = held.ticker;
      if (held.state === 'refused' || held.state === 'canceled' || held.state === 'executed') return notSent('ended');
    }
    // The store's order ID, or this run's send's when the store has none yet (its `accepted` step on its way) or can't be read.
    const orderId = held?.orderId ?? fromSends?.orderId;
    const ticker = held?.ticker ?? fromSends?.ticker;
    if (typeof ticker === 'string') known.ticker = ticker;
    if (orderId === undefined || ticker === undefined) {
      if (!storeRead) return notSent('store-failed');
      return notSent(held === undefined ? 'no-such-order' : 'not-accepted');
    }
    record([stepCancelAsked(orderKey, now(), orderId)]);
    let outcome: CancelOutcome;
    try {
      outcome = await o.orders.cancel(orderId, ticker, 'cancel');
    } catch {
      outcome = { kind: 'unknown' };
    }
    if (cancelFailed(outcome)) noteFailure();
    record(stepsFromCancel(orderKey, outcome, now(), orderId));
    if (outcome.kind === 'canceled') {
      log('gateway: an order was canceled');
      return { kind: 'canceled' };
    }
    log(`gateway: a cancel was not confirmed (${outcome.kind === 'refused' ? String(outcome.code) : outcome.kind})`);
    return { kind: 'not-confirmed' };
  };

  /**
   * A move's check 0, in the turn (fluffyfiesta's decision 29 point 1): the order itself, from the store. It must be one of improvedbroccoli's own (`placed-elsewhere`
   * otherwise), resting and accepted, not an immediate close or a take (`not-resting`), with a Kalshi order ID (`not-accepted`), and with no move
   * of it in flight or unknown (`amend-pending`). Then the checks of a new resting order, as `checkAndCommit`'s move.
   */
  async function checkMove(intent: AmendIntent, known: { ticker?: string }): Promise<Awaited<ReturnType<typeof checkAndCommit>> | { refused: AmendRefusal }> {
    let held: CommittedOrder | undefined | typeof TIMED_OUT;
    try {
      held = await within(() => o.ledger.getOrder(intent.orderKey), READ_DEADLINE_MS);
    } catch {
      return { refused: 'store-failed' };
    }
    if (held === TIMED_OUT) return { refused: 'store-failed' };
    if (typeof held !== 'object' || held === null || held.orderKey !== intent.orderKey) return { refused: 'no-such-order' };
    if (held.source !== 'improvedbroccoli') return { refused: 'placed-elsewhere' };
    if (typeof held.ticker === 'string') known.ticker = held.ticker;
    if (held.immediateClose !== false || takeKeys.has(held.orderKey) || held.state !== 'accepted') return { refused: 'not-resting' };
    if (held.bookSide !== 'bid' && held.bookSide !== 'ask') return { refused: 'store-failed' };
    const orderId = held.orderId ?? sent.get(held.orderKey)?.orderId;
    if (typeof orderId !== 'string' || orderId === '') return { refused: 'not-accepted' };
    if (amendPending.has(held.orderKey)) return { refused: 'amend-pending' };
    return checkAndCommit(
      {
        ticker: held.ticker,
        bookSide: held.bookSide,
        // The intent's price is the YES price (fluffyfiesta's decision 30).
        yesPrice: intent.price,
        count: intent.count,
        // A Close's put-back is judged closing-only again, from this run's memory (fluffyfiesta's decision 29 point 1); after a restart, as any resting order.
        closingOnly: closingOnlyKeys.has(held.orderKey),
        // A move is judged `would-cross` whatever post-only says (13); the order keeps the flags it was placed with.
        postOnly: true,
      },
      undefined,
      { held, orderId },
    );
  }

  /** A move (fluffyfiesta's decision 29 point 1; the head comment's "A move"). The ticker of its order, once known, is put in `known` for the audit row. */
  const amend = async (raw: unknown, known: { ticker?: string; orderKey?: string }): Promise<AmendResult> => {
    const refuseMove = (reason: GatewayRefusal | AmendRefusal): AmendResult => {
      log(`gateway: a move was refused (${reason})`);
      return { kind: 'refused', reason };
    };
    const intent = readAmendIntent(raw);
    if (intent === undefined) return refuseMove('malformed');
    known.orderKey = intent.orderKey;
    if (stopped) return refuseMove('stopped');
    const amender = o.amender;
    if (amender === undefined || typeof o.ledger.addOrderStep !== 'function') return refuseMove('amend-off');
    // The turn, as for a new order: this move's checks and commit run once the intent before has committed or been refused.
    const mine = turn.then(() => (stopped ? ({ refused: 'stopped' } as const) : checkMove(intent, known)));
    turn = mine.catch(() => undefined);
    let checked: Awaited<ReturnType<typeof checkMove>>;
    try {
      checked = await mine;
    } catch {
      checked = { refused: 'store-failed' };
    }
    if ('refused' in checked) return refuseMove(checked.refused);
    // Only a move's commit answers here; any other answer (a new order's, a cash move's) sends nothing.
    if (!('amend' in checked)) return refuseMove('store-failed');
    const { amend: request, groupId, exchangeIndex } = checked;
    const key = intent.orderKey;
    let outcome: AmendOutcome;
    try {
      // Right before it is signed: a resting order's create looks, the trading lock's included (decision 43's 65a lets only an immediate close
      // through it), and the group of the order's market still the one checked (the amend carries none, but a tripped or
      // replaced group means Kalshi is cancelling the group's orders, and a move would only race it).
      outcome = await amender.amend(request, {
        mayStillSend: () => !stopped && o.stopping.isStopping() === false && !alarmOn() && !lockSet() && tradingAccount() === request.subaccount && groupOf(exchangeIndex) === groupId,
      });
    } catch {
      outcome = { kind: 'unknown' };
    }
    // An answer that is not one of the client's three may have gone out: unknown, never a refusal that proves nothing was sent.
    const kindOf = typeof outcome === 'object' && outcome !== null ? (outcome as { kind?: unknown }).kind : undefined;
    if (kindOf !== 'amended' && kindOf !== 'refused' && kindOf !== 'unknown') outcome = { kind: 'unknown' };
    if (amendFailed(outcome)) noteFailure();
    if (outcome.kind === 'amended') {
      amendPending.delete(key);
      log('gateway: an order was moved');
      return {
        kind: 'amended',
        orderKey: key,
        ...(outcome.filledByAmend === undefined ? {} : { filledByAmend: outcome.filledByAmend }),
        ...(outcome.remainingCount === undefined ? {} : { remainingCount: outcome.remainingCount }),
      };
    }
    if (outcome.kind === 'refused') {
      // Kalshi refused it, or it was withdrawn before the send: the order is as it was, and may be moved again. Its raise stays counted.
      amendPending.delete(key);
      const code = String(outcome.code);
      // A refusal that names the group goes to the keeper, as a create's does (a trip, or a replace). Not `not_found`: for an amend it names the order.
      if (code === 'exceeded_order_group_contracts_limit' || code === 'order_group_not_found') {
        try {
          o.groups.onOrderRefused(groupId, code);
        } catch {
          log('gateway: the order group keeper could not be told of a refusal');
        }
      }
      log(`gateway: a move was not made (${code})`);
      return { kind: 'not-amended', orderKey: key, code };
    }
    // It may have been moved: never sent again, and the order is not moved again this run (its key stays in `amendPending`); a cancel still goes.
    log('gateway: a move was sent and its outcome is unknown; the order is not moved again this run');
    return { kind: 'unknown', orderKey: key };
  };

  /** A code in the ledger's form (`^[a-z0-9_-]{1,80}$`), else `other`, so a future code never drops an order action's row. */
  const rowCode = (code: string): string => (AUDIT_CODE.test(code) ? code : 'other');

  /** An order the lookup found nothing of is ended as not placed. */
  const endNotFound = (order: CommittedOrder): void => {
    record([{ orderKey: order.orderKey, kind: 'refused', atMs: now(), code: 'not-found' }]);
    log('gateway: an order whose outcome was unknown was not found on Kalshi; it is ended as not placed');
  };

  /**
   * The resend (KaDesk's decision 45 point 4): the stored order sent again, by the same checks as a new order run on its stored facts, in the gateway's
   * turn. The resend never ends an order itself: a refusal by the checks, a step the tracker holds (or a tracker with no way to say), and the
   * window passed during the checks each throw, so the lookup keeps the order (unknown and counted) and looks it up again once Kalshi has
   * caught up past that moment. Its next pass re-reads the store and asks the tracker before `onAbsent`, which ends the order once the window
   * has passed, so a step that landed meanwhile is never overwritten (the re-check's finding). Sent: `resent` is set at once, and the answer is written as a
   * send's; an unknown answer is looked up again (waiting for Kalshi to catch up past it: `unknownAt`) with the resend spent, so the next "not
   * found" ends the order, unless Kalshi refused the create `order_already_exists` (`existsProved`: an open order holds the ID, and it is never
   * ended as not found).
   */
  async function resend(order: CommittedOrder): Promise<void> {
    const key = order.orderKey;
    const mine = turn.then(() =>
      stopped
        ? ({ refused: 'stopped' } as const)
        : // A stored immediate close is resent as one (step 9e-i): its request is a close's and its check 11 the slippage limit.
          // A resend carries `closingOnly` from this run's memory (step 9e-iii): the store doesn't keep it, and the lookup resends only orders
          // whose send began this run, so a resent put-back is judged on the fresh position read as a closing-only order, never as a plain resting one.
          // Post-only likewise (fluffyfiesta's decision 15 cut 4): without it only when this run's memory holds the order as sent so; a flag not known is post-only.
          checkAndCommit(
            {
              ticker: order.ticker,
              bookSide: order.bookSide,
              yesPrice: order.yesPrice,
              count: order.count,
              close: order.immediateClose === true,
              closingOnly: closingOnlyKeys.has(key),
              postOnly: !notPostOnlyKeys.has(key),
            },
            order,
          ),
    );
    turn = mine.catch(() => undefined);
    let checked: Awaited<ReturnType<typeof checkAndCommit>>;
    try {
      checked = await mine;
    } catch {
      checked = { refused: 'store-failed' };
    }
    if (!('request' in checked)) {
      // A refusal names its own word. The only other answer, `fund`, can't come for a resend (funding is for a new resting order only); were it
      // to, it is refused as `place` refuses a second move, the gateway's own stops first.
      const reason: GatewayRefusal = 'refused' in checked ? checked.refused : fundingRefusalReason('funding-short');
      log(
        now() - order.committedAtMs <= RESEND_WITHIN_MS
          ? `gateway: a resend was refused (${reason}); it is tried again while the order is fresh`
          : `gateway: a resend was refused (${reason}); the order is looked up once more before it is ended`,
      );
      throw new Error('resend refused');
    }
    // The checks took time: the tracker again, then the window again, before anything is sent. Either hands the order back to the lookup.
    let held: boolean;
    try {
      held = trackerHolds(key);
    } catch {
      held = true;
    }
    if (held) {
      log('gateway: a resend was held back (the tracker holds a step for the order); it is looked up again');
      throw new Error('resend held');
    }
    if (now() - order.committedAtMs > RESEND_WITHIN_MS) {
      log('gateway: a resend went past its minute during its checks; the order is looked up once more before it is ended');
      throw new Error('resend window passed');
    }
    resent.add(key);
    let result: PlaceResult;
    try {
      result = await send(checked.request, checked.groupId, checked.exchangeIndex, checked.kind, true);
    } catch {
      // The create may have gone: never "refused" after a send began.
      log('gateway: an order was sent and its outcome is unknown; it is looked up before any resend');
      sendFinished.add(key);
      unknownOutcome(key);
      result = { kind: 'unknown', orderKey: key };
    }
    audit(() => {
      switch (result.kind) {
        case 'refused':
          return { kind: 'intent', ticker: order.ticker, orderKey: key, outcome: 'refused', code: rowCode(result.reason) };
        case 'placed':
          return { kind: 'intent', ticker: order.ticker, orderKey: key, outcome: 'placed', code: 'resend' };
        case 'not-placed':
          return { kind: 'intent', ticker: order.ticker, orderKey: key, outcome: 'not-placed', code: rowCode(result.code) };
        default:
          return { kind: 'intent', ticker: order.ticker, orderKey: key, outcome: 'unknown', ...(result.code === undefined ? {} : { code: rowCode(result.code) }) };
      }
    });
  }

  /** What the lookup is handed when the order client has no historical reads: every read fails, so it settles nothing. */
  const readFailed = async (): Promise<{ kind: 'failed'; code: 'unreadable' }> => ({ kind: 'failed', code: 'unreadable' });
  const lookupOrders = {
    getOrders: (q: Parameters<OrderClient['getOrders']>[0]): Promise<OrdersRead> => o.orders.getOrders(q),
    getHistoricalOrders: (q: Parameters<OrderClient['getHistoricalOrders']>[0]): Promise<OrdersRead> =>
      o.orders.getHistoricalOrders !== undefined && o.orders.historicalCutoff !== undefined ? o.orders.getHistoricalOrders(q) : readFailed(),
    historicalCutoff: (): Promise<CutoffRead> =>
      o.orders.getHistoricalOrders !== undefined && o.orders.historicalCutoff !== undefined ? o.orders.historicalCutoff() : readFailed(),
  };

  const timers = o.lookupTimers;
  const lookup = createOrderLookup({
    orders: lookupOrders,
    userDataTimestamp: () => o.portfolio.userDataTimestamp(),
    offsetMs: () => clockOffset(),
    ledger: { getOrder: (k) => o.ledger.getOrder(k), openOrders: () => o.ledger.openOrders() },
    // A tracker with no `holds` holds every order, so the lookup never acts (a throw is the lookup's to treat as held).
    holds: (k) => trackerHolds(k),
    committedThisRun: (k) => committedThisRun.has(k),
    abandoned: (k) => abandoned.has(k),
    notBefore: (k) => unknownAt.get(k),
    sendFinished: (k) => sendFinished.has(k),
    onFound: (order, found) => {
      record(stepsFromOrderRead(order.orderKey, found, now()));
      // A cancel can find a resting order before the store's step lands.
      if (found.status === 'resting') sent.set(order.orderKey, { orderId: found.orderId, ticker: order.ticker });
    },
    onNeverSent: (order) => {
      record([{ orderKey: order.orderKey, kind: 'refused', atMs: now(), code: 'not-sent' }]);
      log('gateway: an order committed but never sent is ended');
    },
    onAbsent: async (order) => {
      const key = order.orderKey;
      // An open order holds the ID: not found on Kalshi's lists means they lag, so the order is kept and looked up again.
      if (existsProved.has(key)) {
        // Said once an order: the lookup tries again every 10 s, and says itself, at most once a minute, what it still waits for.
        if (!existsSaid.has(key)) {
          existsSaid.add(key);
          log('gateway: an order Kalshi said exists was not on its lists yet; it is looked up again');
        }
        throw new Error('order exists');
      }
      // A take is never resent (Kenning's decision 46): its press and price are stale, and a rebuilt order would be a resting one. It is ended as not placed.
      if (takeKeys.has(key)) {
        endNotFound(order);
        return;
      }
      if (sendBegan.has(key) && !resent.has(key) && order.state === 'unknown' && now() - order.committedAtMs <= RESEND_WITHIN_MS && !stopped) {
        await resend(order);
        return;
      }
      endNotFound(order);
    },
    log,
    now,
    ...(timers === undefined ? {} : { setTimer: (fn: () => void, ms: number): unknown => timers.setTimer(fn, ms), clearTimer: (h: unknown): void => timers.clearTimer(h) }),
  });

  return {
    place: async (raw) => {
      const result = await place(raw).catch(() => refuse('store-failed'));
      audit(() => {
        let ticker: string | undefined;
        try {
          ticker = readIntent(raw)?.ticker;
        } catch {
          ticker = undefined;
        }
        const t = ticker === undefined ? {} : { ticker };
        switch (result.kind) {
          case 'refused':
            return { kind: 'intent', ...t, outcome: 'refused', code: rowCode(result.reason) };
          case 'placed':
            return { kind: 'intent', ...t, orderKey: result.orderKey, outcome: 'placed' };
          case 'not-placed':
            return { kind: 'intent', ...t, orderKey: result.orderKey, outcome: 'not-placed', code: rowCode(result.code) };
          default:
            return { kind: 'intent', ...t, orderKey: result.orderKey, outcome: 'unknown', ...(result.code === undefined ? {} : { code: rowCode(result.code) }) };
        }
      });
      return result;
    },
    cancel: async (key) => {
      const known: { ticker?: string } = {};
      const result = await cancel(key, known).catch((): CancelResult => ({ kind: 'not-confirmed' }));
      audit(() => ({
        kind: 'cancel',
        // Only improvedbroccoli's own form of key (a lower-case UUID): the ledger refuses a row with any other, and a `kalshi:<orderId>` key is an ID the log must not hold.
        ...(typeof key === 'string' && LOWER_UUID.test(key) ? { orderKey: key } : {}),
        ...(known.ticker === undefined ? {} : { ticker: known.ticker }),
        outcome: result.kind === 'not-sent' ? 'refused' : result.kind,
        ...(result.kind === 'not-sent' ? { code: rowCode(result.reason) } : {}),
      }));
      return result;
    },
    amend: async (raw) => {
      const known: { ticker?: string; orderKey?: string } = {};
      const result = await amend(raw, known).catch((): AmendResult => ({ kind: 'refused', reason: 'store-failed' }));
      // One audit row, an intent's, with a move's own outcome words (`amended`, `amend-refused`, `not-amended`, `amend-unknown`), so the log tells
      // a move from a new order without a new kind of row.
      audit(() => ({
        kind: 'intent',
        ...(known.orderKey === undefined ? {} : { orderKey: known.orderKey }),
        ...(known.ticker === undefined ? {} : { ticker: known.ticker }),
        ...(result.kind === 'refused'
          ? { outcome: 'amend-refused', code: rowCode(result.reason) }
          : result.kind === 'amended'
            ? { outcome: 'amended' }
            : result.kind === 'not-amended'
              ? { outcome: 'not-amended', code: rowCode(result.code) }
              : { outcome: 'amend-unknown', ...(result.code === undefined ? {} : { code: rowCode(result.code) }) }),
      }));
      return result;
    },
    lookUpOpen: async () => {
      try {
        await lookup.scanOpen();
      } catch {
        // never rejects
      }
    },
    lookUp: (orderKey) => afterUnknown(orderKey),
    stop() {
      stopped = true;
      try {
        lookup.stop();
      } catch {
        // stopped either way
      }
    },
  };
}
