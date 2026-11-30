"""Shared by the mutation scripts: when a change counts as noticed, how an entry is run safely, and how a run ends.

Safety: before a file is changed, its original bytes are saved outside the repo (%LOCALAPPDATA%\\improvedbroccoli-mutation\\<hash of the repo's real path>\\),
with a manifest. Importing this module changes nothing (the read-only modes --check, --list and --groups, and tools/mutation/check.py, load scripts freely). A run that is about
to change a file first takes the lock and puts back any file an interrupted run left changed (and says so), whichever script is starting (`_begin_writing`,
called by `run_entries` before its unchanged run and again by `changed`). If it cannot
end with a changed file equal to its saved original (the saved copy is missing or damaged, the file holds something else, a read fails, the manifest is
unreadable or the wrong shape) it stops with exit 2 and keeps the manifest and the saved copy; it never goes on past a file it cannot account for.
`run_entries` runs the selected tests once unchanged before the first change, and stops if that run is not green.

One run at a time: `_begin_writing` also locks <store>\\run.lock (an operating system lock on a file kept open for the life of the process; Windows
drops it when the process dies, so there is no stale lock and no takeover). A second script started meanwhile is refused with exit 2. A mutant is written
only if the file still equals the saved original, and put back only if the file still equals the mutant; otherwise the file is left alone and the place of
the saved original is printed. The tests run in a Windows job object (kill on close) so a timeout, an interrupt, or the death of this process stops every
process they started, even one whose shell has exited.
"""
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
_BASE = os.environ.get('LOCALAPPDATA') or os.path.join(os.path.expanduser('~'), '.improvedbroccoli-mutation-data')
# the real path (a junction or a symlink gives the same store), in a normalized case
STORE = os.path.join(_BASE, 'improvedbroccoli-mutation', hashlib.sha1(os.path.normcase(os.path.realpath(ROOT)).encode('utf-8')).hexdigest()[:12])
MANIFEST = os.path.join(STORE, 'manifest.json')
LOCK = os.path.join(STORE, 'run.lock')
LF, CRLF = chr(10), chr(13) + chr(10)
TEST_CMD = 'pnpm vitest run'  # the test runner; `_test_flags()` and the test files are appended
TEST_TIMEOUT_MS = 15000  # the per-test limit CI's tests run with: keep it equal to `testTimeout` in vitest.config.mts; see `_test_flags`
PREFLIGHT_TIMEOUT, ENTRY_TIMEOUT = 900, 300  # seconds
RETRIES, RETRY_DELAY = 5, 0.2  # a file another program holds: how many attempts in all, and seconds between them
LOCK_OFFSET = 1 << 20  # the locked byte lies far past the payload, so another start can still read the payload (a Windows lock blocks reads of its bytes)

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(errors='replace')  # vitest's output has characters a Windows console code page lacks
    except (AttributeError, ValueError):
        pass


# ---- for the scripts' entries: the line break, and changes made of several replacements or by a regular expression. Each passage or pattern must be
# found exactly once; otherwise the change raises and the entry is a SKIP (and `--check` reports it).

NL = '\n'


def sub(*pairs):
    """A change made of several replacements `(old, new)`, applied in order, each of which must match exactly once."""
    def f(text):
        for old, new in pairs:
            if text.count(old) != 1:
                raise ValueError(f'pattern found {text.count(old)} times: {old[:60]!r}')
            text = text.replace(old, new)
        return text
    return f


def rx(pat, new):
    """A change made by a regular expression that must match exactly once; `new` is literal text."""
    def f(text):
        n = len(re.findall(pat, text))
        if n != 1:
            raise ValueError(f'pattern found {n} times: {pat[:60]!r}')
        return re.sub(pat, lambda m: new, text, count=1)
    return f


def rxg(pat, new):
    """Like `rx`, but `new` may use the pattern's groups (a backslash and the group's number)."""
    def f(text):
        n = len(re.findall(pat, text))
        if n != 1:
            raise ValueError(f'pattern found {n} times: {pat[:60]!r}')
        return re.sub(pat, new, text, count=1)
    return f


def _text(b):
    return b.decode('utf-8', 'replace') if isinstance(b, (bytes, bytearray)) else (b or '')


def _sha(b):
    return hashlib.sha256(b).hexdigest()


