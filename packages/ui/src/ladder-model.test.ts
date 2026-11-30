import { describe, expect, it } from 'vitest';
import { MAX_EVENT_HISTORY_SLOTS, MAX_NEXT_EVENTS, type EventDistribution, type EventGridMarket, type NextEvent, type NextEventMarket, type SideValues } from '@improvedbroccoli/protocol';
import { reasonPhrase } from './event-grid-model';
import {
  afterTsOf,
  chartKind,
  chooseEvent,
  closeText,
  emptyHeld,
  favouriteMarket,
  heldFor,
  historyKey,
  historyPeriod,
  historyRange,
  ladderCellsKey,
  distributionSourceText,
  ladderHead,
  ladderRowCells,
  LADDER_COLUMNS,
  landed,
  liveMids,
  midOf,
  midText,
  nextEventColumn,
  nextEventsToShow,
  noPrice,
  orderMarkets,
  probabilityNote,
  probabilitySourceNote,
  readDue,
  readKey,
  SHOW_REREAD_MS,
} from './ladder-model';
import { marketOf } from './test-support/model-fixtures';

/** The value figures of a market the ladder doesn't use: nothing to show on either basis. */
const NO_SIDE: SideValues = { probability: null, ev: { kind: 'withheld', reason: 'no-probability' }, kelly: { kind: 'withheld', reason: 'no-probability' } };
const NO_VALUE: EventGridMarket['value'] = { fair: { yes: NO_SIDE, no: NO_SIDE }, mine: { yes: NO_SIDE, no: NO_SIDE } };

/** A market with every number present; tests null the ones they need. */
const market = (ticker: string, over: Partial<EventGridMarket> = {}): EventGridMarket => marketOf(ticker, { probability: 0.42, value: NO_VALUE }, over);

/** A market of a next event, from its list read. */
function nm(ticker: string, over: Partial<NextEventMarket> = {}): NextEventMarket {
  return { ticker, label: `Outcome ${ticker}`, status: 'active', yesBid: 4100, yesAsk: 4300, strikeLo: null, strikeHi: null, ...over };
}

function next(ticker: string, over: Partial<NextEvent> = {}): NextEvent {
  return { eventTicker: ticker, title: `Title ${ticker}`, subTitle: null, listed: 'open', closeTs: 1_800_000_000, markets: [], skipped: 0, ...over };
}

describe('the NO prices', () => {
  it.each([
    [4100, 5900],
    [0, 10_000],
    [10_000, 0],
    [4125, 5875],
  ])('are what a YES price leaves of a dollar: %i gives %i', (yes, no) => {
    expect(noPrice(yes)).toBe(no);
  });

  it('stay empty when the YES side is empty', () => {
    expect(noPrice(null)).toBeNull();
  });

  it('put the NO bid under the YES ask and the NO ask under the YES bid', () => {
    const c = ladderRowCells(market('A', { yesBid: 4100, yesAsk: 4300 })).text;
    expect([c.noBid, c.noAsk]).toEqual(['57%', '59%']);
    const oneSided = ladderRowCells(market('A', { yesBid: null, yesAsk: 4300 })).text;
    expect([oneSided.yesBid, oneSided.noAsk, oneSided.noBid]).toEqual(['–', '–', '57%']);
  });
});

