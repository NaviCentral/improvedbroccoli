/**
 * The market picker's model: what is searched, how the answer is read, which answer counts, how the keys move the highlight, and what
 * happens while the core's catalog isn't ready. No React and no real timers: the controller takes the request client's `request` and
 * the page's timers, so it runs in Node tests.
 *
 * What the core's search matches (`searchMarkets` in the catalog store): the text is split into words (at most six); every word must
 * appear, anywhere (`LIKE '%word%'`, case-insensitive for ASCII), in the market's ticker, title or yes subtitle (its event's title is shown, not matched). So an event's ticker
 * (`KXNFLGAME-26NOV19INDHOU`) finds that event's markets, whose tickers add a suffix (`...-HOU`): it matches as a prefix of them. The core
 * hides stale markets, orders by the busiest (24-hour volume) first, and caps the reply at the request's limit (at most 100). While
 * the catalog isn't running, the core refuses with "storage is not running".
 *
 * No logging: the page has none, and what the owner types stays in the page's state.
 */
import { MAX_SEARCH_LENGTH, type CoreToUi, type PerpHit, type SearchHit, type SeriesRef } from '@improvedbroccoli/protocol';
import type { Timers } from './data-port';
import { RequestFailed, type RequestClient } from './request-client';

/** Searches start from this many characters. */
export const MIN_SEARCH_CHARS = 2;
/** The pause after the last key before a search is sent. */
export const DEBOUNCE_MS = 250;
/** How many markets one search asks for (the core allows 1 to 100). */
export const SEARCH_LIMIT = 30;
/** While the catalog isn't ready (or the core restarts), the latest search is sent again this often, this many times: 60 s in all. */
export const NOT_READY_RETRY_MS = 3000;
export const NOT_READY_MAX_RETRIES = 20;

/** The core's refusal while its storage (and so the catalog) isn't up. */
const NOT_READY_MESSAGE = 'storage is not running';

/** The text to search for: whitespace collapsed and trimmed, cut at the core's limit; `undefined` when it is too short to search. */
export function searchQuery(raw: string): string | undefined {
  const q = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_LENGTH).trim();
  return q.length >= MIN_SEARCH_CHARS ? q : undefined;
}

const STATUS_WORDS: Record<string, string> = {
  active: 'open',
  open: 'open',
  inactive: 'paused',
  closed: 'closed',
  determined: 'settling',
  finalized: 'settled',
  settled: 'settled',
  initialized: 'not open',
};

/** Kalshi's status word in the owner's words; an unknown word is shown as it came, and a missing one as nothing. */
export function statusLabel(status: string): string {
  return STATUS_WORDS[status] ?? status;
}

/**
 * One result, as the list shows it. A flat search lists markets; the toolbar's grouped search (`grouped`) lists each event as a row of
 * its own (`kind` 'event': its `ticker` is its busiest market's, which finds the event a pick of it opens, with no market chosen, and `event` is the event's ticker)
 * followed by that event's markets. When the field's text is a series' ticker (Kenning's decision 63) the grouped search leads with one 'series' row
 * (`seriesRow`): its `ticker` is the series' ticker, its `title` the series' title ('' when the catalog has none), and `event`, `sub`,
 * `label`, `eventTitle` and `status` are empty (null for `eventTitle`). A pick of it opens the series' panel, not a market.
 * The grouped search also lists the perps the reply found (the chart phase), as their own group after the events (`perpRows`): a
 * 'perp' row's `ticker` is the perp's, `title` its title, `sub` its asset class ('' when Kalshi sent none), `status` in words, and
 * `event`, `label` and `eventTitle` empty. A pick of it opens the perp's tab.
 */
export interface PickerRow {
  kind: 'market' | 'event' | 'series' | 'perp';
  ticker: string;
  /** The market's title; the yes subtitle when it has no title. */
  title: string;
  /** The yes subtitle when it adds something to the title. */
  sub: string;
  /** The market's words as the list leads with them ("49° to 50°"): the yes subtitle, or the title when there is none. */
  label: string;
  /** The event's ticker, as the hit carries it; empty when it has none. */
  event: string;
  /** The event's title from the catalog; null when the catalog has no row for it (or the hit predates the field). */
  eventTitle: string | null;
  status: string;
}

