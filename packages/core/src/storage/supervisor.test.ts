import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageClient, type MigrationReport, type StartOptions } from './rpc';
import { StorageSupervisor, type SupervisorEvent } from './supervisor';

describe("the supervisor's environment", () => {
  it('starts its worker for the environment it was given', async () => {
    const seen: unknown[] = [];
    const sup = new StorageSupervisor({
      workerPath: 'w',
      dataDir: 'd',
      environment: 'production',
      startClient: async (_w: string, _d: string, e: unknown) => {
        seen.push(e);
        throw new Error('stop here');
      },
    });
    await expect(sup.start()).rejects.toThrow('stop here');
    await sup.stop();
    expect(seen).toEqual(['production']);
  });

  it('by default starts the real client with the environment, the role and the death handler', async () => {
    const start = vi.spyOn(StorageClient, 'start').mockRejectedValue(new Error('stop here'));
    try {
      const sup = new StorageSupervisor({ workerPath: 'w', dataDir: 'd', environment: 'production', role: 'reader' });
      await expect(sup.start()).rejects.toThrow('stop here');
      await sup.stop();
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith('w', 'd', 'production', expect.objectContaining({ role: 'reader', onDeath: expect.any(Function) }));
    } finally {
      start.mockRestore();
    }
  });
});

/** A stand-in worker client whose death the test controls. */
function fakeClient(label: string) {
  const state = { closed: false, onDeath: undefined as undefined | ((e: Error) => void) };
  const client = {
    api: { getMeta: async () => label },
    close: async () => {
      state.closed = true;
    },
  } as unknown as StorageClient;
  return { client, state };
}

