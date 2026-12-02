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
import { startCore } from './core-control';
import { attachPort, coreDeps, FakeControl, type FakePort, initMessage, until } from './test-support/core-control-harness';
import { useTempDir } from './test-support/temp-dir';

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

/** Main's side of the control channel, which also notes which of the watched files are on disk when the shutdown says it is done. */
class WatchingControl extends FakeControl {
  /** Which of the watched files existed at the moment `shutdown-complete` arrived (`path -> existed`). */
  atComplete: Record<string, boolean> | undefined;
  watch: string[] = [];
  override postMessage(message: CoreToMain): void {
    super.postMessage(message);
    if (message.type === 'shutdown-complete' && this.atComplete === undefined) {
      this.atComplete = Object.fromEntries(this.watch.map((file) => [file, existsSync(file)]));
    }
  }
}

let control: WatchingControl;
let nextId: number;

beforeEach(() => {
  control = new WatchingControl();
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
  // These tests are about the owner's files: every other part is the harness's inert stand-in (no feed, recorder, simulated Kalshi or network).
  // None of the four stores waits for the REST client, the catalog or the order parts.
  startCore(coreDeps({ control }));
  control.deliver(initMessage(tmp.dir, { environment }));
  return attachPort(control);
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
