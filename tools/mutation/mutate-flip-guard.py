"""Mutation checks for the never-flip guard after fills, a guarded path (it feeds the caps): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/gateway/flip-guard.ts (the whole module; test: flip-guard.test.ts) and the core's wiring of the guard in
packages/core/src/core-control.ts (where it is built, `feedFlipGuard`, the listener that feeds it, `stopFlipGuard` and its place in the shutdown; test:
core-control.test.ts, the block "the never-flip guard (step 9d-iii)"). The rules are the module's header, docs/positions.md ("As built (step 9d-iii)") and
KaDesk's D45 point 7. Lean entries (KaDesk\'s D44 point 2): decisions, limits, fail-closed branches, and the rules that keep data out of the logs.
Not entries: the core's wiring of the guard (the gateway's `portfolio` option, `lastFillMs: fillFloor`, the fill floor's raising, `stopGateway` in the
shutdown), since Kenning's decision 22 has no entries for wiring; the stopping state (decision 43: it replaced the latch) is mutate-core-kill.py's.
What the entries aim at:
- the limits: `FLIP_DEBOUNCE_MS`, `FLIP_CATCH_UP_TRIES`, `FLIP_RECHECK_MS`, `FLIP_READY_TRIES`, `FLIP_PAGES`, `FLIP_RETRIES` (12 rounds, then the market is
  dropped until the next fill: the bound, the count counted from the rounds and reset by a fresh fill or reconnect, a retry's own timer not fresh), the page size and
  the one-second step;
- which markets: an open order of improvedbroccoli's, on the trading account, in the four states, in the market (the event from that order); the debounce (a burst of
  fills is one check); one market at a time and a market queued once; the store that can't be read (the fill taken up again, a check retried);
- skipped while a press of the kill switch is under way (the `stopping` option; a look that throws counts as one), the catch-up (Kalshi's portfolio at the fill floor plus the margin, `>=`, a timestamp or a floor
  that fails or isn't finite never read as caught up, the 30 tries and the line once);
- the reads and what a failed one does (fail closed: no verdict of "fits", the round retried): the positions (a failure is not a flat market, a market listed
  twice or a position that isn't a whole number is no verdict), Kalshi's resting orders (the filters, the pages and their cursor, a failed or skipped page, an
  order a page repeats counted once, more than `FLIP_PAGES` pages) and the store's open orders;
- the count: the far side (the asks for a YES position, the bids for a NO one), the position's size, Kalshi's listed far-side orders at their remaining count,
  improvedbroccoli's orders in flight at their largest count (and not those the lists show, by order ID or client order ID), only the market's own orders, improvedbroccoli's own
  only, the trading account only; fits at exactly the size;
- the trading account (step 12b, KaDesk's decision 57): asked at each check; none valid (undefined, a throw, not an integer 0 to 63) checks nothing, a throw not taken as the
  primary account, the positions, Kalshi's resting orders, the store's improvedbroccoli-open-order filters and the fill's take-up all use it, not 0;
- the excess from improvedbroccoli's orders in flight alone (listed orders no larger than the position): nothing cancelled, the market checked again;
- what it cancels: only improvedbroccoli's own far-side resting orders (never one it didn't place), through the gateway's cancel and the store's own key, newest first by the
  store's commit time, one at a time, each one's remaining count off the total, until it fits; nothing placed in their place; a cancel not confirmed (or thrown)
  stopping the round and checked again; the line carrying a count, said only when one went through; still over with an order of improvedbroccoli's in flight, retried;
- the reconnect check: the reconciler waited for every second up to `FLIP_READY_TRIES` (the 60 s give-up), then the markets checked anyway; every market with an open
  order of improvedbroccoli's, its event from that order;
- the lines: fixed phrases, never a ticker, a key or an ID;
- stop: nothing starts, reads or cancels after it;
- the core's wiring: the guard built after the gateway and kept, what it is given (the shared portfolio reads, the order client, the ledger, the gateway's cancel,
  the fill floor with 0 before any fill, the account (the account keys', asked at each use), the `stopping` look that follows the core's stopping state, the reconciler's readiness, the log to main), a failure to build said in
  one fixed line and leaving the gateway standing; what the private feed feeds it (a fill, an order update with a fill, a stream start or a missed message on the
  fill or order channel, or on none); a throw never escaping; stopped in the shutdown, once, ahead of the gateway, the rest going on if it can't stop.

Not entries, on purpose (no test could see a difference, or each of two guards covers the other, or it is not a decision):
- `typeof ticker !== 'string' || ticker === ''` in `afterFill`, and the outer `try`/`catch` of `afterFill` and `recheckAll`: guards around code that can't throw;
- `read.kind !== 'ok'` and the `typeof read` checks in `restingOrders`: a failed read has no `orders` array (the `Array.isArray` check says the same), and a read
  that isn't an object throws into `pump`'s catch, a counted retry, the same result; `seen.has(read.cursor)` ends in the same `undefined` as the page limit;
- `!Array.isArray(open)` in `checkOnce`: iterating what isn't an array throws into `pump`'s catch, the same retry;
- the `far === undefined` branch for a flat market: the size is 0 and no order is on a far side, so the total is 0 and the check is done anyway;
- the `stopped` checks after the positions read, after the listed read and in `caughtUp`, `while (!stopped)` in `pump`, `queue.length = 0`, `after`'s two
  `stopped` checks, `say`'s, the timers cleared at `stop` and `stop`'s own `if (stopped) return`: each of them is covered by another (a read after stop ends in a
  `stopped` check further on, a timer's own callback checks `stopped`, the queue is emptied);
- the "placed elsewhere" line once until the market fits (`said`) and its clearing: how often a line repeats (KaDesk's decision 44's lean rule);
- `recheckAll`'s cancel of the wait it replaces, an `enqueue` that cancels a pending retry (and `retries.set`), and the `markets.has` de-duplication in the
  reconnect check: a second check or a second wait only queues a market the queue already holds, which does no harm;
- `ordersChecked() === true` and a reconciler that throws: the guard's own reads don't depend on it, the wait only ends sooner or later;
- the `handle === undefined` branches (a timer that can't be set) and the default timer's `unref`: the default timer cannot fail, and `unref` is a process detail;
- in the core: the `stopFlipGuard();` in `init`'s failed-init backstop (the gateway, and so the guard, is built by the last step of `init`, so none exists there), the
  `if (flipGuardStopped) return;` of `stopFlipGuard` (the shutdown runs the synchronous step once however often it is asked), and the `deps.createFlipGuard ??`
  test hook;
- in the core, the guard's `stopping: () => stoppingState?.isStopping() !== false` read as `=== true`: the guard is built only once the gateway is, which needs the
  stopping state (`startGateway` returns without it), and the state holds only booleans (`createStoppingState` turns anything else into true), so the two readings never differ.

Cut to the money path by Kenning's decision 22: 15 entries, one per rule that guards money; one more went for the 300-entry cap (2026-11-23): 'catchup: the check does not wait for Kalshi\'s portfolio'
(`if (!(await caughtUp()))` made false), subsumed by 'catchup: a timestamp read that fails counts as caught up': 14 entries.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
- the fill's own take-up retried when the store can't be read, a fill's check starting a fresh count, a market's rounds cleared when one ends done, the catch-up's
  tries cleared once it has caught up, a timestamp or a floor that is not finite, a position listed twice or not a whole number, a market not listed counting
  as flat (and not as a read that failed), the stopped checks before the cancels (after the store read and after each cancel), a cancel not confirmed ending the
  round (the next order not tried), the lower-case spelling of the store's key and of the listed client order IDs, the reconnect check's retried store read, a log
  that throws, a latch (now the stopping state, decision 43) that is "anything but a plain false", and the feed reaching the guard after the floor is raised: none had a test that told the difference
  when the entries were written. The day's run of 2026-11-20 found them, and each now has its test (flip-guard.test.ts, core-control.test.ts) and is caught.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
P = 'packages/core/src/gateway/flip-guard.ts'
T = 'packages/core/src/gateway/flip-guard.test.ts'
CC = 'packages/core/src/core-control.ts'
CCTS = ['packages/core/src/core-control.test.ts', 'packages/core/src/core-control-orders.test.ts', 'packages/core/src/core-control-gateway.test.ts', 'packages/core/src/core-control-sweep.test.ts']  # core-control.test.ts, split by area (decision 48)


def L(*lines):
    """The lines joined with a line break."""
    return NL.join(lines)


# ---- flip-guard.ts
OWN_FILTER = "      .filter((k) => typeof k.clientOrderId === 'string' && mine.has(k.clientOrderId.toLowerCase()))"
RESTING_CATCH = L("      } catch {", "        return undefined;", "      }", "      if (stopped) return undefined;")

# ---- core-control.ts
FEED_AFTER_FILL = "      if (e.kind === 'fill') guard.afterFill(e.fill.ticker);"

M = [
 ('account: a throw of the account is taken as the primary account', P, L("      account = o.account();", "    } catch {", "      account = undefined;"), L("      account = o.account();", "    } catch {", "      account = 0;"), [T]),
 ('catchup: a timestamp read that fails counts as caught up', P, L("      asOf = await o.portfolio.userDataTimestamp();", "    } catch {", "      return false;"), L("      asOf = await o.portfolio.userDataTimestamp();", "    } catch {", "      asOf = Number.MAX_SAFE_INTEGER;"), [T]),
 ('reads: a positions read that fails counts as a flat market', P, L("      position = positionOf(await o.portfolio.positions(eventTicker, account), ticker);", "    } catch {", "      position = undefined;"), L("      position = positionOf(await o.portfolio.positions(eventTicker, account), ticker);", "    } catch {", "      position = 0;"), [T]),
 ('reads: a resting-orders list that can\'t be read whole ends the check done, not retried', P, "    if (listed === undefined) return 'retry';", "    if (listed === undefined) return 'done';", [T]),
 ('pages: a page read that throws ends the list as it is', P, RESTING_CATCH, L("      } catch {", "        return out;", "      }", "      if (stopped) return undefined;"), [T]),
 ('total: the far side is the near one', P, "    const far = farSide(position);", "    const far = farSide(-position);", [T]),
 ('total: an order in flight counts at its commit count', P, "        inFlight += Math.max(c.count, c.largestCount);", "        inFlight += c.count;", [T]),
 ('total: a total equal to the position is over (`<` for `<=`)', P, "    if (total <= size) {", "    if (total < size) {", [T]),
 ('cancel: an order is cancelled that improvedbroccoli didn\'t place', P, OWN_FILTER, "      .filter((k) => typeof k.clientOrderId === 'string')", [T]),
 ('cancel: the cancel goes to Kalshi straight, past the gateway', P, "        result = await o.cancel(order.key);", "        result = await (o.orders as unknown as { cancel(k: string): Promise<CancelResult> }).cancel(order.key);", [T]),
 ('cancel: a cancel that throws counts as cancelled', P, "        result = { kind: 'not-confirmed' };", "        result = { kind: 'canceled' };", [T]),
 ('cancel: a cancel not confirmed is not checked again', P, "    if (unconfirmed) return 'retry';" + NL, "", [T]),
 ('cancel: still over with an order in flight is not checked again', P, "      if (inFlight > 0) return 'retry';" + NL, "", [T]),
 ('feed: a fill does not call afterFill', CC, FEED_AFTER_FILL, "      if (e.kind === 'fill') void 0;", [*CCTS]),
]

GROUPS = {
    'account': "the trading account (step 12b): none valid checks nothing, a throw not taken as an account, the reads and the store's filters name it",
    'catchup': "the catch-up: the portfolio at the fill floor plus the margin, a failed or non-finite timestamp or floor never caught up, the tries and the give-up",
    'reads': "the reads and a failed one: positions, Kalshi's resting orders and the store each fail closed (retried, no verdict), a stop during them",
    'pages': "Kalshi's resting orders: the filters, the cursor, a failed or skipped page, an order a page repeats, the page limit",
    'total': "the far-side total: the far side, the position's size, listed orders at their remaining count, improvedbroccoli's in flight at their largest, fits at the size, the excess from orders in flight alone",
    'cancel': "what it cancels: only improvedbroccoli's own far-side resting orders, through the gateway, newest first, one at a time, until it fits; a cancel not confirmed; the line; still over",
    'feed': "what the private feed feeds the guard: a fill, an order update with a fill, a stream start or a missed message on the fill or order channel; a throw never escapes",
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