function harness(opts: { failStarts?: number; maxRestarts?: number; migration?: MigrationReport } = {}) {
  const events: SupervisorEvent[] = [];
  const clients: ReturnType<typeof fakeClient>[] = [];
  let failures = opts.failStarts ?? 0;
  const sup = new StorageSupervisor({
    workerPath: 'worker.cjs',
    dataDir: 'data',
    environment: 'production',
    onEvent: (e) => events.push(e),
    maxRestarts: opts.maxRestarts,
    startClient: async (_w: string, _d: string, _e: unknown, o: StartOptions) => {
      if (failures > 0) {
        failures--;
        throw new Error('start failed');
      }
      const c = fakeClient(`worker ${clients.length + 1}`);
      c.state.onDeath = o.onDeath;
      clients.push(c);
      // This fake reports a migration on its first start only, as the real worker does when a restart finds the file already migrated.
      return { client: c.client, schemaVersion: 3, ...(opts.migration && clients.length === 1 ? { migration: opts.migration } : {}) };
    },
  });
  return { sup, events, clients };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('StorageSupervisor', () => {
  it('starts a worker and forwards calls to it', async () => {
    const { sup, events } = harness();
    await sup.start();
    expect(sup.isUp).toBe(true);
    expect(await sup.api.getMeta('k')).toBe('worker 1');
    expect(events).toEqual([{ type: 'ready', schemaVersion: 3, restarts: 0 }]);
  });

  it("passes on what the start migrated, with the backup's size and time, for the log line", async () => {
    const migration = { from: 2, to: 3, backupBytes: 430_000_000, backupMs: 900, migrateMs: 1100 };
    const { sup, events, clients } = harness({ migration });
    await sup.start();
    expect(events).toEqual([{ type: 'ready', schemaVersion: 3, restarts: 0, migration }]);
    clients[0]!.state.onDeath!(new Error('worker crashed'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.at(-1)).toEqual({ type: 'ready', schemaVersion: 3, restarts: 1 }); // the second start reported no migration, so the event carries none
    expect('migration' in events.at(-1)!).toBe(false);
  });

  it('rejects calls while no worker is running', async () => {
    const { sup } = harness();
    await expect(sup.api.getMeta('k')).rejects.toThrow(/unavailable/);
  });

  it('is not thenable, so awaiting it cannot hang', async () => {
    const { sup } = harness();
    expect((sup.api as unknown as { then?: unknown }).then).toBeUndefined();
  });

  it('restarts a worker that dies, after a delay, and serves calls from the new one', async () => {
    const { sup, events, clients } = harness();
    await sup.start();
    clients[0]!.state.onDeath!(new Error('worker crashed'));
    expect(sup.isUp).toBe(false);
    await expect(sup.api.getMeta('k')).rejects.toThrow(/unavailable/);
    expect(events.slice(1)).toEqual([
      { type: 'died', error: 'worker crashed' },
      { type: 'restarting', inMs: 1000 },
    ]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(sup.isUp).toBe(true);
    expect(await sup.api.getMeta('k')).toBe('worker 2');
    expect(events.at(-1)).toEqual({ type: 'ready', schemaVersion: 3, restarts: 1 });
  });

  it('backs off with growing delays', async () => {
    const { sup, events, clients } = harness({ maxRestarts: 10 });
    await sup.start();
    for (let i = 0; i < 4; i++) {
      clients[i]!.state.onDeath!(new Error('x'));
      await vi.advanceTimersByTimeAsync(5000);
    }
    const delays = events.filter((e) => e.type === 'restarting').map((e) => (e as { inMs: number }).inMs);
    expect(delays).toEqual([1000, 2000, 4000, 4000]); // the last delay repeats
  });

  it('gives up after repeated deaths in a short time, and then stays down', async () => {
    const { sup, events, clients } = harness();
    await sup.start();
    for (let i = 0; i < 3; i++) {
      clients[i]!.state.onDeath!(new Error('x'));
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(clients).toHaveLength(4);
    clients[3]!.state.onDeath!(new Error('still failing')); // the 4th death inside the window
    expect(events.at(-1)).toEqual({ type: 'gave-up', error: 'still failing' });
    expect(sup.hasGivenUp).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clients).toHaveLength(4); // no further restart
    await expect(sup.api.getMeta('k')).rejects.toThrow(/unavailable/);
  });

  it('forgets old deaths: a death long after the others starts a fresh count', async () => {
    const { sup, clients } = harness();
    await sup.start();
    for (let i = 0; i < 3; i++) {
      clients[i]!.state.onDeath!(new Error('x'));
      await vi.advanceTimersByTimeAsync(5000);
    }
    await vi.advanceTimersByTimeAsync(120_000); // outside the 60 s window
    clients[3]!.state.onDeath!(new Error('much later'));
    expect(sup.hasGivenUp).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sup.isUp).toBe(true);
  });

  it('treats a failed restart like another death', async () => {
    const { sup, events, clients } = harness();
    await sup.start();
    // The restart attempt itself fails once, then succeeds.
    (sup as unknown as { opts: { startClient: unknown } }).opts.startClient = (() => {
      let first = true;
      return async (_w: string, _d: string, o: StartOptions) => {
        if (first) {
          first = false;
          throw new Error('disk full');
        }
        const c = fakeClient('worker 2');
        c.state.onDeath = o.onDeath;
        clients.push(c);
        return { client: c.client, schemaVersion: 3 };
      };
    })();
    clients[0]!.state.onDeath!(new Error('crashed'));
    await vi.advanceTimersByTimeAsync(1000); // restart #1 fails
    expect(events.some((e) => e.type === 'died' && e.error === 'disk full')).toBe(true);
    await vi.advanceTimersByTimeAsync(2000); // restart #2 works
    expect(sup.isUp).toBe(true);
  });

  it('rejects start() if the first worker cannot start', async () => {
    const { sup } = harness({ failStarts: 1 });
    await expect(sup.start()).rejects.toThrow(/start failed/);
    expect(sup.isUp).toBe(false);
  });

  it('stop() closes the worker and cancels a pending restart', async () => {
    const { sup, clients } = harness();
    await sup.start();
    clients[0]!.state.onDeath!(new Error('x'));
    await sup.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(clients).toHaveLength(1); // no restart after stop

    const second = harness();
    await second.sup.start();
    await second.sup.stop();
    expect(second.clients[0]!.state.closed).toBe(true);
    expect(second.sup.isUp).toBe(false);
  });

  it('does not report or restart after a deliberate stop', async () => {
    const { sup, events, clients } = harness();
    await sup.start();
    await sup.stop();
    clients[0]!.state.onDeath!(new Error('late death notice'));
    expect(events.map((e) => e.type)).toEqual(['ready']);
  });

  it('closes a worker that finished starting after stop() was called', async () => {
    let finish!: () => void;
    const closed: string[] = [];
    const sup = new StorageSupervisor({
      workerPath: 'w',
      dataDir: 'd',
      environment: 'production',
      startClient: () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              client: { api: {}, close: async () => void closed.push('closed') } as unknown as StorageClient,
              schemaVersion: 1,
            });
        }),
    });
    const starting = sup.start();
    await sup.stop(); // while the start is still in flight
    finish();
    await starting;
    expect(closed).toEqual(['closed']);
    expect(sup.isUp).toBe(false);
  });

  it('begin() retries a first start that fails, with backoff, then serves calls', async () => {
    const { sup, events } = harness({ failStarts: 2 });
    await sup.begin();
    expect(sup.isUp).toBe(false);
    expect(events).toEqual([
      { type: 'died', error: 'start failed' },
      { type: 'restarting', inMs: 1000 },
    ]);
    await vi.advanceTimersByTimeAsync(1000); // the second attempt fails too
    await vi.advanceTimersByTimeAsync(2000); // the third works
    expect(sup.isUp).toBe(true);
    expect(await sup.api.getMeta('k')).toBe('worker 1');
  });

  it('begin() gives up after repeated start failures, and stays down', async () => {
    const { sup, events } = harness({ failStarts: 99 });
    await sup.begin();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.at(-1)?.type).toBe('gave-up');
    expect(sup.isUp).toBe(false);
    expect(sup.hasGivenUp).toBe(true);
  });

  it('gives up on starts that each hang longer than the restart window', async () => {
    const events: SupervisorEvent[] = [];
    const sup = new StorageSupervisor({
      workerPath: 'w',
      dataDir: 'd',
      environment: 'production',
      onEvent: (e) => events.push(e),
      // Each start fails only after its 120 s timeout, so the 60 s window would forget every failure.
      startClient: () => new Promise((_, reject) => setTimeout(() => reject(new Error('start timed out')), 120_000)),
    });
    void sup.begin();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(sup.hasGivenUp).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'gave-up', error: 'start timed out' });
    expect(events.filter((e) => e.type === 'restarting')).toHaveLength(3);
  });
});

