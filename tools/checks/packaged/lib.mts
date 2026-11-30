// The shared parts of the packaged-app checks (KaDesk's decision 50): where things are, the PASS/FAIL printer, waiting, starting and ending the
// app, and the page and real-input helpers the parts use. Node only (Windows), no npm package. Usage:
//
//   import { paths, makeCheck, run, launch, connectPage, killAll, until, waitFor, realClick } from './lib.mts';
//   const c = makeCheck('a');
//   await run(c, async () => {
//     c.section(1, 'start');
//     const app = await launch({ port: 9421, synthetic: true, profile });
//     const page = await connectPage(app.port);
//     c.check('the page says PRODUCTION', (await textOf(page)).includes('PRODUCTION'));
//   }, async () => { await killAll(); });
//
// The real input (clicks, keys, native boxes) goes through the PowerShell helpers in ./ps/: each prints one JSON line, which `ps()`
// parses. The guards live in those helpers: a click is made only on a window of an allowed process.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, sleep, targets } from './cdp.mts';

export { sleep };

// ---- Where things are --------------------------------------------------------------------------------------------------------------
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
/** `ROOT`: the repo. `EXE`: the packaged app (override with IMPROVEDBROCCOLI_EXE). `OUT`: where logs go (IMPROVEDBROCCOLI_CHECK_OUT, which run.mts sets; a
 * folder in the temporary folder otherwise), made if missing. `PS`: the PowerShell helpers. */
export const paths: { ROOT: string; EXE: string; OUT: string; PS: string } = {
  ROOT,
  EXE: process.env.IMPROVEDBROCCOLI_EXE ?? resolve(ROOT, 'apps/desktop/out/improvedbroccoli-win32-x64/improvedbroccoli.exe'),
  OUT: process.env.IMPROVEDBROCCOLI_CHECK_OUT ?? resolve(tmpdir(), 'improvedbroccoli-checks'),
  PS: resolve(HERE, 'ps'),
};
mkdirSync(paths.OUT, { recursive: true });

// ---- PASS / FAIL -------------------------------------------------------------------------------------------------------------------
export interface Check {
  /** Prints `PASS  name  (detail)` or `FAIL  name  (detail)` (the lines run.mts counts); returns `ok`. */
  check(name: string, ok: boolean, detail?: string): boolean;
  /** Prints a `NOTE` line (never counted). */
  note(text: string): void;
  /** Prints `--- n. title`. */
  section(n: number, title: string): void;
  /** Prints `N passed, M failed` (and the failed ones again, indented, so they are not counted twice); sets `process.exitCode` to 1 on a
   * failure or when no step ran. Idempotent. */
  finish(): void;
}

interface Result {
  where: string;
  name: string;
  ok: boolean;
  detail: string;
}

/** The recorder of a script error for each printer: `run()` uses it, and it is not part of the printer's public face. */
const scriptErrors = new WeakMap<Check, (e: unknown) => void>();