def _atomic_write(path, data):
    """Writes through a temporary file. A file another program holds (PermissionError on the replace) is tried RETRIES times in all. The temporary file never stays
    (unless the process is killed mid-write: the next start removes it)."""
    tmp = path + '.tmp'
    try:
        with open(tmp, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(RETRIES):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == RETRIES - 1:
                    raise
                time.sleep(RETRY_DELAY)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass  # not there (the replace moved it)


def _read(path):
    """The file's bytes; None only when it does not exist. A file another program holds (PermissionError) is tried RETRIES times in all; any other
    error is raised, so a sharing violation is never read as "missing"."""
    for attempt in range(RETRIES):
        try:
            with open(path, 'rb') as f:
                return f.read()
        except FileNotFoundError:
            return None
        except PermissionError:
            if attempt == RETRIES - 1:
                raise
            time.sleep(RETRY_DELAY)


def _rm(p):
    try:
        os.remove(p)
    except FileNotFoundError:
        pass


def _put_back(rel, path, data, saved):
    """Writes `data` into the file. On a final failure it says loudly where things stand and returns False (the manifest and the saved original stay)."""
    try:
        _atomic_write(path, data)
        return True
    except OSError as e:
        print(f'\n!!! ERROR: the mutant is STILL in {rel} ({e}). !!!\n'
              f'!!! The original is saved in {saved}. The next start of any mutation script puts it back (or check "git diff" and restore it yourself). !!!',
              file=sys.stderr, flush=True)
        return False


# ---- the saved originals

def _clear(saved_name):
    """The manifest record goes first (it is the commit point: with it gone the file is accounted for), then the saved copy."""
    _rm(MANIFEST)
    _rm(os.path.join(STORE, saved_name))


def _valid_record(info):
    return (isinstance(info, dict) and isinstance(info.get('saved'), str) and info['saved'] not in ('', '.', '..') and os.path.basename(info['saved']) == info['saved']
            and isinstance(info.get('original_sha'), str) and isinstance(info.get('mutated_sha'), str))


def _remove_reported(p, what):
    try:
        os.remove(p)
    except FileNotFoundError:
        return
    except OSError as e:
        print(f'WARNING: cannot remove the leftover {what} {p}: {e}')
        return
    print(f'Removed a leftover {what}: {p}')


def _sweep_store(suffix, what):
    try:
        names = os.listdir(STORE)
    except OSError:
        return
    for n in names:
        if n.endswith(suffix):
            _remove_reported(os.path.join(STORE, n), what)


def _stop_unaccounted(problems):
    for p in problems:
        print(f'ERROR: {p}')
    print(f'\nSTOP: a changed file could not be accounted for, so nothing was run and nothing else was touched. The manifest and the saved original are kept in {STORE}.\n'
          f'Check "git diff" and put the file right yourself, then delete the folder {STORE} and start again.')
    sys.exit(2)


def recover():
    """Puts back a file an interrupted run left changed. Runs from `_begin_writing`, with the lock held. Whatever it cannot account for stops the run with exit 2,
    the manifest and the saved copy kept."""
    _sweep_store('.tmp', 'temporary file')
    try:
        raw = _read(MANIFEST)
    except OSError as e:
        _stop_unaccounted([f'the mutation manifest {MANIFEST} cannot be read ({type(e).__name__}: {e})'])
    if raw is None:
        _sweep_store('.orig', 'saved original (no record names it)')
        return
    try:
        m = json.loads(raw.decode('utf-8'))
    except ValueError:  # (UnicodeDecodeError is one)
        m = None
    if not (isinstance(m, dict) and isinstance(m.get('files'), dict)):
        _stop_unaccounted([f'the mutation manifest {MANIFEST} is damaged or not in the expected shape, so a file may have been left changed'])
    for rel in m['files']:
        if isinstance(rel, str) and rel:
            _remove_reported(os.path.join(ROOT, rel) + '.tmp', 'temporary file beside a changed file')
    problems, saved_names = [], []
    for rel, info in m['files'].items():
        if not _valid_record(info):
            problems.append(f'the mutation manifest has a damaged record for {rel}.')
            continue
        path = os.path.join(ROOT, rel)
        saved = os.path.join(STORE, info['saved'])
        saved_names.append(info['saved'])
        try:
            original = _read(saved)
            current = _read(path)
        except OSError as e:
            problems.append(f'{rel}: a read failed ({type(e).__name__}: {e}); the saved original is {saved}.')
            continue
        if original is None:
            problems.append(f'{rel}: the saved original {saved} is missing.')
        elif _sha(original) != info['original_sha']:
            problems.append(f'{rel}: the saved original {saved} is damaged (it does not match its hash) and was not used.')
        elif current == original:
            pass  # stopped before the change was written
        elif current is not None and _sha(current) == info['mutated_sha']:
            if not _put_back(rel, path, original, saved):
                problems.append(f'{rel}: the original could not be put back; it is saved in {saved}.')
                continue
            try:
                again = _read(path)
            except OSError:
                again = None
            if again != original:
                problems.append(f'{rel}: after putting the original back the file does not equal it; the original is saved in {saved}.')
                continue
            print(f'WARNING: an interrupted mutation run had left {rel} changed. The original is back.')
        elif current is None:
            problems.append(f'{rel}: an interrupted mutation run was changing it, and it is gone now; the original is saved in {saved}.')
        else:
            problems.append(f'{rel}: an interrupted mutation run was changing it, and it now holds something else, so it was not touched; the original is saved in {saved}.')
    if problems:
        _stop_unaccounted(problems)
    _rm(MANIFEST)  # the commit point: every file is accounted for
    for n in saved_names:
        _rm(os.path.join(STORE, n))
    _sweep_store('.orig', 'saved original (no record names it)')


# ---- one run at a time: an operating system lock on a file kept open to the end of the process

_LOCK_FD = None


def _lock_fd(fd):
    """Raises OSError if another process holds the lock."""
    if os.name == 'nt':
        import msvcrt
        os.lseek(fd, LOCK_OFFSET, 0)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _acquire_lock():
    global _LOCK_FD
    os.makedirs(STORE, exist_ok=True)
    payload = json.dumps({'pid': os.getpid(), 'script': os.path.basename(sys.argv[0]) if sys.argv else '', 'started': time.strftime('%Y-%m-%d %H:%M:%S')}).encode('utf-8')  # for messages only
    fd = os.open(LOCK, os.O_RDWR | os.O_CREAT | getattr(os, 'O_BINARY', 0))
    try:
        _lock_fd(fd)
    except OSError:
        os.close(fd)
        who = ''
        try:
            o = json.loads((_read(LOCK) or b'').decode('utf-8'))
            who = f' (process {o.get("pid")}, {o.get("script")}, started {o.get("started")})'
        except (OSError, ValueError, AttributeError):
            pass
        print(f'ERROR: another mutation run is in progress{who}; it changes a file while it tests it. Wait for it, or stop it, and start again.')
        sys.exit(2)
    try:
        os.lseek(fd, 0, 0)
        os.ftruncate(fd, 0)
        os.write(fd, payload)
    except OSError:
        pass  # the lock is what counts; the payload is only for messages
    _LOCK_FD = fd  # kept open to the end of the process; the operating system drops the lock when the process ends, however it ends


_BEGUN = False


def _begin_writing():
    """Called before anything is changed (once per process): takes the run lock, then recovers, so that with the lock held no live run can be in the middle of a
    change, and every run that writes has put back what an interrupted one left."""
    global _BEGUN
    if _BEGUN:
        return
    _acquire_lock()
    recover()
    _BEGUN = True


class changed:
    """With changed(path, original, mutated): the file holds `mutated` inside the block and its original is put back after it, also on an error.
    Nothing is written if the file no longer equals `original`; nothing is put back if the file no longer equals `mutated`."""

    def __init__(self, path, original, mutated):
        self.rel = os.path.relpath(os.path.abspath(path), ROOT)
        self.path, self.original, self.mutated = path, original, mutated

    def __enter__(self):
        _begin_writing()  # (a no-op after run_entries has begun)
        os.makedirs(STORE, exist_ok=True)
        saved = hashlib.sha1(self.rel.encode('utf-8')).hexdigest()[:16] + '.orig'
        self.saved = saved
        self.saved_path = os.path.join(STORE, saved)
        _atomic_write(self.saved_path, self.original)
        _atomic_write(MANIFEST, json.dumps({'files': {self.rel: {
            'saved': saved, 'original_sha': _sha(self.original), 'mutated_sha': _sha(self.mutated)}}}, indent=1).encode('utf-8'))
        try:
            now = _read(self.path)
        except OSError as e:
            _clear(saved)  # nothing was written
            print(f'ERROR: cannot read {self.rel} ({type(e).__name__}: {e}); nothing was written. Check "git diff", then start again.')
            sys.exit(2)
        if now != self.original:
            _clear(saved)  # nothing was written; the saved copy is of a stale text, so it goes
            print(f'ERROR: {self.rel} changed since this run read it (something else is editing it); nothing was written and no copy was kept. Check "git diff", then start again.')
            sys.exit(2)
        try:
            _atomic_write(self.path, self.mutated)
        except BaseException as e:  # also Ctrl+C: the change may already be in the file, and __exit__ is not run for a failed __enter__
            self.__exit__()
            if isinstance(e, OSError):
                print(f'ERROR: cannot write the change into {self.rel}: {e}')
                sys.exit(2)
            raise
        return self

    def __exit__(self, *exc):
        try:
            current = _read(self.path)
        except OSError as e:
            print(f'\n!!! WARNING: {self.rel} cannot be read ({type(e).__name__}: {e}), so it was NOT touched. !!!\n'
                  f'!!! The original is saved in {self.saved_path}; check "git diff". !!!', file=sys.stderr, flush=True)
            sys.exit(2)  # the manifest stays
        if current == self.original:
            _clear(self.saved)  # (the change never took, or something already put it back)
        elif current == self.mutated:
            if not _put_back(self.rel, self.path, self.original, self.saved_path):
                sys.exit(2)  # the manifest stays, so the next start puts it back
            _clear(self.saved)
        else:
            print(f'\n!!! WARNING: {self.rel} holds neither the original nor the change this run wrote (something else edited it, or it is gone), so it was NOT touched. !!!\n'
                  f'!!! The original is saved in {self.saved_path}; check "git diff". !!!', file=sys.stderr, flush=True)
            sys.exit(2)  # the manifest stays
        return False


# ---- running the tests: in a job object on Windows, so the whole tree can be stopped

_JOB = None
_JOB_TRIED = False
_K32 = None


def _job():
    """One job object for the life of the process, kept open: it kills what is in it when the last handle closes, which includes this process dying. None if it cannot be made."""
    global _JOB, _JOB_TRIED, _K32
    if _JOB_TRIED:
        return _JOB
    _JOB_TRIED = True
    if os.name != 'nt':
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class BASIC(ctypes.Structure):
            _fields_ = [('PerProcessUserTimeLimit', ctypes.c_longlong), ('PerJobUserTimeLimit', ctypes.c_longlong), ('LimitFlags', wintypes.DWORD),
                        ('MinimumWorkingSetSize', ctypes.c_size_t), ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', wintypes.DWORD),
                        ('Affinity', ctypes.c_size_t), ('PriorityClass', wintypes.DWORD), ('SchedulingClass', wintypes.DWORD)]

        class IOC(ctypes.Structure):
            _fields_ = [(n, ctypes.c_ulonglong) for n in ('ReadOps', 'WriteOps', 'OtherOps', 'ReadBytes', 'WriteBytes', 'OtherBytes')]

        class EXT(ctypes.Structure):
            _fields_ = [('Basic', BASIC), ('Io', IOC), ('ProcessMemoryLimit', ctypes.c_size_t), ('JobMemoryLimit', ctypes.c_size_t),
                        ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]

        k = ctypes.WinDLL('kernel32', use_last_error=True)
        k.CreateJobObjectW.restype = wintypes.HANDLE
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k.SetInformationJobObject.restype = wintypes.BOOL
        k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k.AssignProcessToJobObject.restype = wintypes.BOOL
        k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k.TerminateJobObject.restype = wintypes.BOOL
        k.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        h = k.CreateJobObjectW(None, None)
        if not h:
            return None
        info = EXT()
        info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k.SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info)):  # JobObjectExtendedLimitInformation
            return None
        nt = ctypes.WinDLL('ntdll')
        nt.NtResumeProcess.restype = ctypes.c_long
        nt.NtResumeProcess.argtypes = [wintypes.HANDLE]
        _K32 = (k, nt)
        _JOB = h
    except Exception:
        _JOB = None
    return _JOB


