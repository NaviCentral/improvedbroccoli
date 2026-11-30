import { afterEach, describe, expect, it } from 'vitest';
import type { CoreState, KeysApi, KeysOutcome, KeyStatus, KillSwitchState, PauseStatus, ProductionOrdersState, TradingLockState } from '@improvedbroccoli/protocol';
import { readBridge } from '../../ui/src/bridge';
import { usableKillSwitch } from '../../ui/src/kill-switch-model';
import { usablePause } from '../../ui/src/pause-model';
import { usableTradingLock } from '../../ui/src/trading-lock-model';
import { portFromEvent, type PortLike, type PortMessageEvent } from '../../ui/src/data-port';
import { installFakePreload, SHIM_CONNECTED, SHIM_RECEIVE, type ShimConfig, type ShimControl } from './page-shim';

type Listener = (event: PortMessageEvent) => void;

interface Bindings {
  receive?: (data: unknown) => unknown;
  connected?: (id: string) => unknown;
}

interface Harness {
  win: Record<string, unknown>;
  log: string[];
  received: unknown[];
  handovers: PortMessageEvent[];
  /** The ids the CONNECTED binding was given, in order. */
  ids: string[];
  /** The window's 'load' listeners. */
  loadListeners: Array<() => void>;
  fake(): ShimControl;
  /** What the page's end got, from the ports handed over. */
  pageGot: unknown[];
}

/** The config's opt-in fields as startFakeDesk defaults them: every optional API absent. */
const NO_OPT_IN = {
  capsLift: null,
  keys: null,
  keysOutcome: null,
  killSwitch: null,
  killSwitchPress: true,
  pressState: null,
  rearmOutcome: null,
  rearmState: null,
  tradingLock: null,
  pause: null,
  productionOrders: null,
} satisfies Partial<ShimConfig>;

const KEYS: KeyStatus = {
  environment: 'production',
  capability: 'trading',
  readFingerprint: 'aaaa',
  tradingFingerprint: 'bbbb',
  attestation: { level: 'ok', expiresAt: 100, checkedAt: 50 },
  problem: null,
  synthetic: false,
  syntheticKeyId: null,
  makesTradingKey: true,
};
const KILL: KillSwitchState = { latched: false, saving: false, triggerPending: false, rearming: false };

const openPorts: PortLike[] = [];
let installed: string[] = [];

function install(config: Partial<ShimConfig> = {}, readyState = 'loading', bindings: Bindings = {}): Harness {
  const listeners = new Set<Listener>();
  const log: string[] = [];
  const received: unknown[] = [];
  const handovers: PortMessageEvent[] = [];
  const pageGot: unknown[] = [];
  const loadListeners: Array<() => void> = [];
  const ids: string[] = [];
  const win: Record<string, unknown> = {
    addEventListener(type: string, listener: Listener) {
      if (type === 'message') listeners.add(listener);
      if (type === 'load') loadListeners.push(listener as unknown as () => void);
    },
    removeEventListener(type: string, listener: Listener) {
      if (type === 'message') listeners.delete(listener);
    },
    postMessage(data: unknown, _target: string, transfer?: unknown[]) {
      const event: PortMessageEvent = { data, source: win, ports: transfer ?? [] };
      handovers.push(event);
      for (const l of [...listeners]) l(event);
    },
    [SHIM_CONNECTED]: (id: string) => {
      log.push('connected');
      ids.push(id);
      return bindings.connected?.(id);
    },
    [SHIM_RECEIVE]: (data: unknown) => {
      log.push('receive');
      received.push(data);
      return bindings.receive?.(data);
    },
  };
  // The page's side, as data-port.ts does it: take the port from the hand-over.
  (win.addEventListener as (t: string, l: Listener) => void)('message', (event) => {
    const port = portFromEvent(event, win);
    if (!port) return;
    openPorts.push(port);
    port.onmessage = (e) => pageGot.push(e.data);
  });
  const g = globalThis as Record<string, unknown>;
  g.window = win;
  g.document = { readyState };
  installed = ['window', 'document'];
  installFakePreload({
    environment: 'production',
    synthetic: false,
    coreState: 'ready',
    connect: false,
    ...NO_OPT_IN,
    ...config,
  });
  return { win, log, received, handovers, ids, loadListeners, pageGot, fake: () => win.__improvedbroccoliFake as ShimControl };
}