describe('the middles', () => {
  it.each([
    [4100, 4300, 4200],
    [4100, 4200, 4150],
    [0, 10_000, 5000],
    [4200, 4200, 4200],
    // one side only: a middle only when it pins the price (a lone bid of 90% or more, a lone ask of 10% or less), as the core's history
    [9800, null, 9900],
    [9000, null, 9500],
    [10_000, null, 10_000],
    [8999, null, null],
    [4100, null, null],
    [null, 200, 100],
    [null, 1000, 500],
    [null, 1001, null],
    [null, 4300, null],
    // no middle with both sides empty, or a book that is crossed
    [null, null, null],
    [4500, 4300, null],
  ])('of %s and %s is %s', (bid, ask, mid) => {
    expect(midOf(bid, ask)).toBe(mid);
  });

  it('are shown as the usual percentages, and a dash without one', () => {
    expect(midText(4100, 4300)).toBe('42%');
    expect(midText(4100, 4200)).toBe('41.5%');
    expect(midText(null, 4200)).toBe('–');
    expect(midText(null, null)).toBe('–');
    expect(midText(4500, 4300)).toBe('–');
  });

  it("go to the chart from 0 to 1 by the same rule, under the market's label (its ticker without one)", () => {
    expect(liveMids([market('A'), market('B', { yesBid: null }), market('C', { label: '' }), market('D', { yesBid: null, yesAsk: null }), market('E', { yesBid: 6000, yesAsk: 5000 })])).toEqual([
      { ticker: 'A', label: 'Outcome A', mid: 0.42 },
      { ticker: 'B', label: 'Outcome B', mid: null },
      { ticker: 'C', label: 'C', mid: 0.42 },
      { ticker: 'D', label: 'Outcome D', mid: null },
      { ticker: 'E', label: 'Outcome E', mid: null },
    ]);
  });

  it('go to the chart in the order of the markets given, which the panel gives in strike order', () => {
    const ordered = orderMarkets([market('HI', { strikeLo: 90 }), market('LO', { strikeLo: 70 }), market('MID', { strikeLo: 80 })]);
    expect(liveMids(ordered).map((m) => m.ticker)).toEqual(['LO', 'MID', 'HI']);
  });
});

describe('the probability heading', () => {
  const col = LADDER_COLUMNS.find((c) => c.id === 'probability')!;

  it('follows the event source, as the grid does', () => {
    expect(ladderHead(col, { kind: 'fair', method: 'shin' }).text).toBe('Fair');
    expect(ladderHead(col, { kind: 'reference' }).text).toBe('Ref.');
    expect(ladderHead(col, { kind: 'fair', method: 'shin' }).note).toContain('shin');
    expect(ladderHead(col, { kind: 'fair', method: 'worst-case' }).text).toBe('Fair');
    expect(ladderHead(col, { kind: 'fair', method: 'worst-case' }).note).toContain('worst-case');
    expect(ladderHead(col, { kind: 'none', reason: 'not-proven' }).note).toContain(reasonPhrase('not-proven'));
  });

  it('keeps the generic text without a source, and for other columns', () => {
    expect(ladderHead(col, undefined)).toEqual({ text: col.head, note: col.note });
    const other = LADDER_COLUMNS[1]!;
    expect(ladderHead(other, { kind: 'reference' }).text).toBe(other.head);
  });
});

describe('the probability column', () => {
  it.each([
    [0.4125, '41.3%'],
    [0.5, '50%'],
    [0, '0%'],
    [1, '100%'],
    [null, '–'],
    [Number.NaN, '–'],
  ])('shows %s as %s', (p, shown) => {
    expect(ladderRowCells(market('A', { probability: p })).text.probability).toBe(shown);
  });

  it('is blank for a market without one, whatever the others have', () => {
    expect(ladderRowCells(market('A', { probability: null })).text.probability).toBe('–');
    expect(ladderRowCells(market('A', { probability: 0.3 })).text.probability).toBe('30%');
  });

  it('has a note only when there are no probabilities, saying why in words', () => {
    expect(probabilityNote({ kind: 'fair', method: 'power' })).toBeNull();
    expect(probabilityNote({ kind: 'reference' })).toBeNull();
    expect(probabilityNote({ kind: 'none', reason: 'no-tail' })).toContain('the lowest or the highest range is missing');
    expect(probabilityNote({ kind: 'none', reason: 'a-new-reason' })).toContain('a-new-reason');
  });
});

describe("the distribution's source label", () => {
  const dist = (method?: 'power' | 'multiplicative' | 'shin' | 'worst-case'): EventDistribution => ({ kind: 'value', bins: [], adjusted: false, ...(method ? { method } : {}) });

  it("names the method the bins came from, and says nothing more when it is the event's own", () => {
    expect(distributionSourceText({ kind: 'fair', method: 'shin' }, dist('shin'))).toBe('fair, shin method');
    expect(distributionSourceText({ kind: 'fair', method: 'power' }, dist())).toBe('fair, power method'); // an older push has no method: the event's
  });

  it("says so when the distribution was drawn from another method than the event's: worst-case is a per-side bound", () => {
    expect(distributionSourceText({ kind: 'fair', method: 'worst-case' }, dist('power'))).toBe('fair, power method (worst-case is a per-side bound)');
    expect(probabilitySourceNote({ kind: 'fair', method: 'worst-case' }, dist('power'))).toContain('The distribution below uses the power method instead: worst-case is a per-side bound');
    expect(probabilitySourceNote({ kind: 'fair', method: 'worst-case' })).not.toContain('distribution');
    expect(probabilitySourceNote({ kind: 'fair', method: 'shin' }, dist('shin'))).not.toContain('distribution');
  });

  it('keeps the reference prices, and no label with none', () => {
    expect(distributionSourceText({ kind: 'reference' }, dist())).toBe('reference prices, margin not removed');
    expect(distributionSourceText({ kind: 'none', reason: 'x' }, dist())).toBeNull();
  });
});

