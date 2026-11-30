import { describe, expect, it } from 'vitest';
import { DAY_MAX_MICRO, readFundingLimits } from './limits';
import { planMoves, type PlanDeps } from './plan';

const D = 1_000_000; // one dollar in micro-dollars
type Read = { kind: 'ok'; cashMicro: number; holdsMicro: number; availableMicro: number; readAtMs: number } | { kind: 'unreadable' } | 'throws';

const ok = (cashMicro: number, holdsMicro = 0): Read => ({ kind: 'ok', cashMicro, holdsMicro, availableMicro: cashMicro - holdsMicro, readAtMs: 0 });

function setup(over: { reads?: Record<number, Read>; moved?: number; storeFails?: 'date' | 'moved'; flags?: (from: number, to: number) => boolean } = {}) {
  const reads: Record<number, Read> = over.reads ?? { 0: ok(500 * D), 2: ok(500 * D), 3: ok(500 * D) };
  const asked: Array<{ shard: number; fresh?: boolean; background?: boolean }> = [];
  const movedFor: string[] = [];
  const pairs: Array<[number, number]> = [];
  const deps: PlanDeps = {
    cash: {
      available: async (shard: number, opts?: { fresh?: boolean; background?: boolean }) => {
        asked.push({ shard, fresh: opts?.fresh, ...(opts?.background !== undefined ? { background: opts.background } : {}) });
        const r = reads[shard] ?? { kind: 'unreadable' as const };
        if (r === 'throws') throw new Error('boom');
        return r;
      },
    },
    store: {
      dateFor: async () => {
        if (over.storeFails === 'date') throw new Error('store');
        return '2026-11-24';
      },
      todayMovedMicro: async (date: string) => {
        movedFor.push(date);
        if (over.storeFails === 'moved') throw new Error('store');
        // The day's total is kept per date: another date's total is not this day's.
        if (date !== '2026-11-24') return DAY_MAX_MICRO;
        return over.moved ?? 0;
      },
    },
    limits: readFundingLimits({}),
    transfersActive: async (from, to) => {
      pairs.push([from, to]);
      return over.flags ? over.flags(from, to) : true;
    },
    now: () => 1,
  };
  return { deps, asked, pairs, movedFor };
}

