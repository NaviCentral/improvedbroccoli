import { describe, expect, it } from 'vitest';
import { createDetectionsStore, MAX_ANNOUNCED, type Announced } from './detections-store';

const hit = (tabId: string, name: string, time: number): Omit<Announced, 'id' | 'atMs'> => ({ tabId, ticker: 'KXBTCPERP', interval: 15, name, label: 'BE', direction: 'bullish', time });

describe('the announced hits', () => {
  it('are listed newest first, each with its order and time, to a cap, and tell their listeners', () => {
    let now = 1000;
    const s = createDetectionsStore(() => now);
    let told = 0;
    s.subscribe(() => told++);
    s.announce([hit('t1', 'Hammer', 60), hit('t1', 'Doji', 60)]);
    now = 2000;
    s.announce([hit('t2', 'Bullish Engulfing', 120)]);
    expect(s.snapshot().map((a) => [a.id, a.name, a.atMs])).toEqual([
      [3, 'Bullish Engulfing', 2000],
      [2, 'Doji', 1000],
      [1, 'Hammer', 1000],
    ]);
    expect(told).toBe(2);
    s.announce([]);
    expect(told).toBe(2);
    s.announce(Array.from({ length: MAX_ANNOUNCED + 5 }, (_, i) => hit('t3', 'Doji', i)));
    expect(s.snapshot()).toHaveLength(MAX_ANNOUNCED);
    expect(s.snapshot()[0]!.time).toBe(MAX_ANNOUNCED + 4);
  });

  it("go with a closed tab, and the pop-out's list is the main window's as posted", () => {
    const s = createDetectionsStore(() => 0);
    s.announce([hit('t1', 'Hammer', 60), hit('t2', 'Doji', 60)]);
    s.forgetTab('t1');
    expect(s.snapshot().map((a) => a.tabId)).toEqual(['t2']);
    const posted = s.snapshot();
    const popout = createDetectionsStore(() => 0);
    popout.replaceAll(posted);
    expect(popout.snapshot()).toEqual(posted);
  });

  it("ask a tab's chart to go to a bar once, with the market and interval it was found on, and forget the ask with the tab", () => {
    const s = createDetectionsStore(() => 0);
    s.requestGoTo({ tabId: 't1', ticker: 'KXBTCPERP', interval: 15, time: 600 });
    expect(s.takeGoTo('t2')).toBeNull();
    expect(s.takeGoTo('t1')).toEqual({ tabId: 't1', ticker: 'KXBTCPERP', interval: 15, time: 600 });
    expect(s.takeGoTo('t1')).toBeNull();
    s.requestGoTo({ tabId: 't1', ticker: 'KXBTCPERP', interval: 15, time: 660 });
    s.forgetTab('t1');
    expect(s.takeGoTo('t1')).toBeNull();
  });
});
