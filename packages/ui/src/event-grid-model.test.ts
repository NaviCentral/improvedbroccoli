import { constructTable } from '@tanstack/react-table';
// TanStack's own store bindings, for a table made outside React (react-table pins this exact table-core as its dependency).
import { storeReactivityBindings } from '@tanstack/table-core/store-reactivity-bindings';
import type { BasisValues, EventAccount, EventArbitrage, EventArbitrageSide, EventCoverage, EventGridMarket, EventLiveView, SideValues } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
// Type-only, so nothing of the core ships in the page: the words the pricing core can send.
import type { NotProvenReason, WithheldReason } from '../../core/src/pricing/types';
import {
  arbitrageDisplay,
  bookSums,
  chooseMarket,
  columnNote,
  flowText,
  flowWindowText,
  GRID_COLUMN_INFO,
  GRID_COLUMNS,
  GRID_COLUMNS_BY_BASIS,
  GRID_FEATURES,
  gridData,
  gridDraw,
  gridRowId,
  headText,
  holdOrder,
  moneyText,
  canRefresh,
  NO_REFRESH,
  refreshDraw,
  refreshNoteCleared,
  refreshPruned,
  refreshSettled,
  refreshStarted,
  naturalCompare,
  NONE,
  noneOfTheseRow,
  probabilityCellText,
  probabilityHeadNote,
  reasonPhrase,
  REASON_PHRASES,
  rowCells,
  rowCellsKey,
  selectedRow,
  stateLine,
  statusSortKey,
  statusText,
  wholeContractsText,
} from './event-grid-model';
import { marketOf } from './test-support/model-fixtures';
import { refreshBothFailedText } from './value-model';

/** A side with nothing to show, and a basis whose value figures are all withheld; tests fill in what they need. */
const NO_SIDE: SideValues = { probability: null, ev: { kind: 'withheld', reason: 'no-probability' }, kelly: { kind: 'withheld', reason: 'no-probability' } };
const NO_BASIS: BasisValues = { yes: NO_SIDE, no: NO_SIDE };

/** A side with an expected value (dollars per contract) and a Kelly size, or Kelly's "no edge" when `kellyQuantity` is null. */
const side = (perContract: number, kellyQuantity: number | null = 4831): SideValues => ({
  probability: 0.45,
  ev: { kind: 'value', value: { price: 4000, quantity: 100, cost: 426_900, perContract, percent: perContract / 0.4269 } },
  kelly:
    kellyQuantity === null
      ? { kind: 'withheld', reason: 'no-edge' }
      : { kind: 'value', value: { quantity: kellyQuantity, cost: 20_150_439, stake: 20_153_550, bankroll: 2_000_000_000, fullKelly: 0.040307, usedFraction: 0.010077, cappedByBook: false } },
});

/** A market with every number present; tests null the ones they need. */
const market = (ticker: string, over: Partial<EventGridMarket> = {}): EventGridMarket => marketOf(ticker, { probability: null, value: { fair: NO_BASIS, mine: NO_BASIS } }, over);

const ACCOUNT: EventAccount = {
  portfolio: { state: 'read', value: 2_000_000_000, readAt: 1_700_000_000 },
  positions: { state: 'read', holdsAny: false, readAt: 1_700_000_000 },
  bankroll: { source: 'portfolio', value: 2_000_000_000 },
  settings: 'read',
};

function view(over: Partial<EventLiveView> = {}): EventLiveView {
  return {
    eventTicker: 'KXEVENT-26NOV11',
    state: 'ready',
    title: 'An event',
    subTitle: null,
    seriesTicker: 'KXEVENT',
    category: null,
    mutuallyExclusive: true,
    readAt: 1_700_000_000,
    flowWindowSec: 900,
    markets: [market('A'), market('B')],
    bidSum: 9750,
    askSum: 10_250,
    coverage: { kind: 'proven' },
    arbitrage: { kind: 'withheld', reason: 'not-enough-size' },
    probability: { kind: 'none', reason: 'not-proven' },
    distribution: { kind: 'none', reason: 'not-proven' },
    owner: { state: 'ready', method: 'power' },
    account: ACCOUNT,
    ...over,
  };
}

/** One side of the flag; money in $0.000001 units (the core's pricing: one cent is 10000). */
const value = (profit: number, flagged: boolean): EventArbitrageSide => ({ kind: 'value', cost: 9_500_000, payout: 10_000_000, profit, flagged });
const arb = (yes: EventArbitrageSide, no: EventArbitrageSide): EventArbitrage => ({ kind: 'value', quantity: 1000, yes, no });
const proven: EventCoverage = { kind: 'proven' };

