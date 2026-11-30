// The packaged set, part C: the rehearsal of turning production orders on (KaDesk's decisions 50 and 51; the start, fluffyfiesta's decision 15 cut 6). It runs only against a separate
// packaged build (built from a worktree). It never runs the main repo's own build: that build is part A's.
// It always runs in the simulated Kalshi and a throwaway profile under the temporary folder (port 9423). Nothing can reach Kalshi: a simulated
// run refuses every order and never contacts Kalshi. Usage (through run.mts, which needs --exe <the rehearsal build's improvedbroccoli.exe>):
// node tools/checks/packaged/run.mts c --exe <path>
//
// It needs a quiet machine: it moves the real mouse. Every click is guarded by the PowerShell helpers (the window under the pointer must
// belong to improvedbroccoli). Sections: 1 preconditions, 2 start in simulated production, 3 the chip says off and offers the turn-on, 4 a turn-on
// answered Cancel, 5 a turn-on answered yes, 6 the saved setting is honoured across restarts (fluffyfiesta's decision 15, cut 6: a saved on starts on, a turn-off
// from the chip saves off, and a saved off starts off; a fresh profile, with no file, starts off in section 2), 7 turn on, then turn off from the chip,
// 8 quit. A step that fails does not stop the later ones where that is safe.
//
// Since Kenning's decision 55 the production-orders setting is turned on and off from its chip in the status line (a button) and the page's own confirm
// dialog; the tray's production-orders items, its tooltip's ORDERS words and the native box are retired, so this part uses none of them.
//
// Every text a step waits for is quoted from the app's code: the chip's labels and the dialog's words from packages/ui/src
// (ProductionOrdersMarker.tsx, controls/Dialog.tsx, status-chip.ts, capability-label.ts), the log lines from production-orders-holder.ts and
// main.ts (`[main] environment ...`), the core's lines from packages/core/src/core-control.ts.
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { assertNothingRunning, connectPage, improvedbroccoliProcs, killAll, launch, makeCheck, partBudgetMs, paths, ps, realClick, run, sleep, until, waitFor } from './lib.mts';
import type { App, Page } from './lib.mts';

const PORT = 9423;
/** The page's confirm dialog (Dialog.tsx ConfirmDialog: testId "confirm-dialog", its box "confirm-dialog-box", the confirm button "confirm-ok"). */
const DIALOG = `document.querySelector('[data-testid="confirm-dialog-box"]')`;
const CONFIRM_OK = `document.querySelector('[data-testid="confirm-ok"]')`;
/** The dialog's Cancel button has no test id: it is found by its words inside the box. */
const CONFIRM_CANCEL = `[...document.querySelectorAll('[data-testid="confirm-dialog-box"] button')].find((b) => b.textContent.trim() === 'Cancel')`;
/** The dialog (ProductionOrdersMarker.tsx, the simulated wording: the title, the message's start and the confirm button's words). */
const DIALOG_TITLE = 'Turn SIMULATED production orders on?';
const DIALOG_DETAIL_START = 'This is a SIMULATED run';
const DIALOG_CANCEL = 'Cancel';
const DIALOG_YES = 'Turn production orders on';

const c = makeCheck('part c');

let profile = '';
let app: App | undefined;
let page: Page | undefined;
/** True once this part has started a improvedbroccoli.exe of its own: only then may its cleanup end improvedbroccoli processes (never the owner's). */
let mayKill = false;
/** Set when the chip is not offering the turn-on or the preconditions failed: nothing more is tried. */
let halted = false;

/** When the part started, and how long the run's runner gives it (its timeout less 90 s): a section that would start past it is skipped
 * (the quit and the cleanup excepted), so the part ends by itself and its cleanup runs before the runner's timeout would cut it off. */
const startedAt = Date.now();
const budgetMs = partBudgetMs();
/** Set by Ctrl+C or Ctrl+Break: the sections still to come are skipped, and the cleanup runs. */
let stopping = false;

