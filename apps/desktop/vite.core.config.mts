import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

// The core is built as its own entry and loaded with utilityProcess.fork().
// Node built-ins such as node:sqlite only exist behind the node: prefix, so the bundler must leave `node:` imports alone. The `ws`
// package (the live feed) is bundled into the core and requires the built-ins WITHOUT the prefix ('http', 'net', ...): leave those
// alone too, or the bundler stubs them out as if for a browser. Its two optional native add-ons are not installed: ws loads them in a
// try/catch and carries on without, so they are left alone as well.
export default defineConfig({
  build: {
    rollupOptions: {
      external: [/^node:/, ...builtinModules, 'bufferutil', 'utf-8-validate'],
      output: { entryFileNames: 'core.cjs' },
    },
  },
});
