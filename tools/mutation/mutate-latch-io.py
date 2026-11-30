"""Mutation checks for main's real latch file operations, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/latch-node-io.ts (test: latch-node-io.test.ts). The rules are docs/stopping.md, "The latch file". What the entries aim at:
- every write is flushed to the disk before it is closed (and so before the store renames it), in the async and the sync version;
- the file is closed even when the write or the flush fails, and a failed close after a good write is not swallowed;
- when the write or the flush fails and the close fails too, the first error comes out, not the close error (the store retries on its code);
- the rename goes from the first path to the second, and a read, the sync one included, is utf8 and lets its error out with its code.

Cut to the money path by Kenning's decision 22: 2 entries, one per rule that guards money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
F = 'apps/desktop/src/latch-node-io.ts'
T = 'apps/desktop/src/latch-node-io.test.ts'

GROUPS = {
    'flush': 'a write is flushed before it is closed, in both versions',
}

M = [
 # ---- the flush
 ('flush: the async write is not flushed', F, "        await handle.sync();" + NL, "", [T]),
 ('flush: the sync write is not flushed', F, "        deps.fsyncSync(fd);" + NL, "", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
