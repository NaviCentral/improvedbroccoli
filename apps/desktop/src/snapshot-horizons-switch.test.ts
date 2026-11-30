// Main's side of the snapshot horizons' test switch (docs/track-record.md). The core holds the same switch text and imports nothing from the
// desktop app, so this test reads the core's file and pins the two equal; it also reads main.ts (it needs Electron) to pin that the
// arguments reach the core's fork.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SNAPSHOT_HORIZONS_SWITCH, SNAPSHOT_HORIZONS_VARIABLE, snapshotHorizonsArgs } from './snapshot-horizons-switch';

/** A file's lines that are not comments (a constant or a call named only in a comment hands the core nothing). */
const codeLines = (url: URL): string[] =>
  readFileSync(url, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line));

describe('the snapshot horizons switch main gives the core', () => {
  it('is passed against the simulated Kalshi with a valid value, unchanged', () => {
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '20,5' }, true)).toEqual(['--improvedbroccoli-snapshot-horizons=20,5']);
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '20, 5' }, true)).toEqual(['--improvedbroccoli-snapshot-horizons=20, 5']);
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '7' }, true)).toEqual(['--improvedbroccoli-snapshot-horizons=7']);
    // 100 characters is the most passed
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '9'.repeat(100) }, true)).toEqual([`--improvedbroccoli-snapshot-horizons=${'9'.repeat(100)}`]);
  });

  it('is never passed outside the simulated Kalshi, whatever the value', () => {
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '20,5' }, false)).toEqual([]);
  });

  it('is not passed for a missing, empty, too long or odd value', () => {
    expect(snapshotHorizonsArgs({}, true)).toEqual([]);
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: undefined }, true)).toEqual([]);
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '' }, true)).toEqual([]);
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: '9'.repeat(101) }, true)).toEqual([]);
    for (const value of ['20,x', 'abc', '5;calc', '-5', '20,-5', '+5', '1e3', '5.5', '20\n5', '20,5\n', '\n20', '20\t5', '２０', '20"', '20 --x']) {
      expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS: value }, true), JSON.stringify(value)).toEqual([]);
    }
  });

  it('reads only its own variable', () => {
    expect(SNAPSHOT_HORIZONS_VARIABLE).toBe('IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS');
    expect(snapshotHorizonsArgs({ IMPROVEDBROCCOLI_SNAPSHOT_HORIZON: '20,5', improvedbroccoli_snapshot_horizons: '20,5' }, true)).toEqual([]);
  });

  it("holds the same text as the core's SNAPSHOT_HORIZONS_SWITCH", () => {
    expect(SNAPSHOT_HORIZONS_SWITCH).toBe('--improvedbroccoli-snapshot-horizons=');
    const defs = codeLines(new URL('../../../packages/core/src/track/snapshot-wiring.ts', import.meta.url))
      .map((line) => /^export const SNAPSHOT_HORIZONS_SWITCH = '([^'\\]*)';$/.exec(line.trim()))
      .filter((m) => m !== null);
    expect(defs).toHaveLength(1);
    expect(defs[0]![1]).toBe(SNAPSHOT_HORIZONS_SWITCH);
  });

  it("is given in the core's fork arguments in main.ts", () => {
    const main = codeLines(new URL('./main.ts', import.meta.url));
    expect(main.filter((l) => l.includes("import { snapshotHorizonsArgs } from './snapshot-horizons-switch';"))).toHaveLength(1);
    expect(main.filter((l) => l.includes('utilityProcess.fork('))).toHaveLength(1);
    expect(main.filter((l) => l.includes("utilityProcess.fork(path.join(__dirname, 'core.cjs'), snapshotHorizonsArgs(process.env, synthetic), "))).toHaveLength(1);
  });
});
