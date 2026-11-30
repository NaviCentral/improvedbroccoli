import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { type Environment, type ProductionOrdersState } from '@improvedbroccoli/protocol';
import {
  followProductionOrders,
  ProductionOrdersBand,
  ProductionOrdersMarker,
  productionOrdersMarker,
  usableProductionOrders,
} from './ProductionOrdersMarker';

// A server render shows the first paint (effects don't run): the state is not known yet, so even a usable api shows OFF.
const render = (environment: Environment, api: unknown): string =>
  renderToStaticMarkup(<ProductionOrdersMarker environment={environment} api={api} />);
const band = (state: ProductionOrdersState | null): string =>
  renderToStaticMarkup(<ProductionOrdersBand marker={productionOrdersMarker(state)} />);
const usable = { state: async () => ({ on: true, saving: false }), onState: () => () => undefined };

describe('productionOrdersMarker', () => {
  it('says ON only for a state whose on is exactly true', () => {
    expect(productionOrdersMarker({ on: true, saving: false })).toEqual({ text: 'PRODUCTION ORDERS ON', tone: 'on' });
    expect(productionOrdersMarker({ on: true, saving: true })).toEqual({ text: 'PRODUCTION ORDERS ON', tone: 'on' });
  });

  it('says OFF for a state that is off, not known, or odd', () => {
    const odd = [null, { on: false, saving: false }, {}, { on: 'true' }, { on: 1 }, { on: null }, { saving: true }, 'on', true, 1] as unknown as ProductionOrdersState[];
    for (const state of odd) {
      expect(productionOrdersMarker(state)).toEqual({ text: 'PRODUCTION ORDERS OFF', tone: 'off' });
    }
  });

  it('keeps the ON look in a simulated run and adds SIMULATED to its text, and says nothing more for OFF', () => {
    expect(productionOrdersMarker({ on: true, saving: false }, true)).toEqual({ text: 'PRODUCTION ORDERS ON (SIMULATED)', tone: 'on' });
    expect(productionOrdersMarker({ on: true, saving: false }, false)).toEqual({ text: 'PRODUCTION ORDERS ON', tone: 'on' });
    expect(productionOrdersMarker({ on: true, saving: false })).toEqual({ text: 'PRODUCTION ORDERS ON', tone: 'on' });
    expect(productionOrdersMarker({ on: false, saving: false }, true)).toEqual({ text: 'PRODUCTION ORDERS OFF', tone: 'off' });
  });

  it('adds SIMULATED only for a synthetic that is exactly true', () => {
    for (const synthetic of ['true', 1, {}, null, undefined]) {
      expect(productionOrdersMarker({ on: true, saving: false }, synthetic as unknown as boolean).text).toBe('PRODUCTION ORDERS ON');
    }
  });
});

describe('ProductionOrdersBand', () => {
  it('shows PRODUCTION ORDERS ON in red, bold', () => {
    const html = band({ on: true, saving: false });
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="Production orders: ON"');
    expect(html).toContain('<span>PRODUCTION ORDERS ON</span>');
    expect(html).toContain('background:#b71c1c');
    expect(html).toContain('color:#ffffff');
    expect(html).toContain('font-weight:800');
    expect(html).toContain('border:1px solid #ff8a80');
  });

  it('shows PRODUCTION ORDERS OFF in grey', () => {
    const html = band({ on: false, saving: false });
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="Production orders: OFF"');
    expect(html).toContain('<span>PRODUCTION ORDERS OFF</span>');
    expect(html).toContain('background:#3a3a3a');
    expect(html).not.toContain('background:#b71c1c');
  });

  it('says what a click does, only while it can act, and is disabled otherwise', () => {
    const on = productionOrdersMarker({ on: true, saving: false });
    expect(renderToStaticMarkup(<ProductionOrdersBand marker={on} canAct />)).toContain('aria-label="Production orders: ON. Click to turn production orders off."');
    expect(renderToStaticMarkup(<ProductionOrdersBand marker={productionOrdersMarker(null)} canAct />)).toContain('Click to turn production orders on.');
    expect(renderToStaticMarkup(<ProductionOrdersBand marker={on} />)).toContain('disabled');
  });

  it('shows PRODUCTION ORDERS ON (SIMULATED), still red, in a simulated run', () => {
    const html = renderToStaticMarkup(<ProductionOrdersBand marker={productionOrdersMarker({ on: true, saving: false }, true)} />);
    expect(html).toContain('aria-label="Production orders: ON (SIMULATED)"');
    expect(html).toContain('<span>PRODUCTION ORDERS ON (SIMULATED)</span>');
    expect(html).toContain('background:#b71c1c');
  });
});

