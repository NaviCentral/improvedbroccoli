import { describe, expect, it } from 'vitest';
import type { LiveBook, LiveQuote } from '@improvedbroccoli/protocol';
import { applyEvent, effectiveStatus, forTicker, holdEvent, liveView, NO_LIVE, OLD_QUOTE_SECONDS, priceText, pushHasData, quoteIsOld, refusalNote, statusText, updateTime, type Held, type LiveMarketState } from './live-market-state';
import type { LiveEvent } from './request-client';

const DASH = '—';
const quote = (q: Partial<LiveQuote>): LiveQuote => ({ last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: 1, ...q });
const push = (m: { quote?: LiveQuote; marketStatus?: { status: string; result: string | null } | null; recording?: boolean }): LiveEvent => ({
  kind: 'push',
  message: { type: 'live', id: 1, ticker: 'KXA-1', ...m },
});
const msg = (e: LiveEvent) => (e.kind === 'push' ? e.message : (undefined as never));
/** The first push the core's hub sends for every new subscription (hub.ts, hub-push.test.ts): an all-null quote, no status, not recording. */
const EMPTY_FIRST_PUSH: LiveEvent = {
  kind: 'push',
  message: { type: 'live', id: 1, ticker: 'KXA-1', quote: { last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: null }, marketStatus: null, bar: null, recording: false },
};

describe('applyEvent', () => {
  it('applies a push and keeps what it does not carry', () => {
    const a = applyEvent(NO_LIVE, push({ quote: quote({ last: 4200, yesBid: 4100, yesAsk: 4300 }), marketStatus: { status: 'active', result: null }, recording: true }));
    expect(a).toMatchObject({ received: true, recording: true, status: { status: 'active', result: null } });
    const b = applyEvent(a, push({ recording: false }));
    expect(b.quote?.last).toBe(4200);
    expect(b.status?.status).toBe('active');
    expect(b.recording).toBe(false);
    expect(applyEvent(b, push({ marketStatus: null })).status).toBeNull();
  });

  it('clears everything on a reset, and keeps only a note on a refusal', () => {
    const a = applyEvent(NO_LIVE, push({ quote: quote({ last: 4200 }), recording: true }));
    expect(applyEvent(a, { kind: 'reset' })).toEqual(NO_LIVE);
    expect(applyEvent(a, { kind: 'refused', message: 'too many live subscriptions' })).toEqual({ ...NO_LIVE, note: 'Too many live markets are open.' });
  });

  it('says silent only while nothing has come and nothing was refused', () => {
    expect(applyEvent(NO_LIVE, { kind: 'silent' }).silent).toBe(true);
    const got = applyEvent(NO_LIVE, push({ quote: quote({ last: 1 }) }));
    expect(applyEvent(got, { kind: 'silent' })).toBe(got);
    const refused = applyEvent(NO_LIVE, { kind: 'refused', message: 'x' });
    expect(applyEvent(refused, { kind: 'silent' })).toBe(refused);
    expect(applyEvent({ ...NO_LIVE, silent: true }, push({ quote: quote({ last: 1 }) })).silent).toBe(false);
  });

  it("does not count the core's empty first push as data, but still applies its recording flag", () => {
    const a = applyEvent(NO_LIVE, EMPTY_FIRST_PUSH);
    expect(a.received).toBe(false);
    expect(a.recording).toBe(false);
    expect(applyEvent(a, push({ quote: quote({ ts: null }), recording: true }))).toMatchObject({ received: false, recording: true });
    // a silence already noted stays until real data comes
    expect(applyEvent({ ...NO_LIVE, silent: true }, EMPTY_FIRST_PUSH).silent).toBe(true);
    expect(applyEvent(a, push({ quote: quote({ ts: null }), marketStatus: { status: 'active', result: null } })).received).toBe(true);
  });

  it('counts a price, an update time or a market status as data, and volume alone as none', () => {
    for (const q of [{ last: 1 }, { yesBid: 1 }, { yesAsk: 1 }, { ts: 5 }]) {
      expect(pushHasData(msg(push({ quote: quote({ ts: null, ...q }) }))), JSON.stringify(q)).toBe(true);
    }
    expect(pushHasData(msg(push({ quote: quote({ ts: null, volume: 5, openInterest: 7 }) })))).toBe(false);
    expect(pushHasData(msg(push({ marketStatus: { status: 'active', result: null } })))).toBe(true);
    expect(pushHasData(msg(push({ marketStatus: null })))).toBe(false);
    expect(pushHasData(msg(push({ recording: true })))).toBe(false);
  });

  it('keeps counting a market as having data once it has had some', () => {
    const a = applyEvent(NO_LIVE, push({ quote: quote({ last: 4200 }) }));
    expect(applyEvent(a, EMPTY_FIRST_PUSH).received).toBe(true);
  });

  it("uses fixed phrases for the core's refusals", () => {
    expect(refusalNote('live data is not available')).toBe('Live data is not available.');
    expect(refusalNote('invalid request')).toBe('The core refused this ticker.');
    expect(refusalNote('')).toBe('The core refused this ticker.');
  });
});

