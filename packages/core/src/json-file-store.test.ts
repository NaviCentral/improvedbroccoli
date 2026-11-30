/**
 * The write steps of the safe JSON file: a file step that Windows refuses for a moment (EPERM, EBUSY, EACCES: a scanner
 * holding the new file) is tried again a few times, any other error is not, and the store's guarantees hold through the retries.
 */
import { readFile, readdir, rm, rename, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from './test-support/temp-dir';
import { JsonFileStore } from './json-file-store';

// `copyFile`, `open` and `rm` are the steps the store gives no option for, so the module is wrapped: they behave as the real ones unless a test sets `hook`.
const hook = vi.hoisted(() => ({
  access: undefined as undefined | ((file: string) => Promise<void>),
  copyFile: undefined as undefined | ((from: string, to: string) => Promise<void>),
  open: undefined as undefined | ((file: string, flags: string) => Promise<FileHandle>),
  rm: undefined as undefined | ((file: string, options?: { force?: boolean; recursive?: boolean }) => Promise<void>),
  readFile: undefined as undefined | ((file: string, encoding: BufferEncoding) => Promise<string>),
  rename: undefined as undefined | ((from: string, to: string) => Promise<void>),
  readdir: undefined as undefined | ((dir: string) => Promise<string[]>),
  actual: undefined as undefined | typeof import('node:fs/promises'),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  hook.actual = actual;
  return {
    ...actual,
    access: (file: string) => (hook.access ? hook.access(file) : actual.access(file)),
    copyFile: (from: string, to: string) => (hook.copyFile ? hook.copyFile(from, to) : actual.copyFile(from, to)),
    open: (file: string, flags: string) => (hook.open ? hook.open(file, flags) : actual.open(file, flags as 'w')),
    rm: (file: string, options?: { force?: boolean; recursive?: boolean }) => (hook.rm ? hook.rm(file, options) : actual.rm(file, options)),
    readFile: (file: string, encoding: BufferEncoding) => (hook.readFile ? hook.readFile(file, encoding) : actual.readFile(file, encoding)),
    rename: (from: string, to: string) => (hook.rename ? hook.rename(from, to) : actual.rename(from, to)),
    readdir: (dir: string) => (hook.readdir ? hook.readdir(dir) : actual.readdir(dir)),
  };
});

interface Data {
  n: number;
}
class TestStore extends JsonFileStore<Data> {
  /** `pauses`: the store's own pauses between tries (short ones by default); `null` leaves them out, so the store's default pauses apply. */
  constructor(dir: string, renameFile?: (from: string, to: string) => Promise<void>, pauses: readonly number[] | null = [1, 1, 1, 1]) {
    super({
      dir,
      file: 'test.json',
      empty: () => ({ n: 0 }),
      parse: (text) => {
        try {
          return JSON.parse(text) as Data;
        } catch {
          return undefined; // the contract: data that cannot be used is undefined, not a throw
        }
      },
      copy: (d) => ({ ...d }),
      fail: (m) => new Error(m),
      unreadableMessage: 'unreadable',
      logPrefix: 'test',
      readRetryMs: 1,
      writeRetryPausesMs: pauses ?? undefined,
      renameFile,
    });
  }
  set(n: number, backup = false): Promise<void> {
    return this.change(
      () => {
        this.data = { n };
        if (backup) this.backupDue = true;
      },
      () => undefined,
    );
  }
  get(): Promise<number> {
    return this.read(() => this.data.n);
  }
}

const errno = (code: string) => Object.assign(new Error(`${code}: secret-path`), { code });

const tmp = useTempDir('improvedbroccoli-jfs-');
beforeEach(() => {
  hook.access = undefined;
  hook.copyFile = undefined;
  hook.open = undefined;
  hook.rm = undefined;
  hook.readFile = undefined;
  hook.rename = undefined;
  hook.readdir = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  hook.access = undefined;
  hook.readFile = undefined;
  hook.rename = undefined;
  hook.readdir = undefined;
  hook.rm = undefined; // the temp folder's removal (which runs after this) must be the real one
});
const { file } = tmp;
/** A backup copy is made as `<name>.tmp` and renamed into place: the name it is made for. */
const finalName = (to: string) => to.replace(/\.tmp$/, '');
const onDisk = async (name: string): Promise<number> => (JSON.parse(await readFile(file(name), 'utf8')) as Data).n;
const names = async () => (await readdir(tmp.dir)).sort();

describe('a read that fails', () => {
  /** A `readFile` that refuses the main file `refusals` times with `code`, then reads it as it is; counts the tries on the main file. */
  function busyMain(refusals: number, code = 'EBUSY') {
    const seen = { reads: 0 };
    hook.readFile = async (f, encoding) => {
      if (path.basename(f) === 'test.json') {
        seen.reads += 1;
        if (seen.reads <= refusals) throw errno(code);
      }
      return actualFs().readFile(f, encoding);
    };
    return seen;
  }

  it('is tried again: a file that is busy for two tries is read on the third', async () => {
    await writeFile(file('test.json'), '{"n":9}');
    const seen = busyMain(2);
    const s = new TestStore(tmp.dir);
    expect(await s.get()).toBe(9);
    expect(seen.reads).toBe(3);
  });

  it('is given up after three tries: every call fails, nothing is written, and the failure is not remembered', async () => {
    await writeFile(file('test.json'), '{"n":9}');
    const seen = busyMain(Infinity);
    const s = new TestStore(tmp.dir);
    await expect(s.get()).rejects.toThrow('unreadable');
    expect(seen.reads).toBe(3);
    await expect(s.set(5)).rejects.toThrow('unreadable'); // asks again, and fails again
    expect(seen.reads).toBe(6);
    hook.readFile = undefined; // the scanner lets go
    expect(await s.get()).toBe(9); // the next call tries again and reads the real file, which was never overwritten
    expect(await onDisk('test.json')).toBe(9);
  });
});

describe('a damaged file', () => {
  it('is kept: a second damaged file does not replace the first', async () => {
    await writeFile(file('test.json'), 'first damage');
    await new TestStore(tmp.dir).get();
    await writeFile(file('test.json'), 'second damage');
    await new TestStore(tmp.dir).get();
    expect((await names()).filter((f) => f.startsWith('test.json.bad'))).toHaveLength(2);
    expect(await readFile(file('test.json.bad'), 'utf8')).toBe('first damage');
  });
});

describe('the backups of a file that is gone', () => {
  it('are tried in order: .bak, the newer one, before .bak2', async () => {
    await writeFile(file('test.json.bak'), '{"n":1}');
    await writeFile(file('test.json.bak2'), '{"n":2}');
    expect(await new TestStore(tmp.dir).get()).toBe(1);
  });

  it('are tried to the end: .bak2 is used when there is no .bak', async () => {
    await writeFile(file('test.json.bak2'), '{"n":2}');
    expect(await new TestStore(tmp.dir).get()).toBe(2);
  });
});

describe('a rename that fails for a moment', () => {
  it('is tried again and the save goes through (EPERM twice, then it works)', async () => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async (from, to) => {
      calls += 1;
      if (calls <= 2) throw errno('EPERM');
      await rename(from, to);
    });
    await s.set(5);
    expect(calls).toBe(3);
    expect(await onDisk('test.json')).toBe(5);
    expect(await names()).toEqual(['test.json']); // no temporary file left
  });

  it.each(['EBUSY', 'EACCES'])('is retried for %s too', async (code) => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async (from, to) => {
      calls += 1;
      if (calls === 1) throw errno(code);
      await rename(from, to);
    });
    await s.set(5);
    expect(await onDisk('test.json')).toBe(5);
  });

  it('gives up after five tries when it never works: the error is thrown, the temporary file is removed and the change is undone in memory', async () => {
    let failing = false;
    let calls = 0;
    const s = new TestStore(tmp.dir, async (from, to) => {
      calls += 1;
      if (failing) throw errno('EBUSY');
      await rename(from, to);
    });
    await s.set(2);
    failing = true;
    calls = 0;
    await expect(s.set(3)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(calls).toBe(5);
    expect(await names()).toEqual(['test.json']); // the temporary file is gone
    expect(await onDisk('test.json')).toBe(2);
    expect(await s.get()).toBe(2); // the change that failed is not what a reader sees
  });

  it('does not retry any other error (a full disk)', async () => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async () => {
      calls += 1;
      throw errno('ENOSPC');
    });
    await expect(s.set(5)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(calls).toBe(1);
    expect(await names()).toEqual([]);
    expect(await s.get()).toBe(0);
  });

  it('does not retry an error that has no code', async () => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async () => {
      calls += 1;
      throw new Error('EPERM: written in the text only');
    });
    await expect(s.set(5)).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe('a backup copy that fails for a moment', () => {
  it('is tried again, and the backups still rotate exactly once', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true); // .bak holds 1
    let main2bak = 0;
    hook.copyFile = async (from, to) => {
      if (finalName(to).endsWith('test.json.bak')) {
        main2bak += 1;
        if (main2bak === 1) throw errno('EACCES'); // the scanner holds the file for a moment
      }
      const { copyFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      await copyFile(from, to);
    };
    await s.set(3, true);
    expect(main2bak).toBe(2); // the failed try and the one that worked
    expect(await onDisk('test.json')).toBe(3);
    expect(await onDisk('test.json.bak')).toBe(2); // the version that was replaced
    expect(await onDisk('test.json.bak2')).toBe(1); // the one before it: not lost to a second rotation
  });

  it('is not rotated again when the rename after it gives up and the change is tried again', async () => {
    let failRename = false;
    const s = new TestStore(tmp.dir, async (from, to) => {
      if (failRename) throw errno('EBUSY');
      await rename(from, to);
    });
    await s.set(1);
    await s.set(2, true);
    failRename = true;
    await expect(s.set(3, true)).rejects.toThrow(); // rotated (.bak 2, .bak2 1), then the rename gave up
    failRename = false;
    await s.set(3, true); // must not rotate the same version again
    expect(await onDisk('test.json.bak')).toBe(2);
    expect(await onDisk('test.json.bak2')).toBe(1);
  });
});

