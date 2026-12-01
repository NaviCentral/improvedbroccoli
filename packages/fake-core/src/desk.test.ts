import { afterEach, describe, expect, it } from 'vitest';
import type { Page } from '@playwright/test';
import type { CoreToUi, KeyStatus, KillSwitchState } from '@improvedbroccoli/protocol';
import { startFakeDesk, type FakeDesk, type FakeDeskOptions } from './desk';
import { installFakePreload, SHIM_CONNECTED, SHIM_KILL_SWITCH, SHIM_RECEIVE, type ShimConfig } from './page-shim';

type Binding = (source: unknown, ...args: never[]) => unknown;

const CLOSED = 'Target page, context or browser has been closed';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A stand-in for Playwright's Page with the five members the desk uses. `evaluate` runs the function in this process, where `window`
 * is a stub of the shim (`ShimControl`) that records what the desk delivers.
 */
class StubPage {
  bindings = new Map<string, Binding>();
  initScripts: Array<{ script: unknown; arg: unknown }> = [];
  closeListeners: Array<() => void> = [];
  /** Batches the page took, and batches it dropped as another port's. */
  delivered: Array<{ id: string; messages: CoreToUi[] }> = [];
  dropped: Array<{ id: string; messages: CoreToUi[] }> = [];
  evaluates = 0;
  currentId: string | null = null;
  counter = 0;
  /** False: the page's connect() doesn't call the CONNECTED binding (as if the binding never arrived). */
  reportConnect = true;
  /** Wait this long, then call the CONNECTED binding (a binding call that arrives after the evaluate returned). */
  reportDelayMs = 0;
  /** While set, every evaluate waits for it before running. */
  gate: Promise<void> | null = null;
  /** The next evaluate fails with this. */
  failNext: Error | null = null;
  closed = false;
  /** What the page's `idle()` waits for. */
  idleWork: Promise<void> = Promise.resolve();
  shimError: string | null = null;
  /** The setter calls the desk made on the shim's control, in order. */
  setterCalls: Array<[string, unknown]> = [];
  /** What the shim's calls() answers. */
  bridgeLog: string[] = [];

  constructor() {
    (globalThis as Record<string, unknown>).window = {
      __improvedbroccoliFake: {
        connect: () => this.pageConnect(),
        deliver: (messages: CoreToUi[], id: string) => {
          (id === this.currentId ? this.delivered : this.dropped).push({ id, messages });
        },
        idle: () => this.idleWork,
        error: () => this.shimError,
        setCoreState: () => undefined,
        setCapsLift: () => undefined,
        setKeys: (s: unknown) => this.setterCalls.push(['setKeys', s]),
        setKillSwitch: (s: unknown) => this.setterCalls.push(['setKillSwitch', s]),
        endCapsLift: () => this.setterCalls.push(['endCapsLift', undefined]),
        setTradingLock: (s: unknown) => this.setterCalls.push(['setTradingLock', s]),
        setPause: (s: unknown) => this.setterCalls.push(['setPause', s]),
        calls: () => [...this.bridgeLog],
      },
    };
  }

  /** What the page's shim does on connect(): a new id, then the binding. */
  pageConnect(): string {
    const id = `port-${++this.counter}`;
    this.currentId = id;
    if (this.reportConnect) {
      const report = (): void => {
        void this.bindings.get(SHIM_CONNECTED)?.({}, id as never);
      };
      if (this.reportDelayMs > 0) setTimeout(report, this.reportDelayMs);
      else report();
    }
    return id;
  }

  /** What the page's shim does when the page sends the core a message. */
  pageSends(data: unknown): void {
    void this.bindings.get(SHIM_RECEIVE)?.({}, data as never);
  }

  exposeBinding(name: string, fn: Binding): Promise<void> {
    this.bindings.set(name, fn);
    return Promise.resolve();
  }

  addInitScript(script: unknown, arg: unknown): Promise<void> {
    this.initScripts.push({ script, arg });
    return Promise.resolve();
  }

  on(event: string, listener: () => void): this {
    if (event === 'close') this.closeListeners.push(listener);
    return this;
  }

  async evaluate(fn: (arg: unknown) => unknown, arg?: unknown): Promise<unknown> {
    this.evaluates++;
    if (this.gate) await this.gate;
    if (this.closed) throw new Error(CLOSED);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    // Rebuilt from its source, as Playwright serializes it into the page: a function that leans on anything in desk.ts's module
    // scope fails here as it would in Chromium.
    const rebuilt = new Function(`return (${fn.toString()});`)() as (arg: unknown) => unknown;
    return rebuilt(arg);
  }

