import { MAX_SEARCH_LENGTH } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { Timers } from './data-port';
import {
  DEBOUNCE_MS,
  EMPTY_STATE,
  MarketSearch,
  NOT_READY_MAX_RETRIES,
  NOT_READY_RETRY_MS,
  SEARCH_LIMIT,
  FILLING_NOTE,
  LIMIT_NOTE,
  isNotReady,
  isStale,
  moveHighlight,
  parseHits,
  perpRows,
  retryAfterNotReady,
  searchQuery,
  statusLabel,
  statusLine,
  type SearchClient,
  type SearchState,
} from './market-search';
import { RequestFailed } from './request-client';

class FakeTimers implements Timers {
  pending = new Map<number, { fn: () => void; ms: number }>();
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const h = this.next++;
    this.pending.set(h, { fn, ms });
    return h;
  }
  clearTimeout(h: unknown): void {
    this.pending.delete(h as number);
  }
  /** Fires the timers pending now, once. */
  fire(): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const t of all) t.fn();
  }
  get delays(): number[] {
    return [...this.pending.values()].map((t) => t.ms);
  }
}

interface Call {
  text: string;
  limit: number;
  resolve: (hits: unknown, extra?: Record<string, unknown>) => void;
  reject: (err: unknown) => void;
}

function fakeClient(): { client: SearchClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    request(draft: { type: string; text?: string; limit?: number }): Promise<unknown> {
      return new Promise((resolve, reject) => {
        calls.push({ text: draft.text ?? '', limit: draft.limit ?? 0, resolve: (hits, extra) => resolve({ type: 'search-result', id: 1, hits, ...extra }), reject });
      });
    },
  } as unknown as SearchClient;
  return { client, calls };
}

const hit = (ticker: string, extra: Record<string, unknown> = {}) => ({ ticker, eventTicker: '', title: `Title ${ticker}`, yesSubTitle: '', status: 'active', volume24h: null, closeTs: null, ...extra });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function setup() {
  const timers = new FakeTimers();
  const { client, calls } = fakeClient();
  const states: SearchState[] = [];
  const search = new MarketSearch(client, timers, (s) => states.push(s));
  return { timers, calls, states, search };
}

describe('searchQuery', () => {
  it('needs 2 characters after trimming and collapses spaces', () => {
    expect(searchQuery('')).toBeUndefined();
    expect(searchQuery(' a ')).toBeUndefined();
    expect(searchQuery('ab')).toBe('ab');
    expect(searchQuery('  nfl   game ')).toBe('nfl game');
  });
  it('cuts a text longer than the core allows', () => {
    expect(searchQuery('x'.repeat(MAX_SEARCH_LENGTH + 50))).toBe('x'.repeat(MAX_SEARCH_LENGTH));
  });
});

describe('statusLabel', () => {
  it('words Kalshi statuses plainly and passes unknown ones on', () => {
    expect(statusLabel('active')).toBe('open');
    expect(statusLabel('finalized')).toBe('settled');
    expect(statusLabel('odd')).toBe('odd');
  });
});

