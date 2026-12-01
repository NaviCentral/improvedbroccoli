// Main's wiring of the caps' 24-hour lift (step 13b, KaDesk's decision 59 points 5 to 7; Kenning's decision 55: the page's widget lifts and restores, main acts on its request). The holder, the IPC
// handlers and the tray each have their own tests; these read main.ts's source (it needs Electron), comments left out, to pin what no unit test reaches: that the holder is built
// once and given the core, the page and whether a press of the kill switch is under way (decision 43's 66a: a lift can't start during one); that the kill switch's press listener
// calls `onPress` (a press or a trip alike), added before anything can press; that core ready sends the state again; that the handlers are registered with the quit check, and
// nothing in main lifts on its own; that a quit restores the caps; and that a wake from sleep reads the holder's state. A dropped call would leave every unit test green.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Source text without its comments (the scanner of kill-switch-ipc.test.ts: it knows '...', "..." and `...` strings, block and line comments). */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/[ \t]+$/gm, '');
}

const MAIN = stripComments(readFileSync(new URL('./main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

/** The text from `start` to the first `end` after it. */
function between(start: string, end: string): string {
  const from = MAIN.indexOf(start);
  expect(from, `"${start}" is in main.ts`).toBeGreaterThanOrEqual(0);
  expect(MAIN.indexOf(start, from + 1), `"${start}" is in main.ts once`).toBe(-1);
  const to = MAIN.indexOf(end, from + start.length);
  expect(to, `"${end}" follows "${start}"`).toBeGreaterThan(from);
  return MAIN.slice(from, to);
}

const count = (re: RegExp): number => MAIN.match(re)?.length ?? 0;

describe("main's caps lift holder", () => {
  const build = between('capsLiftHolder = createCapsLiftHolder({', '\n    });');

  it('is built once, with the core and the page told', () => {
    expect(count(/createCapsLiftHolder\(/g)).toBe(1);
    expect(build).toContain("tellCore: (until) => supervisor.send({ type: 'caps-lift', until }),");
    expect(build).toContain('tellWindow: (state) => liveWindow()?.webContents.send(CAPS_LIFT_BROADCAST_CHANNEL, state),');
    expect(build).not.toContain('updateCapsLift');
  });

  it("reads a press under way from the kill switch, looked up at each request, so a lift is refused during a press (decision 43's 66a)", () => {
    expect(build).toContain('isPressing: () => killSwitch?.pressUnderWay() !== undefined,');
    expect(build).not.toMatch(/latch/i);
  });

  it('is given no clock, timer or time of its own: the 24 hours are the protocol constant, in the holder', () => {
    expect(build).not.toMatch(/now:|setTimer|clearTimer|CAPS_LIFT_MS/);
    expect(MAIN).not.toContain('CAPS_LIFT_MS');
  });

  it('is saved nowhere: main has no store, file or load for it', () => {
    expect(MAIN).not.toMatch(/createCapsLiftStore|capsLiftHolder\.load|capsLiftHolder\?\.load|CapsLiftStore/);
  });

  it("is built after the trading lock's load and its quit check, and before the kill switch, the keys, the window and the core start", () => {
    const at = MAIN.indexOf('capsLiftHolder = createCapsLiftHolder({');
    expect(count(/await lockHolder\.loadAtStart\(\);/g)).toBe(1);
    expect(at).toBeGreaterThan(MAIN.indexOf('await lockHolder.loadAtStart();'));
    const lockQuit = "console.log('[main] a quit began during the trading lock load; starting nothing');";
    expect(MAIN.split(lockQuit)).toHaveLength(2);
    expect(at).toBeGreaterThan(MAIN.indexOf(lockQuit));
    expect(at).toBeLessThan(MAIN.indexOf('createKillSwitch({'));
    expect(at).toBeLessThan(MAIN.indexOf('startDesktopKeys({'));
    expect(at).toBeLessThan(MAIN.indexOf('createWindow();'));
    expect(at).toBeLessThan(MAIN.indexOf('supervisor.start();'));
  });

  it('has no native box: the page asks its own confirmation (Kenning\'s decision 55)', () => {
    expect(MAIN).not.toMatch(/CapsLiftBox|capsLiftBox|abortCapsLiftDialog|liftCapsAfterConfirm/);
    expect(MAIN).not.toContain('caps-lift-box');
  });
});

describe('each press of the kill switch ends the lift', () => {
  const listener = between('built.onPress((cause) => {', '\n    });');

  it("the kill switch's press listener calls onPress, in a try of its own, and closes no box", () => {
    expect(listener).toMatch(/try \{\s*capsLiftHolder\?\.onPress\(\);\s*\} catch \{\s*console\.log\('\[main\] the caps lift could not be ended for the press'\);\s*\}/);
    expect(count(/\.onPress\(\)/g)).toBe(1);
    expect(listener).not.toContain('capsLiftBox');
    expect(MAIN).not.toMatch(/onLatched|isLatched/);
  });

  it('is added on the kill switch just built, with no await between, before anything can press: the hotkey, the tray, the window and the core', () => {
    const at = MAIN.indexOf('built.onPress((cause) => {');
    expect(at).toBeGreaterThan(MAIN.indexOf('killSwitch = built;'));
    expect(MAIN.slice(MAIN.indexOf('createKillSwitch({'), at)).not.toMatch(/\bawait\b/);
    expect(at).toBeLessThan(MAIN.indexOf('registerKillSwitchHotkey({'));
    expect(at).toBeLessThan(MAIN.indexOf('createKillSwitchTray({'));
    expect(at).toBeLessThan(MAIN.indexOf('createWindow();'));
    expect(at).toBeLessThan(MAIN.indexOf('supervisor.start();'));
  });

  it('nothing in main lifts the caps, and only the quit restores them (the page asks through its handler)', () => {
    expect(count(/capsLiftHolder\??\.lift\(/g)).toBe(0);
    expect(count(/\.lift\(\)/g)).toBe(0);
    expect(count(/capsLiftHolder\??\.restore\(/g)).toBe(1);
    expect(count(/capsLiftHolder\?\.restore\('quit'\)/g)).toBe(1);
  });
});

describe('the core is told the lift again when it is ready', () => {
  const ready = between("case 'ready':", "case 'storage':");

  it('resends the holder\'s state, or null while there is no holder', () => {
    expect(ready).toContain("if (capsLiftHolder) capsLiftHolder.resend();\n        else supervisor.send({ type: 'caps-lift', until: null });");
  });

  it('after the trading lock and before the audit rows', () => {
    expect(ready.indexOf("type: 'trading-lock'")).toBeGreaterThanOrEqual(0);
    expect(ready.indexOf("type: 'trading-lock'")).toBeLessThan(ready.indexOf('capsLiftHolder.resend()'));
    expect(ready.indexOf('capsLiftHolder.resend()')).toBeLessThan(ready.indexOf('auditOutbox.coreReady()'));
  });
});

describe('the tray in main has no caps items', () => {
  const made = between('tray = createKillSwitchTray({', "console.log('[main] the tray could not be set up;");

  it('is given neither a lift nor a restore, and no first look of the lift', () => {
    expect(made).not.toMatch(/liftCaps|restoreCaps|updateCapsLift/);
    expect(MAIN).not.toContain('updateCapsLift');
  });
});

describe('a quit and the exit', () => {
  it('no quit path has a caps box to close', () => {
    expect(between('function beginShutdown(reason: ShutdownReason): void {', 'void coordinator.request(reason);')).not.toMatch(/abortCaps/);
    expect(between('function startUserQuit(): boolean {', 'void waitForFlush({')).not.toMatch(/abortCaps/);
  });

  it("the shutdown restores the caps first, before the core's shutdown message and before anything is stopped", () => {
    const shutdown = between('function beginShutdown(reason: ShutdownReason): void {', 'void coordinator.request(reason);');
    const at = shutdown.indexOf("capsLiftHolder?.restore('quit');");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(shutdown.indexOf('try {'));
    expect(at).toBeLessThan(shutdown.indexOf('keyService?.beginClosing()'));
    expect(at).toBeLessThan(shutdown.indexOf('supervisor.stop()'));
    expect(MAIN).not.toMatch(/abortRearmDialog|rearmDialog/); // no re-arm box to close first (decision 43)
  });

  it("a wake from sleep reads the holder's state, so a lift whose time ran out ends at once", () => {
    const resume = between("powerMonitor.on('resume', () => {", '\n    });');
    expect(resume).toContain('capsLiftHolder?.state();');
    expect(resume).toContain("supervisor.send({ type: 'resume' });");
  });

  it('the exit stops the holder, guarded, in the one release, which has no await (the exit follows it at once)', () => {
    const release = between('function releaseWhatIsHeld(): void {', '  const coordinator = new ShutdownCoordinator({');
    expect(release).toMatch(/try \{\s*capsLiftHolder\?\.stop\(\);\s*\} catch \{/);
    expect(count(/capsLiftHolder\?\.stop\(\)/g)).toBe(1);
    expect(release).not.toMatch(/\bawait\b/);
  });

  it('the page asks through its own handlers, built once, with the quit check so none is acted on once a quit has begun', () => {
    expect(count(/registerCapsLiftHandlers\(/g)).toBe(1);
    const reg = between('registerCapsLiftHandlers({', '});');
    expect(reg).toContain('holder: () => capsLiftHolder,');
    expect(reg).toContain('quitting: () => quitBegun(),');
  });
});