describe('the cells of a row', () => {
  it('shows prices as percentages, quantities in contracts, weight of money as a percentage and the flow signed', () => {
    const c = rowCells(market('A', { yesBid: 4125, last: 4200 }));
    expect(c.text).toEqual({
      outcome: 'Outcome A',
      bidQty: '123',
      bid: '41.25%',
      ask: '43%',
      askQty: '5',
      last: '42%',
      probability: NONE,
      mine: '',
      valueSide: NONE,
      valueEv: NONE,
      valueEvPct: NONE,
      valueKelly: NONE,
      volume: '10,000',
      openInterest: '2,500',
      weightOfMoney: '63%',
      netTakerFlow: '+12',
      status: '',
    });
    expect(c.flowSign).toBe('up');
  });

  it('shows the "none" mark for every missing number, and an empty book as no prices', () => {
    const c = rowCells(market('A', { yesBid: null, yesBidQty: null, yesAsk: null, yesAskQty: null, last: null, volume: null, openInterest: null, weightOfMoney: null }));
    for (const id of ['bidQty', 'bid', 'ask', 'askQty', 'last', 'volume', 'openInterest', 'weightOfMoney'] as const) expect(c.text[id]).toBe(NONE);
  });

  it('signs the net taker flow: a selling flow takes the minus sign, none is a plain zero', () => {
    expect(flowText(-350)).toBe('−3.5');
    expect(flowText(0)).toBe('0');
    expect(flowText(12)).toBe('+0.12');
    expect(rowCells(market('A', { netTakerFlow: -350 })).flowSign).toBe('down');
    expect(rowCells(market('A', { netTakerFlow: 0 })).flowSign).toBe('flat');
  });

  it('shows the status only when the market is not open', () => {
    expect(rowCells(market('A', { status: 'active' })).text.status).toBe('');
    expect(rowCells(market('A', { status: 'closed' })).text.status).not.toBe('');
    expect(rowCells(market('A', { status: 'some-new-word' })).text.status).toBe('some-new-word');
  });

  it('shows the result of a market that has one in its status, and any other text as it is', () => {
    const status = (over: Partial<EventGridMarket>) => rowCells(market('A', over)).text.status;
    expect(status({ status: 'finalized', result: 'yes' })).toContain('yes');
    expect(status({ status: 'finalized', result: 'no' })).toContain('no');
    expect(status({ status: 'finalized', result: null })).toBe('settled');
    expect(status({ status: 'finalized', result: 'scalar' })).toContain('scalar');
  });

  it('puts the result before the status words, so a narrow column that cuts the text short still shows it', () => {
    for (const result of ['yes', 'no']) {
      for (const status of ['determined', 'finalized']) {
        const text = statusText(status, result);
        expect(text.startsWith(result), text).toBe(true);
        expect(text.length).toBeGreaterThan(result.length); // the status words follow
      }
    }
    expect(statusText('determined', 'yes')).not.toBe(statusText('determined', 'no'));
  });

  it('does not read a status word that is also an object property as a function', () => {
    for (const word of ['constructor', 'toString', 'hasOwnProperty']) {
      expect(statusText(word), word).toBe(word);
      expect(statusText(word, 'yes'), word).toBe(`yes · ${word}`);
      expect(statusSortKey(word, null), word).toBe(`${word}\u0001`); // the word itself, then the separator and no result
    }
  });

  it('shows volume and open interest in whole contracts, "<1" under one, and the exact value in the title data', () => {
    expect(wholeContractsText(11_470_249)).toBe('114,702'); // 114,702.49 contracts
    expect(wholeContractsText(11_470_250)).toBe('114,703'); // rounds to the nearest
    expect(wholeContractsText(100)).toBe('1');
    expect(wholeContractsText(149)).toBe('1');
    expect(wholeContractsText(99)).toBe('<1');
    expect(wholeContractsText(1)).toBe('<1');
    expect(wholeContractsText(0)).toBe('0');
    expect(wholeContractsText(null)).toBe(NONE);
    const c = rowCells(market('A', { volume: 11_470_249, openInterest: 50 }));
    expect(c.text.volume).toBe('114,702');
    expect(c.text.openInterest).toBe('<1');
    expect(c.exact.volume).toContain('114,702.49');
    expect(c.exact.openInterest).toContain('0.5');
    expect(rowCells(market('A', { volume: null, openInterest: null })).exact).toEqual({ volume: null, openInterest: null });
    // Exactly one contract is "1 contract" in the title, anything else is plural.
    expect(rowCells(market('A', { volume: 100, openInterest: 150 })).exact).toEqual({ volume: '1 contract', openInterest: '1.5 contracts' });
    expect(rowCells(market('A', { volume: 0 })).exact.volume).toBe('0 contracts');
    // The bid and ask sizes are whole contracts, rounded down (depthText).
    expect(rowCells(market('A', { yesBidQty: 12_345 })).text.bidQty).toBe('123');
  });

  it('shortens a million contracts or more to millions, and a billion or more to billions, rounding on the whole contract first', () => {
    const contracts = (n: number) => wholeContractsText(n * 100);
    expect(contracts(999_999)).toBe('999,999');
    expect(contracts(999_999.4)).toBe('999,999');
    expect(contracts(999_999.5)).toBe('1.00M');
    expect(contracts(999_999.6)).toBe('1.00M'); // rounds to 1,000,000 whole contracts first, not "1,000,000"
    expect(contracts(1_000_000)).toBe('1.00M');
    expect(contracts(12_345_678)).toBe('12.35M');
    expect(contracts(999_994_999)).toBe('999.99M');
    expect(contracts(999_995_000)).toBe('1.00B'); // never "1000.00M"
    expect(contracts(1e9)).toBe('1.00B');
    expect(contracts(1_234_567_890)).toBe('1.23B');
    expect(rowCells(market('A', { volume: 1_234_567_800 })).text.volume).toBe('12.35M');
    // The exact value stays in the title.
    expect(rowCells(market('A', { volume: 1_234_567_800 })).exact.volume).toContain('12,345,678');
  });

  it('has a key that sees a change in the exact volume or open interest even when the rounded number is the same', () => {
    const volumeKey = (volume: number) => rowCellsKey(rowCells(market('A', { volume })));
    expect(volumeKey(11_470_210)).not.toBe(volumeKey(11_470_220));
    const oiKey = (openInterest: number) => rowCellsKey(rowCells(market('A', { openInterest })));
    expect(oiKey(11_470_210)).not.toBe(oiKey(11_470_220));
    // And with the shortened form: the same "12.35M" for different exact values.
    expect(volumeKey(1_234_567_800)).not.toBe(volumeKey(1_234_567_900));
    expect(oiKey(1_234_567_800)).not.toBe(oiKey(1_234_567_900));
  });

  it('falls back to the ticker for a market with no outcome name', () => {
    expect(rowCells(market('KXA-1', { label: '' })).text.outcome).toBe('KXA-1');
  });

  it('marks a book that is not live, with a reason, and a live one not at all', () => {
    expect(rowCells(market('A')).bookLive).toBe(true);
    expect(rowCells(market('A')).bookNote).toBe('');
    for (const book of ['unreliable', 'waiting', 'unavailable'] as const) {
      const c = rowCells(market('A', { book }));
      expect(c.bookLive).toBe(false);
      expect(c.bookNote).not.toBe('');
    }
  });

  it('marks a market that pays a fraction or whose payout is unknown, with a reason, and not one that pays $1', () => {
    expect(rowCells(market('A')).payout).toBeNull();
    const fraction = rowCells(market('A', { payout: 'fraction' })).payout;
    const unknown = rowCells(market('A', { payout: 'unknown' })).payout;
    expect(fraction?.note).toBeTruthy();
    expect(unknown?.note).toBeTruthy();
    expect(fraction?.text).not.toBe(unknown?.text);
  });

  it('has a key that changes when anything shown changes, and only then', () => {
    const key = (m: EventGridMarket) => rowCellsKey(rowCells(m));
    expect(key(market('A'))).toBe(key(market('A')));
    expect(key(market('A', { yesBid: 4000 }))).not.toBe(key(market('A')));
    expect(key(market('A', { book: 'unreliable' }))).not.toBe(key(market('A')));
    expect(key(market('A', { payout: 'fraction' }))).not.toBe(key(market('A')));
    expect(key(market('A', { yesBid: 4100.4 }))).toBe(key(market('A', { yesBid: 4100.4 })));
    expect(key(market('A', { status: 'closed' }))).not.toBe(key(market('A')));
    expect(key(market('A', { status: 'finalized', result: 'yes' }))).not.toBe(key(market('A', { status: 'finalized', result: 'no' })));
  });

  it('has a key that a change to a field that is not shown leaves alone', () => {
    const key = (m: EventGridMarket) => rowCellsKey(rowCells(m));
    expect(key(market('A', { openTs: 1_700_000_999 }))).toBe(key(market('A')));
    expect(key(market('A', { closeTs: 1_800_000_999 }))).toBe(key(market('A')));
  });
});