describe('parseHits', () => {
  it('keeps the core order, caps at the limit and skips entries without a ticker', () => {
    const hits = [hit('A-1-X'), { title: 'no ticker' }, hit('B-1-Y'), hit('C-1-Z')];
    expect(parseHits({ hits }, 2).map((r) => r.ticker)).toEqual(['A-1-X', 'B-1-Y']);
    expect(parseHits({ hits }).map((r) => r.ticker)).toEqual(['A-1-X', 'B-1-Y', 'C-1-Z']);
  });
  it('shows the title, the yes subtitle when it adds something, the event and the status', () => {
    const [row] = parseHits({ hits: [hit('KXG-26NOV19-HOU', { title: 'Who wins?', yesSubTitle: 'Houston', eventTicker: 'KXG-26NOV19' })] });
    expect(row).toEqual({ kind: 'market', ticker: 'KXG-26NOV19-HOU', title: 'Who wins?', sub: 'Houston', label: 'Houston', event: 'KXG-26NOV19', eventTitle: null, status: 'open' });
  });
  it('grouped, lists each event once with its markets beneath, the events by their busiest market, and an event pick opens that market', () => {
    const hits = [
      hit('KXA-1-X', { eventTicker: 'KXA-1', eventTitle: 'Event A?', yesSubTitle: '46° or below' }),
      hit('KXB-1-X', { eventTicker: 'KXB-1', eventTitle: null }),
      hit('KXA-1-Y', { eventTicker: 'KXA-1', eventTitle: 'Event A?', yesSubTitle: '47° to 48°' }),
    ];
    const rows = parseHits({ hits }, SEARCH_LIMIT, true);
    expect(rows.map((r) => `${r.kind}:${r.ticker}`)).toEqual(['event:KXA-1-X', 'market:KXA-1-X', 'market:KXA-1-Y', 'event:KXB-1-X', 'market:KXB-1-X']);
    expect(rows[0]).toMatchObject({ event: 'KXA-1', eventTitle: 'Event A?', status: 'open' });
    expect(rows.filter((r) => r.kind === 'market').map((r) => r.label)).toEqual(['46° or below', '47° to 48°', 'Title KXB-1-X']);
    expect(rows[3]?.eventTitle).toBeNull();
    expect(statusLine({ ...EMPTY_STATE, phase: 'done', rows })).toBe('2 events, 3 markets shown.');
  });
  it('takes the event from the hit\'s eventTicker, whatever the ticker looks like', () => {
    const rows = parseHits({ hits: [hit('KXONE-HOU', { eventTicker: 'KXONE' }), hit('A-B-C-D', { eventTicker: 'A-B' }), hit('A-1-X', { eventTicker: undefined })] });
    expect(rows.map((r) => r.event)).toEqual(['KXONE', 'A-B', '']);
  });
  it('falls back to the yes subtitle for a missing title, and shows no duplicate', () => {
    expect(parseHits({ hits: [hit('A-1-X', { title: '', yesSubTitle: 'Yes words' })] })[0]).toMatchObject({ title: 'Yes words', sub: '' });
    expect(parseHits({ hits: [hit('A-1-X', { title: 'Same', yesSubTitle: 'Same' })] })[0]).toMatchObject({ title: 'Same', sub: '' });
  });
  it('reads a reply with no hits as none', () => {
    expect(parseHits({})).toEqual([]);
    expect(parseHits({ hits: 'x' })).toEqual([]);
  });
});

describe('isNotReady and the retry policy', () => {
  it('counts no port, a core restart and the core\'s storage refusal as not ready, nothing else', () => {
    expect(isNotReady(new RequestFailed('no-port', 'x'))).toBe(true);
    expect(isNotReady(new RequestFailed('reset', 'The connection to the core was reset.'))).toBe(true);
    expect(isNotReady(new RequestFailed('refused', 'storage is not running'))).toBe(true);
    expect(isNotReady(new RequestFailed('refused', 'the request failed'))).toBe(false);
    expect(isNotReady(new RequestFailed('timeout', 'x'))).toBe(false);
    expect(isNotReady(new Error('storage is not running'))).toBe(false);
  });
  it('retries a few times, then gives up', () => {
    let used = 0;
    for (let i = 0; i < NOT_READY_MAX_RETRIES; i++) {
      const r = retryAfterNotReady(used);
      expect(r.kind).toBe('retry');
      if (r.kind === 'retry') used = r.retriesUsed;
    }
    expect(used).toBe(NOT_READY_MAX_RETRIES);
    expect(retryAfterNotReady(used)).toEqual({ kind: 'give-up' });
  });
});

