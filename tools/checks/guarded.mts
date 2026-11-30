/**
 * The guarded-paths check (KaDesk's decisions 7 point 2, and 12 points 3 and 5). A commit that changes a path listed in
 * `guarded-paths.txt` must carry an `Owner-approved:` trailer naming the owner's approval, and the check refuses one without
 * it. The pre-push hook runs it on the commits being pushed, and CI on the commits a push brought.
 *
 *   node tools/checks/guarded.mts                  the commits on this branch not on origin/main
 *   node tools/checks/guarded.mts <base>..<head>   the commits in a range
 *   node tools/checks/guarded.mts <commit>         one commit
 *
 * It fails closed:
 *   - a base of forty zeros (a new branch), or a base git doesn't have (a force push), means the commits not on origin/main,
 *     or every commit the head has when there's no origin/main;
 *   - a commit is checked against the patterns before it (each parent's list) and its own, so no commit can un-guard itself
 *     or an earlier one;
 *   - a merge is compared with each of its parents, so a guarded file changed while resolving a conflict is seen;
 *   - file names come from git's NUL-separated output, so an unusual name is never quoted out of a match;
 *   - patterns match case-insensitively.
 * Exits 1 if any commit changes a guarded path without the trailer.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ZERO = /^0{40}$/;
const LIST = 'guarded-paths.txt';

/** A glob from guarded-paths.txt as a regular expression: `**` crosses folders, `*` and `?` don't; case is ignored. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++; // "**/" also matches no folder at all
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

/** The patterns in guarded-paths.txt: one glob a line; blank lines and `#` comments are skipped. */
export function parsePatterns(text: string): RegExp[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
    .map(globToRegExp);
}

/** The files among `files` that a pattern guards. */
export function guardedFiles(files: string[], patterns: RegExp[]): string[] {
  return files.filter((f) => patterns.some((p) => p.test(f)));
}

/** Whether a commit message carries the owner's approval as a trailer line. */
export function approved(message: string): boolean {
  return /^Owner-approved: \S.*$/m.test(message);
}

/** Paths from git's NUL-separated output. */
export function splitNul(out: string): string[] {
  return out.split('\0').filter((f) => f !== '');
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
}

function succeeds(root: string, args: string[]): boolean {
  try {
    git(root, args);
    return true;
  } catch {
    return false;
  }
}

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l !== '');

/** The commits a range or a single commit names, oldest first. */
export function commitsIn(root: string, spec: string): string[] {
  const dots = spec.indexOf('..');
  if (dots === -1) return [git(root, ['rev-parse', '--verify', `${spec}^{commit}`]).trim()];
  const base = spec.slice(0, dots);
  const head = spec.slice(dots + 2);
  if (base === '' || ZERO.test(base) || !succeeds(root, ['cat-file', '-e', `${base}^{commit}`])) {
    const onMain = succeeds(root, ['rev-parse', '--verify', '--quiet', 'origin/main']);
    return lines(git(root, onMain ? ['rev-list', '--reverse', head, '--not', 'origin/main'] : ['rev-list', '--reverse', head]));
  }
  return lines(git(root, ['rev-list', '--reverse', `${base}..${head}`]));
}

/** A commit's parents. */
function parentsOf(root: string, commit: string): string[] {
  return lines(git(root, ['rev-list', '--parents', '-n', '1', commit])).join(' ').split(' ').slice(1).filter((p) => p !== '');
}

/** The files a commit changes: against each parent (so a merge's resolutions are seen), or all of a root commit's. */
function filesOf(root: string, commit: string, parents: string[]): string[] {
  if (parents.length === 0) return splitNul(git(root, ['diff-tree', '-r', '--name-only', '-z', '--no-commit-id', '--root', commit]));
  const all = new Set<string>();
  for (const p of parents) for (const f of splitNul(git(root, ['diff-tree', '-r', '--name-only', '-z', '--no-commit-id', p, commit]))) all.add(f);
  return [...all];
}

/** The patterns that apply to a commit: its own list and each parent's, together. */
function patternsFor(root: string, commit: string, parents: string[]): RegExp[] {
  const patterns: RegExp[] = [];
  for (const rev of [commit, ...parents]) {
    try {
      patterns.push(...parsePatterns(git(root, ['show', `${rev}:${LIST}`])));
    } catch {
      // the list didn't exist yet at that commit
    }
  }
  return patterns;
}

export interface Problem {
  commit: string;
  files: string[];
}

/** Every commit in `spec` that changes a guarded path without the trailer. */
export function check(root: string, spec: string): { commits: number; problems: Problem[] } {
  const commits = commitsIn(root, spec);
  const problems: Problem[] = [];
  for (const c of commits) {
    const parents = parentsOf(root, c);
    const touched = guardedFiles(filesOf(root, c, parents), patternsFor(root, c, parents));
    if (touched.length === 0) continue;
    if (approved(git(root, ['log', '-1', '--format=%B', c]))) continue;
    problems.push({ commit: c, files: touched });
  }
  return { commits: commits.length, problems };
}

function main(): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const spec = process.argv[2] ?? (succeeds(root, ['rev-parse', '--verify', '--quiet', 'origin/main']) ? 'origin/main..HEAD' : 'HEAD');
  const { commits, problems } = check(root, spec);
  for (const p of problems) {
    console.error(`${p.commit.slice(0, 7)} changes guarded paths without an "Owner-approved:" trailer: ${p.files.join(', ')}`);
  }
  console.log(`guarded: ${commits} commit(s) checked, ${problems.length} problem(s)`);
  process.exit(problems.length > 0 ? 1 : 0);
}

if (import.meta.main) main();
