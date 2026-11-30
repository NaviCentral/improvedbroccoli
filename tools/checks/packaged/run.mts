// Runs the packaged checks one part after another and prints one line per part (KaDesk's decision 50). The parts can't run side by side: they
// share the packaged app, the mouse and the keyboard. Nothing here ever ends a improvedbroccoli that was running before the run (it may be the
// owner's): a part is refused while any improvedbroccoli runs.
//
//   node tools/checks/packaged/run.mts                   part a (simulated production: the simulated Kalshi, a throwaway profile; about 3 minutes)
//   node tools/checks/packaged/run.mts a c --exe <path>  parts a and c (c: the production turn-on rehearsal: a separate build, built in a
//                                                        worktree, the simulated Kalshi, a throwaway profile; about 1 minute)
//   node tools/checks/packaged/run.mts --list            the parts and their files (launches nothing); --help prints this usage
//   --exe <path>        the rehearsal build's improvedbroccoli.exe (required when c is named, refused otherwise; never the main repo's own build);
//                       part c gets it as IMPROVEDBROCCOLI_EXE, part a never does
//   --timeout <min>     the longest one part may run (default 5 for a, 4 for c); each part gets that less 90 s as its own deadline
//                       (IMPROVEDBROCCOLI_PART_BUDGET_MS), so its cleanup ends before this timeout
//
// Both parts run against the simulated Kalshi only: no order reaches Kalshi. The set has no part that places a real order: the production
// checks the cut-over needs (1-contract and far post-only orders, in the app on this PC) are written separately, each approved by the owner
// with its exact orders and worst-case cost (Kenning's decisions 25 and 26). On Ctrl+C, run.mts waits up to 30 s for the running part to end by itself
// (its own signal handler runs its cleanup), and only then ends its process tree.
//
// Each part's output goes to <name>.log in IMPROVEDBROCCOLI_CHECK_OUT (a "improvedbroccoli-checks" folder in the temporary folder by default) and to the
// screen, and summary.json there lists what ran. Exit 0 only if every part that ran got at least one step done and passed. Build the app
// first (`pnpm --filter @improvedbroccoli/desktop package`) and leave the PC alone for the run: the steps make real clicks and key presses in
// improvedbroccoli's windows, and no agent may run meanwhile.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { assertNothingRunning, killAll, paths, sleep } from './lib.mts';

// IMPROVEDBROCCOLI_EXE in the shell must never reach part a: lib.mts has already read it into paths.EXE, so drop it from the environment every part
// is spawned with and put the main build back. Part c is given its
// rehearsal build explicitly, through its own environment (`extraEnv` below), from --exe only.
delete process.env.IMPROVEDBROCCOLI_EXE;
/** The main repo's own build: the default for part a, and the one build part c must never be given. */
const MAIN_EXE = resolve(paths.ROOT, 'apps/desktop/out/improvedbroccoli-win32-x64/improvedbroccoli.exe');
paths.EXE = MAIN_EXE;

const HERE = dirname(fileURLToPath(import.meta.url));
const TASKKILL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
const PARTS: Record<string, { file: string; what: string }> = {
  a: { file: 'part-a.mts', what: 'the simulated Kalshi, a throwaway profile' },
  c: { file: 'part-c.mts', what: 'the production turn-on rehearsal: the main build (or --exe <another build>), the simulated Kalshi, a throwaway profile' },
};
/** The default timeout of each part, in minutes. */
const DEFAULT_MIN: Record<string, number> = { a: 5, c: 4 };
const USAGE = 'Usage: node tools/checks/packaged/run.mts [a] [c] [--exe <another improvedbroccoli.exe, for part c>] [--timeout <min>] [--list] [--help]';

const die = (msg: string, code = 2): never => {
  console.log(`${msg}\n${USAGE}`);
  process.exit(code);
};