// ---- Small helpers ----------------------------------------------------------------------------------------------------------------
const msg = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0] ?? '' : String(e)).slice(0, 300);

/**
 * Runs one section: a throw becomes a failed check (the later sections still run), and the elapsed time is noted. A section that would
 * start after the part's time budget, or after an interrupt, is skipped with a failed check, unless it is `always` (the quit). After a
 * halt (the turn-on item not enabled, or a failed precondition) the sections are skipped with a note: the first failure already says why.
 */
async function section(n: number, title: string, body: () => Promise<void>, always = false): Promise<void> {
  c.section(n, title);
  if (!always) {
    const used = Date.now() - startedAt;
    if (halted) {
      c.note(`section ${n} skipped: the part stopped earlier`);
      return;
    }
    if (stopping) {
      c.check(`section ${n} ran`, false, 'skipped: the run was interrupted');
      return;
    }
    if (used > budgetMs) {
      c.check(`section ${n} started within the part's time budget`, false, `skipped: ${(used / 1000).toFixed(0)} s used of ${(budgetMs / 1000).toFixed(0)} s`);
      return;
    }
  }
  const t0 = Date.now();
  try {
    await body();
  } catch (e) {
    c.check(`section ${n} ran to its end`, false, msg(e));
  }
  c.note(`section ${n} took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

/** A check made of a wait or an action: it passes when `fn` finishes, and fails with the error's first line when it throws. */
async function ok(name: string, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return c.check(name, true);
  } catch (e) {
    return c.check(name, false, msg(e));
  }
}

/** An element with this exact aria-label (a JS expression). */
const byLabel = (label: string): string => `document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})`;
/** The production-orders chip (ProductionOrdersMarker.tsx, a button): its aria-label starts "Production orders: OFF" with the text PRODUCTION ORDERS
 * OFF, or, on in a simulated run, "Production orders: ON (SIMULATED)" with PRODUCTION ORDERS ON (SIMULATED); a click's action follows the state
 * ("Production orders: OFF. Click to turn production orders on."). The labels are matched by prefix. */
const byLabelStart = (label: string): string => `document.querySelector(${JSON.stringify(`[aria-label^="${label}"]`)})`;
const MARKER_OFF = `${byLabelStart('Production orders: OFF')}?.textContent === 'PRODUCTION ORDERS OFF' && !${byLabelStart('Production orders: ON')}`;
const MARKER_ON = `${byLabelStart('Production orders: ON (SIMULATED)')}?.textContent === 'PRODUCTION ORDERS ON (SIMULATED)' && !${byLabelStart('Production orders: OFF')}`;
/** The chip while off and ready to be clicked (the state known, nothing being saved), and while on (a click turns it off at once). */
const CHIP_OFF_LABEL = 'Production orders: OFF. Click to turn production orders on.';
const CHIP_ON_LABEL = 'Production orders: ON (SIMULATED). Click to turn production orders off.';
const CHIP_OFF = byLabelStart(CHIP_OFF_LABEL);
const CHIP_ON = byLabelStart(CHIP_ON_LABEL);

/**
 * Starts the part's own improvedbroccoli. The part's own check that nothing runs comes first and ends nothing: if a improvedbroccoli (the owner's, say) runs,
 * `mayKill` stays false and the cleanup leaves it alone. Once that check passed, `mayKill` is set just before `launch`, so a Ctrl+C during
 * the launch still ends what it started (launch refuses at once when anything runs, and ends what it spawned if the start fails).
 */
async function launchOwn(): Promise<App> {
  await assertNothingRunning();
  mayKill = true;
  return launch({ port: PORT, profile, synthetic: true });
}

/** Checks the page's confirm dialog for the turn-on: its title, its message's start (this is a SIMULATED run) and its two buttons. */
async function checkDialog(p: Page, label: string): Promise<void> {
  const seen = await p.eval<{ text: string; buttons: string[] }>(`(() => { const d = ${DIALOG}; return { text: d ? d.textContent : '', buttons: d ? [...d.querySelectorAll('button')].map((b) => b.textContent.trim()) : [] }; })()`);
  const text = seen.text.replace(/\s+/g, ' ').trim();
  c.check(`${label}: the dialog asks "${DIALOG_TITLE}"`, text.includes(DIALOG_TITLE), `words: ${text.slice(0, 160)}`);
  c.check(`${label}: the dialog says this is a SIMULATED run`, text.includes(DIALOG_DETAIL_START), `words: ${text.slice(0, 160)}`);
  c.check(`${label}: the dialog has the buttons "${DIALOG_CANCEL}" and "${DIALOG_YES}"`, seen.buttons.includes(DIALOG_CANCEL) && seen.buttons.includes(DIALOG_YES), `buttons: ${seen.buttons.join(' | ') || '(none)'}`);
}

/** Waits until the page shows the marker the expression describes (MARKER_OFF or MARKER_ON). */
async function waitMarker(p: Page, expr: string, ms: number, what: string): Promise<void> {
  await waitFor(p, expr, ms, what);
}

/**
 * Turns production orders on from the chip, answering the page's confirm dialog with `answer`: a real click on the chip (enabled, saying
 * "Click to turn production orders on"), the dialog (title, the simulated words, both buttons), and a real click on its button. Returns
 * main's `from` mark, or undefined when a step failed.
 */
async function turnOnFromChip(a: App, p: Page, label: string, answer: typeof DIALOG_CANCEL | typeof DIALOG_YES): Promise<number | undefined> {
  const from = a.mark();
  if (!(await ok(`${label}: the chip says "${CHIP_OFF_LABEL}" (a click turns production orders on)`, () => waitFor(p, `${CHIP_OFF}?.disabled === false`, 15000, 'the chip enabled, off')))) return undefined;
  await realClick(p, CHIP_OFF, [a.pid]);
  if (!(await ok(`${label}: the page's confirm dialog opened`, () => waitFor(p, `!!${DIALOG}`, 10000, 'the confirm dialog')))) return undefined;
  await checkDialog(p, label);
  await realClick(p, answer === DIALOG_CANCEL ? CONFIRM_CANCEL : CONFIRM_OK, [a.pid]);
  c.check(`${label}: "${answer}" clicked`, true);
  await ok(`${label}: the dialog closed`, () => waitFor(p, `!${DIALOG}`, 10000, 'the confirm dialog closed'));
  return from;
}