/** The real file functions, behind the wrapper (the test's own steps must not go through `hook`). */
const actualFs = () => hook.actual as typeof import('node:fs/promises');

/** The pauses of the real timers the store asks for while `during` runs; each pause is then made 0 ms long so the test is quick. */
async function pausesAskedFor(during: () => Promise<unknown>): Promise<number[]> {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    delays.push(ms as number);
    return real(fn, 0);
  }) as unknown as typeof setTimeout);
  try {
    await during();
  } finally {
    vi.restoreAllMocks();
  }
  return delays;
}

describe('the pauses between the tries', () => {
  it('are 20, 50, 100 and 200 ms by default: five tries in all, one pause after each failed try but the last', async () => {
    let calls = 0;
    const s = new TestStore(
      tmp.dir,
      async (from, to) => {
        calls += 1;
        if (calls <= 4) throw errno('EBUSY');
        await rename(from, to);
      },
      null,
    );
    expect(await pausesAskedFor(() => s.set(5))).toEqual([20, 50, 100, 200]);
    expect(calls).toBe(5);
    expect(await onDisk('test.json')).toBe(5);
  });

  it('are only those four by default: a rename that never works is tried five times, with four pauses', async () => {
    let calls = 0;
    const s = new TestStore(
      tmp.dir,
      async () => {
        calls += 1;
        throw errno('EBUSY');
      },
      null,
    );
    const delays = await pausesAskedFor(() => s.set(5).catch(() => undefined));
    expect(delays).toEqual([20, 50, 100, 200]);
    expect(calls).toBe(5);
  });

  it('are the ones the store was given: two pauses are three tries, and no more', async () => {
    let calls = 0;
    const s = new TestStore(
      tmp.dir,
      async () => {
        calls += 1;
        throw errno('EACCES');
      },
      [7, 8],
    );
    let failed: unknown;
    const delays = await pausesAskedFor(() => s.set(5).catch((e: unknown) => (failed = e)));
    expect(delays).toEqual([7, 8]);
    expect(calls).toBe(3);
    expect(failed).toMatchObject({ code: 'EACCES' });
  });

  it('may be none: a store given no pauses tries once and throws', async () => {
    let calls = 0;
    const s = new TestStore(
      tmp.dir,
      async () => {
        calls += 1;
        throw errno('EBUSY');
      },
      [],
    );
    const delays = await pausesAskedFor(() => s.set(5).catch(() => undefined));
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });
});