describe('the order book held', () => {
  const book = (price: number): LiveBook => ({ bids: [{ price, qty: 500 }], asks: [{ price: price + 200, qty: 300 }], synced: true, reliable: true, unavailable: false });
  const pushBook = (b: LiveBook | null | undefined): LiveEvent => ({ kind: 'push', message: { type: 'live', id: 1, ticker: 'KXA-1', ...(b !== undefined ? { book: b } : {}) } });

  it('starts with no book, and stores the latest one a push carries', () => {
    expect(NO_LIVE.book).toBeNull();
    const a = applyEvent(NO_LIVE, pushBook(book(4000)));
    expect(a.book).toEqual(book(4000));
    expect(applyEvent(a, pushBook(book(4100))).book).toEqual(book(4100));
  });

  it('keeps the book on a push that carries none, and takes null when the core says it has none', () => {
    const a = applyEvent(NO_LIVE, pushBook(book(4000)));
    expect(applyEvent(a, push({ quote: quote({ last: 1 }) })).book).toEqual(book(4000));
    expect(applyEvent(a, pushBook(null)).book).toBeNull();
  });

  it('does not count a book as data: only the quote and the status make a market received', () => {
    expect(applyEvent(NO_LIVE, pushBook(book(4000))).received).toBe(false);
  });

  it('clears the book on a reset and on a refusal', () => {
    const a = applyEvent(NO_LIVE, pushBook(book(4000)));
    expect(applyEvent(a, { kind: 'reset' }).book).toBeNull();
    expect(applyEvent(a, { kind: 'refused', message: 'live data is not available' }).book).toBeNull();
  });

  it("ignores an old subscription's book, and shows none under another ticker", () => {
    const held: Held = { ticker: 'KXA-1', value: applyEvent(NO_LIVE, pushBook(book(4000))) };
    expect(holdEvent(held, 'KXB-2', pushBook(book(1000)))).toBe(held);
    expect(forTicker(held, 'KXA-1').book).toEqual(book(4000));
    expect(forTicker(held, 'KXB-2').book).toBeNull();
  });
});

describe('what is held', () => {
  const held: Held = { ticker: 'KXA-1', value: applyEvent(NO_LIVE, push({ quote: quote({ last: 4200 }) })) };
  it('ignores an event for another ticker (a late one from before a switch)', () => {
    expect(holdEvent(held, 'KXB-2', push({ quote: quote({ last: 1 }) }))).toBe(held);
    expect(holdEvent(held, 'KXA-1', { kind: 'reset' }).value).toEqual(NO_LIVE);
  });
  it('shows nothing under a ticker it is not held for', () => {
    expect(forTicker(held, 'KXA-1')).toBe(held.value);
    expect(forTicker(held, 'KXB-2')).toBe(NO_LIVE);
    expect(forTicker(held, undefined)).toBe(NO_LIVE);
  });
});

