import { afterEach, describe, expect, it } from 'vitest';
import { approved, check, globToRegExp, guardedFiles, parsePatterns } from './guarded.mts';
import { tempRepo, type TempRepo } from './repo-test-support.mts';

describe('globToRegExp', () => {
  it('lets ** cross folders and * stay within one', () => {
    expect(globToRegExp('packages/core/src/gateway/**').test('packages/core/src/gateway/caps/daily.ts')).toBe(true);
    expect(globToRegExp('apps/desktop/src/key-*').test('apps/desktop/src/key-files.ts')).toBe(true);
    expect(globToRegExp('apps/desktop/src/key-*').test('apps/desktop/src/sub/key-files.ts')).toBe(false);
    expect(globToRegExp('packages/core/src/*-store.ts').test('packages/core/src/settings-store.ts')).toBe(true);
  });

  it('matches a plain path exactly, dots included', () => {
    const re = globToRegExp('packages/core/src/money.ts');
    expect(re.test('packages/core/src/money.ts')).toBe(true);
    expect(re.test('packages/core/src/moneyXts')).toBe(false);
    expect(re.test('packages/core/src/money.test.ts')).toBe(false);
  });

  it('lets **/ match no folder at all, and finds a name anywhere', () => {
    expect(globToRegExp('packages/**/recorder.ts').test('packages/recorder.ts')).toBe(true);
    expect(globToRegExp('**/*ticket*').test('packages/ui/src/OrderTicket.tsx')).toBe(true);
    expect(globToRegExp('**/*ticket*/**').test('packages/ui/src/ticket/Summary.tsx')).toBe(true);
  });

  it('ignores case, so a guarded name in other capitals is still guarded', () => {
    expect(globToRegExp('packages/core/src/gateway/**').test('Packages/Core/Src/Gateway/X.ts')).toBe(true);
  });
});

describe('parsePatterns and guardedFiles', () => {
  const patterns = parsePatterns('# a comment\n\npackages/core/src/gateway/**\nguarded-paths.txt\n');

  it('skips comments and blank lines', () => {
    expect(patterns).toHaveLength(2);
  });

  it('picks out only the guarded files', () => {
    const files = ['docs/plan.md', 'packages/core/src/gateway/send.ts', 'guarded-paths.txt', 'packages/ui/src/data.ts'];
    expect(guardedFiles(files, patterns)).toEqual(['packages/core/src/gateway/send.ts', 'guarded-paths.txt']);
  });
});

describe('approved', () => {
  it('needs the trailer on a line of its own', () => {
    expect(approved('Change the caps\n\nOwner-approved: in chat, 2026-11-20\n')).toBe(true);
    expect(approved('Change the caps\n\nNot Owner-approved: no\n')).toBe(false);
    expect(approved('Owner-approved:\n')).toBe(false);
    expect(approved('Change the caps\n')).toBe(false);
  });
});

// Each test runs a dozen or so real git commands. Under the whole suite's parallel load that took 6 to 6.5 s on tara (2026-11-30), past
// vitest's default 5 s, so the block has its own limit (the owner's answer 1a, 2026-11-30).
describe('check, against a throwaway repo', { timeout: 30_000 }, () => {
  let repo: TempRepo | undefined;
  afterEach(() => repo?.remove());

  function start(list: string): TempRepo {
    repo = tempRepo();
    repo.write('guarded-paths.txt', list);
    repo.write('README', 'synthetic\n');
    repo.commit('start\n\nOwner-approved: the list');
    return repo;
  }

  it('catches a guarded file with an unusual name, which git would otherwise quote', () => {
    const r = start('packages/core/src/gateway/**\n');
    const base = r.git('rev-parse', 'HEAD');
    r.write('packages/core/src/gateway/é x.ts', 'export {};\n');
    r.commit('an odd name');
    const { problems } = check(r.root, `${base}..HEAD`);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.files).toEqual(['packages/core/src/gateway/é x.ts']);
  });

  it('catches a guarded file changed in a merge', () => {
    const r = start('gateway/**\n');
    r.write('gateway/a.ts', 'export const a = 1;\n');
    const base = r.commit('a\n\nOwner-approved: yes');
    r.git('switch', '-q', '-c', 'side');
    r.write('side.txt', 'side\n');
    r.commit('side');
    r.git('switch', '-q', 'main');
    r.write('main.txt', 'main\n');
    r.commit('main');
    r.git('merge', '-q', '--no-ff', '--no-commit', 'side');
    r.write('gateway/a.ts', 'export const a = 2;\n');
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'merge, with a change to a guarded file');
    const { problems } = check(r.root, `${base}..HEAD`);
    expect(problems.map((p) => p.files)).toEqual([['gateway/a.ts']]);
  });

  it('keeps an earlier commit guarded when a later, approved one removes its pattern', () => {
    const r = start('secret/**\n');
    const base = r.git('rev-parse', 'HEAD');
    r.write('secret/x.ts', 'export {};\n');
    const sneaky = r.commit('no approval');
    r.write('guarded-paths.txt', '# nothing guarded\n');
    r.commit('drop the pattern\n\nOwner-approved: yes');
    const { problems } = check(r.root, `${base}..HEAD`);
    expect(problems.map((p) => p.commit)).toEqual([sneaky]);
  });

  it('falls back to every commit when the base is gone (a force push) and there is no origin/main', () => {
    const r = start('secret/**\n');
    r.write('secret/x.ts', 'export {};\n');
    r.commit('no approval');
    const { commits, problems } = check(r.root, `${'1'.repeat(40)}..HEAD`);
    expect(commits).toBe(2);
    expect(problems).toHaveLength(1);
  });

  it('passes an approved change and an unguarded one', () => {
    const r = start('secret/**\n');
    const base = r.git('rev-parse', 'HEAD');
    r.write('secret/x.ts', 'export {};\n');
    r.commit('approved\n\nOwner-approved: in chat');
    r.write('open/y.ts', 'export {};\n');
    r.commit('not guarded');
    expect(check(r.root, `${base}..HEAD`).problems).toEqual([]);
  });
});