describe('a row', () => {
  it("shows the grid's own numbers for the book, the last trade, volume and open interest", () => {
    const t = ladderRowCells(market('A')).text;
    expect(t).toMatchObject({ outcome: 'Outcome A', yesBid: '41%', yesBidQty: '123', yesAsk: '43%', yesAskQty: '5', last: '42%', volume: '10,000', openInterest: '2,500' });
  });

  it('is dimmed with a reason while its book is not live, and its key changes with what it shows', () => {
    const live = ladderRowCells(market('A'));
    const waiting = ladderRowCells(market('A', { book: 'waiting' }));
    expect(live.bookLive).toBe(true);
    expect(waiting.bookLive).toBe(false);
    expect(waiting.bookNote).not.toBe('');
    expect(ladderCellsKey(live)).not.toBe(ladderCellsKey(waiting));
    expect(ladderCellsKey(live)).toBe(ladderCellsKey(ladderRowCells(market('A'))));
    expect(ladderCellsKey(live)).not.toBe(ladderCellsKey(ladderRowCells(market('A', { probability: 0.43 }))));
  });
});

describe('the order of the rows', () => {
  const tickers = (ms: EventGridMarket[]) => ms.map((m) => m.ticker);
  const strikes = (ticker: string, strikeLo: number | null, strikeHi: number | null) => market(ticker, { strikeLo, strikeHi });

  it('is ascending by the floor, with the lower open tail first and the upper open tail last among equal floors', () => {
    const ms = [strikes('MID', 70, 80), strikes('UP', 90, null), strikes('LOW', null, 60), strikes('LOWMID', 60, 70), strikes('HIGHMID', 80, 90)];
    expect(tickers(orderMarkets(ms))).toEqual(['LOW', 'LOWMID', 'MID', 'HIGHMID', 'UP']);
  });

  it('orders a threshold ladder (floors only) by strike, and breaks a tie on the floor by the cap, none last', () => {
    expect(tickers(orderMarkets([strikes('T90', 90, null), strikes('T70', 70, null), strikes('T80', 80, null)]))).toEqual(['T70', 'T80', 'T90']);
    expect(tickers(orderMarkets([strikes('OPEN', 70, null), strikes('WIDE', 70, 90), strikes('NARROW', 70, 75)]))).toEqual(['NARROW', 'WIDE', 'OPEN']);
  });

  it("keeps the read's order among markets with equal bounds", () => {
    expect(tickers(orderMarkets([strikes('B', 70, 80), strikes('A', 70, 80)]))).toEqual(['B', 'A']);
  });

  it("puts a market with neither bound after the ordered ones, in the read's order", () => {
    const ms = [strikes('X', null, null), strikes('HI', 80, 90), strikes('Y', null, null), strikes('LO', 70, 80)];
    expect(tickers(orderMarkets(ms))).toEqual(['LO', 'HI', 'X', 'Y']);
  });

  it("keeps the read's order whole when no market has a bound", () => {
    expect(tickers(orderMarkets([strikes('B', null, null), strikes('A', null, null)]))).toEqual(['B', 'A']);
  });

  it('copies the list, whatever it does', () => {
    const ms = [market('A')];
    expect(orderMarkets(ms)).not.toBe(ms);
  });
});

describe('which next events show', () => {
  const ids = (es: NextEvent[]) => es.map((e) => e.eventTicker);

  it('are at most three, in the core order', () => {
    expect(ids(nextEventsToShow([next('A'), next('B'), next('C'), next('D'), next('E')], 'X'))).toEqual(['A', 'B', 'C']);
    expect(ids(nextEventsToShow([next('A')], 'X'))).toEqual(['A']);
    expect(nextEventsToShow([], 'X')).toEqual([]);
  });

  it('leave out the event in view, which then lets a fourth in', () => {
    expect(ids(nextEventsToShow([next('A'), next('X'), next('B'), next('C'), next('D')], 'X'))).toEqual(['A', 'B', 'C']);
  });

  it('show an event once, though the two lists it came from both gave it', () => {
    expect(ids(nextEventsToShow([next('A', { listed: 'open' }), next('A', { listed: 'unopened' }), next('B')], undefined))).toEqual(['A', 'B']);
  });

  it('honours a smaller limit', () => {
    expect(ids(nextEventsToShow([next('A'), next('B')], undefined, 1))).toEqual(['A']);
  });
});

