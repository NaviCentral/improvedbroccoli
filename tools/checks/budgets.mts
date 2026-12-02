/**
 * The test budgets (Kenning's decision 23), whose time and line limits are kept as carried (fluffyfiesta's decision 21):
 * the unit tests finish in under a minute on the primary workstation, and outside the money path a package's test lines stay at or
 * below its source lines. Raising a budget is the owner's decision.
 *
 *   node tools/checks/budgets.mts                       reports the line budgets
 *   node tools/checks/budgets.mts --test-seconds 22     also reports the unit tests' time (the pre-push hook measures it)
 *   node tools/checks/budgets.mts --enforce ...         exits 1 on a breach
 *
 * Kenning's decision 47 (2026-11-23): the non-money tests are frozen at their size of that day instead of pruned. Each package whose test
 * lines then passed its source lines has a ceiling (TEST_LINE_CEILINGS); its line budget is the larger of its source lines and its
 * ceiling, and a package with no ceiling keeps test lines at or below source lines. The pre-push hook passes `--enforce`, so a breach
 * of the line budgets or of the unit tests' minute stops the push. Funding (Kenning's decision 42) is on the money path. The money path (Kenning's decision 21's list: the gateway and limits, the money arithmetic, the committed-orders
 * store, order groups, the kill switch with its triggers (the tray and hotkey) and main's files of its order groups (the latch's until decision 43), the order write queue, reconciliation, packages
 * and the fill policy, the ledger, and the ticket and the account panel's Cancel, which guard money directly) is left out of both
 * sides of the count: its tests come over whole. A package is each folder under `packages/` and `apps/`, and `tools/`; the
 * Playwright scripts count with `packages/ui`. Lines are counted in .ts, .tsx and .mts files; a test file is one named *.test.* or
 * *.e2e.ts, a helper only tests import (under a `test-support` folder, *-test-support.*, fixtures.*, testing.* or test-helpers.*).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globToRegExp } from './guarded.mts';

/** The money path, by folder and by name, wherever its files land. */
export const MONEY_PATH = [
  'packages/core/src/gateway/**',
  'packages/core/src/money.*',
  'packages/core/src/pricing/fees.*',
  'packages/core/src/order-group/**',
  'packages/core/src/kill-switch/**',
  'packages/core/src/reconcile/**',
  'packages/core/src/ledger/**',
  'packages/core/src/account/**',
  'packages/core/src/funding/**',
  'packages/core/src/kalshi/orders*',
  'packages/core/src/kalshi/positions*',
  'packages/core/src/kalshi/fills*',
  'packages/core/src/kalshi/balance*',
  'packages/core/src/kalshi/portfolio*',
  'packages/core/src/kalshi/netting*',
  'packages/core/src/live/private-*',
  'packages/protocol/**',
  'packages/ui/src/ticket/**',
  'packages/ui/src/request-client*',
  'packages/ui/src/account/**',
  'packages/core/src/kalshi/priority-writer*',
  'apps/desktop/src/tray*',
  'apps/desktop/src/hotkey*',
  '**/*gateway*',
  '**/*ticket*',
  '**/*kill-switch*',
  'apps/desktop/src/state-file*',
  'apps/desktop/src/order-groups-*',
  '**/*ledger*',
  '**/*order-group*',
  '**/*reconcil*',
  '**/*caps*',
  '**/*trading-lock*',
  '**/*balance-ceiling*',
  '**/*funding*',
  // The perps money path (decisions 12 to 15 and 30 to 32), guarded beside it.
  'packages/core/src/kalshi/margin-account*',
  'packages/core/src/perps/**',
  // The perps side's wiring in the core and main's margin group follow (decision 46, the owner's 96a and 104a).
  'packages/core/src/core-control-perps*',
  'apps/desktop/src/margin-group-known*',
  // The money key's code: it holds the key that places orders and moves cash, and makes the perps subaccount (decision 50, the
  // owner's 124a).
  'packages/kalshi-keys/**',
  'apps/desktop/src/key-*',
].map(globToRegExp);

/**
 * Per package, the non-money test lines it had on 2026-11-23, measured after funding joined the money path (Kenning's decision 47). A package's
 * line budget is the larger of its source lines and its ceiling. Raising a ceiling, or adding one, is the owner's decision
 * (Kenning's decision 47); lowering one is fine whenever tests are pruned.
 */
