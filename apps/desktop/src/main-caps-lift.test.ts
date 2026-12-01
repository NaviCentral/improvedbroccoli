// Main's wiring of the caps' 24-hour lift (step 13b, KaDesk's decision 59 points 5 to 7; Kenning's decision 55: the page's widget lifts and restores, main acts on its request). The holder, the IPC
// handlers and the tray each have their own tests; these read main.ts's source (it needs Electron), comments left out, to pin what no unit test reaches: that the holder is built
// once and given the core, the page and the latch's state; that the latch's listener tells the core and calls `onLatched` (a press or a trip alike), in that order; that core ready
// sends the state again; that the handlers are registered with the quit check, and nothing in main lifts on its own; that a quit restores the caps; and that a wake from sleep reads
// the holder's state. A dropped call would leave every unit test green.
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

  it('is built once, with the core and the page told, and the latch read as latched while unknown', () => {
    expect(count(/createCapsLiftHolder\(/g)).toBe(1);
    expect(build).toContain("tellCore: (until) => supervisor.send({ type: 'caps-lift', until }),");
    expect(build).toContain('tellWindow: (state) => liveWindow()?.webContents.send(CAPS_LIFT_BROADCAST_CHANNEL, state),');
    expect(build).not.toContain('updateCapsLift');
    expect(build).toContain('isLatched: () => latchHolder?.isLatched() ?? true,');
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

describe("the kill switch's latch ends the lift", () => {
  const listener = between('holder.onChange((latched) => {', 'await holder.loadAtStart();');

  it("a latch holder's listener of its own, added after the one that tells the core, calls onLatched when the latch is set", () => {
    expect(listener).toMatch(/supervisor\.send\(\{ type: 'latch', latched \}\);\n {4}\}\);\s*holder\.onChange\(\(nowLatched\) => \{\n {6}if \(nowLatched\) capsLiftHolder\?\.onLatched\(\);\n {4}\}\);/);
    expect(count(/\.onLatched\(\)/g)).toBe(1);
  });

  it('the listener tells the core first, and closes no box', () => {
    expect(listener).toContain("supervisor.send({ type: 'latch', latched });");
    expect(listener).not.toContain('capsLiftBox');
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

  it("the shutdown restores the caps right after closing the re-arm box, before the core's shutdown message and before anything is stopped", () => {
    const shutdown = between('function beginShutdown(reason: ShutdownReason): void {', 'void coordinator.request(reason);');
    expect(shutdown).toMatch(/abortRearmDialog\(\);[^\n]*\n    capsLiftHolder\?\.restore\('quit'\);/);
    expect(shutdown.indexOf("capsLiftHolder?.restore('quit')")).toBeLessThan(shutdown.indexOf('supervisor.stop()'));
    expect(shutdown.indexOf("capsLiftHolder?.restore('quit')")).toBeLessThan(shutdown.indexOf('try {'));
  });

  it("a wake from sleep reads the holder's state, so a lift whose time ran out ends at once", () => {
    const resume = between("powerMonitor.on('resume', () => {", '\n    });');
    expect(resume).toContain('capsLiftHolder?.state();');
    expect(resume).toContain("supervisor.send({ type: 'resume' });");
  });

  it('the exit stops the holder, guarded, before the latch\'s last save', () => {
    const release = between('function releaseWhatIsHeld(): void {', '  const coordinator = new ShutdownCoordinator({');
    expect(release).toMatch(/try \{\s*capsLiftHolder\?\.stop\(\);\s*\} catch \{/);
    expect(release.indexOf('capsLiftHolder?.stop()')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()'));
  });

  it('the page asks through its own handlers, built once, with the quit check so none is acted on once a quit has begun', () => {
    expect(count(/registerCapsLiftHandlers\(/g)).toBe(1);
    const reg = between('registerCapsLiftHandlers({', '});');
    expect(reg).toContain('holder: () => capsLiftHolder,');
    expect(reg).toContain('quitting: () => quitBegun(),');
  });
});
