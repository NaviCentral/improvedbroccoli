/** A throwaway git repo in the system's temp folder, for the checks' tests. It holds synthetic files only. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TempRepo {
  root: string;
  git: (...args: string[]) => string;
  write: (file: string, text: string) => void;
  commit: (message: string) => string;
  remove: () => void;
}

export function tempRepo(): TempRepo {
  const root = mkdtempSync(path.join(os.tmpdir(), 'improvedbroccoli-check-'));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.quotepath', 'true'); // git's default: unusual names come quoted unless -z is used
  const write = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { root, git, write, commit, remove: () => rmSync(root, { recursive: true, force: true }) };
}
