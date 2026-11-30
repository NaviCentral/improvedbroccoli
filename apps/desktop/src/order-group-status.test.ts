import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  createOrderGroupStatus,
  ORDER_GROUP_BROADCAST_CHANNEL,
  ORDER_GROUP_STATE_CHANNEL,
  registerOrderGroupHandlers,
  type OrderGroupStatusHolder,
} from './order-group-status';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
const SECRET = 'C:\\Users\\someone\\secret-path';

const live = { shards: [{ exchangeIndex: 0, state: 'live' }, { exchangeIndex: 2, state: 'checking' }, { exchangeIndex: 3, state: 'none' }] };
const tripped = { shards: [{ exchangeIndex: 0, state: 'tripped' }, { exchangeIndex: 2, state: 'tripped' }, { exchangeIndex: 3, state: 'tripped' }] };

describe('the preload (Kenning\'s decision 62)', () => {
  it('exposes window.improvedbroccoli.orderGroups on the state and broadcast channels', () => {
    const preload = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8');
    expect(preload).toMatch(/const bridge: ImprovedbroccoliBridge = \{[^}]*\borderGroups\b[^}]*\};/);
    expect(preload).toContain(`'${ORDER_GROUP_STATE_CHANNEL}'`);
    expect(preload).toContain(`'${ORDER_GROUP_BROADCAST_CHANNEL}'`);
  });
});

describe('the order group status holder', () => {
  it('has the fixed channel names', () => {
    expect(ORDER_GROUP_STATE_CHANNEL).toBe('improvedbroccoli:order-groups:state');
    expect(ORDER_GROUP_BROADCAST_CHANNEL).toBe('improvedbroccoli:order-groups-state');
  });

  it('starts with no status', () => {
    expect(createOrderGroupStatus().status()).toBeNull();
  });

  it.each([live, tripped, { shards: [] }, { shards: [{ exchangeIndex: 3, state: 'live' }] }])('keeps a well-formed status %j', (good) => {
    const h = createOrderGroupStatus();
    h.set(good);
    expect(h.status()).toEqual(good);
  });

  it('drops fields it does not know, and keeps its own copy', () => {
    const h = createOrderGroupStatus();
    const input = { shards: [{ exchangeIndex: 0, state: 'live', extra: SECRET }], more: 1 };
    h.set(input);
    input.shards[0]!.state = 'tripped';
    expect(h.status()).toEqual({ shards: [{ exchangeIndex: 0, state: 'live' }] });
  });

  it.each([
    undefined,
    null,
    'live',
    42,
    [],
    {},
    { shards: 'live' },
    { shards: null },
    { shards: [null] },
    { shards: ['live'] },
    { shards: [{ exchangeIndex: 1, state: 'live' }] },
    { shards: [{ exchangeIndex: '0', state: 'live' }] },
    { shards: [{ state: 'live' }] },
    { shards: [{ exchangeIndex: 0, state: 'LIVE' }] },
    { shards: [{ exchangeIndex: 0 }] },
    { shards: [{ exchangeIndex: 0, state: 'live' }, { exchangeIndex: 0, state: 'none' }] },
    { shards: [0, 2, 3, 0].map((exchangeIndex) => ({ exchangeIndex, state: 'live' })) },
  ])('ignores %j with one fixed log line and keeps the last status', (bad) => {
    const lines: string[] = [];
    const h = createOrderGroupStatus({ log: (l) => lines.push(l) });
    h.set(live);
    h.set(bad);
    expect(h.status()).toEqual(live);
    expect(lines).toEqual(['an order group status was not well formed and was ignored']);
  });

  it('tells listeners only on a real change', () => {
    const h = createOrderGroupStatus();
    const seen: unknown[] = [];
    h.onChange((s) => seen.push(s));
    h.set(live);
    h.set(structuredClone(live)); // same content: no change
    h.set('garbage'); // refused: no change
    h.set(tripped);
    expect(seen).toEqual([live, tripped]);
  });

  it('reset makes it null, tells listeners once, and is quiet when already null', () => {
    const h = createOrderGroupStatus();
    const seen: unknown[] = [];
    h.onChange((s) => seen.push(s));
    h.reset();
    expect(seen).toEqual([]);
    h.set(live);
    h.reset();
    h.reset();
    expect(h.status()).toBeNull();
    expect(seen).toEqual([live, null]);
  });

  it('a listener that throws harms nothing: the others are told, the status holds, one fixed line is logged', () => {
    const lines: string[] = [];
    const h = createOrderGroupStatus({ log: (l) => lines.push(l) });
    const after = vi.fn();
    h.onChange(() => {
      throw new Error(SECRET);
    });
    h.onChange(after);
    expect(() => h.set(tripped)).not.toThrow();
    expect(h.status()).toEqual(tripped);
    expect(after).toHaveBeenCalledWith(tripped);
    expect(lines).toEqual(['an order group status listener failed']);
    expect(lines.join()).not.toContain('secret');
  });

  it('stops telling a listener that unsubscribed, and a logger that throws harms nothing', () => {
    const h = createOrderGroupStatus({
      log: () => {
        throw new Error('log failed');
      },
    });
    const a = vi.fn();
    const b = vi.fn();
    const stopA = h.onChange(a);
    h.onChange(b);
    h.set(live);
    stopA();
    stopA();
    expect(() => h.set('bad')).not.toThrow();
    h.set(tripped);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });
});

