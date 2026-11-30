import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { breaches, budgetOf, count, isMoneyPath, TEST_LINE_CEILINGS } from './budgets.mts';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'budgets.mts');

describe('the test budgets (Kenning\'s decisions 23 and 47)', () => {
  it('leaves the money path out of both sides, by folder and by name', () => {
    for (const f of ['packages/core/src/gateway/exposure.ts', 'packages/core/src/ledger/order-events.test.ts', 'packages/ui/src/ticket/Ticket.tsx',
      'apps/desktop/src/kill-switch.ts', 'packages/protocol/src/index.ts']) expect(isMoneyPath(f)).toBe(true);
    for (const f of ['packages/ui/src/LadderPanel.tsx', 'packages/core/src/candle-service.test.ts']) expect(isMoneyPath(f)).toBe(false);
    const counts = count([
      { path: 'packages/core/src/candle-service.ts', lines: 100 },
      { path: 'packages/core/src/candle-service.test.ts', lines: 150 },
      { path: 'packages/core/src/gateway/gateway.ts', lines: 10 },
      { path: 'packages/core/src/gateway/gateway-send.test.ts', lines: 5000 },
    ]);
    expect(counts).toEqual([{ name: 'packages/core', source: 100, tests: 150 }]);
  });

  it('puts funding on the money path, by folder and by name (Kenning\'s decision 47)', () => {
    for (const f of ['packages/core/src/funding/plan.ts', 'packages/core/src/funding/plan.test.ts', 'packages/core/src/shard-funding.ts',
      'apps/desktop/src/funding-ipc.test.ts']) expect(isMoneyPath(f)).toBe(true);
    expect(count([{ path: 'packages/core/src/funding/plan.test.ts', lines: 900 }, { path: 'packages/core/src/funding-check.ts', lines: 90 }])).toEqual([]);
  });

  it('passes a package at or under its ceiling and breaches one line over', () => {
    const ceilings = { 'packages/ui': 150 };
    expect(budgetOf({ name: 'packages/ui', source: 100, tests: 0 }, ceilings)).toBe(150);
    expect(breaches([{ name: 'packages/ui', source: 100, tests: 150 }], undefined, ceilings)).toEqual([]);
    expect(breaches([{ name: 'packages/ui', source: 100, tests: 151 }], undefined, ceilings))
      .toEqual(['packages/ui: 151 test lines against a budget of 150 (its ceiling, Kenning\'s decision 47)']);
  });

  it('uses the source lines when they are larger than the ceiling', () => {
    expect(budgetOf({ name: 'packages/ui', source: 200, tests: 0 }, { 'packages/ui': 150 })).toBe(200);
    expect(breaches([{ name: 'packages/ui', source: 200, tests: 200 }], undefined, { 'packages/ui': 150 })).toEqual([]);
  });

  it('keeps a package without a ceiling at test lines at or below source lines', () => {
    const counts = [{ name: 'tools', source: 100, tests: 100 }, { name: 'packages/new', source: 100, tests: 101 }];
    expect(breaches(counts, 59, {})).toEqual(['packages/new: 101 test lines against a budget of 100 (its source lines)']);
    expect(TEST_LINE_CEILINGS['packages/new']).toBeUndefined();
  });

  it('breaches unit tests of a minute or more', () => {
    expect(breaches([], 59)).toEqual([]);
    expect(breaches([], 60)).toEqual(['the unit tests took 60 s (the budget is under 60)']);
  });

  it('exits 1 over a minute under --enforce, and only reports without it', () => {
    const run = (...args: string[]) => spawnSync('node', [script, ...args], { encoding: 'utf8' });
    const enforced = run('--enforce', '--test-seconds', '61');
    expect(enforced.status).toBe(1);
    expect(enforced.stdout).toContain('over: the unit tests took 61 s');
    const reported = run('--test-seconds', '61');
    expect(reported.status).toBe(0);
    expect(reported.stdout).toContain('over: the unit tests took 61 s');
  });
});