// --- arguments ---
const argv = process.argv.slice(2);
const wanted: string[] = [];
let exeArg: string | null = null;
let timeoutMin: number | null = null;
let list = false;
const valueOf = (i: number, flag: string): string => {
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--') || v.trim() === '') die(`${flag} needs a value.`);
  return v as string;
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i] as string;
  if (a === '--help' || a === '-h') {
    console.log(`${USAGE}\nParts:\n${Object.entries(PARTS).map(([n, p]) => `  ${n}  ${p.file}  ${p.what}`).join('\n')}\nLogs and summary.json go to ${paths.OUT}.`);
    process.exit(0);
  } else if (a === '--list') list = true;
  else if (a === '--exe') exeArg = valueOf(i++, a);
  else if (a === '--timeout') {
    const m = Number(valueOf(i++, a));
    if (!(m > 0 && m <= 60)) die('--timeout needs a number of minutes above 0, at most 60.');
    timeoutMin = m;
  } else if (a.startsWith('--')) die(`Unknown flag: ${a}.`);
  else if (Object.hasOwn(PARTS, a)) {
    if (!wanted.includes(a)) wanted.push(a);
  } else die(`No such part: ${a}. The parts: ${Object.keys(PARTS).join(', ')}.`);
}
// The parts run in this order whatever order they were named in.
const names = Object.keys(PARTS).filter((n) => wanted.includes(n));
// With none named, both run: the set's named use, before each gate (the owner's 40a, 2026-11-30).
if (names.length === 0) names.push('a', 'c');
if (list) {
  for (const n of names) console.log(`${n}  ${(PARTS[n] as { file: string }).file}`);
  process.exit(0);
}
if (exeArg && !names.includes('c')) die('--exe is for part c only (part a runs the main build).');
/** A path's real path in one spelling (Windows paths compare without regard to case); the plain resolved path when it cannot be resolved. */
const realNorm = (x: string): string => {
  let p = resolve(x);
  try {
    p = realpathSync(p);
  } catch {
    // missing: compared as written
  }
  return p.split('\\').join('/').toLowerCase();
};
/** Another build for part c (`--exe`), when given: an existing file named improvedbroccoli.exe, and not the main repo's own build (which part c runs when none is given). */
const rehearsalExe = exeArg ? resolve(exeArg) : null;
if (rehearsalExe) {
  let isFile = false;
  try {
    isFile = statSync(rehearsalExe).isFile();
  } catch {
    // missing
  }
  if (!isFile) die(`The rehearsal build is missing or is not a file: ${rehearsalExe}`, 1);
  if (basename(rehearsalExe).toLowerCase() !== 'improvedbroccoli.exe') die(`--exe must be a improvedbroccoli.exe: ${rehearsalExe}`);
  if (realNorm(rehearsalExe) === realNorm(MAIN_EXE)) die('--exe is the main repo\'s own build, which part c runs anyway: leave --exe out.');
}
for (const n of names) {
  const f = join(HERE, (PARTS[n] as { file: string }).file);
  if (!existsSync(f)) die(`Part ${n}'s file is missing: ${f}`, 1);
}
// The main build is needed by part a, and by part c unless --exe gives it another build.
if (names.some((n) => n !== 'c' || !rehearsalExe) && !existsSync(paths.EXE)) die(`The packaged app is missing: ${paths.EXE}\nBuild it first: pnpm --filter @improvedbroccoli/desktop package`, 1);
/** What `paths.EXE` is outside part c, put back after it: the cleanup's process lookups follow the folder of the build the part ran. */
const mainBuildExe = MAIN_EXE;

console.log(`Logs: ${paths.OUT}`);

// --- one run of one part ---
interface Outcome {
  status: number | null;
  text: string;
  timedOut: boolean;
  /** The part's process tree had to be ended (it did not end by itself in the time it was given). */
  killed: boolean;
}

/** The part running now. `stop` gives it `graceMs` to end by itself (its own deadline and signal handler run its cleanup), then ends its
 * process tree. */
