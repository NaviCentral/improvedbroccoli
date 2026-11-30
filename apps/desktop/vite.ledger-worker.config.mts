import { defineConfig } from 'vite';

// The trade ledger's worker thread, loaded by the core with worker_threads.
// `node:` imports (node:sqlite, node:worker_threads) must be left alone.
export default defineConfig({
  build: {
    rollupOptions: {
      external: [/^node:/],
      output: { entryFileNames: 'ledger-worker.cjs' },
    },
  },
});