describe('the temporary file that fails for a moment', () => {
  const current: { writeFile?: (d: string) => Promise<void>; sync?: () => Promise<void> } = {};
  beforeEach(() => {
    current.writeFile = undefined;
    current.sync = undefined;
  });
  /** An `open` that hands out a wrapper of the real handle, so a test can make a write or a sync fail and see that every handle is closed. */
  function watched() {
    const log = { opens: 0, closes: 0 };
    hook.open = async (f, flags) => {
      log.opens += 1;
      const real = await actualFs().open(f, flags as 'w');
      return {
        writeFile: (d: string) => (current.writeFile ? current.writeFile(d) : real.writeFile(d, 'utf8')),
        sync: () => (current.sync ? current.sync() : real.sync()),
        close: () => {
          log.closes += 1;
          return real.close();
        },
      } as unknown as FileHandle;
    };
    return log;
  }

  it('is opened again when the open is refused for a moment, and the save goes through', async () => {
    let opens = 0;
    hook.open = async (f, flags) => {
      opens += 1;
      if (opens <= 2) throw errno('EPERM');
      return actualFs().open(f, flags as 'w');
    };
    const s = new TestStore(tmp.dir);
    await s.set(5);
    expect(opens).toBe(3);
    expect(await onDisk('test.json')).toBe(5);
    expect(await names()).toEqual(['test.json']);
  });

  it('is tried five times when the open never works: the error is thrown, the old file stays and the change is undone in memory', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    let opens = 0;
    hook.open = async () => {
      opens += 1;
      throw errno('EBUSY');
    };
    await expect(s.set(2)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(opens).toBe(5);
    expect(await onDisk('test.json')).toBe(1);
    expect(await s.get()).toBe(1);
  });

  it('is not tried again for another error (a full disk)', async () => {
    let opens = 0;
    hook.open = async () => {
      opens += 1;
      throw errno('ENOSPC');
    };
    const s = new TestStore(tmp.dir);
    await expect(s.set(5)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(opens).toBe(1);
    expect(await s.get()).toBe(0);
  });

  it('is written again, from the start, when the write is refused for a moment, and every handle is closed', async () => {
    const log = watched();
    let writes = 0;
    current.writeFile = async (d) => {
      writes += 1;
      if (writes === 1) {
        await writeFile(file('test.json.tmp'), d.slice(0, 3)); // the part of the text that got through
        throw errno('EBUSY');
      }
      await writeFile(file('test.json.tmp'), d);
    };
    const s = new TestStore(tmp.dir);
    await s.set(1234);
    expect(writes).toBe(2);
    expect(log).toEqual({ opens: 2, closes: 2 });
    expect(await onDisk('test.json')).toBe(1234);
    expect(await names()).toEqual(['test.json']);
  });

  it('is synced again when the sync is refused for a moment, and every handle is closed', async () => {
    const log = watched();
    let syncs = 0;
    current.sync = async () => {
      syncs += 1;
      if (syncs === 1) throw errno('EACCES');
    };
    const s = new TestStore(tmp.dir);
    await s.set(7);
    expect(syncs).toBe(2);
    expect(log).toEqual({ opens: 2, closes: 2 });
    expect(await onDisk('test.json')).toBe(7);
  });

  it('is closed when the write gives up, and the error is thrown', async () => {
    const log = watched();
    current.writeFile = async () => {
      throw errno('ENOSPC');
    };
    const s = new TestStore(tmp.dir);
    await expect(s.set(7)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(log).toEqual({ opens: 1, closes: 1 });
  });

  it('starts from nothing: a temporary file an earlier write left is emptied, not added to', async () => {
    await writeFile(file('test.json.tmp'), '{"n": 99, "left": "over from a write that was cut off"}');
    const s = new TestStore(tmp.dir);
    await s.set(6);
    expect(await readFile(file('test.json'), 'utf8')).toBe(JSON.stringify({ n: 6 }));
  });
});

describe('the backup copies', () => {
  it('are each tried again alone: a brief failure of the copy to .bak does not make the copy to .bak2 again', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    const calls: string[] = [];
    hook.copyFile = async (from, to) => {
      calls.push(path.basename(finalName(to)));
      if (finalName(to).endsWith('.bak') && calls.filter((c) => c === 'test.json.bak').length === 1) throw errno('EBUSY');
      await actualFs().copyFile(from, to);
    };
    await s.set(3, true);
    expect(calls).toEqual(['test.json.bak2', 'test.json.bak', 'test.json.bak']);
    expect(await onDisk('test.json.bak2')).toBe(1);
    expect(await onDisk('test.json.bak')).toBe(2);
  });

  it('are tried again when the copy to .bak2 is refused for a moment', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    let to2 = 0;
    hook.copyFile = async (from, to) => {
      if (finalName(to).endsWith('.bak2')) {
        to2 += 1;
        if (to2 <= 2) throw errno('EPERM');
      }
      await actualFs().copyFile(from, to);
    };
    await s.set(3, true);
    expect(to2).toBe(3);
    expect(await onDisk('test.json.bak2')).toBe(1);
    expect(await onDisk('test.json.bak')).toBe(2);
    expect(await onDisk('test.json')).toBe(3);
  });

  it.each(['.bak2', '.bak'])('are given up after five tries when the copy to %s never works, and the change is undone', async (suffix) => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    let tries = 0;
    hook.copyFile = async (from, to) => {
      if (finalName(to).endsWith(suffix)) {
        tries += 1;
        throw errno('EBUSY');
      }
      await actualFs().copyFile(from, to);
    };
    await expect(s.set(3, true)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(tries).toBe(5);
    expect(await onDisk('test.json')).toBe(2);
    expect(await s.get()).toBe(2);
  });

  it.each(['.bak2', '.bak'])('are not tried again for another error: a copy to %s that fails (a full disk) fails the save at once', async (suffix) => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    let tries = 0;
    hook.copyFile = async (from, to) => {
      if (finalName(to).endsWith(suffix)) {
        tries += 1;
        throw errno('ENOSPC');
      }
      await actualFs().copyFile(from, to);
    };
    await expect(s.set(3, true)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(tries).toBe(1);
    expect(await onDisk('test.json')).toBe(2);
  });

  it('have nothing to copy at first: the first save that asks for a backup (no main file, no .bak) works', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1, true);
    expect(await onDisk('test.json')).toBe(1);
    expect(await names()).toEqual(['test.json']);
    await s.set(2, true); // now .bak has nothing before it
    expect(await onDisk('test.json.bak')).toBe(1);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('copy the older backup first: .bak2 gets what .bak held, then .bak gets the main file', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    await s.set(3, true);
    expect(await onDisk('test.json.bak')).toBe(2);
    expect(await onDisk('test.json.bak2')).toBe(1);
  });
});