let current: { pid?: number; stop(graceMs: number): Promise<void> } | null = null;
let currentName = '';
let interrupted = false;
let signals = 0;
const killTree = (pid: number | undefined): void => {
  if (!pid) return;
  spawn(TASKKILL, ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
};

function runPart(name: string, file: string, extra: string[], logPath: string, limitMs: number, extraEnv: Record<string, string> = {}): Promise<Outcome> {
  return new Promise((resolve) => {
    const log = createWriteStream(logPath);
    let text = '';
    let timedOut = false;
    let killed = false;
    let errorMsg = '';
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const budgetMs = Math.max(limitMs - 90_000, 30_000);
    const child = spawn(process.execPath, [join(HERE, file), ...extra], {
      env: { ...process.env, IMPROVEDBROCCOLI_CHECK_OUT: paths.OUT, IMPROVEDBROCCOLI_PART_BUDGET_MS: String(budgetMs), ...extraEnv },
      windowsHide: true,
    });
    const emit = (s: string): void => {
      if (!s || done) return;
      text += s;
      log.write(s);
      process.stdout.write(s);
    };
    // Each stream has its own decoder, so a multibyte character split between two chunks is not broken.
    const feed = (stream: NodeJS.ReadableStream): void => {
      const dec = new StringDecoder('utf8');
      stream.on('data', (chunk: Buffer) => emit(dec.write(chunk)));
      stream.on('end', () => emit(dec.end()));
    };
    feed(child.stdout);
    feed(child.stderr);
    const finish = (status: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      if (current?.pid === child.pid) current = null;
      if (errorMsg) {
        text += `\nERROR ${errorMsg}\n`;
        log.write(`\nERROR ${errorMsg}\n`);
      }
      if (timedOut) {
        const m = `\nERROR timed out: part ${name} ran longer than ${limitMs / 60_000} min and ${killed ? 'was killed' : 'ended by itself once it was stopped'}\n`;
        text += m;
        log.write(m);
      }
      log.end(() => resolve({ status, text, timedOut, killed }));
    };
    const stop = async (graceMs: number): Promise<void> => {
      const t0 = Date.now();
      while (!done && Date.now() - t0 < graceMs) await sleep(250);
      if (done) return;
      killed = true;
      killTree(child.pid);
      // If the process will not end (taskkill failed), `close` never comes: give up on it after 15 s.
      fallback ??= setTimeout(() => finish(null), 15_000);
    };
    current = { pid: child.pid, stop };
    timer = setTimeout(() => {
      // Part c is ended at once (grace 0): its own cleanup does not run, so a timed-out part c leaves its throwaway profile folder under the
      // temporary folder ("improvedbroccoli-packaged-c-*"; delete it by hand). Its improvedbroccoli is ended by the runner's killAll after it.
      timedOut = true;
      void stop(0);
    }, limitMs);
    child.on('error', (e) => {
      errorMsg = e.message;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

/** Counts the lines of a part's output: steps (PASS, FAIL) and script errors (ERROR). The indented repeat of the failures at the end
 * is not counted. */
function analyse(text: string): { passes: number; fails: number } {
  const passes = (text.match(/^PASS\b/gm) ?? []).length;
  const fails = (text.match(/^(FAIL|ERROR)\b/gm) ?? []).length;
  return { passes, fails };
}

// Ctrl+C reaches the part too (same console), and its own handler runs its cleanup: give it time before ending anything. A second
// Ctrl+C ends the part's process tree at once.
const onSignal = (): void => {
  signals++;
  interrupted = true;
  if (signals > 1) {
    killTree(current?.pid);
    console.log('NOTE  second interrupt: the part was ended at once.');
    process.exit(130);
  }
  if (current) {
    const graceMs = 30_000;
    console.log(`\nNOTE  interrupted: waiting up to ${graceMs / 1000} s for part ${currentName} to clean up; press Ctrl+C again to end it at once.`);
    void current.stop(graceMs);
  }
};
process.on('SIGINT', onSignal);
process.on('SIGBREAK', onSignal);

// --- the run ---
interface PartResult {
  name: string;
  exit: number | string | null;
  passed: number;
  failed: number;
  seconds: number;
  timedOut: boolean;
  ok: boolean;
}
const results: PartResult[] = [];
const started = Date.now();
for (const name of names) {
  if (interrupted) break;
  const part = PARTS[name] as { file: string };
  // Never end a improvedbroccoli that was already running (it may be the owner's, in the owner's profile): refuse instead.
  try {
    await assertNothingRunning();
  } catch (e) {
    console.log(`FAIL  part ${name} not started: ${(e as Error).message}. Close improvedbroccoli first.`);
    results.push({ name, exit: 'not started', passed: 0, failed: 1, seconds: 0, timedOut: false, ok: false });
    break;
  }
  if (interrupted) break;
  currentName = name;
  const logPath = join(paths.OUT, `${name}.log`);
  console.log(`> part ${name} (${part.file})`);
  const t0 = Date.now();
  const limitMs = Math.round((timeoutMin ?? (DEFAULT_MIN[name] as number)) * 60_000);
  // Part c gets --exe's build as IMPROVEDBROCCOLI_EXE when one was given; otherwise both parts run the main build. This process's own lookups (the cleanup below) follow it too.
  if (name === 'c' && rehearsalExe) paths.EXE = rehearsalExe;
  // Named every time, so an IMPROVEDBROCCOLI_EXE left in the shell can't make a part run a build other than the one this process cleans up after.
  const out = await runPart(name, part.file, [], logPath, limitMs, { IMPROVEDBROCCOLI_EXE: name === 'c' && rehearsalExe ? rehearsalExe : MAIN_EXE });
  const a = analyse(out.text);
  currentName = '';
  await sleep(300);
  let cleanupFailed = false;
  try {
    await killAll();
  } catch (e) {
    cleanupFailed = true;
    console.log(`FAIL  could not end improvedbroccoli.exe after part ${name}: ${(e as Error).message}`);
  }
  paths.EXE = mainBuildExe;
  const failed = a.fails + (cleanupFailed ? 1 : 0);
  const ok = !out.timedOut && !interrupted && out.status === 0 && a.passes + a.fails > 0 && failed === 0;
  const seconds = Math.round((Date.now() - t0) / 1000);
  const exit = interrupted ? 'interrupted' : out.timedOut ? 'timed out' : out.status === null ? 'none' : out.status;
  console.log(`${name}: exit ${exit}, ${a.passes} passed, ${failed} failed, ${seconds} s`);
  results.push({ name, exit, passed: a.passes, failed, seconds, timedOut: out.timedOut, ok });
}

// --- summary ---
const totalSeconds = Math.round((Date.now() - started) / 1000);
writeFileSync(join(paths.OUT, 'summary.json'), `${JSON.stringify({ totalSeconds, parts: results.map(({ ok, ...r }) => r) }, null, 2)}\n`);
const bad = results.filter((r) => !r.ok);
console.log(`\n${bad.length > 0 ? `Failed: part ${bad.map((r) => r.name).join(', ')}` : interrupted ? 'Interrupted' : 'All passed'} (${Math.floor(totalSeconds / 60)} min ${totalSeconds % 60} s). The logs and summary.json are in ${paths.OUT}.`);
process.exitCode = interrupted ? 130 : bad.length > 0 ? 1 : 0;
