# The perps gateway (the perps phase's step 5d)

*History (decision 53, 2026-12-02). This describes the perps gateway, the closer, the margin group keeper, the start-up, the app's perps subaccount and the small perps ticket that improvedbroccoli built and cut on 2026-12-02 when it stopped placing orders (docs/decisions.md, decision 53; docs/plan.md, "The cut"). Nothing in it is in the code now, apart from the signed margin account reads (`kalshi/margin-account.ts`, kept for the chart's account overlays and called by nothing yet) and the margin private feed; the perp chart's public reads (`kalshi/margin-client.ts`, `perp-service.ts`, `perp-bars.ts`) were never part of it. It is kept as the record of what was built and checked.*

The perps gateway sends every perps order the app places: entries (a take or a resting post-only order) and adds, each with its
stop, and reduce-only closes (decision 34). Its rules are decisions 30 and 33 to 44; its limits are the pure functions of
`packages/core/src/perps/limits.ts` (step 5b); its order client is `packages/core/src/kalshi/orders-margin.ts` (step 4) and its reads
are `packages/core/src/kalshi/margin-account.ts` (step 5a). It is built in three parts (decision 44), each reviewed at xhigh,
mutation-tested and committed with the owner's approval; step 5e wires it into the core.

Units are the order client's: prices and dollars in $0.000001 units, counts in 0.01-contract units.

## 5d-1: an entry and its stop

`packages/core/src/perps/gateway.ts`: `createPerpsGateway(options)`, with no I/O of its own. Everything it reads or sends comes in
through its options, so the core (5e) hands it the margin order client, the reads, the shared stops and the margin feed's events.

