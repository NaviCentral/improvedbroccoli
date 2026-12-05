import { describe, expect, it } from 'vitest';
import { FAIR_METHODS, MAX_DRAWINGS, MAX_OWNER_PROBABILITY, MAX_PROBABILITY_VALUES } from './index';
import { MAX_EVENT_HISTORY_SLOTS, MAX_PERP_CANDLE_BARS, MAX_PERP_FUNDING_DAYS, MAX_PERP_PREMIUM_SEC, MAX_NAME_LENGTH, MAX_TICKER_LENGTH, isTicker, parseSettings, parseUiMessage } from './validate';

describe('isTicker', () => {
  it('takes a letter or digit first, then letters, digits, dots, underscores and hyphens, up to the limit', () => {
    for (const t of ['A', 'KXHIGHNY-26NOV13-T58', 'a.b_c-d', '9x', 'A' + 'a'.repeat(MAX_TICKER_LENGTH - 1)]) expect(isTicker(t)).toBe(true);
    for (const t of ['', '-X', '.X', '_X', 'a b', 'a/b', '../x', 'a'.repeat(MAX_TICKER_LENGTH + 1), 5, null, undefined, ['A']]) expect(isTicker(t)).toBe(false);
  });
});

const ok = (data: unknown) => {
  const r = parseUiMessage(data);
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r.message;
};
const bad = (data: unknown): string => {
  const r = parseUiMessage(data);
  if (r.ok) throw new Error('expected a rejection');
  return r.reason;
};

describe('parseUiMessage', () => {
  it('accepts each message type', () => {
    expect(ok({ type: 'search', id: 1, text: 'cup final', limit: 20 })).toEqual({ type: 'search', id: 1, text: 'cup final', limit: 20 });
    expect(ok({ type: 'market', id: 2, ticker: 'KXTEST-26JAN01-T50', refresh: true })).toMatchObject({ type: 'market', refresh: true });
    expect(ok({ type: 'candles', id: 3, ticker: 'KXTEST', periodMinutes: 60, fromTs: 100, toTs: 200 })).toMatchObject({ periodMinutes: 60 });
    expect(ok({ type: 'cancel', id: 4 })).toEqual({ type: 'cancel', id: 4 });
  });

  it('keeps only the known fields, so extra properties never travel on', () => {
    const m = ok({ type: 'cancel', id: 4, __proto__: { x: 1 }, extra: 'x' });
    expect(Object.keys(m)).toEqual(['type', 'id']);
  });

  it('rejects things that are not objects, or have no usable type or id', () => {
    for (const v of [null, undefined, 5, 'search', [], [1, 2]]) expect(bad(v)).toBe('not an object');
    expect(bad({ id: 1 })).toBe('no type');
    expect(bad({ type: 7, id: 1 })).toBe('no type');
    for (const id of [undefined, -1, 1.5, NaN, Infinity, 2 ** 31, '1', null]) expect(bad({ type: 'cancel', id })).toContain('bad id');
  });

  it('rejects an unknown type without echoing a long one', () => {
    expect(bad({ type: 'subscribe', id: 1 })).toBe('unknown type "subscribe"');
    expect(bad({ type: 'x'.repeat(500), id: 1 }).length).toBeLessThan(60);
  });

  it('refuses the template and research messages that were taken out, as unknown types, so a later re-add is noticed', () => {
    for (const type of ['templates-load', 'template-save', 'template-delete', 'workspace-save-current', 'workspace-save-named', 'workspace-delete', 'workspace-rename', 'research-get', 'research-ask', 'research-approve']) expect(bad({ type, id: 1 }), type).toBe(`unknown type "${type}"`);
  });

  it('tells the caller which request was bad, but only when its type and id were sound', () => {
    expect(parseUiMessage({ type: 'market', id: 7, ticker: 'bad ticker', refresh: true })).toMatchObject({ ok: false, id: 7 });
    expect(parseUiMessage({ type: 'candles', id: 8, ticker: 'KX', periodMinutes: 7, fromTs: 1, toTs: 2 })).toMatchObject({ ok: false, id: 8 });
    expect(parseUiMessage({ type: 'search', id: -1, text: '', limit: 1 })).toEqual({ ok: false, reason: 'search: bad id' });
    expect(parseUiMessage({ type: 'nope', id: 7 })).not.toHaveProperty('id');
  });

  it('only echoes a short, known type', () => {
    expect(bad({ type: 'x'.repeat(5_000_000) }).length).toBeLessThan(60);
    const forged = bad({ type: 'cancel' + String.fromCharCode(10) + 'FORGED LOG LINE', id: 1 });
    expect(forged).not.toContain(String.fromCharCode(10)); // no new log line can be started
    expect(forged).toBe('unknown type "cancel?FORGED LOG LINE"');
    expect(bad({ type: 'x'.repeat(5_000_000), id: 'not an id' })).toMatch(/^unknown type/);
  });

  it('allows a ticker of exactly the limit, and not one more', () => {
    expect(ok({ type: 'market', id: 1, ticker: 'K'.repeat(100), refresh: false })).toBeDefined();
    expect(bad({ type: 'market', id: 1, ticker: 'K'.repeat(101), refresh: false })).toContain('ticker');
    expect(ok({ type: 'search', id: 1, text: 'x'.repeat(200), limit: 1 })).toBeDefined();
    expect(bad({ type: 'search', id: 1, text: 'x'.repeat(201), limit: 1 })).toContain('text');
  });

  it('checks search text and limit', () => {
    expect(bad({ type: 'search', id: 1, text: 5, limit: 10 })).toContain('text');
    expect(bad({ type: 'search', id: 1, text: 'x'.repeat(201), limit: 10 })).toContain('text');
    for (const limit of [0, 101, 1.5, '10', undefined]) expect(bad({ type: 'search', id: 1, text: 'a', limit })).toContain('limit');
    expect(ok({ type: 'search', id: 1, text: '', limit: 1 })).toBeDefined(); // empty text is allowed; the store returns nothing
  });

  it('checks tickers', () => {
    for (const ticker of ['', ' KX', 'KX TEST', "KX'; DROP", 'KX/../x', '-KX', 'K'.repeat(101), 5, null, undefined, '../x']) {
      expect(bad({ type: 'market', id: 1, ticker, refresh: false })).toContain('ticker');
      expect(bad({ type: 'candles', id: 1, ticker, periodMinutes: 60, fromTs: 1, toTs: 2 })).toContain('ticker');
    }
    expect(ok({ type: 'market', id: 1, ticker: 'KXBTC-26JAN01.5_a-b', refresh: false })).toBeDefined();
  });

  it('checks the refresh flag', () => {
    for (const refresh of [1, 'true', undefined, null]) expect(bad({ type: 'market', id: 1, ticker: 'KX', refresh })).toContain('refresh');
  });

  it('checks the period and the range', () => {
    for (const periodMinutes of [0, 7, 45, 1441, '60', undefined]) {
      expect(bad({ type: 'candles', id: 1, ticker: 'KX', periodMinutes, fromTs: 1, toTs: 2 })).toContain('period');
    }
    for (const [fromTs, toTs] of [[2, 1], [1, 1], [-1, 5], [1.5, 5], [1, 5e9], [NaN, 5], ['1', 5], [undefined, 5]]) {
      expect(bad({ type: 'candles', id: 1, ticker: 'KX', periodMinutes: 60, fromTs, toTs })).toContain('range');
    }
  });
});

describe('the live messages', () => {
  it('accepts a live subscription and its end', () => {
    expect(ok({ type: 'live-subscribe', id: 5, ticker: 'KXTEST-26JAN01-T50', periodMinutes: 1, book: true })).toEqual({ type: 'live-subscribe', id: 5, ticker: 'KXTEST-26JAN01-T50', periodMinutes: 1, book: true });
    expect(ok({ type: 'live-unsubscribe', id: 5 })).toEqual({ type: 'live-unsubscribe', id: 5 });
  });

  it('refuses a bad ticker, period or book flag, and says which id was meant', () => {
    expect(bad({ type: 'live-subscribe', id: 5, ticker: 'x y', periodMinutes: 1, book: true })).toBe('live-subscribe: bad ticker');
    expect(bad({ type: 'live-subscribe', id: 5, ticker: 'KX', periodMinutes: 7, book: true })).toBe('live-subscribe: bad period');
    expect(bad({ type: 'live-subscribe', id: 5, ticker: 'KX', periodMinutes: 60, book: 'yes' })).toBe('live-subscribe: bad book');
    expect(bad({ type: 'live-subscribe', ticker: 'KX', periodMinutes: 60, book: true })).toBe('live-subscribe: bad id');
    const r = parseUiMessage({ type: 'live-subscribe', id: 7, ticker: '../x', periodMinutes: 60, book: true });
    expect(r).toMatchObject({ ok: false, id: 7 });
  });

  it('keeps only the known fields', () => {
    expect(Object.keys(ok({ type: 'live-subscribe', id: 5, ticker: 'KX', periodMinutes: 60, book: false, extra: 1 }))).toEqual(['type', 'id', 'ticker', 'periodMinutes', 'book']);
  });
});

describe('the optional bars and bookLevels of a live subscription', () => {
  const base = { type: 'live-subscribe', id: 5, ticker: 'KX', periodMinutes: 60, book: true };
  it('are optional and kept when given', () => {
    expect(ok(base)).toEqual(base);
    expect(ok({ ...base, bars: false, bookLevels: 120 })).toEqual({ ...base, bars: false, bookLevels: 120 });
    expect(ok({ ...base, bars: true })).toEqual({ ...base, bars: true });
  });
  it('are checked: bars a boolean, bookLevels a whole number from 1 to 200', () => {
    expect(bad({ ...base, bars: 'no' })).toBe('live-subscribe: bad bars');
    for (const levels of [0, -1, 201, 1.5, '20', null]) expect(bad({ ...base, bookLevels: levels })).toBe('live-subscribe: bad bookLevels');
    expect(ok({ ...base, bookLevels: 200 })).toMatchObject({ bookLevels: 200 });
    expect(ok({ ...base, bookLevels: 1 })).toMatchObject({ bookLevels: 1 });
  });
});

describe('the optional record flag of a live subscription', () => {
  const base = { type: 'live-subscribe', id: 5, ticker: 'KX', periodMinutes: 60, book: false, bars: false };
  it('is absent when not given, and kept when true or false', () => {
    expect(ok(base)).toStrictEqual(base);
    expect(ok({ ...base, record: true })).toStrictEqual({ ...base, record: true });
    expect(ok({ ...base, record: false })).toStrictEqual({ ...base, record: false });
  });
  it('is refused when it is not a boolean', () => {
    for (const record of ['true', 1, 0, null]) expect(bad({ ...base, record })).toBe('live-subscribe: bad record');
  });
});