describe('the net taker flow heading', () => {
  it('says 15 minutes once the flow covers them, and how long it has run before that', () => {
    expect(flowWindowText(900)).toBe('15m');
    expect(flowWindowText(5000)).toBe('15m');
    expect(flowWindowText(899)).toBe('14m');
    expect(flowWindowText(240)).toBe('4m');
    expect(flowWindowText(40)).toBe('40s');
    expect(flowWindowText(0)).toBe('0s');
  });

  it('carries the window, and only the flow heading does', () => {
    const flow = GRID_COLUMN_INFO.find((c) => c.id === 'netTakerFlow')!;
    const bid = GRID_COLUMN_INFO.find((c) => c.id === 'bid')!;
    expect(headText(flow, view({ flowWindowSec: 120 }))).toContain('2m');
    expect(headText(flow, view({ flowWindowSec: 900 }))).toContain('15m');
    expect(headText(flow, undefined)).toContain('0s');
    expect(headText(bid, view({ flowWindowSec: 120 }))).toBe(headText(bid, view({ flowWindowSec: 900 })));
  });
});

describe('the probability and Mine columns', () => {
  it("show the probability with at most one decimal, the owner's with exactly one, and the dash or nothing when there is none", () => {
    const c = rowCells(market('A', { probability: 0.4125, mine: 455 }));
    expect(c.text.probability).toBe('41.3%');
    expect(c.text.mine).toBe('45.5');
    expect(probabilityCellText(0.5)).toBe('50%');
    expect(probabilityCellText(null)).toBe(NONE);
    expect(rowCells(market('A', { mine: 0 })).text.mine).toBe('0.0');
  });

  it('keep the probability heading short, and name the method in its hover, with where the numbers come from', () => {
    const col = GRID_COLUMN_INFO.find((c) => c.id === 'probability')!;
    expect(headText(col, view({ probability: { kind: 'fair', method: 'shin' } }))).toBe('Fair');
    expect(headText(col, view({ probability: { kind: 'fair', method: 'worst-case' } }))).toBe('Fair');
    expect(headText(col, view({ probability: { kind: 'reference' } }))).toBe('Ref.');
    expect(headText(col, view({ probability: { kind: 'none', reason: 'not-proven' } }))).toBe('Fair');
    for (const method of ['power', 'multiplicative', 'shin', 'worst-case'] as const) expect(probabilityHeadNote({ kind: 'fair', method })).toContain(`by the ${method} method`);
    expect(probabilityHeadNote({ kind: 'none', reason: 'not-proven' })).toContain(reasonPhrase('not-proven'));
  });

  it('sort by the number, with a missing value last either way, and a change of the owner value changes the row key', () => {
    const rows = [market('A', { mine: 300 }), market('B', { mine: null }), market('C', { mine: 500 })];
    const ids = (desc: boolean) =>
      constructTable({ features: { ...GRID_FEATURES, coreReactivityFeature: storeReactivityBindings() } as typeof GRID_FEATURES, columns: GRID_COLUMNS, data: rows, getRowId: gridRowId, state: { sorting: [{ id: 'mine', desc }] } })
        .getRowModel()
        .rows.map((r) => r.id);
    expect(ids(true)).toEqual(['C', 'A', 'B']);
    expect(ids(false)).toEqual(['A', 'C', 'B']);
    expect(rowCellsKey(rowCells(market('A', { mine: 300 })))).not.toBe(rowCellsKey(rowCells(market('A', { mine: 310 }))));
  });
});