describe('priceText', () => {
  it('shows $0.0001 units as dollars with at least two decimals', () => {
    expect(priceText(4200)).toBe('$0.42');
    expect(priceText(4250)).toBe('$0.425');
    expect(priceText(4251)).toBe('$0.4251');
    expect(priceText(100)).toBe('$0.01');
    expect(priceText(1)).toBe('$0.0001');
    expect(priceText(9900)).toBe('$0.99');
    expect(priceText(9999)).toBe('$0.9999');
  });
  it('shows no price for the empty-side placeholders and for anything that is not a price', () => {
    for (const v of [0, 10000, -5, 10001, 4200.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) expect(priceText(v as number | null)).toBe(DASH);
  });
});

describe('statusText', () => {
  it('uses plain words, a dash for none, and "unknown" for a word it does not know', () => {
    expect(statusText({ status: 'active', result: null })).toBe('open');
    expect(statusText(null)).toBe(DASH);
    expect(statusText({ status: 'weird', result: null })).toBe('unknown');
    expect(statusText({ status: 'finalized', result: 'yes' })).toBe('settled (result yes)');
    expect(statusText({ status: 'finalized', result: 'scalar' })).toBe('settled');
  });
});

describe('updateTime and quoteIsOld', () => {
  // Built from local time, so the test holds in any time zone.
  const at = (h: number, m: number, sec: number): number => new Date(2026, 10, 17, h, m, sec).getTime() / 1000;
  it("shows Kalshi's update time (Unix seconds) as local HH:MM:SS, and nothing for none", () => {
    expect(updateTime(at(9, 5, 7))).toBe('09:05:07');
    expect(updateTime(at(23, 59, 59))).toBe('23:59:59');
    for (const v of [null, undefined, 0, -1, Number.NaN]) expect(updateTime(v as number | null)).toBe('');
  });
  it('calls a quote old only when its time is more than the threshold behind the page clock', () => {
    const ts = at(12, 0, 0);
    expect(quoteIsOld(ts, (ts + OLD_QUOTE_SECONDS) * 1000)).toBe(false);
    expect(quoteIsOld(ts, (ts + OLD_QUOTE_SECONDS + 1) * 1000)).toBe(true);
    expect(quoteIsOld(ts, (ts - 30) * 1000)).toBe(false); // a clock a little behind Kalshi's is not old
    expect(quoteIsOld(null, 1e15)).toBe(false);
  });
});

describe('liveView', () => {
  const TS = new Date(2026, 10, 17, 9, 5, 7).getTime() / 1000;
  const NOW = (TS + 5) * 1000;
  const fresh: LiveMarketState = applyEvent(
    NO_LIVE,
    push({ quote: quote({ last: 4200, yesBid: 0, yesAsk: 10000, ts: TS }), marketStatus: { status: 'active', result: null }, recording: true }),
  );

  it('shows the values, placeholders as no price, the update time and the recording mark while the feed is live', () => {
    expect(liveView(fresh, true, NOW)).toEqual({ last: '$0.42', bid: DASH, ask: DASH, status: 'open', recording: true, stale: false, asOf: 'as of 09:05:07', message: '' });
  });
  it('marks the values stale and hides the recording mark when the feed is not live', () => {
    const v = liveView(fresh, false, NOW);
    expect(v).toMatchObject({ stale: true, recording: false, last: '$0.42' });
    expect(v.message).toMatch(/not live/);
  });
  it('greys an old quote with a note, though the feed is live', () => {
    const v = liveView(fresh, true, (TS + OLD_QUOTE_SECONDS + 1) * 1000);
    expect(v).toMatchObject({ stale: true, last: '$0.42', asOf: 'as of 09:05:07' });
    expect(v.message).toMatch(/No update for over a minute/);
    expect(liveView(fresh, true, (TS + OLD_QUOTE_SECONDS) * 1000).stale).toBe(false);
  });
  it('shows no update time when none came, and does not call such a quote old', () => {
    const noTs = applyEvent(NO_LIVE, push({ quote: quote({ last: 4200, ts: null }) }));
    expect(liveView(noTs, true, 1e15)).toMatchObject({ asOf: '', stale: false, message: '' });
  });
  it('shows dashes and waits before any push', () => {
    expect(liveView(NO_LIVE, true, NOW)).toMatchObject({ last: DASH, bid: DASH, ask: DASH, status: DASH, stale: true, recording: false, asOf: '', message: 'Waiting for the first update.' });
    expect(liveView(NO_LIVE, false, NOW).message).toBe('Waiting for the live feed.');
  });
  it("says the ticker may not exist after silence, only while the feed is live, and shows a refusal's note", () => {
    expect(liveView({ ...NO_LIVE, silent: true }, true, NOW).message).toMatch(/not an event's/);
    expect(liveView({ ...NO_LIVE, silent: true }, false, NOW).message).toBe('Waiting for the live feed.');
    expect(liveView(applyEvent(NO_LIVE, { kind: 'refused', message: 'x' }), true, NOW).message).toBe('The core refused this ticker.');
  });
  it('does not say "may be old" when the feed is not live and nothing real has come', () => {
    expect(liveView(applyEvent(NO_LIVE, EMPTY_FIRST_PUSH), false, NOW).message).toBe('Waiting for the live feed.');
  });
  it("shows the waiting message after the core's real first push, then the silence message after the timer's event", () => {
    const afterPush = applyEvent(NO_LIVE, EMPTY_FIRST_PUSH);
    expect(liveView(afterPush, true, NOW)).toMatchObject({ last: DASH, bid: DASH, ask: DASH, status: DASH, stale: true, asOf: '', message: 'Waiting for the first update.' });
    const afterSilence = applyEvent(afterPush, { kind: 'silent' });
    expect(liveView(afterSilence, true, NOW)).toMatchObject({ stale: true, message: "No data came for this ticker. Check it is a market's ticker, not an event's: a market adds a suffix, such as -IND or -T50." });
  });
  it('shows no price for a quote that has not carried one', () => {
    const state = applyEvent(applyEvent(NO_LIVE, push({ marketStatus: { status: 'active', result: null } })), push({ recording: false }));
    const v = liveView(state, true, NOW);
    expect([v.last, v.bid, v.ask]).toEqual([DASH, DASH, DASH]);
    expect(v.status).toBe('open');
  });
});

describe('the catalog status', () => {
  const NOW = 1_700_000_000_000;
  const known = (status: string, result: string | null = null) => ({ kind: 'catalog', outcome: { kind: 'known', status: { status, result } } }) as const;
  it('shows the catalog status when no push carried one, even before the first live push', () => {
    const state = applyEvent(NO_LIVE, known('active'));
    expect(effectiveStatus(state)).toEqual({ status: 'active', result: null });
    expect(liveView(state, true, NOW).status).toBe('open');
    expect(liveView(applyEvent(NO_LIVE, known('finalized', 'yes')), true, NOW).status).toBe('settled (result yes)');
  });
  it("lets the live status win over the catalog's, whichever came first", () => {
    const live = push({ quote: quote({ last: 4200 }), marketStatus: { status: 'inactive', result: null } });
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, known('active')), live))?.status).toBe('inactive');
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, live), known('active')))?.status).toBe('inactive');
  });
  it('falls back to the catalog when a push carries no status, and to a dash with neither', () => {
    const state = applyEvent(applyEvent(NO_LIVE, known('closed')), push({ quote: quote({ last: 4200 }) }));
    expect(liveView(state, true, NOW).status).toBe('closed, awaiting settlement');
    expect(effectiveStatus(NO_LIVE)).toBeNull();
    expect(liveView(NO_LIVE, true, NOW).status).toBe(DASH);
    expect(liveView(applyEvent(NO_LIVE, { kind: 'catalog', outcome: { kind: 'none' } }), true, NOW).status).toBe(DASH);
    expect(liveView(applyEvent(NO_LIVE, { kind: 'catalog', outcome: { kind: 'known', status: null } }), true, NOW).status).toBe(DASH);
  });
  it('clears the catalog answer on a reset (the watch asks again on the next port), and keeps it on a refusal', () => {
    const live = applyEvent(applyEvent(NO_LIVE, known('active')), push({ quote: quote({ last: 4200 }) }));
    expect(applyEvent(live, { kind: 'reset' })).toEqual(NO_LIVE);
    expect(applyEvent(live, { kind: 'refused', message: 'x' }).catalog.kind).toBe('known');
  });
  it("never puts an older catalog status over Kalshi's word: a push that takes its status back clears the catalog's too", () => {
    const held = applyEvent(applyEvent(NO_LIVE, known('active')), push({ quote: quote({ last: 4200 }), marketStatus: { status: 'closed', result: null } }));
    expect(effectiveStatus(held)?.status).toBe('closed');
    const gone = applyEvent(held, push({ marketStatus: null }));
    expect(gone.catalog).toEqual({ kind: 'none' });
    expect(effectiveStatus(gone)).toBeNull();
    // The hub's all-null first push, with no status held before it, leaves the catalog's answer alone.
    expect(applyEvent(applyEvent(NO_LIVE, known('active')), EMPTY_FIRST_PUSH).catalog.kind).toBe('known');
    // A push that does not carry a status at all (undefined) leaves both alone.
    expect(applyEvent(held, push({ recording: true })).catalog.kind).toBe('known');
  });
  it("shows the catalog's result for a settled market whose live status has none", () => {
    const live = (status: string, result: string | null) => push({ quote: quote({ last: 4200 }), marketStatus: { status, result } });
    const a = applyEvent(applyEvent(NO_LIVE, known('finalized', 'yes')), live('finalized', null));
    expect(effectiveStatus(a)).toEqual({ status: 'finalized', result: 'yes' });
    expect(liveView(a, true, NOW).status).toBe('settled (result yes)');
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, known('finalized', 'no')), live('determined', null)))).toEqual({ status: 'determined', result: 'no' });
    // Not a settled live status, a catalog that is not settled, or a live result already there: the live status stands.
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, known('finalized', 'yes')), live('active', null)))).toEqual({ status: 'active', result: null });
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, known('active', 'yes')), live('finalized', null)))).toEqual({ status: 'finalized', result: null });
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, known('finalized', 'yes')), live('finalized', 'no')))).toEqual({ status: 'finalized', result: 'no' });
    expect(effectiveStatus(applyEvent(applyEvent(NO_LIVE, known('finalized', null)), live('finalized', null)))).toEqual({ status: 'finalized', result: null });
  });
  it('says at once that the ticker is not a market when Kalshi has no such market, until data comes', () => {
    const unknown = applyEvent(NO_LIVE, { kind: 'catalog', outcome: { kind: 'unknown' } });
    expect(liveView(unknown, true, NOW).message).toMatch(/not an event's/);
    expect(liveView(unknown, false, NOW).message).toMatch(/not an event's/);
    expect(liveView(applyEvent(unknown, push({ quote: quote({ last: 4200, ts: null }) })), true, NOW).message).toBe('');
  });
  it('does not call a market the catalog knows a mistyped ticker after the silence', () => {
    const state = applyEvent(applyEvent(NO_LIVE, known('active')), { kind: 'silent' });
    expect(liveView(state, true, NOW).message).toBe('Waiting for the first update.');
  });
});