describe('the event subscription messages', () => {
  const sub = { type: 'event-subscribe', id: 5, eventTicker: 'KXSYNBUSY-TODAY', record: false };

  it('accepts an event subscription and its end', () => {
    expect(ok(sub)).toEqual(sub);
    expect(ok({ ...sub, record: true })).toEqual({ ...sub, record: true });
    expect(ok({ type: 'event-unsubscribe', id: 5 })).toEqual({ type: 'event-unsubscribe', id: 5 });
    expect(ok({ ...sub, eventTicker: 'K'.repeat(100) })).toMatchObject({ eventTicker: 'K'.repeat(100) });
  });

  it('checks the event ticker as a market ticker is checked, and says which id was meant', () => {
    for (const eventTicker of ['', ' KX', 'KX TEST', "KX'; DROP", 'KX/../x', '-KX', 'K'.repeat(101), 5, null, undefined, '../x']) {
      expect(parseUiMessage({ ...sub, eventTicker })).toEqual({ ok: false, reason: 'event-subscribe: bad eventTicker', id: 5 });
    }
    expect(bad({ ...sub, ticker: 'KXSYNBUSY-TODAY', eventTicker: undefined })).toBe('event-subscribe: bad eventTicker'); // a market's field is not an event's
  });

  it('requires the record flag, as a boolean', () => {
    for (const record of [undefined, null, 'false', 0, 1]) expect(bad({ ...sub, record })).toBe('event-subscribe: bad record');
  });

  it('refuses a bad id for either', () => {
    for (const id of [-1, 1.5, '5', undefined]) {
      expect(bad({ ...sub, id })).toBe('event-subscribe: bad id');
      expect(bad({ type: 'event-unsubscribe', id })).toBe('event-unsubscribe: bad id');
    }
  });

  it('keeps only the known fields', () => {
    expect(Object.keys(ok({ ...sub, extra: 1, ticker: 'KX', periodMinutes: 60 }))).toEqual(['type', 'id', 'eventTicker', 'record']);
    expect(Object.keys(ok({ type: 'event-unsubscribe', id: 5, eventTicker: 'KX' }))).toEqual(['type', 'id']);
  });
});

describe('the watchlist-visible message', () => {
  it('accepts a list name and a boolean, and nothing else', () => {
    expect(ok({ type: 'watchlist-visible', id: 1, name: 'Games', visible: false })).toEqual({ type: 'watchlist-visible', id: 1, name: 'Games', visible: false });
    expect(ok({ type: 'watchlist-visible', id: 1, name: 'Games', visible: true })).toMatchObject({ visible: true });
    for (const name of ['', ' padded', 'x'.repeat(61), 5, null, undefined]) expect(bad({ type: 'watchlist-visible', id: 1, name, visible: true })).toBe('watchlist-visible: bad name');
    for (const visible of ['true', 1, 0, null, undefined]) expect(bad({ type: 'watchlist-visible', id: 1, name: 'A', visible })).toBe('watchlist-visible: bad visible');
  });
});

describe('the browser, watchlist and status messages', () => {
  const browse = { type: 'browse', id: 1, text: 'senate', category: 'Politics', status: 'open', closing: 'day', sort: 'volume', offset: 0, limit: 50 };

  it('accepts a browse request, with or without a category', () => {
    expect(ok(browse)).toEqual(browse);
    expect(ok({ ...browse, category: null, text: '' })).toMatchObject({ category: null, text: '' });
    expect(ok({ ...browse, status: 'all', closing: 'any', sort: 'closing', offset: 5000, limit: 100 })).toMatchObject({ status: 'all', offset: 5000, limit: 100 });
  });

  it('checks each field of a browse request, and names the one that is wrong', () => {
    expect(bad({ ...browse, text: 5 })).toBe('browse: bad text');
    expect(bad({ ...browse, text: 'x'.repeat(201) })).toBe('browse: bad text');
    for (const category of ['', 5, 'x'.repeat(101), undefined]) expect(bad({ ...browse, category })).toBe('browse: bad category');
    for (const status of ['', 'active', 'OPEN', null]) expect(bad({ ...browse, status })).toBe('browse: bad status');
    for (const closing of ['', 'month', null]) expect(bad({ ...browse, closing })).toBe('browse: bad closing');
    for (const sort of ['', 'price', null]) expect(bad({ ...browse, sort })).toBe('browse: bad sort');
    for (const offset of [-1, 5001, 1.5, '0', null]) expect(bad({ ...browse, offset })).toBe('browse: bad offset');
    for (const limit of [0, 101, 1.5, '50', null]) expect(bad({ ...browse, limit })).toBe('browse: bad limit');
    expect(parseUiMessage({ ...browse, limit: 0 })).toMatchObject({ ok: false, id: 1 });
  });

  it('accepts the requests that carry only an id, and keeps only the known fields', () => {
    for (const type of ['categories', 'watchlist-load', 'status-subscribe', 'status-unsubscribe']) expect(ok({ type, id: 3, extra: 1 })).toEqual({ type, id: 3 });
  });

  it('checks the tickers of a market-rows request: at most 100, each a ticker', () => {
    expect(ok({ type: 'market-rows', id: 1, tickers: ['KXA-1', 'KXB-2'] })).toEqual({ type: 'market-rows', id: 1, tickers: ['KXA-1', 'KXB-2'] });
    expect(ok({ type: 'market-rows', id: 1, tickers: [] })).toMatchObject({ tickers: [] });
    expect(bad({ type: 'market-rows', id: 1, tickers: Array.from({ length: 101 }, (_, i) => `KX-${i}`) })).toBe('market-rows: bad tickers');
    for (const tickers of ['KXA-1', [5], ['a b'], ['../x'], [''], null]) expect(bad({ type: 'market-rows', id: 1, tickers })).toBe('market-rows: bad tickers');
  });

  it('accepts and checks the watchlist changes', () => {
    expect(ok({ type: 'watchlist-create', id: 1, name: 'Games' })).toEqual({ type: 'watchlist-create', id: 1, name: 'Games' });
    expect(ok({ type: 'watchlist-delete', id: 1, name: 'Games' })).toEqual({ type: 'watchlist-delete', id: 1, name: 'Games' });
    expect(ok({ type: 'watchlist-rename', id: 1, name: 'A', newName: 'B' })).toEqual({ type: 'watchlist-rename', id: 1, name: 'A', newName: 'B' });
    expect(ok({ type: 'watchlist-add', id: 1, list: 'A', ticker: 'KXA-1' })).toMatchObject({ list: 'A', ticker: 'KXA-1' });
    expect(ok({ type: 'watchlist-remove', id: 1, list: 'A', ticker: 'KXA-1' })).toMatchObject({ type: 'watchlist-remove' });
    expect(ok({ type: 'watchlist-record', id: 1, list: 'A', ticker: 'KXA-1', record: true })).toMatchObject({ record: true });
    for (const name of ['', ' x', 'x ', 'a\nb', 'a' + '\0' + 'b', 'x'.repeat(61), 5, null]) {
      expect(bad({ type: 'watchlist-create', id: 1, name })).toBe('watchlist-create: bad name');
      expect(bad({ type: 'watchlist-delete', id: 1, name })).toBe('watchlist-delete: bad name');
      expect(bad({ type: 'watchlist-rename', id: 1, name, newName: 'B' })).toBe('watchlist-rename: bad name');
      expect(bad({ type: 'watchlist-add', id: 1, list: name, ticker: 'KXA-1' })).toBe('watchlist-add: bad list');
      expect(bad({ type: 'watchlist-record', id: 1, list: name, ticker: 'KXA-1', record: true })).toBe('watchlist-record: bad list');
    }
    for (const name of ['x'.repeat(MAX_NAME_LENGTH), 'Zürich – game 1']) expect(ok({ type: 'watchlist-create', id: 1, name })).toMatchObject({ name });
    for (const ticker of ['', 'a b', '../x', 5, null]) {
      expect(bad({ type: 'watchlist-add', id: 1, list: 'A', ticker })).toBe('watchlist-add: bad ticker');
      expect(bad({ type: 'watchlist-remove', id: 1, list: 'A', ticker })).toBe('watchlist-remove: bad ticker');
      expect(bad({ type: 'watchlist-record', id: 1, list: 'A', ticker, record: true })).toBe('watchlist-record: bad ticker');
    }
    for (const record of ['yes', 1, null, undefined]) expect(bad({ type: 'watchlist-record', id: 1, list: 'A', ticker: 'KXA-1', record })).toBe('watchlist-record: bad record');
  });
});