describe('the book %', () => {
  it('shows both sums as percentages', () => {
    const sums = bookSums(view({ bidSum: 9750, askSum: 10_250 }));
    expect(sums.bids).toBe('97.5%');
    expect(sums.asks).toBe('102.5%');
  });

  it('shows the "none" mark for a side some market lacks, and still the other side', () => {
    const sums = bookSums(view({ bidSum: null, askSum: 10_250 }));
    expect(sums.bids).toBe(NONE);
    expect(sums.asks).toBe('102.5%');
    expect(sums.note).not.toBe(bookSums(view()).note); // the note says why one is missing
    expect(bookSums(view({ bidSum: null, askSum: null })).asks).toBe(NONE);
  });

  it('explains a blank sum with every cause, not only a market lacking a side, and says nothing when both sums show', () => {
    const why = (bidSum: number | null, askSum: number | null) => bookSums(view({ bidSum, askSum })).note;
    for (const note of [why(null, 10_250), why(9750, null), why(null, null)]) {
      expect(note).toContain('no bid or ask');
      expect(note).toMatch(/skipped/); // a market the latest read skipped
      expect(note).toMatch(/created since the read/);
      expect(note).toMatch(/active on both/);
    }
    expect(why(9750, 10_250)).not.toContain('blank');
  });
});

describe('the arbitrage flag', () => {
  it('is shown only on a proven event, with a value, and a flagged side', () => {
    const flagged = arb(value(45_000, true), value(-20_000, false));
    const shown = arbitrageDisplay(proven, flagged);
    expect(shown.kind).toBe('flag');
    expect(shown.kind === 'flag' && shown.sides).toEqual([{ side: 'YES', profit: '+$0.045' }]);

    expect(arbitrageDisplay({ kind: 'not-proven', reason: 'no-resolution' }, flagged).kind).toBe('quiet');
    expect(arbitrageDisplay(proven, arb(value(-1000, false), value(-2000, false))).kind).toBe('quiet');
    expect(arbitrageDisplay(proven, { kind: 'withheld', reason: 'not-enough-size' }).kind).toBe('quiet');
    expect(arbitrageDisplay(proven, arb({ kind: 'withheld', reason: 'fee-unknown' }, value(3000, true))).kind).toBe('flag');
  });

  it('shows each flagged side with its profit', () => {
    const shown = arbitrageDisplay(proven, arb(value(450_000, true), value(1_234_500, true)));
    expect(shown.kind === 'flag' && shown.sides).toEqual([
      { side: 'YES', profit: '+$0.45' },
      { side: 'NO', profit: '+$1.2345' },
    ]);
  });

  it('says quietly why nothing is flagged, in plain words', () => {
    const notProven = arbitrageDisplay({ kind: 'not-proven', reason: 'no-resolution' }, { kind: 'withheld', reason: 'not-proven' });
    expect(notProven.note).toContain(reasonPhrase('no-resolution'));
    const withheld = arbitrageDisplay(proven, { kind: 'withheld', reason: 'fee-unknown' });
    expect(withheld.note).toContain(reasonPhrase('fee-unknown'));
  });
});

describe('money', () => {
  it('shows $0.000001 units as signed dollars, exactly, with at least two decimals and at most six', () => {
    expect(moneyText(450_000)).toBe('+$0.45');
    expect(moneyText(4500)).toBe('+$0.0045');
    expect(moneyText(10_000)).toBe('+$0.01'); // one cent
    expect(moneyText(1_000_000)).toBe('+$1.00');
    expect(moneyText(-1_234_567)).toBe('−$1.234567');
    expect(moneyText(1)).toBe('+$0.000001');
    expect(moneyText(0)).toBe('$0.00');
  });

  it('puts the same unit in the flag and in its hover note', () => {
    const shown = arbitrageDisplay(proven, arb(value(4500, true), value(-450_000, false)));
    expect(shown.kind === 'flag' && shown.sides).toEqual([{ side: 'YES', profit: '+$0.0045' }]);
    expect(shown.kind === 'flag' && shown.note).toContain('+$0.0045 after fees');
    expect(shown.kind === 'flag' && shown.note).toContain('−$0.45 after fees');
  });
});

describe('the reason phrases', () => {
  it('has a plain phrase for every word the pricing core sends', () => {
    // Enforced by the typecheck: a word added to the core's `NotProvenReason` or `WithheldReason` that the table lacks fails here.
    const everyWord: Record<NotProvenReason | WithheldReason, string> = REASON_PHRASES;
    for (const word of Object.keys(everyWord)) expect(reasonPhrase(word), word).not.toBe(word);
  });

  it('is not fooled by a word that is also an object property', () => {
    expect(reasonPhrase('constructor')).toBe('constructor');
    expect(reasonPhrase('toString')).toBe('toString');
  });

  it('shows a word it does not know as it is', () => {
    expect(reasonPhrase('a-reason-added-later')).toBe('a-reason-added-later');
  });
});

describe('the "if none of these" row', () => {
  it('is there unless the event is proven to cover every outcome, with the reason in plain words', () => {
    expect(noneOfTheseRow({ kind: 'proven' })).toBeNull();
    expect(noneOfTheseRow({ kind: 'not-proven', reason: 'no-tail' })).toMatchObject({ reason: 'no-tail', phrase: reasonPhrase('no-tail') });
    expect(noneOfTheseRow({ kind: 'not-proven', reason: 'no-tail' })?.text).toContain(reasonPhrase('no-tail'));
    expect(noneOfTheseRow({ kind: 'not-proven', reason: 'brand-new' })?.phrase).toBe('brand-new');
  });

  it('is also there when the arbitrage is withheld as not proven, whatever the coverage says', () => {
    expect(noneOfTheseRow(proven, { kind: 'withheld', reason: 'not-proven' })?.reason).toBe('not-proven');
    expect(noneOfTheseRow(proven, { kind: 'withheld', reason: 'fee-unknown' })).toBeNull();
    expect(noneOfTheseRow(proven, arb(value(1, false), value(1, false)))).toBeNull();
    expect(noneOfTheseRow({ kind: 'not-proven', reason: 'no-tail' }, { kind: 'withheld', reason: 'not-proven' })?.reason).toBe('no-tail');
  });
});

