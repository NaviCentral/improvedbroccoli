/**
 * The page's end of the fake core (KaDesk's decision 62): stands in for the preload when Playwright's Chromium loads the renderer's dev server.
 * It makes `window.improvedbroccoli` (the bridge the page reads, `ImprovedbroccoliBridge` in packages/protocol) and `window.__improvedbroccoliFake` (what the test's Node
 * side drives, `ShimControl` below), and hands the page a data port the way the real preload does (`window.postMessage('improvedbroccoli-data-port',
 * '*', [port])`), once the document has loaded, as the app does after did-finish-load.
 *
 * Every port has an id of its own (a per-document random and a counter). The shim passes it to the CONNECTED binding and `deliver` drops a
 * batch for any other id, so a message Node sent for an earlier port never lands on a later one.
 *
 * Runs in the page: `installFakePreload` is serialized by Playwright (`page.addInitScript(installFakePreload, config)`), so it uses nothing
 * outside its own body. Types only are imported.
 */
import type {
  CapsLiftApi,
  CapsLiftState,
  CoreApi,
  CoreState,
  Environment,
  ImprovedbroccoliBridge,
  KeysApi,
  KeysOutcome,
  KeyStatus,
  KillSwitchApi,
  KillSwitchState,
  LedgerExportApi,
  LedgerExportOutcome,
  LedgerExportRequest,
  OrderGroupStatus,
  OrderGroupStatusApi,
  PauseApi,
  PauseStatus,
  ProductionOrdersApi,
  ProductionOrdersState,
  QuitApi,
  RearmOutcome,
  RecordsFileApi,
  RecordsFileOutcome,
  TradingLockApi,
  TradingLockState,
} from '@improvedbroccoli/protocol';

export interface ShimConfig {
  environment: Environment;
  synthetic: boolean;
  coreState: CoreState;
  /** True: the shim hands the page a data port once, when the document has loaded. */
  connect: boolean;
  /** Not null: `window.improvedbroccoli.capsLift` exists, with this state to begin with. */
  capsLift: CapsLiftState | null;
  /**
   * Not null: `window.improvedbroccoli.keys` exists (status, onChange, onProgress, and the actions), with this status to begin with. 'unknown': the API
   * is there and `status()` answers null (as the real preload does when main didn't accept or isn't loaded yet) until `setKeys` sets a status.
   * The same goes for each of the four APIs below.
   */
  keys: KeyStatus | 'unknown' | null;
  /**
   * What `keys.bootstrap` and `remove` resolve; null: `{ ok: false, message: 'not in the fake core' }`. An
   * `{ ok: true, status }` outcome first sets the keys' status to `status` (listeners hear it), as the real service broadcasts it just before
   * the outcome returns.
   */
  keysOutcome: KeysOutcome | null;
  /** Not null: `window.improvedbroccoli.killSwitch` exists, with this state to begin with. */
  killSwitch: KillSwitchState | 'unknown' | null;
  /** What `killSwitch.press()` resolves. It changes no state unless `pressState` is set (or use `setKillSwitch`). */
  killSwitchPress: boolean;
  /** Not null: `press()` sets this kill-switch state (its listeners hear it) before it resolves, as a press main carries out would. */
  pressState: KillSwitchState | null;
  /** What `killSwitch.rearm()` resolves. It changes no state unless `rearmState` is set. */
  rearmOutcome: RearmOutcome | null;
  /** Not null: `rearm()` sets this kill-switch state (its listeners hear it) before it resolves `rearmOutcome`. */
  rearmState: KillSwitchState | null;
  /** Not null: `window.improvedbroccoli.tradingLock` exists, with this state to begin with. */
  tradingLock: TradingLockState | 'unknown' | null;
  /** Not null (and not undefined): `window.improvedbroccoli.orderGroups` exists, with this status to begin with (Kenning's decision 62). */
  orderGroups?: OrderGroupStatus | 'unknown' | null;
  /** Not null: `window.improvedbroccoli.pause` exists, with this status to begin with. */
  pause: PauseStatus | 'unknown' | null;
  /** Not null: `window.improvedbroccoli.productionOrders` exists, with this state to begin with. */
  productionOrders: ProductionOrdersState | 'unknown' | null;
  /** `window.improvedbroccoli.ledgerExport` (Kenning's decision 66): the folder `defaults()` gives, the folder `chooseFolder` picks (null: cancelled), and the file names that already exist there. Absent or null: no `ledgerExport` on the bridge. */
  ledgerExport?: { folder: string; chosen?: string | null; existing?: string[] } | null;
  /** `window.improvedbroccoli.recordsFile` (the records phase's step 4): what `open()` answers (null: the dialog was cancelled). Absent or null: no `recordsFile` on the bridge. */
  recordsFile?: { outcome: RecordsFileOutcome | null } | null;
}