const tick = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const p of openPorts.splice(0)) {
    p.onmessage = null;
    p.close();
  }
  const g = globalThis as Record<string, unknown>;
  for (const k of installed) delete g[k];
  installed = [];
});

describe('the page shim', () => {
  it('makes a bridge that readBridge accepts, with core and quit only unless an opt-in API is configured', async () => {
    const h = install({ environment: 'production', synthetic: true });
    const bridge = readBridge(h.win);
    expect(bridge).not.toBeNull();
    expect(bridge?.core.environment).toBe('production');
    expect(bridge?.core.synthetic).toBe(true);
    expect(Object.keys(h.win.improvedbroccoli as object).sort()).toEqual(['core', 'quit']);
    await expect(bridge?.core.state()).resolves.toBe('ready');
    expect(Object.keys(h.fake()).sort()).toEqual([
      'calls',
      'connect',
      'deliver',
      'error', 'failNext',
      'idle',
      'setCapsLift',
      'setCoreState',
      'setKeys',
      'setKillSwitch',
      'setOrderGroups',
      'setPause',
      'setProductionOrders',
      'setTradingLock',
    ]);
  });

  it('has capsLift only when configured, with its state and changes', async () => {
    const h = install({ capsLift: { liftedUntil: 5 } });
    const bridge = readBridge(h.win);
    expect(bridge?.capsLift).toBeDefined();
    await expect(bridge?.capsLift?.state()).resolves.toEqual({ liftedUntil: 5 });
    const seen: Array<number | null> = [];
    const off = bridge?.capsLift?.onState((s) => seen.push(s.liftedUntil));
    h.fake().setCapsLift({ liftedUntil: 9 });
    off?.();
    h.fake().setCapsLift({ liftedUntil: null });
    expect(seen).toEqual([9]);
    await expect(bridge?.capsLift?.state()).resolves.toEqual({ liftedUntil: null });
  });

  it('has each opt-in API only when configured, and then readBridge accepts the bridge', () => {
    const configs: Array<[string, Partial<ShimConfig>]> = [
      ['keys', { keys: KEYS }],
      ['killSwitch', { killSwitch: KILL }],
      ['tradingLock', { tradingLock: { locked: true, saving: false } }],
      ['pause', { pause: 'none' }],
      ['productionOrders', { productionOrders: { on: false, saving: false } }],
    ];
    for (const [name, config] of configs) {
      const h = install(config);
      expect(Object.keys(h.win.improvedbroccoli as object).sort()).toEqual(['core', name, 'quit'].sort());
      expect(readBridge(h.win)).not.toBeNull();
    }
    // Each configured API passes the page's own guard (readBridge checks only core).
    const bridge = install({
      keys: KEYS,
      killSwitch: KILL,
      tradingLock: { locked: false, saving: false },
      pause: 'none',
      productionOrders: { on: true, saving: false },
    }).win.improvedbroccoli as Record<string, unknown>;
    expect(usableKillSwitch(bridge.killSwitch)).toBe(bridge.killSwitch);
    expect(usableTradingLock(bridge.tradingLock)).toBe(bridge.tradingLock);
    expect(usablePause(bridge.pause)).toBe(bridge.pause);
    // usableProductionOrders (ProductionOrdersMarker.tsx) takes the same two functions, state and onState; a .tsx can't be imported here
    // (this package sets no --jsx), so its rule is repeated.
    for (const name of ['state', 'onState']) expect(typeof (bridge.productionOrders as Record<string, unknown>)[name]).toBe('function');
    // The keys have no guard of their own (the panel takes `bridge.keys` as it is): every member is a function.
    for (const name of ['status', 'bootstrap', 'remove', 'openAttestationPage', 'onChange', 'onProgress']) {
      expect(typeof (bridge.keys as Record<string, unknown>)[name]).toBe('function');
    }
    const all = install({
      keys: KEYS,
      killSwitch: KILL,
      tradingLock: { locked: false, saving: false },
      pause: 'none',
      productionOrders: { on: true, saving: false },
      capsLift: { liftedUntil: null },
    });
    expect(Object.keys(all.win.improvedbroccoli as object).sort()).toEqual(['capsLift', 'core', 'keys', 'killSwitch', 'pause', 'productionOrders', 'quit', 'tradingLock']);
  });

  it('keys: status() and onChange follow setKeys, the shape is the protocol KeysApi, onProgress is never called', async () => {
    const h = install({ keys: KEYS });
    const keys = (h.win.improvedbroccoli as { keys: Record<string, unknown> }).keys;
    expect(Object.keys(keys).sort()).toEqual(['bootstrap', 'onChange', 'onProgress', 'openAttestationPage', 'remove', 'status']);
    const api = (h.win.improvedbroccoli as { keys: import('@improvedbroccoli/protocol').KeysApi }).keys;
    await expect(api.status()).resolves.toEqual(KEYS);
    const seen: string[] = [];
    const other: string[] = [];
    const phrases: string[] = [];
    const off = api.onChange((s) => seen.push(s.capability));
    api.onChange((s) => other.push(s.capability));
    const offProgress = api.onProgress((p) => phrases.push(p));
    const next: KeyStatus = { ...KEYS, capability: 'read-only', problem: 'a problem' };
    h.fake().setKeys(next);
    off();
    h.fake().setKeys({ ...KEYS, capability: 'public' });
    offProgress();
    expect(seen).toEqual(['read-only']);
    expect(other).toEqual(['read-only', 'public']);
    expect(phrases).toEqual([]);
    await expect(api.status()).resolves.toEqual({ ...KEYS, capability: 'public' });
  });

  it('keys: the actions resolve the configured outcome, or a refusal, and record their names only', async () => {
    const outcome: KeysOutcome = { ok: true, status: KEYS, oldKeysLeft: 1 };
    const h = install({ keys: KEYS, keysOutcome: outcome });
    const api = (h.win.improvedbroccoli as { keys: import('@improvedbroccoli/protocol').KeysApi }).keys;
    await expect(api.bootstrap('KEYIDSECRET')).resolves.toEqual(outcome);
    await expect(api.remove()).resolves.toEqual(outcome);
    await expect(api.openAttestationPage()).resolves.toBeUndefined();
    expect(h.fake().calls()).toEqual(['keys.bootstrap', 'keys.remove', 'keys.openAttestationPage']);
    expect(JSON.stringify(h.fake().calls())).not.toContain('KEYIDSECRET');

    const bare = install({ keys: KEYS });
    const bareApi = (bare.win.improvedbroccoli as { keys: import('@improvedbroccoli/protocol').KeysApi }).keys;
    await expect(bareApi.bootstrap('x')).resolves.toEqual({ ok: false, message: 'not in the fake core' });
    await expect(bareApi.remove()).resolves.toEqual({ ok: false, message: 'not in the fake core' });
  });

  it('killSwitch: state() and onState follow setKillSwitch; press() and rearm() resolve their configured answers, change no state, and are recorded', async () => {
    const h = install({ killSwitch: KILL, killSwitchPress: false, rearmOutcome: 'orders-rest' });
    const api = (h.win.improvedbroccoli as { killSwitch: import('@improvedbroccoli/protocol').KillSwitchApi }).killSwitch;
    expect(Object.keys(api).sort()).toEqual(['onState', 'press', 'rearm', 'state']);
    await expect(api.state()).resolves.toEqual(KILL);
    const seen: boolean[] = [];
    const off = api.onState((s) => seen.push(s.latched));
    await expect(api.press()).resolves.toBe(false);
    await expect(api.rearm()).resolves.toBe('orders-rest');
    await expect(api.state()).resolves.toEqual(KILL);
    expect(seen).toEqual([]);
    h.fake().setKillSwitch({ ...KILL, latched: true });
    off();
    h.fake().setKillSwitch(KILL);
    expect(seen).toEqual([true]);
    expect(h.fake().calls()).toEqual(['killSwitch.press', 'killSwitch.rearm']);

    const d = install({ killSwitch: KILL });
    const dApi = (d.win.improvedbroccoli as { killSwitch: import('@improvedbroccoli/protocol').KillSwitchApi }).killSwitch;
    await expect(dApi.press()).resolves.toBe(true);
    await expect(dApi.rearm()).resolves.toBeNull();
  });

  it('tradingLock, pause and productionOrders: state() and onState follow their setters', async () => {
    const h = install({ tradingLock: { locked: false, saving: false }, pause: 'none', productionOrders: { on: false, saving: false } });
    const bridge = h.win.improvedbroccoli as {
      tradingLock: import('@improvedbroccoli/protocol').TradingLockApi;
      pause: import('@improvedbroccoli/protocol').PauseApi;
      productionOrders: import('@improvedbroccoli/protocol').ProductionOrdersApi;
    };
    const lock: TradingLockState[] = [];
    const pause: PauseStatus[] = [];
    const orders: ProductionOrdersState[] = [];
    bridge.tradingLock.onState((s) => lock.push(s));
    bridge.pause.onState((s) => pause.push(s));
    bridge.productionOrders.onState((s) => orders.push(s));
    await expect(bridge.tradingLock.state()).resolves.toEqual({ locked: false, saving: false });
    await expect(bridge.pause.state()).resolves.toBe('none');
    await expect(bridge.productionOrders.state()).resolves.toEqual({ on: false, saving: false });
    h.fake().setTradingLock({ locked: true, saving: true });
    h.fake().setPause('exchange');
    h.fake().setProductionOrders({ on: true, saving: false });
    expect(lock).toEqual([{ locked: true, saving: true }]);
    expect(pause).toEqual(['exchange']);
    expect(orders).toEqual([{ on: true, saving: false }]);
    await expect(bridge.tradingLock.state()).resolves.toEqual({ locked: true, saving: true });
    await expect(bridge.pause.state()).resolves.toBe('exchange');
    await expect(bridge.productionOrders.state()).resolves.toEqual({ on: true, saving: false });
  });

  it('a setter for an API that was not configured throws, and the configured ones still work', () => {
    const h = install({ pause: 'none' });
    expect(() => h.fake().setKeys(KEYS)).toThrow(/setKeys/);
    expect(() => h.fake().setKillSwitch(KILL)).toThrow(/setKillSwitch/);
    expect(() => h.fake().setTradingLock({ locked: true, saving: false })).toThrow(/setTradingLock/);
    expect(() => h.fake().setProductionOrders({ on: true, saving: false })).toThrow(/setProductionOrders/);
    expect(() => h.fake().setPause('trading')).not.toThrow();
  });

  it("'unknown': the API is there and state()/status() answer null until a setter sets a state; a setter's null goes back, and calls no listener", async () => {
    const h = install({ keys: 'unknown', killSwitch: 'unknown', tradingLock: 'unknown', pause: 'unknown', productionOrders: 'unknown' });
    const bridge = h.win.improvedbroccoli as {
      keys: KeysApi;
      killSwitch: import('@improvedbroccoli/protocol').KillSwitchApi;
      tradingLock: import('@improvedbroccoli/protocol').TradingLockApi;
      pause: import('@improvedbroccoli/protocol').PauseApi;
      productionOrders: import('@improvedbroccoli/protocol').ProductionOrdersApi;
    };
    expect(readBridge(h.win)).not.toBeNull();
    expect(usableKillSwitch(bridge.killSwitch)).toBe(bridge.killSwitch);
    expect(usableTradingLock(bridge.tradingLock)).toBe(bridge.tradingLock);
    expect(usablePause(bridge.pause)).toBe(bridge.pause);
    const heard: unknown[] = [];
    bridge.keys.onChange((v) => heard.push(v));
    bridge.killSwitch.onState((v) => heard.push(v));
    bridge.tradingLock.onState((v) => heard.push(v));
    bridge.pause.onState((v) => heard.push(v));
    bridge.productionOrders.onState((v) => heard.push(v));
    const answers = async (): Promise<unknown[]> => [
      await bridge.keys.status(),
      await bridge.killSwitch.state(),
      await bridge.tradingLock.state(),
      await bridge.pause.state(),
      await bridge.productionOrders.state(),
    ];
    expect(await answers()).toEqual([null, null, null, null, null]);
    const lock = { locked: true, saving: false };
    const orders = { on: true, saving: false };
    h.fake().setKeys(KEYS);
    h.fake().setKillSwitch(KILL);
    h.fake().setTradingLock(lock);
    h.fake().setPause('trading');
    h.fake().setProductionOrders(orders);
    expect(await answers()).toEqual([KEYS, KILL, lock, 'trading', orders]);
    expect(heard).toEqual([KEYS, KILL, lock, 'trading', orders]);
    h.fake().setKeys(null);
    h.fake().setKillSwitch(null);
    h.fake().setTradingLock(null);
    h.fake().setPause(null);
    h.fake().setProductionOrders(null);
    expect(await answers()).toEqual([null, null, null, null, null]);
    expect(heard).toHaveLength(5);
  });

  it('keys: an ok outcome sets the status and tells onChange before it resolves; a refusal changes nothing', async () => {
    const next: KeyStatus = { ...KEYS, capability: 'read-only' };
    const h = install({ keys: KEYS, keysOutcome: { ok: true, status: next } });
    const api = (h.win.improvedbroccoli as { keys: KeysApi }).keys;
    const heard: string[] = [];
    api.onChange((s) => heard.push(s.capability));
    const pending = api.bootstrap('x');
    // The broadcast comes just before the outcome returns: it is already in by the time the call returns its promise.
    expect(heard).toEqual(['read-only']);
    await expect(pending).resolves.toEqual({ ok: true, status: next });
    await expect(api.status()).resolves.toEqual(next);
    await api.remove();
    expect(heard).toEqual(['read-only', 'read-only']);

    const refused = install({ keys: KEYS, keysOutcome: { ok: false, message: 'no' } });
    const refusedApi = (refused.win.improvedbroccoli as { keys: KeysApi }).keys;
    const refusedHeard: unknown[] = [];
    refusedApi.onChange((s) => refusedHeard.push(s));
    await refusedApi.bootstrap('x');
    expect(refusedHeard).toEqual([]);
    await expect(refusedApi.status()).resolves.toEqual(KEYS);
  });

  it('killSwitch: rearmState and pressState are set (listeners hear them) before the answer resolves', async () => {
    const latched = { ...KILL, latched: true };
    const h = install({ killSwitch: latched, rearmState: KILL, rearmOutcome: 'rearmed', pressState: latched, killSwitchPress: true });
    const api = (h.win.improvedbroccoli as { killSwitch: import('@improvedbroccoli/protocol').KillSwitchApi }).killSwitch;
    const heard: boolean[] = [];
    api.onState((s) => heard.push(s.latched));
    const rearm = api.rearm();
    expect(heard).toEqual([false]);
    await expect(rearm).resolves.toBe('rearmed');
    await expect(api.state()).resolves.toEqual(KILL);
    const press = api.press();
    expect(heard).toEqual([false, true]);
    await expect(press).resolves.toBe(true);
    await expect(api.state()).resolves.toEqual(latched);
    expect(h.fake().calls()).toEqual(['killSwitch.rearm', 'killSwitch.press']);
  });

  it('quit is always there: onPending registers and is never called, flushed and request return nothing and are recorded', () => {
    const h = install();
    const quit = (h.win.improvedbroccoli as { quit: import('@improvedbroccoli/protocol').QuitApi }).quit;
    expect(Object.keys(quit).sort()).toEqual(['flushed', 'onPending', 'request']);
    let called = 0;
    const off = quit.onPending(() => called++);
    expect(typeof off).toBe('function');
    expect(quit.flushed()).toBeUndefined();
    expect(quit.request()).toBeUndefined();
    off();
    expect(called).toBe(0);
    expect(h.fake().calls()).toEqual(['quit.flushed', 'quit.request']);
  });

  it('the hubs: a listener registered twice is called twice, one that throws stops no other and not the setter, and copies go out', async () => {
    const h = install({ tradingLock: { locked: false, saving: false } });
    const api = (h.win.improvedbroccoli as { tradingLock: import('@improvedbroccoli/protocol').TradingLockApi }).tradingLock;
    let twice = 0;
    const count = (): void => {
      twice++;
    };
    const offFirst = api.onState(count);
    api.onState(count);
    const got: TradingLockState[] = [];
    api.onState(() => {
      throw new Error('a listener failed');
    });
    api.onState((s) => {
      got.push(s);
      s.locked = false; // a listener's change to its copy must not reach the next listener or state()
    });
    const after: TradingLockState[] = [];
    api.onState((s) => after.push(s));
    expect(() => h.fake().setTradingLock({ locked: true, saving: false })).not.toThrow();
    expect(twice).toBe(2);
    expect(got).toHaveLength(1);
    expect(after).toEqual([{ locked: true, saving: false }]);
    const first = (await api.state()) as TradingLockState;
    expect(first).toEqual({ locked: true, saving: false });
    first.locked = false;
    await expect(api.state()).resolves.toEqual({ locked: true, saving: false });
    // Stopping one registration leaves the other.
    offFirst();
    h.fake().setTradingLock({ locked: false, saving: false });
    expect(twice).toBe(3);
    // The set's own argument is copied too.
    const mine = { locked: true, saving: true };
    h.fake().setTradingLock(mine);
    mine.locked = false;
    await expect(api.state()).resolves.toEqual({ locked: true, saving: true });
  });

  it('calls() starts empty and returns a copy', async () => {
    const h = install();
    expect(h.fake().calls()).toEqual([]);
    h.fake().calls().push('x');
    expect(h.fake().calls()).toEqual([]);
  });

  it('tells onState listeners of setCoreState until they stop, and state() follows', async () => {
    const h = install();
    const bridge = readBridge(h.win);
    const seen: CoreState[] = [];
    const off = bridge?.core.onState((s) => seen.push(s));
    h.fake().setCoreState('restarting');
    h.fake().setCoreState('ready');
    off?.();
    h.fake().setCoreState('gave-up');
    expect(seen).toEqual(['restarting', 'ready']);
    await expect(bridge?.core.state()).resolves.toBe('gave-up');
  });

  it('hands over nothing until connect() is called', async () => {
    const h = install({ connect: false });
    await tick();
    expect(h.handovers).toEqual([]);
    expect(h.loadListeners).toEqual([]);
  });

  it('connect() calls the connected binding first with the new port id, then hands over a port with the data-port message', () => {
    const h = install();
    const id = h.fake().connect();
    expect(h.log).toEqual(['connected']);
    expect(h.ids).toEqual([id]);
    expect(h.handovers).toHaveLength(1);
    const event = h.handovers[0] as PortMessageEvent;
    expect(event.data).toBe('improvedbroccoli-data-port');
    expect(event.source).toBe(h.win);
    expect(event.ports).toHaveLength(1);
    expect(openPorts).toHaveLength(1);
  });

  it("reaches SHIM_RECEIVE with the page's messages, in order", async () => {
    const h = install();
    h.fake().connect();
    const port = openPorts[0] as PortLike;
    port.postMessage({ type: 'settings-load', id: 1 });
    port.postMessage({ type: 'search', id: 2, text: 'x' } as never);
    await tick();
    expect(h.received).toEqual([
      { type: 'settings-load', id: 1 },
      { type: 'search', id: 2, text: 'x' },
    ]);
    expect(h.log).toEqual(['connected', 'receive', 'receive']);
  });

  it("deliver() reaches the page's end in order", async () => {
    const h = install();
    const id = h.fake().connect();
    h.fake().deliver([{ type: 'feed', n: 1 }, { type: 'feed', n: 2 }], id);
    h.fake().deliver([{ type: 'feed', n: 3 }], id);
    await tick();
    expect(h.pageGot).toEqual([
      { type: 'feed', n: 1 },
      { type: 'feed', n: 2 },
      { type: 'feed', n: 3 },
    ]);
  });

  it('deliver() before any connect does nothing and does not throw', () => {
    const h = install();
    expect(() => h.fake().deliver([{ type: 'feed' }], 'none')).not.toThrow();
  });

  it('connect() gives every port a different id, within the document and from another document', () => {
    const a = install();
    const ids = [a.fake().connect(), a.fake().connect(), a.fake().connect()];
    const b = install();
    ids.push(b.fake().connect());
    expect(new Set(ids).size).toBe(4);
  });

  it("deliver() drops a batch for an earlier port's id and for an unknown one, and keeps the current port's", async () => {
    const h = install();
    const first = h.fake().connect();
    const second = h.fake().connect();
    h.fake().deliver([{ type: 'feed', n: 1 }], first);
    h.fake().deliver([{ type: 'feed', n: 2 }], 'nonsense');
    h.fake().deliver([{ type: 'feed', n: 3 }], second);
    await tick();
    expect(h.pageGot).toEqual([{ type: 'feed', n: 3 }]);
  });

  it('connect() again closes the old core-side port: later deliveries and posts go to the new one only', async () => {
    const h = install();
    const first = h.fake().connect();
    const oldPort = openPorts[0] as PortLike;
    const second = h.fake().connect();
    expect(second).not.toBe(first);
    expect(h.ids).toEqual([first, second]);
    expect(h.log).toEqual(['connected', 'connected']);
    expect(openPorts).toHaveLength(2);
    h.fake().deliver([{ type: 'feed', n: 1 }], second);
    oldPort.postMessage({ type: 'settings-load', id: 7 });
    (openPorts[1] as PortLike).postMessage({ type: 'settings-load', id: 8 });
    await tick();
    expect(h.pageGot).toEqual([{ type: 'feed', n: 1 }]);
    expect(h.received).toEqual([{ type: 'settings-load', id: 8 }]);
  });

  it('with connect true, connects once at load', () => {
    const h = install({ connect: true });
    expect(h.handovers).toEqual([]);
    expect(h.loadListeners).toHaveLength(1);
    h.loadListeners[0]?.();
    expect(h.handovers).toHaveLength(1);
    expect(h.log).toEqual(['connected']);
  });

  it('with connect true and the document already loaded, connects at once', () => {
    const h = install({ connect: true }, 'complete');
    expect(h.handovers).toHaveLength(1);
    expect(h.loadListeners).toEqual([]);
  });

  it('with connect true and the document interactive (parsed, not loaded), still waits for load', () => {
    const h = install({ connect: true }, 'interactive');
    expect(h.handovers).toEqual([]);
    expect(h.loadListeners).toHaveLength(1);
  });

  it('tolerates missing bindings', () => {
    const h = install();
    delete h.win[SHIM_CONNECTED];
    delete h.win[SHIM_RECEIVE];
    expect(() => h.fake().connect()).not.toThrow();
    expect(h.handovers).toHaveLength(1);
  });

  it('idle() resolves with nothing in flight, and error() is null', async () => {
    const h = install();
    await expect(h.fake().idle()).resolves.toBeUndefined();
    expect(h.fake().error()).toBeNull();
  });

  it('idle() waits for a binding call that is still in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = install({}, 'loading', { receive: () => gate });
    h.fake().connect();
    (openPorts[0] as PortLike).postMessage({ type: 'settings-load', id: 1 });
    await tick();
    let done = false;
    const idle = h.fake()
      .idle()
      .then(() => {
        done = true;
      });
    await tick(40);
    expect(done).toBe(false);
    release();
    await idle;
    expect(done).toBe(true);
    expect(h.received).toHaveLength(1);
  });

  it('idle() waits for the call the page makes in reply to what it was just delivered', async () => {
    const h = install();
    const id = h.fake().connect();
    // The page answers each delivered message with one of its own.
    const port = openPorts[0] as PortLike;
    port.onmessage = () => port.postMessage({ type: 'settings-load', id: 5 });
    h.fake().deliver([{ type: 'feed' }], id);
    await h.fake().idle();
    expect(h.received).toEqual([{ type: 'settings-load', id: 5 }]);
  });

  it('error() keeps the first binding failure that is not the page going away', async () => {
    let n = 0;
    const h = install({}, 'loading', {
      receive: () => {
        n++;
        if (n === 1) return Promise.reject(new Error('Target page, context or browser has been closed'));
        if (n === 2) return Promise.reject(new Error('boom'));
        return Promise.reject(new Error('second'));
      },
    });
    h.fake().connect();
    const port = openPorts[0] as PortLike;
    for (const id of [1, 2, 3]) port.postMessage({ type: 'settings-load', id });
    await tick();
    await h.fake().idle();
    expect(h.fake().error()).toBe('boom');
  });

  it('error() keeps a binding call that threw at once', () => {
    const h = install({}, 'loading', {
      connected: () => {
        throw new Error('thrown');
      },
    });
    h.fake().connect();
    expect(h.fake().error()).toBe('thrown');
  });
});