def _start(cmd):
    """Starts the shell on `cmd`. On Windows it is started suspended, put in the job, and then resumed, so none of its descendants can be outside the job."""
    pipes = dict(stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=ROOT)
    if os.name != 'nt':
        p = subprocess.Popen(cmd, shell=True, start_new_session=True, **pipes)
        p.improvedbroccoli_job = False
        return p
    job = _job()
    if job:
        p = subprocess.Popen(cmd, shell=True, creationflags=0x4, **pipes)  # CREATE_SUSPENDED
        try:
            k, nt = _K32
            if not k.AssignProcessToJobObject(job, int(p._handle)):
                raise OSError('AssignProcessToJobObject failed')
            if nt.NtResumeProcess(int(p._handle)) != 0:
                raise OSError('NtResumeProcess failed')
            p.improvedbroccoli_job = True
            return p
        except BaseException as e:
            try:
                p.kill()
                p.wait(timeout=10)
            except (OSError, subprocess.SubprocessError):
                pass
            for s in (p.stdout, p.stderr):
                try:
                    s.close()
                except OSError:
                    pass
            if not isinstance(e, Exception):
                raise  # Ctrl+C
            print(f'(no job object for the tests: {e}; the fallback stops the shell and what hangs under it)', file=sys.stderr, flush=True)
    p = subprocess.Popen(cmd, shell=True, **pipes)
    p.improvedbroccoli_job = False
    return p


def _kill_tree(p):
    """Stops the tests. Returns what was actually stopped, in words. Under a job, TerminateJobObject stops every process the tests started, even one whose shell has
    exited. Without one, `taskkill /T` follows the parent links from the shell (a descendant whose shell has exited is out of its reach)."""
    how = None
    try:
        if os.name != 'nt':
            os.killpg(p.pid, signal.SIGKILL)
            how = 'the process group of the shell was killed'
        elif getattr(p, 'improvedbroccoli_job', False):
            k, _ = _K32
            if k.TerminateJobObject(_JOB, 1):
                how = 'the job object was terminated: every process the tests started was stopped'
        if how is None:
            r = subprocess.run(['taskkill', '/F', '/T', '/PID', str(p.pid)], capture_output=True, timeout=30)
            how = ('taskkill /T stopped the shell and the processes still under it; one whose shell had already exited may be running still' if r.returncode == 0
                   else 'taskkill could not stop the shell or its processes; some may be running still')
    except (OSError, subprocess.SubprocessError):
        how = how or 'the tests could not be stopped; some processes may be running still'
    try:
        p.kill()
    except OSError:
        pass
    return how


def _run(cmd, timeout):
    p = _start(cmd)
    try:
        out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as e:
        e.stopped = _kill_tree(p)
        try:
            p.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            pass  # something outside the tree still holds the pipes; do not wait for it
        raise
    except BaseException:  # Ctrl+C
        print(f'\nInterrupted: {_kill_tree(p)}.', file=sys.stderr, flush=True)
        raise
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)


def _test_flags():
    """The flags every run of the tests gets: CI's per-test limit (15 s, not Vitest's local 5 s), and, when the run says how many runners run at once
    (`--runners N` or IMPROVEDBROCCOLI_MUT_RUNNERS, `_runners`), its share of Vitest's default workers (a worker for every processor but one, divided by N, at
    least 1). Without the share, six runners each started the default, about 90 workers on 16 processors: file and git tests went past 5 s and tests
    with real timers missed their margins (2026-11-19). That failed the whole-suite pass (`_suite_not_green`), and under a change it would read as a
    catch. With it (2 workers each), six whole suites at once all passed. The share follows the runner count, not the shard: a lone rerun of one shard
    keeps Vitest's default, and `--plan`'s commands, sharded or not, each carry the count."""
    flags = f' --testTimeout={TEST_TIMEOUT_MS}'
    runners = _runners()
    if runners:
        flags += f' --maxWorkers={max(1, ((os.cpu_count() or 2) - 1) // runners)}'
    return flags


def _runners():
    """IMPROVEDBROCCOLI_MUT_RUNNERS=N (a whole number of 1 or more), or the --runners N flag (main puts it there): how many runners run at once, for `_test_flags`.
    Unset or empty: none given (Vitest's default workers). Anything else exits with 2."""
    raw = os.environ.get('IMPROVEDBROCCOLI_MUT_RUNNERS', '').strip()
    if not raw:
        return None
    if not re.fullmatch(r'\d+', raw) or int(raw) < 1:
        print(f'ERROR: IMPROVEDBROCCOLI_MUT_RUNNERS must be a whole number of 1 or more, not {raw!r}.')
        sys.exit(2)
    return int(raw)


def _vitest(tests, timeout, bail=False):
    """Runs the test files (none: the whole unit suite), with `_test_flags`. `bail` stops vitest at its first failing test (a change needs no more than one).
    The preflight run does not bail; the changed runs bail through `_vitest_bailing`."""
    return _run(TEST_CMD + _test_flags() + (' --bail 1' if bail else '') + ' ' + ' '.join(tests), timeout)


def _vitest_bailing(tests, timeout):
    """Runs the test files with --bail 1, and, when that run exits non-zero without naming a failed test, once more without it, within what is left of
    `timeout`. Vitest 5's bail cancels the workers as soon as a test fails, without waiting for that test's result to reach the summary, so the summary may
    count nothing ("Tests  (203)"), only passes ("Tests  12 passed (203)") or no tests; only a run that names a failed test is trusted as it is. Returns
    (result, rerun): `rerun` is True when the result is the second run's. A change that doesn't load is run twice; it fails fast. Raises
    subprocess.TimeoutExpired as `_vitest` does."""
    t0 = time.perf_counter()
    r = _vitest(tests, timeout, bail=True)
    if r.returncode == 0 or caught_by_tests(r):
        return r, False
    left = max(1, int(timeout - (time.perf_counter() - t0)))
    return _vitest(tests, left), True


def preflight(tests):
    """Runs the union of the selected entries' test files once, unchanged. A failure here (a flaky test, an environment problem) would be scored as a caught change."""
    files = sorted(set(tests))
    if not files:
        return
    print(f'Unchanged run of {len(files)} test file(s) first ...', flush=True)
    try:
        r = _vitest(files, PREFLIGHT_TIMEOUT)
    except subprocess.TimeoutExpired as e:
        print(f'\nSTOP: the unchanged run did not finish in {PREFLIGHT_TIMEOUT} s ({getattr(e, "stopped", "the tests were stopped")}). Nothing was changed.')
        sys.exit(2)
    if r.returncode != 0:
        out = (_text(r.stdout) + _text(r.stderr)).splitlines()
        print('\n'.join(out[-40:]))
        print('\nSTOP: the tests do not pass without any change, so a failing run could not tell a change from a broken test or environment. Nothing was changed. Fix that first.')
        sys.exit(2)
    print('  green', flush=True)


