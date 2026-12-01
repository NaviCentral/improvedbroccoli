import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodeStateFileIo, type NodeStateFsDeps } from './state-file-node-io';

type Fail = { write?: Error; sync?: Error; close?: Error };

function fakes(fail: Fail = {}) {
  const calls: string[] = [];
  const deps: NodeStateFsDeps = {
    open: async (path, flags) => {
      calls.push(`open ${path} ${flags}`);
      return {
        writeFile: async (text, enc) => {
          calls.push(`write ${text} ${enc}`);
          if (fail.write) throw fail.write;
        },
        sync: async () => {
          calls.push('sync');
          if (fail.sync) throw fail.sync;
        },
        close: async () => {
          calls.push('close');
          if (fail.close) throw fail.close;
        },
      };
    },
    readFile: async (path, enc) => {
      calls.push(`read ${path} ${enc}`);
      return 'text';
    },
    readFileSync: (path, enc) => {
      calls.push(`readSync ${path} ${enc}`);
      return 'text';
    },
    rename: async (from, to) => void calls.push(`rename ${from} ${to}`),
    unlink: async (path) => void calls.push(`unlink ${path}`),
    openSync: (path, flags) => {
      calls.push(`openSync ${path} ${flags}`);
      return 7;
    },
    writeFileSync: (fd, text, enc) => {
      calls.push(`writeSync ${fd} ${text} ${enc}`);
      if (fail.write) throw fail.write;
    },
    fsyncSync: (fd) => {
      calls.push(`fsync ${fd}`);
      if (fail.sync) throw fail.sync;
    },
    closeSync: (fd) => {
      calls.push(`closeSync ${fd}`);
      if (fail.close) throw fail.close;
    },
    unlinkSync: (path) => void calls.push(`unlinkSync ${path}`),
  };
  return { deps, calls };
}

const coded = (code: string) => Object.assign(new Error(code), { code });

describe('the state file operations: writeFile', () => {
  it('opens, writes, flushes, then closes, in that order', async () => {
    const f = fakes();
    await createNodeStateFileIo(f.deps).writeFile('a.tmp', 'T');
    expect(f.calls).toEqual(['open a.tmp w', 'write T utf8', 'sync', 'close']);
  });

  it('closes when the write throws, and rejects with that error', async () => {
    const err = coded('ENOSPC');
    const f = fakes({ write: err });
    await expect(createNodeStateFileIo(f.deps).writeFile('a', 'T')).rejects.toBe(err);
    expect(f.calls).toEqual(['open a w', 'write T utf8', 'close']);
  });

  it('closes when the flush throws, and rejects with that error', async () => {
    const err = coded('EIO');
    const f = fakes({ sync: err });
    await expect(createNodeStateFileIo(f.deps).writeFile('a', 'T')).rejects.toBe(err);
    expect(f.calls).toEqual(['open a w', 'write T utf8', 'sync', 'close']);
  });

  it('rejects with the write error, not the close error, when both fail', async () => {
    const first = coded('EBUSY');
    const f = fakes({ write: first, close: coded('EIO') });
    await expect(createNodeStateFileIo(f.deps).writeFile('a', 'T')).rejects.toBe(first);
    expect(f.calls).toEqual(['open a w', 'write T utf8', 'close']);
  });

  it('rejects with the flush error, not the close error, when both fail', async () => {
    const first = coded('ENOSPC');
    const f = fakes({ sync: first, close: coded('EIO') });
    await expect(createNodeStateFileIo(f.deps).writeFile('a', 'T')).rejects.toBe(first);
    expect(f.calls).toEqual(['open a w', 'write T utf8', 'sync', 'close']);
  });

  it('rejects when the close fails after a good write', async () => {
    const err = coded('EIO');
    const f = fakes({ close: err });
    await expect(createNodeStateFileIo(f.deps).writeFile('a', 'T')).rejects.toBe(err);
  });

  it('rejects when the open fails, and does not try to close', async () => {
    const err = coded('EBUSY');
    const f = fakes();
    f.deps.open = async () => {
      throw err;
    };
    await expect(createNodeStateFileIo(f.deps).writeFile('a', 'T')).rejects.toBe(err);
    expect(f.calls).toEqual([]);
  });
});