/**
 * One call the page made on the fake `ledgerExport` bridge, read from `window.__improvedbroccoliLedgerExportCalls` (the desk's `ledgerExportCalls()`): `write`
 * carries its request without the rows, and the rows' count; a Form 8949 request carries `form8949: { csvLength, sheetRows }` in place of the
 * file's text and sheet.
 */
export type LedgerExportCall =
  | { name: 'defaults' }
  | { name: 'chooseFolder'; from: string }
  | { name: 'write'; request: Omit<LedgerExportRequest, 'rows' | 'form8949'> & { form8949?: { csvLength: number; sheetRows: number } }; rowCount: number }
  | { name: 'showInFolder'; path: string };

/** `window.__improvedbroccoliFake`: what the test's Node side calls through `page.evaluate`. */
export interface ShimControl {
  /** Closes the current port, tells the CONNECTED binding the new port's id, hands the page the new port, and returns that id. */
  connect(): string;
  /** Posts the messages to the current port; a batch for any other port id (an earlier one) is dropped. */
  deliver(messages: unknown[], id: string): void;
  /**
   * Resolves when every binding call the shim made has settled (the Node side handled it) and a further two turns of the page's event loop
   * brought no new call (a page's reaction to a message, one hop away, has been sent). It doesn't wait for rendering, animation frames or
   * the page's own timers.
   */
  idle(): Promise<void>;
  /** The first error a binding call failed with that wasn't the page or the desk going away; null when none. */
  error(): string | null;
  setCoreState(s: CoreState): void;
  setCapsLift(s: CapsLiftState): void;
  /**
   * Each of the next five throws when its API was not configured (a mistake in the test); every listener hears each set, each in its own
   * try/catch (one listener's throw stops no other and not the setter). null: back to unknown (`state()` answers null; no listener is called,
   * as the real preload's onState never sends null).
   */
  setKeys(s: KeyStatus | null): void;
  setKillSwitch(s: KillSwitchState | null): void;
  setTradingLock(s: TradingLockState | null): void;
  setPause(s: PauseStatus | null): void;
  setOrderGroups(s: OrderGroupStatus | null): void;
  setProductionOrders(s: ProductionOrdersState | null): void;
  /**
   * Every bridge action the page invoked, in order, by name: 'keys.bootstrap', 'keys.remove', 'keys.openAttestationPage',
   * 'killSwitch.press', 'killSwitch.rearm', 'tradingLock.lock', 'tradingLock.unlock', 'productionOrders.turnOn', 'productionOrders.turnOff',
   * 'capsLift.lift', 'capsLift.restore', 'quit.flushed', 'quit.request'. Arguments are never recorded (a key ID never is).
   * The six setting calls (Kenning's decision 55) change the fake state as main would: lock and unlock flip the lock, turnOn and turnOff answer
   * 'on' and 'off', lift lifts for 24 hours ('refused' while the fake kill switch is latched) and restore restores.
   */
  calls(): string[];
  /** The next call of this name (one of the six above) fails once, as main's refusal: false, 'not-saved' or 'refused', and no change. */
  failNext(name: string): void;
}

/** The binding the desk exposes: `(data) => void`, one message from the page. */
export const SHIM_RECEIVE = '__improvedbroccoliFakeCoreReceive';
/** The binding called when the shim made a new port, before handing it over: `(id: string) => void`. */
export const SHIM_CONNECTED = '__improvedbroccoliFakeCoreConnected';

