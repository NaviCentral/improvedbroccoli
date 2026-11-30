import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The page's sources live in packages/ui; this app only builds and serves them.
const uiRoot = resolve(import.meta.dirname, '../../packages/ui');

// The page's content security policy is strict (default-src 'self', and styles from files only). The dev server needs more:
// its hot-reload socket, and the styles it injects into the page. `pnpm start` therefore loosens the policy for the dev server's
// own address only; packaged builds are served from improvedbroccoli://app and keep the strict policy from index.html.
type DevServerLike = { httpServer?: { address(): unknown } | null; config?: { server?: { port?: number } } };

function devServerPort(server: DevServerLike | undefined): number | undefined {
  // The port the server is listening on (it can differ from the one asked for); failing that, the configured one.
  const address = server?.httpServer?.address();
  if (address !== null && typeof address === 'object' && 'port' in address && typeof address.port === 'number') return address.port;
  return server?.config?.server?.port;
}

export const devPolicy = {
  name: 'improvedbroccoli-dev-csp',
  apply: 'serve' as const,
  transformIndexHtml: (html: string, ctx?: { server?: DevServerLike }) => {
    // If the port can't be found, fall back to any local port rather than breaking the page.
    const port = devServerPort(ctx?.server) ?? '*';
    return html
      .replace("style-src 'self'", "style-src 'self' 'unsafe-inline'")
      .replace("img-src 'self' data:", `img-src 'self' data:; connect-src 'self' ws://localhost:${port} http://localhost:${port}`);
  },
};

export default defineConfig({
  root: uiRoot,
  plugins: [devPolicy],
  resolve: {
    // The protocol package is source in this repo, reached through a pnpm link inside node_modules. Without this, the dev server
    // takes it for an installed package (Forge's renderer config sets `resolve.preserveSymlinks: true`) and pre-bundles it once into
    // its cache, then keeps serving that old copy after the protocol changes. Pointing at the source keeps it live. The pattern
    // matches only the package's bare name, not subpaths. It applies to `vite build` too, harmlessly: the page imports the protocol
    // as types only. Any other workspace package the page imports needs the same alias.
    alias: [
      { find: /^@improvedbroccoli\/protocol$/, replacement: resolve(import.meta.dirname, '../../packages/protocol/src/index.ts') },
    ],
  },
  build: {
    // Forge's default outDir is relative to `root`; pin it inside this app.
    outDir: resolve(import.meta.dirname, '.vite/renderer/main_window'),
    emptyOutDir: true,
    rollupOptions: {
      input: { index: resolve(uiRoot, 'index.html') },
    },
  },
});
