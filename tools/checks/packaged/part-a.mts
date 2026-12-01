// The packaged set, part A (KaDesk's decision 50): the real packaged improvedbroccoli.exe against the simulated Kalshi, run as simulated production (the
// only environment improvedbroccoli has, Kenning's decision 28), in a throwaway profile under the temporary folder (never the owner's), on port 9421. About 2 minutes. Usage (normally through run.mts): node tools/checks/packaged/part-a.mts
//
// It needs a quiet machine: it moves the real mouse and presses the hotkey. Every click is guarded by the PowerShell helpers (the window
// under the pointer must belong to improvedbroccoli, or to explorer for the tray icon); the hotkey is pressed only while improvedbroccoli's window has the
// foreground. Sections: 1 fuses, 2 start, 3 the strict page policy (with an event's tab and its candles drawn under it), 4 the app user model ID, 5 the tray's
// kill switch, 6 the hotkey, 7 key setup in the simulated Kalshi, 8 quit. A step that fails does not stop the later ones where that is safe.
// The kill switch has no latch and no re-arm (decisions 41 and 43): a press is checked by the page's STOPPING chip coming and going, main's
// line that it is done, and the page's note of what it did (decision 43's 68a).
//
// Every text a step waits for is quoted from the app's code: the log lines from apps/desktop/src (main.ts, kill-switch.ts, order-groups-holder.ts,
// hotkey.ts), the boxes' words from main.ts, key-paths.ts and key-service.ts, the page's words and labels from
// packages/ui/src (App.tsx, shell/, account-tab/AccountTab.tsx, event-tab/EventTab.tsx, MarketPicker.tsx, KillSwitch.tsx, KeyPanel.tsx, kill-switch-model.ts, key-panel-text.ts, status-chip.ts, capability-label.ts).
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertNothingRunning, cdpClick, clickDialogButton, connectPage, improvedbroccoliProcs, killAll, launch, makeCheck, nativeDialog, partBudgetMs, paths, ps, realClick, realClickAt, run, sleep, textOf, typeInto, until, waitFor } from './lib.mts';
import type { App, Page } from './lib.mts';

const PORT = 9421;
/** The title of every native box main shows (main.ts, key boxes in electron-keys.ts: `title: 'improvedbroccoli'`). */
const BOX_TITLE = 'improvedbroccoli';

const c = makeCheck('part a');

let profile = '';
let app: App | undefined;
let page: Page | undefined;
/** The process ID of the improvedbroccoli main process that runs: the one this part spawned. */
let curMain = 0;
/** True once this part has started a improvedbroccoli.exe of its own: only then may its cleanup end improvedbroccoli processes (never the owner's). */
let mayKill = false;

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
 * start after the part's time budget, or after an interrupt, is skipped with a failed check, unless it is `always` (the quit).
 */
async function section(n: number, title: string, body: () => Promise<void>, always = false): Promise<void> {
  c.section(n, title);
  if (!always) {
    const used = Date.now() - startedAt;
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

/** The page's text, tried until `test` holds (a page that is loading counts as "not yet"). Throws `timed out` otherwise. */
async function waitText(p: Page, test: (text: string) => boolean, ms: number, what: string): Promise<string> {
  let last = '';
  await until(
    async () => {
      try {
        last = await textOf(p);
        return test(last);
      } catch (e) {
        // A closed page (a crash, a quit) will not come back: fail now instead of waiting out `ms`.
        if ((e as { code?: string } | null)?.code === 'CDP_CLOSED') throw e;
        return false;
      }
    },
    ms,
    what,
    200,
  );
  return last;
}

/** A JS expression for the button whose text is exactly `text`. */
const btn = (text: string): string => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`;
/** A JS expression for the element with this exact aria-label. */
const byLabel = (label: string): string => `document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})`;
/** True while the page shows the STOPPING chip, a press of the kill switch under way (aria-label "Kill switch: STOPPING": packages/ui/src/KillSwitch.tsx
 * and kill-switch-model.ts `killSwitchChip`; decision 43's 67a). */
const STOPPING_CHIP = `${byLabel('Kill switch: STOPPING')} !== null`;
/** True while the page shows no chip of the kill switch at all (no press under way: `killSwitchChip` returns null; a state the page can't tell
 * shows "KILL SWITCH STATUS UNKNOWN"). */
const NO_CHIP = `!document.querySelector('[aria-label^="Kill switch: "]')`;
/** The page's global that `watchStopping` sets once it has seen the STOPPING chip. */
const SAW_STOPPING = '__improvedbroccoliCheckSawStopping';
/** The note of the last press once it has ended, an owner's press (kill-switch-model.ts `doneNote`, in local time): "Kill switch at HH:MM:
 * improvedbroccoli's resting orders cancelled; N order group(s) reset", with "1 order group" or "N order groups". */
const DONE_NOTE = /Kill switch at \d\d:\d\d: improvedbroccoli's resting orders cancelled; \d+ order groups? reset/;

type Box = Awaited<ReturnType<typeof nativeDialog>>;

/** Checks a native box: its title, its words (when the helper could read them) and that it has the button the step will click. */
function checkBox(label: string, box: Box, message: string, button: string): void {
  c.check(`${label}: the box is titled "${BOX_TITLE}"`, box.title.includes(BOX_TITLE), `title: ${box.title}`);
  const text = box.text.replace(/\s+/g, ' ').trim();
  if (text === '') c.note(`${label}: the box's words could not be read; it was found by its title and buttons`);
  else c.check(`${label}: the box asks "${message}"`, text.includes(message), `words: ${text.slice(0, 160)}`);
  const names = box.buttons.map((b) => b.text.replace(/&/g, '').trim());
  c.check(`${label}: the box has a "${button}" button`, names.includes(button), `buttons: ${names.join(' | ') || '(none)'}`);
}

