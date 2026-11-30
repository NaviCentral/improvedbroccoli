import { readFileSync } from 'node:fs';
import type { KillSwitchState, RearmOutcome } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { KillSwitch } from './kill-switch';
import {
  KILL_SWITCH_BROADCAST_CHANNEL,
  KILL_SWITCH_PRESS_CHANNEL,
  KILL_SWITCH_REARM_CHANNEL,
  KILL_SWITCH_STATE_CHANNEL,
  registerKillSwitchHandlers,
} from './kill-switch-ipc';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const STATE: KillSwitchState = { latched: true, saving: false, triggerPending: false, rearming: false };
const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
/** A page's text that must never reach a log: the error's text below. */
const SECRET = 'C:\\Users\\someone\\secret-path';

function fakeKillSwitch(over: Partial<{ press: () => Promise<void>; rearm: () => Promise<RearmOutcome>; state: () => KillSwitchState }> = {}) {
  const ks = {
    press: vi.fn(over.press ?? (async () => undefined)),
    rearm: vi.fn(over.rearm ?? (async (): Promise<RearmOutcome> => 'rearmed')),
    state: vi.fn(over.state ?? (() => STATE)),
    onState: vi.fn(() => () => undefined),
    resumeAtStart: vi.fn(),
    stop: vi.fn(),
  };
  return ks;
}

function setup(
  o: { ks?: ReturnType<typeof fakeKillSwitch> | null; log?: (line: string) => void; isTrusted?: (e: Ev) => boolean; extraState?: () => Pick<KillSwitchState, 'hotkey'> } = {},
) {
  const handlers = new Map<string, Listener>();
  const logs: string[] = [];
  const ks = o.ks === null ? undefined : (o.ks ?? fakeKillSwitch());
  registerKillSwitchHandlers<Ev>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    isTrusted: o.isTrusted ?? ((e) => e.ok),
    killSwitch: () => ks as unknown as KillSwitch | undefined,
    extraState: o.extraState,
    log: o.log ?? ((line) => void logs.push(line)),
  });
  const call = (channel: string, e: Ev, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, logs, ks, call };
}

describe('the channels', () => {
  it('are named as the preload and main expect', () => {
    expect(KILL_SWITCH_STATE_CHANNEL).toBe('improvedbroccoli:kill-switch:state');
    expect(KILL_SWITCH_PRESS_CHANNEL).toBe('improvedbroccoli:kill-switch:press');
    expect(KILL_SWITCH_REARM_CHANNEL).toBe('improvedbroccoli:kill-switch:rearm');
    expect(KILL_SWITCH_BROADCAST_CHANNEL).toBe('improvedbroccoli:kill-switch-state');
  });

  it('exactly the three request channels are registered, once each', () => {
    const calls: string[] = [];
    registerKillSwitchHandlers<Ev>({ handle: (c) => void calls.push(c), isTrusted: () => true, killSwitch: () => undefined });
    expect(calls).toEqual([KILL_SWITCH_STATE_CHANNEL, KILL_SWITCH_PRESS_CHANNEL, KILL_SWITCH_REARM_CHANNEL]);
  });
});