/**
 * Reads a search reply: rows in the core's order, capped at the limit; an entry without a ticker is skipped. With `grouped`, the markets
 * come under their events (an event row first), the events in the order their busiest market first appears.
 */
export function parseHits(reply: { hits?: unknown }, limit: number = SEARCH_LIMIT, grouped = false): PickerRow[] {
  if (!Array.isArray(reply.hits)) return [];
  const rows: PickerRow[] = [];
  for (const raw of reply.hits as (Partial<SearchHit> & { eventTicker?: unknown })[]) {
    if (rows.length >= limit) break;
    if (typeof raw !== 'object' || raw === null || typeof raw.ticker !== 'string' || raw.ticker === '') continue;
    const title = typeof raw.title === 'string' ? raw.title : '';
    const yes = typeof raw.yesSubTitle === 'string' ? raw.yesSubTitle : '';
    rows.push({
      kind: 'market',
      ticker: raw.ticker,
      title: title !== '' ? title : yes,
      sub: title !== '' && yes !== '' && yes !== title ? yes : '',
      label: yes !== '' ? yes : title,
      event: typeof raw.eventTicker === 'string' ? raw.eventTicker : '',
      eventTitle: typeof raw.eventTitle === 'string' && raw.eventTitle !== '' ? raw.eventTitle : null,
      status: typeof raw.status === 'string' ? statusLabel(raw.status) : '',
    });
  }
  return grouped ? groupByEvent(rows) : rows;
}

/** The row for a series the search field names (Kenning's decision 63): see `PickerRow`. */
export function seriesRow(series: SeriesRef): PickerRow {
  return { kind: 'series', ticker: series.seriesTicker, title: series.title, sub: '', label: '', event: '', eventTitle: null, status: '' };
}

/**
 * The perps a search reply found, as 'perp' rows in the core's order (active ones first), at most `limit`; an entry without a ticker is
 * skipped, and a reply without `perps` (an older core) has none.
 */
export function perpRows(reply: { perps?: unknown }, limit: number = SEARCH_LIMIT): PickerRow[] {
  if (!Array.isArray(reply.perps)) return [];
  const rows: PickerRow[] = [];
  for (const raw of reply.perps as Partial<PerpHit>[]) {
    if (rows.length >= limit) break;
    if (typeof raw !== 'object' || raw === null || typeof raw.ticker !== 'string' || raw.ticker === '') continue;
    rows.push({
      kind: 'perp',
      ticker: raw.ticker,
      title: typeof raw.title === 'string' ? raw.title : '',
      sub: typeof raw.assetClass === 'string' ? raw.assetClass : '',
      label: '',
      event: '',
      eventTitle: null,
      status: typeof raw.status === 'string' ? statusLabel(raw.status) : '',
    });
  }
  return rows;
}

/** An event row ahead of each event's markets; the events (and each one's markets) in the order the markets came, busiest first. */
export function groupByEvent(markets: readonly PickerRow[]): PickerRow[] {
  const groups = new Map<string, PickerRow[]>();
  for (const m of markets) {
    const key = m.event !== '' ? m.event : m.ticker;
    const g = groups.get(key);
    if (g) g.push(m);
    else groups.set(key, [m]);
  }
  const out: PickerRow[] = [];
  for (const g of groups.values()) {
    const first = g[0] as PickerRow;
    const open = g.some((m) => m.status === 'open');
    out.push({ ...first, kind: 'event', title: g.find((m) => m.eventTitle !== null)?.eventTitle ?? '', sub: '', label: '', eventTitle: g.find((m) => m.eventTitle !== null)?.eventTitle ?? null, status: open ? 'open' : first.status });
    out.push(...g);
  }
  return out;
}