/** The words to require of a box when its button is clicked: the box's message, when the helper could read the box's words at all. */
const requireWords = (box: Box, message: string): string | undefined => (box.text.trim() === '' ? undefined : message);

/** Waits for no press under way, so a press that follows is one the step made: no chip of the kill switch at all (a STOPPING chip and KILL
 * SWITCH STATUS UNKNOWN both count as not ready). There is nothing to re-arm (decision 43): a press ends by itself. */
async function ensureNoPress(label: string): Promise<boolean> {
  const p = page;
  if (!p) return false;
  return ok(`${label}: no press of the kill switch is under way (the page shows no kill switch chip)`, () => waitFor(p, NO_CHIP, 30000, 'no kill switch chip'));
}

/** Starts watching the page for the STOPPING chip before a press, so a press that ends between two polls is still seen to have shown it. */
async function watchStopping(p: Page): Promise<void> {
  await p.eval(`(() => {
    window.${SAW_STOPPING} = false;
    const look = () => { if (${STOPPING_CHIP}) window.${SAW_STOPPING} = true; };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    // The page receiving STOPPING from main counts too: a press with no group and no order resting can end before React draws the chip
    // (both states rendered in one batch); the chip's drawing is the unit and Playwright tests' to check.
    try {
      window.improvedbroccoli.killSwitch.onState((s) => { if (s && s.stopping === true) window.${SAW_STOPPING} = true; });
    } catch {}
    look();
    return true;
  })()`);
}

/**
 * A press seen through to its end (decision 43's 68a): the page's STOPPING chip while it runs, or the page receiving STOPPING from main (seen
 * by `watchStopping`, which must have been started before the press), main's line `kill switch: done; N order group(s) reset; trading goes on` (kill-switch.ts), the chip gone, and
 * the page's note of what the press did ("Kill switch at HH:MM: improvedbroccoli's resting orders cancelled; N order group(s) reset"). Trading
 * goes on by itself once the press ends: there is no latch and no re-arm.
 */
async function pressSeenThrough(label: string, a: App, p: Page, from: number): Promise<void> {
  await ok(`${label}: the page shows the STOPPING chip`, () => waitFor(p, `window.${SAW_STOPPING} === true || ${STOPPING_CHIP}`, 10000, 'the STOPPING chip'));
  await ok(`${label}: main says "kill switch: done; N order group(s) reset; trading goes on"`, () => a.waitLine(/\[main\] kill switch: done; \d+ order group\(s\) reset; trading goes on/, 30000, from));
  await ok(`${label}: the STOPPING chip goes`, () => waitFor(p, NO_CHIP, 10000, 'the STOPPING chip to go'));
  await ok(`${label}: the page notes "Kill switch at HH:MM: improvedbroccoli's resting orders cancelled; N order group(s) reset"`, () => waitText(p, (t) => DONE_NOTE.test(t), 5000, 'the kill switch note'));
}

// ---- 1. The fuses -----------------------------------------------------------------------------------------------------------------
const FUSE_STATE: Record<number, string> = { 48: 'DISABLE', 49: 'ENABLE', 114: 'REMOVED', 144: 'INHERIT' };

