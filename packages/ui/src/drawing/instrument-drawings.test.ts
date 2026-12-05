import type { Drawing, DrawingAlert } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { RequestCancelled } from '../data-client';
import { createInstrumentDrawings, type InstrumentState } from './instrument-drawings';

const line: Drawing = { id: 'd1', kind: 'horizontalLine', points: [{ time: 60, price: 10 }] };
const alert: DrawingAlert = { id: 'a1', price: 10, condition: 'crossing', trigger: 'once' };

/** A read per call that the test lands or fails by hand, and the saves made. */
function io() {
  const reads: { ticker: string; land(r: { drawings: Drawing[]; alerts: DrawingAlert[]; notice?: 'restored-from-backup' }): void; fail(e: Error): void; cancelled: boolean }[] = [];
  const saves: { ticker: string; drawings: readonly Drawing[]; alerts: readonly DrawingAlert[] }[] = [];
  return {
    reads,
    saves,
    store: createInstrumentDrawings({
      read: (ticker) => {
        let land!: (r: { drawings: Drawing[]; alerts: DrawingAlert[] }) => void;
        let fail!: (e: Error) => void;
        const promise = new Promise<{ drawings: Drawing[]; alerts: DrawingAlert[] }>((res, rej) => {
          land = res;
          fail = rej;
        });
        const r = { ticker, land, fail, cancelled: false };
        reads.push(r);
        return { promise, cancel: () => ((r.cancelled = true), fail(new RequestCancelled())) };
      },
      save: (ticker, drawings, alerts) => (saves.push({ ticker, drawings, alerts }), { promise: Promise.resolve(), cancel: () => undefined }),
    }),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("an instrument's drawings and alerts, held once in the page (decision 60, 198a)", () => {
  it('reads once for every chart showing it, tells each when it lands, and a chart that comes later at once', async () => {
    const { store, reads } = io();
    const a: InstrumentState[] = [];
    const b: InstrumentState[] = [];
    store.watch('KXA', (s) => a.push(s));
    store.watch('KXA', (s) => b.push(s));
    expect(reads.map((r) => r.ticker)).toEqual(['KXA']);
    reads[0]!.land({ drawings: [line], alerts: [alert], notice: 'restored-from-backup' });
    await tick();
    const held = { kind: 'held', drawings: [line], alerts: [alert], notice: 'restored-from-backup' };
    expect([a, b]).toEqual([[held], [held]]);
    const c: InstrumentState[] = [];
    store.watch('KXA', (s) => c.push(s));
    expect([c, reads.length]).toEqual([[held], 1]);
  });

  it('keeps a change from any chart at once, told to all (the one that made it too, the notice gone), and saves it once', async () => {
    const { store, reads, saves } = io();
    const a: InstrumentState[] = [];
    const b: InstrumentState[] = [];
    store.watch('KXA', (s) => a.push(s));
    store.watch('KXA', (s) => b.push(s));
    reads[0]!.land({ drawings: [], alerts: [], notice: 'restored-from-backup' });
    await tick();
    store.keep('KXA', [line], [alert]);
    expect([a.at(-1), b.at(-1)]).toEqual([{ kind: 'held', drawings: [line], alerts: [alert] }, { kind: 'held', drawings: [line], alerts: [alert] }]);
    expect(saves).toEqual([{ ticker: 'KXA', drawings: [line], alerts: [alert] }]);
  });

  it('lets go with the last chart: a read under way cancelled, the next chart reading afresh; a failed read told to all', async () => {
    const { store, reads } = io();
    const stopA = store.watch('KXA', () => undefined);
    const stopB = store.watch('KXA', () => undefined);
    stopA();
    expect(reads[0]!.cancelled).toBe(false);
    stopB();
    expect(reads[0]!.cancelled).toBe(true);
    const seen: InstrumentState[] = [];
    store.watch('KXA', (s) => seen.push(s));
    expect(reads.length).toBe(2);
    reads[1]!.fail(new Error('the core is away'));
    await tick();
    expect(seen).toEqual([{ kind: 'failed', reason: ': the core is away' }]);
  });

  // The batched review of slice 4 (2026-12-05): a failed read stayed failed for as long as any chart showed the instrument.
  it('reads again when a chart comes to an instrument whose read failed, every chart told how it went', async () => {
    const { store, reads } = io();
    const a: InstrumentState[] = [];
    const b: InstrumentState[] = [];
    store.watch('KXA', (s) => a.push(s));
    reads[0]!.fail(new Error('disk'));
    await tick();
    expect(a).toEqual([{ kind: 'failed', reason: ': disk' }]);
    store.watch('KXA', (s) => b.push(s));
    expect(reads).toHaveLength(2);
    reads[1]!.land({ drawings: [line], alerts: [] });
    await tick();
    expect([a.at(-1), b]).toEqual([{ kind: 'held', drawings: [line], alerts: [] }, [{ kind: 'held', drawings: [line], alerts: [] }]]);
  });
});
