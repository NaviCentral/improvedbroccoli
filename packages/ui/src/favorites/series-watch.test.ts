import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceEventRef, WorkspaceFavoriteSeries } from '@improvedbroccoli/protocol';
import type { SeriesNewEvent } from '../workspace/workspace-model';
import { createSeriesWatch, lookSeriesOpenEvents, seriesNewEventText } from './series-watch';

const followed = (seriesTicker: string): WorkspaceFavoriteSeries => ({ seriesTicker, title: '', seen: null });
const timers = { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
const ev = (eventTicker: string): WorkspaceEventRef => ({ eventTicker, title: eventTicker });
const change: SeriesNewEvent = { seriesTicker: 'KXA', seriesTitle: 'Rain', events: [{ eventTicker: 'KXA-26DEC', title: 'December rain' }] };

describe('the followed series watch (Kenning\'s decision 63)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('looks each minute, applies the looks, passes a change on and leaves out a null look', async () => {
    const applied: ReadonlyMap<string, readonly WorkspaceEventRef[]>[] = [];
    const onChange = vi.fn();
    const look = vi.fn(async (t: string) => (t === 'KXA' ? [ev('KXA-26DEC')] : null));
    const apply = (m: ReadonlyMap<string, readonly WorkspaceEventRef[]>): SeriesNewEvent[] => {
      applied.push(m);
      return [change];
    };
    const watch = createSeriesWatch({ series: () => [followed('KXA'), followed('KXB')], look, apply, onChange, timers });
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(look).toHaveBeenCalledTimes(2);
    expect([...applied[0]!.keys()]).toEqual(['KXA']);
    expect(onChange).toHaveBeenCalledWith(change);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(look).toHaveBeenCalledTimes(4);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers null when the catalog does not know the series, is still filling with none, or fails', async () => {
    const client = (r: unknown) => ({ request: async () => r }) as never;
    expect(await lookSeriesOpenEvents(client({ known: true, events: [ev('A')], filling: false }), 'KXA')).toEqual([ev('A')]);
    expect(await lookSeriesOpenEvents(client({ known: false, events: [], filling: false }), 'KXA')).toBeNull();
    expect(await lookSeriesOpenEvents(client({ known: true, events: [], filling: true }), 'KXA')).toBeNull();
    const failing = {
      request: async () => {
        throw new Error('catalog');
      },
    } as never;
    expect(await lookSeriesOpenEvents(failing, 'KXA')).toBeNull();
  });

  it('words the alert with the titles, or the tickers when there are none', () => {
    expect(seriesNewEventText(change)).toBe('December rain is open, new in Rain');
    expect(seriesNewEventText({ seriesTicker: 'KXA', seriesTitle: '', events: [{ eventTicker: 'KXA-26DEC', title: '' }] })).toBe('KXA-26DEC is open, new in KXA');
    const many = (n: number) => ({ seriesTicker: 'KXA', seriesTitle: 'Rain', events: Array.from({ length: n }, (_, i) => ({ eventTicker: `E${i + 1}`, title: i === 1 ? '' : `Game ${i + 1}` })) });
    expect(seriesNewEventText(many(3))).toBe('3 new events open in Rain: Game 1, E2, Game 3');
    expect(seriesNewEventText(many(5))).toBe('5 new events open in Rain: Game 1, E2, Game 3, and 2 more');
  });
});