describe('the rename over the main file', () => {
  it('is tried again alone: the temporary file and the backups are not made again', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    let opens = 0;
    let copies = 0;
    hook.open = async (f, flags) => {
      if (flags === 'w') opens += 1; // the temporary file (the backup copies open their copy only to flush it)
      return actualFs().open(f, flags as 'w');
    };
    hook.copyFile = async (from, to) => {
      copies += 1;
      await actualFs().copyFile(from, to);
    };
    let tries = 0;
    const flaky = new TestStore(tmp.dir, async (from, to) => {
      tries += 1;
      if (tries <= 2) throw errno('EBUSY');
      await rename(from, to);
    });
    await flaky.set(3, true);
    expect({ opens, copies, tries }).toEqual({ opens: 1, copies: 2, tries: 3 });
    expect(await onDisk('test.json')).toBe(3);
  });

  it('keeps the temporary file between tries, and removes it only when the last try has failed', async () => {
    let calls = 0;
    const seen: string[][] = [];
    const s = new TestStore(tmp.dir, async () => {
      calls += 1;
      seen.push(await names());
      throw errno('EPERM');
    });
    await expect(s.set(1)).rejects.toMatchObject({ code: 'EPERM' });
    expect(calls).toBe(5);
    expect(seen.every((n) => n.includes('test.json.tmp'))).toBe(true);
    expect(await names()).toEqual([]);
  });

  it('removes the temporary file after a failure that is not retried, and throws that failure', async () => {
    const s = new TestStore(tmp.dir, async () => {
      throw errno('ENOSPC');
    });
    await expect(s.set(1)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await names()).toEqual([]);
  });

  it('throws the error of the rename when removing the temporary file fails too, and the change is still undone', async () => {
    let failing = false;
    const s = new TestStore(tmp.dir, async (from, to) => {
      if (failing) throw errno('EBUSY');
      await rename(from, to);
    });
    await s.set(2);
    failing = true;
    const removals: string[] = [];
    hook.rm = async (f) => {
      removals.push(path.basename(f));
      throw errno('EPERM'); // the scanner that holds the file for the rename holds it for the removal too
    };
    await expect(s.set(3)).rejects.toMatchObject({ code: 'EBUSY' }); // the rename's error, not the removal's
    expect(removals).toEqual(['test.json.tmp']);
    hook.rm = undefined;
    expect(await onDisk('test.json')).toBe(2);
    expect(await s.get()).toBe(2); // the change that failed is not what a reader sees
    failing = false;
    await s.set(4); // the temporary file that was left is emptied by the next write's open, and the store goes on
    expect(await onDisk('test.json')).toBe(4);
    expect(await names()).toEqual(['test.json']);
  });

  it('throws its own error even when the temporary file is already gone', async () => {
    const s = new TestStore(tmp.dir, async (from) => {
      await rm(from);
      throw errno('ENOSPC');
    });
    await expect(s.set(1)).rejects.toMatchObject({ code: 'ENOSPC' });
  });
});