describe('the settings and band messages', () => {
  const settings = { snapshotIntervalSec: 60, tradesDays: 365, snapshotFullDays: 14, snapshotThinDays: 180, renderer: 'onlyWhenVisible', upDownColors: 'green-red', bankroll: null, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035, gridColumns: null, valueAgainst: 'fair', replaceDefault: 'replace', alertSounds: true };

  it('accepts a settings load and a complete, usable save, keeping only the known fields', () => {
    expect(ok({ type: 'settings-load', id: 1 })).toEqual({ type: 'settings-load', id: 1 });
    expect(ok({ type: 'settings-save', id: 2, settings })).toEqual({ type: 'settings-save', id: 2, settings });
    expect(ok({ type: 'settings-save', id: 2, settings: { ...settings, extra: 1 } })).toEqual({ type: 'settings-save', id: 2, settings });
    expect(ok({ type: 'settings-save', id: 2, settings: { ...settings, snapshotIntervalSec: 15, snapshotFullDays: 1, snapshotThinDays: 1, tradesDays: 7, renderer: 'always' } })).toMatchObject({ settings: { snapshotIntervalSec: 15, renderer: 'always' } });
    expect(ok({ type: 'settings-save', id: 2, settings: { ...settings, snapshotIntervalSec: 300, tradesDays: 3650, snapshotFullDays: 365, snapshotThinDays: 3650 } })).toMatchObject({ settings: { snapshotIntervalSec: 300, snapshotThinDays: 3650 } });
  });

  it('accepts the value settings at and between their limits, and a typed bankroll or none', () => {
    const save = (change: Record<string, unknown>) => ok({ type: 'settings-save', id: 2, settings: { ...settings, ...change } });
    expect(save({ bankroll: 1_000_000, kellyFraction: 0.01, spreadThreshold: 100, referenceSize: 100 })).toMatchObject({ settings: { bankroll: 1_000_000, kellyFraction: 0.01, spreadThreshold: 100, referenceSize: 100 } });
    expect(save({ bankroll: 10_000_000_000_000, kellyFraction: 1, spreadThreshold: 5000, referenceSize: 100_000 })).toMatchObject({ settings: { bankroll: 10_000_000_000_000, kellyFraction: 1, spreadThreshold: 5000, referenceSize: 100_000 } });
    expect(save({ bankroll: 2_500_000_000, kellyFraction: 0.333, spreadThreshold: 250 })).toMatchObject({ settings: { bankroll: 2_500_000_000, kellyFraction: 0.333, spreadThreshold: 250 } });
    expect(save({ bankroll: null })).toMatchObject({ settings: { bankroll: null } });
    for (const interestRate of [0, 0.2, 0.035, 0.0001]) expect(save({ interestRate })).toMatchObject({ settings: { interestRate } });
  });

  it('refuses a save with a setting that is missing, of the wrong kind, out of range, or a thin period shorter than the full one', () => {
    const none = 'settings-save: bad settings';
    for (const s of [undefined, null, 5, 'x', [], {}]) expect(bad({ type: 'settings-save', id: 1, settings: s })).toBe(none);
    // Every setting must be there but the up and down colors: a set without them was saved before they existed (the next test).
    // The five value settings must be named in a save (null is a real bankroll, so only a missing one is refused), though a file without them is read (below).
    // The page's settings came later too (below), so a save may leave them out as it may the colors.
    for (const key of Object.keys(settings).filter((k) => !['upDownColors', 'gridColumns', 'valueAgainst', 'replaceDefault', 'alertSounds'].includes(k))) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, [key]: undefined } })).toBe(none);
    for (const snapshotIntervalSec of [14, 301, 60.5, '60', NaN, Infinity, -60]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, snapshotIntervalSec } })).toBe(none);
    for (const tradesDays of [6, 3651, 1.5, '365']) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, tradesDays } })).toBe(none);
    for (const snapshotFullDays of [0, 366, 14.5]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, snapshotFullDays } })).toBe(none);
    expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, snapshotFullDays: 20, snapshotThinDays: 19 } })).toBe(none);
    expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, snapshotThinDays: 3651 } })).toBe(none);
    for (const renderer of ['', 'visible', 'ALWAYS', 1, null]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, renderer } })).toBe(none);
    for (const bankroll of [0, 999_999, 10_000_000_000_001, 1_000_000.5, '1000000', NaN, Infinity, true, {}]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, bankroll } })).toBe(none);
    for (const kellyFraction of [0, 0.009, 1.001, 1.01, -0.25, NaN, Infinity, -Infinity, '0.25', null, true]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, kellyFraction } })).toBe(none);
    for (const spreadThreshold of [99, 0, 5001, 150.5, NaN, Infinity, '1000', null]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, spreadThreshold } })).toBe(none);
    for (const referenceSize of [99, 0, 100_001, 100.5, NaN, Infinity, '100', null]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, referenceSize } })).toBe(none);
    for (const interestRate of [-0.001, 0.2001, 1, 3.5, NaN, Infinity, -Infinity, '0.035', null, true, {}]) expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, interestRate } })).toBe(none);
    for (const upDownColors of ['', 'blue', 'red-green', 'orange-blue', 'Blue-Orange', ' green-red', 1, 0, false, null, {}, ['blue-orange']]) {
      expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, upDownColors } })).toBe(none);
      expect(parseSettings({ ...settings, upDownColors })).toBeUndefined(); // the file's reader too: nothing is kept from the set
    }
  });

  it('reads a set saved before the value settings existed with their defaults, and refuses the ones that are there but unusable (the file reader)', () => {
    const older: Record<string, unknown> = { ...settings };
    for (const key of ['bankroll', 'kellyFraction', 'spreadThreshold', 'referenceSize', 'interestRate']) delete older[key];
    expect(parseSettings(older)).toEqual({ ...older, bankroll: null, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 }); // an older settings.json is not damage
    expect(parseSettings({ ...older, bankroll: undefined })).toMatchObject({ bankroll: null });
    expect(parseSettings({ ...settings, bankroll: 5_000_000 })).toMatchObject({ bankroll: 5_000_000 });
    expect(parseSettings({ ...older, kellyFraction: 0.5 })).toMatchObject({ kellyFraction: 0.5, spreadThreshold: 1000, interestRate: 0.035 });
    expect(parseSettings({ ...older, interestRate: 0 })).toMatchObject({ interestRate: 0 }); // 0 is a real rate, not a missing one
    expect(parseSettings({ ...older, interestRate: 0.2 })).toMatchObject({ interestRate: 0.2 });
    expect(parseSettings({ ...older, interestRate: undefined })).toMatchObject({ interestRate: 0.035 });
    for (const change of [{ bankroll: 5 }, { bankroll: '5000000' }, { kellyFraction: 2 }, { kellyFraction: NaN }, { spreadThreshold: 99 }, { referenceSize: 100.5 }, { referenceSize: null }, { interestRate: 0.21 }, { interestRate: -0.01 }, { interestRate: NaN }, { interestRate: Infinity }, { interestRate: '0.035' }, { interestRate: null }]) {
      expect(parseSettings({ ...older, ...change })).toBeUndefined();
    }
  });

  it('reads a set saved before the up and down colors existed with green and red, and keeps either pair it is given', () => {
    const older: Record<string, unknown> = { ...settings, renderer: 'always' };
    delete older.upDownColors;
    expect(parseSettings(older)).toEqual({ ...older, upDownColors: 'green-red' }); // an older settings.json is not damage
    expect(ok({ type: 'settings-save', id: 2, settings: older })).toEqual({ type: 'settings-save', id: 2, settings: { ...older, upDownColors: 'green-red' } });
    expect(parseSettings({ ...older, upDownColors: undefined })).toEqual({ ...older, upDownColors: 'green-red' }); // undefined is absent, as for the other optional fields
    for (const upDownColors of ['green-red', 'blue-orange']) {
      expect(parseSettings({ ...settings, upDownColors })).toEqual({ ...settings, upDownColors });
      expect(ok({ type: 'settings-save', id: 2, settings: { ...settings, upDownColors } })).toEqual({ type: 'settings-save', id: 2, settings: { ...settings, upDownColors } });
    }
  });

  it('reads the page settings, defaults them when absent (an older file or a save without them) and refuses what is there but unusable', () => {
    const page = { gridColumns: ['price', 'value'], valueAgainst: 'mine', replaceDefault: 'new', alertSounds: false };
    const older: Record<string, unknown> = { ...settings };
    for (const key of Object.keys(page)) delete older[key];
    expect(parseSettings(older)).toEqual({ ...older, gridColumns: null, valueAgainst: 'fair', replaceDefault: 'replace', alertSounds: true });
    expect(ok({ type: 'settings-save', id: 2, settings: older })).toMatchObject({ settings: { gridColumns: null, valueAgainst: 'fair', replaceDefault: 'replace', alertSounds: true } });
    expect(parseSettings({ ...settings, ...page })).toEqual({ ...settings, ...page });
    expect(parseSettings({ ...settings, gridColumns: [] })).toMatchObject({ gridColumns: [] });
    const given = ['a', 'b'];
    expect((parseSettings({ ...settings, gridColumns: given }) as { gridColumns: string[] }).gridColumns).not.toBe(given); // a copy: nothing is shared with the caller
    expect(parseSettings({ ...settings, gridColumns: Array.from({ length: 30 }, (_, i) => 'c' + i) })).toBeDefined();
    expect(parseSettings({ ...settings, gridColumns: ['x'.repeat(40)] })).toBeDefined();
    for (const change of [
      { gridColumns: Array.from({ length: 31 }, (_, i) => 'c' + i) }, { gridColumns: ['x'.repeat(41)] }, { gridColumns: [''] }, { gridColumns: ['a', 'a'] }, { gridColumns: [1] }, { gridColumns: 'a' }, { gridColumns: {} },
      { valueAgainst: 'both' }, { valueAgainst: null }, { valueAgainst: 1 }, { replaceDefault: 'tab' }, { replaceDefault: null }, { alertSounds: 'yes' }, { alertSounds: 1 }, { alertSounds: null },
    ]) {
      expect(parseSettings({ ...settings, ...change })).toBeUndefined();
      expect(bad({ type: 'settings-save', id: 1, settings: { ...settings, ...change } })).toBe('settings-save: bad settings');
    }
  });

  const band = { type: 'band', id: 1, ticker: 'KXA-1', periodMinutes: 60, fromTs: 1000, toTs: 2000 };

  it('accepts a band request and checks each field of it', () => {
    expect(ok(band)).toEqual(band);
    expect(bad({ ...band, ticker: '' })).toBe('band: bad ticker');
    expect(bad({ ...band, ticker: 'a b' })).toBe('band: bad ticker');
    for (const periodMinutes of [0, 7, '60', null]) expect(bad({ ...band, periodMinutes })).toBe('band: bad period');
    for (const range of [{ fromTs: 2000, toTs: 2000 }, { fromTs: 3000, toTs: 2000 }, { fromTs: -1, toTs: 2000 }, { fromTs: 1000.5, toTs: 2000 }, { fromTs: 1000, toTs: 4_102_444_801 }]) expect(bad({ ...band, ...range })).toBe('band: bad range');
  });
});

