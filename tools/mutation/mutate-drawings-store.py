"""Mutation checks for each instrument's drawings store (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1), a guarded path: each entry
changes one thing, and the named tests must then fail.

Covers packages/core/src/drawings-store.ts (the file's shape and checks, a save's rules, the backups, the copies handed out and kept for an undo).
Test: drawings-store.test.ts. What the entries aim at:
- a file not as it should be (another version, too many instruments, a ticker twice or not usable, an instrument with no drawing) is damage,
  set aside, and the backup used;
- a save replaces the instrument's list, an empty one drops the instrument, and no instrument without drawings gets a place once 200 have one;
- a save that can't be written is undone in memory; what a caller is handed is a copy;
- the backups are refreshed at most once an hour, and the first save leaves one;
- the page is told when the drawings came from a backup or start empty (a file gone included), until a save puts a file back.

18 entries, one per rule that keeps the owner's drawings from being lost (or lost unseen), mixed up or grown without bound.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
D = 'packages/core/src/drawings-store.ts'
DT = 'packages/core/src/drawings-store.test.ts'

GROUPS = {
    'file': "a file not as it should be is damage: set aside, and the backup used",
    'save': "a save replaces the instrument's list, drops an emptied one, and keeps the cap",
    'undo': "a save that can't be written is undone, and a caller is handed copies",
    'backup': "the backups are refreshed at most once an hour, and the first save leaves one",
    'notice': "the page is told when the drawings came from a backup or start empty, until a save",
}

M = [
 # ---- the file
 ('file: another version is read', D, "if (r.version !== FILE_VERSION || !Array.isArray(r.instruments)", "if (!Array.isArray(r.instruments)", [DT]),
 ('file: more instruments than the cap are read', D, " || r.instruments.length > MAX_DRAWN_INSTRUMENTS) return undefined;", ") return undefined;", [DT]),
 ('file: a ticker not usable is read', D, "if (!isTicker(ticker) || seen.has(ticker)) return undefined;", "if (typeof ticker !== 'string' || seen.has(ticker)) return undefined;", [DT]),
 ('file: a ticker twice is read', D, "if (!isTicker(ticker) || seen.has(ticker)) return undefined;", "if (!isTicker(ticker)) return undefined;", [DT]),
 ('file: an instrument with no drawing is read', D, "if (!list || list.length === 0) return undefined;", "if (!list) return undefined;", [DT]),
 # ---- a save
 ('save: a ticker not usable is kept', D, "if (!isTicker(ticker) || !checked) throw", "if (!checked) throw", [DT]),
 ('save: drawings are kept unchecked', D, "const checked = parseDrawings(drawings);", "const checked = drawings as Drawing[];", [DT]),
 ('save: an emptied instrument stays in the file', D, "if (checked.length === 0) {", "if (false) {", [DT]),
 ("save: a list is added to the instrument's, not put in its place", D, "list[at] = { ticker, drawings: checked };", "list[at] = { ticker, drawings: [...list[at]!.drawings, ...checked] };", [DT]),
 ('save: the cap lets one more in', D, "if (list.length >= MAX_DRAWN_INSTRUMENTS) throw", "if (list.length > MAX_DRAWN_INSTRUMENTS) throw", [DT]),
 ('save: no cap', D, "if (list.length >= MAX_DRAWN_INSTRUMENTS) throw new DrawingsError('too many instruments have drawings');", "if (false) throw new DrawingsError('too many instruments have drawings');", [DT]),
 # ---- the undo and the copies
 ('undo: the copy kept for an undo is the data itself', D, "copy: (d) => ({ version: d.version, instruments: d.instruments.map((i) => ({ ticker: i.ticker, drawings: copyDrawings(i.drawings) })) }),", "copy: (d) => d,", [DT]),
 ("undo: a caller is handed the store's own drawings", D, "drawings: copyDrawings(this.data.instruments.find((i) => i.ticker === ticker)?.drawings ?? []),", "drawings: this.data.instruments.find((i) => i.ticker === ticker)?.drawings ?? [],", [DT]),
 # ---- the backups
 ('backup: refreshed at every save', D, "if (this.now() - this.lastBackup >= BACKUP_EVERY_MS) {", "if (true) {", [DT]),
 ('backup: never refreshed', D, "if (this.now() - this.lastBackup >= BACKUP_EVERY_MS) {", "if (false) {", [DT]),
 # ---- the notice
 ('notice: a file gone is not told', D, "noticeWhenMainIsMissing: true,", "noticeWhenMainIsMissing: false,", [DT]),
 ('notice: a save leaves the notice standing', D, "this.notice = undefined;", "void 0;", [DT]),
 ('backup: the first save leaves none', D, "const copied = this.copyMainToBackup({ onlyWhenNoBackup: true, when: () => written });", "const copied = Promise.resolve(written);", [DT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