// ---- 1. Preconditions -------------------------------------------------------------------------------------------------------------
/** A path's real path in one spelling, to compare paths on Windows (the resolved path as written when it cannot be resolved). */
const realNorm = (x: string): string => {
  let p = resolve(x);
  try {
    p = realpathSync(p);
  } catch {
    // missing: compared as written
  }
  return p.split('\\').join('/').toLowerCase();
};

async function preconditionsSection(): Promise<void> {
  const exe = process.env.IMPROVEDBROCCOLI_EXE;
  if (!exe) {
    c.check('IMPROVEDBROCCOLI_EXE names the rehearsal build', false, 'it is not set: run this part through run.mts with --exe <the rehearsal build\'s improvedbroccoli.exe>');
    halted = true;
    return;
  }
  if (!existsSync(exe)) {
    c.check('the rehearsal build exists', false, `not at ${exe}`);
    halted = true;
    return;
  }
  let isFile = false;
  try {
    isFile = statSync(exe).isFile();
  } catch {
    // missing
  }
  if (!isFile || basename(exe).toLowerCase() !== 'improvedbroccoli.exe') {
    c.check('the rehearsal build is a file named improvedbroccoli.exe', false, exe);
    halted = true;
    return;
  }
  const own = resolve(paths.ROOT, 'apps/desktop/out/improvedbroccoli-win32-x64/improvedbroccoli.exe');
  if (realNorm(exe) === realNorm(own)) {
    c.check('the build is not the main repo\'s own build', false, 'this part runs only against a rehearsal build, built in a worktree: never the main repo\'s build, which is run in the owner\'s profile');
    halted = true;
    return;
  }
  c.check('IMPROVEDBROCCOLI_EXE is a rehearsal build, not the main repo\'s own', true, exe);
  try {
    await assertNothingRunning();
  } catch (e) {
    c.check('no improvedbroccoli is running before the part starts', false, `${msg(e)}; close it and run again (nothing was touched)`);
    halted = true;
    return;
  }
  c.check('no improvedbroccoli is running before the part starts', true);
}