/** The printer of one check script: PASS / FAIL / NOTE / `---` lines, counted by `finish()`. */
export function makeCheck(_name: string): Check {
  const results: Result[] = [];
  let where = '-';
  let finished = false;
  const self: Check = {
    check(name, ok, detail = '') {
      results.push({ where, name, ok: !!ok, detail: String(detail ?? '') });
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
      return !!ok;
    },
    note(text) {
      console.log(`NOTE  ${text}`);
    },
    section(n, title) {
      where = String(n);
      console.log(`--- ${n}. ${title}`);
    },
    finish() {
      if (finished) return;
      finished = true;
      const failed = results.filter((r) => !r.ok);
      console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
      for (const r of failed) console.log(`   FAIL [${r.where}] ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
      process.exitCode = results.length > 0 && failed.length === 0 ? 0 : 1; // a failing run must not look like a passing one to a script
    },
  };
  scriptErrors.set(self, (e) => {
    const lines = String((e as Error | undefined)?.message ?? e).split('\n');
    const message = lines[0] ?? '';
    results.push({ where, name: '(script error)', ok: false, detail: message });
    console.log(`ERROR  (script error) ${message}`);
    // The rest of the message (a launch failure carries the app's last lines) in full, indented so no line reads as a PASS, FAIL or
    // ERROR line, then where it was thrown.
    for (const l of lines.slice(1)) console.log(`    | ${l}`);
    const stack = (e as Error | undefined)?.stack;
    if (stack) console.log(stack.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 5).join('\n'));
  });
  return self;
}

/**
 * Runs a part's `main`, so that nothing can end the run without a count: an exception becomes `ERROR  (script error) ...` (a failure),
 * `cleanup` always runs (its own failure is a failed check named `cleanup`), and `finish()` prints the summary and sets the exit code.
 * Then the process ends (after stdout has drained), so a timer a part left behind cannot hold the run open.
 */
export async function run(c: Check, main: () => Promise<void>, cleanup?: () => Promise<void> | void): Promise<void> {
  try {
    await main();
  } catch (e) {
    const record = scriptErrors.get(c);
    if (record) record(e);
    else console.log(`ERROR  (script error) ${String((e as Error | undefined)?.message ?? e)}`);
  } finally {
    try {
      await cleanup?.();
    } catch (e) {
      c.check('cleanup', false, String((e as Error | undefined)?.message ?? e));
    }
    c.finish();
  }
  await new Promise<void>((done) => {
    const fallback = setTimeout(done, 2000);
    fallback.unref();
    process.stdout.write('', () => done());
  });
  process.exit(process.exitCode ?? 0);
}

/** The time a part may use, in ms: `IMPROVEDBROCCOLI_PART_BUDGET_MS` (run.mts sets it to the part's timeout less 90 s) when it is a positive integer,
 * else 150 s. A part keeps its own deadline from it, so its cleanup ends before run.mts's timeout. */
export function partBudgetMs(): number {
  const n = Number(process.env.IMPROVEDBROCCOLI_PART_BUDGET_MS);
  return Number.isInteger(n) && n > 0 ? n : 150_000;
}

// ---- Waiting -----------------------------------------------------------------------------------------------------------------------
/** Polls `cond` (sync or async) every `every` ms (50 is right for UI work) until it is truthy; resolves with that value. Throws
 * `timed out: <what>`. An error thrown by `cond` itself propagates. */
export async function until<T>(cond: () => T | Promise<T>, ms: number, what: string, every = 50): Promise<NonNullable<T>> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await cond();
    if (v) return v as NonNullable<T>;
    await sleep(every);
  }
  throw new Error(`timed out: ${what}`);
}

// ---- Windows processes -------------------------------------------------------------------------------------------------------------
/** The longest one PowerShell or taskkill call may take, in ms; past it the call throws (a hung helper must not hang the run). */
const EXEC_TIMEOUT_MS = 30000;

/** The system programs by absolute path (a bare name is searched for in the current folder first). */
const SYSTEM = process.env.SystemRoot ?? 'C:\\Windows';
const POWERSHELL = resolve(SYSTEM, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = resolve(SYSTEM, 'System32', 'taskkill.exe');

interface Exec {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs a program to its end; never rejects (the caller reads `code`). */
function exec(file: string, args: string[], timeout = EXEC_TIMEOUT_MS): Promise<Exec> {
  return new Promise((res) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      const code = !e ? 0 : typeof e.code === 'number' ? e.code : null;
      res({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') + (e && code === null ? ` ${e.message}` : ''), timedOut: !!e?.killed });
    });
  });
}

/**
 * Runs a helper in ./ps/ as `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <PS>/<script> -Name value ...` (a `true`
 * boolean is a bare switch `-Name`, `false` is left out) and returns its last non-empty output line, parsed as JSON. Throws, with the
 * helper's stderr, on a non-zero exit, a timeout (30 s) or output that is not JSON.
 */
export async function ps<T = unknown>(script: string, args: Record<string, string | number | boolean> = {}): Promise<T> {
  const argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve(paths.PS, script)];
  for (const [name, value] of Object.entries(args)) {
    if (value === false) continue;
    argv.push(`-${name}`);
    if (value !== true) argv.push(String(value));
  }
  const r = await exec(POWERSHELL, argv);
  if (r.timedOut) throw new Error(`${script} did not finish within ${EXEC_TIMEOUT_MS / 1000} s`);
  if (r.code !== 0) throw new Error(`${script} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  const last = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';
  try {
    return JSON.parse(last) as T;
  } catch {
    throw new Error(`${script} printed no JSON line: ${(last || r.stderr.trim() || '(no output)').slice(0, 300)}`);
  }
}

/** A path in one spelling (absolute, forward slashes, lower case), to compare paths on Windows. */
const norm = (p: string): string => resolve(p).split('\\').join('/').toLowerCase();
const exeDir = (): string => `${dirname(norm(paths.EXE))}/`;

interface WinProc {
  Name: string;
  ProcessId: number;
  ParentProcessId: number;
  ExecutablePath?: string | null;
  CommandLine?: string | null;
}

/** The processes a WMI filter selects, with their paths and command lines. PowerShell hands the JSON over as base64 of its UTF-8 bytes,
 * so a path with non-ASCII characters arrives intact whatever the console's code page is (and the call needs no console). */
async function listProcesses(filter: string): Promise<WinProc[]> {
  const r = await exec(POWERSHELL, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$l = @(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object Name,ProcessId,ParentProcessId,ExecutablePath,CommandLine); ` +
      `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $l -Compress)))`,
  ]);
  if (r.code !== 0) throw new Error(`could not list the processes: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const b64 = r.stdout.trim();
  if (!b64) return [];
  const v = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as unknown;
  return (Array.isArray(v) ? v : v ? [v] : []) as WinProc[];
}

/** Every improvedbroccoli.exe process running from the folder of `paths.EXE`: its pid, its parent's, whether it is a main process (its command line
 * has no `--type=`: the relauncher helper, the renderers, the GPU and utility processes all have one) and its command line. */
export async function improvedbroccoliProcs(): Promise<{ pid: number; parent: number; main: boolean; commandLine: string }[]> {
  const dir = exeDir();
  return (await listProcesses(`Name='improvedbroccoli.exe'`))
    .filter((p) => p.ExecutablePath && norm(p.ExecutablePath).startsWith(dir))
    .map((p) => {
      const commandLine = p.CommandLine ?? '';
      return { pid: p.ProcessId, parent: p.ParentProcessId, main: !/\s--type=/.test(commandLine), commandLine };
    });
}

/**
 * Throws unless nothing of improvedbroccoli runs: no improvedbroccoli.exe at all (whatever its folder: it may be the owner's installed one, in the owner's
 * profile) and no development improvedbroccoli (an electron.exe whose path or command line is under this repo). Never ends anything.
 */
export async function assertNothingRunning(): Promise<void> {
  const list = await listProcesses(`Name='improvedbroccoli.exe' OR Name='electron.exe'`);
  const improvedbroccoli = list.filter((p) => p.Name.toLowerCase() === 'improvedbroccoli.exe');
  if (improvedbroccoli.length > 0) throw new Error(`${improvedbroccoli.length} improvedbroccoli.exe running`);
  const root = `${norm(paths.ROOT)}/`;
  const slashed = (s: string | null | undefined): string => (s ?? '').split('\\').join('/').toLowerCase();
  const dev = list.some((p) => p.Name.toLowerCase() === 'electron.exe' && (slashed(p.ExecutablePath).startsWith(root) || slashed(p.CommandLine).includes(root)));
  if (dev) throw new Error('a development improvedbroccoli (electron.exe under this repo) is running');
}

/** taskkill on one process, with its children when `tree`; errors are ignored (it may be gone already). */
async function taskkill(pid: number, tree = false): Promise<void> {
  await exec(TASKKILL, ['/F', ...(tree ? ['/T'] : []), '/PID', String(pid)]);
}

/** Kills every improvedbroccoli.exe of the packaged build's folder and waits (up to 10 s) until none is left. For cleanups only: `launch` never
 * calls it (it calls `assertNothingRunning`). */
export async function killAll(): Promise<void> {
  const first = await improvedbroccoliProcs();
  for (const p of first) await taskkill(p.pid);
  const t0 = Date.now();
  for (let left = await improvedbroccoliProcs(); left.length > 0; left = await improvedbroccoliProcs()) {
    if (Date.now() - t0 > 10000) throw new Error(`improvedbroccoli.exe would not end: ${left.map((p) => p.pid).join(', ')}`);
    for (const p of left) await taskkill(p.pid);
    await sleep(150);
  }
  if (first.length > 0) await sleep(150); // the files it held are let go
}

// ---- Starting the app --------------------------------------------------------------------------------------------------------------
export interface App {
  pid: number;
  port: number;
  /** Every stdout and stderr line, in order, each as received (no timestamps added). */
  lines: string[];
  /** `lines.length` now. */
  mark(): number;
  /** The first line matching `re` at index `from` or later (default 0); throws `timed out: ...`. */
  waitLine(re: RegExp, ms: number, from?: number): Promise<string>;
  /** The spawned process's exit code. */
  exited: Promise<number | null>;
  /** The lines that start with `[core]`. */
  coreLines(): string[];
}

export interface LaunchOptions {
  port: number;
  profile?: string;
  synthetic: boolean;
  env?: Record<string, string | undefined>;
  readyMs?: number;
}

/**
 * Throws when any improvedbroccoli runs (`assertNothingRunning`; it never ends one: it may be the owner's), then starts the packaged build with
 * `--remote-debugging-port=<port>` (and `--user-data-dir=<profile>` when given) and no other switch: a packaged improvedbroccoli refuses many
 * (docs/desktop.md, "Windows and pages"). The environment is a copy of
 * this process's without `ELECTRON_RUN_AS_NODE` and without any `IMPROVEDBROCCOLI_*` variable, then `IMPROVEDBROCCOLI_ALLOW_DEBUG=1`, `IMPROVEDBROCCOLI_SYNTHETIC=1`
 * when `synthetic`, then `o.env` on top (a value of `undefined` removes a variable). Waits for main's `[main] core ready`; on a timeout,
 * or when the app ends first, it kills the app and throws with the last 20 lines.
 */
export async function launch(o: LaunchOptions): Promise<App> {
  await assertNothingRunning();
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^ELECTRON_RUN_AS_NODE$/i.test(name) || /^IMPROVEDBROCCOLI_/i.test(name)) continue;
    env[name] = value;
  }
  env.IMPROVEDBROCCOLI_ALLOW_DEBUG = '1';
  if (o.synthetic) env.IMPROVEDBROCCOLI_SYNTHETIC = '1';
  for (const [name, value] of Object.entries(o.env ?? {})) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  const args = [`--remote-debugging-port=${o.port}`];
  if (o.profile) args.push(`--user-data-dir=${o.profile}`);
  const proc = spawn(paths.EXE, args, { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  const lines: string[] = [];
  let ended = false;
  let spawnError: Error | null = null;
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((r) => {
    resolveExit = r;
  });
  // Each stream is cut into lines on its own; a partial last line is kept until the rest arrives (or the stream ends).
  const feed = (stream: NodeJS.ReadableStream | null): (() => void) => {
    let rest = '';
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
      rest += chunk;
      const parts = rest.split(/\r?\n/);
      rest = parts.pop() ?? '';
      for (const l of parts) lines.push(l);
    });
    return () => {
      if (rest) lines.push(rest);
      rest = '';
    };
  };
  const flushOut = feed(proc.stdout);
  const flushErr = feed(proc.stderr);
  proc.on('error', (err) => {
    spawnError = err;
    ended = true;
    resolveExit(null);
  });
  proc.on('exit', (code) => {
    ended = true;
    resolveExit(code);
  });
  proc.on('close', () => {
    flushOut();
    flushErr();
  });
  const tail = (): string => lines.slice(-20).join('\n') || '(no output)';
  try {
    await until(
      () => {
        if (spawnError) {
          const e = spawnError as NodeJS.ErrnoException;
          throw new Error(e.code === 'ENOENT' ? `improvedbroccoli.exe not found at ${paths.EXE}: run \`pnpm --filter @improvedbroccoli/desktop package\` first` : `could not start ${paths.EXE}: ${e.message}`);
        }
        if (lines.some((l) => l.includes('[main] core ready'))) return true;
        if (ended) throw new Error(`improvedbroccoli ended before "[main] core ready"; its last lines:\n${tail()}`);
        return false;
      },
      o.readyMs ?? 30000,
      '"[main] core ready"',
      100,
    );
  } catch (err) {
    if (proc.pid) await taskkill(proc.pid, true);
    const e = err as Error;
    if (e.message.startsWith('timed out:')) e.message += `; the app's last lines:\n${tail()}`; // built now, when the wait has failed
    throw e;
  }
  const pid = proc.pid;
  if (pid === undefined) throw new Error('improvedbroccoli.exe started without a process id');
  const waitLine = async (re: RegExp, ms: number, from = 0): Promise<string> => {
    const plain = new RegExp(re.source, re.flags.replace(/[gy]/g, '')); // no lastIndex state between lines
    return until(() => lines.slice(from).find((l) => plain.test(l)), ms, `a line matching ${re}`);
  };
  return {
    pid,
    port: o.port,
    lines,
    mark: () => lines.length,
    waitLine,
    exited,
    coreLines: () => lines.filter((l) => l.startsWith('[core]')),
  };
}

