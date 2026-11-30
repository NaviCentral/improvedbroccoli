import { MAX_OWNER_FILLS, type Bar, type CoreToUi, type OwnerFill, type UiToCore, type Workspace } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { FakeCore } from './fake-core';

const T0 = 1_800_000_000;
function made() {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => T0 * 1000, setTimer: () => 0, clearTimer: () => undefined });
  const ask = (m: UiToCore) => {
    sent.length = 0;
    core.receive(m);
    return sent[0];
  };
  return { core, sent, ask };
}
const ws: Workspace = { version: 1, tabs: [{ eventTicker: 'KXE-1', selectedMarket: 'KXE-1-A', view: 'no', interval: 5 }], active: 0 };
const fill = (ts: number): OwnerFill => ({ ts, side: 'yes', action: 'buy', price: 4000, count: 100 });

describe("the fake core's workspace", () => {
  it('starts with none, keeps a save and loads it back, and refuses a bad body as the real core does', () => {
    const { core, ask } = made();
    expect(ask({ type: 'workspace-load', id: 1 })).toEqual({ type: 'workspace', id: 1, workspace: null });
    expect(ask({ type: 'workspace-save', id: 2, workspace: ws })).toEqual({ type: 'workspace-saved', id: 2 });
    expect(ask({ type: 'workspace-load', id: 3 })).toEqual({ type: 'workspace', id: 3, workspace: ws });
    expect(ask({ type: 'workspace-save', id: 4, workspace: { ...ws, tabs: [{ ...ws.tabs[0]!, interval: 30 }] } } as unknown as UiToCore)).toEqual({ type: 'error', id: 4, message: 'invalid request' });
    expect(core.pageData.saved).toEqual(ws);
  });

  it('carries a notice a test set, until a save; and a failure the test asked for', () => {
    const { core, ask } = made();
    core.pageData.notice = 'started-empty';
    expect(ask({ type: 'workspace-load', id: 1 })).toEqual({ type: 'workspace', id: 1, workspace: null, notice: 'started-empty' });
    core.pageData.failWorkspaceNext = 'the workspace is not available yet';
    expect(ask({ type: 'workspace-save', id: 2, workspace: ws })).toEqual({ type: 'error', id: 2, message: 'the workspace is not available yet' });
    expect(ask({ type: 'workspace-save', id: 3, workspace: ws })).toEqual({ type: 'workspace-saved', id: 3 });
    expect(ask({ type: 'workspace-load', id: 4 })).not.toHaveProperty('notice');
  });
});

describe("the fake core's fills", () => {
  it('answers the fills set for a market from the time asked, oldest first, and none for another market', () => {
    const { core, ask } = made();
    core.pageData.setFills('KXE-1-A', [fill(300), fill(100), fill(200)]);
    expect(ask({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 200 })).toEqual({ type: 'fills-result', id: 1, ticker: 'KXE-1-A', fills: [fill(200), fill(300)] });
    expect(ask({ type: 'fills', id: 2, ticker: 'KXE-1-B', fromTs: 0 })).toEqual({ type: 'fills-result', id: 2, ticker: 'KXE-1-B', fills: [] });
  });

  it('answers at most the limit', () => {
    const { core, ask } = made();
    core.pageData.setFills('KXE-1-A', Array.from({ length: MAX_OWNER_FILLS + 5 }, (_, i) => fill(i + 1)));
    const r = ask({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 0 }) as Extract<CoreToUi, { type: 'fills-result' }>;
    expect(r.fills).toHaveLength(MAX_OWNER_FILLS);
    expect(r.fills[0]!.ts).toBe(1);
  });
});

describe("the fake core's candles", () => {
  const candles = (id: number, over: Partial<Extract<UiToCore, { type: 'candles' }>> = {}): UiToCore => ({ type: 'candles', id, ticker: 'KXE-1-A', periodMinutes: 60, fromTs: T0, toTs: T0 + 24 * 3600, ...over });

  it('answers synthetic bars for any ticker and period: one per slot, in order, the same every time, quiet ones with no trade', () => {
    const { ask } = made();
    const a = ask(candles(1)) as Extract<CoreToUi, { type: 'candles' }>;
    expect(a).toMatchObject({ type: 'candles', id: 1, ticker: 'KXE-1-A', periodMinutes: 60 });
    expect(a.bars).toHaveLength(24);
    expect(a.bars.every((b, i, all) => b.time % 3600 === 0 && b.time >= T0 && b.time < T0 + 86_400 && (i === 0 || b.time > all[i - 1]!.time))).toBe(true);
    const quiet = a.bars.filter((b) => b.open === null);
    expect(quiet).toHaveLength(4);
    expect(quiet.every((b) => b.volume === 0 && b.previous !== null)).toBe(true);
    const traded = a.bars.filter((b) => b.open !== null);
    expect(traded.every((b) => b.low! <= Math.min(b.open!, b.close!) && b.high! >= Math.max(b.open!, b.close!) && b.low! >= 1 && b.high! <= 9999)).toBe(true);
    expect((ask(candles(2)) as { bars: Bar[] }).bars).toEqual(a.bars);
    expect((ask(candles(3, { ticker: 'KXE-9-Z' })) as { bars: Bar[] }).bars).not.toEqual(a.bars);
    expect((ask(candles(4, { periodMinutes: 1, toTs: T0 + 600 })) as { bars: Bar[] }).bars).toHaveLength(10);
  });

  it('gives the same bar for the same slot whatever the range asked for', () => {
    const { ask } = made();
    const whole = (ask(candles(1)) as { bars: Bar[] }).bars;
    const later = (ask(candles(2, { fromTs: T0 + 7 * 3600, toTs: T0 + 20 * 3600 })) as { bars: Bar[] }).bars;
    const odd = (ask(candles(3, { fromTs: T0 + 3600 + 1, toTs: T0 + 11 * 3600 })) as { bars: Bar[] }).bars; // not on a slot: starts at the next one
    expect(later).toEqual(whole.filter((b) => b.time >= T0 + 7 * 3600 && b.time < T0 + 20 * 3600));
    expect(odd).toEqual(whole.filter((b) => b.time >= T0 + 2 * 3600 && b.time < T0 + 11 * 3600));
  });

  it('answers the bars a test set for a market and period, within the range', () => {
    const { core, ask } = made();
    const none = { open: null, high: null, low: null, close: null };
    const bar = (time: number): Bar => ({ time, open: 5000, high: 5100, low: 4900, close: 5050, previous: 5000, volume: 10, bid: none, ask: none, openInterest: 1 });
    core.pageData.setCandles('KXE-1-A', 60, [bar(T0 + 7200), bar(T0), bar(T0 + 90_000)]);
    expect((ask(candles(1)) as { bars: Bar[] }).bars.map((b) => b.time)).toEqual([T0, T0 + 7200]);
  });

  it('refuses the next read when a test asked for it, in the words given, and answers the one after', () => {
    const { core, ask } = made();
    core.pageData.failCandlesNext = 'Kalshi returned an error (500)';
    expect(ask(candles(1))).toEqual({ type: 'error', id: 1, message: 'Kalshi returned an error (500)' });
    expect(ask(candles(2))).toMatchObject({ type: 'candles', id: 2 });
  });

  it('refuses a range of too many bars in the real words', () => {
    const { ask } = made();
    expect(ask(candles(1, { periodMinutes: 1, toTs: T0 + 50_001 * 60 }))).toEqual({ type: 'error', id: 1, message: 'that range holds too many bars' });
  });
});
