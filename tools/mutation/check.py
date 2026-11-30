"""The static check over every mutation script: loads each tools/mutation/mutate-*.py as a module (loading changes nothing: no lock, no recovery,
no run), applies each entry's change to the source text without writing, and reports what the runner would skip or not run. Needs only Python.

  python tools/mutation/check.py                  every script, sources from the working tree
  python tools/mutation/check.py --at-head        the sources from HEAD only (git show), for a check of what is committed; the scripts and the test-file check still read the working tree
  python tools/mutation/check.py funding perps     only the scripts whose file name contains one of these words

Exits 1 if any script has a problem (or cannot be loaded), 0 otherwise; warnings do not change the exit code.
"""
import argparse
import ast
import glob
import importlib.util
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # the scripts do `from _mutlib import ...`
import _mutlib  # noqa: E402  (nothing happens on import)


def _is_main_guard(node):
    """Whether a top-level statement is `if __name__ == '__main__':`."""
    test = getattr(node, 'test', None)
    return (isinstance(node, ast.If) and isinstance(test, ast.Compare) and getattr(test.left, 'id', None) == '__name__'
            and len(test.comparators) == 1 and getattr(test.comparators[0], 'value', None) == '__main__')


def unguarded_run(path):
    """Why loading the script could start a run, or None. A script calls `main` only under `if __name__ == '__main__':`, so that
    loading it here (which runs its top level) never mutates a source: without the guard, this check would run the mutations
    in the working tree, where they must never run."""
    with open(path, encoding='utf-8') as f:
        tree = ast.parse(f.read(), path)
    for node in tree.body:
        if _is_main_guard(node):
            continue
        for sub in ast.walk(node):
            if isinstance(sub, ast.Call) and getattr(sub.func, 'id', None) == 'main':
                return "calls main() outside `if __name__ == '__main__':`"
    if not any(_is_main_guard(n) for n in tree.body):
        return "has no `if __name__ == '__main__':` guard"
    return None


def load(path):
    """The script as a module, or raises. Loading runs the script's top level (the entry list and an os.chdir to the repo root), not a run."""
    name = 'mutscript_' + os.path.basename(path)[:-3].replace('-', '_')
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main():
    ap = argparse.ArgumentParser(description='Static check of the mutation scripts: nothing is run and nothing is written.')
    ap.add_argument('files', nargs='*', help='only the scripts whose file name contains one of these words')
    ap.add_argument('--at-head', action='store_true', help='read the sources from HEAD (git show) instead of the working tree')
    args = ap.parse_args()
    t0 = time.time()
    scripts = sorted(glob.glob(os.path.join(HERE, 'mutate-*.py')))
    if args.files:
        scripts = [s for s in scripts if any(w in os.path.basename(s) for w in args.files)]
    if not scripts:
        print('ERROR: no script matches.')
        sys.exit(2)
    total = bad_scripts = n_problems = n_warnings = 0
    for path in scripts:
        label = os.path.basename(path)
        reason = unguarded_run(path)
        if reason:
            print(f'PROBLEM  {label}: not loaded: it {reason}')
            bad_scripts += 1
            n_problems += 1
            continue
        try:
            mod = load(path)
            entries = mod.M
        except BaseException as e:  # SystemExit too: a script that exits while loading is a problem, not an end of the check
            print(f'PROBLEM  {label}: cannot be loaded ({type(e).__name__}: {e})')
            bad_scripts += 1
            n_problems += 1
            continue
        problems, warnings, count = _mutlib.check_entries(entries, None, args.at_head)
        problems += _mutlib.check_groups(entries, getattr(mod, 'GROUPS', None))
        _mutlib.report_check(problems, warnings, label)
        total += count
        n_problems += len(problems)
        n_warnings += len(warnings)
        if problems:
            bad_scripts += 1
    print(f'\n{len(scripts)} scripts, {total} entries: {n_problems} problem(s) in {bad_scripts} script(s), {n_warnings} warning(s) ({time.time() - t0:.1f} s)'
          + (' [sources at HEAD]' if args.at_head else ''))
    sys.exit(1 if n_problems else 0)


if __name__ == '__main__':
    main()