/** True when a reply says the catalog has no complete sync yet in this environment (or a full one is running), so results may be missing. */
export function parseFilling(reply: { filling?: unknown }): boolean {
  return reply.filling === true;
}

/** True when a failure means the catalog isn't up yet: no port, the core restarting (`reset`), or the core's "storage is not running". */
export function isNotReady(err: unknown): boolean {
  return err instanceof RequestFailed && (err.reason === 'no-port' || err.reason === 'reset' || (err.reason === 'refused' && err.message === NOT_READY_MESSAGE));
}

/** What the retry policy says after a not-ready answer: `retry` (with how many retries have now been used) or `give-up`. */
export function retryAfterNotReady(retriesUsed: number): { kind: 'retry'; retriesUsed: number } | { kind: 'give-up' } {
  return retriesUsed < NOT_READY_MAX_RETRIES ? { kind: 'retry', retriesUsed: retriesUsed + 1 } : { kind: 'give-up' };
}

export type HighlightKey = 'down' | 'up' | 'home' | 'end';

/** Moves the highlight over `count` results (-1 is none): Down and Up wrap around, Home and End jump; with no results it stays -1. */
export function moveHighlight(current: number, count: number, key: HighlightKey): number {
  if (count <= 0) return -1;
  switch (key) {
    case 'home':
      return 0;
    case 'end':
      return count - 1;
    case 'down':
      return current < 0 || current >= count - 1 ? 0 : current + 1;
    case 'up':
      return current <= 0 ? count - 1 : current - 1;
  }
}

export type SearchPhase = 'idle' | 'waiting' | 'searching' | 'done' | 'not-ready' | 'failed';

export interface SearchState {
  /** What is in the field. */
  text: string;
  phase: SearchPhase;
  /** The results shown, for `forQuery`. Kept while a newer search is on its way. */
  rows: PickerRow[];
  /** The query `rows` answers; Enter picks only when it is the field's present query. */
  forQuery: string;
  highlight: number;
  /** In `not-ready`: a retry is still coming (false once the retries are used up). */
  retrying: boolean;
  /** The list is closed after a pick or when the field loses focus, until the owner types again. */
  closed: boolean;
  /** The last answer said the catalog is still filling, so results may be missing. */
  filling: boolean;
}

export const EMPTY_STATE: SearchState = { text: '', phase: 'idle', rows: [], forQuery: '', highlight: -1, retrying: false, closed: false, filling: false };

/** True when the rows shown answer an older text than the field's present one. */
export function isStale(s: SearchState): boolean {
  return s.rows.length > 0 && s.forQuery !== searchQuery(s.text);
}

export const FILLING_NOTE = 'The catalog is still filling; results may be missing.';
export const LIMIT_NOTE = `Showing the first ${SEARCH_LIMIT}: add a word to narrow it.`;

/** The one line under the field. */
export function statusLine(s: SearchState): string {
  if (s.closed) return '';
  switch (s.phase) {
    case 'idle':
      return s.text.trim() === '' ? '' : `Type at least ${MIN_SEARCH_CHARS} characters.`;
    case 'waiting':
    case 'searching':
      return s.rows.length > 0 && s.forQuery !== '' ? '' : 'Searching...';
    case 'done': {
      if (s.rows.length === 0) return s.filling ? FILLING_NOTE : 'No market found.';
      const events = s.rows.filter((r) => r.kind === 'event').length;
      const series = s.rows.filter((r) => r.kind === 'series').length;
      const perps = s.rows.filter((r) => r.kind === 'perp').length;
      const markets = s.rows.length - events - series - perps;
      const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
      const parts = [
        ...(series > 0 ? ['the series'] : []),
        ...(events > 0 ? [plural(events, 'event')] : []),
        ...(markets > 0 || (series === 0 && events === 0 && perps === 0) ? [plural(markets, 'market')] : []),
        ...(perps > 0 ? [plural(perps, 'perp')] : []),
      ];
      // At the markets' limit the perps, listed after them, are named so they aren't missed.
      const count = markets >= SEARCH_LIMIT ? (perps > 0 ? `${LIMIT_NOTE} ${plural(perps, 'perp')} at the end.` : LIMIT_NOTE) : `${parts.join(', ')} shown.`;
      return s.filling ? `${count} ${FILLING_NOTE}` : count;
    }
    case 'not-ready':
      return s.retrying ? "The catalog isn't ready yet. Trying again shortly." : "The catalog isn't ready yet. Change the text to try again.";
    case 'failed':
      return 'The search failed. Edit the text to try again.';
  }
}