async function fusesSection(): Promise<void> {
  if (!existsSync(paths.EXE)) {
    c.check('the packaged improvedbroccoli.exe exists', false, `not at ${paths.EXE}; build it with: pnpm --filter @improvedbroccoli/desktop package`);
    return;
  }
  // @electron/fuses is an ESM package that only apps/desktop depends on: found from there, loaded by its file URL.
  const fromDesktop = createRequire(join(paths.ROOT, 'apps', 'desktop', 'package.json'));
  const fuses: any = await import(pathToFileURL(fromDesktop.resolve('@electron/fuses')).href);
  const wire: Record<number, number> = await fuses.getCurrentFuseWire(paths.EXE);
  const optionIndex = (name: string): number => fuses.FuseV1Options[name] as number;
  const stateName = (name: string): string => FUSE_STATE[wire[optionIndex(name)] as number] ?? `unknown (${String(wire[optionIndex(name)])})`;

  // The configured fuses are read from apps/desktop/forge.config.ts itself, so the check follows what the build is told to set.
  const config = readFileSync(join(paths.ROOT, 'apps', 'desktop', 'forge.config.ts'), 'utf8');
  const wanted = [...config.matchAll(/\[FuseV1Options\.(\w+)\]:\s*(true|false)/g)].map((m) => ({ name: m[1] as string, enabled: m[2] === 'true' }));
  c.check('apps/desktop/forge.config.ts configures the seven fuses', wanted.length === 7, `found ${wanted.length}: ${wanted.map((w) => w.name).join(', ')}`);
  for (const w of wanted) {
    const want = w.enabled ? 'ENABLE' : 'DISABLE';
    const got = stateName(w.name);
    c.check(`fuse ${w.name} is ${want} in the built improvedbroccoli.exe`, got === want, `read back: ${got}`);
  }
  // The two fuses improvedbroccoli leaves at Electron's defaults: noted, not judged.
  for (const name of ['LoadBrowserProcessSpecificV8Snapshot', 'WasmTrapHandlers']) c.note(`fuse ${name} (Electron's default, not set by improvedbroccoli): ${stateName(name)}`);
}

// ---- 2. Start in a fresh profile -------------------------------------------------------------------------------------------------
async function startSection(): Promise<void> {
  profile = mkdtempSync(join(tmpdir(), 'improvedbroccoli-packaged-'));
  // launch() refuses (and never ends anything) when a improvedbroccoli runs; only once it has returned is a improvedbroccoli.exe this part's own, which the
  // cleanup may end (`mayKill`). A launch that fails after starting the process ends it itself.
  const a = await launch({ port: PORT, profile, synthetic: true });
  mayKill = true;
  app = a;
  curMain = a.pid;
  c.check('improvedbroccoli.exe started and main says "core ready"', true);
  await ok('main says "environment production" (a simulated run: no order reaches Kalshi)', () => a.waitLine(/\[main\] environment production/, 10000));
  // order-groups-holder.ts: `order groups: no saved file; starting with none`, a fresh profile starting as a first install does. Nothing
  // starts latched: the kill switch has no latch and nothing to re-arm (decisions 41 and 43).
  await ok('a fresh profile starts with no saved order groups ("order groups: no saved file; starting with none")', () => a.waitLine(/\[main\] order groups: no saved file; starting with none/, 10000));
  const p = await connectPage(PORT, 30000);
  page = p;
  c.check('the page (improvedbroccoli://app/) is there', true);
  // capability-label.ts `simulatedBand`: aria-label and text "SIMULATED KALSHI".
  // The status line (App.tsx, Kenning's decision 50): no environment marker (production is the only one), the live feed's chip first.
  await ok('the page shows the status line, the live feed first, and no environment marker', () => waitFor(p, `document.querySelector('[data-improvedbroccoli-status] > [role="status"]')?.getAttribute('aria-label')?.startsWith('Live feed: ') === true && !document.querySelector('[aria-label^="Environment:"]')`, 15000, 'the status line'));
  await ok('the page shows the SIMULATED KALSHI band', () => waitFor(p, `${byLabel('SIMULATED KALSHI')}?.textContent === 'SIMULATED KALSHI'`, 15000, 'the SIMULATED KALSHI band'));
  // KillSwitch.tsx: no chip while no press is under way (KILL SWITCH STATUS UNKNOWN only until main's state arrives), and the KILL SWITCH button.
  await ok('the page shows no kill switch chip from the fresh start (no press under way, nothing to re-arm)', () => waitFor(p, NO_CHIP, 15000, 'no kill switch chip'));
  await ok('the page shows the KILL SWITCH button', () => waitFor(p, `!!${btn('KILL SWITCH')}`, 15000, 'the KILL SWITCH button'));
}

/**
 * A JS expression: for each named selector, 1 when its element is on screen (its box's centre is the element, or inside it, in the page's
 * own hit test), 0 when it has no box or is hidden or covered at its centre, -1 when it is not in the page. A box alone is not enough (a part
 * can be clipped or covered by another), and a part's own box would pass with its content missing (a failed render leaves it empty), so
 * the probes are content.
 */
const onScreen = (probes: Record<string, string>): string => `(() => {
  const box = (el) => {
    if (!el) return -1;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return 0;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit && (hit === el || el.contains(hit)) ? 1 : 0;
  };
  const out = {};
  for (const [name, selector] of Object.entries(${JSON.stringify(probes)})) out[name] = box(document.querySelector(selector));
  return out;
})()`;

/** The probes that are not on screen, in words (empty when all are). */
function notOnScreen(boxes: Record<string, number>): string[] {
  return Object.entries(boxes).filter(([, b]) => b !== 1).map(([name, b]) => `${name} (${b === -1 ? 'not in the page' : 'no box, hidden or covered at its centre'})`);
}