**An entry, end to end** (`place(intent)`, one intent at a time: a second waits for the first's checks and send):
1. **The checks before any read,** each a refusal word: a stop of the gateway (`stopped`); the environment (a simulated run, or any
   environment but production, `simulated`); a trading key held for cancels only (`cancels-only`); a press of the kill switch under
   way (`stopping`); the shared error alarm (`error-alarm`, decision 44); the trading lock (`locked`: entries are refused, decision
   41); the app's margin order group (`no-order-group` without one, decisions 40 and 44); and for a resting entry the margin feed
   (`feed-not-live` unless it is live, decision 44).
2. **The reads, fresh,** each with a 5 s deadline (`reads-failed` if any fails or times out): the market and its book, every perps
   position and resting order (every app's and hand-placed), the market's taker fee rate, the day's loss (fills from a minute before
   the PC's local day, and the day's funding payments), and the settled margin funds. When the account holds a position in the
   intent's market (an add), its exit triggers too: an add goes only while the position's stop is `active` (`no-active-stop`), and a
   read with `skipped > 0` proves nothing (decision 39 and the order client's review).
3. **The limits:** `judgeEntry(intent, reads)` (decisions 30, 35, 36 and 42); its refusal word is the gateway's.
4. **The looks again, right before the send:** the stop, the press, the alarm, the lock and the key's limit, read again, since the
   reads took time.
5. **The create:** limit only, at the intent's price and count; a take `immediate_or_cancel`, a resting entry `good_till_canceled` and
   post-only with `cancel_order_on_pause` (decision 44); never reduce-only; `taker_at_cross` (decision 44); the app's margin group; and
   the order key, a new random UUID, as the client order ID. The create's own `mayStillSend` looks once more (the stop, the press, the
   alarm, the lock, the key's limit, the group still the one sent). It is sent once, never again.
6. **The outcome:** `placed` (Kalshi's order ID, and what filled and what rests), `not-placed` (Kalshi refused it, its code), or
   `unknown` (it may or may not be placed: the gateway looks it up by its client order ID before anything else). A refusal Kalshi gave,
   or an unknown outcome, counts once toward the shared error alarm.

**The stop at the first fill** (decision 33): an entry's first fill, from the create's answer, the margin feed (a fill or an order
update for its order ID or client order ID) or the 5 s read, makes the gateway:
- set the position's exit trigger once, to the intent's stop (a bracket's stop-loss and take-profit, or a trailing stop's distance);
  an add sets it again for the whole position;
- confirm it: the set's answer `active`, or else a read of the market's triggers (up to 3, 1 s apart) showing one `active` of that
  kind with `skipped` 0;
- confirm the position is on isolated margin: a positions read showing the market's position in an isolated subaccount (decision 38);
- if Kalshi refuses the stop, the reads can't confirm it, or the position isn't isolated, ask for a close at once
  (`closeAtOnce(ticker, why)`, 5d-2's), and say so in a fixed line; the position isn't isolated also sounds the alarm (the page's).

**A resting entry's watch** (decision 44): while it rests, the gateway reads it every 5 s (`getOrder`); its fills and its end come
from the feed or the read, whichever is first. When the margin feed drops, the gateway cancels its resting entries, and an entry
placed (or an unknown one found) still resting while the feed is down is cancelled as it is placed. A cancel's answer ends nothing by
itself: the order is read after it, so a fill the dropping feed missed still gets its stop, and an entry the read can't settle stays
watched.

**A run that throws** is refused (`failed`). The margin group is read again right before the send, and an entry with none then is
refused (`no-order-group`); the create's last look checks the group is still that one. A throw while the stop is being set asks for a
close at once.

**One stop per market, and later fills** (the owner's 85a and 86a, from the first review): every set in a market uses the stop of the
latest entry sent there, adopted right before its create (it was judged against the position and every resting entry). A later fill
of an entry re-checks the market's stop (one read) and sets it again unless it is active as sent; a fill that leaves the market's
position at 0 cancels the app's resting entries there (and one whose create is in flight, once it is placed), and the next fill there
sets the stop rather than re-checking it. A stop counts as confirmed only when a read shows it `active` with the kind and legs or trail
that were sent.

**Settling** (the reviews; the owner's 87a): no new entry while a stop is being set or re-checked, an entry of unknown outcome is being
looked up, or one found through the feed hasn't been read yet; nor, after a fill of the app's own in a market, until a positions read
shows that market's position at least as large as the app knows it is (the position its entry was judged on plus its fills, or the
feed's position after the fill), for at most 30 s or until the feed reports the position closed. Kalshi's reads lag its writes by a few
seconds, and an entry is judged only on Kalshi's own numbers. The app's own resting entries count in the resting read, matched by order
ID, even before Kalshi's read shows them (the resting read should give order IDs: one that doesn't counts the app's twice, the safe
side).

**The third review's rules:** the position the app knows in a market (`known`, signed) is the read its last entry there was judged on,
plus every fill of the app's own since (from any entry), or the feed's position after a fill in the app's own subaccount; the wait's
size is that. A fill in another subaccount (a hand position on cross) moves nothing, though a close there still marks the market and
cancels the app's resting entries. A system fill that leaves the app's position open (a stop's partial exit) sets the stop again; so
does an app entry's later fill on another kind of subaccount than isolated, so the isolated-margin check sees it. When the feed drops,
every market's next fill sets its stop and reads its margin anew. An order Kalshi answers "not found" is looked for by its client order
ID among the market's orders, and one neither read finds for 12 watches in a row is no longer counted.

**Also:** an add goes only while the position has a real stop (an active trailing stop, or a bracket with a stop-loss leg); an app
entry's feed fill naming its subaccount's kind confirms isolated margin, or not, as a read would; an entry of unknown outcome found late
(after its market's position closed, or after its lookups gave up) is cancelled or watched, counted and protected as any other.

**What it never does:** send anything but the entry's create and its trigger set (the closes are 5d-2's), place an order of a market
outside decision 30's two, or keep anything on disk (no perps ledger before step 7: the entries and their stops are in memory).

**Lines** are fixed phrases with counts only: never an order ID, a client order ID, a price or a count.

## 5d-2: the closes

`packages/core/src/perps/closer.ts`: `createPerpsCloser(options)`, with no I/O of its own, as the entry part. It closes the app's own
position in a market: at once when the entry part asks (a stop Kalshi refused, one never confirmed, a position not on isolated margin:
decisions 33 and 38), or at the owner's Close. Its rules are decisions 37, 41, 44 and 45.

- **One close per market at a time;** a second ask joins it, and while it runs the entry part refuses new entries there (`closing`).
- **First, the resting entries** (decision 37): the entry part cancels the app's resting entries in the market and reads them back
  (`cancelEntriesIn`); an entry in flight is cancelled once it is placed.
- **Each try** reads the market and the positions fresh. The app's own position (decision 45) is the one in the subaccount the feed named
  on the app's entry fills (`subaccountOf`), else the isolated ones, and those on cross too when decision 38 asked for the close; a hand
  position is never closed. None left: the close is done. Otherwise one order: reduce-only, immediate-or-cancel, `maker`, no margin
  group and no `subaccount`, at up to 1% through the best opposite price (`closeLimitPrice`), for the position's size but never more
  than what the close's own fills haven't covered. Only a simulated run, another environment, a key held for cancels only and the
  closer's own stop hold it back (decision 45): not a press, the lock or the alarm.
- **A read lags** (the owner's 93a): the entry part's known position is the current one, and the close's own fills move it (each close
  order is noted with the entry part, and its fills count once, from the feed or the answer). While it knows of a position, for up to 30
  seconds from the close's start, the close isn't done whatever the read shows: a read showing none is waited out, a second apart, and
  one showing a position the close's fills already cover is closed for what the app knows is left. The known position counts only the
  app's own positions (the named subaccount's, else the isolated ones).
- **What doesn't fill** is tried again on a fresh book (3 tries, half a second apart); after the third, the owner is alerted once ("A close
  isn't filling: improvedbroccoli keeps trying") and the close goes on every 5 seconds while the position stands (decision 45). A pass
  that only waits out a lagging read isn't a try (the owner's 94a). A refusal Kalshi gave, or an unknown outcome, counts toward the
  shared error alarm.
- **After a stop that failed,** one positions read that finds the position on cross raises the alert and widens the close to it
  (decision 38); the isolated-margin check looks only at the app's named subaccount once the feed has named it.

## 5d-3: the start and the margin group

**The margin order group** (decision 40; the owner's 78a and 83a): `packages/core/src/perps/margin-group-keeper.ts`. One group for both
perps markets, at 100 contracts per 15 s (`MARGIN_GROUP_LIMIT`, 0.01-contract units: 10,000). Main holds its ID in its order groups file,
marked as the margin group, and hands it to the core in `init` (`marginGroup`).
- **At start,** a held group is read once (`getGroup`): found, it is used; Kalshi's "not found" makes a new one, reported with the old
  one in `replaces`; a read that fails leaves it in use (an order refused for its group still tells). With none held, one is made
  (`createGroup`), reported to main (`margin-group`), and repeated every 30 s until main answers `margin-group-saved`; a make Kalshi refuses,
  or whose outcome is unknown, is tried again (30 s, doubling to 10 minutes); one refused locally (no trading key, a simulated run) waits
  for the keys to change.
- **The group entries carry** (`groupId()`) is the one main has saved and the margin feed hasn't reported triggered; while triggered
  (until the feed's `reset`) entries carry none, so the entry part refuses them (`no-order-group`). The feed's `deleted` makes a new one.
  Triggering and resetting it at a press, and a trip of its own running a press, are the kill switch's (step 6).

**At start** (decision 39): `packages/core/src/perps/start-up.ts` cancels the app's resting entries left from an earlier run: the resting
orders in both perps markets that carry a margin group of the app's (78a), every page, retried until a round finds none of them resting
and every cancel is confirmed; a cancel's "not found" proves nothing alone (the order client's rule), so the next round's read decides.
The app's groups are init's held one and the keeper's current one, which differ when the
keeper replaced a group Kalshi no longer has: the old group's resting orders are still the app's. A hand-placed order, with no group or
another, is never cancelled. Until then the entry part refuses entries (`starting`). A position with no stop already blocks
entries: an add needs the position's real stop active, and one position at a time refuses an entry in the other market.

**Main** (83a): the order groups file is version 2, `{"version":2,"groups":[...],"marginGroup":"<id>"}` (version 1 reads with none); the
holder keeps the margin group as it keeps the event ones (memory at once, then the file, retried), and `order-group-reports.ts` saves a
`margin-group` report and answers `margin-group-saved`. A repeat of the group already saved is answered at once, with no write, so it
never hides the group from `init`. A report that replaces a saved group it doesn't name is saved, with a line: the core may have lost a
group its entries carried. The core's handling of these messages, and the wiring of the gateway, the closer, the keeper and the start-up
into the core, are step 5e.

**For 5e and step 6** (from 5d-3's review):
- **An order groups file main can't read at start** (the owner's 96a): `init` says the margin group is unknown, the keeper makes none,
  and entries are refused, until main reads the file and tells the core the group it holds, or none. So no second group is made while
  the first may still have resting entries (as built in 5d-3, the core would make one, and main, reading the file late, would keep it and
  drop the old one: the start-up would miss the old group's entries, and step 6's press would trigger only the new one).
- **5e passes `startedUp`** to the gateway: left out, it counts as done. 5e runs the start-up once per app start, not again at a key
  change (a second run would cancel the run's own resting entries, which carry the same group), and never in a simulated run.
- **The start-up rests on Kalshi's margin order list carrying `order_group_id`:** were it missing, every order of the app's would read as
  hand-placed, and the first round would be done with nothing cancelled. Decision 32's minimum-quantity check confirms it.
- **A read or cancel that never answers** leaves the start-up's round waiting, so entries stay refused (`starting`) until a restart. The
  order client's own timeouts end each call today; 5e adds no call without one.
- **Step 6: a missed feed `reset`** leaves the keeper's group held back (entries refused, `no-order-group`) for the rest of the run, since
  a read can't tell a tripped group from a reset one. The press's confirmed reset of the margin group must clear it (an `onReset`, say).
- **Known and accepted:** a margin group held only in a leftover temp file counts as saved at load, as the event groups do; the next
  write folds it into the file.

## 5e-1: the reads and the shared alarm

**The reads** (decision 46): `packages/core/src/perps/reads.ts` builds what the gateway and the closes read, from the margin market reads,
the signed margin account reads and the margin order list. Every read rejects rather than resolve to a value it can't vouch for (no read
key, a source that fails or answers something unreadable, a list that isn't whole), and the gateway then refuses the entry.
- **An entry's market** is active only when the market says `active`, it has no halt, its schedule (if any) is open, and the margin
  exchange is up and trading. Its mark is the liquidation mark; its best prices are the book's first levels, each with a size.
- **A close's market** (`closeMarket`, `closerReadsOf`; decision 45's 90a) needs only the tick size and the book: a missing mark, minimum
  quantity or exchange status never blocks a close. It still rejects another market's read or a bad tick size.
- **The resting orders** are every page of the account's resting margin orders, every market, with no subaccount named; **the day's
  loss** reads the fills from a minute before the PC's local day and the funding of every UTC date the day touches. Whether the
  list, the positions, the fills and the funding take in the isolated subaccounts (64 to 4095) with no subaccount named is unverified;
  decision 32's minimum-quantity check settles it.

**The shared alarm** (decision 44's 82a): `createSharedErrorAlarm` (`gateway/error-alarm.ts`) is the one alarm the core hands to both
gateways and the closes. It says its own on and off lines, once each, whichever side turns it on; the event gateway takes it as its
`alarm` option and says none of its own for it. An alarm answering anything but a plain false counts as on.

## 5e-2: the perps side in the core

**The side** (decision 46): `packages/core/src/perps/side.ts` builds the gateway, the closes, the margin group keeper and the start-up
from one set of options, links them, and gives the core one object to route to. It is built only in a production run that isn't
simulated.
- **Takes only, until step 6** (decision 46's 100a): an entry whose `take` isn't exactly true is refused (`takes-only`) before the gateway
  sees it.
- **The start-up runs once,** at the first moment the held group is known (init's, or the one main read late, 96a) and the trading key
  may place orders; its groups are the held one and the keeper's current one.
- **The margin feed's** fills and order updates go to the gateway, its group updates to the keeper, and each change of its state to the
  gateway as whether the feed is live.

**The core** (`core-control.ts`): in a real run it builds the margin order client (Kalshi's production address, the trading and read
keys, a writer at the perps write budget, 200 tokens a second, and its own read budget of 100), the perps reads and the side; main's
`margin-group-saved` and `margin-group-known` reach the side, and so does a key change; shutdown stops the side before the margin feed.
One error alarm serves both gateways (5e-1). Nothing of the perps side is built in a simulated run, and no order reaches the side yet:
the ticket's messages are 5e-3. The perps REST client signs with Kalshi's measured time, as the margin order client and the margin feed
do; the margin order client's exchanges are neither measured for the clock nor kept by the raw recorder before step 7's perps ledger.
- **What a production start now does on Kalshi:** with the trading key held, the keeper makes the app's margin group once (one group
  create, 10 write tokens, no money) and checks it at each later start; the start-up reads the resting margin orders and cancels those
  carrying the app's group (none, with takes only). Nothing else is sent until 5e-3's ticket places an order. The owner's 103a: no
  production check of its own; 5e-3's run sheet lists the log lines that show it.

**Main** (the owner's 96a): while main hasn't read its order groups file, or a margin group's save is in flight or waiting for its
retry, `init` says the margin group is unknown (`marginGroupUnknown`); main tells that core once it knows (`margin-group-known`), and the
keeper makes nothing and checks nothing until then (`apps/desktop/src/margin-group-known.ts`, `order-groups-holder.ts`'s
`marginGroupKnown`).

**Known and accepted:** an order groups file main reads as damaged counts as read (what main holds is known), so a margin group it held
is lost: the core makes a new one, and the old group's resting entries would be missed. Waiting can't recover it (the group isn't in the
file), and with takes only until step 6 nothing of the app's rests.

**Before step 6 lifts takes only:** the gateway's `feedLive` is the margin feed's `isLive()` alone, which can stay true for about 35 s
of a silently lost connection; the event gateway also checks how long the feed has been silent. A resting entry's first fill rests on
the feed (decision 44's 81a), so step 6 adds that silence check.

**Known, for 5e-3 and later:** a close's ticker isn't checked by the side (the closer answers `closed` for one that isn't text): the
ticket's handler checks it against the perps markets. With no group held at start, the start-up's first rounds find no usable group until
main saves the keeper's new one, and rounds wait up to 30 s apart, so entries can stay refused (`starting`) up to about 30 s after
the save.

## 5e-3: the small perps ticket

**The route** (decision 46, 99a and 100a): the page's `ticket-perps-take`, `ticket-perps-close` and `ticket-perps-position` reach the
side through the data channel (`runPerpsTicket`), checked once where they enter the core (`parseUiMessage`; decision 48). A market other
than `KXBTCPERP` and `KXETHPERP` is refused before the side; a take always goes as a take (`take: true`) with its stop-loss as a bracket
with no take-profit. The take and the Close count toward the ticket's order pool and are never cancelled; the positions read runs
outside it, one at a time per page (a second while one runs is answered `busy`), so a hung read can't block a take or a Close. The side's
alerts (decisions 38 and 45) reach the page as a `perps-alert` push and raise an interrupting alert.

**The order client's refusal lines** (the owner's 114a): a refusal names Kalshi's own code beside the one the client maps when it is a
plain word the client doesn't know, and says when Kalshi's code isn't a plain word or the body has none, in fixed phrases (never the
code's text, a message, an ID or a value). Decision 32's first take was refused with a 400 whose code the client didn't map
([perps-checks.md](perps-checks.md), "Check 5e-3").

**Known:** the ticket shows on every perp tab; an alert isn't sent again to a page that attaches later; the page's positions read runs
at the order priority on the perps read budget; the perp tab's market read logs a warning every 5 s for a field Kalshi now sends in a
form the parser doesn't take (`volume_notional_value_dollars`), which is log noise only.

## 5f-1: the app's perps subaccount

**Decisions 49 and 50.** An API order opens a cross position in the account it names; the app's perps trade in a numbered perps
subaccount of its own (1 to 63), whose cash bounds what a position can lose.
- **Making it** (117a): the key panel's "Perps subaccount" part takes a one-off full-access key (the money key keeps its narrow scopes).
  `packages/kalshi-keys/src/perps-subaccount.ts` checks the key holds `read` and `write`, makes one subaccount (`POST
  /portfolio/margin/subaccounts`, sent once), saves its number in its own file (`perps.json`, 125a) before deleting the one-off key,
  and main hands the number to the core in the `keys` message (`perpsSubaccount`). An unclear answer may have made one; it holds no
  cash (cash only reaches the recorded number), so trying again is safe, at the cost of one of the 63 numbers.
- **Funding it** (118a): the Account tab's "Perps subaccount" section shows its balance and the perps primary's, and moves cash in and
  out only at the owner's command (`packages/core/src/perps/subaccount-transfer.ts`, `POST /portfolio/margin/subaccounts/transfer`,
  the money key): each move sent once and never resent; a move in capped so the subaccount holds at most $100, refused while it holds
  a position, and guarded against a lagging read by a floor of what the process can vouch for (126a). Predictions to Investments stays
  by hand on Kalshi's site.
- **The limits** (121a): `perps/reads.ts` reads the app's subaccount only (positions, resting orders, the day's fills and funding, its
  equity as the settled funds), and refuses every entry while there is none.
- **Next, 5f-2:** the gateway, the closer, the margin group keeper and the start-up on the subaccount, with Kalshi's cross stop.

## 5f-2: on the app's subaccount

**Decisions 49 and 50 (119a, 120a, 122a).** Every perps order, stop, group and cancel the app sends names its subaccount; with none,
nothing of the app's goes.
- **The stop** (119a) is Kalshi's cross exit trigger on the whole position, a bracket, set at the first fill in the app's subaccount
  (`PUT /margin/cross/positions/{ticker}/exit_trigger?subaccount=N`, `kalshi/orders-margin.ts` `setCrossExitTrigger`; read with
  `getCrossExitTriggers`). Leaving out `count` covers the whole position, so an add needs no new size, only the set again. A trailing
  stop is refused before the reads (`trailing-stop`) until step 8. A stop anchored to the entry order comes back with resting entries
  in step 6.
- **Decision 38's replacement** (120a): after the stop is active, the position must be in the app's subaccount: the feed's fill naming
  it, or a positions read of the subaccount showing it, up to `CONFIRM_TRIES` reads. A fill the feed names in another subaccount sets
  no stop; that, or no read confirming it, raises the page's alert (`outside-subaccount`) and asks the closer for a close at once.
- **The gateway** (`perps/gateway.ts`): an entry is refused while there is no subaccount (`no-subaccount`), holds the one it was judged
  in through its create's last look, names it on its create, sets and reads the market's stop there, and names it on its cancels
  (Kalshi's cancel by order ID defaults to the primary). Its lookups by client order ID read every subaccount's orders, so an order is
  found wherever it landed.
- **The closer** (`perps/closer.ts`): a close names the subaccount it closes in. The app's own position is the one in its subaccount;
  a position in another subaccount is never the app's, except the one the feed named on the app's own fills when the gateway asks an
  `outside-subaccount` close: that one is closed there (0 to 63; the primary included), read from every subaccount's positions in the
  market (`perps/reads.ts` `marketPositions`), for at most what the app's own fills put there (the owner's 130a: the gateway's
  `outsideNetOf`, its entry fills there less its close orders' fills there), and only when that is on the position's side, so a hand
  position or fluffyfiesta's netted with it is never closed. With no subaccount of the app's, a close is refused (`no-subaccount`), apart from that
  outside close.
- **The margin group** (122a; `perps/margin-group-keeper.ts`): made and checked in the app's subaccount. Kalshi's group read names no
  owning subaccount, so a held group made in the primary is replaced when the read in the subaccount answers not found; the old one is
  left empty. No group is carried while there is no subaccount, and a key change that brings another subaccount replaces it. If that
  first read fails, the old group stays in use for the run (5d-3's rule), so decision 32's check confirms the replacement's log line on
  its first start (the owner's 131a).
- **The start-up** (`perps/start-up.ts`): reads and cancels the app's resting orders in its subaccount; with none, it waits.
- **The isolated exit-trigger calls are gone** (129a): the order client keeps only the cross ones.
- **The ticket's positions** (121a): every subaccount's positions in the market (`marketPositions`), as its note says; Close acts only
  on the app's own.
- **The reviews** (three fresh reviews at `xhigh`, 2026-12-01): no blocking finding. Fixed as recommended:
  - the closer keeps the outside subaccount on the close once named, since the gateway's answer can change mid-close;
  - the keeper replaces a group made in a subaccount the keys changed while it was made;
  - the gateway's subaccount confirm takes the feed's word that comes during its reads (a take's fill reaches the create's answer first,
    and lagging reads would otherwise close a protected position), and compares a fill's subaccount with the market's.

  Left as notes, each needing Kalshi to put a subaccount-named order elsewhere (decision 32's check shows whether it does): the outside
  cap fixed at a close's first sight misses an outside fill that comes after it; the outside net shrinks only by the feed's close fills;
  after an outside fill the gateway's known position is that subaccount's (its own subaccount stays the app's, after the mutation run
  found the review's suggestion untested and it was taken); a take sent with the feed down that
  lands outside isn't found; a close keeps the first outside subaccount it is told, so an app fill landing in a second one while it runs
  isn't closed by it. Also: a hand position netted with the app's outside fills makes the close wait out `LAG_MAX_MS` (nothing
  more is sent); with no subaccount a close ends before cancelling the resting entries, as a run that can't trade does.
- **For step 6:** triggering and resetting the margin group at a press must name the app's subaccount (the group lives there).

## 5f-3: after check 5f-2 (decision 51)

Check 5f-2 saw Kalshi refuse the cross stop sent at the fill and take the same request 0.1 s later ([perps-checks.md](perps-checks.md),
"Check 5f-2"). Decision 51's changes:
- **The gateway** (`perps/gateway.ts`): a stop Kalshi refuses is sent again, the same request in the same subaccount, `STOP_SET_GAP_MS`
  (250 ms) apart, up to `STOP_SET_TRIES` (5) in all, each refusal but the last logging `Kalshi refused the stop; it is sent again`;
  only when every try is refused does the close at once come (`stop-refused`), and the shared error alarm is told once then. The order
  client's own refusal (status 0) and an unknown outcome aren't sent again. A stop of the gateway during the gap ends it with nothing
  more sent. This replaces decision 33's "a refused stop closes at once" for Kalshi's refusals only, except the three a resend can't
  clear (138a: `stop_loss_already_breached`, `take_profit_already_breached`, `stop_loss_past_liquidation`), which close at once on the
  first.
- **The reviews** (two fresh reviews at `xhigh`, 2026-12-02): no blocking finding. Fixed as recommended: a stop Kalshi calls `unknown`
  makes the closer's line "could not be read", not "none left"; tests for a close stopped, and for one that ends closed after `stop()`
  (no read armed); stale comments. The gateway's should-fix went to the owner (138a, above). Notes: a throttled set (429) is retried
  too, as 134a says, and each 429 halves the perps writer's rate, so five could slow the close at once by about a second; a quit during
  the tries leaves the position with no stop and no close, as a quit during any of the stop's waits did before (140a, step 6).
- **The order client** (`kalshi/orders-margin.ts`): a refusal's line names Kalshi's code also when it is letters, digits, spaces and
  `_-.:`, up to 80 characters, lower-cased (135a). What the refusal maps to is unchanged.
- **The closer** (`perps/closer.ts`): `FLAT_STOP_READ_MS` (3 s) after a close ends `closed`, one read of the market's cross stops in the
  app's subaccount, and one line: `a stop is still set on the flat position` (one `active` or `pending_on_entry`), `no stop is left on
  the flat position`, or `the stops on the flat position could not be read` (failed, unanswered within `READ_DEADLINE_MS`, or a trigger
  unread with none active); while the entry part knows of a position in the market, `the entry part knows of a position in the market;
  its stops are not read`. The read holds up nothing: the close has ended, and a new entry may go meanwhile. A close that ends otherwise
  reads none.
- **The market read** (`kalshi/margin-parse.ts`, 137a): the lifetime notional is no longer read.

## 6-1: the margin group at a press (decision 52's 142a)

- **Main** (`apps/desktop`): the kill switch's group list and the start reset's are `kill-switch-groups.ts`'s `groupsToCall`: the event
  groups main holds and, last, the margin group main holds, while main knows the app's perps subaccount (the key service's
  `perpsSubaccountNow()`: the number read now, else the last one read in the run) or the key service isn't built or hasn't finished its
  first read (its calls then retry until it has). With no subaccount recorded the margin
  group isn't called: the core gets no subaccount and refuses every perps entry, so no order carries it, and a call that couldn't name the
  subaccount would hold the press for good. `order-group-calls.ts` sends the margin group's ID to the key service's `marginGroupCall`
  (no exchange index), which signs `PUT /margin/order_groups/{id}/trigger` or `/reset` with `?subaccount=<n>` and the trading key; a 404
  with Kalshi's `not_found` (seen for a margin group read in another subaccount at check 5f-2's start) or `order_group_not_found`
  confirms, any other 404 retries. The event call is unchanged (only `order_group_not_found` confirms); both now share one signed `PUT`.
- **The core** (`perps/margin-group-keeper.ts`): the margin feed's `triggered` for the group while no press is under way is a trip:
  the group is held back from entries and main is told (`order-group-tripped`, through the side's `tripped` and the core), again every
  `REPORT_AGAIN_MS` until a press is under way. While a press is under way a `triggered` is main's own trigger and no trip. A press's end
  (stopping turning false; main resets the groups before it ends a press) ends the trip and the hold, so a missed feed `reset` can't hold
  entries back for the rest of the run. Only a press's end ends a trip, as the event keeper's: a feed `reset` or the group gone ends the
  hold, not the trip, so a trip told is always followed by a press.
- **The reviews** (two fresh reviews at `xhigh`, 2026-12-02): no blocking finding. Fixed as recommended: a press at launch, before the
  key service's first read, lists the margin group (its call retries until the read gives the number) instead of leaving it untriggered;
  a later read of `perps.json` that fails keeps the run's last number for the kill switch (the number can't change within a run); only a
  press's end ends a trip; no guard for a stopping view that throws (decision 48); the keeper's header. Notes:
  - **The margin route's `not_found`** confirms a trigger or reset on the strength of a group read's answer (check 5f-2's start); what
    a margin trigger or reset answers for a group Kalshi doesn't have is unverified, and production once answered `not_found` for event
    groups read within 50 ms of their create. A false confirm leaves the group's resting orders to the core's sweep at a press (143a,
    6-2). Refusing `not_found` instead could hold a press for good.
  - **For 6-2:** the hold can end while the group is still triggered on Kalshi (a press that skipped the margin group, or a trigger left
    in flight by a press that started over), and the margin keeper has no order-refusal trip as the event keeper has, so entries are
    refused until the next press or start; and a margin group that tripped while the app was closed is reset at the start with no
    `while-closed` press, where an event group's would run one.
  - **Known:** with no key service or no trading key, a press holding only the margin group waits at its triggers for the run (the
    event groups already do); a margin feed slower than a whole press would read that press's own trigger as a trip and run one more
    press (as the event keeper would): step 6's check watches for back-to-back trip presses in the `[main]` lines.
- **Not done here** (6-2): the core's sweep of the app's resting perps orders at a press, the stop's check after a press, and the rest.

## 6-2a: the press and the start (decision 52's 143a, 144a and 150a; decision 51's 140a)

- **The perps sweep at a press** (143a): the side's `pressSweep` runs the start-up's rounds (`perps/start-up.ts`) afresh for each press,
  with `label` 'perps press sweep', `priority` 'kill' and `noneIsDone` (with no subaccount or no group nothing of the app's can rest,
  so it is done at once). It looks for init's held group and the keeper's `currentGroup()`, the current group triggered or not
  (`groupId()` is undefined while the press's own trigger holds it back). A press that starts over stops the earlier sweep (its `onDone`
  never comes); a press's end stops it. The core asks for it at each `kill` and answers main `kill-swept` only once the event sweep and
  the perps sweep have both ended for the newest `kill`, once; a perps sweep begun for an earlier `kill` counts for nothing. With no
  perps side (a simulated run, or none built) the perps part is done at once.
- **The stops after a press** (144a and 154a): when the press ends (stopping turning false), the side reads Kalshi's positions in the
  app's subaccount; the gateway's `afterPress` reads the stop of each open one it holds a stop for, and sets it again unless it is active
  as sent (`the market's stop isn't active after a press; setting it again`); one that can't be set closes the position at once, as at a
  fill (decision 51's 134a's tries included). Each open one it holds no stop for (an earlier run's) gets the start's rule (`perps press
  check`): closed at once if Kalshi holds no stop on it. A read that fails is tried again (the rounds below) until whole or another
  press begins. A market Kalshi shows flat is never set, whatever the gateway remembers.
- **The start's bare positions** (140a and 153a; `perps/bare-positions.ts`): in its own rounds (`createBarePositionsRounds`: 1 s,
  doubling to 30 s, until whole), begun once the trading key is held, whatever the start-up's cancels wait on (main's file, the group,
  a cancel that doesn't confirm); the start is done (`startedUp`) only when the cancels and this are. Each open position in the app's
  subaccount in a perps market must have a stop by the gateway's own rule before an add: a cross trigger `active` that is trailing or has
  a stop-loss. One with none (only ended, `unknown` or `pending_on_entry` ones, or a take-profit alone) is closed at once
  (`stop-unconfirmed`), with a line. A read that fails, or one with a trigger it couldn't read and no stop, leaves it not done, so entries
  stay refused (`starting`).
- **An entry that ends with nothing filled** (155a) gives the market back the stop it had before it (86a adopts an entry's stop before
  the send), unless a later entry set another meanwhile. With none before (the market's first entry this run, an add on an earlier
  run's position included), the app holds no stop there again (157a): a press's end answers the market unheld, so the start's rule
  applies (Kalshi's stop left alone, or the position closed at once with none); a system fill sets nothing; a run already queued sets
  nothing (`the app holds no stop for the market; none is set`). An entry found filled after it gave its stop back (its lookups gave
  up, say) takes its own again, unless a later entry set another (158a); the market's first entry so gets its stop set at its late fill.
- **A refusal for the group's limit** (150a): the gateway passes the code of an entry Kalshi refused (`onRefused`, never the client's
  own refusal); the keeper takes `exceeded_order_group_contracts_limit` as the group triggered: held back, and outside a press a trip
  told to main, which runs a press.
- **The reviews** (two fresh reviews at `xhigh`, 2026-12-02): no blocking finding. Fixed as recommended: the start's check counts only
  the gateway's own kind of stop; the owner's 153a to 155a (above) from their should-fix findings. For 6-2b, before a resting entry can
  rest (156a): the press's sweep also cancels the entries the gateway knows resting and needs each settled, and isn't done before a
  read begun 2 s after the press (Kalshi's list can lag a new order); at the start, a round that cancelled an order isn't done, nor is the
  start before a stop check begun 5 s after the last cancel. Notes: a quit during a press doesn't wait for the perps sweep (the next
  start cancels and resets anyway; weighed in 6-2b); a refusal for a margin group the keeper has since replaced runs one needless press
  (fails safe); a perps sweep that never ends holds the whole press, event trading included, until a restart (143a's design; the run
  sheet watches for it).
- **The focused review of 153a to 155a** (fresh, at `xhigh`, 2026-12-02): its blocking finding and its should-fix went to the owner,
  157a and 158a (above). Fixed as recommended: a check after a press, or at the start, stopped while it reads closes nothing and asks
  nothing more; the gateway's comments. For 6-2b, both likelier once entries rest: a press's end that sets a stop while an add is in
  flight leaves Kalshi the add's stop if the add then fills nothing, while the gateway goes back to the earlier one (the next check
  sets it right); and after several unfilled entries in a row the stop given back can be another unfilled entry's. Notes: the stop
  given back is in memory only (Kalshi keeps whatever was set last until the next check); a press's end can read a market's stop more
  than once; a positions read that lags a fill can count a refused stop toward the error alarm once (the run sheet says so).
- **Not done here** (6-2b): the feed's silence check, resting entries, 156a, and the review's two points for 6-2b.
