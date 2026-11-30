/**
 * Entry point of the ledger's worker thread (a separate Forge build entry).
 * It opens the ledger file, tells the core it is ready, then serves calls. See worker-start.ts and ledger-store.ts.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { startLedgerWorker } from './worker-start';

const port = parentPort;
if (!port) throw new Error('the ledger worker must run as a worker thread');

startLedgerWorker(port, workerData);