// ---- 2. Start in simulated production ---------------------------------------------------------------------------------------------
async function startSection(): Promise<void> {
  profile = mkdtempSync(join(tmpdir(), 'improvedbroccoli-packaged-c-'));
  // launchOwn() refuses (and ends nothing) when a improvedbroccoli runs, and sets mayKill just before launch(), so a Ctrl+C during the first launch
  // still ends what it started.
  const a = await launchOwn();
  app = a;
  c.check('improvedbroccoli.exe started and main says "core ready"', true);
  await startChecks(a, 'none');
}

/** What a start finds saved: no file (a fresh profile), a saved on, or a saved off. */
type SavedAtStart = 'none' | 'on' | 'off';

/** production-orders-holder.ts load(): the one fixed line that says which start it is. */
const START_LINES: Record<SavedAtStart, { words: string; re: RegExp }> = {
  none: { words: 'no saved setting; starting off', re: /\[main\] production orders: no saved setting; starting off/ },
  off: { words: 'the saved setting is off; starting off', re: /\[main\] production orders: the saved setting is off; starting off/ },
  on: { words: 'the saved setting is on; starting on', re: /\[main\] production orders: the saved setting is on; starting on/ },
};

/** What a start in simulated production shows: main's `environment production`, the holder's start line for what was saved, and the page's three bands, the chip as the saved setting says (fluffyfiesta's decision 15, cut 6). */
async function startChecks(a: App, saved: SavedAtStart): Promise<void> {
  // main.ts: `[main] environment ${environment}`.
  await ok('main says "environment production"', () => a.waitLine(/\[main\] environment production/, 10000));
  const on = saved === 'on';
  await ok(`main says production orders start ${on ? 'on' : 'off'} ("${START_LINES[saved].words}")`, () => a.waitLine(START_LINES[saved].re, 10000));
  // The marker and the chip read OFF before main's state reaches them, so they alone prove nothing about a start. Main sends the setting
  // to the core at core ready, and the core answers `production orders: on` or `off` (core-control.ts tellMain; shown as `[core] ...`). Then,
  // after a settle, no line saying the other (main's or the core's) may exist in this run's lines at all: this run's, since a new app has
  // its own lines. (The holder's start line says "the saved setting is ...", so it matches neither.)
  await ok(`the core says "production orders: ${on ? 'on' : 'off'}" (main sent the setting at core ready)`, () => a.waitLine(on ? /^\[core\] production orders: on\b/ : /^\[core\] production orders: off\b/, 15000));
  await sleep(1000); // a late opposite line would come within this
  const opposite = on ? /^\[(main|core)\] production orders: off\b/ : /^\[(main|core)\] production orders: on\b/;
  c.check(`no "production orders: ${on ? 'off' : 'on'}" line (main's or the core's) appeared in this run`, !a.lines.some((l) => opposite.test(l)), a.lines.filter((l) => opposite.test(l)).slice(0, 2).join(' / '));
  page?.close();
  const p = await connectPage(PORT, 30000);
  page = p;
  c.check('the page (improvedbroccoli://app/) is there', true);
  // capability-label.ts: "SIMULATED KALSHI".
  // The status line (App.tsx, Kenning's decision 50): no environment marker (production is the only one), the live feed's chip first.
  await ok('the page shows the status line, the live feed first, and no environment marker', () => waitFor(p, `document.querySelector('[data-improvedbroccoli-status] > [role="status"]')?.getAttribute('aria-label')?.startsWith('Live feed: ') === true && !document.querySelector('[aria-label^="Environment:"]')`, 15000, 'the status line'));
  await ok('the page shows the SIMULATED KALSHI band', () => waitFor(p, `${byLabel('SIMULATED KALSHI')}?.textContent === 'SIMULATED KALSHI'`, 15000, 'the SIMULATED KALSHI band'));
  if (on) {
    await ok('the page shows the production orders marker ON (PRODUCTION ORDERS ON (SIMULATED))', () => waitMarker(p, MARKER_ON, 15000, 'the production orders marker ON (SIMULATED)'));
    await ok(`the chip says "${CHIP_ON_LABEL}"`, () => waitFor(p, `${CHIP_ON}?.disabled === false`, 10000, 'the chip on, enabled'));
  } else {
    await ok('the page shows the production orders marker OFF (PRODUCTION ORDERS OFF)', () => waitMarker(p, MARKER_OFF, 15000, 'the production orders marker OFF'));
  }
}