// ---- The page ----------------------------------------------------------------------------------------------------------------------
export interface Page {
  send(method: string, params?: object): Promise<any>;
  on(event: string, fn: (p: any) => void): void;
  /** Runtime.evaluate with returnByValue and awaitPromise; throws on an exception in the page. */
  eval<T = unknown>(expr: string): Promise<T>;
  close(): void;
}

/** Polls the app's target list for the page whose url starts `improvedbroccoli://app/` (default 20 s), connects, enables `Page` and `Runtime`. */
export async function connectPage(port: number, ms = 20000): Promise<Page> {
  const target = await until(
    async () => (await targets(port).catch(() => [])).find((t) => t.type === 'page' && (t.url ?? '').startsWith('improvedbroccoli://app/')),
    ms,
    `the page target on port ${port}`,
    100,
  );
  const cdp = await connect(target);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return {
    send: (method, params) => cdp.send(method, params ?? {}),
    on: (event, fn) => cdp.on(event, fn),
    async eval<T = unknown>(expr: string): Promise<T> {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'eval error');
      return r.result.value as T;
    },
    close: () => cdp.close(),
  };
}

/** Waits until the JS expression is truthy and returns its value. An error in the page (it is still loading) counts as "not yet"; only a
 * dead app (`CDP_CLOSED`) throws at once. */
