/**
 * Entry point of the storage worker thread (a separate Forge build entry).
 * It opens and migrates `marketdata.db`, tells the core it's ready, then serves
 * requests. See worker-start.ts, rpc.ts and store.ts.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { startStorageWorker } from './worker-start';

const port = parentPort;
if (!port) throw new Error('the storage worker must run as a worker thread');

const data = workerData as { dataDir?: unknown; role?: unknown; environment?: unknown } | null;
void startStorageWorker(port, data?.dataDir, data?.role, data?.environment);