describe('the event ladder messages', () => {
  const history = { type: 'event-history', id: 4, seriesTicker: 'KXHIGHNY', eventTicker: 'KXHIGHNY-26NOV12', periodMinutes: 60, fromTs: 1_000_000, toTs: 1_036_000 };
  const longest = 'A' + 'a'.repeat(MAX_TICKER_LENGTH - 1);

  it('accepts the ledger export\'s request, which names nothing but its id (Kenning\'s decision 66)', () => {
    expect(ok({ type: 'ledger-export', id: 6 })).toStrictEqual({ type: 'ledger-export', id: 6 });
    for (const action of ['start', 'status', 'cancel']) expect(ok({ type: 'records-backfill', id: 7, action })).toStrictEqual({ type: 'records-backfill', id: 7, action });
    for (const action of ['go', undefined, 1]) expect(bad({ type: 'records-backfill', id: 7, action })).toBe('records-backfill: bad action');
    // The year's figures (the records phase's step 3): a year from 2000 to 2100, or null for the current one; the interest as typed, or null.
    for (const year of [null, 2000, 2026, 2100]) expect(ok({ type: 'records-year', id: 8, year })).toStrictEqual({ type: 'records-year', id: 8, year });
    for (const year of [undefined, 1999, 2101, 2026.5, '2026']) expect(bad({ type: 'records-year', id: 8, year })).toBe('records-year: bad year');
    for (const amount of [null, '0', '12.34', '12.3', '999999999.99']) expect(ok({ type: 'records-interest', id: 9, year: 2026, amount })).toStrictEqual({ type: 'records-interest', id: 9, year: 2026, amount });
    for (const amount of [undefined, '', '-1', '12.345', '1,000', '1e3', '$5', 12.34, '1234567890']) expect(bad({ type: 'records-interest', id: 9, year: 2026, amount })).toBe('records-interest: bad amount');
    for (const year of [null, 1999, '2026']) expect(bad({ type: 'records-interest', id: 9, year, amount: '1' })).toBe('records-interest: bad year');
    // The check against Kalshi's file (the records phase's step 4): a year, and the file's text up to 20 MB.
    expect(ok({ type: 'records-check', id: 10, year: 2026, csv: 'a,b\n' })).toStrictEqual({ type: 'records-check', id: 10, year: 2026, csv: 'a,b\n' });
    for (const csv of [undefined, null, 5, 'x'.repeat(20_000_001)]) expect(bad({ type: 'records-check', id: 10, year: 2026, csv })).toBe('records-check: bad csv');
    for (const year of [null, 1999, '2026']) expect(bad({ type: 'records-check', id: 10, year, csv: '' })).toBe('records-check: bad year');
    // The Form 8949 export (the records phase's step 5): a year from 2000 to 2100.
    expect(ok({ type: 'records-8949', id: 11, year: 2026 })).toStrictEqual({ type: 'records-8949', id: 11, year: 2026 });
    for (const year of [undefined, null, 1999, 2101, '2026']) expect(bad({ type: 'records-8949', id: 11, year })).toBe('records-8949: bad year');
  });

  it('accepts a series panel\'s request and a followed series\' look, each naming a series by the ticker rule (Kenning\'s decision 63)', () => {
    for (const type of ['series-events', 'series-open-events']) {
      expect(ok({ type, id: 5, seriesTicker: 'KXHIGHNY' })).toStrictEqual({ type, id: 5, seriesTicker: 'KXHIGHNY' });
      for (const seriesTicker of ['../x', '', 5, null, undefined]) expect(bad({ type, id: 5, seriesTicker })).toBe(`${type}: bad seriesTicker`);
    }
  });

  it('accepts an event-history request in either period', () => {
    expect(ok(history)).toStrictEqual(history);
    expect(ok({ ...history, periodMinutes: 1, toTs: 1_000_060 })).toMatchObject({ periodMinutes: 1 });
  });

  it('checks the period: 1 or 60 only', () => {
    for (const periodMinutes of [0, 5, 15, 1440, '60', null, undefined, 60.5]) expect(bad({ ...history, periodMinutes })).toBe('event-history: bad period');
  });

  it('checks the tickers of an event history', () => {
    expect(ok({ ...history, seriesTicker: longest, eventTicker: longest })).toMatchObject({ seriesTicker: longest, eventTicker: longest });
    for (const seriesTicker of [undefined, null, 5, '', 'a b', '.X', 'a'.repeat(MAX_TICKER_LENGTH + 1)]) expect(bad({ ...history, seriesTicker })).toBe('event-history: bad seriesTicker');
    for (const eventTicker of [undefined, null, 5, '', 'a b', '.X', 'a'.repeat(MAX_TICKER_LENGTH + 1)]) expect(bad({ ...history, eventTicker })).toBe('event-history: bad eventTicker');
  });

  it('checks the range: integers, from before to, at most 5,000 slots', () => {
    expect(MAX_EVENT_HISTORY_SLOTS).toBe(5000);
    const range = (periodMinutes: 1 | 60, slots: number) => ({ ...history, periodMinutes, fromTs: 1000, toTs: 1000 + slots * periodMinutes * 60 });
    expect(ok(range(60, 5000))).toMatchObject({ toTs: 1000 + 5000 * 3600 });
    expect(ok(range(1, 5000))).toMatchObject({ toTs: 1000 + 5000 * 60 });
    expect(bad({ ...range(60, 5000), toTs: 1000 + 5000 * 3600 + 1 })).toBe('event-history: bad range'); // a part of one more slot
    expect(bad(range(60, 5001))).toBe('event-history: bad range');
    expect(bad(range(1, 5001))).toBe('event-history: bad range');
    expect(ok({ ...history, fromTs: 1000, toTs: 1001 })).toMatchObject({ toTs: 1001 }); // one second is one slot
    for (const r of [{ fromTs: 2000, toTs: 2000 }, { fromTs: 3000, toTs: 2000 }, { fromTs: -1, toTs: 2000 }, { fromTs: 1000.5, toTs: 2000 }, { fromTs: 1000, toTs: 2000.5 }, { fromTs: '1000', toTs: 2000 }, { fromTs: 1000, toTs: undefined }, { fromTs: NaN, toTs: 2000 }]) {
      expect(bad({ ...history, ...r })).toBe('event-history: bad range');
    }
  });

  it('keeps the range inside the window of other timestamps', () => {
    expect(ok({ ...history, fromTs: 0, toTs: 3600 })).toMatchObject({ fromTs: 0 });
    expect(bad({ ...history, fromTs: 4_102_444_800, toTs: 4_102_444_801 })).toBe('event-history: bad range'); // a span of one slot, but past the window's end
    expect(bad({ ...history, fromTs: 4_102_444_000, toTs: 4_102_444_801 })).toBe('event-history: bad range');
  });

  it('keeps only the known fields of an event history, and tells the caller which request was bad', () => {
    expect(Object.keys(ok({ ...history, extra: 1, limit: 3 }))).toEqual(['type', 'id', 'seriesTicker', 'eventTicker', 'periodMinutes', 'fromTs', 'toTs']);
    expect(parseUiMessage({ ...history, periodMinutes: 5 })).toEqual({ ok: false, reason: 'event-history: bad period', id: 4 });
  });
});

describe('the followed-series and track-record messages', () => {
  const load = { type: 'followed-load', id: 1 };
  const set = { type: 'followed-set', id: 2, seriesTicker: 'KXHIGHNY', follow: true };
  const record = { type: 'track-record', id: 3, seriesTicker: 'KXHIGHNY' };
  const longest = 'A' + 'a'.repeat(MAX_TICKER_LENGTH - 1);

  it('accepts a followed-load request, which has no fields but its id', () => {
    expect(ok(load)).toStrictEqual(load);
    expect(Object.keys(ok({ ...load, extra: 1 }))).toEqual(['type', 'id']);
    expect(bad({ ...load, id: -1 })).toBe('followed-load: bad id');
    expect(bad({ type: 'followed-load' })).toBe('followed-load: bad id');
  });

  it('accepts a followed-set request, to follow or to unfollow', () => {
    expect(ok(set)).toStrictEqual(set);
    expect(ok({ ...set, follow: false })).toStrictEqual({ ...set, follow: false });
  });

  it('needs follow to be a real boolean, so a missing or loose one cannot pass as an unfollow', () => {
    for (const follow of [undefined, null, 0, 1, 'true', 'false', [], {}]) expect(bad({ ...set, follow })).toBe('followed-set: bad follow');
    const { follow: _omitted, ...without } = set;
    expect(bad(without)).toBe('followed-set: bad follow');
  });

  it('checks the series ticker of a followed-set and of a track-record request: the ticker rules, up to 100 characters', () => {
    expect(ok({ ...set, seriesTicker: longest })).toMatchObject({ seriesTicker: longest });
    expect(ok({ ...record, seriesTicker: longest })).toMatchObject({ seriesTicker: longest });
    for (const seriesTicker of [undefined, null, 5, '', 'a b', '-X', '.X', '../x', 'a/b', 'a'.repeat(MAX_TICKER_LENGTH + 1)]) {
      expect(bad({ ...set, seriesTicker })).toBe('followed-set: bad seriesTicker');
      expect(bad({ ...record, seriesTicker })).toBe('track-record: bad seriesTicker');
    }
  });

  it('accepts a track-record request', () => {
    expect(ok(record)).toStrictEqual(record);
  });

  it('keeps only the known fields, and tells the caller which request was bad', () => {
    expect(Object.keys(ok({ ...set, extra: 1 }))).toEqual(['type', 'id', 'seriesTicker', 'follow']);
    expect(Object.keys(ok({ ...record, extra: 1, eventTicker: 'KX' }))).toEqual(['type', 'id', 'seriesTicker']);
    expect(parseUiMessage({ ...set, follow: 'yes' })).toEqual({ ok: false, reason: 'followed-set: bad follow', id: 2 });
    expect(parseUiMessage({ ...record, seriesTicker: '' })).toEqual({ ok: false, reason: 'track-record: bad seriesTicker', id: 3 });
    expect(bad({ ...set, id: 1.5 })).toBe('followed-set: bad id');
    expect(bad({ ...record, id: 2 ** 31 })).toBe('track-record: bad id');
  });
});

describe('the value-refresh message', () => {
  const refresh = { type: 'value-refresh', id: 5, eventTicker: 'KXHIGHNY-26NOV12' };

  it('accepts it with an event ticker, keeping only the known fields', () => {
    expect(ok(refresh)).toStrictEqual(refresh);
    expect(ok({ ...refresh, extra: 1 })).toStrictEqual(refresh);
  });

  it('refuses a missing, empty, mistyped or oddly written event ticker, and a bad id', () => {
    for (const eventTicker of [undefined, null, '', 5, ['KXA'], '-KXA', 'KX A', 'KX/A', 'x'.repeat(MAX_TICKER_LENGTH + 1)]) expect(bad({ ...refresh, eventTicker })).toBe('value-refresh: bad eventTicker');
    expect(ok({ ...refresh, eventTicker: 'k'.repeat(MAX_TICKER_LENGTH) })).toMatchObject({ eventTicker: 'k'.repeat(MAX_TICKER_LENGTH) });
    expect(parseUiMessage({ ...refresh, eventTicker: '' })).toEqual({ ok: false, reason: 'value-refresh: bad eventTicker', id: 5 });
    expect(bad({ ...refresh, id: 1.5 })).toBe('value-refresh: bad id');
  });
});