describe('a next event as a column', () => {
  it('is headed by its sub-title, else its title, else its ticker', () => {
    expect(nextEventColumn(next('A', { subTitle: 'Nov 13', title: 'High' })).heading).toBe('Nov 13');
    expect(nextEventColumn(next('A', { subTitle: '', title: 'High' })).heading).toBe('High');
    expect(nextEventColumn(next('A', { subTitle: null, title: null })).heading).toBe('A');
  });

  it('says "not yet open" only for an event listed as unopened', () => {
    expect(nextEventColumn(next('A', { listed: 'unopened' })).notYetOpen).toBe(true);
    expect(nextEventColumn(next('A', { listed: 'open' })).notYetOpen).toBe(false);
  });

  it("shows each market's label with its middle by the one rule, and a dash (not 0%) for a market with no middle", () => {
    const col = nextEventColumn(
      next('A', {
        markets: [
          nm('A-1', { label: 'Above 70', strikeLo: 70 }),
          nm('A-2', { label: 'Above 80', status: 'initialized', yesBid: null, yesAsk: 900, strikeLo: 80 }),
          nm('A-3', { label: '', status: 'initialized', yesBid: null, yesAsk: null, strikeLo: 90 }),
        ],
      }),
    );
    expect(col.markets).toEqual([
      { ticker: 'A-1', label: 'Above 70', mid: '42%' },
      { ticker: 'A-2', label: 'Above 80', mid: '4.5%' },
      { ticker: 'A-3', label: 'A-3', mid: '–' },
    ]);
  });

  it('shows a not-yet-open event whose markets have no price as dashes', () => {
    const col = nextEventColumn(next('A', { listed: 'unopened', markets: [nm('A-1', { yesBid: null, yesAsk: null, status: 'initialized' })] }));
    expect(col.notYetOpen).toBe(true);
    expect(col.markets.map((m) => m.mid)).toEqual(['–']);
  });

  it("lists the markets in the ladder's strike order, not the read's", () => {
    const col = nextEventColumn(next('A', { markets: [nm('HI', { strikeLo: 90 }), nm('TAIL', { strikeLo: 100, strikeHi: null }), nm('LOW', { strikeLo: null, strikeHi: 70 }), nm('MID', { strikeLo: 80 })] }));
    expect(col.markets.map((m) => m.ticker)).toEqual(['LOW', 'MID', 'HI', 'TAIL']);
  });

  // A fixed "now": 2027-06-01 12:00 UTC.
  const NOW = Date.UTC(2027, 5, 1, 12, 0);

  it('shows a close time, or a dash for none', () => {
    expect(closeText(null, 'local', NOW)).toBe('–');
    const shown = closeText(1_800_000_000, 'local', NOW);
    expect(shown).toMatch(/\d/);
    expect(shown).not.toBe('–');
    expect(nextEventColumn(next('A', { closeTs: null }), 'local', NOW).closes).toBe('–');
  });

  it("shows a close time in the app's time zone setting, not the machine's", () => {
    // 2027-01-15 17:30 UTC: 12:30 PM in New York (EST), whatever zone the machine is in. The same year as now, so no year.
    const ts = Date.UTC(2027, 0, 15, 17, 30) / 1000;
    expect(closeText(ts, 'utc', NOW)).toBe('Jan 15, 5:30 PM');
    expect(closeText(ts, 'eastern', NOW)).toBe('Jan 15, 12:30 PM');
    expect(nextEventColumn(next('A', { closeTs: ts }), 'eastern', NOW).closes).toBe('Jan 15, 12:30 PM');
  });

  it('shows the year when the close is in another year than now, in the chosen zone', () => {
    const ts = Date.UTC(2028, 2, 19, 22, 33) / 1000;
    expect(closeText(ts, 'utc', NOW)).toBe('Mar 19, 2028, 10:33 PM');
    expect(nextEventColumn(next('A', { closeTs: ts }), 'utc', NOW).closes).toBe('Mar 19, 2028, 10:33 PM');
    // An earlier year too.
    expect(closeText(Date.UTC(2026, 11, 31, 20, 0) / 1000, 'utc', NOW)).toBe('Dec 31, 2026, 8:00 PM');
  });

  it("compares the years in the chosen zone: New Year's Eve in New York is already next year in UTC", () => {
    const ts = Date.UTC(2028, 0, 1, 3, 0) / 1000; // Dec 31, 2027 10:00 PM in New York
    const now = Date.UTC(2027, 5, 1, 12, 0);
    expect(closeText(ts, 'eastern', now)).toBe('Dec 31, 10:00 PM');
    expect(closeText(ts, 'utc', now)).toBe('Jan 1, 2028, 3:00 AM');
  });
});

