/**
 * improvedbroccoli stands alone (decision 8; fluffyfiesta's decision 4 before it): after the import, its code and configuration never name the
 * four older projects it comes from (the one whose tree it imported, which goes on beside it, and the three that one came from),
 * so no package, tool, file, process or doc link leads into any of them. The one exception is a history citation of their decision logs
 * ("<name>'s D53", "<name>'s decision 47", "<name>'s decisions 7 and 12"), in any of the apostrophe forms code needs (', \', \\' or &#x27;).
 * Docs may cite all four as history, so `docs/` and the Markdown files at the repo's root aren't scanned; everything else is.
 * Each file's path is checked as well as its contents; a path can't hold a citation, so the exception doesn't apply to it.
 *
 *   node tools/checks/standalone.mts     scans the tracked files and new ones git doesn't ignore
 *
 * It fails closed: a git submodule fails (it could point anywhere), and a file that can't be read fails, unless it was deleted
 * in the working tree. Exits 1 on any problem.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Built from parts, so that this file and its test don't match themselves.
const FIRST = ['K', 'V', 'o', 'o'].join('');
const SECOND = ['K', 'a', 'D', 'e', 's', 'k'].join('');
const THIRD = ['K', 'e', 'n', 'n', 'i', 'n', 'g'].join('');
const FOURTH = ['f', 'l', 'u', 'f', 'f', 'y', 'f', 'i', 'e', 's', 't', 'a'].join('');
export const PATTERN = new RegExp(`${FIRST}|${SECOND}|${THIRD}|${FOURTH}`, 'i');
/** A history citation of an older project's decision log, which a line may carry: the names' exact capitals, then 's (written ', \', \\' or &#x27;). */
export const CITATION = new RegExp(`(?:${FIRST}|${SECOND}|${THIRD}|${FOURTH})(?:'|\\\\'|\\\\\\\\'|&#x27;)s (?:D\\d+|decisions? \\d+)`, 'g');

/** Whether the check scans a file: everything but `docs/` and the root's Markdown. */
export function inScope(file: string): boolean {
  return !(file.startsWith('docs/') || /^[^/]+\.md$/i.test(file));
}

export interface Hit {
  file: string;
  line: number;
  text: string;
}

/** Every line of `text` that names an older project other than in a history citation. */
export function scan(file: string, text: string): Hit[] {
  const hits: Hit[] = [];
  text.split('\n').forEach((line, i) => {
    if (PATTERN.test(line.replace(CITATION, ''))) hits.push({ file, line: i + 1, text: line.trim().slice(0, 120) });
  });
  return hits;
}

/** Every problem in the repo at `root`: names of an older project (in a file's path or contents), submodules, and files that can't be read. */
export function scanRepo(root: string): { files: number; problems: string[] } {
  const git = (args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  const problems: string[] = [];
  // Index entries with their modes: 160000 is a gitlink (a submodule).
  for (const entry of git(['ls-files', '-s', '-z']).split('\0')) {
    if (entry.startsWith('160000 ')) problems.push(`${entry.split('\t')[1] ?? entry}: a git submodule, which could point anywhere`);
  }
  const files = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    .split('\0')
    .filter((f) => f !== '' && inScope(f));
  for (const f of files) {
    // The path first, whether or not the file can be read: a path can't hold a history citation, so none is taken out.
    if (PATTERN.test(f)) problems.push(`${f}: the path names an older project`);
    let text: string;
    try {
      text = readFileSync(path.join(root, f), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // listed but deleted in the working tree
      problems.push(`${f}: can't be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
      continue;
    }
    for (const h of scan(f, text)) problems.push(`${h.file}:${h.line}: names an older project: ${h.text}`);
  }
  return { files: files.length, problems };
}

function main(): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { files, problems } = scanRepo(root);
  for (const p of problems) console.error(p);
  console.log(`standalone: ${files} files scanned, ${problems.length} problem(s)`);
  process.exit(problems.length > 0 ? 1 : 0);
}

if (import.meta.main) main();