def caught_by_tests(result):
    """True only when a TEST failed. A change that does not compile, a missing test file or a crash also makes vitest exit non-zero, and
    that is not a test noticing the change (the runner calls that BROKEN, not MISSED: see `_load_error`)."""
    if result.returncode == 0:
        return False
    out = _text(result.stdout) + _text(result.stderr)
    return re.search(r'Tests\s+.*\d+ failed', out) is not None


_ANSI = re.compile(r'\x1b\[[0-9;]*m')
_ERROR_LINE = re.compile(r'^(?:(?:[A-Za-z]*Error|AggregateError)\b.*|.*Failed to (?:load|resolve) (?:url|import).*|.*Cannot find (?:module|package).*|.*Transform failed.*|\[?[A-Z_]*PARSE_ERROR\]?.*|.*ERROR:.*)$')


def _load_error(result):
    """The first meaningful error line of vitest's output for a run that exited non-zero with no test failed (the change did not load). For a transform failure the line
    is followed by the parser's message and the `file:line:col` it points at. Falls back to the last non-empty line of the output."""
    out = _ANSI.sub('', _text(result.stdout) + _text(result.stderr))
    lines = [ln.rstrip() for ln in out.splitlines()]
    for i, ln in enumerate(lines):
        t = ln.strip()
        if not t or t.startswith(('❯', 'RUN ', '⎯', 'FAIL')) or not _ERROR_LINE.match(t):
            continue
        if 'Transform failed' in t:
            rest = [x.strip() for x in lines[i + 1:i + 14]]
            msg = next((x for x in rest if x and not x.startswith(('╭', '│', '─', '╰'))), '')
            loc = next((m.group(1).strip() for x in rest if (m := re.search(r'╭─\[\s*(.+?)\s*\]', x))), '')
            t = f'{t} {msg}' + (f' (at {loc})' if loc else '')
        return t[:240]
    nonempty = [ln.strip() for ln in lines if ln.strip() and not set(ln.strip()) <= set('⎯')]
    return nonempty[-1][:240] if nonempty else 'vitest exited non-zero and printed nothing'


def _mutate(src, old, new):
    """Returns (mutated text, None), or (None, why the entry cannot be applied). Entries are written with LF; a file with CRLF line ends is handled
    here (a function gets the text with LF and its result is converted back, so an unchanged text round-trips byte for byte)."""
    crlf = CRLF in src
    mixed = crlf and src.count(CRLF) != src.count(LF)
    if callable(new):
        if crlf:
            if mixed:
                return None, 'the file has mixed line ends'
            src = src.replace(CRLF, LF)
        try:
            mutated = new(src)
        except Exception as e:  # e.g. an anchor the function looks for is gone
            return None, f'its function failed: {type(e).__name__}: {e}'
        if not isinstance(mutated, str):
            return None, 'its function did not return text'
        if crlf:
            mutated = mutated.replace(CRLF, LF)  # its own CRLF must not be doubled
        unchanged = mutated == src
        return (mutated.replace(LF, CRLF) if crlf else mutated), ('the change leaves the text unchanged' if unchanged else None)
    if crlf:
        if mixed and (LF in old or LF in new):
            return None, 'the file has mixed line ends'
        old, new = old.replace(LF, CRLF), new.replace(LF, CRLF)
    n = src.count(old)
    if n != 1:
        return None, f'pattern found {n} times'
    mutated = src.replace(old, new)
    return mutated, ('the change leaves the text unchanged' if mutated == src else None)


def _source(path):
    """(bytes, text, None), or (None, None, why the file cannot be used)."""
    try:
        original = _read(path)
    except OSError as e:
        return None, None, f'the source file cannot be read: {type(e).__name__}: {e}'
    if original is None:
        return None, None, f'the source file {path} is missing (moved or deleted)'
    try:
        return original, original.decode('utf-8'), None
    except UnicodeDecodeError as e:
        return None, None, f'the source file {path} is not UTF-8 text: {e}'


class Outcome:
    """What a run found. caught: changes a test noticed (in the entry's own tests). missed: changes under which every test passed (and the second pass found nothing).
    survivors: the entries that make the run fail apart from BROKEN ones: the missed ones and the SKIPs (with why). broken: (name, why) for a change that did not load.
    timeouts: names whose tests hung under the change. elsewhere: (name, [files]) missed by the entry's tests but caught by the whole suite."""

    def __init__(self):
        self.caught = self.missed = 0
        self.survivors, self.broken, self.timeouts, self.elsewhere = [], [], [], []

    def failed(self):
        return bool(self.survivors or self.broken)


def _report(o):
    print(f'\n{o.caught} caught, {o.missed} missed' + (f', {len(o.broken)} broken' if o.broken else '') + (f', {len(o.timeouts)} hung' if o.timeouts else '')
          + (f', {len(o.elsewhere)} caught elsewhere' if o.elsewhere else ''))
    for s in o.survivors:
        print('  survivor:', s)
    if o.broken:
        print('  broken (the change did not load, so no test ran; neither caught nor missed: rewrite the entry):')
        for name, why in o.broken:
            print(f'    {name}: {why}')
    if o.timeouts:
        print('  hung under the change (a hang is a detection, but look at it; not counted as missed):')
        for name in o.timeouts:
            print(f'    {name}')
    if o.elsewhere:
        print("  caught elsewhere (the entry's own tests missed it; add these files to its test list):")
        for name, files in o.elsewhere:
            print(f'    {name}: add {", ".join(files)}')


def _parse_shard(raw, what):
    """'k/n' (1 <= k <= n) as (k, n); empty or None as None; anything else exits with 2."""
    raw = (raw or '').strip()
    if not raw:
        return None
    m = re.fullmatch(r'(\d+)/(\d+)', raw)
    if not m or not (1 <= int(m.group(1)) <= int(m.group(2))):
        print(f'ERROR: {what} must be k/n with 1 <= k <= n, not {raw!r}.')
        sys.exit(2)
    return int(m.group(1)), int(m.group(2))


def _shard():
    """IMPROVEDBROCCOLI_MUT_SHARD=k/n (1 <= k <= n), or the --shard k/n flag (main puts it in IMPROVEDBROCCOLI_MUT_SHARD): run only every n-th chosen entry, starting at the k-th, so one
    script can be split across parallel worktrees. Unset or empty: every entry. Anything else exits with 2."""
    return _parse_shard(os.environ.get('IMPROVEDBROCCOLI_MUT_SHARD', ''), 'IMPROVEDBROCCOLI_MUT_SHARD')


# ---- results (for --json) and recorded seconds (for --plan)

_RESULTS = []  # one dict per entry looked at, in order; `status` is open-ended: CAUGHT, MISSED, SKIP, ERROR, and whatever the runner adds


def _record(name, path, status, seconds, test=None, why=None):
    r = {'name': name, 'file': str(path).replace('\\', '/'), 'status': status, 'seconds': round(seconds, 2), 'test': test}
    if why:
        r['why'] = why
    _RESULTS.append(r)
    return r


def _failing_files(result):
    """The test files vitest names in its FAIL lines (each once, in order); if there is no FAIL line, those in its ❯ lines."""
    out = _ANSI.sub('', _text(result.stdout) + _text(result.stderr))
    for lead in ('FAIL', '❯'):
        files = []
        for m in re.finditer(r'^\s*' + lead + r'\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)', out, re.M):
            if m.group(1) not in files:
                files.append(m.group(1))
        if files:
            return files
    return []