describe('ProductionOrdersMarker', () => {
  it('shows nothing for an environment that is not production, with or without a setting', () => {
    for (const api of [undefined, usable]) expect(render('demo' as unknown as Environment, api)).toBe('');
  });

  it('shows PRODUCTION ORDERS OFF in production when the bridge has no setting', () => {
    const html = render('production', undefined);
    expect(html).toContain('PRODUCTION ORDERS OFF');
    expect(html).toContain('aria-label="Production orders: OFF"');
    expect(html).toContain('<button');
  });

  it('shows OFF for a malformed setting', () => {
    for (const api of [null, 'setting', {}, { state: async () => null }, { onState: () => () => undefined }]) {
      expect(render('production', api)).toContain('PRODUCTION ORDERS OFF');
    }
  });

  it('shows OFF on the first paint of a usable setting, until main answers, simulated or not', () => {
    const plain = render('production', usable);
    expect(plain).toContain('PRODUCTION ORDERS OFF');
    expect(plain).not.toContain('PRODUCTION ORDERS ON');
    const html = renderToStaticMarkup(<ProductionOrdersMarker environment="production" api={usable} synthetic={true} />);
    expect(html).toContain('PRODUCTION ORDERS OFF');
    expect(html).not.toContain('SIMULATED');
  });
});

describe('usableProductionOrders', () => {
  it('accepts an object with state and onState functions, and nothing else', () => {
    expect(usableProductionOrders(usable)).toBe(usable);
    for (const c of [undefined, null, 'x', 5, {}, { state: () => null }, { onState: () => undefined }, { state: 1, onState: 2 }]) {
      expect(usableProductionOrders(c)).toBeUndefined();
    }
  });
});

describe('followProductionOrders', () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it('applies the state main answers and the changes it sends', async () => {
    let listener: ((s: ProductionOrdersState) => void) | undefined;
    const seen: ProductionOrdersState[] = [];
    const f = followProductionOrders(
      { state: async () => ({ on: false, saving: false }), onState: (l) => ((listener = l), () => undefined) },
      (s) => seen.push(s),
    );
    await settle();
    expect(seen).toEqual([{ on: false, saving: false }]);
    listener?.({ on: true, saving: false });
    expect(seen[1]).toEqual({ on: true, saving: false });
    f.stop();
  });

  it('never shows a null or malformed read, so the marker stays OFF', async () => {
    for (const answer of [null, {}, { on: 'yes' }, 'on']) {
      const seen: ProductionOrdersState[] = [];
      const f = followProductionOrders({ state: async () => answer as never, onState: () => () => undefined }, (s) => seen.push(s));
      await settle();
      expect(seen).toEqual([]);
      f.stop();
    }
  });

  it('survives a rejected read and a throwing subscription', async () => {
    const seen: ProductionOrdersState[] = [];
    const f = followProductionOrders(
      {
        state: async () => {
          throw new Error('no answer');
        },
        onState: () => {
          throw new Error('no subscription');
        },
      },
      (s) => seen.push(s),
    );
    await settle();
    expect(seen).toEqual([]);
    expect(() => f.stop()).not.toThrow();
  });

  it('reads again on a focus and stops listening when stopped', async () => {
    let focus: (() => void) | undefined;
    let reads = 0;
    let unsubscribed = 0;
    const f = followProductionOrders(
      {
        state: async () => ((reads += 1), { on: false, saving: false }),
        onState: () => () => {
          unsubscribed += 1;
        },
      },
      () => undefined,
      (cb) => ((focus = cb), () => undefined),
    );
    await settle();
    expect(reads).toBe(1);
    focus?.();
    await settle();
    expect(reads).toBe(2);
    f.stop();
    expect(unsubscribed).toBe(1);
  });
});
