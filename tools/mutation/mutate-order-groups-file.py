"""Mutation checks for main's order groups file, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/order-groups-file.ts (test: order-groups-file.test.ts), the file of its own the order groups got from decision 43 (64a; docs/latch-removal.md,
"5c-2 as designed"), `order-groups-<environment>.json`: the IDs main triggers at a press and resets at every start, each with its exchange
index (Kenning's decision 39). A group lost from the file is neither triggered nor reset; a wrong index names the wrong shard. The rules are the file's header and docs/stopping.md. What the
entries aim at:
- a read that can't be trusted (the file or a leftover temporary file that can't be read) is `unreadable`, and an `unreadable` file is never written over: the change
  is refused, since the file may hold groups a write would lose;
- a `damaged` file is replaced by one holding only the change (and a leftover's groups);
- a leftover temporary file (a write done, its rename not) has its groups added to the file's, and one holding a group the file lacks is folded into the file before
  an `add` of that group answers true;
- at most `MAX_GROUPS` groups: an add past it is refused, and a leftover's extra groups past it are dropped (a file past it would read damaged, all its groups lost);
- `isExchangeIndex`: a whole number from 0 to 1000 and nothing else;
- a group never changes index: an add of an ID held on another index is refused, writing nothing;
- a change answers true only once saved (the temporary file written and renamed over the file); while an operation that timed out hasn't settled (a late rename could
  land over a later change), every change is refused, touching no file; changes run one at a time, in order.

Not entries, on purpose (lean, KaDesk's decision 44: decisions, limits and fail-closed branches only): the busy-file retries (EPERM, EBUSY, EACCES; a change that
fails answers false and the holder sends it again), the read's tries, the shape checks of `parseGroups` one by one (a shape it lets through is a file this build
never writes; the test's damaged cases pin them), the file names (pinned by the test, and a simulated run's own file guards no money), a refused ID's form, and the
`.catch(() => false)` guards around code that never rejects.

Cut to the money path by Kenning's decision 22: 13 entries, one or two per rule that guards money. New with decision 43; the latch file's store (latch.ts,
mutate-latch.py) held the groups before.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
F = 'apps/desktop/src/order-groups-file.ts'
T = 'apps/desktop/src/order-groups-file.test.ts'

INDEX = "typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_EXCHANGE_INDEX;"
REFUSE_UNREADABLE = "    if (current.notice === 'unreadable') return false;"

GROUPS = {
    'margin': "the margin group is kept by the groups' changes, and the file's wins over a leftover's",
    'unreadable': 'an unreadable file (or leftover) is never written over: the change is refused',
    'damaged': 'a damaged file is replaced by one holding only the change',
    'leftover': "a leftover temporary file's groups are added to the file's, and folded into it before an add of one of them answers true",
    'max': 'at most MAX_GROUPS: an add past it is refused, and a leftover past it is cut',
    'index': 'isExchangeIndex takes a whole number from 0 to 1000 only, and an ID held on another index is refused',
    'saved': 'true only once saved; no change while a timed-out operation is pending; changes one at a time',
}

M = [
 # ---- an unreadable file is never written over
 ('unreadable: a change writes over an unreadable file', F, REFUSE_UNREADABLE, "", [T]),
 ('unreadable: a leftover that cannot be read is taken as none', F, "    if (left.kind === 'error') return unreadable;" + NL, "", [T]),
 # ---- a damaged file is replaced
 ('damaged: a damaged file is never replaced (every change refused)', F, REFUSE_UNREADABLE,
  "    if (current.notice === 'unreadable' || current.notice === 'damaged') return false;", [T]),
 # ---- a leftover temporary file
 ("leftover: a leftover's groups are not added to the file's", F, "      if (parsed) saved = union(saved, parsed);", "      if (parsed) void union(saved, parsed);", [T]),
 ('leftover: an add held only in a leftover answers true with no write', F, "    if (next === 'same') return current.leftover ? write(current.saved) : true;",
  "    if (next === 'same') return true;", [T]),
 # ---- MAX_GROUPS
 ('max: an add past MAX_GROUPS is written', F, "    if (held.size >= MAX_GROUPS) return 'refused';", "    if (held.size > MAX_GROUPS) return 'refused';", [T]),
 ("max: a leftover's groups past MAX_GROUPS are kept", F, "    if (held.size >= MAX_GROUPS) break;" + NL, "", [T]),
 # ---- the exchange index
 ('index: a negative index is valid', F, INDEX, "typeof n === 'number' && Number.isSafeInteger(n) && n <= MAX_EXCHANGE_INDEX;", [T]),
 ('index: an index past 1000 is valid', F, INDEX, "typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;", [T]),
 ('index: an add on another index moves the held ID to it', F, "if (held.has(id)) return held.get(id) === exchangeIndex ? 'same' : 'refused';",
  "if (held.has(id) && held.get(id) === exchangeIndex) return 'same';", [T]),
 # ---- true only once saved
 ('saved: a failed write answers true', F, "      await retrying(() => raw.rename(tmp, file));" + NL + "      return true;" + NL + "    } catch {" + NL + "      return false;",
  "      await retrying(() => raw.rename(tmp, file));" + NL + "      return true;" + NL + "    } catch {" + NL + "      return true;", [T]),
 ('saved: a change goes ahead while a timed-out operation is pending', F, "    if (!valid || stuck > 0) return false;", "    if (!valid) return false;", [T]),
 ('saved: changes run at once, not one at a time', F, "    const run = queue.then(task, task);", "    const run = task();", [T]),
 # ---- the margin group (version 2, the owner's 83a)
 ("margin: a change of the groups drops the margin group", F, "  const withHeld = (s: Saved, held: Held): Saved => (s.marginGroup === undefined ? { held } : { held, marginGroup: s.marginGroup });", "  const withHeld = (s: Saved, held: Held): Saved => ({ held });", [T]),
 ("margin: the leftover's margin group wins over the file's", F, "  const marginGroup = file.marginGroup ?? leftover.marginGroup;", "  const marginGroup = leftover.marginGroup ?? file.marginGroup;", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
