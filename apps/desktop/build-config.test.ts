import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FuseV1Options } from '@electron/fuses';
import { describe, expect, it } from 'vitest';
import config from './forge.config';
import { devPolicy } from './vite.renderer.config.mjs';

// The forge config and the renderer config are imported directly (they load in node with no side effects); the
// package manifest, the page and the per-target vite configs are read as text.
const desktop = (p: string): string => resolve(__dirname, p);
const read = (p: string): string => readFileSync(desktop(p), 'utf8');

type PluginLike = { config?: unknown };
const plugins = (config.plugins ?? []) as PluginLike[];
const named = (name: string): PluginLike => {
  const found = plugins.find((p) => p.constructor.name === name);
  if (!found) throw new Error(`no ${name} in forge.config.ts`);
  return found;
};

describe('fuses in forge.config.ts', () => {
  const fuses = named('FusesPlugin').config as Record<string | number, unknown>;

  it('turns off Node-interpreter use, NODE_OPTIONS and the CLI inspector', () => {
    expect(fuses[FuseV1Options.RunAsNode]).toBe(false);
    expect(fuses[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(false);
    expect(fuses[FuseV1Options.EnableNodeCliInspectArguments]).toBe(false);
  });

  it('turns on asar integrity, asar-only loading and cookie encryption', () => {
    expect(fuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(true);
    expect(fuses[FuseV1Options.OnlyLoadAppFromAsar]).toBe(true);
    expect(fuses[FuseV1Options.EnableCookieEncryption]).toBe(true);
  });

  it('takes file-protocol extra privileges away', () => {
    expect(fuses[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe(false);
  });
});

describe('build entries and output names', () => {
  it("points the package's main at the built main.cjs", () => {
    expect((JSON.parse(read('package.json')) as { main: string }).main).toBe('.vite/build/main.cjs');
  });

  it('builds main, preload, the core and the two workers as separate entries', () => {
    const vite = named('VitePlugin').config as { build: { entry: string; config: string }[] };
    const entries = Object.fromEntries(vite.build.map((b) => [b.entry, b.config]));
    expect(entries['src/main.ts']).toBe('vite.main.config.mts');
    expect(entries['src/preload.ts']).toBe('vite.preload.config.mts');
    expect(entries['../../packages/core/src/core-main.ts']).toBe('vite.core.config.mts');
    expect(entries['../../packages/core/src/storage/worker.ts']).toBe('vite.worker.config.mts');
    expect(entries['../../packages/core/src/ledger/worker.ts']).toBe('vite.ledger-worker.config.mts');
  });

  it('gives the core and the two workers the file names that load them', () => {
    // main.ts forks path.join(__dirname, 'core.cjs'); main and preload take their names from their entries.
    expect(read('src/main.ts')).toContain("path.join(__dirname, 'core.cjs')");
    expect(read('src/main.ts')).toContain("path.join(__dirname, 'preload.cjs')");
    expect(read('vite.core.config.mts')).toContain("entryFileNames: 'core.cjs'");
    // The core's entry names the worker file next to itself, and the worker's build gives it that name.
    // (a line that is not a comment: the name in a comment would not hand the core anything)
    const codeLines = read('../../packages/core/src/core-main.ts')
      .split(/\r?\n/)
      .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line));
    expect(codeLines.some((line) => /\bstorageWorkerPath\s*:\s*path\.join\(\s*__dirname\s*,\s*['"]storage-worker\.cjs['"]\s*\)/.test(line))).toBe(true);
    expect(read('vite.worker.config.mts')).toContain("entryFileNames: 'storage-worker.cjs'");
    // The same for the ledger's worker.
    expect(codeLines.some((line) => /\bledgerWorkerPath\s*:\s*path\.join\(\s*__dirname\s*,\s*['"]ledger-worker\.cjs['"]\s*\)/.test(line))).toBe(true);
    expect(read('vite.ledger-worker.config.mts')).toContain("entryFileNames: 'ledger-worker.cjs'");
    // The main and preload configs must not rename their outputs.
    expect(read('vite.main.config.mts')).not.toContain('entryFileNames');
    expect(read('vite.preload.config.mts')).not.toContain('entryFileNames');
  });
});

describe('the page content security policy', () => {
  const html = readFileSync(resolve(__dirname, '../../packages/ui/index.html'), 'utf8');
  const metas = [...html.matchAll(/<meta\s[^>]*http-equiv="Content-Security-Policy"[^>]*>/g)];

  it('has exactly one policy meta, strict about styles and with no local address', () => {
    expect(metas).toHaveLength(1);
    const policy = metas[0]![0];
    expect(policy).not.toContain('localhost');
    expect(policy).not.toContain("'unsafe-inline'");
    expect(policy).toContain("default-src 'self'");
  });

  it('is loosened only by the dev plugin, for the dev server (which injects styles and runs a hot-reload socket)', () => {
    expect(devPolicy.apply).toBe('serve');
    const dev = devPolicy.transformIndexHtml(html, { server: { httpServer: { address: () => ({ port: 5173 }) } } });
    expect(dev).toContain("style-src 'self' 'unsafe-inline'");
    expect(dev).toContain("connect-src 'self' ws://localhost:5173 http://localhost:5173");
    expect(dev).not.toContain('localhost:*');
  });

  it('falls back to the configured port, then to any local port', () => {
    const configured = devPolicy.transformIndexHtml(html, { server: { httpServer: null, config: { server: { port: 5199 } } } });
    expect(configured).toContain('ws://localhost:5199');
    expect(devPolicy.transformIndexHtml(html)).toContain('ws://localhost:*');
  });
});