// ---- 3. The chip says off and offers the turn-on ----------------------------------------------------------------------------------
async function chipOffSection(): Promise<void> {
  const p = page;
  if (!app || !p) {
    c.note('skipped: no running app');
    return;
  }
  // ProductionOrdersMarker.tsx: the chip is a button, enabled only while the state is known and (off) nothing is being saved; its label then
  // carries the action. The click-to-turn-on label and the OFF text show together.
  const ready = await ok(`the chip says "${CHIP_OFF_LABEL}" and is enabled`, () => waitFor(p, `${CHIP_OFF}?.disabled === false && ${MARKER_OFF}`, 15000, 'the chip off and enabled'));
  c.check('no confirm dialog is open before the click', await p.eval<boolean>(`!${DIALOG}`));
  if (!ready) halted = true; // the turn-on can't be offered: nothing more is tried
}

// ---- 4. A turn-on answered Cancel -------------------------------------------------------------------------------------------------
async function cancelSection(): Promise<void> {
  const a = app;
  const p = page;
  if (!a || !p) {
    c.note('skipped: no running app');
    return;
  }
  const from = await turnOnFromChip(a, p, 'the turn-on answered Cancel', DIALOG_CANCEL);
  if (from === undefined) return;
  // Cancel is the page's: nothing reaches main (before Kenning's decision 55 main logged "turn-on refused (cancelled"), so no line says on and none says refused.
  await sleep(1000); // a late "on" would come within this
  c.check('main did not say production orders are on', !a.lines.slice(from).some((l) => /\[main\] production orders: on\b/.test(l)));
  c.check('the core did not say production orders are on', !a.lines.slice(from).some((l) => /^\[core\] production orders: on\b/.test(l)));
  await ok('the marker still says PRODUCTION ORDERS OFF', () => waitMarker(p, MARKER_OFF, 5000, 'the marker OFF'));
  // ProductionOrdersMarker.tsx finalFocus: the focus goes back to the chip.
  await ok('the focus is back on the chip', () => waitFor(p, `document.activeElement === ${CHIP_OFF}`, 5000, 'the focus on the chip'));
}

// ---- 5. A turn-on answered yes ----------------------------------------------------------------------------------------------------
async function yesSection(): Promise<void> {
  const a = app;
  const p = page;
  if (!a || !p) {
    c.note('skipped: no running app');
    return;
  }
  const from = await turnOnFromChip(a, p, 'the turn-on answered yes', DIALOG_YES);
  if (from === undefined) return;
  await verifyOn(a, p, from, 'after the yes');
}

/** What a turn-on shows: main's `on` line, the core's `production orders: on`, and the chip ON (SIMULATED) with its turn-off action. */
async function verifyOn(a: App, p: Page, from: number, label: string): Promise<void> {
  // production-orders-holder.ts: `[main] production orders: on`; core-control.ts tellMain: `production orders: on`, shown by main as `[core] ...`.
  await ok(`${label}: main says "production orders: on"`, () => a.waitLine(/\[main\] production orders: on\b/, 10000, from));
  await ok(`${label}: the core says "production orders: on"`, () => a.waitLine(/^\[core\] production orders: on\b/, 10000, from));
  await ok(`${label}: the marker says PRODUCTION ORDERS ON (SIMULATED)`, () => waitMarker(p, MARKER_ON, 10000, 'the marker ON (SIMULATED)'));
  await ok(`${label}: the chip says "${CHIP_ON_LABEL}"`, () => waitFor(p, `${CHIP_ON}?.disabled === false`, 10000, 'the chip on, enabled'));
}

