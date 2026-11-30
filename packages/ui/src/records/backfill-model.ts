/** The records backfill's words (the records phase's step 2): the Records section's status line, from the core's state. Counts only. */
import type { RecordsBackfillState } from '@improvedbroccoli/protocol';

export const IDLE_LINE = 'Reads every fill from 1 January 2026 on, and the results of markets you traded, into the ledger. Only reads from Kalshi.';

const count = (n: number): string => n.toLocaleString('en-US');
const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const plural = (n: number, one: string, many: string): string => `${count(n)} ${n === 1 ? one : many}`;

/** A start that failed (no core, no answer). */
export const cantStartLine = (message: string): string => `The read can't start now: ${message}`;

/** A cancel that failed (no core, no answer). */
export const cantCancelLine = (message: string): string => `The read couldn't be cancelled: ${message}`;

/** The done line: what was read, with a zero clause left out, then a sentence for each kind of trouble that happened. */
function doneLine(state: RecordsBackfillState): string {
  const fills = state.fillsRead > 0 ? `${plural(state.fillsRead, 'fill', 'fills')} (${count(state.fillsAdded)} new)` : null;
  const notSettled = state.marketsSkipped > 0 ? `${count(state.marketsSkipped)} not settled yet or not found` : null;
  let results: string | null = null;
  if (state.resultsAdded > 0) results = `${plural(state.resultsAdded, 'market result', 'market results')}${notSettled ? ` (${notSettled})` : ''}`;
  else if (notSettled) results = `no market results (${notSettled})`;
  const read = [fills, results].filter((x): x is string => x !== null);
  const at = state.endedAtMs === null ? '' : `, at ${clock(state.endedAtMs)}`;
  const sentences = [`${read.length > 0 ? `Read ${read.join(' and ')}` : 'Nothing new to read'}${at}.`];
  if (state.fillsUnreadable > 0) sentences.push(`${plural(state.fillsUnreadable, 'fill', 'fills')} couldn't be read.`);
  if (state.marketsFailed > 0) sentences.push(`${plural(state.marketsFailed, 'market read', 'market reads')} failed: read again to fetch them.`);
  if (state.resultsFromClose > 0) {
    const n = state.resultsFromClose;
    sentences.push(`${n === 1 ? '1 result is' : `${count(n)} results are`} dated from the market's close (Kalshi gave no settlement time).`);
  }
  return sentences.join(' ');
}

/** The status line's words for a state; the end time is in the PC's local time. */
export function backfillLine(state: RecordsBackfillState): string {
  switch (state.status) {
    case 'idle':
      return IDLE_LINE;
    case 'running':
      return state.step === '' ? 'Reading…' : state.step;
    case 'done':
      return doneLine(state);
    case 'failed':
      return `The read stopped. ${state.error ?? 'No reason was given.'} Read again to continue.`; // the core's lines end in their own full stop
    case 'cancelled':
      return 'Cancelled. Read again to continue.';
  }
}
