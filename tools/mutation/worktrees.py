#!/usr/bin/env python3
"""Git worktrees for mutation runs: one worktree per parallel shard, each holding the working tree's current state.

    python tools/mutation/worktrees.py create N [--no-install]   make w1..wN, then install each one after another
    python tools/mutation/worktrees.py refresh [w1 w2 ... | all] bring worktrees to the working tree's current state, keeping node_modules
    python tools/mutation/worktrees.py remove w1 w2 ... | all    remove worktrees (refused if one is unsafe, see below)
    python tools/mutation/worktrees.py list                      show the worktrees, their commit and whether they are installed

The worktrees live in %IMPROVEDBROCCOLI_MUT_WT_DIR% (default %LOCALAPPDATA%\\improvedbroccoli-mutation-wt), outside the repo, and are never linked to the main
repo's node_modules: each runs its own `corepack pnpm install --prefer-offline --frozen-lockfile --ignore-scripts`.

"Current state" is HEAD, plus `git diff HEAD --binary` (staged and unstaged changes), plus the untracked files that are not ignored.

`remove` refuses a worktree when
  - the worktree folder itself is a link (junction or symlink; `refresh` refuses that too);
  - any reparse point (junction or symlink) inside it points outside it (a recursive delete through such a link once wiped the main repo's
    node_modules, so the count of outside links must be 0), or one cannot be read;
  - a running process has the worktree's path in its command line (checked with PowerShell and Win32_Process; if that is unavailable the check is
    skipped with a message; a process that only has the worktree as its working directory cannot be seen), or
  - the folder is not a registered worktree under the base folder (nothing else is ever deleted).
Only then `git worktree remove --force` and `git worktree prune` run. Nothing here ever touches the main repo's files or node_modules.

Standard library only. Works from Git Bash or PowerShell.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
_LOCAL = os.environ.get('LOCALAPPDATA') or os.path.join(os.path.expanduser('~'), '.local', 'share')
# absolute, so that a relative IMPROVEDBROCCOLI_MUT_WT_DIR cannot put a worktree inside the repo (git resolves paths against the repo root, this script against its cwd)
BASE = os.path.normpath(os.path.abspath(os.environ.get('IMPROVEDBROCCOLI_MUT_WT_DIR') or os.path.join(_LOCAL, 'improvedbroccoli-mutation-wt')))
NAME_RE = re.compile(r'^w[1-9][0-9]*$')
INSTALL = ['corepack', 'pnpm', 'install', '--prefer-offline', '--frozen-lockfile', '--ignore-scripts']
REPARSE = 0x400  # FILE_ATTRIBUTE_REPARSE_POINT


class Stop(Exception):
    pass


def norm(p):
    """A comparable form of a path: real path, normalized case and separators."""
    return os.path.normcase(os.path.realpath(p))


def git(args, cwd, input=None, check=True):
    r = subprocess.run(['git'] + args, cwd=cwd, input=input, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if check and r.returncode != 0:
        raise Stop('git %s failed (exit %d) in %s: %s' % (' '.join(args), r.returncode, cwd, r.stderr.decode('utf-8', 'replace').strip()))
    return r


def wt_path(name):
    return os.path.join(BASE, name)


def registered():
    """{normalized path: (path as git prints it, head sha)} for the worktrees git knows, main one included."""
    out = git(['worktree', 'list', '--porcelain'], ROOT).stdout.decode('utf-8', 'replace')
    found, cur = {}, None
    for line in out.splitlines():
        if line.startswith('worktree '):
            cur = line[len('worktree '):]
            found[norm(cur)] = [cur, '']
        elif line.startswith('HEAD ') and cur:
            found[norm(cur)][1] = line[5:]
    return found


def mine():
    """The names of the worktrees under the base folder: the registered ones and any w<N> folder that exists."""
    base = norm(BASE)
    names = set()
    for key, (path, _) in registered().items():
        if os.path.dirname(key) == base and NAME_RE.match(os.path.basename(path)):
            names.add(os.path.basename(path))
    if os.path.isdir(BASE):
        for n in os.listdir(BASE):
            if NAME_RE.match(n) and os.path.isdir(wt_path(n)):
                names.add(n)
    return sorted(names, key=lambda n: int(n[1:]))


def pick(args_names, default_all):
    names = args_names or (['all'] if default_all else [])
    if not names:
        raise Stop('name the worktrees (w1 w2 ...) or "all"')
    if names == ['all']:
        return mine()
    for n in names:
        if not NAME_RE.match(n):
            raise Stop('"%s" is not a worktree name (w1, w2, ...)' % n)
    return names


def capture_state():
    """(patch bytes, [untracked paths]) of the main repo's working tree."""
    patch = git(['diff', 'HEAD', '--binary'], ROOT).stdout
    raw = git(['ls-files', '--others', '--exclude-standard', '-z'], ROOT).stdout
    untracked = [p.decode('utf-8', 'surrogateescape') for p in raw.split(b'\0') if p]
    return patch, untracked