describe('the "if none of these" row when the arbitrage check, not the coverage, says not proven', () => {
  it("doesn't say that the event isn't proven twice", () => {
    const text = noneOfTheseRow(proven, { kind: 'withheld', reason: 'not-proven' })!.text;
    expect(text.match(/(?:not|n't) proven/gi)).toHaveLength(1); // "Not proven" and "isn't proven" both count
    expect(text).not.toContain(reasonPhrase('not-proven'));
  });
});

describe('holding the row order while a cell is edited', () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ id }));
  const ids = (r: readonly { id: string }[]) => r.map((x) => x.id);

  it("keeps the rows as the table has them with nothing held", () => {
    expect(ids(holdOrder(rows('b', 'a', 'c'), null))).toEqual(['b', 'a', 'c']);
  });

  it('puts the rows back in the held order after a push re-sorts them', () => {
    expect(ids(holdOrder(rows('c', 'b', 'a'), ['a', 'b', 'c']))).toEqual(['a', 'b', 'c']);
  });

  it('puts a market that was not there last, and drops one that is gone', () => {
    expect(ids(holdOrder(rows('n', 'c', 'a'), ['a', 'b', 'c']))).toEqual(['a', 'c', 'n']);
  });
});

describe('sorting (TanStack Table)', () => {
  /** The grid's own table, made outside React: its features and columns, with TanStack's store in place of React's. */
  const headless = (data: EventGridMarket[], sorting: { id: string; desc: boolean }[]) =>
    constructTable({ features: { ...GRID_FEATURES, coreReactivityFeature: storeReactivityBindings() } as typeof GRID_FEATURES, columns: GRID_COLUMNS, data, getRowId: gridRowId, state: { sorting } });
  const rows = [market('A', { yesBid: 3000, label: 'Beta' }), market('B', { yesBid: null, label: 'alpha' }), market('C', { yesBid: 5000, label: 'Gamma' }), market('D', { yesBid: 1000, label: 'Delta 10' })];
  const tableOf = (sorting: { id: string; desc: boolean }[]) => headless(rows, sorting);
  const order = (sorting: { id: string; desc: boolean }[]) => tableOf(sorting).getRowModel().rows.map((r) => r.id);

  it("keeps the view's order with no sorting", () => {
    expect(order([])).toEqual(['A', 'B', 'C', 'D']);
  });

  it('sorts by a number either way, with a missing value last both ways', () => {
    expect(order([{ id: 'bid', desc: true }])).toEqual(['C', 'A', 'D', 'B']);
    expect(order([{ id: 'bid', desc: false }])).toEqual(['D', 'A', 'C', 'B']);
  });

  it('sorts the outcomes by name, ignoring case', () => {
    expect(order([{ id: 'outcome', desc: false }])).toEqual(['B', 'A', 'D', 'C']);
  });

  it('sorts the status by its words first and its result second, so rows with the same status sit together', () => {
    const data = [
      market('A', { status: 'finalized', result: 'yes' }),
      market('B', { status: 'closed', result: null }),
      market('C', { status: 'finalized', result: 'no' }),
      market('D', { status: 'finalized', result: null }),
      market('E', { status: 'finalized', result: 'yes' }),
      market('F', { status: 'active', result: null }),
      market('G', { status: 'finalized', result: 'no' }),
    ];
    const ids = (desc: boolean) => headless(data, [{ id: 'status', desc }]).getRowModel().rows.map((r) => r.id);
    // "closed" before "settled"; among the settled, no result first, then "no", then "yes"; the open market (no status text) last.
    expect(ids(false)).toEqual(['B', 'D', 'C', 'G', 'A', 'E', 'F']);
    expect(ids(true)).toEqual(['A', 'E', 'C', 'G', 'D', 'B', 'F']);
    expect(statusSortKey('finalized', null)).not.toBe(statusSortKey('finalized', 'no'));
    expect(statusSortKey('active', null)).toBeUndefined();
    expect(statusSortKey('active', 'yes')).toBeDefined();
    expect(statusText('active', 'yes')).toBe('result: yes'); // an open market with a result has no status words to put it after
  });

  it('sorts decimal labels as numbers, not as text', () => {
    const labels = ['80.5', '80.25', '9', '100', 'Above 10', 'Above 9', 'Other'];
    const data = labels.map((label, i) => market(`T${i}`, { label }));
    const sorted = headless(data, [{ id: 'outcome', desc: false }]).getRowModel().rows.map((r) => r.original.label);
    expect(sorted).toEqual(['9', '80.25', '80.5', '100', 'Above 9', 'Above 10', 'Other']);
  });

  it('compares names naturally: numbers as numbers, text without regard to case', () => {
    expect(naturalCompare('80.25', '80.5')).toBeLessThan(0);
    expect(naturalCompare('80.5', '80.25')).toBeGreaterThan(0);
    expect(naturalCompare('-5 to 0', '-10 to -5')).toBeGreaterThan(0);
    expect(naturalCompare('B-2', 'b-10')).toBeLessThan(0);
    expect(naturalCompare('alpha', 'Alpha')).toBe(0);
    expect(naturalCompare('7', 'seven')).toBeLessThan(0);
    expect(naturalCompare('80', '80 or more')).toBeLessThan(0);
  });

  it('reads digit groups joined by commas as one number', () => {
    expect(naturalCompare('$999', '$1,000')).toBeLessThan(0);
    expect(naturalCompare('$1,000', '$999')).toBeGreaterThan(0);
    expect(naturalCompare('$9,500', '$10,000')).toBeLessThan(0);
    expect(naturalCompare('97,500.25', '97,500.5')).toBeLessThan(0);
    expect(naturalCompare('$1,000', '$1,000')).toBe(0);
    expect(naturalCompare('$1,000 to $2,000', '$1,000 to $10,000')).toBeLessThan(0);
    expect(naturalCompare('-1,000', '-999')).toBeLessThan(0);
    const labels = ['$10,000 or more', '$1,000 to $1,999', '$999 or less', '$2,500 to $2,999'];
    const data = labels.map((label, i) => market(`T${i}`, { label }));
    const sorted = headless(data, [{ id: 'outcome', desc: false }]).getRowModel().rows.map((r) => r.original.label);
    expect(sorted).toEqual(['$999 or less', '$1,000 to $1,999', '$2,500 to $2,999', '$10,000 or more']);
  });

  it('sorts the flow by its signed value, not its text', () => {
    const flows = [market('A', { netTakerFlow: -500 }), market('B', { netTakerFlow: 20 }), market('C', { netTakerFlow: 0 })];
    expect(headless(flows, [{ id: 'netTakerFlow', desc: true }]).getRowModel().rows.map((r) => r.id)).toEqual(['B', 'C', 'A']);
  });

  it('can sort by every column', () => {
    const t = tableOf([]);
    for (const col of GRID_COLUMN_INFO) expect(t.getColumn(col.id)?.getCanSort(), col.id).toBe(true);
  });

  it('goes largest first on a number, then smallest first, then back to the order of the view', () => {
    expect(tableOf([]).getColumn('volume')!.getNextSortingOrder()).toBe('desc');
    expect(tableOf([{ id: 'volume', desc: true }]).getColumn('volume')!.getNextSortingOrder()).toBe('asc');
    expect(tableOf([{ id: 'volume', desc: false }]).getColumn('volume')!.getNextSortingOrder()).toBe(false);
    expect(tableOf([]).getColumn('outcome')!.getNextSortingOrder()).toBe('asc');
  });
});