describe('improvedbroccoli:kill-switch:state', () => {
  it('answers the state to a trusted sender', async () => {
    const { call, ks } = setup();
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
    expect(ks!.state).toHaveBeenCalledTimes(1);
  });

  it('answers null to an untrusted sender, and reads nothing', async () => {
    const { call, ks, logs } = setup();
    expect(await call(KILL_SWITCH_STATE_CHANNEL, BAD)).toBeNull();
    expect(ks!.state).not.toHaveBeenCalled();
    expect(logs).toEqual([]); // not an unexpected failure
  });

  it('answers null before the kill switch is built', async () => {
    const { call, logs } = setup({ ks: null });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toBeNull();
    expect(logs).toEqual([]);
  });

  it('answers null on a throw and logs one fixed phrase without the error text', async () => {
    const { call, logs } = setup({
      ks: fakeKillSwitch({
        state: () => {
          throw new Error(SECRET);
        },
      }),
    });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toBeNull();
    expect(logs).toEqual(['improvedbroccoli:kill-switch:state failed unexpectedly']);
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it("answers the state with what main adds (the hotkey's status), read at each request", async () => {
    let hotkey: 'registered' | 'unavailable' = 'registered';
    const { call } = setup({ extraState: () => ({ hotkey }) });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual({ ...STATE, hotkey: 'registered' });
    hotkey = 'unavailable';
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual({ ...STATE, hotkey: 'unavailable' });
  });

  it('answers the kill switch state alone when main adds nothing', async () => {
    const { call } = setup();
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
  });

  it('what main adds never hides the latch', async () => {
    const { call } = setup({ extraState: () => ({ hotkey: 'registered' }) });
    expect(((await call(KILL_SWITCH_STATE_CHANNEL, GOOD)) as KillSwitchState).latched).toBe(true);
  });

  it('answers null to an untrusted sender, and asks main for nothing extra', async () => {
    const extra = vi.fn(() => ({ hotkey: 'registered' as const }));
    const { call } = setup({ extraState: extra });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, BAD)).toBeNull();
    expect(extra).not.toHaveBeenCalled();
  });

  it('what main adds cannot override the latch: an extra of { latched: false } on a latched kill switch still answers latched', async () => {
    const { call } = setup({ extraState: (() => ({ latched: false, saving: true, triggerPending: true, rearming: true, hotkey: 'registered' })) as unknown as () => Pick<KillSwitchState, 'hotkey'> });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual({ ...STATE, hotkey: 'registered' });
  });

  it('a kill switch that says nothing of the hotkey leaves it as main adds it, and the kill switch own fields come last', async () => {
    const { call } = setup({
      ks: fakeKillSwitch({ state: () => ({ ...STATE, latched: false }) }),
      extraState: (() => ({ latched: true, hotkey: 'unavailable' })) as unknown as () => Pick<KillSwitchState, 'hotkey'>,
    });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual({ ...STATE, latched: false, hotkey: 'unavailable' });
  });

  it('what main adds throwing still answers the latch, without the hotkey (not null), and logs one fixed phrase without the error text', async () => {
    const { call, logs } = setup({
      extraState: () => {
        throw new Error(SECRET);
      },
    });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
    expect(logs).toEqual(['improvedbroccoli:kill-switch:state failed unexpectedly']);
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('what main adds throwing with a logger that throws too still answers the latch', async () => {
    const { call } = setup({
      extraState: () => {
        throw new Error('x');
      },
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
  });

  it('what main adds returning nothing answers the latch alone', async () => {
    const { call } = setup({ extraState: (() => undefined) as unknown as () => Pick<KillSwitchState, 'hotkey'> });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
  });

  it('ignores its arguments', async () => {
    const { call, ks } = setup();
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD, 'x', { latched: false })).toEqual(STATE);
    expect(ks!.state).toHaveBeenCalledWith();
  });
});

describe('improvedbroccoli:kill-switch:press', () => {
  it("awaits press('button') and answers true (latched) to a trusted sender", async () => {
    let done = false;
    const { call, ks } = setup({
      ks: fakeKillSwitch({
        press: async () => {
          await Promise.resolve();
          await Promise.resolve();
          done = true;
        },
      }),
    });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(true);
    expect(done).toBe(true); // true only after the press finished
    expect(ks!.press).toHaveBeenCalledTimes(1);
    expect(ks!.press).toHaveBeenCalledWith('button');
  });

  it('answers what the state says after the press: true when latched, false when not', async () => {
    const latched = setup({ ks: fakeKillSwitch({ state: () => ({ ...STATE, latched: true }) }) });
    expect(await latched.call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(true);
    const notLatched = setup({ ks: fakeKillSwitch({ state: () => ({ ...STATE, latched: false }) }) });
    expect(await notLatched.call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(false);
    expect(notLatched.ks!.press).toHaveBeenCalledWith('button'); // the press was made all the same
  });

  it('reads the state after the press has finished, not before', async () => {
    let latched = false;
    const { call } = setup({
      ks: fakeKillSwitch({
        press: async () => {
          await Promise.resolve();
          latched = true;
        },
        state: () => ({ ...STATE, latched }),
      }),
    });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(true);
  });

  it('answers false when the state cannot be read after the press, and logs one fixed phrase', async () => {
    const { call, logs } = setup({
      ks: fakeKillSwitch({
        state: () => {
          throw new Error(SECRET);
        },
      }),
    });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(false);
    expect(logs).toEqual(['improvedbroccoli:kill-switch:press failed unexpectedly']);
  });

  it('the page cannot choose the source', async () => {
    const { call, ks } = setup();
    await call(KILL_SWITCH_PRESS_CHANNEL, GOOD, 'hotkey', 'tray');
    expect(ks!.press.mock.calls).toEqual([['button']]);
  });

  it('answers false to an untrusted sender, and presses nothing', async () => {
    const { call, ks, logs } = setup();
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, BAD)).toBe(false);
    expect(ks!.press).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it('answers false before the kill switch is built', async () => {
    const { call, logs } = setup({ ks: null });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(false);
    expect(logs).toEqual([]);
  });

  it('answers false on a rejection and logs one fixed phrase without the error text', async () => {
    const { call, logs } = setup({ ks: fakeKillSwitch({ press: () => Promise.reject(new Error(SECRET)) }) });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(false);
    expect(logs).toEqual(['improvedbroccoli:kill-switch:press failed unexpectedly']);
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('answers false on a synchronous throw too', async () => {
    const { call, logs } = setup({
      ks: fakeKillSwitch({
        press: () => {
          throw new Error(SECRET);
        },
      }),
    });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(false);
    expect(logs).toHaveLength(1);
  });
});

describe('improvedbroccoli:kill-switch:rearm', () => {
  it.each(['rearmed', 'not-latched', 'trigger-pending', 'cancelled', 'busy', 'latched-again', 'not-saved', 'not-asked', 'reset-failed'] as const)('answers the outcome %s to a trusted sender', async (outcome) => {
    const { call, ks } = setup({ ks: fakeKillSwitch({ rearm: async () => outcome }) });
    expect(await call(KILL_SWITCH_REARM_CHANNEL, GOOD)).toBe(outcome);
    expect(ks!.rearm).toHaveBeenCalledTimes(1);
  });

  it('answers null to an untrusted sender, and re-arms nothing', async () => {
    const { call, ks, logs } = setup();
    expect(await call(KILL_SWITCH_REARM_CHANNEL, BAD)).toBeNull();
    expect(ks!.rearm).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it('answers null before the kill switch is built', async () => {
    const { call, logs } = setup({ ks: null });
    expect(await call(KILL_SWITCH_REARM_CHANNEL, GOOD)).toBeNull();
    expect(logs).toEqual([]);
  });

  it('answers null on a rejection and logs one fixed phrase without the error text', async () => {
    const { call, logs } = setup({ ks: fakeKillSwitch({ rearm: () => Promise.reject(new Error(SECRET)) }) });
    expect(await call(KILL_SWITCH_REARM_CHANNEL, GOOD)).toBeNull();
    expect(logs).toEqual(['improvedbroccoli:kill-switch:rearm failed unexpectedly']);
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('ignores its arguments', async () => {
    const { call, ks } = setup();
    await call(KILL_SWITCH_REARM_CHANNEL, GOOD, 'yes', true);
    expect(ks!.rearm).toHaveBeenCalledWith();
  });
});

describe('every handler', () => {
  const channels = [
    [KILL_SWITCH_STATE_CHANNEL, null],
    [KILL_SWITCH_PRESS_CHANNEL, false],
    [KILL_SWITCH_REARM_CHANNEL, null],
  ] as const;

  it.each(channels)('%s: a logger that throws does not change the answer', async (channel, fallback) => {
    const { call } = setup({
      ks: fakeKillSwitch({
        state: () => {
          throw new Error('x');
        },
        press: () => Promise.reject(new Error('x')),
        rearm: () => Promise.reject(new Error('x')),
      }),
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(await call(channel, GOOD)).toBe(fallback);
  });

  it.each(channels)('%s: a sender check that throws answers the fixed value', async (channel, fallback) => {
    const { call, ks } = setup({
      isTrusted: () => {
        throw new Error('check failed');
      },
    });
    expect(await call(channel, GOOD)).toBe(fallback);
    expect(ks!.state).not.toHaveBeenCalled();
    expect(ks!.press).not.toHaveBeenCalled();
    expect(ks!.rearm).not.toHaveBeenCalled();
  });

  it.each(channels)('%s: the sender is checked before the kill switch is looked up', async (channel) => {
    const order: string[] = [];
    const handlers = new Map<string, Listener>();
    registerKillSwitchHandlers<Ev>({
      handle: (c, l) => void handlers.set(c, l),
      isTrusted: () => (order.push('trusted'), false),
      killSwitch: () => (order.push('lookup'), undefined),
    });
    await handlers.get(channel)!(GOOD);
    expect(order).toEqual(['trusted']);
  });

  it('a kill switch built later is used (the getter is read at each request)', async () => {
    let ks: ReturnType<typeof fakeKillSwitch> | undefined;
    const handlers = new Map<string, Listener>();
    registerKillSwitchHandlers<Ev>({
      handle: (c, l) => void handlers.set(c, l),
      isTrusted: () => true,
      killSwitch: () => ks as unknown as KillSwitch | undefined,
    });
    expect(await handlers.get(KILL_SWITCH_PRESS_CHANNEL)!(GOOD)).toBe(false);
    ks = fakeKillSwitch();
    expect(await handlers.get(KILL_SWITCH_PRESS_CHANNEL)!(GOOD)).toBe(true);
  });
});

/**
 * Source text without its comments, for the pins that read main.ts and the preload (they need Electron, so they are pinned by reading).
 * A small scanner: it knows '...', "..." and `...` strings (a `//` inside one, a URL's for instance, is text), block comments and line comments,
 * an inline `// ...` included, and it drops trailing spaces. It does not know regular expression literals (neither file has one that holds a quote or a slash).
 */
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

describe('the comment stripper used by the pins', () => {
  it('drops whole-line, inline and block comments', () => {
    expect(stripComments('a(); // x()\n// b();\n/* c(); */ d(); /* e(\n) */\n')).toBe('a();\n\n d();\n');
  });

  it('keeps a // inside a string, a template or a URL, and a quote inside a comment is harmless', () => {
    expect(stripComments("const u = 'https://example.com/a'; // it's a note\nconst v = \"x // y\";\nconst w = `a // ${1 + 1}`; // end\n")).toBe(
      "const u = 'https://example.com/a';\nconst v = \"x // y\";\nconst w = `a // ${1 + 1}`;\n",
    );
  });

  it('a commented-out call is gone, and an escaped quote does not end a string early', () => {
    expect(stripComments("killSwitch?.stop(); // was: dialog.showMessageBox(\n// built.resumeAtStart();\nconst s = 'it\\'s // here';\n")).toBe(
      "killSwitch?.stop();\n\nconst s = 'it\\'s // here';\n",
    );
  });
});

/** The text of a source file in this folder, comments left out. */
const sourceOf = (name: string): string => stripComments(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));

describe('what main adds to the state', () => {
  it('is typed as the hotkey alone, so it cannot name the latch, and the kill switch own fields are spread last', () => {
    const src = sourceOf('kill-switch-ipc.ts');
    expect(src).toContain("extraState?: () => Pick<KillSwitchState, 'hotkey'>;");
    expect(src).toContain('return { ...extra, ...state };');
  });
});

describe("the preload's channel names", () => {
  const preload = sourceOf('preload.ts');
  const killSwitchStrings = [...preload.matchAll(/'(improvedbroccoli:kill-switch[^']*)'/g)].map((m) => m[1]);

  it('its four kill-switch strings are exactly the four exported constants (the request and the broadcast differ by one character)', () => {
    expect([...killSwitchStrings].sort()).toEqual(
      [KILL_SWITCH_STATE_CHANNEL, KILL_SWITCH_PRESS_CHANNEL, KILL_SWITCH_REARM_CHANNEL, KILL_SWITCH_BROADCAST_CHANNEL].sort(),
    );
  });

  it('each is on the right call: the three invokes and the subscribe', () => {
    expect(preload).toContain(`state: () => ipcRenderer.invoke('${KILL_SWITCH_STATE_CHANNEL}')`);
    expect(preload).toContain(`press: () => ipcRenderer.invoke('${KILL_SWITCH_PRESS_CHANNEL}')`);
    expect(preload).toContain(`rearm: () => ipcRenderer.invoke('${KILL_SWITCH_REARM_CHANNEL}')`);
    expect(preload).toContain(`onState: (listener) => subscribe<KillSwitchState>('${KILL_SWITCH_BROADCAST_CHANNEL}', listener)`);
  });
});

describe('main.ts wiring of the kill switch', () => {
  const stripped = sourceOf('main.ts');
  const build = stripped.indexOf('createKillSwitch({');
  const buildBlock = stripped.slice(build, stripped.indexOf('built.resumeAtStart();', build));
  const confirm = buildBlock.slice(buildBlock.indexOf('confirmRearm: async () => {'), buildBlock.indexOf('log: (line)'));
  const exit = stripped.match(/exit: \(\) => \{[\s\S]*?app\.exit\(0\);/)?.[0] ?? '';
  const shutdown = stripped.match(/function beginShutdown\([\s\S]*?\n {2}\}\n/)?.[0] ?? '';
  const userQuit = stripped.match(/function startUserQuit\(\)[\s\S]*?\n {2}\}\n/)?.[0] ?? '';
  /** What a quit and a failed start both release (a function of its own, so the two paths cannot differ). */
  const release = stripped.match(/function releaseWhatIsHeld\(\): void \{[\s\S]*?\n {2}\}\n/)?.[0] ?? '';
  /** The start-up's failure path: from its fixed line to the exit. */
  const startFailure = stripped.match(/\.catch\(async \(\) => \{\s*console\.log\('\[main\] start-up failed'\);[\s\S]*?app\.exit\(1\);/)?.[0] ?? '';

  it('the handlers are registered once, with ipcMain.handle, the trusted-sender check and a getter that is undefined until built', () => {
    expect(stripped.match(/registerKillSwitchHandlers\(/g)).toHaveLength(1);
    const reg = stripped.match(/registerKillSwitchHandlers\(\{[\s\S]*?\n {2}\}\);/)?.[0] ?? '';
    expect(reg).toMatch(/handle: \(channel, listener\) => ipcMain\.handle\(channel, listener\)/);
    expect(reg).toMatch(/isTrusted: trusted\b/);
    expect(reg).toMatch(/killSwitch: \(\) => killSwitch\b/);
    expect(stripped).toMatch(/let killSwitch: KillSwitch \| undefined;/);
  });

  it('the kill switch is built once, on the holder, after loadAtStart and the second quit check, before the keys, the window and the core', () => {
    expect(stripped.match(/createKillSwitch\(/g)).toHaveLength(1);
    const load = stripped.indexOf('await holder.loadAtStart()');
    const check = stripped.indexOf('if (quitBegun())', load);
    expect(build).toBeGreaterThan(check);
    expect(check).toBeGreaterThan(load);
    expect(build).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
    expect(build).toBeLessThan(stripped.indexOf('createWindow();'));
    expect(build).toBeLessThan(stripped.indexOf('supervisor.start()'));
    expect(buildBlock).toMatch(/\bholder,/);
    expect(buildBlock).toMatch(/log: \(line\) => console\.log\(`\[main\] \$\{line\}`\)/);
  });

  it('the order-group trigger and reset are passed (step 8a), from one set of group calls that looks the key service up at each call', () => {
    expect(stripped.match(/createOrderGroupCalls\(/g)).toHaveLength(1);
    expect(stripped).toMatch(/const groupCalls = createOrderGroupCalls\(\{ caller: \(\) => keyService, indexOf: \(id\) => latchHolder\?\.groupIndex\(id\), log: \(line\) => console\.log\(`\[main\] \$\{line\}`\) \}\);/);
    expect(stripped.indexOf('createOrderGroupCalls(')).toBeLessThan(build);
    // Kenning's decision 39: the core is told each held group's exchange index at every fork
    expect(stripped).toContain('groupIndexes: latchHolder?.savedGroupIndexes() ?? {},');
    expect(buildBlock).toMatch(/\btriggerGroup: groupCalls\.trigger,/);
    expect(buildBlock).toMatch(/\bresetGroup: groupCalls\.reset,/);
  });

  it('resumeAtStart is called on the kill switch just built, after it is built', () => {
    expect(stripped.match(/resumeAtStart\(\)/g)).toHaveLength(1);
    expect(stripped.indexOf('built.resumeAtStart();')).toBeGreaterThan(build);
    expect(stripped).toMatch(/killSwitch = built;/);
    expect(stripped.indexOf('killSwitch = built;')).toBeLessThan(stripped.indexOf('built.resumeAtStart();'));
    expect(stripped.indexOf('built.resumeAtStart();')).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
  });

  it('every state change is sent to the main window on the broadcast channel, a destroyed window guarded, with the hotkey added', () => {
    expect(stripped).toMatch(
      /const publish = \(state: KillSwitchState\): void => \{\s*let composed: KillSwitchState = state;\s*try \{\s*composed = \{ \.\.\.extraKillSwitchState\(\), \.\.\.state \};\s*\} catch \{\s*console\.log\('\[main\] the hotkey status could not be added to the kill switch state'\);\s*\}\s*try \{\s*liveWindow\(\)\?\.webContents\.send\(KILL_SWITCH_BROADCAST_CHANNEL, composed\);/,
    );
    expect(stripped).toContain('built.onState(publish);');
    expect(stripped.match(/\.send\(KILL_SWITCH_BROADCAST_CHANNEL,/g)).toHaveLength(1);
    expect(stripped).toMatch(/import \{ KILL_SWITCH_BROADCAST_CHANNEL, registerKillSwitchHandlers \} from '\.\/kill-switch-ipc';/);
  });

  it('stop() is wrapped in its own try/catch and comes before flushOnQuit, which is followed by the exit with no await between', () => {
    expect(release).toMatch(/try \{\s*killSwitch\?\.stop\(\);\s*\} catch \{/);
    expect(release).toContain('latchHolder?.flushOnQuit();');
    expect(release.indexOf('killSwitch?.stop()')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()'));
    expect(release.lastIndexOf('catch {')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()')); // the flush is outside the try
    expect(release).toMatch(/latchHolder\?\.flushOnQuit\(\);\s*\}\s*$/); // the function ends with the flush, so the exit follows it at once
    expect(exit).toMatch(/releaseWhatIsHeld\(\);\s*supervisor\.kill\(\);\s*app\.exit\(0\);/);
    expect(exit).not.toMatch(/\bawait\b/);
    expect(release).not.toMatch(/\bawait\b/);
  });

  it('a quit and a failed start both call the one release, and nothing but the exit follows it, with no await between (a failed start has one bounded log flush before it)', () => {
    expect(stripped.match(/releaseWhatIsHeld\(\)/g)).toHaveLength(3); // its definition and the two calls
    expect(release).not.toBe('');
    expect(exit).toMatch(/releaseWhatIsHeld\(\);\s*supervisor\.kill\(\);\s*app\.exit\(0\);/);
    expect(startFailure).toMatch(/releaseWhatIsHeld\(\);\s*app\.exit\(1\);/);
    // the one await is the log file's bounded flush, ahead of the release (the latch's last save and the exit stay adjacent)
    expect(startFailure).toMatch(/console\.log\('\[main\] start-up failed'\);\s*await logFile\.flush\(1000\);[^\n]*\n\s*releaseWhatIsHeld\(\);/);
    expect(startFailure.match(/\bawait\b/g)).toHaveLength(1);
    expect(exit).not.toContain('flushOnQuit'); // the flush is only in the release
    expect(startFailure).not.toContain('flushOnQuit');
    expect(stripped.match(/latchHolder\?\.flushOnQuit\(\)/g)).toHaveLength(1); // the latch's last save, once (the trading lock's is its own, in its own try)
    expect(stripped.match(/tradingLockHolder\?\.flushOnQuit\(\)/g)).toHaveLength(1);
    expect(release.indexOf('tradingLockHolder?.flushOnQuit()')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()'));
  });

  it('the release lets go of the hotkey, then the tray, then the kill switch retries, then the latch save, each of the first three in its own try', () => {
    expect(release).toMatch(/try \{\s*hotkey\?\.dispose\(\);\s*\} catch \{/);
    expect(release).toMatch(/try \{\s*tray\?\.destroy\(\);\s*\} catch \{/);
    expect(release).toMatch(/try \{\s*killSwitch\?\.stop\(\);\s*\} catch \{/);
    const order = ['hotkey?.dispose()', 'tray?.destroy()', 'killSwitch?.stop()', 'latchHolder?.flushOnQuit()'].map((s) => release.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(stripped.match(/hotkey\?\.dispose\(\)/g)).toHaveLength(1);
    expect(stripped.match(/tray\?\.destroy\(\)/g)).toHaveLength(1);
    expect(stripped.match(/killSwitch\?\.stop\(\)/g)).toHaveLength(1);
  });

  it('the re-arm confirmation is a native warning box on the live window that defaults to Cancel', () => {
    expect(confirm).toMatch(/dialog\.showMessageBox\(win, \{/);
    expect(confirm).toMatch(/type: 'warning',/);
    expect(confirm).toMatch(/title: 'improvedbroccoli',/);
    expect(confirm).toContain(
      "message: `Re-arm trading in ${synthetic ? 'SIMULATED ' : ''}PRODUCTION?`",
    );
    expect(confirm).toContain(
      "detail: 'The kill switch has latched improvedbroccoli: no new order goes until you re-arm. Re-arm only after you have looked at the account and at every order that rests.',",
    );
    expect(confirm).toMatch(/buttons: \['Cancel', 'Re-arm trading'\],/);
    expect(confirm).toMatch(/defaultId: 0,/);
    expect(confirm).toMatch(/cancelId: 0,/);
    expect(confirm).toMatch(/noLink: true,/);
  });

  it("the re-arm confirmation answers 'unavailable' when a quit has begun, before it looks for a window or opens a box", () => {
    expect(confirm).toMatch(/if \(quitBegun\(\)\) return 'unavailable';/);
    expect(confirm.indexOf("if (quitBegun()) return 'unavailable';")).toBeLessThan(confirm.indexOf('liveWindow()'));
    expect(confirm.indexOf("if (quitBegun()) return 'unavailable';")).toBeLessThan(confirm.indexOf('dialog.showMessageBox'));
  });

  it("the re-arm confirmation answers 'unavailable' with no window or a window that is not focused, before it opens a box", () => {
    expect(confirm).toMatch(/const win = liveWindow\(\);\s*if \(!win \|\| !win\.isFocused\(\)\) return 'unavailable';/);
    expect(confirm.indexOf('isFocused()')).toBeLessThan(confirm.indexOf('dialog.showMessageBox'));
  });

  it("the re-arm confirmation is 'confirmed' only for the re-arm button with no quit begun, else 'cancelled', and a throw is 'unavailable'", () => {
    expect(confirm).toMatch(/return response === 1 && !quitBegun\(\) \? 'confirmed' : 'cancelled';/);
    expect(confirm).toMatch(/\} catch \{\s*return 'unavailable';\s*\}/);
    expect(confirm.indexOf("'confirmed'")).toBeGreaterThan(confirm.indexOf('dialog.showMessageBox'));
    expect(confirm.match(/'confirmed'/g)).toHaveLength(1);
    expect(confirm).not.toMatch(/return true|return false/);
  });

  it('the box gets the signal of an AbortController made per dialog, kept for the quit to abort and cleared when the box ends', () => {
    expect(confirm).toMatch(/const controller = new AbortController\(\);\s*rearmDialog = controller;/);
    expect(confirm.indexOf('rearmDialog = controller')).toBeLessThan(confirm.indexOf('dialog.showMessageBox'));
    expect(confirm).toMatch(/signal: controller\.signal,/);
    expect(confirm).toMatch(/finally \{\s*if \(rearmDialog === controller\) rearmDialog = undefined;\s*\}/);
    expect(stripped).toMatch(/let rearmDialog: AbortController \| undefined;/);
  });

  it("the open box is aborted at the start of the shutdown, before its other steps, and at the start of the owner's quit", () => {
    expect(stripped).toMatch(/function abortRearmDialog\(\): void \{\s*try \{\s*rearmDialog\?\.abort\(\);\s*\} catch \{/);
    expect(shutdown).toContain('abortRearmDialog();');
    expect(shutdown.indexOf('abortRearmDialog();')).toBeLessThan(shutdown.indexOf('keyService?.beginClosing()'));
    expect(shutdown.indexOf('abortRearmDialog();')).toBeLessThan(shutdown.indexOf('supervisor.stop()'));
    expect(shutdown.indexOf('abortRearmDialog();')).toBeLessThan(shutdown.indexOf('coordinator.request(reason)'));
    expect(userQuit).toMatch(/flushing = true;\s*abortRearmDialog\(\);/);
    expect(stripped.match(/abortRearmDialog\(\)/g)).toHaveLength(3); // its definition and the two calls
  });

  describe('the hotkey and the tray', () => {
    const resume = stripped.indexOf('built.resumeAtStart();');
    const hotkeyAt = stripped.indexOf('registerKillSwitchHotkey({');
    const trayAt = stripped.indexOf('createKillSwitchTray({');
    const hotkeyBlock = stripped.slice(stripped.lastIndexOf('try {', hotkeyAt), trayAt);
    const trayBlock = stripped.slice(stripped.lastIndexOf('try {', trayAt), stripped.indexOf('startDesktopKeys({'));
    const publish = stripped.match(/const publish = \(state: KillSwitchState\): void => \{[\s\S]*?\n {4}\};/)?.[0] ?? '';

    it('each is built once, after the kill switch is built and resumed, the hotkey first, before the keys, the window and the core', () => {
      expect(stripped.match(/registerKillSwitchHotkey\(/g)).toHaveLength(1);
      expect(stripped.match(/createKillSwitchTray\(/g)).toHaveLength(1);
      expect(hotkeyAt).toBeGreaterThan(resume);
      expect(resume).toBeGreaterThan(build);
      expect(trayAt).toBeGreaterThan(hotkeyAt);
      expect(trayAt).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
      expect(trayAt).toBeLessThan(stripped.indexOf('createWindow();'));
      expect(trayAt).toBeLessThan(stripped.indexOf('supervisor.start()'));
    });

    it("the hotkey presses from 'hotkey' and the tray from 'tray', on the kill switch just built, and nothing else takes those sources", () => {
      expect(hotkeyBlock).toContain("onPress: () => void built.press('hotkey'),");
      expect(trayBlock).toContain("press: () => void built.press('tray'),");
      expect(stripped.match(/\.press\('hotkey'\)/g)).toHaveLength(1);
      expect(stripped.match(/\.press\('tray'\)/g)).toHaveLength(1);
      expect(stripped).not.toMatch(/\.press\('button'\)/); // the button is the IPC handler's alone
    });

    it("the hotkey is registered through Electron's globalShortcut, and its log is the app's", () => {
      expect(hotkeyBlock).toContain('register: (accelerator, callback) => globalShortcut.register(accelerator, callback),');
      expect(hotkeyBlock).toContain('unregister: (accelerator) => globalShortcut.unregister(accelerator),');
      expect(hotkeyBlock).toContain('isRegistered: (accelerator) => globalShortcut.isRegistered(accelerator),');
      expect(hotkeyBlock).toMatch(/log: \(line\) => console\.log\(`\[main\] \$\{line\}`\),/);
    });

    it('the tray icon is made from TRAY_ICON_DATA_URL, and the tray shows the window, quits the app and names a simulated run', () => {
      expect(trayBlock).toContain('makeTray: () => new Tray(nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)),');
      expect(stripped).toMatch(/import \{ TRAY_ICON_DATA_URL \} from '\.\/tray-icon';/);
      expect(trayBlock).toContain('buildMenu: (template) => Menu.buildFromTemplate(template),');
      expect(trayBlock).toContain('showWindow: showMainWindow,');
      expect(trayBlock).toContain('quit: () => app.quit(),');
      expect(trayBlock).toMatch(/\bsynthetic,/);
    });

    it('the window is shown, restored and focused the same way for the tray and for a second start, and not while quitting', () => {
      const show = stripped.match(/function showMainWindow\(\): void \{[\s\S]*?\n {2}\}\n/)?.[0] ?? '';
      expect(show).toMatch(/const win = liveWindow\(\);\s*if \(coordinator\.started \|\| !win\) return;/);
      expect(show).toMatch(/if \(win\.isMinimized\(\)\) win\.restore\(\);\s*win\.show\(\);\s*win\.focus\(\);/);
      expect(stripped).toContain("app.on('second-instance', showMainWindow);");
    });

    it('a failure to build either is caught with a fixed phrase, and the start goes on', () => {
      expect(hotkeyBlock).toMatch(/\} catch \{\s*console\.log\('\[main\] the kill switch hotkey could not be set up; the button and the tray still work'\);\s*\}/);
      expect(trayBlock).toMatch(/\} catch \{\s*console\.log\('\[main\] the tray could not be set up; the button and the hotkey still work'\);\s*\}/);
      expect(hotkeyBlock).toMatch(/^try \{\s*hotkey = registerKillSwitchHotkey\(/);
      expect(trayBlock).toMatch(/^try \{\s*tray = createKillSwitchTray\(/);
    });

    it('the tray is kept in a variable of the run, so it is not garbage-collected', () => {
      expect(stripped).toMatch(/let tray: KillSwitchTray \| undefined;/);
      expect(stripped).toMatch(/let hotkey: KillSwitchHotkey \| undefined;/);
    });

    it('the hotkey and the tray are released by the one release (the exit block and a failed start), each in its own try, before stop() and the flush', () => {
      expect(release).toMatch(/try \{\s*hotkey\?\.dispose\(\);\s*\} catch \{/);
      expect(release).toMatch(/try \{\s*tray\?\.destroy\(\);\s*\} catch \{/);
      expect(release.indexOf('hotkey?.dispose()')).toBeLessThan(release.indexOf('killSwitch?.stop()'));
      expect(release.indexOf('tray?.destroy()')).toBeLessThan(release.indexOf('killSwitch?.stop()'));
      expect(release.indexOf('hotkey?.dispose()')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()'));
      expect(release.indexOf('tray?.destroy()')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()'));
      expect(exit).toMatch(/releaseWhatIsHeld\(\);\s*supervisor\.kill\(\);\s*app\.exit\(0\);/);
      expect(startFailure).toMatch(/releaseWhatIsHeld\(\);\s*app\.exit\(1\);/);
    });

    it("the state carries the hotkey's status ('unavailable' when it was never built): to the page's answer and to every broadcast", () => {
      expect(stripped).toContain("const hotkeyStatus = (): HotkeyStatus => hotkey?.status() ?? 'unavailable';");
      expect(stripped).toContain("const extraKillSwitchState = (): Pick<KillSwitchState, 'hotkey'> => ({ hotkey: hotkeyStatus() });");
      const reg = stripped.match(/registerKillSwitchHandlers\(\{[\s\S]*?\n {2}\}\);/)?.[0] ?? '';
      expect(reg).toMatch(/extraState: extraKillSwitchState,/);
    });

    it('every change of the kill switch and every change of the hotkey publishes the state, and the tray is updated in the same place', () => {
      expect(stripped).toContain('built.onState(publish);');
      expect(hotkeyBlock).toMatch(/hotkey\.onStatus\(\(\) => publish\(built\.state\(\)\)\);/);
      expect(publish).toMatch(/try \{\s*tray\?\.update\(composed, hotkeyStatus\(\)\);\s*\} catch \{/);
      expect(stripped.indexOf('publish(built.state());', trayAt)).toBeGreaterThan(trayAt); // the tray's first look, once it is built

      // main's extras come first and the kill switch's own fields last, in the broadcast and in the tray's first look
      expect(publish).toContain('composed = { ...extraKillSwitchState(), ...state };');
      expect(stripped).toContain('{ ...extraKillSwitchState(), ...built.state() }');
      expect(stripped).not.toMatch(/\.\.\.state, \.\.\.extraKillSwitchState\(\)/);
    });

    it('the tray is given its first look through initial: the composed state and the hotkey status, read in a try of its own before the tray is built', () => {
      expect(trayBlock).toMatch(/\binitial,\s*log:/);
      const initialAt = stripped.indexOf('let initial: { state: KillSwitchState | null; hotkey: HotkeyStatus } = { state: null, hotkey: \'unavailable\' };');
      expect(initialAt).toBeGreaterThan(hotkeyAt);
      expect(initialAt).toBeLessThan(trayAt);
      const readAt = stripped.indexOf('initial = { state: { ...extraKillSwitchState(), ...built.state() }');
      expect(readAt).toBeGreaterThan(initialAt);
      expect(readAt).toBeLessThan(trayAt); // read before the tray is built, not after it
      expect(stripped).toMatch(
        /try \{\s*initial = \{ state: \{ \.\.\.extraKillSwitchState\(\), \.\.\.built\.state\(\) \}, hotkey: hotkey\?\.status\(\) \?\? 'unavailable' \};\s*\} catch \{\s*console\.log\('\[main\] the tray could not be given its first look'\);\s*\}/,
      );
    });

    it("the tray's state at start is published in a try of its own, straight after the tray's closing catch and before the keys, so a throw never stops the start", () => {
      const trayCatch = /the tray could not be set up; the button and the hotkey still work'\);\s*\}/.exec(stripped);
      expect(trayCatch).not.toBeNull();
      const catchEnd = trayCatch!.index + trayCatch![0].length;
      const at = stripped.indexOf('publish(built.state());', trayAt);
      expect(at).toBeGreaterThan(catchEnd);
      expect(at).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
      expect(stripped.slice(catchEnd, stripped.indexOf('startDesktopKeys({'))).toMatch(
        /^\s*try \{\s*publish\(built\.state\(\)\);\s*\} catch \{\s*console\.log\('\[main\] the kill switch state could not be published at start'\);\s*\}\s*try \{\s*keyService = $/,
      );
      expect(stripped.match(/publish\(built\.state\(\)\)/g)).toHaveLength(2); // the hotkey's status change and this one
      expect(stripped.match(/tray\?\.update\(/g)).toHaveLength(1);
    });
  });
});
