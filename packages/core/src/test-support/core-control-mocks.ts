/**
 * The module mocks of the core's wiring tests (decision 48), and the probes their tests set. A test file imports this module FIRST, before
 * `core-control` or anything that loads it: each `vi.mock` here then registers before the core's modules are first imported, so the core
 * under test gets the wrapped ones. The probes are reset by the test file's own `beforeEach`.
 *
 * The probes are plain objects, not `vi.hoisted` (Vitest refuses to export a hoisted variable): Vitest still lifts each `vi.mock` above them
 * in this module, but a factory reads its probe only when the mocked module is first imported, by which time this module has run.
 */
import { vi } from 'vitest';

// The owner's probabilities store is wrapped so a test can make its setup or its start fail, or its stop throw (a real failure is hard to
// cause: the stores make their folders only when they first save). Without a switch it is the real one.
export const probabilitiesProbe = { failSetup: false, throwOnStart: false, throwOnStop: false };
vi.mock('../value/owner-probabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../value/owner-probabilities')>();
  return {
    ...real,
    createOwnerProbabilities: (o: Parameters<typeof real.createOwnerProbabilities>[0]) => {
      if (probabilitiesProbe.failSetup) throw new Error('setup failed');
      const owner = real.createOwnerProbabilities(o);
      if (!probabilitiesProbe.throwOnStop && !probabilitiesProbe.throwOnStart) return owner;
      return {
        ...owner,
        start: () => {
          if (probabilitiesProbe.throwOnStart) throw new Error('start failed');
          owner.start();
        },
        stop: () => {
          owner.stop();
          if (probabilitiesProbe.throwOnStop) throw new Error('stop failed');
        },
      };
    },
  };
});

// The event views' account reads are wrapped so a test can count the fills they were told of, and make that call throw. Without a switch they are the real ones.
export const accountProbe = { fills: 0, throwOnFill: false };
vi.mock('../value/account-reads', async (importOriginal) => {
  const real = await importOriginal<typeof import('../value/account-reads')>();
  return {
    ...real,
    createAccountReads: (d: Parameters<typeof real.createAccountReads>[0]) => {
      const reads = real.createAccountReads(d);
      return {
        ...reads,
        onFill: () => {
          accountProbe.fills += 1;
          if (accountProbe.throwOnFill) throw new Error('told of a fill');
          reads.onFill();
        },
      };
    },
  };
});

// The owner's settings store and watchlist store are wrapped so a test can make the start-up reads fail a number of times (a real failure, a file
// held by a scanner, is hard to cause) and count the reads. Without a switch they are the real ones.
export const storeProbe = { watchlistFailures: 0, watchlistGets: 0, settingsFailures: 0, settingsGets: 0 };
vi.mock('../watchlist-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('../watchlist-store')>();
  class ProbedWatchlistStore extends real.WatchlistStore {
    override get(): ReturnType<InstanceType<typeof real.WatchlistStore>['get']> {
      storeProbe.watchlistGets += 1;
      if (storeProbe.watchlistFailures > 0) {
        storeProbe.watchlistFailures -= 1;
        return Promise.reject(new Error('C:\\secret\\watchlists.json is locked'));
      }
      return super.get();
    }
  }
  return { ...real, WatchlistStore: ProbedWatchlistStore };
});
vi.mock('../settings-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('../settings-store')>();
  class ProbedSettingsStore extends real.SettingsStore {
    override get(): ReturnType<InstanceType<typeof real.SettingsStore>['get']> {
      storeProbe.settingsGets += 1;
      if (storeProbe.settingsFailures > 0) {
        storeProbe.settingsFailures -= 1;
        return Promise.reject(new Error('C:\\secret\\settings.json is locked'));
      }
      return super.get();
    }
  }
  return { ...real, SettingsStore: ProbedSettingsStore };
});

// The live module is not the real one here: `live-wiring.ts` has its own tests, and this file checks only how the core wires it. Every test
// gets a stand-in through the `startLive` seam (see `start` below), so no feed, recorder or simulated Kalshi starts.
vi.mock('../live-wiring', () => ({ startLive: () => { throw new Error('the real startLive must not run in these tests'); } }));

// The shutdown is wrapped so a test can count its work, make it never finish (the parent-gone test) and give it a shorter bound than the real
// 4 s (a test that holds a stop up for ever would otherwise wait the full bound). Without a switch it is the real one.
export const shutdownProbe = { stops: 0, hang: false, timeoutMs: undefined as number | undefined };
vi.mock('../shutdown', async (importOriginal) => {
  const real = await importOriginal<typeof import('../shutdown')>();
  return {
    createShutdown: (parts: import('../shutdown').ShutdownParts) =>
      shutdownProbe.hang
        ? () => new Promise<void>(() => undefined)
        : real.createShutdown({
            ...parts,
            timeoutMs: shutdownProbe.timeoutMs ?? parts.timeoutMs,
            stopStorage: () => {
              shutdownProbe.stops += 1;
              return parts.stopStorage();
            },
          }),
  };
});

// The audit log's writer is wrapped so a test can see when the core builds it and stops it (with a note into a shared list), count the rows it is
// given and make its build or its `add` throw (a real one never does). Without a switch it is the real one, counted.
export const auditProbe = {
  throwOnBuild: false,
  throwOnAdd: false,
  builds: 0,
  adds: 0,
  stops: 0,
  note: undefined as ((what: string) => void) | undefined,
};
vi.mock('../ledger/audit-writer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../ledger/audit-writer')>();
  return {
    ...real,
    createAuditWriter: (o: Parameters<typeof real.createAuditWriter>[0]) => {
      auditProbe.builds += 1;
      auditProbe.note?.('audit built');
      if (auditProbe.throwOnBuild) throw new Error('build failed');
      const writer = real.createAuditWriter(o);
      return {
        add: (row: Parameters<typeof writer.add>[0]) => {
          auditProbe.adds += 1;
          if (auditProbe.throwOnAdd) throw new Error('add failed');
          writer.add(row);
        },
        pending: () => writer.pending(),
        stop: () => {
          auditProbe.stops += 1;
          auditProbe.note?.('audit stop');
          writer.stop();
        },
      };
    },
  };
});