describe('which errors are retried, and which error is thrown at the end', () => {
  it.each(['EPERM', 'EBUSY', 'EACCES'])('retries %s on every file step: the temporary file, both copies and the rename', async (code) => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    const steps = { open: 0, bak2: 0, bak: 0, rename: 0 };
    hook.open = async (f, flags) => {
      if (flags !== 'w') return actualFs().open(f, flags as 'r+'); // flushing a backup copy
      steps.open += 1;
      if (steps.open === 1) throw errno(code);
      return actualFs().open(f, flags as 'w');
    };
    hook.copyFile = async (from, to) => {
      const key = finalName(to).endsWith('.bak2') ? 'bak2' : 'bak';
      steps[key] += 1;
      if (steps[key] === 1) throw errno(code);
      await actualFs().copyFile(from, to);
    };
    const t = new TestStore(tmp.dir, async (from, to) => {
      steps.rename += 1;
      if (steps.rename === 1) throw errno(code);
      await rename(from, to);
    });
    await t.set(3, true);
    expect(steps).toEqual({ open: 2, bak2: 2, bak: 2, rename: 2 });
    expect(await onDisk('test.json')).toBe(3);
  });

  it.each(['ENOSPC', 'ENOENT', 'EIO', 'EEXIST', 'EMFILE', 'ENOTEMPTY', 'EROFS', 'eperm', 'Ebusy'])('does not retry %s', async (code) => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async () => {
      calls += 1;
      throw errno(code);
    });
    await expect(s.set(5)).rejects.toMatchObject({ code });
    expect(calls).toBe(1);
  });

  it('throws the error of the last try, not the first', async () => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async () => {
      calls += 1;
      throw Object.assign(new Error(`try ${calls}`), { code: 'EBUSY' });
    });
    await expect(s.set(5)).rejects.toThrow('try 5');
  });

  it('throws an error that is not brief as it is, after brief ones', async () => {
    let calls = 0;
    const s = new TestStore(tmp.dir, async () => {
      calls += 1;
      throw calls < 3 ? errno('EBUSY') : errno('ENOSPC');
    });
    await expect(s.set(5)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(calls).toBe(3);
  });
});