export async function waitFor(page: Page, expr: string, ms: number, what: string): Promise<unknown> {
  return until(
    async () => {
      try {
        return await page.eval(expr);
      } catch (e) {
        if ((e as { code?: string } | null)?.code === 'CDP_CLOSED') throw e;
        return false;
      }
    },
    ms,
    what,
    100,
  );
}

/** The page's visible text. */
export const textOf = (page: Page): Promise<string> => page.eval<string>('document.body.innerText');

/** The box of the element a JS expression gives (null if it gives none), in CSS px of the viewport. */
export async function rectOf(page: Page, elExpr: string): Promise<{ x: number; y: number; w: number; h: number } | null> {
  return page.eval(`(() => { const e = (${elExpr}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
}

/**
 * A point of the viewport (CSS px) in physical screen px: the window's position, the frame's border, the page's zoom and the screen's scale.
 * Under the page's zoom (Kenning's decision 53: the window's zoom factor, read through the bridge's `zoom.get`, 1 without one) the viewport's CSS px
 * are zoomed while the window's position and outer size are not, and `devicePixelRatio` is the screen's scale times the zoom: so a CSS
 * length is turned into the window's own units by the zoom, and everything into physical px by the screen's scale alone.
 */
export async function screenPoint(page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  const p = await page.eval<{ sx: number; sy: number }>(`(() => {
    const g = window.improvedbroccoli && window.improvedbroccoli.zoom && typeof window.improvedbroccoli.zoom.get === 'function' ? Number(window.improvedbroccoli.zoom.get()) : 1;
    const z = Number.isFinite(g) && g > 0 ? g : 1;
    const s = devicePixelRatio / z;
    const bw = (outerWidth - innerWidth * z) / 2;
    const top = outerHeight - innerHeight * z - bw;
    return { sx: Math.round((screenX + bw + ${x} * z) * s), sy: Math.round((screenY + top + ${y} * z) * s) }; })()`);
  return { x: p.sx, y: p.sy };
}

interface ClickResult {
  result: string;
  detail?: string;
}

/** A real click at physical screen px through ps/click.ps1, whose guard fires only on a window of one of `allowPids`; throws unless it clicked. */
export async function realClickAt(x: number, y: number, allowPids: number[], button: 'left' | 'right' = 'left'): Promise<void> {
  const r = await ps<ClickResult>('click.ps1', { X: Math.round(x), Y: Math.round(y), AllowPids: allowPids.join(','), Button: button });
  if (r.result !== 'clicked') throw new Error(`the real ${button} click at ${Math.round(x)},${Math.round(y)} was not made: ${r.result}${r.detail ? ` (${r.detail})` : ''}`);
}

/**
 * A real click at the centre of the element a JS expression gives, scrolled into view first; throws unless clicked. The aim is checked
 * before the click: the pointer moves there first (ps/click.ps1 -MoveOnly, under the same guard), then the page must say the element is
 * under the pointer (`:hover`) and its box and the screen point must not have moved (within 2 px); only then the click at the same point.
 */
export async function realClick(page: Page, elExpr: string, allowPids: number[], button: 'left' | 'right' = 'left'): Promise<void> {
  const found = await page.eval<boolean>(`(() => { const e = (${elExpr}); if (!e) return false; e.scrollIntoView({ block: 'center', inline: 'center' }); return true; })()`);
  if (!found) throw new Error(`no element to click: ${elExpr}`);
  await sleep(150); // the scroll settles
  const r = await rectOf(page, elExpr);
  if (!r || r.w <= 0 || r.h <= 0) throw new Error(`the element to click has no box: ${elExpr}`);
  const pt = await screenPoint(page, r.x + r.w / 2, r.y + r.h / 2);
  const X = Math.round(pt.x);
  const Y = Math.round(pt.y);
  const moved = await ps<ClickResult>('click.ps1', { X, Y, AllowPids: allowPids.join(','), Button: button, MoveOnly: true });
  if (moved.result !== 'moved') throw new Error(`the pointer was not moved to ${X},${Y} (no click made): ${moved.result}${moved.detail ? ` (${moved.detail})` : ''}: ${elExpr}`);
  type Probe = { hover: boolean; x: number; y: number; w: number; h: number } | null;
  const probe = `(() => { const e = (${elExpr}); if (!e) return null; const r = e.getBoundingClientRect(); return { hover: e.matches(':hover'), x: r.left, y: r.top, w: r.width, h: r.height }; })()`;
  let seen: NonNullable<Probe>;
  try {
    // The page learns of the pointer a moment after it moved.
    seen = await until(async () => {
      const p = await page.eval<Probe>(probe);
      return p?.hover ? p : null;
    }, 1500, 'the element under the pointer', 50);
  } catch (e) {
    if (!/^timed out/.test((e as Error).message)) throw e;
    throw new Error(`the element is not under the pointer at ${X},${Y} (no click made): ${elExpr}`);
  }
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= 2;
  if (!(near(seen.x, r.x) && near(seen.y, r.y) && near(seen.w, r.w) && near(seen.h, r.h))) throw new Error(`the element moved before the click (no click made): ${elExpr}`);
  const again = await screenPoint(page, seen.x + seen.w / 2, seen.y + seen.h / 2);
  if (!(near(again.x, pt.x) && near(again.y, pt.y))) throw new Error(`the window moved before the click (no click made): ${elExpr}`);
  await realClickAt(pt.x, pt.y, allowPids, button);
}

/** A click made through the protocol (press and release at the element's centre); not real input. */
export async function cdpClick(page: Page, elExpr: string): Promise<void> {
  const found = await page.eval<boolean>(`(() => { const e = (${elExpr}); if (!e) return false; e.scrollIntoView({ block: 'center', inline: 'center' }); return true; })()`);
  if (!found) throw new Error(`no element to click: ${elExpr}`);
  const r = await rectOf(page, elExpr);
  if (!r) throw new Error(`the element to click is gone: ${elExpr}`);
  const x = r.x + r.w / 2;
  const y = r.y + r.h / 2;
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

/** Focuses the input, selects what it holds, inserts `text` (the browser fires the input event React listens to), and, if the value is
 * not the text afterwards, sets it through the native setter and fires the event itself. */
export async function typeInto(page: Page, elExpr: string, text: string): Promise<void> {
  const ok = await page.eval<boolean>(`(() => { const e = (${elExpr}); if (!e) return false; e.focus(); if (e.select) e.select(); return true; })()`);
  if (!ok) throw new Error(`no input to type into: ${elExpr}`);
  if (text !== '') await page.send('Input.insertText', { text });
  const set = await page.eval<boolean>(`(() => { const e = (${elExpr}); return !!e && e.value === ${JSON.stringify(text)}; })()`);
  if (!set) {
    await page.eval(`(() => { const e = (${elExpr}); const proto = Object.getPrototypeOf(e); const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      setter?.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  }
}

// ---- Native boxes ------------------------------------------------------------------------------------------------------------------
interface DialogAnswer {
  found: boolean;
  title?: string;
  text?: string;
  buttons?: { text: string; x: number; y: number }[];
}

/** One lookup of the box, repeated until `ms`: the answer of a single dialog.ps1 call whose title includes `titleIncludes` and whose text
 * includes `textIncludes` (each only when given). A box that is there but doesn't match is not taken. Throws `timed out: ...`. */
async function findDialog(pid: number, ms: number, titleIncludes?: string, textIncludes?: string): Promise<DialogAnswer> {
  const args: Record<string, string | number | boolean> = { ProcId: pid };
  if (titleIncludes) args.TitleIncludes = titleIncludes;
  let other = '';
  try {
    return await until(
      async () => {
        const a = await ps<DialogAnswer>('dialog.ps1', args);
        if (!a.found) return null;
        if (titleIncludes && !(a.title ?? '').toLowerCase().includes(titleIncludes.toLowerCase())) {
          other = `a box titled "${a.title ?? ''}" is open`;
          return null;
        }
        if (textIncludes && !(a.text ?? '').includes(textIncludes)) {
          other = `the box "${a.title ?? ''}" is open but its text lacks "${textIncludes}"`;
          return null;
        }
        return a;
      },
      ms,
      `a native box${titleIncludes ? ` titled "${titleIncludes}"` : ''}${textIncludes ? ` with the text "${textIncludes}"` : ''}`,
      200,
    );
  } catch (e) {
    if (other && /^timed out/.test((e as Error).message)) throw new Error(`${(e as Error).message}; ${other}`);
    throw e;
  }
}

/** Polls ps/dialog.ps1 until the process shows a native box (its title containing `titleIncludes`, if given); the box's title, text and
 * the centres of its buttons in physical px. Throws `timed out: ...`. */
export async function nativeDialog(pid: number, ms: number, titleIncludes?: string): Promise<{ title: string; text: string; buttons: { text: string; x: number; y: number }[] }> {
  const d = await findDialog(pid, ms, titleIncludes);
  return { title: d.title ?? '', text: d.text ?? '', buttons: d.buttons ?? [] };
}

/** Finds the native box and makes a real click on the button whose text (without `&`) is `buttonText`. The button comes from the same
 * lookup that checked the box: its title includes `titleIncludes` and its text includes `textIncludes` (each only when given); a box that
 * doesn't match is never clicked. Throws if the box or the button is absent. */
export async function clickDialogButton(pid: number, buttonText: string, ms: number, titleIncludes?: string, textIncludes?: string): Promise<void> {
  const found = await findDialog(pid, ms, titleIncludes, textIncludes);
  const d = { title: found.title ?? '', buttons: found.buttons ?? [] };
  const strip = (s: string): string => s.replace(/&/g, '').trim();
  const b = d.buttons.find((x) => strip(x.text) === buttonText);
  if (!b) throw new Error(`the box "${d.title}" has no button "${buttonText}"; its buttons: ${d.buttons.map((x) => strip(x.text)).join(', ') || '(none)'}`);
  await realClickAt(b.x, b.y, [pid]);
}