  closePage(): void {
    this.closed = true;
    for (const l of this.closeListeners) l();
  }

  asPage(): Page {
    return this as unknown as Page;
  }
}

let page: StubPage;
let desk: FakeDesk | null = null;

async function start(options: FakeDeskOptions = {}): Promise<FakeDesk> {
  page = new StubPage();
  desk = await startFakeDesk(page.asPage(), options);
  return desk;
}

const feedStates = (batches: Array<{ messages: CoreToUi[] }>): string[] =>
  batches.flatMap((b) => b.messages.map((m) => (m.type === 'feed' ? m.state : m.type)));

afterEach(async () => {
  if (desk) await desk.close().catch(() => undefined);
  desk = null;
  delete (globalThis as Record<string, unknown>).window;
});

describe('startFakeDesk', () => {
  it('exposes the three bindings and adds the shim with the config, defaults production / not synthetic / ready / connect / no caps lift', async () => {
    await start();
    expect([...page.bindings.keys()].sort()).toEqual([SHIM_CONNECTED, SHIM_KILL_SWITCH, SHIM_RECEIVE].sort());
    expect(page.initScripts).toHaveLength(1);
    expect(page.initScripts[0]?.script).toBe(installFakePreload);
    expect(page.initScripts[0]?.arg).toEqual({
      environment: 'production',
      synthetic: false,
      coreState: 'ready',
      connect: true,
      capsLift: null,
      keys: null,
      keysOutcome: null,
      killSwitch: null,
      killSwitchPress: true,
      tradingLock: null,
      pause: null,
      orderGroups: null,
    } satisfies ShimConfig);
  });

  it("passes its options to the shim as given, 'unknown' included, and keeps the press's own (steps, hold, groups) on the desk", async () => {
    const keys = { capability: 'trading' } as unknown as KeyStatus;
    const given = {
      ...{ synthetic: true, coreState: 'restarting', connect: false, capsLift: { liftedUntil: 7 }, keys, keysOutcome: { ok: false, message: 'no' } },
      ...{ killSwitch: 'unknown', killSwitchPress: false, tradingLock: { locked: true, saving: false }, pause: 'unknown' },
    } satisfies FakeDeskOptions;
    await start({ ...given, killSwitchStepMs: 7, killSwitchHoldAt: 'cancels', killSwitchGroups: 2 });
    expect(page.initScripts[0]?.arg).toEqual({ environment: 'production', orderGroups: null, ...given });
  });

  it("each opt-in setter evaluates the shim's setter with its argument, and bridgeCalls() answers the shim's calls()", async () => {
    const d = await start();
    const keys = { capability: 'public' } as unknown as KeyStatus;
    const killSwitch: KillSwitchState = { stopping: false };
    await d.setKeys(keys);
    await d.setKillSwitch(killSwitch);
    await d.setTradingLock({ locked: true, saving: false });
    await d.setPause('exchange');
    await d.setKeys(null);
    await d.setKillSwitch(null);
    await d.setTradingLock(null);
    await d.setPause(null);
    expect(page.setterCalls).toEqual([
      ['setKeys', keys],
      ['setKillSwitch', killSwitch],
      ['setTradingLock', { locked: true, saving: false }],
      ['setPause', 'exchange'],
      ['setKeys', null],
      ['setKillSwitch', null],
      ['setTradingLock', null],
      ['setPause', null],
    ]);
    await expect(d.bridgeCalls()).resolves.toEqual([]);
    page.bridgeLog = ['killSwitch.press', 'keys.bootstrap'];
    await expect(d.bridgeCalls()).resolves.toEqual(['killSwitch.press', 'keys.bootstrap']);
  });

  it('a setter for an API the shim lacks rejects with the shim\'s error', async () => {
    const d = await start();
    page.failNext = new Error('page.evaluate: setPause: that API is not configured in the fake core\'s shim');
    await expect(d.setPause('none')).rejects.toThrow(/not configured/);
  });

  it('delivers nothing until the page has reported a port, then the reset feed and the core pushes in order', async () => {
    const d = await start();
    d.core.setFeed('connecting');
    await d.flush();
    expect(page.delivered).toEqual([]);
    await d.connect();
    d.core.setFeed('live');
    d.core.setFeed('reconnecting');
    await d.flush();
    expect(feedStates(page.delivered)).toEqual(['connecting', 'live', 'reconnecting']);
    expect(page.delivered.every((b) => b.id === 'port-1')).toBe(true);
  });

  it('drops what was sent for an earlier port: a batch still waiting when the page connects again never lands on the new port', async () => {
    const d = await start();
    await d.connect();
    let release: () => void = () => {};
    page.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    d.core.setFeed('reconnecting'); // queued for port-1; its delivery is held by the gate
    await sleep(5);
    page.pageConnect(); // the page connects again (a reload, or the core restarted): port-2, the core is reset, a feed for port-2 is queued
    page.gate = null;
    release();
    await d.flush();
    // port-1's batch ran after the page's current id changed: the page dropped it. port-2 got only the reset's feed (the state as of the reset).
    expect(page.dropped.map((b) => b.id)).toEqual(['port-1']);
    expect(feedStates(page.dropped)).toEqual(['reconnecting']);
    expect(page.delivered.map((b) => b.id)).toEqual(['port-1', 'port-2']);
    expect(feedStates([page.delivered[1] as { messages: CoreToUi[] }])).toEqual(['reconnecting']);
  });

  it("tags the reset's feed with the new port even when an old port's messages are still queued", async () => {
    const d = await start();
    await d.connect();
    d.core.setFeed('stopped'); // port-1
    page.pageConnect(); // port-2 is told to Node at once
    await d.flush();
    expect(page.delivered.at(-1)?.id).toBe('port-2');
    expect(page.dropped.every((b) => b.id === 'port-1')).toBe(true);
    expect(page.delivered.filter((b) => b.id === 'port-2').flatMap((b) => feedStates([b]))).toEqual(['stopped']);
  });

  it('connect() resolves when the page reports its own id, even if the binding call arrives after the evaluate returned', async () => {
    const d = await start();
    page.reportDelayMs = 20;
    await d.connect();
    expect(page.delivered.map((b) => b.id)).toEqual(['port-1']);
  });

  it('connect() throws when the page never reports its port', async () => {
    const d = await start({ connectTimeoutMs: 30 });
    page.reportConnect = false;
    await expect(d.connect()).rejects.toThrow(/did not report its new port port-1 within 30 ms/);
  });

  it("connect() isn't satisfied by an earlier port's report: it waits for its own id", async () => {
    const d = await start({ connectTimeoutMs: 40 });
    await d.connect(); // port-1 reported
    page.reportConnect = false;
    await expect(d.connect()).rejects.toThrow(/port-2/);
  });

  it('flush() waits for the page-to-core messages in flight, and delivers the core replies to them', async () => {
    const d = await start();
    await d.connect();
    // The page's call of the binding is still on its way when flush() starts.
    page.idleWork = (async () => {
      await sleep(30);
      page.pageSends({ type: 'settings-load', id: 1 });
    })();
    await d.flush();
    expect(d.core.received).toEqual([{ type: 'settings-load', id: 1 }]);
    expect(page.delivered.flatMap((b) => b.messages).map((m) => m.type)).toContain('settings');
  });

  it('a finding of the page that is not the page going away: flush() resolves, and close() throws it once', async () => {
    const d = await start();
    await d.connect();
    page.shimError = 'binding failed';
    await d.flush();
    await expect(d.close()).rejects.toThrow('binding failed');
    await expect(d.close()).resolves.toBeUndefined();
  });

  it('close() throws the first delivery error that was not the page closing, once', async () => {
    const d = await start();
    await d.connect();
    page.failNext = new Error('boom');
    d.core.setFeed('stopped');
    await d.flush();
    page.failNext = new Error('second');
    d.core.setFeed('live');
    await d.flush();
    await expect(d.close()).rejects.toThrow('boom');
    await expect(d.close()).resolves.toBeUndefined();
  });

  it("close() throws the first fault the fake core caught, named as the fake core's, once", async () => {
    const d = await start();
    await d.connect();
    (d.core as unknown as { handle: () => void }).handle = () => {
      throw new Error('core bug');
    };
    page.pageSends({ type: 'settings-load', id: 1 });
    page.pageSends({ type: 'settings-load', id: 2 });
    await d.flush();
    expect(d.core.faults).toHaveLength(2);
    await expect(d.close()).rejects.toThrow("the fake core's fault: core bug");
    await expect(d.close()).resolves.toBeUndefined();
  });

  it('close() names both a delivery error and a fault of the fake core, the earlier first', async () => {
    const d = await start();
    await d.connect();
    page.failNext = new Error('boom');
    d.core.setFeed('stopped');
    await d.flush();
    (d.core as unknown as { handle: () => void }).handle = () => {
      throw new Error('core bug');
    };
    page.pageSends({ type: 'settings-load', id: 1 });
    await d.flush();
    await expect(d.close()).rejects.toThrow(/^boom; and then: the fake core's fault: core bug$/);
    await expect(d.close()).resolves.toBeUndefined();
  });

  it('close() stays quiet about a delivery that failed because the page was closing', async () => {
    const d = await start();
    await d.connect();
    page.failNext = new Error(CLOSED);
    d.core.setFeed('stopped');
    await d.flush();
    await expect(d.close()).resolves.toBeUndefined();
  });

  it('after the page closes, flush, connect and the setters resolve and nothing more is sent to it', async () => {
    const d = await start();
    await d.connect();
    page.closePage();
    const before = page.evaluates;
    d.core.setFeed('stopped');
    await expect(d.flush()).resolves.toBeUndefined();
    await expect(d.connect()).resolves.toBeUndefined();
    await expect(d.setCoreState('restarting')).resolves.toBeUndefined();
    await expect(d.setCapsLift({ liftedUntil: 1 })).resolves.toBeUndefined();
    await expect(d.setPause('none')).resolves.toBeUndefined();
    await expect(d.bridgeCalls()).resolves.toEqual([]);
    expect(page.evaluates).toBe(before);
    await expect(d.close()).resolves.toBeUndefined();
  });

  it('a page that closes under a call (not yet seen as closed) is not an error either', async () => {
    const d = await start();
    await d.connect();
    page.failNext = new Error(CLOSED);
    await expect(d.setCoreState('ready')).resolves.toBeUndefined();
    page.failNext = new Error(CLOSED);
    await expect(d.flush()).resolves.toBeUndefined();
    await expect(d.close()).resolves.toBeUndefined();
  });

  it("an error of another kind from a setter reaches the caller", async () => {
    const d = await start();
    await d.connect();
    page.failNext = new Error('page.evaluate: bad');
    await expect(d.setCapsLift({ liftedUntil: 2 })).rejects.toThrow('bad');
  });

  it('close() stops the core: later sends are not delivered', async () => {
    const d = await start();
    await d.connect();
    await d.close();
    const before = page.delivered.length;
    d.core.setFeed('stopped');
    await sleep(5);
    expect(page.delivered.length).toBe(before);
  });
});

describe('the kill switch, as main runs a press (decisions 41 and 43)', () => {
  const IDLE: KillSwitchState = { stopping: false, hotkey: 'registered' };
  const pressed = (waitingFor: string, cause = 'owner'): unknown => ['setKillSwitch', { ...IDLE, stopping: true, waitingFor, cause }];
  async function withOrder(options: FakeDeskOptions = {}): Promise<FakeDesk> {
    const d = await start({ killSwitch: IDLE, killSwitchStepMs: 5, now: () => 1_234_000, ...options });
    await d.connect();
    d.core.addMarket({ ticker: 'KXFAKE-KILL' });
    d.core.receive({ type: 'ticket-place', id: 1, intent: { ticker: 'KXFAKE-KILL', side: 'yes', action: 'buy', price: 4000, count: 100 } });
    return d;
  }

  it("the page's press ends the caps' lift, answers once stopping is set, walks its steps, sweeps and ends with done", async () => {
    const d = await withOrder();
    await page.bindings.get(SHIM_KILL_SWITCH)?.({});
    expect(page.setterCalls).toEqual([['endCapsLift', undefined], pressed('triggers')]);
    await d.releaseKillSwitch();
    const done = ['setKillSwitch', { ...IDLE, cause: 'owner', done: { atMs: 1_234_000, groupsReset: 3 } }];
    expect(page.setterCalls.slice(1)).toEqual([pressed('triggers'), pressed('cancels'), pressed('resets'), done]);
    expect([d.core.trading.stopping, d.core.trading.openOrders]).toEqual([false, []]);
  });

  it('a press held at a step stays there, the core stopping and its order resting, until released; release resolves once done is set', async () => {
    const d = await withOrder({ killSwitchHoldAt: 'cancels', killSwitchGroups: 2 });
    await d.pressKillSwitch();
    await sleep(40);
    expect([page.setterCalls.at(-1), d.core.trading.openOrders.length, d.core.trading.stopping]).toEqual([pressed('cancels'), 1, true]);
    await d.releaseKillSwitch();
    expect(page.setterCalls.at(-1)).toEqual(['setKillSwitch', { ...IDLE, cause: 'owner', done: { atMs: 1_234_000, groupsReset: 2 } }]);
  });

  it('an order group trip runs a press with cause trip, or while-closed; a press during a press starts over at the triggers', async () => {
    const d = await withOrder();
    d.holdKillSwitchAt('resets');
    await d.tripOrderGroup();
    await sleep(80);
    expect(page.setterCalls.at(-1)).toEqual(pressed('resets', 'trip'));
    await d.tripOrderGroup('while-closed');
    expect(page.setterCalls.at(-1)).toEqual(pressed('triggers', 'while-closed'));
  });
});
