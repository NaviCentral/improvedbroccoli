"""Mutation checks for the core's order group keeper, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/order-group/group-keeper.ts (test: group-keeper.test.ts). The rules are the file's header and docs/stopping.md, "The order group,
Kalshi's backstop". What the entries aim at:
- the start: the newest held group is used and saved at once, with no make; an ID not of the group form is skipped (with its line); a `held` that is not a list
  counts as none (undefined without a line); a group is made when none is usable;
- the start's check of a held group: once; `not-found` with `order_group_not_found` or `not_found` (the trading account's, step 12b) replaces the group, other answers and a failed read leave it in use; a read
  refused for want of a read key waits for the next key change; never after a trip; a late answer after a replace, a stop or a trip changes nothing;
- one slot per exchange index (Kenning's decisions 6 and 39): a make names the slot's index (the limit update does too, kept by the same test); a not-found read replaces the group on every index (the start's check and an order's
  confirmation: the cut-over's production check of 2026-11-23 showed the read finds a group on index 2 and 3); a read that finds the group on another exchange index replaces it;
- the caps' lift (step 13b): a make while lifted is made at LIFTED_GROUP_LIMIT; `capsChanged` raises the held group's limit when lifted and lowers it when
  not (only exactly `true` is lifted); a failed raise or lowering is retried with a doubling wait until it succeeds, and
  the lift coming back, a key change, a replace and a stop end or hasten the wait; no update with no group, after a stop, while tripped or while a press
  is under way (`stopping`, decision 43; made when stopping turns false), a stopping state that can't be read counting as a press; an update that ends after its group was replaced resyncs the new group (and is not taken for the new group's); a held group read at
  the start whose limit is not exactly GROUP_LIMIT (below it, above it, one the read does not show, or a failed read) while the caps hold is set to it, raised
  or lowered, and a raise that fails is retried;
- a make: the limit in force (GROUP_LIMIT unless lifted); one at a time; the report repeated until main has saved the group; `onSaved` matching only the current, unsaved group;
- the retries: the first wait, the doubling, the cap, the reset after a success; a local refusal waits for the keys, with no timer;
- a key change during a retry wait (at once, the wait starting over) and during a make (once, not lost; a make that ends created has the new group checked);
- `orderGroupId()` only when saved and not tripped, and not after stop; `isTripped()` (step 9e-i) the trip flag alone, true from a trip until stopping turns
  false (the press's end) and not tied to the group being saved or present;
- a trip: the feed's `triggered` while no press is under way only (while stopping it is main's own trigger), and `exceeded_order_group_contracts_limit`
  likewise; `tripped()` (main is told to run a press) repeated until a press is under way; stopping turning false ends the trip (and only a trip);
- the group gone: the feed's `deleted`, `order_group_not_found`, the check; `replaces` with its duplicates and its cap, cleared on a save;
- the order-refusal window (KaDesk's decision 53 point 2): an order's `order_group_not_found` or `not_found` (one shared window) replaces the group at most once in `ORDER_REFUSAL_REPLACE_MIN_MS`;
  a refusal inside it keeps the group, with its fixed line; the first refusal never counts as inside; the window starts at a replace by an order, is
  not moved by a kept refusal, and is not started or capped by the feed's `deleted` or the start's check; the default clock is `Date.now`;
- the confirmation of an order's `not_found` (the orders client gives it for any unknown 404): inside the window it is kept with no read; otherwise one read of
  the group (the same `readGroup` as the start's check) decides: `not_found` or `order_group_not_found` replaces it and starts the window, a found group, a
  failed read and any other code keep it (a fixed line, no window started); no read while tripped or while another read runs; the answer of a read that a stop, a
  trip or a replace overtook is of no use; a check the read made skip runs after it; `order_group_not_found` replaces with no read;
- `stop()`: the flag, the three timers, the stopping listener; nothing happens after it;
- the throws: a log, a report, a tripped, a timer, a clear, a call, a read, the stopping state's `onChange` and its listener's removal never escape;
- no group ID in any log line;
- the default timers (never given by the tests).

Not entries, on purpose (no test could see a difference, or each of two guards covers the other):
- `makeTimer = clear(makeTimer);` in `keysChanged`: the `make()` it calls next clears the same timer before its first await, since at that point no
  make is in flight and no group is held (the step 8b-i run left it uncaught; moved here);
- `stopped ||` in checkHeld's first guard, alone: `keysChanged` returns when stopped before it can call it, and the start's call is before any stop. The two
  removed together are an entry ("check: a key change after stop runs the check");
- `if (stopped) return;` in `keysChanged`, alone: checkHeld's guard and make's own `stopped` check do the same (the two together are the entry above);
- `id === undefined ||` in checkHeld's guard: `checkNeeded` is set only at the start, with an ID, and `replace` clears it;
- `|| trip` in checkHeld's guard: `tripNow` clears `checkNeeded`, so the two are never both true (that clear is an entry);
- `id !== target` in the check's answer guard: only `replace` changes the ID, and it clears `checkNeeded`, which the same guard tests;
- `getGroup(target)` as `getGroup(id)`: `target` is `id` read the line before;
- `return;` after `void checkHeld()` in `keysChanged`: with a group, `making` is false and `make()` returns at once on `id !== undefined`; the `makeTimer`
  clear and the `makeDelay` reset it then reaches act on a timer that is not there and a delay already reset;
- `return;` after `keysChangedInMake = true;` in `keysChanged`: the clear, the reset and `make()` it then reaches are no-ops while a make runs (the reset is
  made again where the flag is used);
- `id !== undefined &&` in `orderGroupId()`: with no ID the function returns `id`, which is undefined;
- `|| id !== undefined` in make's check after its `await`: nothing sets `id` while a make is in flight (only the start, before any make, and a make);
- `made.kind === 'refused' &&` in the local-refusal test: only a refusal has a `status`;
- either one of the two `keysChangedInMake = false;` resets alone (at the start of a make, and where it created a group): each covers the other (the two
  together are an entry); the reset inside the "again at once" branch: the make it starts resets the flag on its first line;
- `makeTimer = clear(makeTimer);` at the start of `make`: a timer pending then is only a stale one, and `keysChanged` clears its own before it calls make;
- `replaced.length >= REPLACES_MAX` in place of `>`: at exactly the cap the slice keeps the same list;
- `saved = false;` and the `id === undefined` return in `replace`: `orderGroupId()` and every caller look at `id` too, and a created group sets `saved` itself;
- `reportTimer = clear(reportTimer);` in `replace` and the one at the start of `sendReport`, each alone: the other clears the timer (the two together are an
  entry);
- `tripTimer = clear(tripTimer);` at the start of `tellTripped`, and the one where stopping turns false: the timer fired, or stopping turning true cleared
  it already;
- the start's check capped by the window: the check can never follow an order-driven replace (that replace clears `checkNeeded` and the new group is never
  checked), so a cap there would change nothing the tests could see;
- `if (t !== undefined)` in `clear`: a clear of nothing is caught by the same try/catch (a real `clearTimeout(undefined)` does nothing).
- the limit update's `updateDelay = LIMIT_AGAIN_FIRST_MS` after a success: every call that can reach a later failure (a change, a key
  change, stopping turning false, the start's set) resets it first, so its removal changes nothing a test could see.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Cut to the money path by Kenning's decision 22: 18 entries, one per rule that guards money (Kenning's decision 39 added three, for the slot's index, and its amendment of 2026-11-23 made the not-found rule one for every index, two entries; it trimmed the feed's `triggered` read as `deleted`,
which the same test catches as `a triggered while no press is under way trips nothing`). Decision 43 put the core's stopping state (a press under way)
where the latch was: the entries that read the latch read `stopping` now.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'packages/core/src/order-group/group-keeper.ts'
T = 'packages/core/src/order-group/group-keeper.test.ts'


def ALL(old, new, n):
    """A change to every one of the `n` places `old` stands in (the passage must be found exactly `n` times)."""
    def f(text):
        if text.count(old) != n:
            raise ValueError(f'pattern found {text.count(old)} times, not {n}: {old[:60]!r}')
        return text.replace(old, new)
    return f


def L(*lines):
    """The lines joined with a line break (a last '' makes the passage end with one)."""
    return NL.join(lines)


GROUPS = {
    'start': 'the newest usable held group is used and saved at once; a group is made only when none is usable',
    'limits': "the caps' lift (step 13b): a make while lifted is at the lifted limit; capsChanged raises when lifted and lowers when not; a failed raise or lowering is retried with backoff; a stale update resyncs the new group; a held group not known to be at exactly 3 contracts is set to it at the start (raised or lowered); no update with no group, after stop, while tripped or while a press is under way (unreadable counts as one)",
    'make': 'GROUP_LIMIT, one make at a time, a created group reported and unsaved, the refusal lines, local refusals waiting for the keys',
    'id': 'orderGroupId() is the group only when saved, not tripped and not stopped',
    'index': "one slot per exchange index (Kenning's decision 39): a make names the slot's index; a not-found read replaces the group on every index; a read that finds the group on another index replaces it",
    'trip': "a trip: the feed's triggered while no press is under way, the limit refusal likewise, told again until a press is under way, ended by stopping turning false",
}

M = [
 ('start: no group is made when none is usable', R, L("  } else {", "    void make();", "  }", "  lastStatus = computeStatus();"), L("  } else {", "  }", "  lastStatus = computeStatus();"), [T]),
 ('make: the limit is not 3 contracts', R, "export const GROUP_LIMIT = 300;", "export const GROUP_LIMIT = 200;", [T]),
 ('limits: the lifted limit is 200 contracts', R, "export const LIFTED_GROUP_LIMIT = 10_000;", "export const LIFTED_GROUP_LIMIT = 20_000;", [T]),
 ('id: an unsaved group is given', R, "!stopped && id !== undefined && saved && !trip ? id : undefined", "!stopped && id !== undefined && !trip ? id : undefined", [T]),
 ('id: a tripped group is given', R, "!stopped && id !== undefined && saved && !trip ? id : undefined", "!stopped && id !== undefined && saved ? id : undefined", [T]),
 # step 9e-i: `isTripped()` is the trip flag alone (an immediate close needs no group, but a trip refuses it); set by a trip, cleared only by stopping turning false (the `trip:` entries)
 ('trip: a triggered while no press is under way trips nothing', R, "else tripNow('order group: the group tripped (the feed says triggered); main is told to run a press', 'live');", "else void 0;", [T]),
 ('trip: the limit code is another', R, "if (code === 'exceeded_order_group_contracts_limit') {", "if (code === 'exceeded_order_group_contracts') {", [T]),
 ('trip: a refusal while no press is under way is no trip', R, "if (!o.stopping.isStopping()) tripNow('order group: the group tripped (an order in it was refused: the group is triggered); main is told to run a press', 'live');", "if (o.stopping.isStopping()) tripNow('order group: the group tripped (an order in it was refused: the group is triggered); main is told to run a press', 'live');", [T]),
 ('trip: the trip is not told again', R, "    tripTimer = later(tellTripped, REPORT_AGAIN_MS);", "    tripTimer = undefined;", [T]),
 ('trip: main is not told', R, L("    tellTripped();", "  };", "", "  let unlisten"), L("  };", "", "  let unlisten"), [T]),
 ('limits: anything truthy is taken as lifted', R, "return o.capsLifted?.() === true;", "return Boolean(o.capsLifted?.());", [T]),
 ('limits: a throwing capsLifted is taken as lifted', R, L("      return o.capsLifted?.() === true;", "    } catch {", "      return false;"), L("      return o.capsLifted?.() === true;", "    } catch {", "      return true;"), [T]),
 ('limits: the update always asks for the lifted limit (the caps back never lower)', R, "o.orders.updateGroupLimit(group, target, o.exchangeIndex)", "o.orders.updateGroupLimit(group, LIFTED_GROUP_LIMIT, o.exchangeIndex)", [T]),
 ('limits: a stopping state that cannot be read is no press', R, L("      return o.stopping.isStopping();", "    } catch {", "      return true;"), L("      return o.stopping.isStopping();", "    } catch {", "      return false;"), [T]),
 # ---- one slot per exchange index (Kenning's decisions 6 and 39; test: group-keeper.test.ts)
 ('index: a make names index 0 whatever the slot\'s', R, "made = await o.orders.createGroup(limit, o.exchangeIndex);", "made = await o.orders.createGroup(limit, 0);", [T]),
 # the not-found rule is the same on every index: the start's check and an order's confirmation each replace on index 2 and 3 as on index 0 (the tests run index 0, 2 and 3)
 ('index: the start check replaces a not-found group only on index 0', R, "    } else if (read.kind === 'not-found') {", "    } else if (read.kind === 'not-found' && o.exchangeIndex === 0) {", [T]),
 ("index: an order's confirmed not_found replaces the group only on index 0", R, "if (read.kind === 'not-found' && (read.code === 'not_found'", "if (read.kind === 'not-found' && o.exchangeIndex === 0 && (read.code === 'not_found'", [T]),
 ('index: a read that finds the group on another index keeps it', R, "read.group.exchangeIndex !== o.exchangeIndex", "read.group.exchangeIndex === -1", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