describe('the state file operations: writeFileSync', () => {
  it('opens, writes, flushes, then closes, in that order', () => {
    const f = fakes();
    createNodeStateFileIo(f.deps).writeFileSync('a.tmp', 'T');
    expect(f.calls).toEqual(['openSync a.tmp w', 'writeSync 7 T utf8', 'fsync 7', 'closeSync 7']);
  });

  it('closes when the write throws, and throws that error', () => {
    const err = coded('ENOSPC');
    const f = fakes({ write: err });
    expect(() => createNodeStateFileIo(f.deps).writeFileSync('a', 'T')).toThrow(err);
    expect(f.calls).toEqual(['openSync a w', 'writeSync 7 T utf8', 'closeSync 7']);
  });

  it('closes when the flush throws, and throws that error', () => {
    const err = coded('EIO');
    const f = fakes({ sync: err });
    expect(() => createNodeStateFileIo(f.deps).writeFileSync('a', 'T')).toThrow(err);
    expect(f.calls).toEqual(['openSync a w', 'writeSync 7 T utf8', 'fsync 7', 'closeSync 7']);
  });

  it('throws the write error, not the close error, when both fail', () => {
    const first = coded('EBUSY');
    const f = fakes({ write: first, close: coded('EIO') });
    let thrown: unknown;
    try {
      createNodeStateFileIo(f.deps).writeFileSync('a', 'T');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(first);
    expect(f.calls).toEqual(['openSync a w', 'writeSync 7 T utf8', 'closeSync 7']);
  });

  it('throws the flush error, not the close error, when both fail', () => {
    const first = coded('ENOSPC');
    const f = fakes({ sync: first, close: coded('EIO') });
    let thrown: unknown;
    try {
      createNodeStateFileIo(f.deps).writeFileSync('a', 'T');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(first);
    expect(f.calls).toEqual(['openSync a w', 'writeSync 7 T utf8', 'fsync 7', 'closeSync 7']);
  });

  it('throws when the close fails after a good write', () => {
    const err = coded('EIO');
    const f = fakes({ close: err });
    expect(() => createNodeStateFileIo(f.deps).writeFileSync('a', 'T')).toThrow(err);
  });
});

describe('the state file operations: the rest', () => {
  it('reads as utf8', async () => {
    const f = fakes();
    expect(await createNodeStateFileIo(f.deps).readFile('a')).toBe('text');
    expect(f.calls).toEqual(['read a utf8']);
  });

  it('reads synchronously as utf8', () => {
    const f = fakes();
    expect(createNodeStateFileIo(f.deps).readFileSync('a')).toBe('text');
    expect(f.calls).toEqual(['readSync a utf8']);
  });

  it('renames from the first path to the second', async () => {
    const f = fakes();
    await createNodeStateFileIo(f.deps).rename('from', 'to');
    expect(f.calls).toEqual(['rename from to']);
  });

  it('unlinks, async and sync', async () => {
    const f = fakes();
    const io = createNodeStateFileIo(f.deps);
    await io.unlink('a');
    io.unlinkSync('b');
    expect(f.calls).toEqual(['unlink a', 'unlinkSync b']);
  });

  it('passes errors through with their code', async () => {
    const f = fakes();
    f.deps.readFile = async () => {
      throw coded('ENOENT');
    };
    f.deps.readFileSync = () => {
      throw coded('EISDIR');
    };
    f.deps.rename = async () => {
      throw coded('EPERM');
    };
    f.deps.unlink = async () => {
      throw coded('EBUSY');
    };
    f.deps.unlinkSync = () => {
      throw coded('EACCES');
    };
    const io = createNodeStateFileIo(f.deps);
    await expect(io.readFile('a')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(() => io.readFileSync('a')).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    await expect(io.rename('a', 'b')).rejects.toMatchObject({ code: 'EPERM' });
    await expect(io.unlink('a')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(() => io.unlinkSync('a')).toThrow(expect.objectContaining({ code: 'EACCES' }));
  });
});

describe('the state file operations on the real disk', () => {
  it('writes, reads back, renames and removes files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'improvedbroccoli-state-file-io-'));
    try {
      const io = createNodeStateFileIo();
      const a = join(dir, 'a.tmp');
      const b = join(dir, 'b.json');
      await io.writeFile(a, '{"locked":true}');
      expect(await io.readFile(a)).toBe('{"locked":true}');
      expect(io.readFileSync(a)).toBe('{"locked":true}');
      await io.rename(a, b);
      await expect(stat(a)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(b, 'utf8')).toBe('{"locked":true}');
      io.writeFileSync(b, 'second é');
      expect(await io.readFile(b)).toBe('second é');
      expect(io.readFileSync(b)).toBe('second é');
      io.unlinkSync(b);
      await expect(io.readFile(b)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(() => io.readFileSync(b)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      await writeFile(a, 'x');
      await io.unlink(a);
      await expect(io.unlink(a)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