describe("the owner's probability messages", () => {
  const set = { type: 'probabilities-set', id: 1, eventTicker: 'KXHIGHNY-26NOV12', values: [{ marketTicker: 'KXHIGHNY-26NOV12-B70', value: 255 }, { marketTicker: 'KXHIGHNY-26NOV12-B72', value: null }] };
  const method = { type: 'probabilities-method', id: 2, eventTicker: 'KXHIGHNY-26NOV12', method: 'shin' };
  const withValues = (values: unknown) => ({ ...set, values });

  it('accepts a probabilities-set with values and with clears, keeping only the known fields', () => {
    expect(ok(set)).toStrictEqual(set);
    expect(ok({ ...set, extra: 1, values: [{ marketTicker: 'KXA', value: 0, extra: 1 }] })).toStrictEqual({ ...set, values: [{ marketTicker: 'KXA', value: 0 }] });
  });

  it('takes the ends of the range: 0 and 100.0%', () => {
    expect(ok(withValues([{ marketTicker: 'KXA', value: 0 }, { marketTicker: 'KXB', value: MAX_OWNER_PROBABILITY }]))).toMatchObject({ values: [{ value: 0 }, { value: MAX_OWNER_PROBABILITY }] });
  });

  it('refuses a value that is not a whole number of tenths from 0 to 1000, and a missing one', () => {
    for (const value of [-1, MAX_OWNER_PROBABILITY + 1, 25.5, NaN, Infinity, '255', true, undefined, [], {}]) {
      expect(bad(withValues([{ marketTicker: 'KXA', value }]))).toBe('probabilities-set: bad value');
    }
    expect(bad(withValues([{ marketTicker: 'KXA' }]))).toBe('probabilities-set: bad value');
  });

  it('refuses a bad market ticker, and the same market twice', () => {
    for (const marketTicker of [undefined, null, 5, '', 'a b', '-X', '../x']) expect(bad(withValues([{ marketTicker, value: 1 }]))).toBe('probabilities-set: bad marketTicker');
    expect(bad(withValues([{ marketTicker: 'KXA', value: 1 }, { marketTicker: 'KXA', value: null }]))).toBe('probabilities-set: a market twice');
  });

  it('refuses values that are not a non-empty list of at most the limit, or have a non-object in them', () => {
    for (const values of [undefined, null, 'x', {}, []]) expect(bad(withValues(values))).toBe('probabilities-set: bad values');
    for (const entry of [null, 5, 'KXA', [], undefined]) expect(bad(withValues([entry]))).toBe('probabilities-set: bad values');
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ marketTicker: `KXM${i}`, value: 1 }));
    expect(ok(withValues(many(MAX_PROBABILITY_VALUES)))).toMatchObject({ type: 'probabilities-set' });
    expect(bad(withValues(many(MAX_PROBABILITY_VALUES + 1)))).toBe('probabilities-set: bad values');
  });

  it('checks the event ticker of both requests: the ticker rules, up to 100 characters', () => {
    const longest = 'A' + 'a'.repeat(MAX_TICKER_LENGTH - 1);
    expect(ok({ ...set, eventTicker: longest })).toMatchObject({ eventTicker: longest });
    expect(ok({ ...method, eventTicker: longest })).toMatchObject({ eventTicker: longest });
    for (const eventTicker of [undefined, null, 5, '', 'a b', '.X', 'a/b', 'a'.repeat(MAX_TICKER_LENGTH + 1)]) {
      expect(bad({ ...set, eventTicker })).toBe('probabilities-set: bad eventTicker');
      expect(bad({ ...method, eventTicker })).toBe('probabilities-method: bad eventTicker');
    }
  });

  it('accepts each fair-probability method and no other word', () => {
    for (const m of FAIR_METHODS) expect(ok({ ...method, method: m })).toStrictEqual({ ...method, method: m });
    expect(ok({ ...method, extra: 1 })).toStrictEqual(method);
    for (const m of [undefined, null, 5, '', 'Power', 'reference', 'quotes', ['power'], {}]) expect(bad({ ...method, method: m })).toBe('probabilities-method: bad method');
  });

  it('tells the caller which request was bad, and checks the id', () => {
    expect(parseUiMessage(withValues([]))).toEqual({ ok: false, reason: 'probabilities-set: bad values', id: 1 });
    expect(parseUiMessage({ ...method, method: 'x' })).toEqual({ ok: false, reason: 'probabilities-method: bad method', id: 2 });
    expect(bad({ ...set, id: -1 })).toBe('probabilities-set: bad id');
    expect(bad({ ...method, id: 1.5 })).toBe('probabilities-method: bad id');
  });
});

