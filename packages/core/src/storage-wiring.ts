/**
 * Starts the market-data storage for the run's environment (docs/stopping.md; KaDesk's decisions 16 and 18). The core
 * calls this once, after a good `init`: the storage's folder is the environment's own (`marketDataDir`), and the service is told the
 * same environment, so a file that records the other one is refused by the store itself. The core is handed the shared data folder;
 * it never builds the environment's folder on its own.
 *
 * Every event from the two supervised workers goes to main as `{ type: 'storage', ok, detail }`, and main logs it. The detail is a
 * fixed phrase: the role, the kind of event, and at most the class or code of an error from a short list. It never carries a path or
 * the text of an error message, which may hold one (docs/desktop.md, "Core supervision"). Detailed data logging belongs behind the
 * debug switch, not here.
 *
 * `ok` in that message says whether the whole storage is up: the writer and the reader both. A restart, a death or a giving up of either
 * one makes it false, and it turns true again only once both have reported ready; the role stays in the detail.
 *
 * The derived recorder stops before the storage; this module only stops the storage, and the core orders the two.
 */
import type { CoreToMain, Environment } from '@improvedbroccoli/protocol';
import { describeMigration } from './storage/rpc';
import { StorageService, type StorageEvent, type StorageServiceOptions } from './storage/service';
import { ENVIRONMENT_MISMATCH, marketDataDir } from './storage/store';

export interface StorageWiringOptions {
  /** The shared data folder from `init`; the environment's folder is made from it here. */
  dataDir: string;
  environment: Environment;
  /** The built worker file (`storage-worker.cjs`, next to `core.cjs`). */
  workerPath: string;
  /** Events and errors only. A logger that throws is ignored. */
  log: (line: string) => void;
  toMain: (message: CoreToMain) => void;
  /** Tests give a stand-in for the service; the real one starts real workers. */
  makeService?: (opts: StorageServiceOptions) => StorageService;
  /**
   * Called at every `ready` of the writer (the first start and each restart): the derived recorder writes through the writer, so the live module
   * is told when it is up (docs/raw-feed.md). A call that throws is logged and goes no further.
   */
  onWriterReady?: () => void;
  /**
   * Called at every `ready` that leaves the writer and the reader both up (the first time, and again each time a restarted worker comes back): the
   * reader's reads (the snapshots' keys and rows) work only then, and the reader starts after the writer. A call that throws is logged and goes no further.
   */
  onAllUp?: () => void;
}

export interface StorageHandle {
  service: StorageService;
  /** Stops both workers. Never rejects, and a second call waits for the first. */
  stop(): Promise<void>;
}

/** The error codes that may appear in a detail. A code is only repeated when it is on this list, so no other text gets through. */
const KNOWN_CODES: ReadonlySet<string> = new Set([
  'EPERM',
  'EBUSY',
  'EACCES',
  'ENOENT',
  'ENOSPC',
  'EEXIST',
  'EIO',
  'EMFILE',
  'ENOTEMPTY',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_CANTOPEN',
  'SQLITE_FULL',
  'SQLITE_READONLY',
  'SQLITE_NOTADB',
]);

/** The class or code of an error from the text of its message, or 'unspecified'. Only a listed word comes back, never the text. */
function errorKind(message: unknown): string {
  if (typeof message !== 'string') return 'unspecified';
  const head = message.slice(0, 2000);
  // A file that records the other environment (stable marker in store.ts): the one failure that retrying will never cure.
  if (head.includes(ENVIRONMENT_MISMATCH)) return 'wrong environment';
  for (const word of head.match(/[A-Z][A-Z_]{2,20}/g) ?? []) {
    if (KNOWN_CODES.has(word)) return word;
  }
  return /timed out|timeout/i.test(head) ? 'timeout' : 'unspecified';
}

function roleOf(e: StorageEvent): 'reader' | 'writer' {
  return e.role === 'reader' ? 'reader' : 'writer';
}

/** What main is told about a storage event: fixed words and, for a failure, a code from the list above. */
export function describeStorage(e: StorageEvent): string {
  const role = roleOf(e);
  switch (e.type) {
    case 'ready':
      return `storage ${role} ready`;
    case 'died':
      return `storage ${role} died: ${errorKind(e.error)}`;
    case 'restarting':
      return `storage ${role} restarting`;
    case 'gave-up':
      return `storage ${role} gave up: ${errorKind(e.error)}`;
    default:
      return `storage ${role} event`;
  }
}

export function startStorage(o: StorageWiringOptions): StorageHandle {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a failing logger must not stop the storage
    }
  };
  const make = o.makeService ?? ((opts: StorageServiceOptions) => new StorageService(opts));
  // Whether each worker is up now: the `ok` main is given is true only when both are.
  const up = { writer: false, reader: false };
  const service = make({
    workerPath: o.workerPath,
    dataDir: marketDataDir(o.dataDir, o.environment),
    environment: o.environment,
    onEvent: (e) => {
      // The supervisor calls this from its own callbacks: nothing here may throw into it.
      try {
        const role = roleOf(e);
        if (e.type === 'ready') up[role] = true;
        else if (e.type === 'died' || e.type === 'restarting' || e.type === 'gave-up') up[role] = false;
        const detail = describeStorage(e);
        // To main only, which prints it as `[main] <detail> (all up | not all up)`: in a plain development start the core's own console shows
        // in the same terminal, where a second copy would print the event twice. If main can't be told, the core's log says so (below).
        o.toMain({ type: 'storage', ok: up.writer && up.reader, detail });
        // A start that migrated says so in the core's log only (the line is made of validated numbers, never a path).
        if (e.type === 'ready' && e.migration) log(`storage ${role}: ${describeMigration(e.migration)}`);
      } catch {
        log('storage: an event could not be reported');
      }
      // Told last and apart from the report above, so neither one can keep the other from running.
      if (e.type === 'ready' && roleOf(e) === 'writer') {
        try {
          o.onWriterReady?.();
        } catch {
          log('storage: the writer-ready callback failed');
        }
      }
      if (e.type === 'ready' && up.writer && up.reader) {
        try {
          o.onAllUp?.();
        } catch {
          log('storage: the all-up callback failed');
        }
      }
    },
  });
  // The writer starts now (retried with backoff by its supervisor); the reader follows once the writer is up.
  try {
    void Promise.resolve(service.begin()).catch(() => log('storage: the start failed'));
  } catch {
    log('storage: the start failed');
  }
  let stopping: Promise<void> | undefined;
  return {
    service,
    stop: () =>
      (stopping ??= (async () => {
        try {
          await service.stop();
        } catch {
          log('storage: stopping failed');
        }
      })()),
  };
}
