"""Mutation checks for the records' start (decisions 7 and 25; the cut-over's step 1, docs/plan.md), a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/ledger/records-start.ts (the start itself: 2026-01-01 00:00 US Eastern, and the `min_ts` one second before it), and where it is applied:
packages/core/src/ledger/backfill.ts (the records backfill), packages/core/src/ledger/account-records.ts (the hourly reader of the account's other records) and
packages/core/src/ledger/fill-catchup.ts (the fill catch-up). Tests: ledger/records-start.test.ts, backfill.test.ts, account-records.test.ts and fill-catchup.test.ts.
What the entries aim at:
- the start is US Eastern midnight, the clock the year's figures use, and Kalshi is asked from one whole second before it;
- the backfill asks every page of both tiers from there, and records no fill timed before the start that Kalshi returns anyway, while one at the start is kept;
- the hourly reader asks for settlements and credits never from before the start (with nothing kept, and when the margin reaches past it), keeps no item of any list
  timed before the start, keeps one timed at it, and keeps an item with no time (a created_ts of 0 is no time, Go's zero value);
- the fill catch-up never asks from before the start (after a backfill and before a stored mark, its local midnight can be in 2025), records no fill
  timed before it, keeps one at the start, and fails the round on a fill without a usable time.

16 entries, one per rule that keeps records from before 2026 out of the ledger, or keeps a 2026 record in.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
S = 'packages/core/src/ledger/records-start.ts'
B = 'packages/core/src/ledger/backfill.ts'
A = 'packages/core/src/ledger/account-records.ts'
C = 'packages/core/src/ledger/fill-catchup.ts'
ST = 'packages/core/src/ledger/records-start.test.ts'
CT = 'packages/core/src/ledger/fill-catchup.test.ts'
BT = 'packages/core/src/ledger/backfill.test.ts'
AT = 'packages/core/src/ledger/account-records.test.ts'

GROUPS = {
    'start': "the start is 2026-01-01 00:00 US Eastern, and Kalshi is asked from a second before it",
    'backfill': "the backfill asks from the start and records no fill from before it",
    'hourly': "the hourly reader asks from the start, keeps no item from before it, and keeps the ones at it or with no time",
    'catch-up': "the fill catch-up asks from the start at the earliest and records no fill from before it",
}

M = [
 # ---- the start
 ('start: midnight UTC, not US Eastern', S, "export const RECORDS_START_MS = 1_767_243_600_000;", "export const RECORDS_START_MS = 1_767_225_600_000;", [ST]),
 ("start: min_ts on the start's own second", S, "RECORDS_START_MS / 1000 - 1;", "RECORDS_START_MS / 1000;", [ST, BT, AT]),
 # ---- the backfill
 ('backfill: the first page asks from the beginning', B, "{ minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT } :", "{ limit: FILL_PAGE_LIMIT } :", [BT]),
 ('backfill: a later page asks from the beginning', B, "{ minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT, cursor }", "{ limit: FILL_PAGE_LIMIT, cursor }", [BT]),
 ('backfill: a fill from before the start is recorded', B, "return t >= RECORDS_START_MS;", "return true;", [BT]),
 ('backfill: a fill at the start is dropped', B, "return t >= RECORDS_START_MS;", "return t > RECORDS_START_MS;", [BT]),
 # ---- the hourly reader
 ('hourly: with nothing kept, settlements and credits are asked from the beginning', A, "if (latestMs === undefined || !Number.isFinite(latestMs)) return RECORDS_START_MIN_TS;", "if (latestMs === undefined || !Number.isFinite(latestMs)) return 0;", [AT]),
 ('hourly: the margin reaches back past the start', A, "return Math.max(RECORDS_START_MIN_TS, Math.floor(", "return Math.max(0, Math.floor(", [AT]),
 ('hourly: an item from before the start is kept', A, "else if (b.input.recordTimeMs === undefined || b.input.recordTimeMs >= RECORDS_START_MS) built.push(b);", "else built.push(b);", [AT]),
 ('hourly: an item at the start is left out', A, "b.input.recordTimeMs >= RECORDS_START_MS) built.push(b);", "b.input.recordTimeMs > RECORDS_START_MS) built.push(b);", [AT]),
 ('hourly: an item with no time is left out', A, "else if (b.input.recordTimeMs === undefined || b.input.recordTimeMs >= RECORDS_START_MS) built.push(b);", "else if ((b.input.recordTimeMs as number) >= RECORDS_START_MS) built.push(b);", [AT]),
 # ---- the fill catch-up
 ('catch-up: a start before the records\' start is read from there', C, "const minTs = Math.max(RECORDS_START_MIN_TS, Math.floor(from / 1000));", "const minTs = Math.max(0, Math.floor(from / 1000));", [CT]),
 ('catch-up: a fill from before the start is recorded', C, "if (t < RECORDS_START_MS) return;", "if (false) return;", [CT]),
 ('catch-up: a fill at the start is dropped', C, "if (t < RECORDS_START_MS) return;", "if (t <= RECORDS_START_MS) return;", [CT]),
 ('catch-up: a fill with no time is dropped silently', C, "if (typeof t !== 'number' || !Number.isFinite(t)) {" + NL + "      g.unreadable = true;" + NL + "      return;", "if (typeof t !== 'number' || !Number.isFinite(t)) {" + NL + "      return;", [CT]),
 ('hourly: a created_ts of 0 is 1970, not no time', A, "Number.isSafeInteger(v) && v > 0 &&", "Number.isSafeInteger(v) && v >= 0 &&", [AT]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