def _failed_tests(result, most=3):
    """'file > test: its first error line' for the first `most` failed tests vitest names in its FAIL lines (a FAIL line with no test, a file that did not
    load, is left out), each cut to 240 characters: the whole-suite pass says which test failed and how (a timeout, an assertion), not only which file."""
    lines = _ANSI.sub('', _text(result.stdout) + _text(result.stderr)).splitlines()
    found = []
    for i, ln in enumerate(lines):
        m = re.match(r'^\s*FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+>\s+(.+?)\s*$', ln)
        if not m:
            continue
        # Vitest prints the FAIL lines of tests that failed the same way one after another, then one error: skip them to reach it.
        err = next((x.strip() for x in lines[i + 1:i + 12] if x.strip() and not re.match(r'^\s*FAIL\s', x)), '')
        item = (f'{m.group(1)} > {m.group(2)}' + (f': {err}' if err else ''))[:240]
        if item not in found:
            found.append(item)
        if len(found) == most:
            break
    return found


def _first_failing_test(result):
    """The first test file vitest names in a FAIL line, or None."""
    files = _failing_files(result)
    return files[0] if files else None


def _timings_path():
    return os.environ.get('IMPROVEDBROCCOLI_MUT_TIMINGS') or os.path.join(_BASE, 'improvedbroccoli-mutation', 'timings.json')


def _timing_key(name):
    return f'{os.path.basename(sys.argv[0]) if sys.argv else ""}::{name}'


def _read_timings():
    """{key: [seconds, ...]} from the timings file (outside the repo); {} if there is none or it cannot be read."""
    try:
        with open(_timings_path(), 'rb') as f:
            d = json.loads(f.read().decode('utf-8'))
    except (OSError, ValueError):
        return {}
    e = d.get('entries') if isinstance(d, dict) else None
    if not isinstance(e, dict):
        return {}
    return {k: [float(x) for x in v if isinstance(x, (int, float)) and not isinstance(x, bool)] for k, v in e.items() if isinstance(v, list)}


def _append_timings(pairs):
    """Appends each (key, seconds) to the timings file, keeping the last 5 per key. Parallel runners share the file, so it is changed under a lock file made with
    O_EXCL (taken over after 30 s; a lock another runner is removing, which Windows reports as PermissionError, is waited for like one it holds). A failure here only prints a warning: seconds are a convenience, never a reason to fail a run."""
    if not pairs:
        return
    path = _timings_path()
    lock = path + '.lock'
    fd = None
    try:
        os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
        deadline = time.time() + 10
        while fd is None:
            try:
                fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except (FileExistsError, PermissionError):  # (Windows raises PermissionError while a peer's remove of the lock file is pending)
                try:
                    if time.time() - os.path.getmtime(lock) > 30:
                        os.remove(lock)
                        continue
                except OSError:
                    pass
                if time.time() > deadline:
                    print(f"WARNING: the timings file {path} is locked; this run's seconds were not recorded.", file=sys.stderr)
                    return
                time.sleep(0.05)
        data = _read_timings()
        for k, sec in pairs:
            data.setdefault(k, []).append(round(sec, 2))
            data[k] = data[k][-5:]
        _atomic_write(path, json.dumps({'version': 1, 'entries': data}, indent=1).encode('utf-8'))
    except OSError as e:
        print(f'WARNING: cannot record the seconds in {path}: {e}', file=sys.stderr)
    finally:
        if fd is not None:
            os.close(fd)
            try:
                os.remove(lock)
            except OSError:
                pass


_PLANNED = None  # how many entries the run chose (after the name filter, --files, --changed, --names-file and the shard); None until it has chosen


def _write_json(path, started, state, complete=False, exit_code=None):
    """The --json file: totals by status (whatever statuses there are), and one record per entry. `state` is 'running' (written first, to fail early on a bad path) or 'done'
    (also for a run that stopped early). `complete` is true only when the run went through every entry and returned; `exit` is the exit code the script ends with (None if it was
    stopped by Ctrl+C or an error); `planned` is the entries chosen. A refused, stopped or interrupted run has complete false: it is not a clean run with no entries."""
    totals = {}
    for r in _RESULTS:
        totals[r['status']] = totals.get(r['status'], 0) + 1
    doc = {'script': os.path.basename(sys.argv[0]) if sys.argv else '', 'state': state, 'started': started,
           'finished': time.strftime('%Y-%m-%d %H:%M:%S') if state != 'running' else None,
           'shard': os.environ.get('IMPROVEDBROCCOLI_MUT_SHARD', '').strip() or None, 'totals': totals, 'entries': _RESULTS,
           'complete': bool(complete), 'exit': exit_code, 'planned': _PLANNED}
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        _atomic_write(path, json.dumps(doc, indent=1).encode('utf-8'))
        return True
    except OSError as e:
        print(f'WARNING: cannot write the results to {path}: {e}', file=sys.stderr)
        return False


def run_entries(entries, only=None, second_pass=True):
    """Runs the entries (name, path, old, new, tests) whose name contains `only`, and of those only the shard IMPROVEDBROCCOLI_MUT_SHARD names (`_shard`). `new` may be a
    function of the text; an entry with no tests is not run. Each change runs its tests with vitest's --bail 1, and once more without it when that run names
    no failed test (`_vitest_bailing`). Returns an `Outcome`. With `second_pass`, a missed change is run once more against the whole unit suite. A filter or a
    shard that matches nothing exits with 2."""
    global _PLANNED
    chosen = [e for e in entries if e[4] and (not only or only in e[0])]
    shard = _shard()
    if shard:
        k, n = shard
        chosen = chosen[k - 1::n]
        print(f'shard {k}/{n}: {len(chosen)} entries')
    _PLANNED = len(chosen)
    if not chosen:
        print(f'ERROR: no entry to run: none has a name containing {only!r} and a test.' if only else 'ERROR: no entry to run.')
        sys.exit(2)
    _begin_writing()  # the lock and the recovery come before even the unchanged run: a mutant left by an interrupted run would fail it
    preflight([t for e in chosen for t in e[4]])
    timed = []
    try:
        return _run_chosen(chosen, timed, second_pass)
    finally:
        _append_timings(timed)  # also when the run stops early


def _run_chosen(chosen, timed, second_pass=True):
    o = Outcome()
    missed = []  # (name, path, original, mutated bytes, its record) for the second pass
    for name, path, old, new, tests in chosen:
        t0 = time.perf_counter()
        original, text, why = _source(path)
        mutated = None
        if not why:
            mutated, why = _mutate(text, old, new)
        if why:
            print(f'SKIP  {name}: {why}')
            o.survivors.append(f'{name} ({why})')
            _record(name, path, 'SKIP', time.perf_counter() - t0, why=why)
            continue
        stopped = None
        rerun = False
        mutated_b = mutated.encode('utf-8')
        with changed(path, original, mutated_b):
            try:
                r, rerun = _vitest_bailing(tests, ENTRY_TIMEOUT)
            except subprocess.TimeoutExpired as e:
                stopped = getattr(e, 'stopped', 'the tests were stopped')
        secs = time.perf_counter() - t0
        timed.append((_timing_key(name), secs))
        if stopped:
            o.timeouts.append(name)
            _record(name, path, 'TIMEOUT', secs, why=f'the tests did not finish in {ENTRY_TIMEOUT} s')
            print(f'TIMEOUT  {name}: the tests did not finish in {ENTRY_TIMEOUT} s ({stopped}); the file was put back, and the run goes on.')
        elif r.returncode == 0:
            o.missed += 1
            o.survivors.append(name)
            # A bailing run that failed without naming a test, then a rerun that passed: the change may be caught only now and then (a flaky test).
            note = 'the run with --bail failed without naming a test; the run without it passed' if rerun else None
            missed.append((name, path, original, mutated_b, _record(name, path, 'MISSED', secs, why=note)))
            print(f'MISSED  {name}' + (f' ({note})' if note else ''))
        elif caught_by_tests(r):
            o.caught += 1
            _record(name, path, 'CAUGHT', secs, test=_first_failing_test(r))
            print(f'CAUGHT  {name}')
        else:
            why = _load_error(r)
            o.broken.append((name, why))
            _record(name, path, 'BROKEN', secs, why=why)
            print(f'BROKEN  {name}: {why}')
    if second_pass and missed:
        _second_pass(missed, o)
    return o