describe('a damaged .bak', () => {
  it('is not copied over a good .bak2, and the save still goes through', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true); // .bak 1
    await s.set(3, true); // .bak 2, .bak2 1
    await writeFile(file('test.json.bak'), '{"n":'); // a crash left half of a copy
    await s.set(4, true);
    expect(await onDisk('test.json.bak2')).toBe(1); // the good one is kept
    expect(await onDisk('test.json.bak')).toBe(3); // the version replaced
    expect(await onDisk('test.json')).toBe(4);
    await s.set(5, true); // .bak is good again, so the rotation works as before
    expect(await onDisk('test.json.bak2')).toBe(3);
    expect(await onDisk('test.json.bak')).toBe(4);
  });

  it('a good .bak still rotates over .bak2', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    await s.set(3, true);
    expect(await onDisk('test.json.bak2')).toBe(1);
    expect(await onDisk('test.json.bak')).toBe(2);
  });

  it('a .bak that cannot be read for a moment is read again, and the rotation goes on', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    await s.set(3, true); // .bak 2, .bak2 1
    let reads = 0;
    hook.readFile = async (f, encoding) => {
      if (f.endsWith('.bak')) {
        reads += 1;
        if (reads <= 2) throw errno('EBUSY');
      }
      return actualFs().readFile(f, encoding);
    };
    await s.set(4, true);
    expect(reads).toBe(3);
    expect(await onDisk('test.json.bak2')).toBe(2);
    expect(await onDisk('test.json.bak')).toBe(3);
    expect(await onDisk('test.json')).toBe(4);
  });

  it.each(['EBUSY', 'EPERM', 'EACCES'])('a .bak that still cannot be read after the tries (%s) keeps both backups, and the save goes through', async (code) => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    await s.set(3, true); // .bak 2, .bak2 1
    let reads = 0;
    hook.readFile = async (f, encoding) => {
      if (f.endsWith('.bak')) {
        reads += 1;
        throw errno(code);
      }
      return actualFs().readFile(f, encoding);
    };
    await s.set(4, true);
    hook.readFile = undefined;
    expect(reads).toBe(3);
    expect(await onDisk('test.json.bak2')).toBe(1);
    expect(await onDisk('test.json.bak')).toBe(2); // not replaced either
    expect(await onDisk('test.json')).toBe(4);
    await s.set(5, true); // the next change that asks for a backup tries again
    expect(await onDisk('test.json.bak2')).toBe(2);
    expect(await onDisk('test.json.bak')).toBe(4);
  });

  it('a .bak that is not there is not an unreadable one: the main file becomes .bak', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    expect(await onDisk('test.json.bak')).toBe(1);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('copies are flushed: each backup copy is synced before it is renamed into place, the older one first', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true);
    const events: string[] = [];
    hook.open = async (f, flags) => {
      const real = await actualFs().open(f, flags as 'w');
      const name = path.basename(f);
      return {
        writeFile: (d: string) => real.writeFile(d, 'utf8'),
        sync: () => {
          events.push(`sync ${name}`);
          return real.sync();
        },
        close: () => real.close(),
      } as unknown as FileHandle;
    };
    hook.rename = async (from, to) => {
      events.push(`rename ${path.basename(from)} -> ${path.basename(to)}`);
      await actualFs().rename(from, to);
    };
    await s.set(3, true);
    const backups = events.filter((e) => e.includes('.bak'));
    expect(backups).toEqual([
      'sync test.json.bak2.tmp',
      'rename test.json.bak2.tmp -> test.json.bak2',
      'sync test.json.bak.tmp',
      'rename test.json.bak.tmp -> test.json.bak',
    ]);
    expect(await onDisk('test.json.bak2')).toBe(1);
    expect(await onDisk('test.json.bak')).toBe(2);
    expect(await names()).toEqual(['test.json', 'test.json.bak', 'test.json.bak2']);
  });

  describe('a copy that fails after the file was copied', () => {
    /** Two good backups (.bak 2, .bak2 1) and the main file at 3. */
    async function twoBackups() {
      const s = new TestStore(tmp.dir);
      await s.set(1);
      await s.set(2, true);
      await s.set(3, true);
      return s;
    }
    const stage = [
      ['the flush cannot be opened', 'open'],
      ['the flush fails', 'sync'],
    ] as const;

    it.each(stage)('%s while .bak2 is made: .bak and .bak2 stay as they were, no temporary file is left, the change is undone', async (_name, step) => {
      const s = await twoBackups();
      hook.open = async (f, flags) => {
        if (flags !== 'r+') return actualFs().open(f, flags as 'w');
        if (step === 'open') throw errno('ENOSPC');
        const real = await actualFs().open(f, 'r+');
        return {
          sync: async () => {
            throw errno('EIO');
          },
          close: () => real.close(),
        } as unknown as FileHandle;
      };
      await expect(s.set(4, true)).rejects.toMatchObject({ code: step === 'open' ? 'ENOSPC' : 'EIO' });
      hook.open = undefined;
      expect(await onDisk('test.json.bak2')).toBe(1);
      expect(await onDisk('test.json.bak')).toBe(2);
      expect(await onDisk('test.json')).toBe(3);
      expect(await s.get()).toBe(3);
      expect(await names()).toEqual(['test.json', 'test.json.bak', 'test.json.bak2', 'test.json.tmp']); // no backup temporary file (the main file's own is emptied by the next write)
    });

    it.each(stage)('%s while .bak is made (.bak2 done): .bak is the old one, no temporary file is left', async (_name, step) => {
      const s = await twoBackups();
      hook.open = async (f, flags) => {
        if (flags !== 'r+' || !path.basename(f).startsWith('test.json.bak.')) return actualFs().open(f, flags as 'w');
        if (step === 'open') throw errno('ENOSPC');
        const real = await actualFs().open(f, 'r+');
        return {
          sync: async () => {
            throw errno('EIO');
          },
          close: () => real.close(),
        } as unknown as FileHandle;
      };
      await expect(s.set(4, true)).rejects.toThrow();
      hook.open = undefined;
      expect(await onDisk('test.json.bak')).toBe(2); // never replaced by a copy that was not flushed
      expect(await onDisk('test.json')).toBe(3);
      expect(await names()).toEqual(['test.json', 'test.json.bak', 'test.json.bak2', 'test.json.tmp']);
    });

    it('a flush that is refused for a moment is tried again, and the copy goes through', async () => {
      const s = await twoBackups();
      let syncs = 0;
      hook.open = async (f, flags) => {
        const real = await actualFs().open(f, flags as 'w');
        if (flags !== 'r+') return real;
        return {
          sync: () => {
            syncs += 1;
            if (syncs === 1) throw errno('EBUSY');
            return real.sync();
          },
          close: () => real.close(),
        } as unknown as FileHandle;
      };
      await s.set(4, true);
      expect(await onDisk('test.json.bak2')).toBe(2);
      expect(await onDisk('test.json.bak')).toBe(3);
      expect(await names()).toEqual(['test.json', 'test.json.bak', 'test.json.bak2']);
    });

    it('a rename into place that never works leaves the old backup and removes the temporary file', async () => {
      const s = await twoBackups();
      hook.rename = async (from, to) => {
        if (path.basename(to) === 'test.json.bak2') throw errno('EBUSY');
        await actualFs().rename(from, to);
      };
      await expect(s.set(4, true)).rejects.toMatchObject({ code: 'EBUSY' });
      hook.rename = undefined;
      expect(await onDisk('test.json.bak2')).toBe(1);
      expect(await onDisk('test.json.bak')).toBe(2);
      expect(await names()).toEqual(['test.json', 'test.json.bak', 'test.json.bak2', 'test.json.tmp']); // no backup temporary file (the main file's own is emptied by the next write)
    });
  });
});

