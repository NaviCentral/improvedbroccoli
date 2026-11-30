import { MAX_EVENT_HISTORY_SLOTS, type ChartInterval } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { eventView, market } from '../test-support/event-view';
import { candlesHeading, candlesShow, coreRestarted, historyNotes, NO_RESTART, offersOutcomes, outcomesKey, outcomesPeriod, outcomesRange, outcomesSource, viewArrived } from './outcomes-chart-model';

const NOW = 1_800_000_030; // 30 seconds past a minute (1_800_000_000 is a whole minute, not a whole hour)
const HOUR = 3600;
const timed = (openTs: number | null, closeTs: number | null = NOW + 10 * HOUR) => ({ openTs, closeTs });

describe('the Candles section\'s choice', () => {
  it('is offered for an event of two or more markets, and not for a single-market event', () => {
    expect(offersOutcomes(0)).toBe(false);
    expect(offersOutcomes(1)).toBe(false);
    expect(offersOutcomes(2)).toBe(true);
  });

  it('shows the outcomes only when chosen and offered: a single-market event always shows its candles', () => {
    expect(candlesShow('market', 3)).toBe('market');
    expect(candlesShow('outcomes', 3)).toBe('outcomes');
    expect(candlesShow('outcomes', 1)).toBe('market');
    expect(candlesShow('outcomes', 0)).toBe('market');
  });

  it('names the selected market over its candles, and the slot size over the outcomes', () => {
    expect(candlesHeading('market', 'Mid', 1)).toBe('Candles · Mid');
    expect(candlesHeading('market', null, 60)).toBe('Candles');
    expect(candlesHeading('outcomes', 'Mid', 1)).toBe('Candles · All outcomes · 1m');
    expect(candlesHeading('outcomes', null, 60)).toBe('Candles · All outcomes · 1h');
  });
});

describe('the outcomes chart\'s slots follow the candle chart\'s interval', () => {
  it('reads 1-minute slots under an hour and hourly ones from an hour up: the read serves only those two', () => {
    const cases: [ChartInterval, 1 | 60][] = [[1, 1], [5, 1], [15, 1], [60, 60], [240, 60], [1440, 60]];
    for (const [interval, period] of cases) expect(outcomesPeriod(interval)).toBe(period);
  });
});

describe('the outcomes chart\'s history read', () => {
  it('runs from the earliest open, moved back onto the slot grid, to now', () => {
    const open = NOW - 2 * HOUR - 17; // mid-minute
    expect(outcomesRange([timed(open + 600), timed(open)], 1, NOW)).toEqual({ periodMinutes: 1, fromTs: Math.floor(open / 60) * 60, toTs: NOW });
    expect(outcomesRange([timed(open)], 60, NOW)).toEqual({ periodMinutes: 60, fromTs: Math.floor(open / HOUR) * HOUR, toTs: NOW });
  });

  it('starts no earlier than the cap allows, on the grid, at either slot size', () => {
    for (const period of [1, 60] as const) {
      const slot = period * 60;
      const r = outcomesRange([timed(NOW - 10 * MAX_EVENT_HISTORY_SLOTS * slot)], period, NOW)!;
      expect(r.fromTs % slot).toBe(0);
      expect((r.toTs - r.fromTs) / slot).toBeLessThanOrEqual(MAX_EVENT_HISTORY_SLOTS);
      expect((r.toTs - r.fromTs) / slot).toBeGreaterThan(MAX_EVENT_HISTORY_SLOTS - 1);
    }
  });

  it('keeps the slot size asked for, even where the ladder\'s own rule would pick the other (a far close, many markets)', () => {
    const many = Array.from({ length: 20 }, () => timed(NOW - 10 * 24 * HOUR, NOW + 30 * 24 * HOUR));
    expect(outcomesRange(many, 1, NOW)?.periodMinutes).toBe(1);
    expect(outcomesRange([timed(NOW - HOUR, NOW + 60)], 60, NOW)?.periodMinutes).toBe(60);
  });

  it('asks nothing with no market or before any market opens; a market with no open time reads the cap\'s window', () => {
    expect(outcomesRange([], 1, NOW)).toBeNull();
    expect(outcomesRange([timed(NOW), timed(NOW + HOUR)], 1, NOW)).toBeNull();
    const r = outcomesRange([timed(null)], 60, NOW)!;
    expect(r.toTs).toBe(NOW);
    expect(Math.ceil((r.toTs - r.fromTs) / HOUR)).toBe(MAX_EVENT_HISTORY_SLOTS);
  });

  it('is keyed by the event, its series and the slot size, and has no key without a series or markets', () => {
    expect(outcomesKey(eventView(), 1)).toBe('KXEV-1|KXEV|1');
    expect(outcomesKey(eventView(), 60)).toBe('KXEV-1|KXEV|60');
    expect(outcomesKey(eventView({ seriesTicker: null }), 1)).toBeUndefined();
    expect(outcomesKey(eventView({ markets: [] }), 1)).toBeUndefined();
    expect(outcomesKey(undefined, 1)).toBeUndefined();
  });
});

