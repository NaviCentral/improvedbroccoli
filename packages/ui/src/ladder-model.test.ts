import { describe, expect, it } from 'vitest';
import { MAX_EVENT_HISTORY_SLOTS, type EventDistribution, type EventGridMarket, type SideValues } from '@improvedbroccoli/protocol';
import { reasonPhrase } from './event-grid-model';
import {
  chartKind,
  emptyHeld,
  heldFor,
  historyRange,
  ladderCellsKey,
  distributionSourceText,
  ladderHead,
  ladderRowCells,
  LADDER_COLUMNS,
  landed,
  liveMids,
  midOf,
  noPrice,
  orderMarkets,
  probabilityNote,
  probabilitySourceNote,
  readDue,
  SHOW_REREAD_MS,
} from './ladder-model';
import { marketOf } from './test-support/model-fixtures';

/** The value figures of a market the ladder doesn't use: nothing to show on either basis. */
const NO_SIDE: SideValues = { probability: null, ev: { kind: 'withheld', reason: 'no-probability' }, kelly: { kind: 'withheld', reason: 'no-probability' } };
const NO_VALUE: EventGridMarket['value'] = { fair: { yes: NO_SIDE, no: NO_SIDE }, mine: { yes: NO_SIDE, no: NO_SIDE } };

/** A market with every number present; tests null the ones they need. */
const market = (ticker: string, over: Partial<EventGridMarket> = {}): EventGridMarket => marketOf(ticker, { probability: 0.42, value: NO_VALUE }, over);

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

  it('reads with the period it is given, from the earliest open time to now', () => {
    expect(historyRange([mk(NOW - 3 * HOUR, NOW + 10 * DAY), mk(NOW - 5 * HOUR, NOW + 10 * DAY), mk(null, NOW + 10 * DAY)], NOW, 60)).toEqual({ periodMinutes: 60, fromTs: NOW - 5 * HOUR, toTs: NOW });
    expect(historyRange([mk(NOW - 3 * HOUR, NOW + HOUR)], NOW, 1)).toEqual({ periodMinutes: 1, fromTs: NOW - 3 * HOUR, toTs: NOW });
  });

  it('starts on the period grid, so the slot ends line up with the chart live slot', () => {
    // Opened at 12 minutes and 20 seconds past the hour: hourly slots start on the hour, one-minute slots on the minute.
    const open = NOW - 5 * HOUR + 12 * 60 + 20;
    expect(historyRange([mk(open, NOW + 10 * DAY)], NOW, 60)!.fromTs).toBe(NOW - 5 * HOUR);
    expect(historyRange([mk(open, NOW + HOUR)], NOW, 1)!.fromTs).toBe(NOW - 5 * HOUR + 12 * 60);
    // An end that is mid-period still ends on the whole second the clock gave.
    expect(historyRange([mk(open, NOW + 10 * DAY)], NOW + 1000.5, 60)!.toTs).toBe(NOW + 1000);
    for (const nowSec of [NOW + 17, NOW + 1234, NOW + 59.9]) {
      expect(historyRange([mk(open, NOW + 10 * DAY)], nowSec, 60)!.fromTs % 3600).toBe(0);
    }
  });

  it('never asks for more than 5000 slots: it starts at the first slot that keeps to that, on a period boundary', () => {
    for (const period of [1, 60] as const) {
      const slot = period * 60;
      const r = historyRange([mk(NOW - 1000 * DAY, NOW + HOUR)], NOW, period)!;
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
        for (const period of [1, 60] as const) {
          const slot = period * 60;
          const r = historyRange([mk(open, NOW + HOUR)], nowSec, period)!;
          expect(r.fromTs % slot).toBe(0);
          expect(Math.ceil((r.toTs - r.fromTs) / slot)).toBeLessThanOrEqual(MAX_EVENT_HISTORY_SLOTS);
          expect(r.fromTs).toBeLessThan(r.toTs);
        }
      }
    }
  });

  it('takes the later of the open time and that first slot, so a market opened just now gets its own short range', () => {
    expect(historyRange([mk(NOW - 60, NOW + HOUR)], NOW, 1)).toEqual({ periodMinutes: 1, fromTs: NOW - 60, toTs: NOW });
  });

  it('falls back to the 5000-slot start when no market has an open time', () => {
    const r = historyRange([mk(null, NOW + 10 * DAY)], NOW, 60)!;
    expect(Math.ceil((r.toTs - r.fromTs) / 3600)).toBeLessThanOrEqual(MAX_EVENT_HISTORY_SLOTS);
    expect(r.toTs - r.fromTs).toBeGreaterThan(4990 * 3600);
  });

  it('is nothing when there are no markets, or none has opened yet', () => {
    expect(historyRange([], NOW, 60)).toBeNull();
    expect(historyRange([mk(NOW + HOUR, NOW + 2 * HOUR)], NOW, 1)).toBeNull();
    expect(historyRange([mk(NOW, NOW + 2 * HOUR)], NOW, 1)).toBeNull();
    // opened a few seconds ahead, inside the current period: not opened, whatever the grid says
    expect(historyRange([mk(NOW + 10, NOW + 2 * HOUR)], NOW, 60)).toBeNull();
  });

  it('ends on a whole second', () => {
    expect(historyRange([mk(NOW - HOUR, NOW + DAY)], NOW + 0.7, 1)!.toTs).toBe(NOW);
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