describe('the workspace and the fills requests', () => {
  const tab = (n: number, over: Record<string, unknown> = {}) => ({ eventTicker: `KXE-${n}`, selectedMarket: null, view: 'yes', interval: 60, ...over });
  const save = (workspace: unknown) => parseUiMessage({ type: 'workspace-save', id: 1, workspace });

  it("keeps a tab's chart type (decision 59) but for candles, the default, and drops one it doesn't know, on an event's tab and a perp's", () => {
    const perp = { kind: 'perp', ticker: 'KXBTCPERP', interval: 60 };
    const tabs = (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab(1, { chartType: 'line' }), tab(2, { chartType: 'candles' }), tab(3, { chartType: 'renko' }), { ...perp, chartType: 'columns' }], active: 0 } }) as { workspace: { tabs: { chartType?: string }[] } }).workspace.tabs;
    expect(tabs.map((t) => t.chartType)).toEqual(['line', undefined, undefined, 'columns']);
  });

  it("keeps the layout's grid (decision 60, 194a) leniently: a known shape but one, its cells the tabs' indexes, each once and in range, at most the shape's count", () => {
    const grid = (g: unknown) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab(1), tab(2), tab(3)], active: 0, grid: g } }) as { workspace: { grid?: unknown } }).workspace.grid;
    expect(grid({ shape: 'twoSide', cells: [2, 0] })).toEqual({ shape: 'twoSide', cells: [2, 0] });
    expect(grid({ shape: 'twoStacked', cells: [0, 0, 5, -1, 1.5, '1', 2, 1] })).toEqual({ shape: 'twoStacked', cells: [0, 2] });
    expect(grid({ shape: 'four', cells: [] })).toEqual({ shape: 'four', cells: [] });
    for (const g of [{ shape: 'one', cells: [0] }, { shape: 'six', cells: [0] }, { shape: 'three' }, { cells: [0] }, 'four', null]) expect(grid(g)).toBeUndefined();
  });

  it("keeps the grid's sync switches (decision 60, 195a) each only when true, and none when both are off", () => {
    const sync = (s: unknown) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab(1)], active: 0, sync: s } }) as { workspace: { sync?: unknown } }).workspace.sync;
    expect(sync({ crosshair: true, range: true, more: true })).toEqual({ crosshair: true, range: true });
    expect(sync({ crosshair: 1, range: true })).toEqual({ range: true });
    for (const s of [{ crosshair: false }, {}, 'both', null]) expect(sync(s)).toBeUndefined();
  });

  it("keeps the saved layouts (decision 60, 196a) leniently: a bad, repeated or overfull layout dropped, never the workspace; no detectors kept", () => {
    const layouts = (l: unknown) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab(1)], active: 0, layouts: l } }) as { workspace: { layouts?: unknown } }).workspace.layouts;
    const perp = { kind: 'perp', ticker: 'KXBTCPERP', interval: 5, chartType: 'line', detectors: [{ kind: 'engulfing', on: true }] };
    expect(layouts([{ name: 'Coin', shape: 'twoSide', tabs: [perp, tab(2)], more: 1 }])).toEqual([{ name: 'Coin', shape: 'twoSide', tabs: [{ kind: 'perp', ticker: 'KXBTCPERP', interval: 5, chartType: 'line' }, tab(2)] }]);
    expect(
      layouts([
        { name: 'Kept', shape: 'one', tabs: [tab(1)] },
        { name: 'KEPT', shape: 'one', tabs: [tab(2)] },
        { name: ' padded', shape: 'one', tabs: [tab(1)] },
        { name: 'x'.repeat(61), shape: 'one', tabs: [tab(1)] },
        { name: 'Two in one', shape: 'one', tabs: [tab(1), tab(2)] },
        { name: 'None', shape: 'four', tabs: [] },
        { name: 'Bad tab', shape: 'twoSide', tabs: [tab(1), { ...tab(2), interval: 30 }] },
        { name: 'Odd shape', shape: 'six', tabs: [tab(1)] },
      ]),
    ).toEqual([{ name: 'Kept', shape: 'one', tabs: [tab(1)] }]);
    expect(layouts(Array.from({ length: 25 }, (_, i) => ({ name: `L${i}`, shape: 'one', tabs: [tab(i)] })))).toHaveLength(20);
    for (const l of [[], 'all', null]) expect(layouts(l)).toBeUndefined();
  });

  it('keeps the indicator templates (decision 60, 197a) leniently: a bad or repeated name, or no usable indicator, drops the template, never the workspace', () => {
    const templates = (t: unknown) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab(1)], active: 0, templates: t } }) as { workspace: { templates?: unknown } }).workspace.templates;
    const sma = { id: 2, kind: 'sma', params: { length: 9 }, colors: { value: '#2962ff' } };
    expect(templates([{ name: 'Trend', indicators: [sma, { id: 2, kind: 'ema', params: {} }], more: 1 }])).toEqual([{ name: 'Trend', indicators: [sma] }]);
    expect(templates([{ name: 'A', indicators: [sma] }, { name: 'a', indicators: [sma] }, { name: '', indicators: [sma] }, { name: 'None', indicators: [] }, { name: 'Bad', indicators: [{ id: 0, kind: 'sma', params: {} }] }])).toEqual([{ name: 'A', indicators: [sma] }]);
    expect(templates(Array.from({ length: 25 }, (_, i) => ({ name: `T${i}`, indicators: [sma] })))).toHaveLength(20);
    for (const t of [[], 'all', null]) expect(templates(t)).toBeUndefined();
  });

  it('accepts a load, a save and a fills request, keeping only the known fields', () => {
    expect(ok({ type: 'workspace-load', id: 1 })).toEqual({ type: 'workspace-load', id: 1 });
    expect(ok({ type: 'workspace-save', id: 2, workspace: { version: 1, tabs: [{ ...tab(1), extra: 1 }], active: 0, more: 1 } })).toEqual({ type: 'workspace-save', id: 2, workspace: { version: 1, tabs: [tab(1)], active: 0 } });
    expect(ok({ type: 'fills', id: 3, ticker: 'KXE-1-A', fromTs: 0, extra: 1 })).toEqual({ type: 'fills', id: 3, ticker: 'KXE-1-A', fromTs: 0 });
  });

  it('refuses a workspace with 11 tabs, an interval that is not one of the six, a bad ticker, view, active or version', () => {
    const tabs = (n: number) => Array.from({ length: n }, (_, i) => tab(i));
    expect(save({ version: 1, tabs: tabs(10), active: 9 }).ok).toBe(true);
    for (const w of [
      { version: 1, tabs: tabs(11), active: null },
      { version: 1, tabs: [tab(1, { interval: 30 })], active: null },
      { version: 1, tabs: [tab(1, { eventTicker: '../x' })], active: null },
      { version: 1, tabs: [tab(1, { selectedMarket: 'a b' })], active: null },
      { version: 1, tabs: [tab(1, { view: 'both' })], active: null },
      { version: 1, tabs: [tab(1)], active: 1 },
      { version: 1, tabs: [tab(1)], active: undefined },
      { version: 2, tabs: [], active: null },
      null,
    ]) expect(save(w)).toEqual({ ok: false, reason: 'workspace-save: bad workspace', id: 1 });
  });

  it('keeps two tabs of one event (a tab duplicated: decision 60, 193a), the tab in view as given', () => {
    const w = (tabs: unknown[], active: number) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs, active } }) as { workspace: { tabs: unknown[]; active: number | null } }).workspace;
    expect(w([tab(1), tab(2), tab(1, { view: 'no' }), tab(3)], 3)).toEqual({ version: 1, tabs: [tab(1), tab(2), tab(1, { view: 'no' }), tab(3)], active: 3 });
  });

  it('keeps the search history and the favorites when given, and reads a workspace from before them without (Kenning\'s decision 58)', () => {
    const ref = (n: number) => ({ eventTicker: `KXE-${n}`, title: `Event ${n}` });
    const fav = (n: number, status: unknown = 'open') => ({ ...ref(n), status });
    const w = (more: Record<string, unknown>) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [], active: null, ...more } }) as { workspace: unknown }).workspace;
    expect(w({})).toEqual({ version: 1, tabs: [], active: null });
    expect(w({ history: [ref(1), ref(2)], favorites: [fav(3), fav(4, null)] })).toEqual({ version: 1, tabs: [], active: null, history: [ref(1), ref(2)], favorites: [fav(3), fav(4, null)] });
    // A repeated event is dropped, the first stays.
    expect(w({ history: [ref(1), ref(1), ref(2)], favorites: [fav(3, 'closed'), fav(3, 'open')] })).toEqual({ version: 1, tabs: [], active: null, history: [ref(1), ref(2)], favorites: [fav(3, 'closed')] });
    expect(w({ history: Array.from({ length: 20 }, (_, i) => ref(i)) })).toMatchObject({ history: { length: 20 } });
    for (const more of [
      { history: Array.from({ length: 21 }, (_, i) => ref(i)) },
      { favorites: Array.from({ length: 51 }, (_, i) => fav(i)) },
      { history: [{ eventTicker: '../x', title: '' }] },
      { history: [{ eventTicker: 'KXE-1', title: 'a\nb' }] },
      { history: [{ eventTicker: 'KXE-1', title: 'x'.repeat(201) }] },
      { history: [{ eventTicker: 'KXE-1' }] },
      { favorites: [fav(1, 'gone')] },
      { favorites: [{ ...ref(1) }] },
      { history: {} },
    ]) expect(save({ version: 1, tabs: [], active: null, ...more })).toEqual({ ok: false, reason: 'workspace-save: bad workspace', id: 1 });
  });

  it('keeps the followed series when given: at most 20, each with its open events seen (at most 200) or null; a repeat dropped (Kenning\'s decision 63)', () => {
    const ser = (n: number, seen: unknown = ['KXS-1']) => ({ seriesTicker: `KXS${n}`, title: `Series ${n}`, seen });
    const w = (more: Record<string, unknown>) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [], active: null, ...more } }) as { workspace: unknown }).workspace;
    expect(w({ favoriteSeries: [ser(1), ser(2, null), ser(1, null)] })).toEqual({ version: 1, tabs: [], active: null, favoriteSeries: [ser(1), ser(2, null)] });
    expect(w({ favoriteSeries: [ser(1, ['KXS-1', 'KXS-1'])] })).toEqual({ version: 1, tabs: [], active: null, favoriteSeries: [ser(1, ['KXS-1'])] });
    expect(w({ favoritesSort: 'held', seriesSort: 'closes', favoritesOnly: 'events' })).toEqual({ version: 1, tabs: [], active: null, favoritesSort: 'held', seriesSort: 'closes', favoritesOnly: 'events' });
    for (const more of [{ favoritesSort: 'kalshi' }, { seriesSort: 'added' }, { favoritesSort: null }, { favoritesOnly: 'both' }]) expect(save({ version: 1, tabs: [], active: null, ...more })).toEqual({ ok: false, reason: 'workspace-save: bad workspace', id: 1 });
    for (const favoriteSeries of [
      Array.from({ length: 21 }, (_, i) => ser(i)),
      [ser(1, Array.from({ length: 201 }, (_, i) => `KXS-${i}`))],
      [ser(1, ['../x'])],
      [ser(1, 'KXS-1')],
      [{ seriesTicker: 'KXS1', title: 'x' }],
      [{ ...ser(1), seriesTicker: '../x' }],
    ]) expect(save({ version: 1, tabs: [], active: null, favoriteSeries })).toEqual({ ok: false, reason: 'workspace-save: bad workspace', id: 1 });
  });

  it('keeps the starred perps when given: at most 50, each a ticker and a title; a repeat dropped (the owner, 2026-12-03)', () => {
    const perp = (n: number, title = `0.00${n} COIN`) => ({ ticker: `KXCOIN${n}PERP`, title });
    const w = (more: Record<string, unknown>) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [], active: null, ...more } }) as { workspace: unknown }).workspace;
    expect(w({ favoritePerps: [perp(1), perp(2, ''), perp(1, 'again')] })).toEqual({ version: 1, tabs: [], active: null, favoritePerps: [perp(1), perp(2, '')] });
    expect(w({ favoritePerps: Array.from({ length: 50 }, (_, i) => perp(i)) })).toMatchObject({ favoritePerps: { length: 50 } });
    for (const favoritePerps of [
      Array.from({ length: 51 }, (_, i) => perp(i)),
      [{ ...perp(1), ticker: '../x' }],
      [{ ...perp(1), title: 'a\nb' }],
      [{ ...perp(1), title: 'x'.repeat(201) }],
      [{ ticker: 'KXCOIN1PERP' }],
      [null],
      {},
    ]) expect(save({ version: 1, tabs: [], active: null, favoritePerps })).toEqual({ ok: false, reason: 'workspace-save: bad workspace', id: 1 });
  });

  it("keeps the side panel's state when given, and reads a bad field as its default rather than refusing the workspace (decision 54)", () => {
    const w = (more: Record<string, unknown>) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [], active: null, ...more } }) as { workspace: unknown }).workspace;
    expect(w({ panel: { collapsed: true, width: 400, closed: ['book', 'this-event'] } })).toEqual({ version: 1, tabs: [], active: null, panel: { collapsed: true, width: 400, closed: ['book', 'this-event'] } });
    expect(w({ panel: { width: 280 } })).toEqual({ version: 1, tabs: [], active: null, panel: { width: 280 } });
    // A bad field is dropped, the rest kept; a panel with nothing to keep is absent, as in a file from before it.
    expect(w({ panel: { collapsed: false, width: 279, closed: ['book', 'Book', '../x', 7, 'book'] } })).toEqual({ version: 1, tabs: [], active: null, panel: { closed: ['book'] } });
    expect(w({ panel: { collapsed: 'yes', width: 340.5, closed: 'book', extra: 1 } })).toEqual({ version: 1, tabs: [], active: null });
    expect(w({ panel: { width: 521 } })).toEqual({ version: 1, tabs: [], active: null });
    for (const panel of [null, 'open', [], 7]) expect(w({ panel })).toEqual({ version: 1, tabs: [], active: null });
    expect(w({})).toEqual({ version: 1, tabs: [], active: null });
  });

  it("keeps the sections' sizes the owner dragged (the chart-first window's step 6), and drops an entry it can't use", () => {
    const w = (more: Record<string, unknown>) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [], active: null, ...more } }) as { workspace: unknown }).workspace;
    expect(w({ panel: { sizes: { outcomes: 4.25, book: 0.75 } } })).toEqual({ version: 1, tabs: [], active: null, panel: { sizes: { outcomes: 4.25, book: 0.75 } } });
    expect(w({ panel: { sizes: { outcomes: 2, Book: 1, '../x': 1, book: 0, account: 101, favorites: Number.NaN, detections: '1' } } })).toEqual({
      version: 1,
      tabs: [],
      active: null,
      panel: { sizes: { outcomes: 2 } },
    });
    for (const sizes of [null, [], 'big', { book: -1 }]) expect(w({ panel: { sizes } })).toEqual({ version: 1, tabs: [], active: null });
  });

  it("keeps a tab's indicators (decision 55, 170b) and drops one it can't use, never refusing the workspace", () => {
    const w = (tab: Record<string, unknown>) =>
      (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab], active: 0 } }) as unknown as { workspace: { tabs: Record<string, unknown>[] } }).workspace.tabs[0]!;
    const perp = { kind: 'perp', ticker: 'KXBTCPERP', interval: 15 };
    const event = { eventTicker: 'KXE-1', selectedMarket: null, view: 'yes', interval: 60 };
    const sma = { id: 1, kind: 'sma', params: { length: 20 } };
    expect(w({ ...perp, indicators: [sma] })).toEqual({ ...perp, indicators: [sma] });
    expect(w({ ...event, indicators: [{ ...sma, hidden: true, colors: { ma: '#2962ff80' } }] })).toEqual({ ...event, indicators: [{ ...sma, hidden: true, colors: { ma: '#2962ff80' } }] });
    // A bad indicator is dropped, a bad field of a good one too; none left is no field, as in a file from before them.
    expect(
      w({
        ...perp,
        indicators: [
          sma,
          { ...sma, kind: 'ema' }, // the same id again
          { id: 0, kind: 'sma', params: {} },
          { id: 2, kind: 'Bad Kind', params: {} },
          { id: 3, kind: 'sma', params: { length: Number.NaN, mult: 2, '../x': 1, Length: 3 }, hidden: 'yes', colors: { ma: 'red', signal: '#00ff00' } },
          'sma',
        ],
      }),
    ).toEqual({ ...perp, indicators: [sma, { id: 3, kind: 'sma', params: { mult: 2 }, colors: { signal: '#00ff00' } }] });
    for (const indicators of [null, 'sma', [], [{ kind: 'sma' }]]) expect(w({ ...perp, indicators })).toEqual(perp);
    // At most ten.
    const many = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, kind: 'sma', params: {} }));
    expect((w({ ...perp, indicators: many }).indicators as unknown[]).length).toBe(10);
  });

  it("keeps a tab's detectors' switches (decision 55), each kind once and each switch only as true, dropping one with none set", () => {
    const w = (tab: Record<string, unknown>) =>
      (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs: [tab], active: 0 } }) as unknown as { workspace: { tabs: Record<string, unknown>[] } }).workspace.tabs[0]!;
    const perp = { kind: 'perp', ticker: 'KXBTCPERP', interval: 15 };
    expect(w({ ...perp, detectors: [{ kind: 'engulfing', on: true, interrupt: true }, { kind: 'doji', shown: true }] })).toEqual({
      ...perp,
      detectors: [{ kind: 'engulfing', on: true, interrupt: true }, { kind: 'doji', shown: true }],
    });
    expect(
      w({ ...perp, detectors: [{ kind: 'engulfing', on: 'yes', shown: true, extra: 1 }, { kind: 'engulfing', on: true }, { kind: 'Bad Kind', on: true }, { kind: 'stars' }, { kind: 'hammer', on: false }, 7] }),
    ).toEqual({ ...perp, detectors: [{ kind: 'engulfing', shown: true }] });
    for (const detectors of [null, 'engulfing', [], [{ kind: 'stars' }]]) expect(w({ ...perp, detectors })).toEqual(perp);
    const many = Array.from({ length: 45 }, (_, i) => ({ kind: `kind${i}`, on: true }));
    expect((w({ ...perp, detectors: many }).detectors as unknown[]).length).toBe(40);
  });

  it('refuses a fills request with a bad ticker or time', () => {
    for (const r of [{ ticker: '../x', fromTs: 0 }, { ticker: 'KXE-1', fromTs: -1 }, { ticker: 'KXE-1', fromTs: 1.5 }, { ticker: 'KXE-1' }]) expect(parseUiMessage({ type: 'fills', id: 1, ...r }).ok).toBe(false);
  });
});

