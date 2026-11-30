/**
 * The core's entry (Forge builds it as `core.cjs`). It runs inside an Electron utility process, which adds `parentPort` to
 * `process`; everything else is in `core-control.ts`.
 */
import path from 'node:path';
import { startCore, type ControlPort } from './core-control';
import { createCoreLog } from './core-log';

// Electron adds `parentPort` to `process` inside utility processes.
const parentPort = (process as unknown as { parentPort?: ControlPort }).parentPort;
if (!parentPort) {
  throw new Error('core must run in an Electron utility process');
}

startCore({
  control: parentPort,
  parentPid: process.ppid,
  exit: (code) => process.exit(code),
  heartbeat: process.env.IMPROVEDBROCCOLI_HEARTBEAT === '1',
  // To main as a diagnostic (main prints it as `[core] ...` and writes it to its log file); the core's own console only when that fails (core-log.ts).
  log: createCoreLog(parentPort),
  // The lines sent just before the core ends, or when main is gone, would be lost with it: they print on the core's own console too (the init lines then reach the terminal twice, once from main).
  logLocal: (l) => console.log('[core] ' + l),
  // The storage worker is built next to this file as `storage-worker.cjs` (apps/desktop/vite.worker.config.mts).
  storageWorkerPath: path.join(__dirname, 'storage-worker.cjs'),
  ledgerWorkerPath: path.join(__dirname, 'ledger-worker.cjs'),
});