describe('the view the outcomes chart is drawn from', () => {
  const ready = eventView({ markets: [market('A'), market('B'), market('C')] });

  it('is the tab\'s view while it is ready, and the last ready one while the event is read again or a read failed', () => {
    expect(outcomesSource(ready, undefined, 'KXEV-1')).toBe(ready);
    expect(outcomesSource(eventView({ state: 'reading', markets: [] }), ready, 'KXEV-1')).toBe(ready);
    expect(outcomesSource(eventView({ state: 'failed', markets: [] }), ready, 'KXEV-1')).toBe(ready);
    expect(outcomesSource(undefined, ready, 'KXEV-1')).toBe(ready);
  });

  it('is none for an event Kalshi no longer has, and never another event\'s view', () => {
    expect(outcomesSource(eventView({ state: 'not-found', markets: [] }), ready, 'KXEV-1')).toBeUndefined();
    expect(outcomesSource(ready, undefined, 'KXEV-2')).toBeUndefined();
    expect(outcomesSource(eventView({ eventTicker: 'KXEV-2', state: 'reading', markets: [] }), ready, 'KXEV-2')).toBeUndefined();
  });
});

describe('the notes under the outcomes chart', () => {
  it('tell a failed read with nothing to draw from a failed refresh over a held one, and say when Kalshi\'s answer has gaps', () => {
    const answer = { incomplete: false };
    expect(historyNotes({ value: undefined, error: '' })).toEqual({ failed: false, stale: false, incomplete: false });
    expect(historyNotes({ value: undefined, error: 'timed out' })).toEqual({ failed: true, stale: false, incomplete: false });
    expect(historyNotes({ value: answer, error: 'timed out' })).toEqual({ failed: false, stale: true, incomplete: false });
    expect(historyNotes({ value: { incomplete: true }, error: '' })).toEqual({ failed: false, stale: false, incomplete: true });
  });
});

describe('the outcomes chart after a core restart', () => {
  it('reads again once the new core\'s first view arrives, not for the old core\'s view held through the restart', () => {
    const old = eventView();
    const fresh = eventView();
    expect(viewArrived(NO_RESTART, fresh)).toBe(NO_RESTART); // no restart: a new push reads nothing more
    const waiting = coreRestarted(NO_RESTART, old);
    expect(viewArrived(waiting, old)).toBe(waiting); // the old core's view, still drawn while the event is read again
    const read = viewArrived(waiting, fresh);
    expect(read).toEqual({ awaiting: null, reads: 1 });
    expect(viewArrived(read, eventView())).toBe(read); // later pushes don't
    expect(viewArrived(coreRestarted(read, fresh), old).reads).toBe(2);
  });
});