describe('installFakePreload as Playwright serializes it', () => {
  const source = installFakePreload.toString();
  const quoted = (name: string): RegExp => new RegExp(`["']${name}["']`);

  it("repeats the binding names as literals, equal to the module's constants", () => {
    expect(source).toMatch(quoted(SHIM_RECEIVE));
    expect(source).toMatch(quoted(SHIM_CONNECTED));
  });

  it('refers to neither constant by name', () => {
    expect(source).not.toMatch(/\bSHIM_(RECEIVE|CONNECTED)\b/);
  });

  it('runs from its own source alone, with no module scope: every action, setter and the calls list work on the rebuilt shim', async () => {
    const h = install();
    // Rebuilt from the text alone, as the browser gets it: any name from outside the body would throw here.
    const rebuilt = new Function(`return (${source})`)() as (c: ShimConfig) => void;
    delete h.win.improvedbroccoli;
    rebuilt({ environment: 'production', synthetic: false, coreState: 'ready', connect: false, ...NO_OPT_IN });
    expect(readBridge(h.win)).not.toBeNull();
    // The opt-in APIs, too, are made from the rebuilt source alone.
    delete h.win.improvedbroccoli;
    const next: KeyStatus = { ...KEYS, capability: 'read-only' };
    const latched = { ...KILL, latched: true };
    rebuilt({
      environment: 'production',
      synthetic: false,
      coreState: 'ready',
      connect: false,
      ...NO_OPT_IN,
      capsLift: { liftedUntil: null },
      keys: KEYS,
      keysOutcome: { ok: true, status: next },
      killSwitch: KILL,
      pressState: latched,
      rearmOutcome: 'rearmed',
      rearmState: KILL,
      tradingLock: { locked: false, saving: false },
      pause: 'none',
      productionOrders: { on: false, saving: false },
    });
    const bridge = h.win.improvedbroccoli as {
      core: import('@improvedbroccoli/protocol').CoreApi;
      keys: KeysApi;
      killSwitch: import('@improvedbroccoli/protocol').KillSwitchApi;
      quit: import('@improvedbroccoli/protocol').QuitApi;
    };
    expect(Object.keys(bridge).sort()).toEqual(['capsLift', 'core', 'keys', 'killSwitch', 'pause', 'productionOrders', 'quit', 'tradingLock']);
    const fake = h.win.__improvedbroccoliFake as ShimControl;
    const keysHeard: string[] = [];
    bridge.keys.onChange((s) => keysHeard.push(s.capability));
    await bridge.keys.bootstrap('x');
    await bridge.keys.remove();
    await bridge.keys.openAttestationPage();
    expect(keysHeard).toEqual(['read-only', 'read-only']);
    const stateHeard: boolean[] = [];
    bridge.killSwitch.onState((s) => stateHeard.push(s.latched));
    await expect(bridge.killSwitch.press()).resolves.toBe(true);
    await expect(bridge.killSwitch.rearm()).resolves.toBe('rearmed');
    expect(stateHeard).toEqual([true, false]);
    bridge.quit.flushed();
    bridge.quit.request();
    fake.setCoreState('restarting');
    fake.setCapsLift({ liftedUntil: 3 });
    fake.setKeys(KEYS);
    fake.setKillSwitch(latched);
    fake.setTradingLock({ locked: true, saving: false });
    fake.setPause('exchange');
    fake.setProductionOrders({ on: true, saving: false });
    await expect(bridge.keys.status()).resolves.toEqual(KEYS);
    await expect(bridge.killSwitch.state()).resolves.toEqual(latched);
    expect(fake.calls()).toEqual([
      'keys.bootstrap',
      'keys.remove',
      'keys.openAttestationPage',
      'killSwitch.press',
      'killSwitch.rearm',
      'quit.flushed',
      'quit.request',
    ]);
    // An unconfigured setter throws on the rebuilt shim as well.
    delete h.win.improvedbroccoli;
    rebuilt({ environment: 'production', synthetic: false, coreState: 'ready', connect: false, ...NO_OPT_IN });
    expect(() => (h.win.__improvedbroccoliFake as ShimControl).setKeys(KEYS)).toThrow(/setKeys/);
    expect((h.win.__improvedbroccoliFake as ShimControl).calls()).toEqual([]);
  });
});