/** The simulated Kalshi's busy event (packages/core/src/kalshi/synthetic.ts: five strikes on a daily index, a trade in most minutes). */
const SYN_EVENT = 'KXSYNBUSY-TODAY';
const TAB = `[data-testid="event-tab-${SYN_EVENT}"]`;

/**
 * How many pixels of the event tab's chart canvases are in a colour (the candles' and the volume's; the grid and the text are grey), as
 * packages/e2e/chart.e2e.ts counts them. 0 with no canvas.
 */
const CHART_COLOUR = `(() => {
  const el = document.querySelector('${TAB} [data-testid="candle-chart"]');
  if (!el) return 0;
  let n = 0;
  for (const canvas of Array.from(el.querySelectorAll('canvas'))) {
    const ctx = canvas.getContext('2d');
    if (!ctx || canvas.width === 0 || canvas.height === 0) continue;
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 40) n++;
  }
  return n;
})()`;

/**
 * The page (packages/ui/src/shell/PageShell.tsx; docs/screen.md): the toolbar with its market field, the strip of tabs, and on a fresh
 * profile the Account tab in view (account-tab/AccountTab.tsx: status, account and track record), each on screen. Then an event opened
 * from the toolbar's field, as the owner opens one: its tab comes into view with its six parts on screen and its candles drawn. The
 * chart is a canvas drawn by Lightweight Charts, and only the packaged page keeps the strict style policy (the dev server loosens it for
 * its own styles: apps/desktop/vite.renderer.config.mts), so this is where the chart is seen to draw under it; the log judged next holds
 * whatever the drawing logged. Last, the Account tab back in view, for the sections after this one (its keys).
 */
async function pageParts(p: Page): Promise<void> {
  const shell = await p.eval<Record<string, number>>(onScreen({
    'toolbar: market field': '[data-testid="page-toolbar"] [role="combobox"][aria-label="Search markets"]',
    'strip: the Account tab': '[data-testid="tab-strip"] [data-testid="tab-account"]',
    'status: heading': '[data-testid="account-tab"] [data-section="status"] h1',
    'account: panel': '[data-testid="account-tab"] [data-section="account"] section[aria-label="Account: orders and positions"]',
    'track record: its search box': '[data-testid="account-tab"] [data-section="track-record"] [role="combobox"][aria-label="Search markets"]',
  }));
  const shellMissing = notOnScreen(shell);
  c.check("the toolbar, the strip and the Account tab's three sections are on screen: each one's centre is the element or inside it", Object.keys(shell).length === 5 && shellMissing.length === 0, shellMissing.length === 0 ? `boxes: ${JSON.stringify(shell)}` : `not on screen: ${shellMissing.join('; ')}`);

  // The toolbar's field: the search, then a click on the event's first market among those found (a fresh profile has no tab to replace).
  const field = `document.querySelector('[data-testid="page-toolbar"] [role="combobox"][aria-label="Search markets"]')`;
  const option = `[...document.querySelectorAll('[data-testid="page-toolbar"] [role="listbox"][aria-label="Markets found"] [role="option"]')].find((o) => o.textContent.includes(${JSON.stringify(`${SYN_EVENT}-`)}))`;
  const opened = await ok(`the toolbar's field finds the simulated event ${SYN_EVENT} and a click on its market opens its tab`, async () => {
    await waitFor(p, `!!${field} && !${field}.disabled`, 15000, "the toolbar's field to take a search (the saved tabs read)");
    await typeInto(p, field, 'KXSYNBUSY');
    await waitFor(p, `!!(${option})`, 20000, `a market of ${SYN_EVENT} among those found`);
    await cdpClick(p, option);
    await waitFor(p, `(() => { const e = document.querySelector('${TAB}'); return !!e && e.getBoundingClientRect().width > 0; })()`, 15000, "the event's tab in view");
  });
  if (opened) {
    const parts: Record<string, string> = {};
    for (const part of ['header', 'outcomes', 'candles', 'book', 'ticket', 'event']) parts[`tab: ${part}`] = `${TAB} [data-testid="tab-${part}"]`;
    parts["strip: the event's tab"] = `[data-testid="tab-strip"] [data-testid="tab-${SYN_EVENT}"]`;
    const boxes = await p.eval<Record<string, number>>(onScreen(parts));
    const missing = notOnScreen(boxes);
    c.check("the event's tab and its six parts are on screen: each one's centre is the element or inside it", Object.keys(boxes).length === 7 && missing.length === 0, missing.length === 0 ? `boxes: ${JSON.stringify(boxes)}` : `not on screen: ${missing.join('; ')}`);
    let colour = 0;
    await ok("the event's chart draws its candles (its canvases hold colour) under the strict policy", async () => {
      await until(async () => {
        colour = await p.eval<number>(CHART_COLOUR);
        return colour > 500 ? colour : null;
      }, 20000, 'the candles drawn', 250);
    });
    c.note(`the chart's canvases hold ${colour} coloured pixels; its words: ${JSON.stringify(await p.eval<string>(`document.querySelector('${TAB} [data-testid="candle-chart"]')?.innerText.slice(0, 120) ?? 'no chart'`))}`);
  }
  await ok('the Account tab comes back into view from the strip', async () => {
    await cdpClick(p, `document.querySelector('[data-testid="tab-strip"] [data-testid="tab-account"]')`);
    await waitFor(p, `document.querySelector('[data-testid="account-tab"]')?.getBoundingClientRect().width > 0`, 10000, 'the Account tab in view');
  });
}