describe('copyMainToBackup', () => {
  it('copies the main file to .bak, flushed, and says so', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    expect(await s.copyMainToBackup()).toBe(true);
    expect(await onDisk('test.json.bak')).toBe(1);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('replaces an older .bak and leaves .bak2 alone', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true); // .bak 1
    await s.set(3);
    expect(await s.copyMainToBackup()).toBe(true);
    expect(await onDisk('test.json.bak')).toBe(3);
    await expect(names()).resolves.toEqual(['test.json', 'test.json.bak']);
  });

  it('says false, and does not throw, when there is no main file', async () => {
    const s = new TestStore(tmp.dir);
    expect(await s.copyMainToBackup()).toBe(false);
    expect(await names()).toEqual([]);
  });

  it('is tried again for a brief failure', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    let copies = 0;
    hook.copyFile = async (from, to) => {
      copies += 1;
      if (copies === 1) throw errno('EBUSY');
      await actualFs().copyFile(from, to);
    };
    expect(await s.copyMainToBackup()).toBe(true);
    expect(copies).toBe(2);
    expect(await onDisk('test.json.bak')).toBe(1);
  });

  it('says false, and does not throw, when the copy fails; the old .bak is kept and no temporary file is left', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true); // .bak 1
    hook.open = async (f, flags) => {
      if (flags === 'r+') throw errno('ENOSPC');
      return actualFs().open(f, flags as 'w');
    };
    expect(await s.copyMainToBackup()).toBe(false);
    hook.open = undefined;
    expect(await onDisk('test.json.bak')).toBe(1);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('with onlyWhenNoBackup, says false and keeps the .bak it finds as it is', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true); // .bak 1
    expect(await s.copyMainToBackup({ onlyWhenNoBackup: true })).toBe(false);
    expect(await onDisk('test.json.bak')).toBe(1);
    expect(await onDisk('test.json')).toBe(2);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('with onlyWhenNoBackup and no .bak, copies the main file to .bak and says so', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    expect(await names()).toEqual(['test.json']);
    expect(await s.copyMainToBackup({ onlyWhenNoBackup: true })).toBe(true);
    expect(await onDisk('test.json.bak')).toBe(1);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('with onlyWhenNoBackup and a .bak that cannot be looked at, says false and leaves that .bak alone', async () => {
    const s = new TestStore(tmp.dir);
    await s.set(1);
    await s.set(2, true); // .bak 1
    const looked: string[] = [];
    hook.access = async (f) => {
      if (f.endsWith('.bak')) {
        looked.push(f);
        throw errno('EPERM');
      }
      await actualFs().access(f);
    };
    expect(await s.copyMainToBackup({ onlyWhenNoBackup: true })).toBe(false);
    hook.access = undefined;
    expect(looked).toHaveLength(1); // the store did look at the .bak, and could not tell
    expect(await onDisk('test.json.bak')).toBe(1); // nothing was copied over it
    expect(await onDisk('test.json')).toBe(2);
    expect(await names()).toEqual(['test.json', 'test.json.bak']);
  });

  it('waits for the changes asked for before it', async () => {
    const s = new TestStore(tmp.dir);
    const change = s.set(7);
    expect(await s.copyMainToBackup()).toBe(true);
    await change;
    expect(await onDisk('test.json.bak')).toBe(7);
  });
});