describe('the value columns', () => {
  const valued = (fair: BasisValues, mine: BasisValues = NO_BASIS) => market('A', { value: { fair, mine } });
  const sortedIds = (data: EventGridMarket[], basis: 'fair' | 'mine', sorting: { id: string; desc: boolean }[]) =>
    constructTable({ features: { ...GRID_FEATURES, coreReactivityFeature: storeReactivityBindings() } as typeof GRID_FEATURES, columns: GRID_COLUMNS_BY_BASIS[basis], data, getRowId: gridRowId, state: { sorting } })
      .getRowModel()
      .rows.map((r) => r.id);

  it('come right after Mine, in the order side, expected value, percentage, Kelly', () => {
    const ids = GRID_COLUMN_INFO.map((c) => c.id);
    expect(ids.slice(ids.indexOf('mine'), ids.indexOf('mine') + 5)).toEqual(['mine', 'valueSide', 'valueEv', 'valueEvPct', 'valueKelly']);
  });

  it("show the chosen basis' figures in the row's cells", () => {
    const m = valued({ yes: side(0.0231), no: side(-0.0966) }, { yes: side(-0.01), no: side(0.02, null) });
    expect(rowCells(m, 'fair').text.valueSide).toBe('Buy YES');
    expect(rowCells(m, 'fair').text.valueEv).toBe('+2.31¢');
    expect(rowCells(m).text.valueSide).toBe('Buy YES'); // fair by default
    expect(rowCells(m, 'mine').text.valueSide).toBe('Buy NO');
    expect(rowCells(m, 'mine').text.valueKelly).toBe('no edge'); // positive expected value, but Kelly's own gate says no edge
  });

  it("change the row's key when a figure or the basis changes, so the memoised row redraws", () => {
    const key = (m: EventGridMarket, basis: 'fair' | 'mine' = 'fair') => rowCellsKey(rowCells(m, basis));
    const a = valued({ yes: side(0.0231), no: side(-0.0966) });
    // The same shown texts, but a different figure in the popover (the NO side's expected value): the key must still differ.
    const b = valued({ yes: side(0.0231), no: side(-0.0967) });
    expect(key(a)).not.toBe(key(b));
    expect(key(a)).toBe(key(valued({ yes: side(0.0231), no: side(-0.0966) })));
    expect(key(a, 'fair')).not.toBe(key(a, 'mine'));
  });

  it("sort by the shown side's figures on the chosen basis, a row with none last either way", () => {
    const rows = [
      market('A', { value: { fair: { yes: side(0.01), no: side(-0.5) }, mine: { yes: side(-0.2), no: side(-0.3) } } }),
      market('B', { value: { fair: { yes: side(-0.4), no: side(0.05) }, mine: { yes: side(0.3), no: side(0.1) } } }),
      market('C'), // nothing on either basis
      market('D', { value: { fair: { yes: side(0.03), no: side(0.02) }, mine: NO_BASIS } }),
    ];
    expect(sortedIds(rows, 'fair', [{ id: 'valueEv', desc: true }])).toEqual(['B', 'D', 'A', 'C']);
    expect(sortedIds(rows, 'fair', [{ id: 'valueEv', desc: false }])).toEqual(['A', 'D', 'B', 'C']);
    expect(sortedIds(rows, 'mine', [{ id: 'valueEv', desc: true }])).toEqual(['B', 'A', 'C', 'D']);
    expect(sortedIds(rows, 'fair', [{ id: 'valueSide', desc: false }])).toEqual(['B', 'A', 'D', 'C']); // "Buy NO" before "Buy YES"
  });

  it('re-sort at once when the basis changes with the same markets', () => {
    const rows = [
      market('A', { value: { fair: { yes: side(0.01), no: side(-0.5) }, mine: { yes: side(0.3), no: side(0.1) } } }),
      market('B', { value: { fair: { yes: side(0.05), no: side(-0.5) }, mine: { yes: side(-0.2), no: side(-0.3) } } }),
    ];
    const sorting = [{ id: 'valueEv', desc: true }];
    const make = () =>
      constructTable({ features: { ...GRID_FEATURES, coreReactivityFeature: storeReactivityBindings() } as typeof GRID_FEATURES, columns: GRID_COLUMNS_BY_BASIS.fair, data: gridData(rows), getRowId: gridRowId, state: { sorting } });
    const ids = (t: ReturnType<typeof make>) => t.getRowModel().rows.map((r) => r.id);
    // The trap: new columns over the same data array leave TanStack's memoized order as it was.
    const stuck = make();
    expect(ids(stuck)).toEqual(['B', 'A']);
    stuck.setOptions((p) => ({ ...p, columns: GRID_COLUMNS_BY_BASIS.mine }));
    expect(ids(stuck)).toEqual(['B', 'A']);
    // The fix: a fresh data array with the new columns.
    const table = make();
    expect(ids(table)).toEqual(['B', 'A']);
    table.setOptions((p) => ({ ...p, columns: GRID_COLUMNS_BY_BASIS.mine, data: gridData(rows) }));
    expect(ids(table)).toEqual(['A', 'B']);
    expect(gridData(rows)).not.toBe(rows);
    expect(gridData(rows)).toEqual(rows);
  });

  it('say which basis their heading notes are worked against, and the Kelly one says the caps are not there yet', () => {
    const kelly = GRID_COLUMN_INFO.find((c) => c.id === 'valueKelly')!;
    expect(columnNote(kelly, 'fair')).toContain('fair probabilities');
    expect(columnNote(kelly, 'mine')).toContain('your own probabilities');
    expect(columnNote(kelly, 'fair')).toContain("before improvedbroccoli's own caps on an order (1 contract an order, 3 open orders, 3 contracts a market or event while the caps hold)");
    const bid = GRID_COLUMN_INFO.find((c) => c.id === 'bid')!;
    expect(columnNote(bid, 'mine')).toBe(bid.note);
  });

  it('have a plain phrase for the words only improvedbroccoli sends', () => {
    expect(reasonPhrase('no-probability')).not.toBe('no-probability');
    expect(reasonPhrase('no-read-key')).not.toBe('no-read-key');
  });
});

