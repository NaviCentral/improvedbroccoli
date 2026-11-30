import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ALERT_CHANNEL, createAlerter, registerAlertHandler } from './alert';

function build(focused = false) {
  const calls: string[] = [];
  const clock = { t: 10_000 };
  const state = { focused };
  const alerter = createAlerter({
    beep: () => calls.push('beep'),
    flash: (on) => calls.push(on ? 'flash' : 'unflash'),
    isFocused: () => state.focused,
    now: () => clock.t,
  });
  return { alerter, calls, clock, state };
}

describe('the alerter', () => {
  it('an interrupt plays the sound and flashes until the window is focused', () => {
    const { alerter, calls } = build();
    alerter.alert('interrupt');
    expect(calls).toEqual(['flash', 'beep']);
    alerter.onFocus();
    expect(calls).toEqual(['flash', 'beep', 'unflash']);
    alerter.onFocus();
    expect(calls).toEqual(['flash', 'beep', 'unflash']);
  });

  it('a quiet alert, or any other kind, does nothing', () => {
    const { alerter, calls } = build();
    for (const kind of ['quiet', 'Interrupt', '', undefined, null, 1, {}]) alerter.alert(kind);
    expect(calls).toEqual([]);
  });

  it('at most one sound a second; the flash starts once', () => {
    const { alerter, calls, clock } = build();
    alerter.alert('interrupt');
    clock.t += 999;
    alerter.alert('interrupt');
    expect(calls).toEqual(['flash', 'beep']);
    clock.t += 1;
    alerter.alert('interrupt');
    expect(calls).toEqual(['flash', 'beep', 'beep']);
  });

  it('a focused window gets the sound and no flash', () => {
    const { alerter, calls } = build(true);
    alerter.alert('interrupt');
    expect(calls).toEqual(['beep']);
    alerter.onFocus();
    expect(calls).toEqual(['beep']);
  });

  it('a failing flash does not skip the beep, and a failing beep does not skip the flash; each failure surfaces for the handler to log', () => {
    const calls: string[] = [];
    const bad = createAlerter({ beep: () => calls.push('beep'), flash: () => { throw new Error('x'); }, isFocused: () => false, now: () => 5000 });
    expect(() => bad.alert('interrupt')).toThrow();
    expect(calls).toEqual(['beep']);
    const calls2: string[] = [];
    const bad2 = createAlerter({ beep: () => { throw new Error('x'); }, flash: () => calls2.push('flash'), isFocused: () => false, now: () => 5000 });
    expect(() => bad2.alert('interrupt')).toThrow();
    expect(calls2).toEqual(['flash']);
  });

  it('flashes again for an interrupt after the focus came and went', () => {
    const { alerter, calls, clock } = build();
    alerter.alert('interrupt');
    alerter.onFocus();
    clock.t += 5000;
    alerter.alert('interrupt');
    expect(calls).toEqual(['flash', 'beep', 'unflash', 'flash', 'beep']);
  });
});

describe('the alert handler', () => {
  function register(trusted: boolean, log?: (l: string) => void) {
    const alerter = { alert: vi.fn(), onFocus: vi.fn() };
    let listener: ((e: unknown, ...a: unknown[]) => void) | undefined;
    let channel = '';
    const theEvent = {};
    registerAlertHandler({ on: (c, l) => { channel = c; listener = l; }, isTrusted: (e) => trusted && e === theEvent, alerter, log });
    return { alerter, send: (kind: unknown) => listener?.(theEvent, kind), sendOther: (kind: unknown) => listener?.({}, kind), channel: () => channel };
  }

  it('listens on the alert channel and passes the kind from a trusted sender', () => {
    const r = register(true);
    r.send('interrupt');
    expect(r.channel()).toBe(ALERT_CHANNEL);
    expect(r.alerter.alert).toHaveBeenCalledWith('interrupt');
  });

  it('ignores an untrusted sender, and judges the event it was sent', () => {
    const r = register(false);
    r.send('interrupt');
    expect(r.alerter.alert).not.toHaveBeenCalled();
    const t = register(true);
    t.sendOther('interrupt');
    expect(t.alerter.alert).not.toHaveBeenCalled();
  });

  it('a throw logs one fixed line, never the error text, and does not escape', () => {
    const lines: string[] = [];
    const r = register(true, (l) => lines.push(l));
    r.alerter.alert.mockImplementation(() => { throw new Error('secret detail'); });
    expect(() => r.send('interrupt')).not.toThrow();
    expect(lines).toEqual([`${ALERT_CHANNEL} failed unexpectedly`]);
  });
});

/** Source text without its comments (the scanner of kill-switch-ipc.test.ts). */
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

describe("main's alert wiring", () => {
  const MAIN = stripComments(readFileSync(new URL('./main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

  it('registers the handler with the sender check, a monotonic clock and the focus end of the flash', () => {
    expect(MAIN).toMatch(/registerAlertHandler\(\{[^}]*isTrusted: trusted,/);
    expect(MAIN).toContain('now: () => performance.now()');
    expect(MAIN).toContain("win.on('focus', () => alerter.onFocus());");
  });

  it('opens the window hidden and shows it only after it is maximized', () => {
    expect(MAIN).toMatch(/show: false,/);
    expect(MAIN.match(/win\.maximize\(\);/g)).toHaveLength(1);
    expect(MAIN).toMatch(/win\.maximize\(\);\n\s*win\.show\(\);/);
  });
});