export const TEST_LINE_CEILINGS: Readonly<Record<string, number>> = {
  // Raised by 50 each on 2026-11-24 for the UI/UX refinement (Kenning's decision 54), and frozen again at its end (2026-11-25) at their size then.
  // Raised by 23 on 2026-11-25 for opening Kalshi's yearly file (the records phase's step 4; the owner allowed up to 30).
  // Raised by 53 on 2026-11-30 for the key setup deleting the one-off key (improvedbroccoli's decision 29; the owner's 22a), then lowered the
  // same day to its size after the test survey's cuts (the owner's 38a).
  'apps/desktop': 7984,
  // Raised by 52 on 2026-11-25 for the series panel's reads (Kenning's decision 63; the owner allowed up to 80).
  // Raised by 500 on 2026-11-27 for the chart phase's perp reads (fluffyfiesta's decision 24), and by 120 the same day for the perp cross-check and the
  // perps client's refusals (fluffyfiesta's decision 25); frozen again at the phase's gate (2026-11-27) at its size then. Lowered on 2026-11-30
  // to its size after the Strategy cut and the test survey's cuts, with the perps money path counted as money (the owner's 38a), and again the
  // same day after the next-events chain went (the owner's 39a). Raised by 48 the same day for the margin feed's wiring tests in the core's
  // control file, which hold money-path rules but are not counted as money path (the owner's 42a).
  'packages/core': 69466,
  // Raised by 2 on 2026-11-25 for the fake order-group API's key lists (Kenning's decision 62; the owner's approval).
  // Raised by 150 on 2026-11-27 for the chart phase's perp answers (fluffyfiesta's decision 24); frozen again at its gate (2026-11-27) at its size then.
  // Lowered on 2026-11-30 to its size after the Strategy cut and the test survey's cuts (the owner's 38a).
  'packages/fake-core': 4016,
  // Raised by 90 on 2026-11-30 for the key setup deleting the one-off key (improvedbroccoli's decision 29; the owner's 22a).
  'packages/kalshi-keys': 2121,
  'packages/kalshi-sign': 195,
  // Raised by 66 on 2026-11-24 for the Research section's Playwright script (Kenning's decision 49), and by 300 for the UI/UX refinement
  // (Kenning's decision 54), frozen again at its end (2026-11-25) at its size then.
  'packages/ui': 19338,
};

export const isMoneyPath = (file: string): boolean => MONEY_PATH.some((p) => p.test(file));
export const isTest = (file: string): boolean =>
  /\.test\.[cm]?tsx?$|\.e2e\.ts$|(^|\/)test-support\/|-test-support\.[cm]?tsx?$|(^|\/)(fixtures|testing|test-helpers)\.[cm]?tsx?$/.test(file);
export const isCounted = (file: string): boolean => /\.(ts|tsx|mts)$/.test(file) && !file.endsWith('.d.ts');

/**
 * The package a file belongs to: `packages/<name>`, `apps/<name>`, or `tools`; undefined for anything else. The window's Playwright
 * scripts (`packages/e2e`) test `packages/ui`, so they count there.
 */
export function packageOf(file: string): string | undefined {
  if (file.startsWith('packages/e2e/')) return 'packages/ui';
  const m = /^(packages|apps)\/([^/]+)\//.exec(file);
  if (m) return `${m[1]}/${m[2]}`;
  return file.startsWith('tools/') ? 'tools' : undefined;
}

export interface PackageCount {
  name: string;
  source: number;
  tests: number;
}

/** Source and test lines per package, outside the money path. */
export function count(files: { path: string; lines: number }[]): PackageCount[] {
  const byName = new Map<string, PackageCount>();
  for (const f of files) {
    const name = packageOf(f.path);
    if (name === undefined || !isCounted(f.path) || isMoneyPath(f.path)) continue;
    const c = byName.get(name) ?? { name, source: 0, tests: 0 };
    if (isTest(f.path)) c.tests += f.lines;
    else c.source += f.lines;
    byName.set(name, c);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** A package's line budget: the larger of its source lines and its ceiling. */
export function budgetOf(c: PackageCount, ceilings: Readonly<Record<string, number>> = TEST_LINE_CEILINGS): number {
  return Math.max(c.source, ceilings[c.name] ?? 0);
}

/** The breaches: a package whose test lines pass its budget, and unit tests of a minute or more. */
export function breaches(counts: PackageCount[], testSeconds: number | undefined, ceilings: Readonly<Record<string, number>> = TEST_LINE_CEILINGS): string[] {
  const out = counts
    .filter((c) => c.tests > budgetOf(c, ceilings))
    .map((c) => {
      const budget = budgetOf(c, ceilings);
      return `${c.name}: ${c.tests} test lines against a budget of ${budget} (${budget > c.source ? 'its ceiling, Kenning\'s decision 47' : 'its source lines'})`;
    });
  if (testSeconds !== undefined && testSeconds >= 60) out.push(`the unit tests took ${testSeconds} s (the budget is under 60)`);
  return out;
}

function main(): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const args = process.argv.slice(2);
  const enforce = args.includes('--enforce');
  const at = args.indexOf('--test-seconds');
  const testSeconds = at === -1 ? undefined : Number(args[at + 1]);
  if (at !== -1 && !Number.isFinite(testSeconds)) {
    console.error('budgets: --test-seconds needs a number');
    process.exit(2);
  }
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\0')
    .filter((f) => f !== '' && packageOf(f) !== undefined && isCounted(f));
  const files: { path: string; lines: number }[] = [];
  for (const f of listed) {
    try {
      const text = readFileSync(path.join(root, f), 'utf8');
      files.push({ path: f, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0) });
    } catch {
      // listed but deleted in the working tree
    }
  }
  const counts = count(files);
  for (const c of counts) {
    const budget = budgetOf(c);
    console.log(`  ${c.name}: ${c.tests} test lines, ${c.source} source lines, budget ${budget}${budget > c.source ? ' (ceiling)' : ''}${c.tests > budget ? '  OVER' : ''}`);
  }
  const found = breaches(counts, testSeconds);
  const mode = enforce ? '' : ' (reported only; --enforce fails on a breach, Kenning\'s decision 47)';
  console.log(`budgets: ${counts.length} package(s) outside the money path, ${found.length} over budget${testSeconds === undefined ? '' : `; unit tests ${testSeconds} s`}${mode}`);
  for (const b of found) console.log(`  over: ${b}`);
  process.exit(enforce && found.length > 0 ? 1 : 0);
}

if (import.meta.main) main();
