import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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

/** A commit for `history`: its message, the files it writes, its branch (main unless named) and, for a branch's first commit, its
 * parent. */
interface Step {
  message: string;
  files: Record<string, string>;
  branch?: string;
  from?: number; // the parent's index in the steps; left out, the commit follows the branch's last one
}

// A git process costs about 90 ms on Windows (2026-12-01), and the check's own git calls can't be cut, so the setup makes few: git
// init and its config are made once and their .git copied into each test's own temp folder, and each test's commits are written in
// one `git fast-import` (real commits, made in one process instead of three a commit). The merge test still merges with `git merge`.
// Under the whole suite's parallel load the tests took 6 to 6.5 s on tara (2026-11-30), when each made all its commits by hand, past
// vitest's default 5 s, so the block has its own limit (the owner's answer 1a, 2026-11-30).
describe('check, against a throwaway repo', { timeout: 30_000 }, () => {
  let template: TempRepo | undefined; // git init and its config, never committed to
  let root: string | undefined;
  beforeAll(() => {
    template = tempRepo();
  }, 30_000);
  afterAll(() => template?.remove());
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const start = (list: string): Step => ({
    message: 'start\n\nOwner-approved: the list',
    files: { 'guarded-paths.txt': list, README: 'synthetic\n' },
  });

  /** A fresh repo holding `steps`, oldest first, on HEAD's branch main unless a step names another: returns each commit's hash. */
  function history(...steps: Step[]): string[] {
    root = mkdtempSync(path.join(os.tmpdir(), 'improvedbroccoli-check-'));
    cpSync(path.join(template!.root, '.git'), path.join(root, '.git'), { recursive: true });
    const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`;
    const stream = steps.map((s, i) => [
      `commit refs/heads/${s.branch ?? 'main'}\nmark :${i + 1}\ncommitter test <test@example.invalid> ${1_700_000_000 + i} +0000\n`,
      data(`${s.message}\n`), // as git commit -m stores it, with a closing newline
      s.from === undefined ? '' : `from :${s.from + 1}\n`,
      ...Object.entries(s.files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`),
      '\n',
    ].join('')).join('');
    const marks = path.join(root, '.git', 'test-marks');
    execFileSync('git', ['fast-import', '--quiet', `--export-marks=${marks}`], { cwd: root, input: stream });
    const hashes = new Map(readFileSync(marks, 'utf8').trim().split('\n').map((l) => l.split(' ') as [string, string]));
    return steps.map((_, i) => hashes.get(`:${i + 1}`)!);
  }

  it('catches a guarded file with an unusual name, which git would otherwise quote', () => {
    const [base] = history(
      start('packages/core/src/gateway/**\n'),
      { message: 'an odd name', files: { 'packages/core/src/gateway/é x.ts': 'export {};\n' } },
    );
    const { problems } = check(root!, `${base}..HEAD`);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.files).toEqual(['packages/core/src/gateway/é x.ts']);
  });

  it('catches a guarded file changed in a merge', () => {
    const [, base] = history(
      start('gateway/**\n'),
      { message: 'a\n\nOwner-approved: yes', files: { 'gateway/a.ts': 'export const a = 1;\n' } },
      { message: 'side', files: { 'side.txt': 'side\n' }, branch: 'side', from: 1 },
      { message: 'main', files: { 'main.txt': 'main\n' } },
    );
    git('reset', '-q', '--hard'); // main's files into the work tree, for the merge
    git('merge', '-q', '--no-ff', '--no-commit', 'side');
    writeFileSync(path.join(root!, 'gateway', 'a.ts'), 'export const a = 2;\n');
    git('commit', '-q', '-a', '-m', 'merge, with a change to a guarded file');
    const { problems } = check(root!, `${base}..HEAD`);
    expect(problems.map((p) => p.files)).toEqual([['gateway/a.ts']]);
  });

  it('keeps an earlier commit guarded when a later, approved one removes its pattern', () => {
    const [base, sneaky] = history(
      start('secret/**\n'),
      { message: 'no approval', files: { 'secret/x.ts': 'export {};\n' } },
      { message: 'drop the pattern\n\nOwner-approved: yes', files: { 'guarded-paths.txt': '# nothing guarded\n' } },
    );
    const { problems } = check(root!, `${base}..HEAD`);
    expect(problems.map((p) => p.commit)).toEqual([sneaky]);
  });

  it('falls back to every commit when the base is gone (a force push) and there is no origin/main', () => {
    history(start('secret/**\n'), { message: 'no approval', files: { 'secret/x.ts': 'export {};\n' } });
    const { commits, problems } = check(root!, `${'1'.repeat(40)}..HEAD`);
    expect(commits).toBe(2);
    expect(problems).toHaveLength(1);
  });

  it('passes an approved change and an unguarded one', () => {
    const [base] = history(
      start('secret/**\n'),
      { message: 'approved\n\nOwner-approved: in chat', files: { 'secret/x.ts': 'export {};\n' } },
      { message: 'not guarded', files: { 'open/y.ts': 'export {};\n' } },
    );
    expect(check(root!, `${base}..HEAD`).problems).toEqual([]);
  });
});
