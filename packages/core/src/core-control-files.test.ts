/**
 * Where the core keeps the owner's files, and that the shutdown finishes all four stores (docs/stopping.md).
 * The settings are in the shared data folder; the watchlists, the followed series and the owner's probabilities
 * (with their history) are in the environment's folder. The shutdown's answer comes only once every store's last save is on disk,
 * and one store that is held up must not hold the others up past the shutdown's bound.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, type CoreToMain, type CoreToUi, type Environment } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type ControlPort, type DataPort } from './core-control';
import { useTempDir } from './test-support/temp-dir';
import { until } from './test-support/wait';

// The settings store's flush can be made to never finish (a held-up file); without the switch it is the real one.
const hold = vi.hoisted(() => ({ settingsFlush: false }));
vi.mock('./settings-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('./settings-store')>();
  class HeldSettingsStore extends real.SettingsStore {
    override flush(): Promise<void> {
      return hold.settingsFlush ? new Promise<void>(() => undefined) : super.flush();
    }
  }
  return { ...real, SettingsStore: HeldSettingsStore };
});

const tmp = useTempDir('improvedbroccoli-core-files-');

/** Every file the four stores keep, by the folder it belongs to: `SHARED` is the data folder, `OWN` the environment's. */
const SHARED = ['settings.json'];
const OWN = ['watchlists.json', 'followed-series.json', 'probabilities.json', 'probabilities-history.jsonl'];

class FakeControl implements ControlPort {
  posted: CoreToMain[] = [];
  /** Which of the watched files existed at the moment `shutdown-complete` arrived (`path -> existed`). */
  atComplete: Record<string, boolean> | undefined;
  watch: string[] = [];
  private handler: ((e: { data: unknown; ports: DataPort[] }) => void) | undefined;
  postMessage(message: CoreToMain): void {
    this.posted.push(message);
    if (message.type === 'shutdown-complete' && this.atComplete === undefined) {
      this.atComplete = Object.fromEntries(this.watch.map((file) => [file, existsSync(file)]));
    }
  }
  on(_event: 'message', listener: (e: { data: unknown; ports: DataPort[] }) => void): void {
    this.handler = listener;
  }
  deliver(data: unknown, ports: DataPort[] = []): void {
    this.handler!({ data, ports });
  }
  count(type: CoreToMain['type']): number {
    return this.posted.filter((m) => m.type === type).length;
  }
}

class FakePort implements DataPort {
  posted: CoreToUi[] = [];
  private message: ((e: { data: unknown }) => void) | undefined;
  postMessage(message: CoreToUi): void {
    this.posted.push(message);
  }
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.message = listener as (e: { data: unknown }) => void;
  }
  start(): void {}
  close(): void {}
  send(data: unknown): void {
    this.message!({ data });
  }
  async reply(id: number): Promise<CoreToUi> {
    await until(() => this.posted.some((m) => 'id' in m && m.id === id), `a reply for ${id}`);
    return this.posted.find((m) => 'id' in m && m.id === id)!;
  }
}

let control: FakeControl;
let nextId: number;

beforeEach(() => {
  control = new FakeControl();
  nextId = 1;
  hold.settingsFlush = false;
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  hold.settingsFlush = false;
  if (control.count('shutdown-complete') > 0) return;
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
});

