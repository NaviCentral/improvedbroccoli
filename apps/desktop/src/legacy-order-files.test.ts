/** The order path's leftover files (decision 53): every one there is deleted at start, with one fixed line; one that won't go is said, never thrown. */
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LEGACY_ORDER_FILES_FAILED, LEGACY_ORDER_FILES_REMOVED, nodeRemoveFile, removeLegacyOrderFiles } from './legacy-order-files';

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('removeLegacyOrderFiles', () => {
  it("deletes the latch, the order groups' file, the trading lock, the production-orders switch and a write's leftover .tmp, keeps everything else, and says so once", async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-legacy-'));
    const names = ['latch-production.json', 'order-groups-production.json', 'trading-lock-production.json', 'production-orders.json', 'order-groups-production.json.tmp', 'ledger-export.json'];
    for (const name of names) {
      await writeFile(path.join(dir, name), '{}');
    }
    const lines: string[] = [];
    await removeLegacyOrderFiles(dir, nodeRemoveFile, (l) => lines.push(l));
    expect(await readdir(dir)).toEqual(['ledger-export.json']);
    expect(lines).toEqual([LEGACY_ORDER_FILES_REMOVED]);

    lines.length = 0;
    await removeLegacyOrderFiles(dir, nodeRemoveFile, (l) => lines.push(l));
    expect(lines).toEqual([]);
  });

  it('a file that will not go is one fixed line, and the others still go', async () => {
    const lines: string[] = [];
    const tried: string[] = [];
    await removeLegacyOrderFiles(
      'X:\\nowhere',
      async (file) => {
        tried.push(path.basename(file));
        if (path.basename(file) === 'latch-production.json') throw new Error('EPERM');
        return path.basename(file) === 'production-orders.json';
      },
      (l) => lines.push(l),
    );
    expect(tried).toContain('production-orders.json');
    expect(lines).toEqual([LEGACY_ORDER_FILES_REMOVED, LEGACY_ORDER_FILES_FAILED]);
  });
});