describe('which event and market the grid shows', () => {
  it('chooses an event and the market selected in it', () => {
    expect(chooseMarket('KXE-1', 'KXE-1-A')).toEqual({ event: 'KXE-1', selected: 'KXE-1-A' });
  });

  it("highlights the selected market only when it is one of the event's", () => {
    const markets = [market('KXE-1-A'), market('KXE-1-B')];
    expect(selectedRow(markets, 'KXE-1-B')).toBe('KXE-1-B');
    expect(selectedRow(markets, 'KXOTHER-1')).toBeUndefined();
    expect(selectedRow(markets, undefined)).toBeUndefined();
  });
});

describe('the state line', () => {
  it('asks for an event, says it is reading, that it failed, or an error, and nothing once ready', () => {
    expect(stateLine(undefined, undefined, '')).toEqual({ kind: 'pick' });
    expect(stateLine('KXE-1', undefined, '')).toEqual({ kind: 'reading' });
    expect(stateLine('KXE-1', view({ state: 'reading' }), '')).toEqual({ kind: 'reading' });
    expect(stateLine('KXE-1', view({ state: 'failed' }), '')).toEqual({ kind: 'failed' });
    expect(stateLine('KXE-1', view({ state: 'not-found', markets: [] }), '')).toEqual({ kind: 'not-found' });
    expect(stateLine('KXE-1', undefined, 'too many subscriptions')).toEqual({ kind: 'error', message: 'too many subscriptions' });
    expect(stateLine('KXE-1', view(), '')).toEqual({ kind: 'none' });
  });
});

describe('what the panel draws', () => {
  it('draws only the state line for an event Kalshi no longer has, though the view still holds its earlier markets', () => {
    const gone = view({ state: 'not-found', markets: [market('A'), market('B')], coverage: { kind: 'not-proven', reason: 'no-tail' } });
    expect(gridDraw('KXE-1', gone, '')).toEqual({ line: { kind: 'not-found' }, header: false, rows: false, noneRow: null, emptyNote: false });
  });

  it('draws no earlier rows for a not-found view even when an error takes the state line first', () => {
    const gone = view({ state: 'not-found', markets: [market('A'), market('B')], coverage: { kind: 'not-proven', reason: 'no-tail' } });
    const d = gridDraw('KXE-1', gone, 'some error');
    expect(d.line).toEqual({ kind: 'error', message: 'some error' });
    expect(d).toMatchObject({ header: false, rows: false, noneRow: null, emptyNote: false });
  });

  it('draws the header, the rows and the "if none of these" row of a ready event that has them', () => {
    const d = gridDraw('KXE-1', view({ coverage: { kind: 'not-proven', reason: 'no-tail' } }), '');
    expect(d.header).toBe(true);
    expect(d.rows).toBe(true);
    expect(d.noneRow?.reason).toBe('no-tail');
    expect(d.emptyNote).toBe(false);
    expect(gridDraw('KXE-1', view(), '').noneRow).toBeNull();
  });

  it('keeps the earlier markets of an event that failed to read, notes an empty one, and draws nothing before a view', () => {
    expect(gridDraw('KXE-1', view({ state: 'failed' }), '')).toMatchObject({ header: true, rows: true, noneRow: null });
    expect(gridDraw('KXE-1', view({ state: 'failed', markets: [] }), '')).toMatchObject({ header: false, rows: false });
    expect(gridDraw('KXE-1', view({ markets: [] }), '')).toMatchObject({ rows: false, emptyNote: true });
    expect(gridDraw('KXE-1', undefined, '')).toMatchObject({ header: false, rows: false, noneRow: null, emptyNote: false });
    expect(gridDraw(undefined, undefined, '').line).toEqual({ kind: 'pick' });
  });
});