def _suite_not_green():
    """Runs the whole unit suite once, unchanged. None if it is green; else why not (a failed test, a load error or a timeout), naming the failing files. Without this a flaky or
    broken test anywhere would fail under every change in the second pass, and every survivor would read as caught elsewhere."""
    print('  unchanged run of the whole unit suite first ...', flush=True)
    try:
        r, _ = _vitest_bailing([], ENTRY_TIMEOUT)
    except subprocess.TimeoutExpired as e:
        return f'the unchanged whole-suite run did not finish in {ENTRY_TIMEOUT} s ({getattr(e, "stopped", "the tests were stopped")})'
    if r.returncode == 0:
        print('    green', flush=True)
        return None
    files = _failing_files(r)
    if caught_by_tests(r):
        tests = _failed_tests(r)
        return ('the unchanged whole suite has a failing test' + (f' in {", ".join(files)}' if files else ' (no file named in the output)')
                + (f' ({"; ".join(tests)})' if tests else ''))
    return f'the unchanged whole-suite run did not load or finish cleanly ({_load_error(r)})' + (f'; files named: {", ".join(files)}' if files else '')


def _second_pass(missed, o):
    """Runs each missed change once more against the whole unit suite, held in place the same way as in the first pass (with --bail 1, and without it when that
    run names no failed test: `_vitest_bailing`). A test that fails there makes it CAUGHT-ELSEWHERE (no longer a survivor): the entry's test list should gain
    the failing files. A run that hangs or does not fail leaves it MISSED (a hang gets a note in its record)."""
    print(f'\nSecond pass: {len(missed)} missed change(s) against the whole unit suite ...', flush=True)
    why = _suite_not_green()
    if why:
        print(f'WARNING: the second pass is skipped, and the {len(missed)} missed change(s) stay MISSED: {why}')
        for _, _, _, _, rec in missed:
            rec['why'] = 'the second pass was skipped: ' + why
        return
    for name, path, original, mutated_b, rec in missed:
        t0 = time.perf_counter()
        stopped = None
        with changed(path, original, mutated_b):
            try:
                r, _ = _vitest_bailing([], ENTRY_TIMEOUT)
            except subprocess.TimeoutExpired as e:
                stopped = getattr(e, 'stopped', 'the tests were stopped')
        if stopped:
            rec['why'] = f'the whole-suite run did not finish in {ENTRY_TIMEOUT} s'
            print(f'  still MISSED  {name}: the whole-suite run did not finish in {ENTRY_TIMEOUT} s ({stopped}); the file was put back.')
        elif caught_by_tests(r):
            files = _failing_files(r) or ['(a test file the output does not name)']
            rec['status'], rec['test'], rec['seconds'] = 'CAUGHT-ELSEWHERE', ', '.join(files), round(rec['seconds'] + time.perf_counter() - t0, 2)
            o.missed -= 1
            o.survivors.remove(name)
            o.elsewhere.append((name, files))
            print(f'CAUGHT-ELSEWHERE  {name}: add {", ".join(files)} to its tests')
        else:
            print(f'  still MISSED  {name}')


def finish(o):
    """Prints the totals and what needs a look, and exits 1 if any change was missed, an entry no longer matches the code (SKIP) or a change did not load (BROKEN).
    Hangs and changes caught elsewhere are listed but do not fail the run."""
    _report(o)
    sys.exit(1 if o.failed() else 0)


# ---- the read-only modes: nothing here takes the lock or writes a file