describe('a damage that is still there at the next start', () => {
  it('is told again (started-empty) until a save, when only the .bad file is left', async () => {
    await writeFile(file('test.json'), 'not json');
    const first = new TestStore(tmp.dir);
    expect(await first.get()).toBe(0);
    expect(first['notice']).toBe('started-empty');
    const second = new TestStore(tmp.dir); // the app is closed and opened again with no save in between
    expect(await second.get()).toBe(0);
    expect(second['notice']).toBe('started-empty');
    await second.set(5); // the owner's next save
    const third = new TestStore(tmp.dir);
    expect(await third.get()).toBe(5);
    expect(third['notice']).toBeUndefined();
  });

  it('is told again (restored-from-backup) when a backup was used and nothing was saved since', async () => {
    await writeFile(file('test.json'), 'not json');
    await writeFile(file('test.json.bak'), '{"n":7}');
    expect(await new TestStore(tmp.dir).get()).toBe(7);
    const second = new TestStore(tmp.dir);
    expect(await second.get()).toBe(7);
    expect(second['notice']).toBe('restored-from-backup');
    await second.set(8);
    const third = new TestStore(tmp.dir);
    expect(await third.get()).toBe(8);
    expect(third['notice']).toBeUndefined();
  });

  it('is not invented: a first start, and a start with no .bad file, give no notice', async () => {
    const s = new TestStore(tmp.dir);
    await s.get();
    expect(s['notice']).toBeUndefined();
    await writeFile(file('test.json.bak'), '{"n":7}'); // a backup alone is not a damage
    await rm(file('test.json'), { force: true });
    const t = new TestStore(tmp.dir);
    expect(await t.get()).toBe(7);
    expect(t['notice']).toBeUndefined();
  });

  it('a folder listing that fails once is tried again, and the notice is still given', async () => {
    await writeFile(file('test.json.bad'), 'not json');
    let lists = 0;
    hook.readdir = async (dir) => {
      lists += 1;
      if (lists === 1) throw errno('EBUSY');
      return actualFs().readdir(dir);
    };
    const s = new TestStore(tmp.dir);
    expect(await s.get()).toBe(0);
    expect(lists).toBe(2);
    expect(s['notice']).toBe('started-empty');
  });

  it('a folder listing that never works fails the read after three tries, writes nothing, and is tried again by the next call', async () => {
    await writeFile(file('test.json.bad'), 'not json');
    let lists = 0;
    hook.readdir = async () => {
      lists += 1;
      throw errno('EIO');
    };
    const s = new TestStore(tmp.dir);
    await expect(s.get()).rejects.toThrow('unreadable');
    expect(lists).toBe(3);
    await expect(s.set(5)).rejects.toThrow('unreadable');
    hook.readdir = undefined;
    expect(await s.get()).toBe(0);
    expect(s['notice']).toBe('started-empty');
    expect(await names()).toEqual(['test.json.bad']);
  });

  it('counts a .bad-<time> file too', async () => {
    await writeFile(file('test.json.bad-123'), 'not json');
    const s = new TestStore(tmp.dir);
    await s.get();
    expect(s['notice']).toBe('started-empty');
  });
});