describe('opening a next event', () => {
  const event = (markets: NextEventMarket[]) => next('KXNEXT-1', { markets });

  describe('picks its favourite market', () => {
    it('as the one with the highest middle', () => {
      expect(favouriteMarket([nm('A', { yesBid: 1000, yesAsk: 1200 }), nm('B', { yesBid: 6000, yesAsk: 6200 }), nm('C', { yesBid: 3000, yesAsk: 3200 })])).toBe('B');
    });

    it('using the one middle rule: a book with an empty side, both empty, or crossed has no middle and never wins', () => {
      // B's 70% bid alone has no middle; A's two sides give 55%. A lone 98% bid pins the price at 99%, and wins.
      expect(favouriteMarket([nm('A', { yesBid: 5400, yesAsk: 5600 }), nm('B', { yesBid: 9800, yesAsk: null })])).toBe('B');
      expect(favouriteMarket([nm('A', { yesBid: 5400, yesAsk: 5600 }), nm('B', { yesBid: 7000, yesAsk: null })])).toBe('A');
      expect(favouriteMarket([nm('A', { yesBid: 100, yesAsk: 300 }), nm('B', { yesBid: null, yesAsk: 9900 })])).toBe('A');
      expect(favouriteMarket([nm('A', { yesBid: null, yesAsk: null }), nm('B', { yesBid: 100, yesAsk: 300 })])).toBe('B');
      expect(favouriteMarket([nm('A', { yesBid: 6000, yesAsk: 5000 }), nm('B', { yesBid: 100, yesAsk: 300 })])).toBe('B'); // a crossed book has no middle
    });

    it('with a tie going to the first by strike, whatever the order of the read', () => {
      const tied = [nm('HI', { strikeLo: 90 }), nm('LO', { strikeLo: 70 }), nm('MID', { strikeLo: 80 })];
      expect(favouriteMarket(tied)).toBe('LO');
    });

    it('else the first by strike when none has a middle', () => {
      expect(favouriteMarket([nm('HI', { strikeLo: 90, yesBid: null, yesAsk: null }), nm('LO', { strikeLo: 70, yesBid: null, yesAsk: null })])).toBe('LO');
    });

    it('and none for an event without markets', () => {
      expect(favouriteMarket([])).toBeUndefined();
    });
  });

  it("sets the view's own event and favourite market", () => {
    expect(chooseEvent(event([nm('KXNEXT-1-A', { yesBid: 1000, yesAsk: 1200 }), nm('KXNEXT-1-B', { yesBid: 6000, yesAsk: 6200 })]))).toEqual({
      event: 'KXNEXT-1',
      selected: 'KXNEXT-1-B',
    });
  });

  it('leaves no market to select in an event that has none', () => {
    expect(chooseEvent(event([]))).toEqual({ event: 'KXNEXT-1', selected: undefined });
  });
});

describe('what the next events come after', () => {
  it("is the event in view's earliest market close, or none when no market has one", () => {
    expect(afterTsOf([{ closeTs: 300 }, { closeTs: 100 }, { closeTs: null }])).toBe(100);
    expect(afterTsOf([{ closeTs: null }])).toBeNull();
    expect(afterTsOf([])).toBeNull();
  });
});

describe('the chart kind', () => {
  it('is stacked areas when the event is mutually exclusive, and lines otherwise, whatever the probability source', () => {
    expect(chartKind(true)).toBe('stacked');
    expect(chartKind(false)).toBe('lines');
    expect(chartKind(null)).toBe('lines');
  });
});

