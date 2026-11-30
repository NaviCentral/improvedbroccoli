import { afterEach, describe, expect, it } from 'vitest';
import { inScope, scan, scanRepo } from './standalone.mts';
import { tempRepo, type TempRepo } from './repo-test-support.mts';

const OLD = ['K', 'V', 'o', 'o'].join(''); // kept in parts, as in the check itself
const SECOND = ['K', 'a', 'D', 'e', 's', 'k'].join('');
const THIRD = ['K', 'e', 'n', 'n', 'i', 'n', 'g'].join('');
const FOURTH = ['f', 'l', 'u', 'f', 'f', 'y', 'f', 'i', 'e', 's', 't', 'a'].join(''); // the project whose tree improvedbroccoli imported

describe('inScope', () => {
  it('scans everything but docs and the root Markdown', () => {
    for (const f of ['packages/core/src/money.ts', 'apps/desktop/src/main.ts', 'tools/mutation/_mutlib.py', '.github/workflows/checks.yml',
      '.githooks/pre-push', 'package.json', 'pnpm-workspace.yaml', 'guarded-paths.txt', '.npmrc', '.vscode/settings.json',
      'tools/README.md', 'packages/core/NOTES.md', 'config.toml']) {
      expect(inScope(f)).toBe(true);
    }
  });

  it('leaves docs and the root Markdown alone, which may cite the older project as history', () => {
    for (const f of ['docs/reuse.md', 'docs/anything.txt', 'README.md', 'CLAUDE.md']) expect(inScope(f)).toBe(false);
  });
});

describe('scan', () => {
  it('finds the name in any case, a package scope and a path', () => {
    const text = [`import x from '@${OLD.toLowerCase()}/core';`, 'const ok = 1;', `// see C:/dev/${OLD}/docs`, OLD.toUpperCase()].join('\n');
    expect(scan('a.ts', text).map((h) => h.line)).toEqual([1, 3, 4]);
  });

  it('passes clean text', () => {
    expect(scan('a.ts', "import x from '@improvedbroccoli/core';\n")).toEqual([]);
  });

  it('finds the second older project too, as a package, a path, a variable or a word', () => {
    const text = [`'@${SECOND.toLowerCase()}/core'`, `C:/dev/${SECOND}/docs`, `${SECOND.toUpperCase()}_SYNTHETIC`, `${SECOND}'s gateway`].join('\n');
    expect(scan('a.ts', text).map((h) => h.line)).toEqual([1, 2, 3, 4]);
  });

  it("passes a history citation of either project's decisions, in every apostrophe form code needs", () => {
    const text = [`// ${SECOND}'s D53 and ${OLD}'s D56`, `it('limits (${SECOND}\\'s decision 59)')`, `"(${SECOND}\\\\'s decisions 7 and 12)"`,
      `(${SECOND}&#x27;s decision 46)`].join('\n');
    expect(scan('a.ts', text)).toEqual([]);
  });

  it('finds the third older project, the one whose tree was imported, in any case', () => {
    const text = [`'@${THIRD.toLowerCase()}/core'`, `C:/dev/${THIRD}/docs`, `${THIRD.toUpperCase()}_DATA_DIR`, `${THIRD}'s gateway`,
      'const ok = 1;'].join('\n');
    expect(scan('a.ts', text).map((h) => h.line)).toEqual([1, 2, 3, 4]);
  });

  it("passes a history citation of the third project's decisions, in every apostrophe form code needs", () => {
    const text = [`// ${THIRD}'s D53`, `it('limits (${THIRD}\\'s decision 47)')`, `"(${THIRD}\\\\'s decisions 7 and 12)"`,
      `(${THIRD}&#x27;s decision 46)`].join('\n');
    expect(scan('a.ts', text)).toEqual([]);
  });

  it("still finds the third project's name beside its citation, or a citation in the wrong case", () => {
    const text = [`// ${THIRD}'s D53; see C:/dev/${THIRD}`, `// ${THIRD}'s plan`, `// ${THIRD.toLowerCase()}'s D53`].join('\n');
    expect(scan('a.ts', text).map((h) => h.line)).toEqual([1, 2, 3]);
  });

  it('finds the fourth older project, the one whose tree improvedbroccoli imported, in any case', () => {
    const text = [`'@${FOURTH}/core'`, `C:/dev/${FOURTH}/docs`, `${FOURTH.toUpperCase()}_SYNTHETIC`, `--${FOURTH}-text`, `${FOURTH}'s gateway`,
      'const ok = 1;'].join('\n');
    expect(scan('a.ts', text).map((h) => h.line)).toEqual([1, 2, 3, 4, 5]);
  });

  it("passes a history citation of the fourth project's decisions, in every apostrophe form code needs, and still finds its name beside one", () => {
    const cited = [`// ${FOURTH}'s decision 29 point 2`, `it('limits (${FOURTH}\\'s decision 15, cut 6)')`, `"(${FOURTH}\\\\'s decisions 26 and 28)"`,
      `(${FOURTH}&#x27;s decision 30)`].join('\n');
    expect(scan('a.ts', cited)).toEqual([]);
    expect(scan('a.ts', `// ${FOURTH}'s decision 4; see C:/dev/${FOURTH}`).map((h) => h.line)).toEqual([1]);
  });

  it('still finds a name beside a citation on the same line, or a citation of something other than a decision', () => {
    const text = [`// ${SECOND}'s D53; see C:/dev/${SECOND}`, `// ${SECOND}'s plan`].join('\n');
    expect(scan('a.ts', text).map((h) => h.line)).toEqual([1, 2]);
  });
});

