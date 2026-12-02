/**
 * The start's check for a perps position left without a stop (bare-positions.ts; decision 51's 140a): a behaviour test for each rule and
 * fail-closed branch. The reads and the close are fakes. Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PerpPosition } from '../kalshi/margin-account';
import type { ExitTriggersRead, KalshiExitTrigger } from '../kalshi/orders-margin';
import { checkBarePositions, createBarePositionsRounds, type BarePositionsOptions } from './bare-positions';
import { ROUND_GAP_FIRST_MS, ROUND_GAP_MAX_MS } from './start-up';

const BTC = 'KXBTCPERP';
const ETH = 'KXETHPERP';
const SUB = 7;

const position = (o: Partial<PerpPosition> = {}): PerpPosition =>
  ({ subaccount: SUB, subaccountType: 'cross', ticker: BTC, position: 100, entryPrice: 5_990_000, unrealizedPnl: 0, marginUsed: null, fees: 0, ...o }) as PerpPosition;
const trigger = (status: KalshiExitTrigger['status']): KalshiExitTrigger => ({
  id: 'TRIGGER-1',
  ticker: BTC,
  kind: 'bracket',
  status,
  stopLossPrice: 5_800_000,
  count: 0,
  filledCount: 0,
  createdMs: null,
  updatedMs: null,
});
const read = (triggers: KalshiExitTrigger[], skipped = 0): ExitTriggersRead => ({ kind: 'ok', triggers, skipped });

function setup(positions: PerpPosition[], answers: Record<string, ExitTriggersRead | 'reject'> = {}, over: Partial<BarePositionsOptions> = {}) {
  const lines: string[] = [];
  const closeAtOnce = vi.fn((_t: string): void => undefined);
  const triggers = vi.fn(async (t: string, _q: { subaccount: number }): Promise<ExitTriggersRead> => {
    const a = answers[t] ?? read([trigger('active')]);
    if (a === 'reject') throw new Error('read');
    return a;
  });
  const o: BarePositionsOptions = {
    positions: vi.fn(async () => positions),
    triggers,
    subaccount: () => SUB,
    closeAtOnce,
    log: (l) => void lines.push(l),
    ...over,
  };
  return { o, lines, closeAtOnce, triggers, run: () => checkBarePositions(o) };
}

describe("the start's check for a position without a stop (decision 51's 140a)", () => {
  it('a position with an active stop-loss bracket, or an active trailing stop: nothing closed, done', async () => {
    const trailing: KalshiExitTrigger = { ...trigger('active'), kind: 'trailing', stopLossPrice: undefined, trailAmount: 100_000 };
    for (const t0 of [trigger('active'), trailing]) {
      const t = setup([position()], { [BTC]: read([t0]) });
      expect(await t.run()).toBe(true);
      expect(t.closeAtOnce).not.toHaveBeenCalled();
      expect(t.triggers).toHaveBeenCalledWith(BTC, { subaccount: SUB });
    }
  });

  it("a position with no stop, only ended or unknown ones, one pending on an unfilled order, or a take-profit alone: closed at once, with a line, and done (the gateway's rule)", async () => {
    const takeProfitOnly: KalshiExitTrigger = { ...trigger('active'), stopLossPrice: undefined, takeProfitPrice: 6_200_000 };
    for (const triggers of [[], [trigger('filled'), trigger('canceled'), trigger('failed')], [trigger('unknown')], [trigger('pending_on_entry')], [takeProfitOnly]]) {
      const t = setup([position()], { [BTC]: read(triggers) });
      expect(await t.run()).toBe(true);
      expect(t.closeAtOnce.mock.calls).toEqual([[BTC]]);
      expect(t.lines).toContain('perps start-up: a position has no stop on Kalshi; it is closed at once');
    }
  });

  it('each perps market is read once; a flat position, another subaccount, another market or a count not whole is not read', async () => {
    const t = setup(
      [
        position(),
        position({ position: -200 }),
        position({ ticker: ETH, position: 0 }),
        position({ ticker: ETH, subaccount: 0 }),
        position({ ticker: 'KXOTHERPERP' }),
        position({ ticker: ETH, position: 1.5 }),
      ],
      { [BTC]: read([]) },
    );
    expect(await t.run()).toBe(true);
    expect(t.triggers.mock.calls.map((c) => c[0])).toEqual([BTC]);
    expect(t.closeAtOnce.mock.calls).toEqual([[BTC]]);
  });

  it("no open position: done, and nothing read but the positions", async () => {
    const t = setup([]);
    expect(await t.run()).toBe(true);
    expect(t.triggers).not.toHaveBeenCalled();
  });

  it('a read that fails or rejects, or one with a trigger unread and none active, proves nothing: not done, nothing closed for it', async () => {
    for (const answer of [{ kind: 'failed', code: 'unreadable' } as ExitTriggersRead, 'reject' as const, read([trigger('canceled')], 1)]) {
      const t = setup([position(), position({ ticker: ETH })], { [BTC]: answer, [ETH]: read([]) });
      expect(await t.run()).toBe(false);
      // The other market still goes on: its bare position is closed.
      expect(t.closeAtOnce.mock.calls).toEqual([[ETH]]);
    }
  });

  it('a positions read that rejects, or no subaccount: not done, nothing read or closed', async () => {
    const t = setup([position()], {}, { positions: () => Promise.reject(new Error('read')) });
    expect(await t.run()).toBe(false);
    expect(t.lines).toContain('perps start-up: the positions could not be read for their stops; the next round reads them again');
    const u = setup([position()], {}, { subaccount: () => undefined });
    expect(await u.run()).toBe(false);
    expect(u.triggers).not.toHaveBeenCalled();
    expect(u.closeAtOnce).not.toHaveBeenCalled();
  });

  it('a close that throws: not done, so the next round asks again', async () => {
    const t = setup([position()], { [BTC]: read([]) });
    t.closeAtOnce.mockImplementationOnce(() => {
      throw new Error('close');
    });
    expect(await t.run()).toBe(false);
  });

  it('its rounds stopped while it read: no more reads and no close, and not done', async () => {
    let going = true;
    const afterPositions = setup([position()], { [BTC]: read([]) }, { live: () => going, positions: async () => ((going = false), [position()]) });
    expect(await afterPositions.run()).toBe(false);
    expect(afterPositions.triggers).not.toHaveBeenCalled();
    let still = true;
    const afterTriggers = setup([position()], {}, { live: () => still });
    afterTriggers.triggers.mockImplementation(async () => ((still = false), read([])));
    expect(await afterTriggers.run()).toBe(false);
    expect(afterTriggers.closeAtOnce).not.toHaveBeenCalled();
  });

  it('lines are fixed phrases: never a market, a price or a count', async () => {
    const t = setup([position(), position({ ticker: ETH })], { [BTC]: read([]), [ETH]: 'reject' });
    await t.run();
    for (const l of t.lines) {
      expect(l).toMatch(/^perps start-up: [^0-9]+$/);
      expect(l).not.toMatch(/KX/);
    }
  });
});

describe("the check's rounds (decision 52's 153a)", () => {
  interface Timer {
    fn: () => void;
    ms: number;
    done: boolean;
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
  };
  function rounds(answers: Array<boolean | 'throw'>) {
    const timers: Timer[] = [];
    const check = vi.fn(async (): Promise<boolean> => {
      const a = answers.shift() ?? true;
      if (a === 'throw') throw new Error('check');
      return a;
    });
    const r = createBarePositionsRounds(check, {
      setTimer: (fn, ms) => {
        const t: Timer = { fn, ms, done: false };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => void ((t as Timer).done = true),
    });
    const fire = async (): Promise<number> => {
      const due = timers.filter((t) => !t.done);
      expect(due).toHaveLength(1);
      due[0]!.done = true;
      due[0]!.fn();
      await flush();
      return due[0]!.ms;
    };
    return { r, check, timers, fire };
  }

  it('again after a round that answers false or throws, 1 s doubling, until one answers true; once run, a second run does nothing', async () => {
    const t = rounds([false, 'throw', false, true]);
    t.r.run();
    t.r.run();
    await flush();
    expect(t.check).toHaveBeenCalledTimes(1);
    expect(t.r.done()).toBe(false);
    expect(await t.fire()).toBe(ROUND_GAP_FIRST_MS);
    expect(await t.fire()).toBe(ROUND_GAP_FIRST_MS * 2);
    expect(await t.fire()).toBe(ROUND_GAP_FIRST_MS * 4);
    expect(t.r.done()).toBe(true);
    expect(t.timers.filter((x) => !x.done)).toHaveLength(0);
  });

  it('the gap stops doubling at its most', async () => {
    const t = rounds(Array<boolean>(10).fill(false));
    t.r.run();
    await flush();
    let last = 0;
    for (let i = 0; i < 8; i++) last = await t.fire();
    expect(last).toBe(ROUND_GAP_MAX_MS);
  });

  it('stop(): the armed round is cleared, and a round under way arms nothing and is not done', async () => {
    const t = rounds([false]);
    t.r.run();
    await flush();
    t.r.stop();
    expect(t.timers.filter((x) => !x.done)).toHaveLength(0);
    let answer!: (v: boolean) => void;
    const u = createBarePositionsRounds(() => new Promise<boolean>((r) => (answer = r)), { setTimer: () => ({}), clearTimer: () => undefined });
    u.run();
    u.stop();
    answer(true);
    await flush();
    expect(u.done()).toBe(false);
  });
});
