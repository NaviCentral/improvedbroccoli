import type { PerpView } from '@improvedbroccoli/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { perpMarkLines } from './perp-marks';
import { perpPriceSpec } from './perp-price';

/** A toy coin's numbers: a thousandth of a coin a contract, prices in micro-dollars. */
const spec = perpPriceSpec({ contractSize: 1000, underlyingMultiplier: 1_000_000, tickSize: 100 });
const mark = (price: number) => ({ price, timeMs: 0 });
const view = { settlementMark: mark(62_500_000), liquidationMark: mark(62_510_000), referencePrice: null } as unknown as PerpView;
const fmt = (p: number) => p.toFixed(2);

describe("a perp's marks and index as lines (decision 58, 185a)", () => {
  it("draws each one switched on that the market has a value for, in the underlying's terms, in their order, with its words", () => {
    expect(perpMarkLines(view, spec, { mark: true, liquidation: true, index: true }, fmt)).toEqual([
      { kind: 'mark', price: 62_500, title: 'Mark', words: 'Settlement mark 62500.00' },
      { kind: 'liquidation', price: 62_510, title: 'Liq. mark', words: 'Liquidation mark 62510.00' },
    ]);
    expect(perpMarkLines(view, spec, { mark: false, liquidation: true, index: false }, fmt).map((l) => l.kind)).toEqual(['liquidation']);
    expect([perpMarkLines(null, spec, { mark: true, liquidation: true, index: true }, fmt), perpMarkLines(view, null, { mark: true, liquidation: true, index: true }, fmt)]).toEqual([[], []]);
  });
});

/** Storage that keeps what is written, or one that throws on every read and write (storage blocked). */
function storage(initial: Record<string, string> = {}, blocked = false) {
  const items = new Map(Object.entries(initial));
  const fail = () => {
    throw new Error('blocked');
  };
  return { items, getItem: (k: string) => (blocked ? fail() : (items.get(k) ?? null)), setItem: (k: string, v: string) => (blocked ? fail() : void items.set(k, v)) };
}

/** The module afresh (it keeps the choice once read), over `store`. */
async function load(store: ReturnType<typeof storage>) {
  vi.resetModules();
  vi.stubGlobal('localStorage', store);
  return import('./perp-marks');
}

describe('their switches: one choice for every perp chart, off to start, remembered', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('keeps the kinds switched on, read back after a restart; nothing stored, or nothing usable, or storage blocked: all off', async () => {
    const store = storage();
    const m = await load(store);
    expect(m.getMarksShown()).toEqual({ mark: false, liquidation: false, index: false });
    m.setMarkShown('index', true);
    m.setMarkShown('mark', true);
    m.setMarkShown('mark', false);
    expect(store.items.get(m.MARKS_KEY)).toBe('["index"]');
    expect((await load(store)).getMarksShown()).toEqual({ mark: false, liquidation: false, index: true });
    for (const bad of ['{', '"index"', '[1]']) expect((await load(storage({ [m.MARKS_KEY]: bad }))).getMarksShown()).toEqual({ mark: false, liquidation: false, index: false });
    const blocked = await load(storage({}, true));
    blocked.setMarkShown('mark', true); // not remembered, but holds until the window closes
    expect(blocked.getMarksShown().mark).toBe(true);
  });
});