describe('the history request', () => {
  const NOW = 1_800_000_000; // on every period's grid
  const HOUR = 3600;
  const DAY = 24 * HOUR;
  const mk = (openTs: number | null, closeTs: number | null) => ({ openTs, closeTs });
  /** `n` markets that all open and close at the given times. */
  const many = (n: number, openTs: number | null, closeTs: number | null) => Array.from({ length: n }, () => mk(openTs, closeTs));

  it('is 1-minute for an event whose earliest close is within a day, hourly otherwise', () => {
    expect(historyRange([mk(NOW - HOUR, NOW + DAY)], NOW)?.periodMinutes).toBe(1);
    expect(historyRange([mk(NOW - HOUR, NOW + DAY + 1)], NOW)?.periodMinutes).toBe(60);
    expect(historyRange([mk(NOW - HOUR, NOW + 10 * DAY), mk(NOW - HOUR, NOW + HOUR)], NOW)?.periodMinutes).toBe(1); // the earliest close counts
    expect(historyRange([mk(NOW - HOUR, NOW - 60)], NOW)?.periodMinutes).toBe(1); // closed already
    expect(historyRange([mk(NOW - HOUR, null)], NOW)?.periodMinutes).toBe(60);
  });

  it('starts at the earliest open time and ends now', () => {
    expect(historyRange([mk(NOW - 3 * HOUR, NOW + 10 * DAY), mk(NOW - 5 * HOUR, NOW + 10 * DAY), mk(null, NOW + 10 * DAY)], NOW)).toEqual({ periodMinutes: 60, fromTs: NOW - 5 * HOUR, toTs: NOW });
  });

  it('starts on the period grid, so the slot ends line up with the chart live slot', () => {
    // Opened at 12 minutes and 20 seconds past the hour: hourly slots start on the hour, one-minute slots on the minute.
    const open = NOW - 5 * HOUR + 12 * 60 + 20;
    const hourly = historyRange([mk(open, NOW + 10 * DAY)], NOW)!;
    expect(hourly.periodMinutes).toBe(60);
    expect(hourly.fromTs).toBe(NOW - 5 * HOUR);
    const minutes = historyRange([mk(open, NOW + HOUR)], NOW)!;
    expect(minutes.periodMinutes).toBe(1);
    expect(minutes.fromTs).toBe(NOW - 5 * HOUR + 12 * 60);
    // An end that is mid-period still ends on the whole second the clock gave.
    expect(historyRange([mk(open, NOW + 10 * DAY)], NOW + 1000.5)!.toTs).toBe(NOW + 1000);
    for (const nowSec of [NOW + 17, NOW + 1234, NOW + 59.9]) {
      const r = historyRange([mk(open, NOW + 10 * DAY)], nowSec)!;
      expect(r.fromTs % 3600).toBe(0);
    }
  });

  it('never asks for more than 5000 slots: it starts at the first slot that keeps to that, on a period boundary', () => {
    for (const [close, period] of [[NOW + HOUR, 1], [NOW + 10 * DAY, 60]] as const) {
      const slot = period * 60;
      const r = historyRange([mk(NOW - 1000 * DAY, close)], NOW)!;
      expect(r.periodMinutes).toBe(period);
      expect(r.fromTs % slot).toBe(0);
      expect(Math.ceil((r.toTs - r.fromTs) / slot)).toBeLessThanOrEqual(MAX_EVENT_HISTORY_SLOTS);
      // and it is the earliest such slot: one earlier would be too many
      expect(Math.ceil((r.toTs - (r.fromTs - slot)) / slot)).toBeGreaterThan(MAX_EVENT_HISTORY_SLOTS);
    }
  });

  it('keeps to the cap and to the grid when now is off the grid, whatever the open time', () => {
    // `Math.floor` for the first slot would pass at a `now` on both grids (as NOW is): off the grid it asks for one slot too many.
    for (const nowSec of [NOW + 17, NOW + 1234.5, NOW + 3599, NOW + 61]) {
      for (const open of [null, NOW - 1000 * DAY, NOW - 3 * HOUR - 41]) {
        for (const [close, period] of [[NOW + HOUR, 1], [NOW + 10 * DAY, 60]] as const) {
          const slot = period * 60;
          const r = historyRange([mk(open, close)], nowSec)!;
          expect(r.periodMinutes).toBe(period);
          expect(r.fromTs % slot).toBe(0);
          expect(Math.ceil((r.toTs - r.fromTs) / slot)).toBeLessThanOrEqual(MAX_EVENT_HISTORY_SLOTS);
          expect(r.fromTs).toBeLessThan(r.toTs);
        }
      }
    }
  });

  it('takes the later of the open time and that first slot, so a market opened just now gets its own short range', () => {
    expect(historyRange([mk(NOW - 60, NOW + HOUR)], NOW)).toEqual({ periodMinutes: 1, fromTs: NOW - 60, toTs: NOW });
  });

  it('falls back to the 5000-slot start when no market has an open time', () => {
    const r = historyRange([mk(null, NOW + 10 * DAY)], NOW)!;
    expect(Math.ceil((r.toTs - r.fromTs) / 3600)).toBeLessThanOrEqual(MAX_EVENT_HISTORY_SLOTS);
    expect(r.toTs - r.fromTs).toBeGreaterThan(4990 * 3600);
  });

  it('uses hourly bars when 1-minute bars across all the markets would pass the 5000 Kalshi allows', () => {
    // Six hours open and an hour to the close: 360 one-minute slots per market.
    const open = NOW - 6 * HOUR;
    expect(historyRange(many(13, open, NOW + HOUR), NOW)?.periodMinutes).toBe(1); // 4680 bars
    expect(historyRange(many(14, open, NOW + HOUR), NOW)?.periodMinutes).toBe(60); // 5040 bars
    // exactly at the cap (250 slots, 20 markets) is still fine; one market more is not
    expect(historyRange(many(20, NOW - 250 * 60, NOW + HOUR), NOW)?.periodMinutes).toBe(1);
    expect(historyRange(many(21, NOW - 250 * 60, NOW + HOUR), NOW)?.periodMinutes).toBe(60);
  });

  it('keeps the whole window when it falls back to hourly bars', () => {
    const r = historyRange(many(14, NOW - 6 * HOUR, NOW + HOUR), NOW)!;
    expect(r).toEqual({ periodMinutes: 60, fromTs: NOW - 6 * HOUR, toTs: NOW });
  });

  it('names its period by the same rule when there is nothing to read, so an unopened event closing within a day is a 1-minute one', () => {
    expect(historyPeriod([mk(NOW + HOUR, NOW + 2 * HOUR)], NOW)).toBe(1);
    expect(historyPeriod([mk(NOW + HOUR, NOW + 10 * DAY)], NOW)).toBe(60);
    expect(historyPeriod([mk(NOW + HOUR, null)], NOW)).toBe(60);
    expect(historyPeriod([], NOW)).toBe(60);
    for (const markets of [many(14, NOW - 6 * HOUR, NOW + HOUR), [mk(NOW - HOUR, NOW + DAY)], [mk(NOW - HOUR, NOW + 10 * DAY)]]) {
      expect(historyPeriod(markets, NOW)).toBe(historyRange(markets, NOW)!.periodMinutes);
    }
  });

  it('is nothing when there are no markets, or none has opened yet', () => {
    expect(historyRange([], NOW)).toBeNull();
    expect(historyRange([mk(NOW + HOUR, NOW + 2 * HOUR)], NOW)).toBeNull();
    expect(historyRange([mk(NOW, NOW + 2 * HOUR)], NOW)).toBeNull();
    // opened a few seconds ahead, inside the current period: not opened, whatever the grid says
    expect(historyRange([mk(NOW + 10, NOW + 2 * HOUR)], NOW)).toBeNull();
  });

  it('ends on a whole second', () => {
    expect(historyRange([mk(NOW - HOUR, NOW + DAY)], NOW + 0.7)!.toTs).toBe(NOW);
  });
});

