/**
 * The storage of `marketdata.db` as the rest of the core sees it: one `api`, served by two supervised workers.
 *
 * The WRITER opens and migrates the file and does every write; the READER, started once the writer is up, has a read-only
 * connection and answers every query. A call goes to the worker that owns its method. While a worker is down, its calls reject
 * with "storage is unavailable" and callers retry later, exactly as with a single worker.
 */
import { methodsFor, READER_METHODS, WRITER_METHODS, type AsyncApi, type StoreApi } from './rpc';
import { StorageSupervisor, type SupervisorEvent, type SupervisorOptions } from './supervisor';

export type StorageEvent = SupervisorEvent & { role: 'writer' | 'reader' };

export interface StorageServiceOptions extends Omit<SupervisorOptions, 'role' | 'onEvent'> {
  onEvent?: (event: StorageEvent) => void;
}

export class StorageService {
  readonly api: AsyncApi<StoreApi>;
  readonly writer: StorageSupervisor;
  readonly reader: StorageSupervisor;
  private readerStarted = false;
  private stopped = false;

  constructor(opts: StorageServiceOptions) {
    const { onEvent, ...rest } = opts;
    this.writer = new StorageSupervisor({
      ...rest,
      role: 'writer',
      onEvent: (e) => {
        onEvent?.({ ...e, role: 'writer' });
        // The reader needs a migrated file, so it starts once the writer has first come up.
        if (e.type === 'ready') this.startReader();
      },
    });
    this.reader = new StorageSupervisor({ ...rest, role: 'reader', onEvent: (e) => onEvent?.({ ...e, role: 'reader' }) });
    const writes = methodsFor('writer') as readonly string[];
    this.api = new Proxy({} as AsyncApi<StoreApi>, {
      get: (_target, name) => {
        if (typeof name !== 'string') return undefined;
        if (writes.includes(name)) return (this.writer.api as unknown as Record<string, unknown>)[name];
        if ((READER_METHODS as readonly string[]).includes(name)) return (this.reader.api as unknown as Record<string, unknown>)[name];
        return undefined;
      },
    });
  }

  private startReader(): void {
    if (this.readerStarted || this.stopped) return;
    this.readerStarted = true;
    void this.reader.begin();
  }

  /** Both workers are running: reads and writes both work. */
  get isUp(): boolean {
    return this.writer.isUp && this.reader.isUp;
  }

  /** Either worker gave up after repeated deaths. */
  get hasGivenUp(): boolean {
    return this.writer.hasGivenUp || this.reader.hasGivenUp;
  }

  /** Starts the writer (retried with backoff); the reader follows when it is up. */
  async begin(): Promise<void> {
    await this.writer.begin();
  }

  /** Stops both, the reader first so the writer's final checkpoint is not held back by an open reader. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.reader.stop();
    await this.writer.stop();
  }
}

// Every method belongs to exactly one worker: a method added to one list and not the other would be unreachable.
const all = [...WRITER_METHODS, ...READER_METHODS] as string[];
if (new Set(all).size !== all.length) throw new Error('a storage method is listed for both workers');