// ---- 6. The saved setting is honoured across restarts (fluffyfiesta's decision 15, cut 6) --------------------------------------------------------
/** Posts a close to the window of the process and waits (up to `ms`) until no improvedbroccoli.exe of this build is left. */
async function closeAndWait(pid: number, label: string, ms: number): Promise<boolean> {
  const r = await ps<{ result: string }>('winmsg.ps1', { ProcId: pid, Action: 'close' });
  if (!c.check(`${label}: a close message was posted to improvedbroccoli's window`, r.result === 'posted', `result: ${r.result}`)) return false;
  // Closing the main window quits improvedbroccoli (docs/desktop.md "Windows and pages").
  return ok(`${label}: no improvedbroccoli.exe is left within ${ms / 1000} s of closing the window`, () => until(async () => (await improvedbroccoliProcs()).length === 0, ms, 'every improvedbroccoli.exe to end', 250));
}

/** Closes the running app and starts it again in the same profile, where the saved setting is. The new app, or undefined when a step failed. */
async function restartInProfile(label: string): Promise<App | undefined> {
  const a = app;
  page?.close();
  page = undefined;
  if (!a || !(await closeAndWait(a.pid, label, 20000))) return undefined;
  const b = await launchOwn(); // the same profile: the saved setting is there
  app = b;
  c.check(`${label}: improvedbroccoli.exe started again in the same profile and main says "core ready"`, true);
  return b;
}

async function restartSavedSection(): Promise<void> {
  if (!app || !page) {
    c.note('skipped: no running app');
    return;
  }
  // Section 5's yes saved an on: the restart reads it back and starts on.
  const b = await restartInProfile('the restart over a saved on');
  if (!b) return;
  await startChecks(b, 'on');
  const p = page as Page | undefined;
  if (!p) return;
  // ProductionOrdersMarker.tsx: while the setting is on, a click on the chip turns it off at once, with no dialog; production-orders-holder.ts
  // turnOffNow() saves the off (`[main] production orders: off`), and the chip is enabled again, off, once it is saved.
  const offFrom = b.mark();
  await realClick(p, CHIP_ON, [b.pid]);
  c.check('the chip was clicked while on', true);
  await ok('main says "production orders: off"', () => b.waitLine(/\[main\] production orders: off\b/, 10000, offFrom));
  await ok('the core says "production orders: off"', () => b.waitLine(/^\[core\] production orders: off\b/, 10000, offFrom));
  await ok('the marker says PRODUCTION ORDERS OFF', () => waitMarker(p, MARKER_OFF, 10000, 'the marker OFF'));
  await ok(`the chip says "${CHIP_OFF_LABEL}" and is enabled (the off is saved)`, () => waitFor(p, `${CHIP_OFF}?.disabled === false`, 10000, 'the chip off, enabled'));
  // The off is saved: the next restart reads it back and starts off.
  const d = await restartInProfile('the restart over a saved off');
  if (!d) return;
  await startChecks(d, 'off');
  // (Kenning's decision 55: the tray no longer says the setting, so there is no tooltip to read; startChecks has read the page's chip.)
}