def apply_state(d, patch, untracked):
    if patch.strip():
        git(['apply', '--whitespace=nowarn', '-'], d, input=patch)
    for f in untracked:
        src = os.path.join(ROOT, f)
        if os.path.isdir(src) and not os.path.islink(src):
            print('  skipped %s (a folder, such as a nested repo)' % f)
            continue
        dst = os.path.join(d, f)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)


def head_sha():
    return git(['rev-parse', 'HEAD'], ROOT).stdout.decode().strip()


def install(d):
    exe = shutil.which('corepack') or 'corepack'
    t = time.time()
    print('  installing in %s ...' % d, flush=True)
    r = subprocess.run([exe] + INSTALL[1:], cwd=d)
    print('  install %s in %.1f s' % ('done' if r.returncode == 0 else 'FAILED (exit %d)' % r.returncode, time.time() - t), flush=True)
    return r.returncode == 0


def cmd_create(a):
    if a.n < 1:
        raise Stop('N must be at least 1')
    names = ['w%d' % i for i in range(1, a.n + 1)]
    taken = [n for n in names if os.path.exists(wt_path(n))]
    if taken:
        raise Stop('%s already exist(s) in %s; remove them first or use refresh' % (', '.join(taken), BASE))
    os.makedirs(BASE, exist_ok=True)
    sha = head_sha()
    patch, untracked = capture_state()
    for n in names:
        d = wt_path(n)
        git(['worktree', 'add', '--detach', d, sha], ROOT)
        apply_state(d, patch, untracked)
        print('ready %s  %s' % (n, d), flush=True)
    failed = []
    if not a.no_install:
        for n in names:
            print('install %s' % n, flush=True)
            if not install(wt_path(n)):
                failed.append(n)
    if failed:
        raise Stop('install failed in: %s' % ', '.join(failed))


def cmd_refresh(a):
    names = pick(a.names, True)
    if not names:
        print('no worktrees in %s' % BASE)
        return
    sha = head_sha()
    patch, untracked = capture_state()
    reg = registered()
    for n in names:
        d = wt_path(n)
        if is_link(d):
            raise Stop('%s: %s is itself a link (junction or symlink); refusing to refresh through it' % (n, d))
        if norm(d) not in reg or not os.path.isdir(d):
            raise Stop('%s is not a worktree in %s' % (n, BASE))
        # no -x: ignored files, node_modules above all, stay
        git(['checkout', '-q', '--', '.'], d)
        git(['clean', '-fdq'], d)
        git(['checkout', '-q', '--detach', sha], d)  # follow the main repo's HEAD if it moved
        apply_state(d, patch, untracked)
        print('refreshed %s' % n, flush=True)


def is_link(p):
    """True when p itself is a reparse point (junction or symlink); does not follow it."""
    try:
        st = os.lstat(p)
    except OSError:
        return False
    return bool(getattr(st, 'st_file_attributes', 0) & REPARSE) or os.path.islink(p)


def outside_links(d):
    """(reparse point count, [descriptions of those whose target is outside d or unreadable]). Never descends into a reparse point."""
    root = norm(d)
    total, bad = 0, []
    stack = [d]
    while stack:
        cur = stack.pop()
        try:
            it = list(os.scandir(cur))
        except OSError as e:
            bad.append('%s (cannot read folder: %s)' % (cur, e))
            continue
        for e in it:
            try:
                st = e.stat(follow_symlinks=False)
            except OSError as err:
                bad.append('%s (cannot stat: %s)' % (e.path, err))
                continue
            is_link = bool(getattr(st, 'st_file_attributes', 0) & REPARSE) or e.is_symlink()
            if is_link:
                total += 1
                try:
                    t = os.readlink(e.path)
                    t = re.sub(r'^\\\\\?\\', '', t)
                    if not os.path.isabs(t):
                        t = os.path.join(os.path.dirname(e.path), t)
                    tn = norm(t)
                    if tn != root and not tn.startswith(root + os.sep):
                        bad.append('%s -> %s' % (e.path, t))
                except OSError as err:
                    bad.append('%s (cannot read the link: %s)' % (e.path, err))
            elif e.is_dir(follow_symlinks=False):
                stack.append(e.path)
    return total, bad