/** The part of the request client the controller uses. */
export type SearchClient = Pick<RequestClient, 'request'>;

type SearchReply = Extract<CoreToUi, { type: 'search-result' }>;

/**
 * Runs the picker's searches. Each text change restarts the pause; a search that is sent is answered only if no newer search has been
 * sent since (the latest answer counts; an older one is dropped). At most one request is out: a text that is due while one is out waits,
 * and goes when that one comes back. `listener` hears every new state.
 */
export class MarketSearch {
  private state: SearchState = EMPTY_STATE;
  /** The number of the latest search sent: an answer counts only under it. */
  private seq = 0;
  private debounce: unknown = undefined;
  private retry: unknown = undefined;
  private retriesUsed = 0;
  /** The query the latest search (sent or waiting) is for. */
  private query: string | undefined = undefined;
  private disposed = false;
  /** A search request is out and not yet answered or failed. */
  private inFlight = false;
  /** The newest text, waiting for the search in flight to come back. */
  private queued: string | undefined = undefined;

  constructor(
    private readonly client: SearchClient,
    private readonly timers: Timers,
    private readonly listener: (s: SearchState) => void,
    /** Lists events with their markets beneath (the toolbar's search) instead of a flat list of markets. */
    private readonly grouped = false,
  ) {}

  get current(): SearchState {
    return this.state;
  }

  /** The field's text changed. */
  setText(text: string): void {
    if (this.disposed) return;
    const q = searchQuery(text);
    this.clearTimers();
    if (q === undefined) {
      this.seq++; // an answer still on its way is old now
      this.query = undefined;
      this.retriesUsed = 0;
      this.set({ ...EMPTY_STATE, text });
      return;
    }
    const phase = this.state.phase;
    // After a failure (or a not-ready that gave up) any edit searches again, even one that changes only the spacing.
    const settled = phase === 'failed' || (phase === 'not-ready' && !this.state.retrying);
    if (q === this.query && phase !== 'idle' && !settled && !this.state.closed) {
      // Only spacing or case of the shown text changed: the search stands (a pending one is kept going).
      this.set({ ...this.state, text });
      if (this.state.phase === 'waiting') this.debounce = this.timers.setTimeout(() => this.send(q), DEBOUNCE_MS);
      else if (this.state.phase === 'not-ready' && this.state.retrying) this.scheduleRetry(q);
      return;
    }
    this.query = q;
    this.retriesUsed = 0;
    this.seq++; // an answer to an older query is dropped from now on
    this.set({ ...this.state, text, phase: 'waiting', closed: false, retrying: false });
    this.debounce = this.timers.setTimeout(() => this.send(q), DEBOUNCE_MS);
  }

  /** Escape: the field and the results are cleared. */
  clear(): void {
    this.setText('');
  }

  /** An arrow key, Home or End. */
  move(key: HighlightKey): void {
    if (this.disposed || this.state.closed) return;
    this.set({ ...this.state, highlight: moveHighlight(this.state.highlight, this.state.rows.length, key) });
  }

  /** Points the highlight at a result (the mouse over it). */
  hover(index: number): void {
    if (this.disposed || index === this.state.highlight || index < 0 || index >= this.state.rows.length) return;
    this.set({ ...this.state, highlight: index });
  }