function startAndInit(environment: Environment): FakePort {
  startCore({
    control,
    parentPid: 4242,
    exit: () => undefined,
    heartbeat: false,
    log: () => undefined,
    pid: 777,
    parentProbe: () => undefined, // the parent is there
    parentWatchMs: 60_000,
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' list read never answers: no test reads Kalshi
    createMarginFeed: () => ({ setKey: () => undefined, isLive: () => false, stop: () => undefined }) as never, // no test connects to Kalshi's margin feed
    // Nor the perps side's real parts (step 5e-2): the real margin order client would send to Kalshi's production address with the global `fetch`. These
    // stand-ins do no I/O; core-control-perps.test.ts checks the wiring.
    createMarginOrderClient: () => ({}) as never,
    createPerpsReads: () => ({}) as never,
    createPerpsSide: () => ({
      place: async () => ({ kind: 'refused', reason: 'failed' }),
      close: async () => ({ kind: 'stopped' }),
      onFill: () => undefined,
      onOrderUpdate: () => undefined,
      onGroupUpdate: () => undefined,
      onFeedState: () => undefined,
      onSaved: () => undefined,
      onHeldKnown: () => undefined,
      onKeysChanged: () => undefined,
      stop: () => undefined,
    }),
    // These tests are about the owner's files: no live module (no feed, recorder or simulated Kalshi) starts here.
    startLive: () => ({ hub: { subscribe: () => () => undefined, onFeedState: () => () => undefined } as never, setReadKey: () => undefined, resume: () => undefined, stopSync: () => undefined, stop: async () => undefined, storageReady: () => undefined, onSettings: () => undefined, onRecorded: () => undefined, stopRecorder: async () => undefined, simulatedRest: async () => undefined, privateLive: () => false, privateSilentMs: () => undefined, recordRest: () => undefined, recordPage: () => undefined, watchBook: () => () => undefined, bookForOrders: () => undefined, onPrivate: () => () => undefined }),
  });
  control.deliver({ type: 'init', environment, dataDir: tmp.dir, synthetic: false });
  const port = new FakePort();
  control.deliver({ type: 'attach-data-port' }, [port]);
  return port;
}

async function call(port: FakePort, message: Record<string, unknown>): Promise<CoreToUi> {
  const id = nextId++;
  port.send({ ...message, id });
  return port.reply(id);
}

/** One save through each of the four stores (the probabilities wait until their file has been read: until then a change is refused). */
async function saveThroughEveryStore(port: FakePort): Promise<void> {
  expect(await call(port, { type: 'settings-save', settings: { ...DEFAULT_SETTINGS, renderer: 'always' } })).toMatchObject({ type: 'settings' });
  expect(await call(port, { type: 'watchlist-create', name: 'Games' })).toMatchObject({ type: 'watchlists' });
  expect(await call(port, { type: 'followed-set', seriesTicker: 'KXSYNBUSY', follow: true })).toMatchObject({ type: 'followed' });
  let reply: CoreToUi | undefined;
  await until(async () => {
    reply = await call(port, { type: 'probabilities-set', eventTicker: 'KXSYNBUSY-26', values: [{ marketTicker: 'KXSYNBUSY-26-A', value: 400 }] });
    return reply.type === 'probabilities-saved';
  }, 'the probabilities to be saved');
  expect(reply).toMatchObject({ type: 'probabilities-saved' });
}

const shutdown = async (): Promise<void> => {
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > 0, 'the shutdown', 4500);
};

describe.each<Environment>(['production'])('the folders, in %s', (environment) => {
  it("keeps the settings in the data folder, and the rest in the environment's folder", async () => {
    const port = startAndInit(environment);
    await saveThroughEveryStore(port);
    await shutdown();

    for (const file of SHARED) {
      expect(existsSync(path.join(tmp.dir, file)), `${file} in the data folder`).toBe(true);
      expect(existsSync(path.join(tmp.dir, environment, file)), `${file} in the ${environment} folder`).toBe(false);
    }
    for (const file of OWN) {
      expect(existsSync(path.join(tmp.dir, environment, file)), `${file} in the ${environment} folder`).toBe(true);
      expect(existsSync(path.join(tmp.dir, file)), `${file} in the data folder`).toBe(false);
    }
  });
});

describe('the shutdown and the four stores', () => {
  const allFiles = (environment: Environment): string[] => [...SHARED.map((f) => path.join(tmp.dir, f)), ...OWN.map((f) => path.join(tmp.dir, environment, f))];

  it("has every store's file on disk by the time it says it is done", async () => {
    const port = startAndInit('production');
    control.watch = allFiles('production');
    await saveThroughEveryStore(port);
    await shutdown();
    expect(control.atComplete).toEqual(Object.fromEntries(control.watch.map((file) => [file, true])));
  });

  it('is not held up past its 4 seconds by one store that never finishes, and the others are on disk by then', async () => {
    const port = startAndInit('production');
    control.watch = allFiles('production');
    await saveThroughEveryStore(port);
    hold.settingsFlush = true;
    const t0 = Date.now();
    await shutdown();
    expect(Date.now() - t0).toBeLessThan(4500);
    // The settings' flush never finished: that is the one the others must not wait for. Their files are all there.
    for (const file of control.watch.filter((f) => path.basename(f) !== 'settings.json')) expect(control.atComplete![file], file).toBe(true);
  }, 10_000);
});