describe('the perp reads and the perp tab (the chart phase)', () => {
  const candles = (over: Record<string, unknown> = {}) => ({ type: 'perp-candles', id: 7, ticker: 'KXBTCPERP', periodMinutes: 15, fromTs: 1_000_000, toTs: 1_000_900, ...over });

  it('accepts a market, a book and a candles request, keeping only the known fields', () => {
    expect(ok({ type: 'perp-market', id: 5, ticker: 'KXBTCPERP', extra: 1 })).toEqual({ type: 'perp-market', id: 5, ticker: 'KXBTCPERP' });
    expect(ok({ type: 'perp-book', id: 6, ticker: 'KXBTCPERP', depth: 200 })).toEqual({ type: 'perp-book', id: 6, ticker: 'KXBTCPERP' });
    expect(ok({ ...candles(), extra: 1 })).toEqual(candles());
    for (const periodMinutes of [1, 5, 15, 60, 240, 1440]) expect(ok(candles({ periodMinutes, toTs: 1_000_000 + periodMinutes * 60 }))).toMatchObject({ periodMinutes });
  });

  it('refuses a bad ticker in each, naming it and the id', () => {
    for (const type of ['perp-market', 'perp-book']) {
      for (const ticker of ['../x', '', 'a b', 'K'.repeat(MAX_TICKER_LENGTH + 1), 5, undefined]) expect(parseUiMessage({ type, id: 9, ticker })).toEqual({ ok: false, reason: `${type}: bad ticker`, id: 9 });
    }
    expect(bad(candles({ ticker: '../x' }))).toBe('perp-candles: bad ticker');
  });

  it('accepts a list request with its id alone, and refuses a bad id', () => {
    expect(ok({ type: 'perp-list', id: 8, text: 'coin', limit: 5 })).toEqual({ type: 'perp-list', id: 8 });
    for (const id of [undefined, -1, 1.5, '8', null]) expect(bad({ type: 'perp-list', id })).toBe('perp-list: bad id');
  });

  it("takes only the chart's six intervals", () => {
    for (const periodMinutes of [0, 2, 30, 120, 720, 15.5, '15', null]) expect(bad(candles({ periodMinutes }))).toBe('perp-candles: bad period');
  });

  it('checks the range: safe whole seconds inside the window, from before to, at most the cap in bars', () => {
    expect(ok(candles({ fromTs: 0, toTs: MAX_PERP_CANDLE_BARS * 15 * 60 }))).toMatchObject({ fromTs: 0 });
    for (const r of [
      { fromTs: 0, toTs: MAX_PERP_CANDLE_BARS * 15 * 60 + 1 },
      { fromTs: 100, toTs: 100 },
      { fromTs: 200, toTs: 100 },
      { fromTs: -60, toTs: 100 },
      { fromTs: 1.5, toTs: 100 },
      { fromTs: 0, toTs: 2 ** 53 },
      { fromTs: 0, toTs: 4_102_444_801 },
      { fromTs: '0', toTs: 100 },
      { toTs: 100 },
    ]) expect(bad(candles(r))).toBe('perp-candles: bad range');
    expect(bad(candles({ periodMinutes: 1440, fromTs: 0, toTs: (MAX_PERP_CANDLE_BARS + 1) * 86_400 }))).toBe('perp-candles: bad range');
  });

  it("accepts a perp's funding read over a range of at most MAX_PERP_FUNDING_DAYS days (decision 58), and refuses a bad ticker or range", () => {
    const funding = (over: Record<string, unknown>) => ({ type: 'perp-funding', id: 7, ticker: 'KXBTCPERP', fromTs: 0, toTs: 86_400, ...over });
    expect(ok(funding({ extra: 1 }))).toEqual({ type: 'perp-funding', id: 7, ticker: 'KXBTCPERP', fromTs: 0, toTs: 86_400 });
    expect(ok(funding({ toTs: MAX_PERP_FUNDING_DAYS * 86_400 }))).toMatchObject({ toTs: MAX_PERP_FUNDING_DAYS * 86_400 });
    expect(bad(funding({ ticker: 'bad ticker' }))).toBe('perp-funding: bad ticker');
    for (const r of [{ fromTs: 100, toTs: 100 }, { fromTs: -1 }, { fromTs: 1.5 }, { toTs: '86400' }, { toTs: MAX_PERP_FUNDING_DAYS * 86_400 + 1 }]) expect(bad(funding(r))).toBe('perp-funding: bad range');
  });

  it("accepts a perp's premium index read over at most an hour (decision 58, 184a), and refuses a bad ticker or range", () => {
    const premium = (over: Record<string, unknown>) => ({ type: 'perp-premium', id: 8, ticker: 'KXBTCPERP', fromTs: 0, toTs: 3600, ...over });
    expect(ok(premium({ extra: 1 }))).toEqual({ type: 'perp-premium', id: 8, ticker: 'KXBTCPERP', fromTs: 0, toTs: 3600 });
    expect(bad(premium({ ticker: '' }))).toBe('perp-premium: bad ticker');
    for (const r of [{ toTs: 0 }, { fromTs: 1.5 }, { toTs: MAX_PERP_PREMIUM_SEC + 1 }, { fromTs: '0' }]) expect(bad(premium(r))).toBe('perp-premium: bad range');
  });

  const ev = (n: number) => ({ eventTicker: `KXE-${n}`, selectedMarket: null, view: 'yes', interval: 60 });
  const perp = (ticker: string, interval = 240) => ({ kind: 'perp', ticker, interval });
  const saved = (tabs: unknown[], active: number | null) => (ok({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs, active } }) as { workspace: unknown }).workspace;

  it('keeps a perp tab among the event tabs, cut to its known fields, and a saved workspace with one round-trips', () => {
    const w = { version: 1, tabs: [ev(1), perp('KXBTCPERP'), ev(2)], active: 1 };
    expect(saved([ev(1), { ...perp('KXBTCPERP'), view: 'no', extra: 1 }, ev(2)], 1)).toEqual(w);
    expect(saved(JSON.parse(JSON.stringify(w)).tabs, 1)).toEqual(w);
  });

  it('keeps two tabs of one perp (decision 60, 193a) beside an event of the same ticker, the tab in view as given', () => {
    const same = { eventTicker: 'KXBTCPERP', selectedMarket: null, view: 'yes', interval: 60 };
    expect(saved([perp('KXBTCPERP'), same, perp('KXBTCPERP', 1), perp('KXETHPERP')], 3)).toEqual({ version: 1, tabs: [perp('KXBTCPERP'), same, perp('KXBTCPERP', 1), perp('KXETHPERP')], active: 3 });
  });

  it('refuses a perp tab with a bad ticker or interval, any other kind, and more than 10 tabs in all', () => {
    expect(saved([...Array.from({ length: 5 }, (_, i) => ev(i)), ...Array.from({ length: 5 }, (_, i) => perp(`KXP${i}PERP`))], null)).toMatchObject({ version: 1 });
    for (const tabs of [
      [perp('../x')],
      [{ kind: 'perp', interval: 60 }],
      [perp('KXBTCPERP', 30)],
      [{ kind: 'perp', ticker: 'KXBTCPERP' }],
      [{ ...ev(1), kind: 'event' }],
      [{ ...ev(1), kind: null }],
      [{ ...perp('KXBTCPERP'), kind: 'PERP' }],
      [...Array.from({ length: 6 }, (_, i) => ev(i)), ...Array.from({ length: 5 }, (_, i) => perp(`KXP${i}PERP`))],
    ]) expect(parseUiMessage({ type: 'workspace-save', id: 1, workspace: { version: 1, tabs, active: null } })).toEqual({ ok: false, reason: 'workspace-save: bad workspace', id: 1 });
  });
});

