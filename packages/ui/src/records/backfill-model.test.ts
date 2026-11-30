import { describe, expect, it } from 'vitest';
import type { RecordsBackfillState } from '@improvedbroccoli/protocol';
import { backfillLine, cantCancelLine, cantStartLine, IDLE_LINE } from './backfill-model';

const state = (over: Partial<RecordsBackfillState>): RecordsBackfillState => ({
  status: 'idle', step: '', fillsRead: 0, fillsAdded: 0, marketsToRead: 0, marketsRead: 0, resultsAdded: 0, marketsSkipped: 0, marketsFailed: 0, fillsUnreadable: 0, resultsFromClose: 0, startedAtMs: null, endedAtMs: null, error: null, ...over,
});

describe('the records backfill line', () => {
  it('says what each state is in words, with counts and the local end time', () => {
    expect(backfillLine(state({}))).toBe(IDLE_LINE);
    expect(backfillLine(state({ status: 'running', step: 'Reading market results: 120 of 340' }))).toBe('Reading market results: 120 of 340');
    const end = new Date(2026, 10, 25, 14, 5).getTime();
    expect(backfillLine(state({ status: 'done', fillsRead: 1234, fillsAdded: 56, resultsAdded: 78, marketsSkipped: 3, endedAtMs: end }))).toBe(
      'Read 1,234 fills (56 new) and 78 market results (3 not settled yet or not found), at 14:05.',
    );
    expect(backfillLine(state({ status: 'failed', error: "Kalshi's fills could not all be read. Try again in a moment." }))).toBe(
      "The read stopped. Kalshi's fills could not all be read. Try again in a moment. Read again to continue.",
    );
    expect(backfillLine(state({ status: 'cancelled' }))).toBe('Cancelled. Read again to continue.');
    expect(cantStartLine('no answer')).toBe("The read can't start now: no answer");
    expect(cantCancelLine('no answer')).toBe("The read couldn't be cancelled: no answer");
  });

  it('uses singular words, leaves out a zero clause, and says what went wrong', () => {
    expect(backfillLine(state({ status: 'running' }))).toBe('Reading…');
    expect(backfillLine(state({ status: 'done', fillsRead: 1, fillsAdded: 1, resultsAdded: 1 }))).toBe('Read 1 fill (1 new) and 1 market result.');
    expect(backfillLine(state({ status: 'done', fillsRead: 5, fillsAdded: 0 }))).toBe('Read 5 fills (0 new).');
    expect(backfillLine(state({ status: 'done', resultsAdded: 2 }))).toBe('Read 2 market results.');
    expect(backfillLine(state({ status: 'done', marketsSkipped: 4 }))).toBe('Read no market results (4 not settled yet or not found).');
    expect(backfillLine(state({ status: 'done' }))).toBe('Nothing new to read.');
    expect(backfillLine(state({ status: 'done', fillsRead: 3, fillsAdded: 3, fillsUnreadable: 1, marketsFailed: 1, resultsFromClose: 1 }))).toBe(
      "Read 3 fills (3 new). 1 fill couldn't be read. 1 market read failed: read again to fetch them. 1 result is dated from the market's close (Kalshi gave no settlement time).",
    );
    expect(backfillLine(state({ status: 'done', fillsUnreadable: 2, marketsFailed: 12, resultsFromClose: 1234 }))).toBe(
      "Nothing new to read. 2 fills couldn't be read. 12 market reads failed: read again to fetch them. 1,234 results are dated from the market's close (Kalshi gave no settlement time).",
    );
  });
});
