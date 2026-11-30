"""Mutation checks for the core's side of the re-arm's check that none of improvedbroccoli's orders rests, a guarded path (step 8b-ii): each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/kill-switch/rest-check.ts (test: kill-switch/rest-check.test.ts; its header states every rule). What the entries aim at:
- only orders of source `improvedbroccoli` are counted (an order of another source never makes the check say `rests`);
- each page of Kalshi's resting orders: a failed page, a thrown or skipped page, and more than `maxPages` pages (exactly `maxPages` is fine) are `unchecked`, never
  `none`.

Cut to the money path by Kenning's decision 22: 4 entries, one per rule that guards money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'packages/core/src/kill-switch/rest-check.ts'
RT = 'packages/core/src/kill-switch/rest-check.test.ts'

L = lambda *lines: NL.join(lines)  # the lines joined with a line break

GROUPS = {
    'store': 'only open orders of improvedbroccoli count',
    'page': "each page's request: a failed, thrown or skipped page or too many pages is unchecked, never none",
}

M = [
 # ---- the store
 ('store: an order of another source is counted', R, "    for (const held of open) {" + NL + "      if (held.source !== 'improvedbroccoli') continue;", "    for (const held of open) {", [RT]),
 # ---- the page requests
 ('page: a failed page is not refused', R, "if (read.kind !== 'ok') return fail(\"Kalshi's resting orders could not be read\");", "", [RT]),
 ('page: a page that cannot be asked for is taken for the end', R, L("      } catch {", "        return fail(\"Kalshi's resting orders could not be read\");"), L("      } catch {", "        return 'none';"), [RT]),
 ('page: the maxPages-th page is refused', R, "if (page >= maxPages) return", "if (page >= maxPages - 1) return", [RT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
