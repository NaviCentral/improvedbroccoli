# The perps gateway (the perps phase's step 5d)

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
