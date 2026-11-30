import { stat, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { useTempDir } from './temp-dir';

describe('useTempDir', () => {
  const tmp = useTempDir('improvedbroccoli-tempdir-');
  const real = useTempDir('improvedbroccoli-tempdir-real-', { realpath: true });

  it('gives a folder that exists, with paths inside it, and empties it on reset', async () => {
    await writeFile(tmp.file('a.txt'), 'x');
    expect((await stat(tmp.dir)).isDirectory()).toBe(true);
    const dir = tmp.dir;
    await tmp.reset();
    expect(tmp.dir).toBe(dir);
    await expect(stat(tmp.file('a.txt'))).rejects.toThrow();
  });

  it('with realpath, gives a folder that exists', async () => {
    expect((await stat(real.dir)).isDirectory()).toBe(true);
  });
});