describe('planMoves', () => {
  it('splits a $60 shortfall from one source into $25, $25 and $10', async () => {
    const { deps } = setup({ reads: { 0: ok(500 * D), 2: { kind: 'unreadable' }, 3: { kind: 'unreadable' } } });
    expect(await planMoves(deps, { to: 2, shortfallMicro: 60 * D })).toEqual({
      ok: true,
      localDate: '2026-11-24',
      moves: [
        { from: 0, to: 2, amountMicro: 25 * D },
        { from: 0, to: 2, amountMicro: 25 * D },
        { from: 0, to: 2, amountMicro: 10 * D },
      ],
    });
  });

  it('makes exactly $25 one move', async () => {
    const { deps } = setup();
    const r = await planMoves(deps, { to: 2, shortfallMicro: 25 * D });
    expect(r.ok && r.moves).toHaveLength(1);
    expect(r.ok && r.moves[0]!.amountMicro).toBe(25 * D);
  });

  it('takes from the source with the most free cash first, then the next', async () => {
    // Shard 0 free 30 (floor 0); shard 3 free 90 (100 less its $10 floor): shard 3 first, the rest from shard 0.
    const { deps } = setup({ reads: { 0: ok(30 * D), 2: ok(0), 3: ok(100 * D) } });
    const r = await planMoves(deps, { to: 2, shortfallMicro: 100 * D });
    expect(r).toEqual({
      ok: true,
      localDate: '2026-11-24',
      moves: [
        { from: 3, to: 2, amountMicro: 25 * D },
        { from: 3, to: 2, amountMicro: 25 * D },
        { from: 3, to: 2, amountMicro: 25 * D },
        { from: 3, to: 2, amountMicro: 15 * D },
        { from: 0, to: 2, amountMicro: 10 * D },
      ],
    });
  });

  it('gives only available less the floor: shard 0 keeps nothing, shards 2 and 3 keep $10', async () => {
    const from0 = await planMoves(setup({ reads: { 0: ok(20 * D), 2: ok(0), 3: ok(0) } }).deps, { to: 3, shortfallMicro: 20 * D });
    expect(from0).toMatchObject({ ok: true, moves: [{ from: 0, amountMicro: 20 * D }] });
    // Shard 2 holds $30: it gives $20, so $20.01 is more than the sources have.
    const reads = { 0: ok(0), 2: ok(30 * D), 3: ok(0) };
    expect(await planMoves(setup({ reads }).deps, { to: 3, shortfallMicro: 20 * D })).toMatchObject({ ok: true, moves: [{ from: 2, amountMicro: 20 * D }] });
    expect(await planMoves(setup({ reads }).deps, { to: 3, shortfallMicro: 20 * D + 100 })).toEqual({ ok: false, reason: 'funding-source' });
  });

  it('counts a source\'s holds: cash with large holds gives less', async () => {
    // $100 cash, $85 held by its orders: available $15, so it gives $5 over its $10 floor.
    const { deps } = setup({ reads: { 0: ok(0), 2: ok(100 * D, 85 * D), 3: ok(0) } });
    expect(await planMoves(deps, { to: 3, shortfallMicro: 5 * D })).toMatchObject({ ok: true, moves: [{ from: 2, amountMicro: 5 * D }] });
    expect(await planMoves(deps, { to: 3, shortfallMicro: 5 * D + 100 })).toEqual({ ok: false, reason: 'funding-source' });
  });

  it('gives nothing from a source below its floor', async () => {
    const { deps } = setup({ reads: { 0: ok(0), 2: ok(4 * D), 3: ok(0) } });
    expect(await planMoves(deps, { to: 3, shortfallMicro: D })).toEqual({ ok: false, reason: 'funding-source' });
  });

  it('leaves an unreadable source out and uses the others', async () => {
    const { deps } = setup({ reads: { 0: { kind: 'unreadable' }, 2: ok(500 * D), 3: 'throws' } });
    const r = await planMoves(deps, { to: 3, shortfallMicro: 10 * D });
    expect(r).toMatchObject({ ok: true, moves: [{ from: 2, to: 3, amountMicro: 10 * D }] });
  });

  it('never makes the destination a source, and never reads or uses shard 1', async () => {
    const { deps, asked } = setup();
    const r = await planMoves(deps, { to: 2, shortfallMicro: 80 * D });
    expect(r.ok && r.moves.every((m) => m.from !== 2 && m.from !== 1 && m.to === 2)).toBe(true);
    expect(asked.map((a) => a.shard).sort()).toEqual([0, 3]);
  });

  it("reads the day's total for the date the store gave, not another", async () => {
    const { deps, movedFor } = setup({ moved: 10 * D });
    const r = await planMoves(deps, { to: 2, shortfallMicro: D });
    expect(r.ok).toBe(true); // a read for any other date would answer the whole day used
    expect(movedFor).toEqual(['2026-11-24']);
  });

  it('reads the sources at background priority only when asked (the floor), the order path never', async () => {
    const bg = setup();
    await planMoves(bg.deps, { to: 0, shortfallMicro: D, background: true });
    expect(bg.asked).toEqual([{ shard: 2, fresh: true, background: true }, { shard: 3, fresh: true, background: true }]);
    const order = setup();
    await planMoves(order.deps, { to: 0, shortfallMicro: D });
    expect(order.asked.every((a) => a.background === undefined)).toBe(true);
  });

  it('reads every source fresh', async () => {
    const { deps, asked } = setup();
    await planMoves(deps, { to: 0, shortfallMicro: D });
    expect(asked).toEqual([{ shard: 2, fresh: true }, { shard: 3, fresh: true }]);
  });

  it('refuses funding-unreadable when every source is unreadable', async () => {
    const { deps, pairs } = setup({ reads: { 0: { kind: 'unreadable' }, 2: 'throws', 3: { kind: 'unreadable' } } });
    expect(await planMoves(deps, { to: 2, shortfallMicro: D })).toEqual({ ok: false, reason: 'funding-unreadable' });
    expect(pairs).toEqual([]);
  });

  it('refuses funding-limit, with no plan, when the shortfall is over the day\'s remainder', async () => {
    const { deps, pairs } = setup({ moved: 80 * D });
    expect(await planMoves(deps, { to: 2, shortfallMicro: 20 * D + 100 })).toEqual({ ok: false, reason: 'funding-limit' });
    expect(pairs).toEqual([]);
    const exact = await planMoves(setup({ moved: 80 * D }).deps, { to: 2, shortfallMicro: 20 * D });
    expect(exact.ok && exact.moves.reduce((s, m) => s + m.amountMicro, 0)).toBe(20 * D);
    expect(await planMoves(setup({ moved: DAY_MAX_MICRO }).deps, { to: 2, shortfallMicro: 100 })).toEqual({ ok: false, reason: 'funding-limit' });
  });

  it('refuses funding-source when the sources together are short', async () => {
    const { deps } = setup({ reads: { 0: ok(10 * D), 2: ok(15 * D), 3: ok(0) } });
    // Free: 10 + 5 = $15 for shard 3.
    expect(await planMoves(deps, { to: 3, shortfallMicro: 16 * D })).toEqual({ ok: false, reason: 'funding-source' });
    expect(await planMoves(deps, { to: 3, shortfallMicro: 15 * D })).toMatchObject({ ok: true });
  });

  it('refuses funding-unreadable when the store rejects, and when the shortfall is not a positive amount', async () => {
    expect(await planMoves(setup({ storeFails: 'date' }).deps, { to: 2, shortfallMicro: D })).toEqual({ ok: false, reason: 'funding-unreadable' });
    expect(await planMoves(setup({ storeFails: 'moved' }).deps, { to: 2, shortfallMicro: D })).toEqual({ ok: false, reason: 'funding-unreadable' });
    expect(await planMoves(setup().deps, { to: 2, shortfallMicro: 0 })).toEqual({ ok: false, reason: 'funding-unreadable' });
    expect(await planMoves(setup().deps, { to: 2, shortfallMicro: Number.NaN })).toEqual({ ok: false, reason: 'funding-unreadable' });
  });

  it('refuses funding-paused when a pair\'s transfer flag is false, asking once per distinct pair', async () => {
    // $60 from shard 0 and $40 from shard 3: five moves, two distinct pairs.
    const reads = { 0: ok(60 * D), 2: ok(0), 3: ok(50 * D) };
    const all = setup({ reads });
    const r = await planMoves(all.deps, { to: 2, shortfallMicro: 100 * D });
    expect(r.ok && r.moves.length).toBe(5);
    expect(all.pairs).toEqual([[0, 2], [3, 2]]);
    const paused = setup({ reads, flags: (from) => from !== 3 });
    expect(await planMoves(paused.deps, { to: 2, shortfallMicro: 100 * D })).toEqual({ ok: false, reason: 'funding-paused' });
    expect(paused.pairs).toEqual([[0, 2], [3, 2]]);
    const first = setup({ reads, flags: () => false });
    expect(await planMoves(first.deps, { to: 2, shortfallMicro: 100 * D })).toEqual({ ok: false, reason: 'funding-paused' });
    expect(first.pairs).toEqual([[0, 2]]);
  });

  it('treats a transfer-flag check that throws as paused', async () => {
    const { deps } = setup();
    deps.transfersActive = async () => {
      throw new Error('read failed');
    };
    expect(await planMoves(deps, { to: 2, shortfallMicro: D })).toEqual({ ok: false, reason: 'funding-paused' });
  });

  it('refuses funding-off for a destination of shard 1 or any other unfunded shard, before reading anything', async () => {
    for (const to of [1, 4, -1, 0.5, Number.NaN]) {
      const { deps, asked } = setup();
      expect(await planMoves(deps, { to, shortfallMicro: D })).toEqual({ ok: false, reason: 'funding-off' });
      expect(asked).toEqual([]);
    }
  });

  it('rounds the shortfall up to a whole centicent', async () => {
    const { deps } = setup();
    const r = await planMoves(deps, { to: 2, shortfallMicro: 10 * D + 1 });
    expect(r.ok && r.moves.map((m) => m.amountMicro)).toEqual([10 * D + 100]);
    // A source with a fraction of a centicent over its floor gives only whole centicents.
    const frac = setup({ reads: { 0: ok(5 * D + 99), 2: ok(0), 3: ok(0) } });
    const r2 = await planMoves(frac.deps, { to: 2, shortfallMicro: 5 * D });
    expect(r2.ok && r2.moves.every((m) => m.amountMicro % 100 === 0)).toBe(true);
  });

  it('gives a source all its available cash while the caps are lifted, and keeps the floor otherwise (Kenning\'s decision 61)', async () => {
    // The owner's case of 2026-11-25: shard 0 holds $2.70 and needs $1.90 more; shard 2 is at its $10 floor.
    const reads = { 0: ok(2_700_000), 2: ok(10 * D), 3: ok(0) };
    expect(await planMoves(setup({ reads }).deps, { to: 0, shortfallMicro: 1_900_000 })).toEqual({ ok: false, reason: 'funding-source' });
    const { deps } = setup({ reads });
    deps.limits = { ...deps.limits, capsLifted: () => true };
    expect(await planMoves(deps, { to: 0, shortfallMicro: 1_900_000 })).toMatchObject({ ok: true, moves: [{ from: 2, to: 0, amountMicro: 1_900_000 }] });
    // Down to nothing, never past what the shard has.
    expect(await planMoves(deps, { to: 0, shortfallMicro: 10 * D })).toMatchObject({ ok: true, moves: [{ from: 2, to: 0, amountMicro: 10 * D }] });
    expect(await planMoves(deps, { to: 0, shortfallMicro: 10 * D + 100 })).toEqual({ ok: false, reason: 'funding-source' });
  });

  it('honours a lowered floor from the limits', async () => {
    const { deps } = setup({ reads: { 0: ok(0), 2: ok(30 * D), 3: ok(0) } });
    deps.limits = readFundingLimits({ IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO: '0' });
    expect(await planMoves(deps, { to: 3, shortfallMicro: 30 * D })).toMatchObject({ ok: true, moves: [{ from: 2, amountMicro: 25 * D }, { from: 2, amountMicro: 5 * D }] });
  });
});