describe('scanRepo, against a throwaway repo', () => {
  let repo: TempRepo | undefined;
  afterEach(() => repo?.remove());

  it('fails a git submodule, which could point anywhere', () => {
    repo = tempRepo();
    repo.write('a.ts', 'export {};\n');
    const head = repo.commit('start');
    repo.git('update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`);
    const { problems } = scanRepo(repo.root);
    expect(problems.some((p) => p.startsWith('vendor/lib: a git submodule'))).toBe(true);
  });

  it('scans Markdown outside docs, and leaves docs alone', () => {
    repo = tempRepo();
    repo.write('tools/notes.md', `see the ${OLD} repo\n`);
    repo.write('docs/history.md', `copied from ${OLD}\n`);
    repo.commit('start');
    const { problems } = scanRepo(repo.root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^tools\/notes\.md:1: names an older project/);
  });

  // Alternating capitals, so each name also turns up in a case no one would type.
  const mixed = (s: string): string => s.split('').map((c, i) => (i % 2 === 0 ? c.toLowerCase() : c.toUpperCase())).join('');

  it('fails a path that names an older project, in a folder or a file name and in any case, even with clean contents', () => {
    repo = tempRepo();
    const named = [`${OLD.toLowerCase()}/a.ts`, `lib/${OLD}.config.ts`, `${SECOND.toUpperCase()}-tools/b.py`,
      `src/from-${mixed(SECOND)}.json`, `packages/${mixed(THIRD)}/src/c.ts`, `notes/${THIRD.toLowerCase()}.md`];
    for (const f of named) repo.write(f, 'export {};\n');
    repo.write('src/main.ts', 'export {};\n');
    repo.commit('start');
    const untracked = `scratch/${THIRD.toUpperCase()}/d.ts`; // new, not ignored
    repo.write(untracked, 'export {};\n');
    const { problems } = scanRepo(repo.root);
    expect([...problems].sort()).toEqual([...named, untracked].map((f) => `${f}: the path names an older project`).sort());
  });

  it("doesn't take a history citation out of a path, and reports a named path and its contents apart", () => {
    repo = tempRepo();
    repo.write(`notes/${THIRD}'s D53.txt`, 'clean\n');
    repo.write(`src/${OLD.toLowerCase()}.ts`, `// see C:/dev/${OLD}\n`);
    repo.commit('start');
    const { problems } = scanRepo(repo.root);
    expect([...problems].sort()).toEqual([`notes/${THIRD}'s D53.txt: the path names an older project`,
      `src/${OLD.toLowerCase()}.ts: the path names an older project`, `src/${OLD.toLowerCase()}.ts:1: names an older project: // see C:/dev/${OLD}`].sort());
  });

  it('leaves alone a path under docs and a Markdown file at the root, which may name the older projects as history', () => {
    repo = tempRepo();
    repo.write(`docs/${OLD}/history.md`, 'clean\n');
    repo.write(`docs/${THIRD.toLowerCase()}-notes.txt`, 'clean\n');
    repo.write(`${SECOND.toUpperCase()}-HISTORY.md`, 'clean\n');
    repo.write(`${mixed(THIRD)}.md`, 'clean\n');
    repo.write('src/main.ts', 'export {};\n');
    repo.commit('start');
    expect(scanRepo(repo.root)).toEqual({ files: 1, problems: [] });
  });

  it('passes clean paths with clean contents', () => {
    repo = tempRepo();
    for (const f of ['src/main.ts', 'packages/core/src/money.ts', 'tools/notes.md', 'package.json', 'README.md']) repo.write(f, 'export {};\n');
    repo.commit('start');
    expect(scanRepo(repo.root)).toEqual({ files: 4, problems: [] });
  });
});