describe("an instrument's drawings (decision 57, 177a)", () => {
  const line = { id: 'd1', kind: 'horizontalLine', points: [{ time: 1_767_225_600, price: 125.5 }] };
  const trend = { id: 'd2', kind: 'trendLine', points: [{ time: 1_767_225_600, price: 120 }, { time: 1_767_229_200, price: 130.25 }] };
  const save = (drawings: unknown, ticker: unknown = 'KXBTCPERP', alerts: unknown = []) => parseUiMessage({ type: 'drawings-save', id: 1, ticker, drawings, alerts });

  it('accepts a load and a save, keeping only the known fields, in the order drawn', () => {
    expect(ok({ type: 'drawings-load', id: 1, ticker: 'KXBTCPERP' })).toEqual({ type: 'drawings-load', id: 1, ticker: 'KXBTCPERP' });
    expect(ok({ type: 'drawings-save', id: 2, ticker: 'KXE-1-B45', drawings: [{ ...trend, extra: 1 }, { ...line, points: [{ ...line.points[0], more: 2 }] }], alerts: [] })).toEqual({
      type: 'drawings-save',
      id: 2,
      ticker: 'KXE-1-B45',
      drawings: [trend, line],
      alerts: [],
    });
    expect(ok({ type: 'drawings-save', id: 3, ticker: 'KXBTCPERP', drawings: [], alerts: [] })).toEqual({ type: 'drawings-save', id: 3, ticker: 'KXBTCPERP', drawings: [], alerts: [] });
    expect(save(Array.from({ length: MAX_DRAWINGS }, (_, i) => ({ ...line, id: `d${i}` })))).toMatchObject({ ok: true });
  });

  it('refuses a bad ticker, and a save with any drawing not usable, whole', () => {
    expect(bad({ type: 'drawings-load', id: 1, ticker: 'bad ticker' })).toBe('drawings-load: bad ticker');
    expect(bad({ type: 'drawings-save', id: 1, ticker: '', drawings: [], alerts: [] })).toBe('drawings-save: bad ticker');
    const point = (over: Record<string, unknown>) => ({ ...line, points: [{ ...line.points[0], ...over }] });
    for (const drawings of [
      'not a list',
      Array.from({ length: MAX_DRAWINGS + 1 }, (_, i) => ({ ...line, id: `d${i}` })),
      [line, { ...trend, id: 'd1' }], // an id twice
      [{ ...line, id: '' }],
      [{ ...line, id: 'has space' }],
      [{ ...line, id: 'x'.repeat(41) }],
      [{ ...line, kind: 'circle' }],
      [{ ...line, kind: 'toString' }], // not a kind, though every object has it
      [{ ...line, points: trend.points }], // a horizontal line has one anchor
      [{ ...trend, points: [trend.points[0]] }], // a trend line two
      [{ ...trend, kind: 'parallelChannel' }], // a parallel channel three
      [{ ...line, kind: 'ray' }], // a ray two
      [{ ...line, kind: 'text' }], // a text without words
      [{ ...trend, kind: 'anchoredVwap' }], // an anchored VWAP one anchor
      [{ ...line, kind: 'text', text: '' }],
      [{ ...line, kind: 'text', text: 'x'.repeat(201) }],
      [{ ...line, kind: 'text', text: 'two' + String.fromCharCode(10) + 'lines' }],
      [{ ...line, kind: 'text', text: 7 }],
      [{ ...line, text: 'words on a line' }], // no other kind has words
      [{ ...line, locked: false }], // locked is true or absent
      [{ ...line, locked: 'yes' }],
      [{ ...line, points: 'none' }],
      [point({ time: 1.5 })],
      [point({ time: -1 })],
      [point({ time: 4_102_444_801 })],
      [point({ price: Number.NaN })],
      [point({ price: Number.POSITIVE_INFINITY })],
      [point({ price: 1e12 + 1 })],
      [point({ price: '125' })],
      [null],
    ]) expect(save(drawings), JSON.stringify(drawings)?.slice(0, 80)).toEqual({ ok: false, reason: 'drawings-save: bad drawings', id: 1 });
    expect(save([point({ price: -1e12 })])).toMatchObject({ ok: true });
    expect(ok({ type: 'drawings-save', id: 5, ticker: 'KXBTCPERP', drawings: [{ ...line, locked: true }], alerts: [] })).toMatchObject({ drawings: [{ ...line, locked: true }] });
    const third = { time: 1_767_232_800, price: 125 };
    expect(save([{ ...line, kind: 'anchoredVwap' }])).toMatchObject({ ok: true });
    expect(save([{ ...line, kind: 'verticalLine' }, { ...trend, kind: 'fibRetracement' }, { ...trend, id: 'd3', kind: 'parallelChannel', points: [...trend.points, third] }])).toMatchObject({ ok: true });
    expect(ok({ type: 'drawings-save', id: 4, ticker: 'KXBTCPERP', drawings: [{ ...line, kind: 'text', text: 'Support — watch here 😀'.padEnd(200, '.') }], alerts: [] })).toMatchObject({ drawings: [{ kind: 'text', text: 'Support — watch here 😀'.padEnd(200, '.') }] });
  });
});

describe("an instrument's alerts (decision 57, 179a)", () => {
  const line = { id: 'd1', kind: 'horizontalLine', points: [{ time: 1_767_225_600, price: 125.5 }] };
  const box = { id: 'd2', kind: 'rectangle', points: [{ time: 1_767_225_600, price: 120 }, { time: 1_767_229_200, price: 130 }] };
  const tag = { id: 'd3', kind: 'text', points: [{ time: 1_767_225_600, price: 120 }], text: 'Note' };
  const save = (alerts: unknown) => parseUiMessage({ type: 'drawings-save', id: 1, ticker: 'KXBTCPERP', drawings: [line, box, tag], alerts });
  const onLine = { id: 'a1', drawing: 'd1', condition: 'crossingUp', trigger: 'once' };

  it('accepts alerts on a line, an area and a price, each with a condition it takes, keeping only the known fields', () => {
    const alerts = [{ ...onLine, extra: 1 }, { id: 'a2', drawing: 'd2', condition: 'entering', trigger: 'perBarClose', interrupt: true }, { id: 'a3', price: 127.25, condition: 'lessThan', trigger: 'once', stopped: true }];
    expect(save(alerts)).toEqual({ ok: true, message: { type: 'drawings-save', id: 1, ticker: 'KXBTCPERP', drawings: [line, box, tag], alerts: [onLine, alerts[1], alerts[2]] } });
    expect(save(Array.from({ length: 50 }, (_, i) => ({ ...onLine, id: `a${i}` })))).toMatchObject({ ok: true });
  });

  it("refuses a save with any alert not usable, whole: a drawing not there, a condition the target doesn't take, both targets or none", () => {
    for (const alerts of [
      'none',
      Array.from({ length: 51 }, (_, i) => ({ ...onLine, id: `a${i}` })),
      [onLine, onLine], // an id twice
      [{ ...onLine, id: '' }],
      [{ ...onLine, drawing: 'd9' }], // no such drawing
      [{ ...onLine, condition: 'entering' }], // a line isn't entered
      [{ ...onLine, drawing: 'd2' }], // a rectangle isn't crossed
      [{ ...onLine, drawing: 'd3' }], // a text takes no alert
      [{ ...onLine, price: 120 }], // both a drawing and a price
      [{ id: 'a1', condition: 'crossing', trigger: 'once' }], // neither
      [{ id: 'a1', price: 120, condition: 'exiting', trigger: 'once' }], // a price isn't exited
      [{ id: 'a1', price: Number.NaN, condition: 'crossing', trigger: 'once' }],
      [{ id: 'a1', price: '120', condition: 'crossing', trigger: 'once' }],
      [{ ...onLine, condition: 'touching' }],
      [{ ...onLine, trigger: 'always' }],
      [{ ...onLine, interrupt: false }],
      [{ ...onLine, stopped: 'yes' }],
      [{ ...onLine, trigger: 'perBar', stopped: true }], // only an only-once alert stops
      [null],
    ]) expect(save(alerts), JSON.stringify(alerts)?.slice(0, 80)).toEqual({ ok: false, reason: 'drawings-save: bad alerts', id: 1 });
  });

  // An alert on an indicator (decision 58, 186a): RSI 14 at 5m on its line against 70; the price entering Bollinger's bands; MACD
  // against its signal.
  const rsi = { kind: 'rsi', params: { length: 14 }, interval: 5, view: 'yes', subject: { line: 'rsi' }, against: { value: 70 } };
  const onRsi = { id: 'a4', indicator: rsi, condition: 'crossingUp', trigger: 'perBarClose' };
  const inBands = { id: 'a5', indicator: { kind: 'bb', params: { length: 20, mult: 2 }, interval: 60, view: 'no', subject: { price: true }, against: { lines: ['upper', 'lower'] } }, condition: 'entering', trigger: 'perBar' };
  const macdSignal = { id: 'a6', indicator: { kind: 'macd', params: {}, interval: 1, view: 'yes', subject: { line: 'macd' }, against: { line: 'signal' } }, condition: 'crossing', trigger: 'once' };

  it('accepts alerts on an indicator: a line against a value, the price or another line, the price between two lines; a kind this version lacks kept', () => {
    const alerts = [{ ...onRsi, indicator: { ...rsi, extra: 1, subject: { line: 'rsi', more: 1 } } }, inBands, macdSignal, { ...macdSignal, id: 'a7', indicator: { ...macdSignal.indicator, kind: 'later', against: { price: true } } }];
    const r = save(alerts);
    expect(r.ok).toBe(true);
    expect(r.ok && r.message.type === 'drawings-save' ? r.message.alerts : null).toEqual([onRsi, inBands, macdSignal, alerts[3]]);
  });

  it("refuses an indicator alert not usable: its parts not so, the condition's other side wrong, a line against itself, with a drawing or a price", () => {
    const on = (over: Record<string, unknown>, alert: Record<string, unknown> = {}) => [{ ...onRsi, ...alert, indicator: { ...rsi, ...over } }];
    for (const alerts of [
      on({ kind: 'RSI' }),
      on({ kind: 7 }),
      on({ params: { length: '14' } }),
      on({ params: { length: Number.POSITIVE_INFINITY } }),
      on({ params: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`p${i}`, i])) }),
      on({ params: null }),
      on({ interval: 2 }),
      on({ view: 'maybe' }),
      on({ subject: { line: 'rsi', price: true } }),
      on({ subject: { price: false } }),
      on({ subject: 'rsi' }),
      on({ against: { value: 70, line: 'rsi' } }),
      on({ against: { value: 1e12 + 1 } }),
      on({ against: { line: 'rsi' } }), // against itself
      on({ subject: { price: true }, against: { value: 70 } }), // a price against a value is a price alert
      on({ subject: { price: true }, against: { price: true } }),
      on({ against: { lines: ['upper', 'lower'] } }), // two lines for a line's condition
      on({ against: { value: 70 } }, { condition: 'entering' }), // a value isn't entered
      on({ against: { lines: ['upper', 'upper'] } }, { condition: 'entering' }),
      on({ against: { lines: ['rsi', 'lower'] } }, { condition: 'exiting' }), // the line watched among its own area's
      on({ against: { lines: ['upper'] } }, { condition: 'entering' }),
      on({}, { drawing: 'd1' }),
      on({}, { price: 120 }),
      [{ ...onRsi, indicator: 'rsi' }],
    ]) expect(save(alerts), JSON.stringify(alerts)?.slice(0, 120)).toEqual({ ok: false, reason: 'drawings-save: bad alerts', id: 1 });
  });
});
