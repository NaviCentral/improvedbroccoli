import { afterEach, describe, expect, it, vi } from 'vitest';

/** Storage that keeps what is written, or one that throws on every read and write (storage blocked). */
function storage(initial: Record<string, string> = {}, blocked = false) {
  const items = new Map(Object.entries(initial));
  const fail = () => {
    throw new Error('blocked');
  };
  return {
    items,
    getItem: (k: string) => (blocked ? fail() : (items.get(k) ?? null)),
    setItem: (k: string, v: string) => (blocked ? fail() : void items.set(k, v)),
  };
}

/** The module afresh (it keeps the choice once read), over `store`. */
async function load(store: ReturnType<typeof storage>) {
  vi.resetModules();
  vi.stubGlobal('localStorage', store);
  return import('./chart-quotes');
}

describe('the Bid/Ask choice', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('is on with nothing stored, off only for a stored off, and on for any other stored value', async () => {
    expect((await load(storage())).getQuotesShown()).toBe(true);
    const off = await load(storage({ 'improvedbroccoli.chart.quotes': 'off' }));
    expect(off.getQuotesShown()).toBe(false);
    for (const bad of ['on', 'Off', 'false', '', '0']) expect((await load(storage({ [off.QUOTES_KEY]: bad }))).getQuotesShown()).toBe(true);
  });

  it('stores a change and reads it back after a restart', async () => {
    const store = storage();
    const m = await load(store);
    expect(m.getQuotesShown()).toBe(true);
    m.setQuotesShown(false);
    expect(m.getQuotesShown()).toBe(false);
    expect(store.items.get(m.QUOTES_KEY)).toBe('off');
    expect((await load(store)).getQuotesShown()).toBe(false);
    (await load(store)).setQuotesShown(true);
    expect(store.items.get(m.QUOTES_KEY)).toBe('on');
    expect((await load(store)).getQuotesShown()).toBe(true);
  });

  it('works with storage blocked: on, and a change holds until the window closes', async () => {
    const m = await load(storage({}, true));
    expect(m.getQuotesShown()).toBe(true);
    m.setQuotesShown(false);
    expect(m.getQuotesShown()).toBe(false);
  });
});
