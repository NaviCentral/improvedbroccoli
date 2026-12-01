import { describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import { busiestWindows, checkClosedTrips, createStartUpCheck, TRIP_WINDOW_MS, type ClosedTripDeps, type StartUpCheckDeps, type StartUpLedger } from './closed-trips';

const START = 1_800_000_000_000;
let n = 0;
/** A fill of `contracts` at `atMs` on `shard`, of order `order`. */
const fill = (contracts: number, atMs: number, over: Partial<PrivateFill> = {}): PrivateFill =>
  ({ tradeId: `t${++n}`, orderId: 'o-improvedbroccoli', ticker: 'KXE-1-A', isTaker: true, outcomeSide: 'yes', yesPrice: 9400, count: contracts * 100, fee: 0, tsMs: atMs, ...over }) as PrivateFill;

function run(fills: PrivateFill[], over: Partial<ClosedTripDeps> = {}) {
  const tripped: number[] = [];
  const lines: string[] = [];
  let cleaned = 0;
  const deps: ClosedTripDeps = {
    held: async () => new Set<string>(),
    runStartMs: START,
    indexes: [0, 2, 3],
    ownGrouped: async (orderId) => (orderId === 'o-improvedbroccoli' ? true : orderId === 'o-close' || orderId === 'o-site' ? false : null),
    tripWhileClosed: (shard) => void tripped.push(shard),
    clean: () => void (cleaned += 1),
    log: (line) => void lines.push(line),
    ...over,
  };
  return checkClosedTrips(fills, deps).then((shards) => ({ shards, tripped, lines, cleaned }));
}

describe('the busiest 15 seconds per shard', () => {
  it('sums the fills within any 15 s on each shard (the edge counts; an omitted index is 0), and nothing across shards', () => {
    const w = busiestWindows([
      { tsMs: 0, count: 100 },
      { tsMs: TRIP_WINDOW_MS, count: 200 }, // exactly 15 s after the first: still together
      { tsMs: TRIP_WINDOW_MS + 1, count: 100 }, // just past it: the first is out
      { tsMs: 5, count: 900, exchangeIndex: 2 },
    ]);
    expect(w.get(0)).toBe(300);
    expect(w.get(2)).toBe(900);
  });
});

describe('the start-up check (Kenning\'s decision 62)', () => {
  it("trips the shard where improvedbroccoli's own grouped fills reached 3 contracts within 15 s while it was closed (the 10 at 94c of 2026-11-25)", async () => {
    const r = await run([fill(10, START - 60_000)]);
    expect(r).toMatchObject({ shards: [0], tripped: [0], cleaned: 0 });
  });

  it('counts fills only from a shard\'s own orders and adds them up within 15 s; 2 contracts, or 2 and 2 seconds apart by more than 15 s, are clean', async () => {
    expect((await run([fill(2, START - 60_000)])).shards).toEqual([]);
    expect((await run([fill(3, START - 60_000)])).shards).toEqual([0]); // exactly the held limit
    expect((await run([fill(5, START - 60_000, { exchangeIndex: 1 })])).shards).toEqual([]); // no group of improvedbroccoli's on shard 1
    expect((await run([fill(2, START - 60_000), fill(2, START - 40_000)])).shards).toEqual([]);
    expect((await run([fill(2, START - 60_000), fill(1, START - 50_000, { exchangeIndex: 3 }), fill(1, START - 50_000)])).shards).toEqual([0]);
    const clean = await run([fill(2, START - 60_000)]);
    expect(clean.cleaned).toBe(1);
  });

  it('leaves out a fill already held, a fill heard in this run, an immediate close and an order placed elsewhere; counts an order it can\'t place', async () => {
    const held = fill(5, START - 60_000);
    expect((await run([held], { held: async () => new Set([held.tradeId]) })).shards).toEqual([]);
    expect((await run([fill(5, START + 1)])).shards).toEqual([]);
    expect((await run([fill(5, START - 60_000, { orderId: 'o-close' }), fill(5, START - 60_000, { orderId: 'o-site' })])).shards).toEqual([]);
    expect((await run([fill(5, START - 60_000, { orderId: 'o-unknown' })])).shards).toEqual([0]);
    expect((await run([fill(5, START - 60_000, { orderId: 'o-unknown' })], { ownGrouped: async () => { throw new Error('x'); } })).shards).toEqual([0]);
  });

  it('counts a fill read twice once', async () => {
    const twice = fill(2, START - 60_000);
    expect((await run([twice, { ...twice }])).shards).toEqual([]);
  });

  it('takes its snapshot only when the catch-up says the ledger is ready, and looks each order up once', async () => {
    const tripped: number[] = [];
    let ready = false;
    const held = fill(5, START - 90_000);
    const lookups: string[] = [];
    const ledger = {
      fillsSince: async () => {
        if (!ready) throw new Error('the ledger is not ready');
        return [{ tradeId: held.tradeId }];
      },
      orderKeyFor: async (orderId: string) => {
        lookups.push(orderId);
        return 'k';
      },
      getOrder: async () => ({ source: 'improvedbroccoli', immediateClose: false }),
    };
    const check = createStartUpCheck({ ledger, runStartMs: START, indexes: [0, 2, 3], tripWhileClosed: (s) => void tripped.push(s), clean: () => undefined, log: () => undefined });
    ready = true; // built before the ledger was up; the snapshot comes at the first ready round
    await check.beforeFirstRound();
    check.onFirstRound([held, fill(2, START - 60_000), fill(2, START - 55_000)]);
    await new Promise((r) => setTimeout(r, 0));
    expect(tripped).toEqual([0]);
    expect(lookups).toEqual(['o-improvedbroccoli']);
  });

  // Settled is what lets the shard funding move cash (the owner, 2026-11-27): until then, and for the run when the check is undone, a tripped group.
  describe('settled', () => {
    const tick = (): Promise<unknown> => new Promise((r) => setTimeout(r, 0));
    const make = (over: Partial<StartUpCheckDeps> = {}, fillsSince: () => Promise<unknown> = async () => []) =>
      createStartUpCheck({
        ledger: { fillsSince: fillsSince as StartUpLedger['fillsSince'], orderKeyFor: async () => 'k', getOrder: async () => ({ source: 'improvedbroccoli', immediateClose: false }) },
        runStartMs: START,
        indexes: [0, 2, 3],
        tripWhileClosed: () => undefined,
        clean: () => undefined,
        log: () => undefined,
        ...over,
      });
    /** The check's state before its snapshot, before its first round, and after it. */
    const steps = async (check: ReturnType<typeof make>, fills: PrivateFill[], snapshot = true): Promise<boolean[]> => {
      const out = [check.settled()];
      if (snapshot) await check.beforeFirstRound();
      out.push(check.settled());
      check.onFirstRound(fills);
      await tick();
      return [...out, check.settled()];
    };

    it('settles at a clean check, and only once the first round has run it', async () => {
      let cleaned = 0;
      expect(await steps(make({ clean: () => void (cleaned += 1) }), [fill(2, START - 60_000)])).toEqual([false, false, true]);
      expect(cleaned).toBe(1);
      expect(await steps(make(), [])).toEqual([false, false, true]);
    });

    it('settles at a trip told, for which the keeper runs a press', async () => {
      const tripped: number[] = [];
      expect(await steps(make({ tripWhileClosed: (s) => void tripped.push(s) }), [fill(10, START - 60_000, { exchangeIndex: 2 })])).toEqual([false, false, true]);
      expect(tripped).toEqual([2]);
    });

    it('settles at a clean check whose reset can\'t be told: nothing could have tripped', async () => {
      const check = make({ clean: () => { throw new Error('main has gone'); } });
      expect(await steps(check, [])).toEqual([false, false, true]);
    });

    it('stays unsettled for the run when the check is undone: no snapshot, a snapshot that failed or is no list, no first round, a trip that couldn\'t be told', async () => {
      const lines: string[] = [];
      expect(await steps(make({ log: (l) => void lines.push(l) }), [fill(1, START - 60_000)], false)).toEqual([false, false, false]);
      expect(lines).toEqual(['order group: the start-up check could not read the ledger; the groups are left as they are']);
      expect(await steps(make({}, async () => { throw new Error('the ledger is not ready'); }), [])).toEqual([false, false, false]);
      expect(await steps(make({}, async () => undefined), [])).toEqual([false, false, false]);
      const waiting = make();
      await waiting.beforeFirstRound();
      await tick();
      expect(waiting.settled()).toBe(false); // the first round never comes
      const told: number[] = [];
      const throwing = make({ tripWhileClosed: (s) => { told.push(s); throw new Error('the keeper is gone'); } });
      expect(await steps(throwing, [fill(10, START - 60_000)])).toEqual([false, false, false]);
      expect(told).toEqual([0]);
    });

    it('settles when one shard\'s trip is told though another\'s telling threw: the keeper is tripped either way', async () => {
      const check = make({ tripWhileClosed: (s) => { if (s === 2) throw new Error('x'); } });
      expect(await steps(check, [fill(5, START - 60_000, { exchangeIndex: 2 }), fill(5, START - 60_000, { exchangeIndex: 3 })])).toEqual([false, false, true]);
    });
  });

  it('does nothing, neither a press nor a reset, when the ledger can\'t be read', async () => {
    const r = await run([fill(10, START - 60_000)], { held: async () => null });
    expect(r).toMatchObject({ shards: [], tripped: [], cleaned: 0 });
    expect(r.lines).toEqual(['order group: the start-up check could not read the ledger; the groups are left as they are']);
  });
});