describe('Refresh, kept per event', () => {
  const acct = (portfolio: Partial<EventAccount['portfolio']>, positions: Partial<EventAccount['positions']>) => ({
    portfolio: { state: 'read' as const, value: 1, readAt: 100, ...portfolio },
    positions: { state: 'read' as const, holdsAny: false, readAt: 100, ...positions },
  });

  it('never sends a second request for an event whose request is out, even after switching to another event and back', () => {
    let st = refreshStarted(NO_REFRESH, 'A');
    expect(canRefresh(st, 'A')).toBe(false);
    st = refreshStarted(st, 'B');
    expect(canRefresh(st, 'B')).toBe(false);
    expect(refreshDraw(st, 'A', undefined).out).toBe(true); // back on A: still out
    expect(canRefresh(st, 'A')).toBe(false);
    st = refreshSettled(st, 'B', { kind: 'answer', portfolio: 'read', positions: 'read' }, 200);
    expect(canRefresh(st, 'B')).toBe(true);
    expect(canRefresh(st, 'A')).toBe(false); // B's answer leaves A's request out
  });

  it('settles only a request that is out, so a late answer changes nothing', () => {
    const st = refreshSettled(refreshStarted(NO_REFRESH, 'A'), 'A', { kind: 'failed', text: "Couldn't refresh: x" }, 200.7);
    expect(st.get('A')).toEqual({ state: 'failed', text: "Couldn't refresh: x", at: 200 });
    expect(refreshSettled(st, 'A', { kind: 'answer', portfolio: 'read', positions: 'read' }, 300)).toBe(st);
    expect(refreshSettled(NO_REFRESH, 'A', { kind: 'cancelled' }, 300)).toBe(NO_REFRESH);
  });

  it('leaves no note after a cancelled request or an answer where at most one read failed', () => {
    const out = refreshStarted(NO_REFRESH, 'A');
    expect(refreshSettled(out, 'A', { kind: 'cancelled' }, 1).has('A')).toBe(false);
    for (const [portfolio, positions] of [['read', 'read'], ['failed', 'read'], ['read', 'failed'], ['no-key', 'no-key'], ['failed', 'no-key']] as const) {
      expect(refreshSettled(out, 'A', { kind: 'answer', portfolio, positions }, 1).has('A'), `${portfolio}/${positions}`).toBe(false);
    }
  });

  it('lets Refresh run again for an event holding a failure note, and starting it replaces the note', () => {
    const st = refreshSettled(refreshStarted(NO_REFRESH, 'A'), 'A', { kind: 'failed', text: 'note' }, 500);
    expect(canRefresh(st, 'A')).toBe(true);
    const again = refreshStarted(st, 'A');
    expect(again.get('A')).toEqual({ state: 'out' });
    expect(canRefresh(again, 'A')).toBe(false);
  });

  it("checks the portfolio's read time too before clearing a note", () => {
    const entry = refreshSettled(refreshStarted(NO_REFRESH, 'A'), 'A', { kind: 'failed', text: 'note' }, 500).get('A')!;
    expect(refreshNoteCleared(entry, acct({ readAt: 500 }, { readAt: 502 }))).toBe(false);
    expect(refreshNoteCleared(entry, acct({ readAt: 499 }, { readAt: 502 }))).toBe(false);
    expect(refreshNoteCleared(entry, acct({ readAt: 501 }, { readAt: 502 }))).toBe(true);
  });

  it('says neither could be read when both reads failed', () => {
    const st = refreshSettled(refreshStarted(NO_REFRESH, 'A'), 'A', { kind: 'answer', portfolio: 'failed', positions: 'failed' }, 500);
    expect(refreshDraw(st, 'A', undefined)).toEqual({ out: false, error: refreshBothFailedText });
    expect(refreshBothFailedText).toContain('neither');
  });

  it('clears the note once a later push for the event shows both reads good, with read times after the note', () => {
    const st = refreshSettled(refreshStarted(NO_REFRESH, 'A'), 'A', { kind: 'failed', text: 'note' }, 500);
    const entry = st.get('A')!;
    expect(refreshNoteCleared(entry, acct({ readAt: 501 }, { readAt: 502 }))).toBe(true);
    expect(refreshNoteCleared(entry, acct({ readAt: 501 }, { readAt: 500 }))).toBe(false); // one read not after the note
    expect(refreshNoteCleared(entry, acct({ readAt: 501 }, { state: 'failed', readAt: 502 }))).toBe(false);
    expect(refreshNoteCleared(entry, acct({ state: 'reading', readAt: 501 }, { readAt: 502 }))).toBe(false);
    expect(refreshNoteCleared(entry, acct({ readAt: null }, { readAt: 502 }))).toBe(false);
    expect(refreshNoteCleared(entry, undefined)).toBe(false);
    expect(refreshNoteCleared({ state: 'out' }, acct({ readAt: 501 }, { readAt: 502 }))).toBe(false);
    // The note is hidden at once and the entry removed; a later failed read can't bring it back.
    expect(refreshDraw(st, 'A', acct({ readAt: 501 }, { readAt: 502 })).error).toBe('');
    const pruned = refreshPruned(st, 'A', acct({ readAt: 501 }, { readAt: 502 }));
    expect(pruned.has('A')).toBe(false);
    expect(refreshDraw(pruned, 'A', acct({ readAt: 501 }, { state: 'failed', readAt: 502 })).error).toBe('');
    // A push that doesn't clear it changes nothing.
    expect(refreshPruned(st, 'A', acct({}, {}))).toBe(st);
    expect(refreshPruned(st, 'B', acct({ readAt: 501 }, { readAt: 502 }))).toBe(st);
  });

  it("keeps each event's state apart", () => {
    let st = refreshSettled(refreshStarted(NO_REFRESH, 'A'), 'A', { kind: 'failed', text: 'a failed' }, 10);
    st = refreshStarted(st, 'B');
    expect(refreshDraw(st, 'A', undefined)).toEqual({ out: false, error: 'a failed' });
    expect(refreshDraw(st, 'B', undefined)).toEqual({ out: true, error: '' });
    expect(refreshDraw(st, 'C', undefined)).toEqual({ out: false, error: '' });
    expect(refreshDraw(st, undefined, undefined)).toEqual({ out: false, error: '' });
  });
});