/**
 * Installs `window.improvedbroccoli` and `window.__improvedbroccoliFake`. The two binding names are repeated as literals inside (a test checks that they match
 * SHIM_RECEIVE and SHIM_CONNECTED).
 */
export function installFakePreload(config: ShimConfig): void {
  const w = window as unknown as Record<string, unknown>;
  let coreState: CoreState = config.coreState;
  let capsLift: CapsLiftState | null = config.capsLift;
  const stateListeners = new Set<(s: CoreState) => void>();
  const capsListeners = new Set<(s: CapsLiftState) => void>();
  // The opt-in APIs' states and listeners: a hub holds one value (null: unknown) and tells every listener of each set, as the preload's
  // onState does. A listener registered twice is called twice; each call is guarded, so one listener's throw stops no other and not the
  // setter. State and listeners get copies, as IPC hands out fresh ones.
  const makeHub = <T,>(first: T | 'unknown') => {
    let value: T | null = first === 'unknown' ? null : structuredClone(first);
    let listeners: Array<{ fn: (v: T) => void }> = [];
    return {
      get: (): T | null => (value === null ? null : structuredClone(value)),
      on: (listener: (v: T) => void): (() => void) => {
        const entry = { fn: listener };
        listeners.push(entry);
        return () => {
          listeners = listeners.filter((e) => e !== entry);
        };
      },
      set: (v: T | null): void => {
        value = v === null ? null : structuredClone(v);
        if (v === null) return;
        for (const e of [...listeners]) {
          try {
            e.fn(structuredClone(v));
          } catch {
            // A listener's failure is its own.
          }
        }
      },
    };
  };
  const bridgeCalls: string[] = [];
  const record = (name: string): void => {
    bridgeCalls.push(name);
  };
  // The calls a test made fail once (`failNext`): the next call of that name answers as main's refusal and changes nothing.
  const failing = new Set<string>();
  const fails = (name: string): boolean => failing.delete(name);
  // The core's end of the current data channel, and its id.
  let corePort: MessagePort | null = null;
  let currentId: string | null = null;
  let counter = 0;
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);

  // The binding calls in flight, and how many were made, for idle().
  const pending = new Set<Promise<void>>();
  let calls = 0;
  let firstError: string | null = null;
  const goingAway = /closed|context was destroyed|detached|navigat/i;

  const callBinding = (name: string, ...args: unknown[]): void => {
    try {
      const fn = w[name];
      if (typeof fn !== 'function') return;
      calls++;
      const result = (fn as (...a: unknown[]) => unknown)(...args);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        const p: Promise<void> = Promise.resolve(result)
          .then(
            () => undefined,
            (e: unknown) => {
              const text = e instanceof Error ? e.message : String(e);
              if (firstError === null && !goingAway.test(text)) firstError = text;
            },
          )
          .then(() => {
            pending.delete(p);
          });
        pending.add(p);
      }
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (firstError === null && !goingAway.test(text)) firstError = text;
    }
  };

  const connect = (): string => {
    if (corePort) {
      corePort.onmessage = null;
      try {
        corePort.close();
      } catch {
        // Already closed.
      }
      corePort = null;
    }
    const id = `${random}-${++counter}`;
    currentId = id;
    callBinding('__improvedbroccoliFakeCoreConnected', id);
    const channel = new MessageChannel();
    const mine = channel.port2;
    mine.onmessage = (event: MessageEvent) => callBinding('__improvedbroccoliFakeCoreReceive', event.data);
    corePort = mine;
    window.postMessage('improvedbroccoli-data-port', '*', [channel.port1]);
    return id;
  };

  const coreApi: CoreApi = {
    environment: config.environment,
    synthetic: config.synthetic,
    state: (): Promise<CoreState> => Promise.resolve(coreState),
    onState: (listener: (s: CoreState) => void): (() => void) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };

  // The real preload always exposes quit. Main's quit-pending never comes in the fake core, so a listener is accepted and never called.
  const quitApi: QuitApi = {
    onPending: (): (() => void) => () => undefined,
    flushed: (): void => {
      record('quit.flushed');
    },
    request: (): void => {
      record('quit.request');
    },
  };
  const bridge: ImprovedbroccoliBridge = { core: coreApi, quit: quitApi };
  if (config.capsLift !== null) {
    const capsLiftApi: CapsLiftApi = {
      state: (): Promise<CapsLiftState | null> => Promise.resolve(capsLift),
      onState: (listener: (s: CapsLiftState) => void): (() => void) => {
        capsListeners.add(listener);
        return () => {
          capsListeners.delete(listener);
        };
      },
      lift: () => {
        record('capsLift.lift');
        // Refused unless the kill switch is known clear, as main refuses a latched or unknown latch (a literal: this function runs in the page, so it can't use CAPS_LIFT_MS).
        if (fails('capsLift.lift') || killSwitchHub?.get()?.latched !== false) return Promise.resolve('refused' as const);
        control.setCapsLift({ liftedUntil: Date.now() + 24 * 60 * 60 * 1000 });
        return Promise.resolve('lifted' as const);
      },
      restore: () => {
        record('capsLift.restore');
        if (fails('capsLift.restore')) return Promise.resolve(false);
        control.setCapsLift({ liftedUntil: null });
        return Promise.resolve(true);
      },
    };
    bridge.capsLift = capsLiftApi;
  }
  // Each opt-in API below is made only when its config is not null; its hub is null otherwise, and its setter throws.
  const keysHub = config.keys !== null ? makeHub<KeyStatus>(config.keys) : null;
  if (keysHub !== null) {
    const outcome = (): Promise<KeysOutcome> => {
      const o: KeysOutcome = config.keysOutcome ?? { ok: false as const, message: 'not in the fake core' };
      // The service broadcasts the new status just before an ok outcome returns.
      if (o.ok) keysHub.set(o.status);
      return Promise.resolve(structuredClone(o));
    };
    const keysApi: KeysApi = {
      status: (): Promise<KeyStatus | null> => Promise.resolve(keysHub.get()),
      bootstrap: () => {
        record('keys.bootstrap');
        return outcome();
      },
      remove: () => {
        record('keys.remove');
        return outcome();
      },
      openAttestationPage: () => {
        record('keys.openAttestationPage');
        return Promise.resolve();
      },
      onChange: (listener: (s: KeyStatus) => void): (() => void) => keysHub.on(listener),
      // The fake core never makes progress phrases: a listener is accepted and never called.
      onProgress: (): (() => void) => () => undefined,
    };
    bridge.keys = keysApi;
  }
  const killSwitchHub = config.killSwitch !== null ? makeHub<KillSwitchState>(config.killSwitch) : null;
  if (killSwitchHub !== null) {
    const killSwitchApi: KillSwitchApi = {
      state: (): Promise<KillSwitchState | null> => Promise.resolve(killSwitchHub.get()),
      onState: (listener: (s: KillSwitchState) => void): (() => void) => killSwitchHub.on(listener),
      press: () => {
        record('killSwitch.press');
        if (config.pressState !== null) killSwitchHub.set(config.pressState);
        return Promise.resolve(config.killSwitchPress);
      },
      rearm: () => {
        record('killSwitch.rearm');
        if (config.rearmState !== null) killSwitchHub.set(config.rearmState);
        return Promise.resolve(config.rearmOutcome);
      },
    };
    bridge.killSwitch = killSwitchApi;
  }
  const tradingLockHub = config.tradingLock !== null ? makeHub<TradingLockState>(config.tradingLock) : null;
  if (tradingLockHub !== null) {
    const tradingLockApi: TradingLockApi = {
      state: (): Promise<TradingLockState | null> => Promise.resolve(tradingLockHub.get()),
      onState: (listener: (s: TradingLockState) => void): (() => void) => tradingLockHub.on(listener),
      lock: () => {
        record('tradingLock.lock');
        if (fails('tradingLock.lock')) return Promise.resolve(false);
        tradingLockHub.set({ locked: true, saving: false });
        return Promise.resolve(true);
      },
      unlock: () => {
        record('tradingLock.unlock');
        if (fails('tradingLock.unlock')) return Promise.resolve(false);
        tradingLockHub.set({ locked: false, saving: false });
        return Promise.resolve(true);
      },
    };
    bridge.tradingLock = tradingLockApi;
  }
  const pauseHub = config.pause !== null ? makeHub<PauseStatus>(config.pause) : null;
  if (pauseHub !== null) {
    const pauseApi: PauseApi = {
      state: (): Promise<PauseStatus | null> => Promise.resolve(pauseHub.get()),
      onState: (listener: (s: PauseStatus) => void): (() => void) => pauseHub.on(listener),
    };
    bridge.pause = pauseApi;
  }
  const orderGroupsHub = config.orderGroups != null ? makeHub<OrderGroupStatus>(config.orderGroups) : null;
  if (orderGroupsHub !== null) {
    const orderGroupsApi: OrderGroupStatusApi = {
      state: (): Promise<OrderGroupStatus | null> => Promise.resolve(orderGroupsHub.get()),
      onState: (listener: (s: OrderGroupStatus) => void): (() => void) => orderGroupsHub.on(listener),
    };
    bridge.orderGroups = orderGroupsApi;
  }
  const productionOrdersHub = config.productionOrders !== null ? makeHub<ProductionOrdersState>(config.productionOrders) : null;
  if (productionOrdersHub !== null) {
    const productionOrdersApi: ProductionOrdersApi = {
      state: (): Promise<ProductionOrdersState | null> => Promise.resolve(productionOrdersHub.get()),
      onState: (listener: (s: ProductionOrdersState) => void): (() => void) => productionOrdersHub.on(listener),
      turnOn: () => {
        record('productionOrders.turnOn');
        if (fails('productionOrders.turnOn')) return Promise.resolve('not-saved' as const);
        productionOrdersHub.set({ on: true, saving: false });
        return Promise.resolve('on' as const);
      },
      turnOff: () => {
        record('productionOrders.turnOff');
        if (fails('productionOrders.turnOff')) return Promise.resolve('not-saved' as const);
        productionOrdersHub.set({ on: false, saving: false });
        return Promise.resolve('off' as const);
      },
    };
    bridge.productionOrders = productionOrdersApi;
  }
  // The ledger export's bridge (Kenning's decision 66), made only when configured. Its calls are listed on `window.__improvedbroccoliLedgerExportCalls` (not on the
  // control: the rows never get recorded, only their count) and their names go in `calls()` as well.
  const exportConfig = config.ledgerExport ?? null;
  if (exportConfig !== null) {
    const exportCalls: LedgerExportCall[] = [];
    w.__improvedbroccoliLedgerExportCalls = exportCalls;
    const existing = new Set<string>(exportConfig.existing ?? []);
    const ledgerExportApi: LedgerExportApi = {
      defaults: () => {
        record('ledgerExport.defaults');
        exportCalls.push({ name: 'defaults' });
        return Promise.resolve({ folder: exportConfig.folder });
      },
      chooseFolder: (from: string) => {
        record('ledgerExport.chooseFolder');
        exportCalls.push({ name: 'chooseFolder', from });
        return Promise.resolve(exportConfig.chosen ?? null);
      },
      write: (request: LedgerExportRequest): Promise<LedgerExportOutcome> => {
        record('ledgerExport.write');
        const { rows, form8949, ...rest } = request;
        exportCalls.push({
          name: 'write',
          request: form8949 ? { ...rest, form8949: { csvLength: form8949.csv.length, sheetRows: form8949.sheet.data.length } } : { ...rest },
          rowCount: rows.length,
        });
        const name = request.name; // as main does: no trimming
        if (name === '') return Promise.resolve({ kind: 'refused' as const, reason: 'Give the files a name.' });
        if (!request.csv && !request.xlsx) return Promise.resolve({ kind: 'refused' as const, reason: 'Choose at least one format.' });
        const files: string[] = [];
        if (request.csv) files.push(`${request.folder}\\${name}.csv`);
        if (request.xlsx) files.push(`${request.folder}\\${name}.xlsx`);
        if (!request.replace) {
          // `existing` may hold a bare file name ('name.csv') or a full path; a file written here is added as its full path.
          const taken = files.filter((f) => existing.has(f) || existing.has(f.slice(f.lastIndexOf('\\') + 1)));
          if (taken.length > 0) return Promise.resolve({ kind: 'exists' as const, files: taken });
        }
        for (const f of files) existing.add(f);
        return Promise.resolve({ kind: 'written' as const, files });
      },
      showInFolder: (path: string) => {
        record('ledgerExport.showInFolder');
        exportCalls.push({ name: 'showInFolder', path });
        return Promise.resolve();
      },
    };
    bridge.ledgerExport = ledgerExportApi;
  }
  // The check's file bridge (the records phase's step 4), made only when configured. Its opens are counted on `window.__improvedbroccoliRecordsFileOpens`
  // (the desk's `recordsFileOpens()`) and each goes in `calls()` as 'recordsFile.open'. Nothing of the file's text is kept.
  const recordsFileConfig = config.recordsFile ?? null;
  if (recordsFileConfig !== null) {
    let opens = 0;
    w.__improvedbroccoliRecordsFileOpens = 0;
    const recordsFileApi: RecordsFileApi = {
      open: () => {
        record('recordsFile.open');
        w.__improvedbroccoliRecordsFileOpens = ++opens;
        const outcome = recordsFileConfig.outcome;
        return Promise.resolve(outcome === null ? null : { ...outcome });
      },
    };
    bridge.recordsFile = recordsFileApi;
  }
  // A harmless stand-in for the preload's zoom (webFrame): it only remembers the factor. Not enumerable, so the bridge's own keys stay what the tests list.
  let zoomFactor = 1;
  Object.defineProperty(bridge, 'zoom', {
    value: { get: (): number => zoomFactor, set: (f: number): void => void (zoomFactor = f) },
    enumerable: false,
  });
  w.improvedbroccoli = bridge;

  const notConfigured = (what: string): never => {
    throw new Error(`${what}: that API is not configured in the fake core's shim`);
  };

  const control: ShimControl = {
    connect,
    deliver: (messages: unknown[], id: string): void => {
      const port = corePort;
      if (!port || id !== currentId) return;
      for (const m of messages) port.postMessage(m);
    },
    idle: async (): Promise<void> => {
      for (let quiet = 0; quiet < 2; ) {
        const before = calls;
        await Promise.all([...pending]);
        // One turn of the page's event loop, through a MessageChannel, not setTimeout: Playwright's clock takes over the page's timers, and a
        // paused clock would never fire a setTimeout(0), so a flush() would hang while a test holds the clock.
        await new Promise<void>((resolve) => {
          const turn = new MessageChannel();
          turn.port1.onmessage = () => {
            turn.port1.close();
            resolve();
          };
          turn.port2.postMessage(0);
        });
        quiet = before === calls && pending.size === 0 ? quiet + 1 : 0;
      }
    },
    error: (): string | null => firstError,
    setCoreState: (s: CoreState): void => {
      coreState = s;
      for (const l of [...stateListeners]) l(s);
    },
    setCapsLift: (s: CapsLiftState): void => {
      capsLift = s;
      for (const l of [...capsListeners]) l(s);
    },
    setKeys: (s: KeyStatus | null): void => (keysHub ?? notConfigured('setKeys')).set(s),
    setKillSwitch: (s: KillSwitchState | null): void => (killSwitchHub ?? notConfigured('setKillSwitch')).set(s),
    setTradingLock: (s: TradingLockState | null): void => (tradingLockHub ?? notConfigured('setTradingLock')).set(s),
    setPause: (s: PauseStatus | null): void => (pauseHub ?? notConfigured('setPause')).set(s),
    setOrderGroups: (s: OrderGroupStatus | null): void => (orderGroupsHub ?? notConfigured('setOrderGroups')).set(s),
    setProductionOrders: (s: ProductionOrdersState | null): void => (productionOrdersHub ?? notConfigured('setProductionOrders')).set(s),
    calls: (): string[] => [...bridgeCalls],
    failNext: (name: string): void => void failing.add(name),
  };
  w.__improvedbroccoliFake = control;

  if (config.connect) {
    // As the app: hand over once the document has finished loading (did-finish-load).
    if (document.readyState === 'complete') connect();
    else window.addEventListener('load', () => connect(), { once: true });
  }
}