def _at_head(path):
    """(bytes, text, None), or (None, None, why): the file as the last commit has it (`git show HEAD:<path>`)."""
    rel = os.path.relpath(os.path.abspath(os.path.join(ROOT, path)), ROOT).replace(os.sep, '/')
    try:
        r = subprocess.run(['git', 'show', 'HEAD:' + rel], cwd=ROOT, capture_output=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as e:
        return None, None, f'git show HEAD:{rel} failed: {type(e).__name__}: {e}'
    if r.returncode != 0:
        return None, None, f'{rel} is not in HEAD ({_text(r.stderr).strip()})'
    try:
        return r.stdout, r.stdout.decode('utf-8'), None
    except UnicodeDecodeError as e:
        return None, None, f'{rel} in HEAD is not UTF-8 text: {e}'


def _chosen_by_name(entries, only):
    return [e for e in entries if not only or (isinstance(e, (tuple, list)) and e and only in str(e[0]))]


def check_entries(entries, only=None, at_head=False):
    """The static check: applies the runner's own `_mutate` to each entry (honouring the name filter) without writing anything. Returns (problems, warnings, count),
    each problem and warning a line of text. Problems: a source that cannot be read, a passage not found exactly once, a replacement that changes nothing (also a
    function that returns its input), a function that fails, an entry with no test files (the runner does not run it), a test file that does not exist, a
    malformed entry. Warnings: a passage with a `//` or `/*` comment in it, a name used twice."""
    problems, warnings, cache, seen = [], [], {}, {}
    chosen = _chosen_by_name(entries, only)
    for e in chosen:
        if not (isinstance(e, (tuple, list)) and len(e) == 5):
            problems.append(f'{e!r:.80}: an entry is not (name, path, old, new, tests)')
            continue
        name, path, old, new, tests = e
        seen[name] = seen.get(name, 0) + 1
        if old is None and new is None:  # a note kept in the list (no change to make); the runner never runs it, as it has no tests
            if tests:
                problems.append(f'{name}: no passage and no replacement, but it names tests')
            else:
                problems.append(f'{name}: no passage and no test files, so the runner would not run it')
            continue
        if not isinstance(path, str) or not (isinstance(old, str) or callable(new)) or not (isinstance(new, str) or callable(new)):
            problems.append(f'{name}: an entry is not (name, path, old, new, tests) with text where text belongs')
            continue
        if path not in cache:
            cache[path] = _at_head(path) if at_head else _source(os.path.join(ROOT, path))
        _, text, why = cache[path]
        if why:
            problems.append(f'{name}: {why}')
        else:
            _, why = _mutate(text, old, new)
            if why:
                problems.append(f'{name}: {why}' + (' (its function returns the text it was given)' if callable(new) and 'unchanged' in why else ''))
        if not tests:
            problems.append(f'{name}: no test files, so the runner would not run it')
        elif not isinstance(tests, (list, tuple)) or not all(isinstance(t, str) for t in tests):
            problems.append(f'{name}: the tests are not a list of file names')
        else:
            for t in tests:
                if not os.path.exists(os.path.join(ROOT, t)):
                    problems.append(f'{name}: the test file {t} does not exist')
        if isinstance(old, str) and re.search(r'//|/\*', old.replace('://', '')):
            warnings.append(f'{name}: the passage contains a // or /* comment')
    for name, n in seen.items():
        if n > 1:
            warnings.append(f'{name}: the name is used by {n} entries')
    return problems, warnings, len(chosen)


def entry_groups(entries, only=None):
    """{prefix: count}: the text before the first `:` in the entry names (an entry whose name has none is counted under '(none)'), in order of first appearance. A malformed entry is left out (`check_entries` reports it)."""
    groups = {}
    for e in _chosen_by_name(entries, only):
        if not _wellformed(e):
            continue  # `check_entries` reports it as a problem
        name = str(e[0])
        g = name.split(':', 1)[0] if ':' in name else '(none)'
        groups[g] = groups.get(g, 0) + 1
    return groups


def check_groups(entries, groups):
    """Problems with a script's GROUPS (its groups' descriptions, printed by --groups): missing, a group of entries it does not describe, a description of
    no entries. For the whole entry list only (a filter would leave descriptions without entries)."""
    if not isinstance(groups, dict) or not groups:
        return ['the script has no GROUPS (a dict of each group prefix and a one-line description, passed as main(M, groups=GROUPS))']
    used = entry_groups(entries)
    problems = [f'group {g!r} ({n} entries) has no description in GROUPS' for g, n in used.items() if g not in groups]
    problems += [f'GROUPS describes {g!r}, which no entry uses' for g in groups if g not in used]
    problems += [f'GROUPS[{g!r}] is not a one-line text' for g, d in groups.items() if not isinstance(d, str) or not d.strip() or NL in d]
    return problems


# ---- choosing entries: the name filter, --files, --changed and --names-file (all must hold), then the shard

def _wellformed(e):
    return isinstance(e, (tuple, list)) and len(e) == 5 and isinstance(e[1], str)


def _norm_rel(path):
    """A path from the repo root in one spelling (slashes, and lower case on Windows), so that spellings compare equal."""
    p = os.path.normpath(os.path.join(ROOT, str(path).replace('\\', '/')))
    try:
        rel = os.path.relpath(p, ROOT)
    except ValueError:  # another drive
        rel = p
    rel = rel.replace(os.sep, '/')
    return rel.lower() if os.name == 'nt' else rel


def _git_names(args):
    try:
        r = subprocess.run(['git', '-c', 'core.quotepath=off'] + args, cwd=ROOT, capture_output=True, timeout=120)
    except (OSError, subprocess.SubprocessError) as e:
        print(f'ERROR: git {" ".join(args)} failed: {type(e).__name__}: {e}')
        sys.exit(2)
    if r.returncode != 0:
        print(f'ERROR: git {" ".join(args)} failed: {_text(r.stderr).strip()}')
        sys.exit(2)
    return [_norm_rel(n) for n in _text(r.stdout).split('\0') if n]


def changed_paths(base='HEAD'):
    """The files that differ from `base` in the working tree (git diff --name-only --no-renames <base>, so both paths of a renamed file are listed), plus the untracked ones that are not ignored, as `_norm_rel` paths."""
    if base.startswith('-'):
        print(f'ERROR: --changed takes a commit, not {base!r}.')
        sys.exit(2)
    return set(_git_names(['diff', '--name-only', '--no-renames', '--relative', '-z', base, '--']) + _git_names(['ls-files', '--others', '--exclude-standard', '-z']))


def _read_names_file(path):
    try:
        raw = _read(path)
    except OSError as e:
        print(f'ERROR: cannot read the names file {path}: {type(e).__name__}: {e}')
        sys.exit(2)
    if raw is None:
        print(f'ERROR: the names file {path} does not exist.')
        sys.exit(2)
    # Windows PowerShell 5.1's `>` writes UTF-16 with a byte-order mark, and its `-Encoding utf8` UTF-8 with one; a mark left in place would spoil the first name
    text = raw.decode('utf-16', 'replace') if raw[:2] in (b'\xff\xfe', b'\xfe\xff') else raw.decode('utf-8-sig', 'replace')
    return {ln.strip() for ln in text.split('\n') if ln.strip()}


def _warn_unmatched_names(entries, names):
    """Warns (on stderr) about each name in the names file that no entry of the script has (a typo, a renamed entry or another script's name)."""
    known = {str(e[0]) for e in entries if isinstance(e, (tuple, list)) and e}
    missing = sorted(n for n in names if n not in known)
    if missing:
        print(f'WARNING: {len(missing)} name(s) in the names file match no entry of this script: ' + '; '.join(missing[:20]) + (' ...' if len(missing) > 20 else ''), file=sys.stderr)
    return missing


def select_entries(entries, only=None, files=None, changed=None, names=None):
    """The entries that pass every filter given (none given: all of them, malformed ones too, as before; with any filter a malformed entry is left out).
    only: the name contains this text. files: a comma-separated list of source files. changed: a base; the source file or one of the test files differs from it.
    names: a set of exact names."""
    sel = _chosen_by_name(entries, only)
    if files is not None:
        wanted = {_norm_rel(f.strip()) for f in files.split(',') if f.strip()}
        sel = [e for e in sel if _wellformed(e) and _norm_rel(e[1]) in wanted]
    if changed is not None:
        diff = changed_paths(changed)
        sel = [e for e in sel if _wellformed(e) and (_norm_rel(e[1]) in diff or any(isinstance(t, str) and _norm_rel(t) in diff for t in (e[4] or ())))]
    if names is not None:
        sel = [e for e in sel if _wellformed(e) and str(e[0]) in names]
    return sel


def apply_shard(entries, shard):
    """The k-th of n shards of the entries the runner would run (those with tests), as `run_entries` takes it."""
    if not shard:
        return entries
    k, n = shard
    return [e for e in entries if _wellformed(e) and e[4]][k - 1::n]


# ---- --plan: shards for N parallel runners

def _quote(a):
    return a if re.fullmatch(r'[\w./:=@%+,-]+', a) else '"' + a.replace('"', '\\"') + '"'


def _entry_costs(runnable):
    """([cost per entry], seconds_known): the mean of the recorded seconds for each entry, an entry with none costing the mean of the known ones; with no recorded seconds
    at all every entry costs 1 and seconds_known is 0."""
    t = _read_timings()
    known = [sum(v) / len(v) if (v := t.get(_timing_key(e[0]))) else None for e in runnable]
    have = [k for k in known if k is not None]
    if not have:
        return [1.0] * len(runnable), 0
    fill = sum(have) / len(have)
    return [k if k is not None else fill for k in known], len(have)


def build_plan(runnable, costs, n):
    """Splits the runnable entries over up to n runners. Whole source files are kept together where they fit (a runner then runs fewer test files); a file whose cost is
    over a runner's share is cut in round-robin pieces, as `--shard k/m` cuts it. Pieces are dealt out largest first to the lightest runner. Returns a list of
    (load, entry count, [(file, (k, m) or None)]) in runner order, empty runners left out."""
    groups = {}
    for i, e in enumerate(runnable):
        groups.setdefault(_norm_rel(e[1]), (e[1].replace('\\', '/'), []))[1].append(i)
    target = sum(costs) / n
    pieces = []
    for shown, idx in groups.values():
        total = sum(costs[i] for i in idx)
        m = min(n, len(idx), max(1, -(-int(total * 1000) // max(int(target * 1000), 1)))) if n > 1 else 1
        if m <= 1:
            pieces.append((total, len(idx), shown, None))
        else:
            for j in range(m):
                pieces.append((sum(costs[i] for i in idx[j::m]), len(idx[j::m]), shown, (j + 1, m)))
    pieces.sort(key=lambda p: -p[0])
    bins = [[0.0, 0, []] for _ in range(n)]
    for load, count, shown, sh in pieces:
        b = min(bins, key=lambda x: x[0])
        b[0] += load
        b[1] += count
        b[2].append((shown, sh))
    return [tuple(b) for b in bins if b[2]]


def print_plan(runnable, args, n, max_seconds=None):
    """Prints one line per runner: the command (the same filters, `--files` and `--shard` that make this runner's part) and, after a #, its entries and estimate."""
    script = 'tools/mutation/' + (os.path.basename(sys.argv[0]) if sys.argv else 'SCRIPT.py')
    costs, known = _entry_costs(runnable)
    by_seconds = known > 0
    plan = build_plan(runnable, costs, n)
    carry = ([_quote(args.filter)] if args.filter else []) + (['--changed'] + ([] if args.changed == 'HEAD' else [_quote(args.changed)]) if args.changed is not None else []) \
        + (['--names-file', _quote(args.names_file)] if args.names_file else [])
    print(f'# {len(runnable)} entries over {len(plan)} runner(s), balanced by '
          + (f'recorded seconds ({known} of {len(runnable)} entries have some; the rest count as the average)' if by_seconds else 'entry count (no seconds recorded yet)')
          + '; each command is run from the repo root, one runner per command line')
    for k, (load, count, parts) in enumerate(plan, 1):
        whole = [f for f, sh in parts if sh is None]
        cmds = []
        if whole:
            cmds.append(' '.join(['python', script] + carry + ['--files', ','.join(sorted(whole)), '--runners', str(len(plan))]))
        for f, sh in sorted((p for p in parts if p[1]), key=lambda p: (p[0], p[1])):
            cmds.append(' '.join(['python', script] + carry + ['--files', f, '--shard', f'{sh[0]}/{sh[1]}', '--runners', str(len(plan))]))
        print(' ; '.join(cmds) + f'  # runner {k}/{len(plan)}: {count} entries' + (f', ~{load:.0f} s' if by_seconds else ''))
    if max_seconds is not None:
        if not by_seconds:
            print(f'# --max-seconds {max_seconds:g}: no seconds are recorded yet (a run with --json records them), so it cannot be checked.')
            return 0
        worst = max(b[0] for b in plan)
        if worst > max_seconds:
            better = next((m for m in range(n + 1, min(len(runnable), 64) + 1) if max(b[0] for b in build_plan(runnable, costs, m)) <= max_seconds), None)
            print(f'# OVER: the longest runner is estimated at {worst:.0f} s, over {max_seconds:g} s; '
                  + (f'--plan {better} would bring it to {max(b[0] for b in build_plan(runnable, costs, better)):.0f} s.' if better else 'no number of runners up to 64 gets it under.'))
            return 1
        print(f'# within {max_seconds:g} s: the longest runner is estimated at {worst:.0f} s.')
    return 0


def _parser():
    import argparse
    ap = argparse.ArgumentParser(
        description='Runs a mutation script: each entry changes one passage of a source file, and the tests must fail. The filters combine (an entry must pass every one '
                    'given): the name filter, --files, --changed, --names-file. The shard (--shard or IMPROVEDBROCCOLI_MUT_SHARD) is taken from what they leave, in the script\'s order: filter first, then shard.')
    ap.add_argument('filter', nargs='?', default=None, help='run only the entries whose name contains this text (put it before --changed, which would take it as its base)')
    ap.add_argument('--check', action='store_true', help='read-only: check every entry (passage found once, a real change, tests named and present) and exit')
    ap.add_argument('--list', action='store_true', help='read-only: print the entry names and exit')
    ap.add_argument('--groups', action='store_true', help='read-only: print the name prefixes (before the first colon) with their counts and exit')
    ap.add_argument('--at-head', action='store_true', help='with --check: read the sources from HEAD (git show) instead of the working tree')
    ap.add_argument('--files', metavar='A,B', default=None, help='only the entries whose source file is one of these (paths from the repo root, / or \\)')
    ap.add_argument('--changed', nargs='?', const='HEAD', default=None, metavar='BASE',
                    help='only the entries whose source file or one of whose test files differs from BASE (default HEAD) in the working tree, untracked files included')
    ap.add_argument('--names-file', metavar='FILE', default=None, help='only the entries whose names are listed in FILE, one per line')
    ap.add_argument('--shard', metavar='K/N', default=None,
                    help='like IMPROVEDBROCCOLI_MUT_SHARD (this wins): run only every N-th chosen entry from the K-th. With --list, --groups and --check it applies too; the environment variable does not')
    ap.add_argument('--runners', type=int, metavar='N', default=None,
                    help='when running: how many runners run at once (like IMPROVEDBROCCOLI_MUT_RUNNERS; this wins), so each gives Vitest only its share of the workers')
    ap.add_argument('--no-second-pass', action='store_true', help='when running: do not re-run the missed changes against the whole unit suite (that run turns a miss into CAUGHT-ELSEWHERE when another test file fails)')
    ap.add_argument('--plan', type=int, metavar='N', default=None, help='read-only: print a plan of shards for N parallel runners (one command per line), balanced by recorded seconds if there are any, else by entry count')
    ap.add_argument('--max-seconds', type=float, metavar='S', default=None, help='with --plan: say whether the longest runner is estimated under S seconds (exit 1 if not, naming a larger N that is)')
    ap.add_argument('--json', metavar='OUT', default=None, help='when running: write the results (name, file, status, seconds, first failing test, totals) to OUT; every run also appends its seconds to the timings file (IMPROVEDBROCCOLI_MUT_TIMINGS, default %%LOCALAPPDATA%%\\improvedbroccoli-mutation\\timings.json)')
    return ap


def report_check(problems, warnings, label=''):
    """Prints the warnings and the problems, each line led by `label` if given. Returns the number of problems."""
    pre = f'{label}: ' if label else ''
    for w in warnings:
        print(f'WARN     {pre}{w}')
    for p in problems:
        print(f'PROBLEM  {pre}{p}')
    return len(problems)


def main(entries, argv=None, groups=None):
    """The entry point of a mutation script: `if __name__ == '__main__': main(M, groups=GROUPS)`. With --check, --list, --groups or --plan it only reads; otherwise it runs the
    entries chosen by the name filter, --files, --changed and --names-file (all of them must hold), then the shard, and exits with `finish`. --json writes the results."""
    args = _parser().parse_args(sys.argv[1:] if argv is None else argv)
    readonly = args.list or args.groups or args.check or args.plan is not None
    if args.at_head and not args.check:
        print('ERROR: --at-head goes with --check.')
        sys.exit(2)
    if args.json and readonly:
        print('ERROR: --json goes with a run; --check, --list, --groups and --plan only read.')
        sys.exit(2)
    if args.max_seconds is not None and args.plan is None:
        print('ERROR: --max-seconds goes with --plan.')
        sys.exit(2)
    if args.plan is not None and (args.plan < 1 or args.shard):
        print('ERROR: --plan takes a number of runners of 1 or more, and makes the shards itself (no --shard).')
        sys.exit(2)
    started = time.strftime('%Y-%m-%d %H:%M:%S')
    # The file says "running, not complete" before anything can stop the run (a bad names file, shard or --changed base), so a file from an earlier run at
    # the same path can't be taken for this one; a bad path is found here, before the long run.
    if args.json and not _write_json(args.json, started, 'running'):
        sys.exit(2)
    shard = _parse_shard(args.shard, '--shard')
    if shard:
        os.environ['IMPROVEDBROCCOLI_MUT_SHARD'] = args.shard.strip()  # the runner reads it from there
    if args.runners is not None:
        if args.runners < 1:
            print('ERROR: --runners takes a whole number of 1 or more.')
            sys.exit(2)
        os.environ['IMPROVEDBROCCOLI_MUT_RUNNERS'] = str(args.runners)  # `_test_flags` reads it from there
    names = _read_names_file(args.names_file) if args.names_file else None
    if names is not None:
        _warn_unmatched_names(entries, names)
    selected = select_entries(entries, args.filter, args.files, args.changed, names)
    if args.plan is not None:
        runnable = [e for e in selected if _wellformed(e) and e[4]]
        if not runnable:
            print('ERROR: no entry to plan: none passes the filters and has a test.')
            sys.exit(2)
        sys.exit(print_plan(runnable, args, args.plan, args.max_seconds))
    if readonly:
        view = apply_shard(selected, shard)  # only an explicit --shard; the environment variable has only ever steered a run
        if args.list:
            for e in view:
                print(e[0])
        if args.groups:
            for g, n in entry_groups(view).items():
                print(f'{g}: {n}' + (f'  {groups[g]}' if groups and g in groups else ''))
        if args.check:
            problems, warnings, count = check_entries(view, None, args.at_head)
            if len(view) == len(entries):  # the whole list: GROUPS must describe exactly its groups
                problems += check_groups(entries, groups)
            report_check(problems, warnings)
            print(f'\n{count} entries checked: {len(problems)} problem(s), {len(warnings)} warning(s)')
            sys.exit(1 if problems else 0)
        sys.exit(0)
    if not args.json:
        finish(run_entries(selected, args.filter, not args.no_second_pass))
    complete, code = False, None  # until the run returns: a refusal by the lock, a red unchanged run (exit 2) or Ctrl+C leaves the file saying it did not complete
    try:
        result = run_entries(selected, args.filter, not args.no_second_pass)
        complete, code = True, (1 if result.failed() else 0)
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        raise
    finally:
        _write_json(args.json, started, 'done', complete, code)  # also when the run stops early (exit 2, Ctrl+C): what was done is kept
    finish(result)