describe('when the reads are made', () => {
  const view = (over: Partial<{ eventTicker: string; seriesTicker: string | null; state: 'reading' | 'ready' | 'failed' | 'not-found' }> = {}) => ({ eventTicker: 'KXA-1', seriesTicker: 'KXA', state: 'ready' as const, ...over });

  it('are keyed by the event and its series once the push for this event has said both', () => {
    expect(readKey(view(), 'KXA-1')).toBe('KXA-1|KXA');
    expect(readKey(view({ state: 'failed' }), 'KXA-1')).toBe('KXA-1|KXA'); // it knows its series, and the core is trying again
  });

  it('asks for no history of an event with no markets, though it still reads its next events', () => {
    const empty = { ...view(), markets: [] };
    expect(historyKey({ ...empty }, 'KXA-1')).toBeUndefined();
    expect(readKey(empty, 'KXA-1')).toBe('KXA-1|KXA');
    expect(historyKey({ ...view(), markets: [market('A')] }, 'KXA-1')).toBe('KXA-1|KXA');
    expect(historyKey(undefined, 'KXA-1')).toBeUndefined();
  });

  it.each([
    ['no push yet', undefined, 'KXA-1'],
    ['a push for another event', view({ eventTicker: 'KXB-1' }), 'KXA-1'],
    ['no event in view', view(), undefined],
    ['no series known', view({ seriesTicker: null }), 'KXA-1'],
    ['an event Kalshi does not have', view({ state: 'not-found' }), 'KXA-1'],
  ])('are not made with %s', (_name, v, event) => {
    expect(readKey(v, event)).toBeUndefined();
  });
});

