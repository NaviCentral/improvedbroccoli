import type { ForgeConfig } from '@electron-forge/shared-types';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FuseV1Options, FuseVersion } from '@electron/fuses';

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
  },
  plugins: [
    new VitePlugin({
      build: [
        { entry: 'src/main.ts', config: 'vite.main.config.mts', target: 'main' },
        { entry: 'src/preload.ts', config: 'vite.preload.config.mts', target: 'preload' },
        // The core runs in a utility process; it is a separate build entry.
        { entry: '../../packages/core/src/core-main.ts', config: 'vite.core.config.mts', target: 'main' },
        // The storage worker thread, loaded by the core with worker_threads.
        { entry: '../../packages/core/src/storage/worker.ts', config: 'vite.worker.config.mts', target: 'main' },
        // The trade ledger's worker thread, loaded by the core with worker_threads.
        { entry: '../../packages/core/src/ledger/worker.ts', config: 'vite.ledger-worker.config.mts', target: 'main' },
      ],
      renderer: [{ name: 'main_window', config: 'vite.renderer.config.mts' }],
    }),
    // Fuses are switches flipped in the packaged executable. They are off in development runs.
    new FusesPlugin({
      version: FuseVersion.V1,
      // The app is never to be used as a plain Node interpreter, nor steered by Node's environment or inspector.
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      // The app's code is checked against hashes recorded at build time, and nothing outside the asar is loaded.
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    }),
  ],
};

export default config;