  /**
   * Enter (or a click, with an index): the ticker of the result to pick, or `undefined` when there is nothing to pick. Enter picks only
   * results that answer the field's present text, never ones from older text. A pick closes the list and leaves the ticker in the field.
   */
  pick(index?: number): string | undefined {
    if (this.disposed) return undefined;
    const s = this.state;
    if (s.closed || s.rows.length === 0) return undefined;
    if (index === undefined && (s.forQuery !== searchQuery(s.text) || (s.phase !== 'done' && s.phase !== 'searching' && s.phase !== 'waiting'))) return undefined;
    const row = s.rows[index ?? s.highlight];
    if (!row) return undefined;
    this.clearTimers();
    this.seq++;
    this.query = undefined;
    // An event row opens its busiest market's event, and the field keeps the event's ticker.
    this.set({ ...EMPTY_STATE, text: row.kind === 'event' && row.event !== '' ? row.event : row.ticker, closed: true });
    return row.ticker;
  }

  /** The field lost the focus: the list closes (the text stays) and nothing more is sent, until the owner types again. */
  dismiss(): void {
    if (this.disposed || this.state.closed) return;
    this.clearTimers();
    this.seq++;
    this.query = undefined;
    this.retriesUsed = 0;
    this.set({ ...this.state, closed: true, phase: 'idle', retrying: false, highlight: -1 });
  }

  /** The picker is gone: nothing more is sent or heard. */
  dispose(): void {
    this.disposed = true;
    this.seq++;
    this.clearTimers();
  }

  private send(q: string): void {
    this.debounce = undefined;
    this.retry = undefined;
    if (this.disposed) return;
    if (this.inFlight) {
      // One search out at a time: the newest text goes when the answer (or its failure) comes.
      this.queued = q;
      return;
    }
    this.inFlight = true;
    const mine = ++this.seq;
    this.set({ ...this.state, phase: 'searching' });
    this.client.request({ type: 'search', text: q, limit: SEARCH_LIMIT }, 'search-result').then(
      (reply: SearchReply) => {
        this.inFlight = false;
        if (this.disposed) return;
        if (mine !== this.seq) return this.sendQueued();
        // The series row leads and the perps follow the events (grouped search only: the flat picker's rows are all markets); the markets keep their own limit.
        const rows = [
          ...(this.grouped && reply.series ? [seriesRow(reply.series)] : []),
          ...parseHits(reply, SEARCH_LIMIT, this.grouped),
          ...(this.grouped ? perpRows(reply) : []),
        ];
        this.retriesUsed = 0;
        this.set({ ...this.state, phase: 'done', rows, forQuery: q, highlight: rows.length > 0 ? 0 : -1, retrying: false, filling: parseFilling(reply) });
      },
      (err: unknown) => {
        this.inFlight = false;
        if (this.disposed) return;
        if (mine !== this.seq) return this.sendQueued();
        if (isNotReady(err)) {
          const next = retryAfterNotReady(this.retriesUsed);
          if (next.kind === 'retry') {
            this.retriesUsed = next.retriesUsed;
            this.set({ ...this.state, phase: 'not-ready', retrying: true });
            this.scheduleRetry(q);
          } else {
            this.set({ ...this.state, phase: 'not-ready', retrying: false });
          }
          return;
        }
        this.set({ ...this.state, phase: 'failed', retrying: false });
      },
    );
  }

  /** An old answer has come in while a newer text waits to be sent: send that text now. */
  private sendQueued(): void {
    const q = this.queued;
    this.queued = undefined;
    if (q !== undefined && q === this.query) this.send(q);
  }

  private scheduleRetry(q: string): void {
    this.retry = this.timers.setTimeout(() => this.send(q), NOT_READY_RETRY_MS);
  }

  private clearTimers(): void {
    if (this.debounce !== undefined) this.timers.clearTimeout(this.debounce);
    if (this.retry !== undefined) this.timers.clearTimeout(this.retry);
    this.debounce = undefined;
    this.retry = undefined;
    this.queued = undefined;
  }

  private set(next: SearchState): void {
    this.state = next;
    if (!this.disposed) this.listener(next);
  }
}