describe('moveHighlight', () => {
  it('wraps with Down and Up', () => {
    expect(moveHighlight(-1, 3, 'down')).toBe(0);
    expect(moveHighlight(0, 3, 'down')).toBe(1);
    expect(moveHighlight(2, 3, 'down')).toBe(0);
    expect(moveHighlight(-1, 3, 'up')).toBe(2);
    expect(moveHighlight(0, 3, 'up')).toBe(2);
    expect(moveHighlight(2, 3, 'up')).toBe(1);
  });
  it('jumps with Home and End, and stays at none with no results', () => {
    expect(moveHighlight(1, 3, 'home')).toBe(0);
    expect(moveHighlight(0, 3, 'end')).toBe(2);
    for (const k of ['down', 'up', 'home', 'end'] as const) expect(moveHighlight(0, 0, k)).toBe(-1);
  });
});

describe('MarketSearch', () => {
  it('waits for the pause, then searches once for the latest text', async () => {
    const { timers, calls, search } = setup();
    search.setText('n');
    expect(timers.pending.size).toBe(0);
    search.setText('nf');
    search.setText('nfl');
    expect(timers.delays).toEqual([DEBOUNCE_MS]); // each key restarts the pause
    expect(calls).toHaveLength(0);
    timers.fire();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ text: 'nfl', limit: SEARCH_LIMIT });
  });

  it('shows the results, highlights the first and picks it with Enter', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([hit('KXA-1-X'), hit('KXA-1-Y')]);
    await flush();
    expect(search.current).toMatchObject({ phase: 'done', highlight: 0, forQuery: 'nfl' });
    search.move('down');
    expect(search.pick()).toBe('KXA-1-Y');
    expect(search.current).toMatchObject({ text: 'KXA-1-Y', closed: true, rows: [] });
    expect(statusLine(search.current)).toBe('');
  });

  it('leads with the series row when the reply names a series (Kenning\'s decision 63), and is unchanged without one', async () => {
    const grouped = (): ReturnType<typeof setup> & { search: MarketSearch } => {
      const timers = new FakeTimers();
      const { client, calls } = fakeClient();
      const states: SearchState[] = [];
      return { timers, calls, states, search: new MarketSearch(client, timers, (st) => states.push(st), true) };
    };
    const g = grouped();
    g.search.setText('kxhighny');
    g.timers.fire();
    g.calls[0]!.resolve([hit('KXHIGHNY-26NOV25-T50', { eventTicker: 'KXHIGHNY-26NOV25' })], { series: { seriesTicker: 'KXHIGHNY', title: 'Highest temperature in NYC' } });
    await flush();
    expect(g.search.current.rows.map((r) => `${r.kind}:${r.ticker}`)).toEqual(['series:KXHIGHNY', 'event:KXHIGHNY-26NOV25-T50', 'market:KXHIGHNY-26NOV25-T50']);
    expect(g.search.current.rows[0]).toMatchObject({ title: 'Highest temperature in NYC', event: '' });
    expect(g.search.current.highlight).toBe(0);
    expect(statusLine(g.search.current)).toBe('the series, 1 event, 1 market shown.');
    expect(g.search.pick()).toBe('KXHIGHNY');
    expect(g.search.current).toMatchObject({ text: 'KXHIGHNY', closed: true, rows: [] });
    for (const series of [undefined, null]) {
      const n = grouped();
      n.search.setText('nfl');
      n.timers.fire();
      n.calls[0]!.resolve([hit('KXA-1-X')], { series });
      await flush();
      expect(n.search.current.rows.map((r) => r.kind)).toEqual(['event', 'market']);
    }
  });

  it('picks the clicked result by its index', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([hit('KXA-1-X'), hit('KXA-1-Y')]);
    await flush();
    expect(search.pick(1)).toBe('KXA-1-Y');
  });

  it('counts only the latest answer: an older one arriving later is dropped', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.setText('nba');
    timers.fire();
    expect(calls.map((c) => c.text)).toEqual(['nfl']); // one search out: nba waits
    calls[0]!.resolve([hit('NFL-1-X')]); // the older answer is dropped, and nba goes
    await flush();
    expect(search.current.rows).toEqual([]);
    expect(calls.map((c) => c.text)).toEqual(['nfl', 'nba']);
    calls[1]!.resolve([hit('NBA-1-X')]);
    await flush();
    expect(search.current.rows.map((r) => r.ticker)).toEqual(['NBA-1-X']);
    expect(search.current.forQuery).toBe('nba');
  });

  it('drops an answer to a search that the text has since replaced, even before the next is sent', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.setText('nflx'); // the new pause has not run yet
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(search.current.rows).toEqual([]);
    expect(search.current.phase).toBe('waiting');
  });

  it('does not pick results of older text with Enter', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    search.setText('nflx');
    expect(search.current.rows).toHaveLength(1); // still shown until the new answer
    expect(search.pick()).toBeUndefined();
  });

  it('says no market found for an empty answer, and picks nothing', async () => {
    const { timers, calls, search } = setup();
    search.setText('zzzz');
    timers.fire();
    calls[0]!.resolve([]);
    await flush();
    expect(statusLine(search.current)).toBe('No market found.');
    expect(search.pick()).toBeUndefined();
  });

  it('clears the field, the results and a search on its way with Escape', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.clear();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(search.current).toEqual(EMPTY_STATE);
  });

  it('a text under 2 characters shows no results and cancels the pause', () => {
    const { timers, search } = setup();
    search.setText('nfl');
    search.setText('n');
    expect(timers.pending.size).toBe(0);
    expect(search.current.phase).toBe('idle');
    expect(statusLine(search.current)).toBe('Type at least 2 characters.');
  });

  it('a change of spacing alone does not search again', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    search.setText('nfl ');
    expect(timers.pending.size).toBe(0);
    expect(search.current).toMatchObject({ phase: 'done', text: 'nfl ' });
  });

  it('keeps the pause running when only spacing changes before the search is sent', () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    search.setText('nfl ');
    expect(timers.pending.size).toBe(1);
    timers.fire();
    expect(calls).toHaveLength(1);
  });

  it('says the catalog is not ready and retries the latest search a few times', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    for (let i = 0; i < NOT_READY_MAX_RETRIES; i++) {
      calls[i]!.reject(new RequestFailed('refused', 'storage is not running'));
      await flush();
      expect(statusLine(search.current)).toBe("The catalog isn't ready yet. Trying again shortly.");
      expect(timers.delays).toEqual([NOT_READY_RETRY_MS]);
      timers.fire();
    }
    expect(calls).toHaveLength(NOT_READY_MAX_RETRIES + 1);
    expect(calls.every((c) => c.text === 'nfl')).toBe(true);
    calls[NOT_READY_MAX_RETRIES]!.reject(new RequestFailed('no-port', 'The core is not connected.'));
    await flush();
    expect(search.current).toMatchObject({ phase: 'not-ready', retrying: false });
    expect(timers.pending.size).toBe(0);
    expect(statusLine(search.current)).toContain("The catalog isn't ready yet.");
  });

  it('retries the newest text, not the one that failed, and stops a retry when the text changes', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.reject(new RequestFailed('refused', 'storage is not running'));
    await flush();
    expect(timers.delays).toEqual([NOT_READY_RETRY_MS]); // a retry of nfl is pending
    search.setText('nba'); // cancels the pending retry, starts a new pause
    expect(timers.delays).toEqual([DEBOUNCE_MS]);
    timers.fire();
    expect(calls.map((c) => c.text)).toEqual(['nfl', 'nba']);
    calls[1]!.reject(new RequestFailed('refused', 'storage is not running'));
    await flush();
    expect(timers.delays).toEqual([NOT_READY_RETRY_MS]);
    timers.fire();
    expect(calls.map((c) => c.text)).toEqual(['nfl', 'nba', 'nba']); // the retry is for the newest text; nfl is never sent again
  });

  it('treats a core restart (reset) like not ready and retries', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.reject(new RequestFailed('reset', 'The connection to the core was reset.'));
    await flush();
    expect(search.current).toMatchObject({ phase: 'not-ready', retrying: true });
    expect(timers.delays).toEqual([NOT_READY_RETRY_MS]);
    timers.fire();
    calls[1]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(search.current).toMatchObject({ phase: 'done' });
    expect(search.current.rows).toHaveLength(1);
  });

  it('keeps retrying for about a minute, enough for a core restart', () => {
    expect(NOT_READY_RETRY_MS * NOT_READY_MAX_RETRIES).toBeGreaterThanOrEqual(60_000);
  });

  it('a retry that succeeds shows the results', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.reject(new RequestFailed('refused', 'storage is not running'));
    await flush();
    timers.fire();
    calls[1]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(search.current).toMatchObject({ phase: 'done', retrying: false });
    expect(search.current.rows).toHaveLength(1);
  });

  it('another failure is shown as a failed search and is not retried', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.reject(new RequestFailed('timeout', 'The core did not answer.'));
    await flush();
    expect(search.current.phase).toBe('failed');
    expect(timers.pending.size).toBe(0);
    expect(statusLine(search.current)).toBe('The search failed. Edit the text to try again.');
  });

  it('after a failure any edit searches again, a trailing space included', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.reject(new RequestFailed('timeout', 'The core did not answer.'));
    await flush();
    expect(search.current.phase).toBe('failed');
    search.setText('nfl ');
    expect(search.current).toMatchObject({ phase: 'waiting', text: 'nfl ' });
    expect(timers.delays).toEqual([DEBOUNCE_MS]);
    timers.fire();
    expect(calls.map((c) => c.text)).toEqual(['nfl', 'nfl']);
    calls[1]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(search.current.phase).toBe('done');
  });

  it('after the retries are used up, a spacing edit searches again too', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    for (let i = 0; i < NOT_READY_MAX_RETRIES; i++) {
      calls[i]!.reject(new RequestFailed('no-port', 'x'));
      await flush();
      timers.fire();
    }
    calls[NOT_READY_MAX_RETRIES]!.reject(new RequestFailed('no-port', 'x'));
    await flush();
    expect(search.current).toMatchObject({ phase: 'not-ready', retrying: false });
    search.setText('nfl ');
    timers.fire();
    expect(calls).toHaveLength(NOT_READY_MAX_RETRIES + 2);
  });

  it('a same-query edit while the search is out keeps it, and its answer still counts', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    expect(search.current.phase).toBe('searching');
    search.setText('nfl '); // only spacing changed
    expect(timers.pending.size).toBe(0);
    expect(search.current).toMatchObject({ phase: 'searching', text: 'nfl ' });
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(calls).toHaveLength(1);
    expect(search.current).toMatchObject({ phase: 'done', text: 'nfl ', forQuery: 'nfl' });
    expect(search.current.rows).toHaveLength(1);
    expect(isStale(search.current)).toBe(false);
  });

  it('picks with Enter while a search for the same text as the shown rows is waiting', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    search.setText('nflx'); // the shown rows are older text now
    expect(search.pick()).toBeUndefined();
    search.setText('nfl'); // back to the text the rows answer, a new search is waiting
    expect(search.current).toMatchObject({ phase: 'waiting', forQuery: 'nfl' });
    expect(search.pick()).toBe('NFL-1-X');
    expect(search.current.closed).toBe(true);
    timers.fire();
    expect(calls).toHaveLength(1); // the pick cancelled the waiting search
  });

  it('keeps one search out: the newest text waits for the answer, then goes', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.setText('nba');
    timers.fire();
    search.setText('nhl');
    timers.fire();
    expect(calls.map((c) => c.text)).toEqual(['nfl']); // nba and nhl wait, only the newest is kept
    calls[0]!.resolve([hit('NFL-1-X')]); // an old answer: dropped, and the newest text goes
    await flush();
    expect(calls.map((c) => c.text)).toEqual(['nfl', 'nhl']);
    expect(search.current.rows).toEqual([]);
    expect(search.current.phase).toBe('searching');
    calls[1]!.resolve([hit('NHL-1-X')]);
    await flush();
    expect(search.current.rows.map((r) => r.ticker)).toEqual(['NHL-1-X']);
    expect(search.current.forQuery).toBe('nhl');
  });

  it('sends the newest text after the search in flight fails, too', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.setText('nba');
    timers.fire();
    calls[0]!.reject(new RequestFailed('timeout', 'The core did not answer.'));
    await flush();
    expect(calls.map((c) => c.text)).toEqual(['nfl', 'nba']);
    expect(search.current.phase).toBe('searching'); // not shown as failed: the failure was for older text
  });

  it('does not send a waiting text that the owner has since replaced or cleared', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.setText('nba');
    timers.fire(); // nba is waiting for nfl's answer
    search.setText('n'); // cleared
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(calls).toHaveLength(1);
    expect(search.current).toEqual({ ...EMPTY_STATE, text: 'n' });
  });

  it('a list closed by losing the focus stays closed, stops searching and opens again with typing', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.dismiss();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(search.current).toMatchObject({ closed: true, text: 'nfl', phase: 'idle' });
    expect(statusLine(search.current)).toBe('');
    expect(search.pick()).toBeUndefined();
    search.setText('nfl ');
    expect(search.current).toMatchObject({ closed: false, phase: 'waiting' });
    timers.fire();
    expect(calls).toHaveLength(2);
  });

  it('says the rows are stale while they answer older text', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    expect(isStale(search.current)).toBe(false); // no rows
    timers.fire();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    expect(isStale(search.current)).toBe(false);
    search.setText('nflx');
    expect(isStale(search.current)).toBe(true);
    search.setText('nfl ');
    expect(isStale(search.current)).toBe(false);
  });

  it('reads filling from the answer: a note with results, and instead of "No market found."', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([], { filling: true });
    await flush();
    expect(search.current).toMatchObject({ phase: 'done', filling: true });
    expect(statusLine(search.current)).toBe(FILLING_NOTE);
    expect(FILLING_NOTE).toBe('The catalog is still filling; results may be missing.');
    search.setText('nflx');
    timers.fire();
    calls[1]!.resolve([hit('NFL-1-X')], { filling: true });
    await flush();
    expect(statusLine(search.current)).toBe(`1 market shown. ${FILLING_NOTE}`);
    search.setText('nfly');
    timers.fire();
    calls[2]!.resolve([], { filling: false });
    await flush();
    expect(statusLine(search.current)).toBe('No market found.');
    expect(search.current.filling).toBe(false);
  });

  it('says the list is cut when the limit of hits comes back', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve(Array.from({ length: SEARCH_LIMIT }, (_, i) => hit(`NFL-1-X${i}`)));
    await flush();
    expect(search.current.rows).toHaveLength(SEARCH_LIMIT);
    expect(statusLine(search.current)).toBe('Showing the first 30: add a word to narrow it.');
    expect(LIMIT_NOTE).toBe('Showing the first 30: add a word to narrow it.');
    search.setText('nflx');
    timers.fire();
    calls[1]!.resolve(Array.from({ length: SEARCH_LIMIT - 1 }, (_, i) => hit(`NFL-1-X${i}`)));
    await flush();
    expect(statusLine(search.current)).toBe('29 markets shown.');
  });

  it('after dispose nothing is sent or told', async () => {
    const { timers, calls, states, search } = setup();
    search.setText('nfl');
    timers.fire();
    search.dispose();
    const told = states.length;
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    search.setText('nba');
    expect(states).toHaveLength(told);
    expect(timers.pending.size).toBe(0);
  });

  it('typing again after a pick searches again', async () => {
    const { timers, calls, search } = setup();
    search.setText('nfl');
    timers.fire();
    calls[0]!.resolve([hit('NFL-1-X')]);
    await flush();
    search.pick();
    search.setText('NFL-1-X');
    timers.fire();
    expect(calls).toHaveLength(2);
    expect(search.current.closed).toBe(false);
  });
});