describe('a read when a key comes back into view', () => {
  it('is made for a key never answered, or a new one, whatever the time', () => {
    expect(readDue(undefined, 'A', 1000)).toBe(true);
    expect(readDue({ key: 'B', at: 1000 }, 'A', 1001)).toBe(true);
  });

  it('is made only once the last answer is over a minute old', () => {
    expect(readDue({ key: 'A', at: 1000 }, 'A', 1000 + SHOW_REREAD_MS)).toBe(false);
    expect(readDue({ key: 'A', at: 1000 }, 'A', 1000 + SHOW_REREAD_MS + 1)).toBe(true);
    expect(readDue({ key: 'A', at: 1000 }, 'A', 1500)).toBe(false);
  });

  it('counts a failed read as a read: while reads keep failing, a key that comes back waits a minute too', () => {
    // The panel records the time of a read that failed as it does an answer's (a cancelled read is not recorded), so this is what it asks.
    const failedAt = 5000;
    expect(readDue({ key: 'A', at: failedAt }, 'A', failedAt + 1000)).toBe(false);
    expect(readDue({ key: 'A', at: failedAt }, 'A', failedAt + SHOW_REREAD_MS + 1)).toBe(true);
  });
});

describe('the limits', () => {
  it('show at most the protocol limit of next events', () => {
    const many = Array.from({ length: MAX_NEXT_EVENTS + 2 }, (_, i) => next(`E${i}`));
    expect(nextEventsToShow(many, undefined)).toHaveLength(MAX_NEXT_EVENTS);
  });
});

describe('the stale-answer guard', () => {
  const held = (key: string, value: string | undefined, error = '') => ({ key, value, error });

  it('shows an answer only under the key it was read for', () => {
    expect(heldFor(held('A', 'one'), 'A')).toEqual({ value: 'one', error: '' });
    expect(heldFor(held('A', 'one'), 'B')).toEqual({ value: undefined, error: '' });
    expect(heldFor(held('A', 'one', 'boom'), 'B')).toEqual({ value: undefined, error: '' });
    expect(heldFor(held('A', 'one'), undefined)).toEqual({ value: undefined, error: '' });
    expect(heldFor(emptyHeld<string>(undefined), undefined)).toEqual({ value: undefined, error: '' });
  });

  it('takes an answer for the key in view, replacing the earlier one and clearing an error', () => {
    expect(landed(held('A', 'one', 'boom'), 'A', 'A', { value: 'two' })).toEqual(held('A', 'two'));
    expect(landed(emptyHeld<string>('A'), 'A', 'A', { value: 'one' })).toEqual(held('A', 'one'));
  });

  it('drops an answer or an error that comes in after the key moved on, leaving the state as it was', () => {
    const now = held('B', 'new');
    expect(landed(now, 'A', 'B', { value: 'late' })).toBe(now);
    expect(landed(now, 'A', 'B', { error: 'late' })).toBe(now);
    expect(landed(now, 'A', undefined, { value: 'late' })).toBe(now);
  });

  it('keeps the earlier answer for the same key through an error, and has none for a key it never answered', () => {
    expect(landed(held('A', 'one'), 'A', 'A', { error: 'down' })).toEqual(held('A', 'one', 'down'));
    expect(landed(held('Z', 'old'), 'A', 'A', { error: 'down' })).toEqual(held('A', undefined, 'down'));
  });
});