function setup(o: { holder?: () => OrderGroupStatusHolder | undefined; log?: (l: string) => void; isTrusted?: (e: Ev) => boolean } = {}) {
  const handlers = new Map<string, Listener>();
  registerOrderGroupHandlers<Ev>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    isTrusted: o.isTrusted ?? ((e) => e.ok),
    holder: o.holder ?? (() => undefined),
    log: o.log,
  });
  return { handlers, call: (e: Ev, ...args: unknown[]) => handlers.get(ORDER_GROUP_STATE_CHANNEL)!(e, ...args) };
}

describe('the order group IPC', () => {
  it('registers one handler only: the page cannot set the status', () => {
    const { handlers } = setup({ holder: () => createOrderGroupStatus() });
    expect([...handlers.keys()]).toEqual([ORDER_GROUP_STATE_CHANNEL]);
  });

  it('answers the status to a trusted sender, as it changes', async () => {
    const h = createOrderGroupStatus();
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD)).toBeNull();
    h.set(live);
    expect(await call(GOOD)).toEqual(live);
    h.reset();
    expect(await call(GOOD)).toBeNull();
  });

  it('answers null to an untrusted sender, without reading the holder', async () => {
    const holder = vi.fn(() => createOrderGroupStatus());
    const { call } = setup({ holder });
    expect(await call(BAD)).toBeNull();
    expect(holder).not.toHaveBeenCalled();
  });

  it('answers null while no holder is built, and logs nothing; ignores the page arguments', async () => {
    const lines: string[] = [];
    const a = setup({ holder: () => undefined, log: (l) => lines.push(l) });
    expect(await a.call(GOOD)).toBeNull();
    expect(lines).toEqual([]);
    const h = createOrderGroupStatus();
    h.set(live);
    const b = setup({ holder: () => h });
    expect(await b.call(GOOD, tripped, true)).toEqual(live);
    expect(h.status()).toEqual(live);
  });

  it("a throw answers null and logs one fixed line, never the error's text", async () => {
    const lines: string[] = [];
    const h: OrderGroupStatusHolder = {
      status: () => {
        throw new Error(SECRET);
      },
      set: () => undefined,
      reset: () => undefined,
      onChange: () => () => undefined,
    };
    const { call } = setup({ holder: () => h, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([`${ORDER_GROUP_STATE_CHANNEL} failed unexpectedly`]);
    expect(lines.join()).not.toContain('secret');
    const b = setup({
      isTrusted: () => {
        throw new Error(SECRET);
      },
      holder: () => h,
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(await b.call(GOOD)).toBeNull();
  });
});