// ---- 7. Turn on, then turn off from the chip --------------------------------------------------------------------------------------
async function onOffSection(): Promise<void> {
  const a = app;
  const p = page;
  if (!a || !p) {
    c.note('skipped: no running app');
    return;
  }
  const onFrom = await turnOnFromChip(a, p, 'the second turn-on', DIALOG_YES);
  if (onFrom === undefined) return;
  await verifyOn(a, p, onFrom, 'second turn-on');

  // ProductionOrdersMarker.tsx: while the setting is on, a click on the chip turns it off at once, with no dialog.
  const offFrom = a.mark();
  await realClick(p, CHIP_ON, [a.pid]);
  c.check('the chip was clicked while on', true);
  // production-orders-holder.ts turnOffNow(): `[main] production orders: off`; the core: `production orders: off`.
  await ok('main says "production orders: off"', () => a.waitLine(/\[main\] production orders: off\b/, 10000, offFrom));
  await ok('the core says "production orders: off"', () => a.waitLine(/^\[core\] production orders: off\b/, 10000, offFrom));
  await ok('the marker says PRODUCTION ORDERS OFF', () => waitMarker(p, MARKER_OFF, 10000, 'the marker OFF'));
  await sleep(1000); // a dialog would open within this
  c.check('the turn-off showed no confirm dialog', await p.eval<boolean>(`!${DIALOG}`));
}

// ---- 8. Quit ----------------------------------------------------------------------------------------------------------------------
async function quitSection(): Promise<void> {
  const a = app;
  if (!a || (await improvedbroccoliProcs()).length === 0) {
    c.note('skipped: no improvedbroccoli.exe is running');
    return;
  }
  page?.close();
  page = undefined;
  await closeAndWait(a.pid, 'quit', 15000);
  c.note(`main's last words: ${a.lines.filter((l) => l.startsWith('[main]')).slice(-2).join(' / ')}`);
}

// ---- The run ----------------------------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  await section(1, 'Preconditions: a rehearsal build, nothing running', preconditionsSection, true);
  if (halted) return;
  await section(2, 'Start in simulated production', startSection);
  await section(3, 'The chip says off and offers the turn-on', chipOffSection);
  await section(4, 'A turn-on answered Cancel', cancelSection);
  await section(5, 'A turn-on answered yes', yesSection);
  await section(6, 'The saved setting is honoured across restarts (fluffyfiesta\'s decision 15, cut 6)', restartSavedSection);
  await section(7, 'Turn on, then turn off from the chip', onOffSection);
  await section(8, 'Quit', quitSection, true); // the quit runs past the time budget (and after a halt): it is what ends the app tidily
}

/** The cleanup runs once, whether the run's end or an interrupt reaches it first. */
let cleanupRun: Promise<void> | undefined;
function cleanup(): Promise<void> {
  cleanupRun ??= doCleanup();
  return cleanupRun;
}

async function doCleanup(): Promise<void> {
  try {
    page?.close();
  } catch {
    // already closed
  }
  // Only a improvedbroccoli this part started is ended: when the precondition failed, the owner's improvedbroccoli (or a development run) is left alone.
  if (mayKill) {
    try {
      await killAll();
    } catch (e) {
      c.check('cleanup: no improvedbroccoli.exe is left running', false, msg(e));
    }
  }
  if (profile) {
    const end = Date.now() + 5000; // Chromium lets go of its files a moment after the process ends
    for (;;) {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        // retried below
      }
      if (!existsSync(profile) || Date.now() > end) break;
      await sleep(500);
    }
    c.note(existsSync(profile) ? 'the throwaway profile folder could not be removed (delete it by hand)' : 'the throwaway profile folder was removed');
  }
}

/**
 * Ctrl+C or Ctrl+Break (the runner passes them on): the sections still to come are skipped, the cleanup runs (improvedbroccoli ended, the profile folder
 * removed), and the part ends. If the run's own end hasn't come 4 s after the cleanup, this ends it.
 */
let interrupted = false;
function onSignal(name: string): void {
  if (interrupted) return;
  interrupted = true;
  stopping = true;
  c.check('the part ran to its end', false, `${name} received; cleaning up`);
  void cleanup()
    .catch(() => undefined)
    .then(() => {
      setTimeout(() => {
        c.finish();
        process.stdout.write('', () => process.exit(process.exitCode ?? 1));
      }, 4000);
    });
}
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGBREAK', () => onSignal('SIGBREAK'));

await run(c, main, cleanup);