describe('statusLine', () => {
  it('is empty for an empty field and while old results stay up for a new search', () => {
    expect(statusLine(EMPTY_STATE)).toBe('');
    const withRows: SearchState = { ...EMPTY_STATE, text: 'nfl', phase: 'waiting', forQuery: 'nf', rows: parseHits({ hits: [hit('A-1-X')] }) };
    expect(statusLine(withRows)).toBe('');
    expect(statusLine({ ...withRows, rows: [] })).toBe('Searching...');
  });
});

describe('the perps found', () => {
  const perp = (ticker: string, extra: Record<string, unknown> = {}) => ({ ticker, title: `Title ${ticker}`, assetClass: 'Crypto', status: 'active', ...extra });

  it('perpRows reads each perp as a perp row, in order, and skips one without a ticker', () => {
    const rows = perpRows({ perps: [perp('KXBTC'), { title: 'no ticker' }, perp('KXSPX', { assetClass: null, status: 'inactive' })] });
    expect(rows).toStrictEqual([
      { kind: 'perp', ticker: 'KXBTC', title: 'Title KXBTC', sub: 'Crypto', label: '', event: '', eventTitle: null, status: 'open' },
      { kind: 'perp', ticker: 'KXSPX', title: 'Title KXSPX', sub: '', label: '', event: '', eventTitle: null, status: 'paused' },
    ]);
    expect(perpRows({})).toEqual([]);
    expect(perpRows({ perps: [perp('A'), perp('B')] }, 1).map((r) => r.ticker)).toEqual(['A']);
  });

  it('the grouped search lists the perps as their own group after the events, counts them, and a pick gives the perp', async () => {
    const timers = new FakeTimers();
    const { client, calls } = fakeClient();
    const search = new MarketSearch(client, timers, () => {}, true);
    search.setText('btc');
    timers.fire();
    calls[0]!.resolve([hit('KXBTCD-26NOV27-T90', { eventTicker: 'KXBTCD-26NOV27' })], { perps: [perp('KXBTCPERP')] });
    await flush();
    expect(search.current.rows.map((r) => `${r.kind}:${r.ticker}`)).toEqual(['event:KXBTCD-26NOV27-T90', 'market:KXBTCD-26NOV27-T90', 'perp:KXBTCPERP']);
    expect(statusLine(search.current)).toBe('1 event, 1 market, 1 perp shown.');
    expect(search.pick(2)).toBe('KXBTCPERP');
    expect(search.current).toMatchObject({ text: 'KXBTCPERP', closed: true });
    // Perps alone take the highlight, so Enter opens the first; at the markets' limit they are named so they aren't missed.
    search.setText('perp');
    timers.fire();
    calls[1]!.resolve([], { perps: [perp('KXBTCPERP'), perp('KXETHPERP')] });
    await flush();
    expect(statusLine(search.current)).toBe('2 perps shown.');
    expect(search.pick()).toBe('KXBTCPERP');
    const full: SearchState = { ...EMPTY_STATE, text: 'kx', phase: 'done', forQuery: 'kx', rows: [...parseHits({ hits: Array.from({ length: SEARCH_LIMIT }, (_, i) => hit(`KX-${i}`)) }), ...perpRows({ perps: [perp('P')] })] };
    expect(statusLine(full)).toBe(`${LIMIT_NOTE} 1 perp at the end.`);
  });

  it('the flat picker lists no perps', async () => {
    const { timers, calls, search } = setup();
    search.setText('btc');
    timers.fire();
    calls[0]!.resolve([hit('KXA-1-X')], { perps: [perp('KXBTCPERP')] });
    await flush();
    expect(search.current.rows.map((r) => r.kind)).toEqual(['market']);
  });
});
