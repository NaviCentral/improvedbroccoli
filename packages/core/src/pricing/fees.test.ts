import { describe, expect, it } from 'vitest';
import { compareExact, parseExactDecimal, toPlainDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { EventFeeChange, KalshiEvent, Series, SeriesFeeChange } from '../kalshi/types';
import type { Level } from '../live/order-book';
import {
  CENT_GRID,
  activeWaiverEnd,
  exactFee,
  feeBound,
  purchaseCost,
  resolveFee,
  walkBook,
  type FeeResult,
  type LiveFeeUpdate,
} from './fees';

// Every value is invented.

const dec = (text: string): ExactDecimal => {
  const d = parseExactDecimal(text);
  if (d === null) throw new Error(`not a plain decimal: ${text}`);
  return d;
};
const ONE = dec('1');

describe('the fee bound: worked examples', () => {
  // c in 0.01 contracts, p in $0.0001; the exact fee in dollars; the bound in money units ($0.000001), with the cent as the grid.
  it.each([
    ['100 contracts at 50¢', 10000, 5000, '1', '1.75', 1_770_000],
    ['1 contract at 50¢', 100, 5000, '1', '0.0175', 27_600],
    ['10 contracts at 5¢', 1000, 500, '1', '0.03325', 44_250],
    ['100 contracts at 30¢, multiplier 0.5', 10000, 3000, '0.5', '0.735', 755_000],
    ['100 contracts at 50¢, multiplier 0', 10000, 5000, '0', '0', 0],
    ['0.37 contracts at 62¢', 37, 6200, '1', '0.00610204', 16_140],
    ['25 contracts at 12.34¢', 2500, 1234, '1', '0.18930177', 201_802],
    ['1 contract at 99¢', 100, 9900, '1', '0.000693', 10_793],
    ['1 contract at 1¢', 100, 100, '1', '0.000693', 10_793],
    ['1,000 contracts at 50¢', 100000, 5000, '1', '17.50', 17_610_000],
  ] as const)('%s', (_label, c, p, m, exact, bound) => {
    const levels: Level[] = [{ qty: c, price: p }];
    expect(compareExact(exactFee(levels, dec(m)), dec(exact))).toBe(0);
    expect(feeBound(levels, dec(m), CENT_GRID)).toBe(bound);
  });

  it('rounds the levels’ exact total up once, not each level', () => {
    // 0.37 at 62¢ is $0.00610204 and 0.37 at 63¢ is $0.00603729: 12139.33 money units together, so 12140, where rounding each
    // level up would give 6103 + 6038 = 12141.
    const levels: Level[] = [{ qty: 37, price: 6200 }, { qty: 37, price: 6300 }];
    expect(feeBound(levels, ONE, CENT_GRID)).toBe(12_140 + 74 + 10_000);
  });

  it('takes the grid as a parameter: Kalshi’s $0.0001 grid (100) in place of the cent', () => {
    expect(feeBound([{ qty: 100, price: 5000 }], ONE, 100)).toBe(17_500 + 100 + 100);
  });

  it.each([
    ['a count of 0', [{ qty: 0, price: 5000 }], ONE],
    ['a price of $0', [{ qty: 100, price: 0 }], ONE],
    ['a price of $1', [{ qty: 100, price: 10000 }], ONE],
    ['a negative multiplier', [{ qty: 100, price: 5000 }], dec('-0.5')],
    ['no levels at all', [], ONE],
  ] as const)('refuses %s', (_label, levels, m) => {
    expect(() => feeBound(levels, m, CENT_GRID)).toThrow(RangeError);
    expect(() => exactFee(levels, m)).toThrow(RangeError);
  });

  it('refuses a negative grid, and a grid that is not a whole number', () => {
    const levels: Level[] = [{ qty: 100, price: 5000 }];
    expect(() => feeBound(levels, ONE, -1)).toThrow(/grid -1/);
    expect(() => feeBound(levels, ONE, 0.5)).toThrow(RangeError);
    expect(feeBound(levels, ONE, 0)).toBe(17_500 + 100); // a grid of 0 is allowed
  });

  it('refuses a multiplier whose scale is negative or not a whole number, in both the exact fee and the bound', () => {
    const levels: Level[] = [{ qty: 100, price: 5000 }];
    for (const scale of [-1, 0.5, Number.NaN]) {
      expect(() => exactFee(levels, { units: 1n, scale })).toThrow(RangeError);
      expect(() => feeBound(levels, { units: 1n, scale }, CENT_GRID)).toThrow(RangeError);
    }
  });

  it('refuses a fee that is beyond a safe integer, and does not return it rounded', () => {
    const levels: Level[] = [{ qty: 100, price: 5000 }];
    expect(() => feeBound(levels, { units: 10n ** 20n, scale: 0 }, CENT_GRID)).toThrow(/beyond a safe integer/);
    // A price (count × price, over 2^53) too large to hold exactly is refused by the walk's cost too.
    expect(() => purchaseCost([{ price: 9999, qty: 9_000_000_000_000_000 }], 9_000_000_000_000_000, ONE, CENT_GRID)).toThrow(/beyond a safe integer/);
  });
});

describe('walking the book', () => {
  const asks: Level[] = [{ price: 4000, qty: 10000 }, { price: 4100, qty: 10000 }];

  it('takes the best price first, with one fee bound for the whole order', () => {
    // 100 × 40¢ + 50 × 41¢ = $60.50; ⌈$1.68 + $0.84665⌉ + $0.015 + $0.01 = $2.55165; $63.05165 in all.
    const bought = purchaseCost(asks, 15000, ONE, CENT_GRID);
    expect(bought).toMatchObject({ quantity: 15000, price: 60_500_000, feeBound: 2_551_650, cost: 63_051_650 });
    expect(bought?.levels).toEqual([{ price: 4000, qty: 10000 }, { price: 4100, qty: 5000 }]);
    expect(compareExact(exactFee(bought?.levels ?? [], ONE), dec('2.52665'))).toBe(0);
  });

  it('has no cost when the levels don’t reach the quantity ("not enough size")', () => {
    expect(purchaseCost(asks, 25000, ONE, CENT_GRID)).toBeNull();
    expect(walkBook([], 100)).toBeNull();
  });

  it('refuses asks that are not best first', () => {
    expect(() => walkBook([...asks].reverse(), 15000)).toThrow(RangeError);
  });

  it('takes two asks at the same price in turn: equal prices are not out of order', () => {
    expect(walkBook([{ price: 4000, qty: 100 }, { price: 4000, qty: 100 }], 150)).toEqual([{ price: 4000, qty: 100 }, { price: 4000, qty: 50 }]);
  });

  it('refuses a zero-count level it reaches, at the walk, and never takes it', () => {
    expect(() => walkBook([{ price: 4000, qty: 0 }, { price: 4100, qty: 10000 }], 100)).toThrow(/walk: count 0/);
    expect(() => walkBook([{ price: 4000, qty: 50 }, { price: 4100, qty: 0 }, { price: 4200, qty: 10000 }], 100)).toThrow(/walk: count 0/);
    expect(() => purchaseCost([{ price: 4000, qty: 0 }, { price: 4100, qty: 10000 }], 100, ONE, CENT_GRID)).toThrow(RangeError);
    // A level the purchase doesn't reach is not looked at.
    expect(walkBook([{ price: 4000, qty: 100 }, { price: 4100, qty: 0 }], 100)).toEqual([{ price: 4000, qty: 100 }]);
  });

  it('refuses a level it reaches whose count is fractional or negative, or whose price is outside $0 to $1', () => {
    for (const bad of [{ price: 4000, qty: 0.5 }, { price: 4000, qty: -100 }, { price: 0, qty: 100 }, { price: 10000, qty: 100 }, { price: 4000.5, qty: 100 }]) {
      expect(() => walkBook([bad], 100)).toThrow(RangeError);
    }
  });

  it.each([0, -100, 0.5, 1.5, Number.NaN, Infinity])('refuses a quantity of %s', (quantity) => {
    expect(() => walkBook(asks, quantity)).toThrow(RangeError);
    expect(() => purchaseCost(asks, quantity, ONE, CENT_GRID)).toThrow(RangeError);
  });

  it('takes a quantity of one hundredth of a contract: the smallest whole number', () => {
    expect(walkBook(asks, 1)).toEqual([{ price: 4000, qty: 1 }]);
  });
});

// ---- Which fee applies ----------------------------------------------------------------------------------------------

const T = 1_800_000_000;
const SERIES = 'KXSYNFEE';
const EVENT = 'KXSYNFEE-26NOV11';

const seriesRow = (over: Partial<Series>): Series => ({
  ticker: SERIES,
  title: 'Synthetic fees',
  category: 'Synthetic',
  tags: [],
  frequency: 'daily',
  feeType: 'quadratic',
  feeMultiplier: '1',
  exchangeIndex: 0,
  settlementSources: '[]',
  lastUpdatedTs: null,
  ...over,
});

const eventRow = (over: Partial<KalshiEvent>): KalshiEvent => ({
  eventTicker: EVENT,
  seriesTicker: SERIES,
  title: 'Synthetic fee event',
  subTitle: '',
  category: 'Synthetic',
  exchangeIndex: 0,
  mutuallyExclusive: true,
  collateralReturnType: '',
  strikePeriod: '',
  settlementSources: '[]',
  lastUpdatedTs: null,
  feeTypeOverride: null,
  feeMultiplierOverride: null,
  ...over,
});

const seriesChange = (id: string, scheduledTs: number, feeType: string, feeMultiplier: string): SeriesFeeChange => ({
  id,
  seriesTicker: SERIES,
  feeType,
  feeMultiplier,
  scheduledTs,
});

const eventChange = (id: string, scheduledTs: number, feeType: string | null, multiplier: string | null): EventFeeChange => ({
  id,
  eventTicker: EVENT,
  seriesTicker: SERIES,
  feeTypeOverride: feeType,
  feeMultiplierOverride: multiplier,
  scheduledTs,
});

const update = (receivedAt: number, feeType: string | null, multiplier: string | null, eventTicker = EVENT): LiveFeeUpdate => ({
  eventTicker,
  feeTypeOverride: feeType,
  feeMultiplierOverride: multiplier,
  receivedAt,
});

interface Setup {
  now?: number;
  /** Fields over the base event row (no override), or null for an unknown event. */
  event?: Partial<KalshiEvent> | null;
  series?: Partial<Series> | null;
  eventReadAt?: number;
  seriesReadAt?: number;
  /** When both fee-change lists were read; each defaults to its row's read time. */
  listsReadAt?: number;
  eventListReadAt?: number;
  eventChanges?: EventFeeChange[] | null;
  seriesChanges?: SeriesFeeChange[] | null;
  eventSkipped?: number;
  seriesSkipped?: number;
  updates?: LiveFeeUpdate[];
}

function resolve(s: Setup = {}): FeeResult {
  const eventReadAt = s.eventReadAt ?? T;
  const seriesReadAt = s.seriesReadAt ?? T;
  return resolveFee({
    now: s.now ?? T + 100,
    event: s.event === null ? null : { value: eventRow(s.event ?? {}), readAt: eventReadAt },
    series: s.series === null ? null : { value: seriesRow(s.series ?? {}), readAt: seriesReadAt },
    eventFeeChanges:
      s.eventChanges === null
        ? null
        : { value: { changes: s.eventChanges ?? [], skipped: s.eventSkipped ?? 0 }, readAt: s.eventListReadAt ?? s.listsReadAt ?? eventReadAt },
    seriesFeeChanges:
      s.seriesChanges === null ? null : { value: { changes: s.seriesChanges ?? [], skipped: s.seriesSkipped ?? 0 }, readAt: s.listsReadAt ?? seriesReadAt },
    updates: s.updates ?? [],
  });
}

/** What a result says: the type, the multiplier as plain decimal text and where it came from, or the withheld reason. */
function said(r: FeeResult): string {
  if (r.kind === 'withheld') return `withheld: ${r.reason}`;
  const m = r.value.multiplier;
  return `${r.value.feeType} × ${toPlainDecimal(`${m.units}e-${m.scale}`)} (${r.value.source})`;
}

describe('resolveFee: the resolution order', () => {
  it.each<[string, Setup, string]>([
    ['a series quadratic × 1, no override', {}, 'quadratic × 1 (series)'],
    ['an override (quadratic, 0.5)', { event: { feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' } }, 'quadratic × 0.5 (event)'],
    ['an override (null, 0.5): one-sided', { event: { feeMultiplierOverride: '0.5' } }, 'withheld: fee-unknown'],
    ['an override (quadratic, null): one-sided', { event: { feeTypeOverride: 'quadratic' } }, 'withheld: fee-unknown'],
    ['an override whose multiplier is kept as text', { event: { feeTypeOverride: 'quadratic', feeMultiplierOverride: '{"m":0.5}' } }, 'withheld: fee-unknown'],
    ['an override (flat, 1)', { event: { feeTypeOverride: 'flat', feeMultiplierOverride: '1' } }, 'withheld: fee-type-not-supported'],
    ['a series flat, no override', { series: { feeType: 'flat' } }, 'withheld: fee-type-not-supported'],
    ['a series multiplier "", no override', { series: { feeMultiplier: '' } }, 'withheld: fee-unknown'],
    [
      'a series multiplier "", with a readable override',
      { series: { feeMultiplier: '' }, event: { feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' } },
      'quadratic × 0.5 (event)',
    ],
    ['the live enum’s margin_market_maker_program_fees', { series: { feeType: 'margin_market_maker_program_fees' } }, 'withheld: fee-unknown'],
    ['a series type ""', { series: { feeType: '' } }, 'withheld: fee-unknown'],
    ['a series type kept as JSON text', { series: { feeType: '{"a":1}' } }, 'withheld: fee-unknown'],
    ['a negative multiplier', { series: { feeMultiplier: '-0.5' } }, 'withheld: fee-unknown'],
    ['a multiplier in exponent form', { series: { feeMultiplier: '1e-2' } }, 'withheld: fee-unknown'],
    ['quadratic_with_maker_fees', { series: { feeType: 'quadratic_with_maker_fees' } }, 'quadratic_with_maker_fees × 1 (series)'],
    ['quadratic_with_combo_maker_fees', { series: { feeType: 'quadratic_with_combo_maker_fees', feeMultiplier: '2' } }, 'quadratic_with_combo_maker_fees × 2 (series)'],
    ['a null event', { event: null }, 'withheld: event-unknown'],
    ['a null series', { series: null }, 'withheld: series-unknown'],
    ['a series row that isn’t the event’s', { series: { ticker: 'KXSYNOTHER' } }, 'withheld: series-unknown'],
  ])('%s', (_label, setup, expected) => {
    expect(said(resolve(setup))).toBe(expected);
  });

  it('names the rule that kept the fee unknown', () => {
    const problem = (s: Setup) => {
      const r = resolve(s);
      return r.kind === 'withheld' ? r.problem : null;
    };
    expect(problem({ event: { feeMultiplierOverride: '0.5' } })).toBe('one-sided-override');
    expect(problem({ series: { feeMultiplier: '' } })).toBe('multiplier-unknown');
    expect(problem({ series: { feeType: 'margin_market_maker_program_fees' } })).toBe('type-unknown');
    expect(problem({ series: { feeType: 'flat' } })).toBe('flat');
    expect(problem({ series: null })).toBe('series-unknown');
  });

  it('names the fee-change read that kept it unknown: unread, skipped, or older than its row', () => {
    const problem = (s: Setup) => {
      const r = resolve(s);
      return r.kind === 'withheld' ? r.problem : null;
    };
    expect(problem({ eventChanges: null })).toBe('fee-changes-unread');
    expect(problem({ seriesChanges: null })).toBe('fee-changes-unread');
    expect(problem({ eventSkipped: 1 })).toBe('fee-changes-skipped');
    expect(problem({ seriesSkipped: 1 })).toBe('fee-changes-skipped');
    expect(problem({ listsReadAt: T - 1 })).toBe('fee-changes-older-than-row');
    expect(problem({ eventListReadAt: T - 1 })).toBe('fee-changes-older-than-row');
  });
});

describe('resolveFee: scheduled changes and live updates', () => {
  it('applies a series change once its time comes, and shows it as scheduled before', () => {
    const changes = [seriesChange('s1', T + 10, 'quadratic', '0')];
    const at20 = resolve({ seriesChanges: changes, now: T + 20 });
    expect(said(at20)).toBe('quadratic × 0 (series)');
    if (at20.kind !== 'value') throw new Error('withheld');
    expect(feeBound([{ qty: 10000, price: 5000 }], at20.value.multiplier, CENT_GRID)).toBe(0); // no fee
    const at5 = resolve({ seriesChanges: changes, now: T + 5 });
    expect(said(at5)).toBe('quadratic × 1 (series)');
    expect(at5.kind === 'value' && at5.value.scheduled).toEqual([
      { level: 'series', id: 's1', scheduledTs: T + 10, feeType: 'quadratic', feeMultiplier: '0' },
    ]);
  });

  it.each<[string, number, string]>([
    ['at readAt − 120: ignored, already in the row', T - 120, 'quadratic × 1 (series)'],
    ['at exactly readAt − 60: ignored', T - 60, 'quadratic × 1 (series)'],
    ['at readAt − 59: applied', T - 59, 'quadratic × 0.5 (series)'],
    ['at exactly now: applied', T + 100, 'quadratic × 0.5 (series)'],
    ['at now + 1: upcoming', T + 101, 'quadratic × 1 (series)'],
  ])('a series change %s', (_label, scheduledTs, expected) => {
    expect(said(resolve({ seriesChanges: [seriesChange('s1', scheduledTs, 'quadratic', '0.5')], now: T + 100 }))).toBe(expected);
  });

  it('shows a change after now as scheduled, not applied', () => {
    const r = resolve({ seriesChanges: [seriesChange('s1', T + 101, 'quadratic', '0.5')], now: T + 100 });
    expect(r.kind === 'value' && r.value.scheduled.map((c) => c.id)).toEqual(['s1']);
  });

  it('applies an event-level change from its time, and not one scheduled after now', () => {
    const change = eventChange('e1', T + 10, 'quadratic', '0.5');
    expect(said(resolve({ eventChanges: [change], now: T + 20 }))).toBe('quadratic × 0.5 (event)');
    expect(said(resolve({ eventChanges: [eventChange('e1', T + 30, 'quadratic', '0.5')], now: T + 20 }))).toBe('quadratic × 1 (series)');
  });

  it('uses each row’s own read time as the cutoff, never the lists’', () => {
    // The rows read at T, the lists at T + 100: a change at T − 30 is after T − 60, so it applies, though it is before T + 40.
    const setup = { listsReadAt: T + 100, now: T + 150 };
    expect(said(resolve({ ...setup, eventChanges: [eventChange('e1', T - 30, 'quadratic', '0.5')] }))).toBe('quadratic × 0.5 (event)');
    expect(said(resolve({ ...setup, seriesChanges: [seriesChange('s1', T - 30, 'quadratic', '0.25')] }))).toBe('quadratic × 0.25 (series)');
  });

  it('judges each change and each live update by its own level’s row: the event’s changes and updates by the event row, the series’ by the series row', () => {
    // The event row read at T and the series row at T + 200 (now T + 300): a change or update at T − 30 is after T − 60, so it is in the
    // event's window, and before T + 140, so it is not in the series'. The lists are each read with their rows.
    const eventLater = { seriesReadAt: T + 200, eventListReadAt: T, now: T + 300 };
    expect(said(resolve({ ...eventLater, eventChanges: [eventChange('e1', T - 30, 'quadratic', '0.5')] }))).toBe('quadratic × 0.5 (event)');
    expect(said(resolve({ ...eventLater, updates: [update(T - 30, 'quadratic', '0.5')] }))).toBe('quadratic × 0.5 (event)');
    // The other way round: the series row read at T, the event row at T + 200.
    const seriesLater = { eventReadAt: T + 200, listsReadAt: undefined, seriesReadAt: T, now: T + 300 };
    expect(said(resolve({ ...seriesLater, seriesChanges: [seriesChange('s1', T - 30, 'quadratic', '0.25')] }))).toBe('quadratic × 0.25 (series)');
    expect(said(resolve({ ...seriesLater, eventChanges: [eventChange('e1', T - 30, 'quadratic', '0.5')] }))).toBe('quadratic × 1 (series)'); // not after T + 140
  });

  it('gives the series’ fee after a change that clears the event’s override comes due', () => {
    const event = { feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' };
    expect(said(resolve({ event, eventChanges: [eventChange('e1', T + 10, null, null)], now: T + 100 }))).toBe('quadratic × 1 (series)');
    expect(said(resolve({ event, eventChanges: [eventChange('e1', T + 10, null, null)], now: T + 5 }))).toBe('quadratic × 0.5 (event)'); // not yet due
  });

  it('applies changes at the same second in id order, as text by code unit', () => {
    // '10' sorts before '2' as text, so '2' is applied last and wins.
    const changes = [seriesChange('2', T + 10, 'quadratic', '0.25'), seriesChange('10', T + 10, 'quadratic', '0.75')];
    expect(said(resolve({ seriesChanges: changes }))).toBe('quadratic × 0.25 (series)');
    expect(said(resolve({ seriesChanges: [...changes].reverse() }))).toBe('quadratic × 0.25 (series)');
  });

  it('gives the series’ fee after a live update clears the override', () => {
    const r = resolve({ event: { feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' }, updates: [update(T + 10, null, null)] });
    expect(said(r)).toBe('quadratic × 1 (series)');
  });

  it.each<[string, number, string]>([
    ['received at readAt − 2: applied', T - 2, 'quadratic × 0.5 (event)'],
    ['received at exactly readAt − 60: ignored', T - 60, 'quadratic × 1 (series)'],
    ['received at readAt − 61: ignored', T - 61, 'quadratic × 1 (series)'],
  ])('a live update %s', (_label, receivedAt, expected) => {
    expect(said(resolve({ updates: [update(receivedAt, 'quadratic', '0.5')] }))).toBe(expected);
  });

  it('lets a live update win over a change at the same second, and applies updates in the order received', () => {
    expect(said(resolve({ eventChanges: [eventChange('e1', T + 10, 'quadratic', '0.25')], updates: [update(T + 10, 'quadratic', '0.75')] }))).toBe(
      'quadratic × 0.75 (event)',
    );
    expect(said(resolve({ updates: [update(T + 10, 'quadratic', '0.25'), update(T + 12, 'quadratic', '0.75')] }))).toBe('quadratic × 0.75 (event)');
  });

  it('ignores a live update for another event', () => {
    expect(said(resolve({ updates: [update(T + 10, 'quadratic', '0.5', 'KXSYNFEE-26NOV12')] }))).toBe('quadratic × 1 (series)');
  });

  it('defers a live update to a change the re-read shows scheduled after now, holding the pair before until then', () => {
    // The update arrives at T + 10; the event's fee changes, re-read at T + 11, show a change at T + 500.
    const setup = {
      updates: [update(T + 10, 'quadratic', '0.5')],
      eventChanges: [eventChange('e1', T + 500, 'quadratic', '0.5')],
      eventListReadAt: T + 11,
    };
    const before = resolve({ ...setup, now: T + 100 });
    expect(said(before)).toBe('quadratic × 1 (series)');
    expect(before.kind === 'value' && before.value.scheduled.map((c) => [c.level, c.id])).toEqual([['event', 'e1']]);
    expect(said(resolve({ ...setup, now: T + 500 }))).toBe('quadratic × 0.5 (event)');
  });

  it('reads a live update as effective at once when the re-read shows nothing upcoming, or hasn’t come back', () => {
    const u = [update(T + 10, 'quadratic', '0.5')];
    expect(said(resolve({ updates: u, eventListReadAt: T + 11 }))).toBe('quadratic × 0.5 (event)');
    expect(said(resolve({ updates: u, eventChanges: [eventChange('e1', T + 500, 'quadratic', '0.5')] }))).toBe('quadratic × 0.5 (event)');
  });

  describe('one sequence ordered by time', () => {
    it('applies a change due after an update later than the update', () => {
      // No override. The list, read at T, holds a change at T + 50 to 0.75; a live update at T + 10 sets 0.25. At T + 100 the
      // later change wins; before it is due the update holds.
      const setup = { eventChanges: [eventChange('e1', T + 50, 'quadratic', '0.75')], updates: [update(T + 10, 'quadratic', '0.25')] };
      expect(said(resolve({ ...setup, now: T + 100 }))).toBe('quadratic × 0.75 (event)');
      expect(said(resolve({ ...setup, now: T + 49 }))).toBe('quadratic × 0.25 (event)');
    });

    it('applies a change due before an update earlier than the update', () => {
      const setup = { eventChanges: [eventChange('e1', T + 10, 'quadratic', '0.75')], updates: [update(T + 50, 'quadratic', '0.25')] };
      expect(said(resolve({ ...setup, now: T + 100 }))).toBe('quadratic × 0.25 (event)');
    });

    it('puts an update last on a tie, whatever the order of the input', () => {
      const changes = [eventChange('e1', T + 30, 'quadratic', '0.75'), eventChange('e2', T + 30, 'quadratic', '0.5')];
      const updates = [update(T + 30, 'quadratic', '0.25')];
      expect(said(resolve({ eventChanges: changes, updates }))).toBe('quadratic × 0.25 (event)');
      expect(said(resolve({ eventChanges: [...changes].reverse(), updates }))).toBe('quadratic × 0.25 (event)');
    });

    it('orders updates received at the same second as received', () => {
      expect(said(resolve({ updates: [update(T + 10, 'quadratic', '0.25'), update(T + 10, 'quadratic', '0.75')] }))).toBe('quadratic × 0.75 (event)');
    });

    it('applies a deferred update at its change’s time, after the change, and before a change due later', () => {
      // The update (T + 10) is deferred to the change at T + 200, re-read at T + 11; a second change is due at T + 300.
      const setup = {
        updates: [update(T + 10, 'quadratic', '0.25')],
        eventChanges: [eventChange('e1', T + 200, 'quadratic', '0.5'), eventChange('e2', T + 300, 'quadratic', '0.75')],
        eventListReadAt: T + 11,
      };
      expect(said(resolve({ ...setup, now: T + 250 }))).toBe('quadratic × 0.25 (event)');
      expect(said(resolve({ ...setup, now: T + 300 }))).toBe('quadratic × 0.75 (event)');
    });
  });

  describe('when a live update takes effect', () => {
    it('defers to a change listed by a re-read made in the update’s own second', () => {
      const r = resolve({ updates: [update(T + 10, 'quadratic', '0.5')], eventChanges: [eventChange('e1', T + 500, 'quadratic', '0.25')], eventListReadAt: T + 10 });
      expect(said(r)).toBe('quadratic × 1 (series)');
    });

    it('is effective on receipt when the re-read came before it', () => {
      const r = resolve({ updates: [update(T + 10, 'quadratic', '0.5')], eventChanges: [eventChange('e1', T + 500, 'quadratic', '0.25')], eventListReadAt: T + 9 });
      expect(said(r)).toBe('quadratic × 0.5 (event)');
    });

    it('applies an update received at exactly now, and not one received after', () => {
      expect(said(resolve({ updates: [update(T + 100, 'quadratic', '0.5')], now: T + 100 }))).toBe('quadratic × 0.5 (event)');
      expect(said(resolve({ updates: [update(T + 101, 'quadratic', '0.5')], now: T + 100 }))).toBe('quadratic × 1 (series)');
    });

    it('applies a deferred update from the earliest change after the re-read, whatever the list’s order', () => {
      // Changes at T + 300, T + 200 and T + 400 after the re-read (T + 11): the update applies from T + 200.
      const setup = {
        updates: [update(T + 10, 'quadratic', '0.25')],
        eventChanges: [eventChange('e3', T + 300, 'quadratic', '0.5'), eventChange('e2', T + 200, 'quadratic', '0.5'), eventChange('e4', T + 400, 'quadratic', '0.5')],
        eventListReadAt: T + 11,
      };
      expect(said(resolve({ ...setup, now: T + 199 }))).toBe('quadratic × 1 (series)');
      expect(said(resolve({ ...setup, now: T + 250 }))).toBe('quadratic × 0.25 (event)');
    });

    it('is not deferred by a change that isn’t after the re-read, or by another event’s', () => {
      const u = [update(T + 10, 'quadratic', '0.5')];
      // A change at exactly the re-read's time is in the list already: the update (T + 10) comes before it, and the change wins.
      const atRead = resolve({ updates: u, eventChanges: [eventChange('e1', T + 11, 'quadratic', '0.25')], eventListReadAt: T + 11 });
      expect(said(atRead)).toBe('quadratic × 0.25 (event)');
      // A change before the re-read, with the update before it too: the change (T + 5) comes first, then the update.
      const past = resolve({ updates: u, eventChanges: [eventChange('e1', T + 5, 'quadratic', '0.25')], eventListReadAt: T + 11 });
      expect(said(past)).toBe('quadratic × 0.5 (event)');
      // Another event's upcoming change in the same list.
      const other = { ...eventChange('e1', T + 500, 'quadratic', '0.25'), eventTicker: 'KXSYNFEE-26NOV12' };
      expect(said(resolve({ updates: u, eventChanges: [other], eventListReadAt: T + 11 }))).toBe('quadratic × 0.5 (event)');
    });
  });

  describe('a change due at exactly now', () => {
    it('is applied and not listed as scheduled, at either level; one a second later is the reverse', () => {
      const at = (ts: number) => resolve({ now: T + 100, eventChanges: [eventChange('e1', ts, 'quadratic', '0.5')], seriesChanges: [seriesChange('s1', ts, 'quadratic', '0.25')] });
      const due = at(T + 100);
      expect(said(due)).toBe('quadratic × 0.5 (event)');
      expect(due.kind === 'value' && due.value.scheduled).toEqual([]);
      const later = at(T + 101);
      expect(said(later)).toBe('quadratic × 1 (series)');
      expect(later.kind === 'value' && later.value.scheduled.map((c) => [c.level, c.id])).toEqual([['event', 'e1'], ['series', 's1']]);
    });
  });

  it('applies event-level changes by schedule, then Kalshi’s id as text, whatever the list’s order', () => {
    const byTime = [eventChange('a', T + 20, 'quadratic', '0.75'), eventChange('b', T + 10, 'quadratic', '0.25')];
    expect(said(resolve({ eventChanges: byTime }))).toBe('quadratic × 0.75 (event)');
    expect(said(resolve({ eventChanges: [...byTime].reverse() }))).toBe('quadratic × 0.75 (event)');
    // '10' sorts before '2' as text, so '2' is applied last and wins.
    const byId = [eventChange('2', T + 10, 'quadratic', '0.25'), eventChange('10', T + 10, 'quadratic', '0.75')];
    expect(said(resolve({ eventChanges: byId }))).toBe('quadratic × 0.25 (event)');
    expect(said(resolve({ eventChanges: [...byId].reverse() }))).toBe('quadratic × 0.25 (event)');
  });

  it('lists the scheduled changes of both levels together, sorted by schedule then id', () => {
    const r = resolve({
      now: T + 5,
      eventChanges: [eventChange('e2', T + 30, 'quadratic', '0.5'), eventChange('e1', T + 10, null, null), eventChange('1', T + 20, 'quadratic', '0.75')],
      seriesChanges: [seriesChange('s2', T + 30, 'quadratic', '0.25'), seriesChange('s1', T + 20, 'flat', '1'), seriesChange('s0', T + 25, 'quadratic', '2')],
    });
    expect(r.kind === 'value' && r.value.scheduled).toEqual([
      { level: 'event', id: 'e1', scheduledTs: T + 10, feeType: null, feeMultiplier: null },
      { level: 'event', id: '1', scheduledTs: T + 20, feeType: 'quadratic', feeMultiplier: '0.75' },
      { level: 'series', id: 's1', scheduledTs: T + 20, feeType: 'flat', feeMultiplier: '1' },
      { level: 'series', id: 's0', scheduledTs: T + 25, feeType: 'quadratic', feeMultiplier: '2' },
      { level: 'event', id: 'e2', scheduledTs: T + 30, feeType: 'quadratic', feeMultiplier: '0.5' },
      { level: 'series', id: 's2', scheduledTs: T + 30, feeType: 'quadratic', feeMultiplier: '0.25' },
    ]);
  });
});

describe('resolveFee: freshness and unreadable fee changes', () => {
  it.each<[string, Setup, string]>([
    ['an event row 3,600 seconds old', { now: T + 3600 }, 'quadratic × 1 (series)'],
    ['an event row 3,601 seconds old', { now: T + 3601, seriesReadAt: T + 3601 }, 'withheld: out-of-date'],
    ['an event row read at a time that isn’t a number', { eventReadAt: Number.NaN }, 'withheld: out-of-date'],
    ['a series row 3,601 seconds old',{ now: T + 3601, eventReadAt: T + 3601 }, 'withheld: out-of-date'],
    ['an event fee-change read with one skipped entry', { eventSkipped: 1 }, 'withheld: fee-unknown'],
    ['a series fee-change read with one skipped entry', { seriesSkipped: 1 }, 'withheld: fee-unknown'],
    ['an event fee-change read with an unusable skipped count', { eventSkipped: Number.NaN }, 'withheld: fee-unknown'],
    ['a series fee-change read with an unusable skipped count', { seriesSkipped: -1 }, 'withheld: fee-unknown'],
    ['a failed event fee-change read', { eventChanges: null }, 'withheld: fee-unknown'],
    ['a failed series fee-change read', { seriesChanges: null }, 'withheld: fee-unknown'],
    ['fee-change lists read before their rows', { listsReadAt: T - 1 }, 'withheld: fee-unknown'],
    ['an event fee-change list read before its row, the series list in time', { eventListReadAt: T - 1 }, 'withheld: fee-unknown'],
    ['a series fee-change list read before its row, the event list in time', { listsReadAt: T - 1, eventListReadAt: T }, 'withheld: fee-unknown'],
    [
      'an event change belonging to another event',
      { eventChanges: [{ ...eventChange('e1', T + 10, 'quadratic', '0.5'), eventTicker: 'KXSYNFEE-26NOV12' }] },
      'quadratic × 1 (series)',
    ],
    [
      'a series change belonging to another series',
      { seriesChanges: [{ ...seriesChange('s1', T + 10, 'quadratic', '0.5'), seriesTicker: 'KXSYNOTHER' }] },
      'quadratic × 1 (series)',
    ],
  ])('%s', (_label, setup, expected) => {
    expect(said(resolve(setup))).toBe(expected);
  });
});

describe('fee waivers', () => {
  it('shows a waiver’s end while it is in the future, and nothing after', () => {
    expect(activeWaiverEnd(T + 10, T)).toBe(T + 10);
    expect(activeWaiverEnd(T, T)).toBeNull();
    expect(activeWaiverEnd(null, T)).toBeNull();
  });
});
