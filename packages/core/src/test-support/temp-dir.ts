/**
 * A temporary folder for each test: made before it, removed after it (test-only; nothing outside `*.test.ts` and other test support imports this).
 *
 * Call it once at the top of a test file; the hooks register in that file's scope. A hook the file registers later runs
 * before this one's removal (vitest runs after-hooks in reverse), so a store opened in a `beforeEach` can be closed in
 * the file's own `afterEach` first.
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'vitest';

/**
 * How a test's folder is removed: Node retries on EBUSY, EMFILE, ENFILE, ENOTEMPTY and EPERM, waiting 50 ms longer each time (up to about 2.75 s
 * in all). A worker of the code under test (the storage writer, the ledger) can still be finishing a file as its test ends, and on Windows the
 * removal then fails with ENOTEMPTY or EBUSY: seen under a full suite's load, it failed the test, and the pre-push hook with it.
 */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 } as const;

export interface TempDir {
  /** The folder of the running test. */
  readonly dir: string;
  /** A path inside the folder. Does not depend on `this`, so it can be destructured. */
  file(...parts: string[]): string;
  /** Empties the folder: removes it and makes it again at the same path. */
  reset(): Promise<void>;
}

export interface TempDirOptions {
  /** Use the long, canonical spelling of the path (a short 8.3 name on Windows differs from what an error names). Default: the path as `tmpdir()` gives it. */
  realpath?: boolean;
}

export function useTempDir(prefix: string, options: TempDirOptions = {}): TempDir {
  let current: string | undefined;
  const need = (): string => {
    if (current === undefined) throw new Error('the temp folder is only there while a test runs');
    return current;
  };
  beforeEach(async () => {
    const made = await mkdtemp(path.join(tmpdir(), prefix));
    current = options.realpath === true ? await realpath(made) : made;
  });
  afterEach(async () => {
    const dir = current;
    current = undefined;
    if (dir !== undefined) await rm(dir, REMOVE);
  });
  return {
    get dir() {
      return need();
    },
    file: (...parts) => path.join(need(), ...parts),
    async reset() {
      const dir = need();
      await rm(dir, REMOVE);
      await mkdir(dir);
    },
  };
}