def running_in(d):
    """(list of 'pid name' with the worktree's path in the command line, None) or (None, reason) when the check cannot be made."""
    ps = shutil.which('powershell') or shutil.which('pwsh')
    if os.name != 'nt' or not ps:
        return None, 'no PowerShell on this machine'
    script = '$ErrorActionPreference="Stop"; Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress'
    try:
        r = subprocess.run([ps, '-NoProfile', '-NonInteractive', '-Command', script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, 'the process query failed (%s)' % e
    if r.returncode != 0 or not r.stdout.strip():
        return None, 'the process query failed (exit %d)' % r.returncode
    try:
        procs = json.loads(r.stdout.decode('utf-8', 'replace'))
    except ValueError:
        return None, 'the process query gave unreadable output'
    if isinstance(procs, dict):
        procs = [procs]
    # the path with either slash, case ignored, not followed by a name character (w1 must not match w10)
    pats = [re.compile(re.escape(x.replace('\\', '/').lower()) + r'(?![\w.-])') for x in {os.path.normpath(d), norm(d)}]
    me = os.getpid()
    hits = []
    for p in procs:
        cl = (p.get('CommandLine') or '').lower().replace('\\\\', '\\').replace('\\', '/')
        if p.get('ProcessId') != me and any(x.search(cl) for x in pats):
            hits.append('%s %s' % (p.get('ProcessId'), p.get('Name')))
    return hits, None


def cmd_remove(a):
    names = pick(a.names, False)
    if not names:
        print('no worktrees in %s' % BASE)
        return
    reg = registered()
    # check them all first, so a refusal removes none
    plan, refused = [], []
    skipped_procs = None
    for n in names:
        d = wt_path(n)
        if is_link(d):
            refused.append('%s: %s is itself a link (junction or symlink); delete the link by hand if it is yours' % (n, d))
            continue
        known = norm(d) in reg
        if not known and not os.path.exists(d):
            print('%s: nothing there' % n)
            continue
        if not known:
            refused.append('%s: %s exists but git does not know it as a worktree; delete it by hand if it is yours' % (n, d))
            continue
        if os.path.isdir(d):
            total, bad = outside_links(d)
            print('%s: %d reparse points, %d outside' % (n, total, len(bad)))
            if bad:
                refused.append('%s: %d link(s) point outside the worktree or cannot be read, first: %s' % (n, len(bad), bad[0]))
                continue
            hits, why = running_in(d)
            if hits is None:
                skipped_procs = why
            elif hits:
                refused.append('%s: running process(es) with its path in the command line: %s' % (n, ', '.join(hits[:5])))
                continue
        plan.append(n)
    if skipped_procs:
        print('note: the running-process check was skipped (%s)' % skipped_procs)
    if refused:
        for m in refused:
            print('REFUSED ' + m)
        raise Stop('nothing removed')
    for n in plan:
        git(['worktree', 'remove', '--force', wt_path(n)], ROOT)
        print('removed %s' % n, flush=True)
    git(['worktree', 'prune'], ROOT)
    if os.path.isdir(BASE) and not os.listdir(BASE):
        os.rmdir(BASE)  # only an empty folder


def cmd_list(a):
    head = head_sha()
    reg = registered()
    names = mine()
    print('base folder: %s' % BASE)
    if not names:
        print('no worktrees')
        return
    for n in names:
        d = wt_path(n)
        entry = reg.get(norm(d))
        sha = entry[1] if entry else ''
        state = 'not registered' if not entry else ('missing' if not os.path.isdir(d) else
                'at HEAD' if sha == head else 'at an older commit (refresh)')
        mods = 'installed' if os.path.isdir(os.path.join(d, 'node_modules')) else 'no node_modules'
        print('%s  %s  %s  %s  %s' % (n, sha[:7] or '-------', state, mods, d))


def main():
    ap = argparse.ArgumentParser(description='Worktrees for mutation runs.')
    sub = ap.add_subparsers(dest='cmd', required=True)
    c = sub.add_parser('create')
    c.add_argument('n', type=int)
    c.add_argument('--no-install', action='store_true', help='skip the pnpm install')
    c.set_defaults(fn=cmd_create)
    r = sub.add_parser('refresh')
    r.add_argument('names', nargs='*')
    r.set_defaults(fn=cmd_refresh)
    m = sub.add_parser('remove')
    m.add_argument('names', nargs='*')
    m.set_defaults(fn=cmd_remove)
    l = sub.add_parser('list')
    l.set_defaults(fn=cmd_list)
    a = ap.parse_args()
    try:
        a.fn(a)
    except Stop as e:
        print('STOP: %s' % e, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
