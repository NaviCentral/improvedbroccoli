/**
 * What the storage worker does at start (worker.ts calls it): open the store (migrating it, for the writer or the only worker),
 * serve requests, and tell the core it is ready, or, when that fails, send a fatal message whose text has the data folder's path
 * taken out. A function of its own so a test can run the real start without a worker thread.
 */
import { fatalHello, methodsFor, readyHello, serveStore, type PortLike, type StorageRole } from './rpc';
import { checkEnvironment, MarketDataStore } from './store';

/**
 * Starts the store for `dataDir` and `environment` in the given role and reports to the core through `port` (a worker's `parentPort`, or any port).
 * Returns the store once it is serving, or undefined when the start failed, in which case a fatal message was posted instead.
 * `dataDir`, `role` and `environment` are checked here, since they come over the worker boundary as plain data.
 */
export async function startStorageWorker(
  port: PortLike,
  dataDir: unknown,
  role: unknown,
  environment: unknown,
): Promise<MarketDataStore | undefined> {
  try {
    if (typeof dataDir !== 'string' || dataDir === '') throw new Error('no data directory given');
    const env = checkEnvironment(environment);
    const checkedRole: StorageRole | undefined = role === 'writer' || role === 'reader' ? role : undefined;
    // The writer (or the only worker) opens and migrates the file; the reader opens it read-only, after the writer is up.
    const store = checkedRole === 'reader' ? await MarketDataStore.openReader(dataDir, env) : await MarketDataStore.open(dataDir, env);
    serveStore(port, store, methodsFor(checkedRole));
    port.postMessage(readyHello(store));
    return store;
  } catch (err) {
    port.postMessage(fatalHello(err, typeof dataDir === 'string' ? dataDir : undefined)); // the core logs it: no path
    return undefined;
  }
}