// ---- 3. The strict page policy --------------------------------------------------------------------------------------------------
async function policySection(): Promise<void> {
  const p = page;
  if (!p) {
    c.note('skipped: no page');
    return;
  }
  const entries: { level: string; source: string; text: string }[] = [];
  p.on('Log.entryAdded', (ev: { entry?: { level?: string; source?: string; text?: string } }) => {
    entries.push({ level: String(ev.entry?.level ?? ''), source: String(ev.entry?.source ?? ''), text: String(ev.entry?.text ?? '') });
  });
  await p.send('Log.enable'); // replays the entries so far, then sends the new ones
  await waitFor(p, `document.querySelector('main h1')?.textContent === 'improvedbroccoli'`, 10000, 'the page to settle');
  await sleep(2000);
  await pageParts(p);
  await sleep(1000);

  // packages/ui/index.html: the meta policy, strict about styles.
  const policy = await p.eval<string>(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? ''`);
  c.check("the page carries its policy with style-src 'self' and no 'unsafe-inline'", policy.includes("style-src 'self'") && !policy.includes("'unsafe-inline'"));

  const violations = entries.filter((e) => /content security policy/i.test(e.text));
  c.check('no entry in the page\'s log mentions the Content Security Policy', violations.length === 0, `${entries.length} entries in all; ${violations.length} about the policy${violations[0] ? `: ${violations[0].text.slice(0, 160)}` : ''}`);
  const bad = entries.filter((e) => e.level === 'error');
  c.note(`the page's log holds ${entries.length} entries, ${bad.length} of level error${bad[0] ? ` (first: ${bad[0].text.slice(0, 120)})` : ''}`);

  // The page's look comes two ways, both allowed by the policy: the theme from the page's stylesheet file (the bundle of
  // packages/ui/src/theme/*.css and the page's CSS modules), and the bands' from script (React's style objects, through the CSSOM).
  // Judged from computed styles that differ from the browser's defaults. The values are theme/tokens.css's (--improvedbroccoli-bg-gap #222222,
  // --improvedbroccoli-text #b8b8b8, --improvedbroccoli-font with Trebuchet MS), account-tab/AccountTab.tsx's (`h1`) and status-chip.ts's (the status line, a chip).
  const s = await p.eval<Record<string, string | number>>(`(() => {
    const html = document.documentElement;
    const root = document.getElementById('root')?.firstElementChild;
    const line = document.querySelector('[data-improvedbroccoli-status]');
    const band = document.querySelector('[data-improvedbroccoli-status] [aria-label^="Live feed:"]');
    const h1 = document.querySelector('main h1');
    const g = (el, prop) => (el ? getComputedStyle(el).getPropertyValue(prop).trim() : 'missing');
    return { pageBg: g(html, 'background-color'), rootColor: g(root, 'color'), rootFont: g(root, 'font-family'), lineBg: g(line, 'background-color'),
      bandSize: g(band, 'font-size'), bandWeight: g(band, 'font-weight'), h1Size: g(h1, 'font-size'),
      sheets: Array.from(document.styleSheets).filter((x) => !!x.href).length };
  })()`);
  c.check('the page loads its styles from a stylesheet file', Number(s.sheets) >= 1, `stylesheet files: ${s.sheets}`);
  c.check("the page's background is the theme's #222222", s.pageBg === 'rgb(34, 34, 34)', `computed: ${s.pageBg}`);
  c.check("the window's text colour is the theme's #b8b8b8", s.rootColor === 'rgb(184, 184, 184)', `computed: ${s.rootColor}`);
  c.check("the window's font family is the theme's (Trebuchet MS)", String(s.rootFont).includes('Trebuchet MS'), `computed: ${s.rootFont}`);
  c.check("the status line's background is #161616", s.lineBg === 'rgb(22, 22, 22)', `computed: ${s.lineBg}`);
  c.check("the live feed's chip is 12px, weight 700", s.bandSize === '12px' && s.bandWeight === '700', `computed: ${s.bandSize}, ${s.bandWeight}`);
  // The Account tab's heading, 18px since its compact status column (Kenning's decision 53, item 9; 22px before): improvedbroccoli's size, not the browser's.
  c.check("the heading is 18px (not the browser's 32px)", s.h1Size === '18px', `computed: ${s.h1Size}`);

  // The policy is enforced, not just written: a <style> element added now is refused. Last, since it adds an entry to the log.
  const refused = await p.eval<string | null>(`new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); document.removeEventListener('securitypolicyviolation', on); resolve(v); };
    const on = (e) => done(e.violatedDirective);
    const t = setTimeout(() => done(null), 2000);
    document.addEventListener('securitypolicyviolation', on);
    const s = document.createElement('style'); s.textContent = 'body { outline: 0 }'; document.head.appendChild(s); s.remove();
  })`);
  c.check('a <style> element added to the page is refused by the policy', typeof refused === 'string' && refused.startsWith('style-src'), `violated: ${String(refused)}`);
}

// ---- 4. The app user model ID -----------------------------------------------------------------------------------------------------
async function appIdSection(): Promise<void> {
  const a = app;
  if (!a) {
    c.note('skipped: no app');
    return;
  }
  const r = await ps<{ window: string; process: string; windowExplicit: boolean; processExplicit: boolean }>('appid.ps1', { ProcId: a.pid });
  // main.ts: `app.setAppUserModelId(app.isPackaged ? 'com.improvedbroccoli.app' : process.execPath)`.
  c.check("the main window's app user model ID is com.improvedbroccoli.app, set explicitly", r.window === 'com.improvedbroccoli.app' && r.windowExplicit === true, `window: ${r.window}, explicit: ${r.windowExplicit}`);
  c.check("the process's app user model ID is com.improvedbroccoli.app, set explicitly", r.process === 'com.improvedbroccoli.app' && r.processExplicit === true, `process: ${r.process}, explicit: ${r.processExplicit}`);
}

// ---- 5. The tray's kill switch ----------------------------------------------------------------------------------------------------
interface TrayIcon {
  found: boolean;
  name?: string;
  x?: number;
  y?: number;
  pid?: number;
  overflow?: boolean;
}
interface MenuItem {
  found: boolean;
  name?: string;
  x?: number;
  y?: number;
  enabled?: boolean;
  items?: string[];
}

async function closeOverflow(): Promise<void> {
  try {
    await ps('tray.ps1', { Action: 'close-overflow' });
  } catch {
    // nothing open, or it could not be closed: the cleanup tries again
  }
}

async function traySection(): Promise<void> {
  const a = app;
  const p = page;
  if (!a || !p) {
    c.note('skipped: no running app');
    return;
  }
  if (!(await ensureNoPress('before the tray'))) {
    c.note('skipped: a press of the kill switch is under way, or its state is unknown');
    return;
  }
  try {
    // tray.ts tooltip: `improvedbroccoli · ${envName}`, with envName "SIMULATED PRODUCTION", and ` · STOPPING…` after it only while a press is under
    // way (` · KILL SWITCH STATUS UNKNOWN` while the state is not known). The icon is matched on SIMULATED PRODUCTION so another improvedbroccoli's
    // icon (a development run's, say) is not taken for this one.
    const icon = await ps<TrayIcon>('tray.ps1', { Action: 'icon', Match: 'SIMULATED PRODUCTION' });
    if (!c.check("improvedbroccoli's tray icon is found", icon.found === true && icon.x !== undefined && icon.y !== undefined && icon.pid !== undefined, icon.found ? `in the ${icon.overflow ? 'overflow' : 'taskbar'}` : 'not found on the taskbar or in the overflow')) return;
    const tip = icon.name ?? '';
    // The right click goes only to an icon whose tooltip names this run's environment.
    if (!c.check('the tray icon found is the simulated production one (its tooltip says SIMULATED PRODUCTION)', tip.includes('SIMULATED PRODUCTION'), `tooltip: ${tip}`)) return;
    c.check('the tray tooltip is "improvedbroccoli · SIMULATED PRODUCTION", with no press under way', tip.includes('improvedbroccoli · SIMULATED PRODUCTION') && !tip.includes('STOPPING') && !tip.includes('KILL SWITCH STATUS UNKNOWN'), `tooltip: ${tip}`);
    await watchStopping(p);
    const from = a.mark();
    await realClickAt(icon.x as number, icon.y as number, [icon.pid as number], 'right');
    // tray.ts menu: the first item is "Kill switch: cancel everything now" (decision 43's 67a; it presses with the source tray).
    const item = await ps<MenuItem>('tray.ps1', { Action: 'menuitem', ProcId: a.pid, Item: 'Kill switch: cancel everything now', WaitMs: 5000 });
    if (!c.check('the tray menu shows "Kill switch: cancel everything now"', item.found === true && item.x !== undefined && item.y !== undefined, item.found ? '' : `menu items seen: ${(item.items ?? []).join(' | ') || '(none)'}`)) return;
    c.check('"Kill switch: cancel everything now" is enabled', item.enabled === true);
    await realClickAt(item.x as number, item.y as number, [a.pid]);
    // kill-switch.ts: `kill switch pressed (${source})`, with the source tray (main.ts: `press: () => void built.press('tray')`).
    await ok('main says "kill switch pressed (tray)"', () => a.waitLine(/\[main\] kill switch pressed \(tray\)/, 10000, from));
    await pressSeenThrough('after the tray press', a, p, from);
  } finally {
    await closeOverflow();
  }
}

// ---- 6. The hotkey ------------------------------------------------------------------------------------------------------------------
async function hotkeySection(): Promise<void> {
  const a = app;
  const p = page;
  if (!a || !p) {
    c.note('skipped: no running app');
    return;
  }
  // hotkey.ts logs `kill switch hotkey registered (Ctrl+Alt+Shift+J)` or `kill switch hotkey unavailable: another program holds ...`.
  if (a.lines.some((l) => l.includes('kill switch hotkey unavailable'))) {
    c.check('the hotkey Ctrl+Alt+Shift+J is registered', false, 'another program holds it: close it and run again');
    return;
  }
  // Without the registered line, the real key press is not sent: it would reach whichever program holds the key, or none.
  const registered = a.lines.some((l) => l.includes('kill switch hotkey registered (Ctrl+Alt+Shift+J)'));
  if (!c.check('main registered the hotkey Ctrl+Alt+Shift+J', registered,
    registered ? '' : "main's log has no \"kill switch hotkey registered (Ctrl+Alt+Shift+J)\" line: the key isn't pressed")) return;
  if (!(await ensureNoPress('before the hotkey'))) {
    c.note('skipped: a press of the kill switch is under way, or its state is unknown');
    return;
  }
  // The window needs the foreground (the chord helper refuses otherwise): a real click on the status line itself, whose box spans the
  // window and doesn't change with a marker's words; its middle is empty or a display-only marker, so the click does nothing.
  await realClick(p, `document.querySelector('[data-improvedbroccoli-status]')`, [a.pid]);
  await sleep(300);
  // hotkey.ts: the first press always goes through; a key event less than 1 s after another is dropped as a held key's repeat. One press only.
  await watchStopping(p);
  const from = a.mark();
  // hotkey.ts: KILL_SWITCH_ACCELERATOR, Control+Alt+Shift+J (improvedbroccoli's own, decision 6).
  const r = await ps<{ result: string; foregroundPid: number; title: string }>('chord.ps1', { AllowPids: String(a.pid), Keys: 'ctrl+alt+shift+j' });
  if (!c.check('the hotkey chord was pressed while improvedbroccoli had the foreground', r.result === 'pressed', `result: ${r.result}, foreground process ${r.foregroundPid}, window "${r.title}"`)) return;
  await ok('main says "kill switch pressed (hotkey)"', () => a.waitLine(/\[main\] kill switch pressed \(hotkey\)/, 10000, from));
  await pressSeenThrough('after the hotkey', a, p, from);
}

// ---- 7. Key setup in the simulated Kalshi -----------------------------------------------------------------------------------------
async function keysSection(): Promise<void> {
  const a = app;
  const p = page;
  if (!a || !p) {
    c.note('skipped: no running app');
    return;
  }
  const idBox = `document.querySelector('input[aria-label="Full-access key ID"]')`;
  // key-panel-text.ts `setupIntroText`: in the simulated Kalshi it says "Type the throwaway key ID <uuid>." (no file dialog).
  const before = await waitText(p, (t) => /throwaway key ID [0-9a-f-]{36}/.test(t) && t.includes('No keys on this computer'), 20000, 'the key panel with the throwaway key ID');
  c.check('the key panel says "No keys on this computer"', before.includes('No keys on this computer'));
  const keyId = /throwaway key ID ([0-9a-f-]{36})/.exec(before)?.[1];
  if (!keyId) {
    c.check('the key panel shows the throwaway key ID', false);
    return;
  }

  const setUp = async (label: string): Promise<void> => {
    await typeInto(p, idBox, keyId);
    await waitFor(p, `(() => { const b = ${btn('Set up keys')}; return !!b && !b.disabled; })()`, 5000, 'the "Set up keys" button, enabled');
    await realClick(p, btn('Set up keys'), [a.pid]);
    c.check(`${label}: "Set up keys" clicked`, true);
  };

  // Setup 1: key-service.ts `bootstrap` makes the read and the trading key; the page says "Keys set up." (setupSuccessText) and
  // holds the fingerprints ("Read key …xxxx · Trading key …xxxx", keysHeldText), and the capability band says TRADING.
  await setUp('first setup');
  await ok('the page says "Keys set up."', () => waitText(p, (t) => t.includes('Keys set up.'), 45000, '"Keys set up."'));
  await ok('the page holds a read key and a trading key', () => waitText(p, (t) => /Read key …\S+ · Trading key …\S+/.test(t), 10000, 'the fingerprints'));
  await ok('the capability band says TRADING', () => waitFor(p, `${byLabel('Keys: TRADING')}?.textContent === 'KEYS: TRADING'`, 10000, 'the TRADING band'));

  // Removing: key-paths.ts `confirmationText`: "Remove improvedbroccoli's PRODUCTION keys from this computer?", buttons Cancel and Remove.
  await waitFor(p, `(() => { const b = ${btn('Remove keys from this computer')}; return !!b && !b.disabled; })()`, 10000, 'the "Remove keys from this computer" button, enabled');
  await realClick(p, btn('Remove keys from this computer'), [a.pid]);
  const removeBox = await nativeDialog(a.pid, 10000, BOX_TITLE);
  checkBox('removing the keys', removeBox, "Remove improvedbroccoli's PRODUCTION keys from this computer?", 'Remove');
  await clickDialogButton(a.pid, 'Remove', 5000, BOX_TITLE, requireWords(removeBox, "Remove improvedbroccoli's PRODUCTION keys from this computer?"));
  await ok('the page says "Keys removed from this computer."', () => waitText(p, (t) => t.includes('Keys removed from this computer.'), 15000, '"Keys removed from this computer."'));
  await ok('the page says "No keys on this computer" again', () => waitText(p, (t) => t.includes('No keys on this computer'), 10000, 'no keys'));

  // Setup 2: the first setup's two keys are still on the simulated Kalshi (removing deletes local files only), so this setup offers to
  // delete them: key-paths.ts `confirmationText`, "Delete the 2 old improvedbroccoli PRODUCTION keys on Kalshi?", buttons Cancel and "Delete old keys".
  await setUp('second setup');
  let deleteBox: Box | undefined;
  try {
    deleteBox = await nativeDialog(a.pid, 30000, BOX_TITLE);
  } catch {
    c.check('the second setup asks to delete the old keys', false, 'no native box within 30 s');
  }
  if (deleteBox) {
    checkBox('deleting the old keys', deleteBox, 'Delete the 2 old improvedbroccoli PRODUCTION keys on Kalshi?', 'Delete old keys');
    await clickDialogButton(a.pid, 'Delete old keys', 5000, BOX_TITLE, requireWords(deleteBox, 'Delete the 2 old improvedbroccoli PRODUCTION keys on Kalshi?'));
  }
  await ok('the page says "Keys set up." after the second setup', () => waitText(p, (t) => t.includes('Keys set up.') && !t.includes('still on Kalshi'), 45000, '"Keys set up." with no old key left'));
  await ok('the page holds a read key and a trading key again', () => waitText(p, (t) => /Read key …\S+ · Trading key …\S+/.test(t), 10000, 'the fingerprints'));
}

// ---- 8. Quit ---------------------------------------------------------------------------------------------------------------------
async function quitSection(): Promise<void> {
  if (curMain === 0 || (await improvedbroccoliProcs()).length === 0) {
    c.note('skipped: no improvedbroccoli.exe is running');
    return;
  }
  const r = await ps<{ result: string }>('winmsg.ps1', { ProcId: curMain, Action: 'close' });
  if (!c.check("a close message was posted to improvedbroccoli's window", r.result === 'posted', `result: ${r.result}`)) return;
  // Closing the main window quits improvedbroccoli (docs/desktop.md "Windows and pages"): the page's flush, the core's shutdown, the exit.
  await ok('no improvedbroccoli.exe is left within 15 s of closing the window', () => until(async () => (await improvedbroccoliProcs()).length === 0, 15000, 'every improvedbroccoli.exe to end', 250));
  if (app && curMain === app.pid) c.note(`main's last words: ${app.lines.filter((l) => l.startsWith('[main]')).slice(-2).join(' / ')}`);
}

// ---- The run -----------------------------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  // The part moves the real mouse and ends improvedbroccoli.exe processes in its cleanup: it refuses to run while any improvedbroccoli is up (the owner's,
  // a development run, another part), and the cleanup then touches nothing.
  try {
    await assertNothingRunning();
  } catch (e) {
    c.check('no improvedbroccoli is running before the part starts', false, `${msg(e)}; close it and run again (nothing was touched)`);
    return;
  }
  await section(1, 'The fuses of the built executable', fusesSection);
  await section(2, 'Start in a fresh profile (simulated Kalshi)', startSection);
  await section(3, 'The strict page policy', policySection);
  await section(4, 'The app user model ID', appIdSection);
  await section(5, "The tray's kill switch", traySection);
  await section(6, 'The hotkey', hotkeySection);
  await section(7, 'Key setup in the simulated Kalshi', keysSection);
  await section(8, 'Quit', quitSection, true); // the quit runs past the time budget: it is what ends the app tidily
}

/** The cleanup runs once, whether the run's end or an interrupt reaches it first. */
let cleanupRun: Promise<void> | undefined;
function cleanup(): Promise<void> {
  cleanupRun ??= doCleanup();
  return cleanupRun;
}

async function doCleanup(): Promise<void> {
  await closeOverflow();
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
 * Ctrl+C or Ctrl+Break (the runner passes them on): the sections still to come are skipped, the cleanup runs (improvedbroccoli ended, the overflow
 * closed, the profile folder removed), and the part ends. If the run's own end hasn't come 4 s after the cleanup, this ends it.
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
