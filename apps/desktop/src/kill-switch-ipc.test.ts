import { readFileSync } from 'node:fs';
import type { KillSwitchState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { KillSwitch, KillSwitchSource } from './kill-switch';
import { KILL_SWITCH_BROADCAST_CHANNEL, KILL_SWITCH_PRESS_CHANNEL, KILL_SWITCH_STATE_CHANNEL, registerKillSwitchHandlers } from './kill-switch-ipc';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const STATE: KillSwitchState = { stopping: true, waitingFor: 'cancels', cause: 'owner' };
const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
/** A page's text that must never reach a log: the error's text below. */
const SECRET = 'C:\\Users\\someone\\secret-path';

function fakeKillSwitch(over: Partial<{ press: (source: KillSwitchSource) => void; state: () => KillSwitchState }> = {}) {
  const ks = {
    press: vi.fn(over.press ?? ((_source: KillSwitchSource) => undefined)),
    onSwept: vi.fn(),
    pressUnderWay: vi.fn(() => undefined),
    state: vi.fn(over.state ?? (() => STATE)),
    onState: vi.fn(() => () => undefined),
    onPress: vi.fn(() => () => undefined),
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
    expect(KILL_SWITCH_BROADCAST_CHANNEL).toBe('improvedbroccoli:kill-switch-state');
  });

  it('exactly the two request channels are registered, once each: the state and the press (no re-arm, decision 43)', () => {
    const calls: string[] = [];
    registerKillSwitchHandlers<Ev>({ handle: (c) => void calls.push(c), isTrusted: () => true, killSwitch: () => undefined });
    expect(calls).toEqual([KILL_SWITCH_STATE_CHANNEL, KILL_SWITCH_PRESS_CHANNEL]);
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

  it('what main adds never hides stopping', async () => {
    const { call } = setup({ extraState: () => ({ hotkey: 'registered' }) });
    expect(((await call(KILL_SWITCH_STATE_CHANNEL, GOOD)) as KillSwitchState).stopping).toBe(true);
  });

  it('answers null to an untrusted sender, and asks main for nothing extra', async () => {
    const extra = vi.fn(() => ({ hotkey: 'registered' as const }));
    const { call } = setup({ extraState: extra });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, BAD)).toBeNull();
    expect(extra).not.toHaveBeenCalled();
  });

  it('what main adds cannot override the press under way: an extra of { stopping: false } on a stopping kill switch still answers stopping', async () => {
    const { call } = setup({ extraState: (() => ({ stopping: false, waitingFor: 'resets', cause: 'trip', hotkey: 'registered' })) as unknown as () => Pick<KillSwitchState, 'hotkey'> });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual({ ...STATE, hotkey: 'registered' });
  });

  it('a kill switch that says nothing of the hotkey leaves it as main adds it, and the kill switch own fields come last', async () => {
    const { call } = setup({
      ks: fakeKillSwitch({ state: () => ({ stopping: false }) }),
      extraState: (() => ({ stopping: true, hotkey: 'unavailable' })) as unknown as () => Pick<KillSwitchState, 'hotkey'>,
    });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual({ stopping: false, hotkey: 'unavailable' });
  });

  it('what main adds throwing still answers the state, without the hotkey (not null), and logs one fixed phrase without the error text', async () => {
    const { call, logs } = setup({
      extraState: () => {
        throw new Error(SECRET);
      },
    });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
    expect(logs).toEqual(['improvedbroccoli:kill-switch:state failed unexpectedly']);
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('what main adds throwing with a logger that throws too still answers the state', async () => {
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

  it('what main adds returning nothing answers the state alone', async () => {
    const { call } = setup({ extraState: (() => undefined) as unknown as () => Pick<KillSwitchState, 'hotkey'> });
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD)).toEqual(STATE);
  });

  it('ignores its arguments', async () => {
    const { call, ks } = setup();
    expect(await call(KILL_SWITCH_STATE_CHANNEL, GOOD, 'x', { stopping: false })).toEqual(STATE);
    expect(ks!.state).toHaveBeenCalledWith();
  });
});

describe('improvedbroccoli:kill-switch:press', () => {
  it("calls press('button') once and answers true (main took it) to a trusted sender", async () => {
    const { call, ks } = setup();
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(true);
    expect(ks!.press).toHaveBeenCalledTimes(1);
    expect(ks!.press).toHaveBeenCalledWith('button');
  });

  it('answers true whatever the state is: the answer says main took the press, and the state says how it goes', async () => {
    for (const state of [{ stopping: false }, { stopping: true, waitingFor: 'triggers' }] as const) {
      const { call, ks } = setup({ ks: fakeKillSwitch({ state: () => state }) });
      expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(true);
      expect(ks!.press).toHaveBeenCalledWith('button');
      expect(ks!.state).not.toHaveBeenCalled();
    }
  });

  it("answers at once: it never waits on the press's rounds", async () => {
    const { call } = setup({ ks: fakeKillSwitch({ press: (() => new Promise<void>(() => undefined)) as unknown as (s: KillSwitchSource) => void }) });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(true);
  });

  it('the page cannot choose the source', async () => {
    const { call, ks } = setup();
    await call(KILL_SWITCH_PRESS_CHANNEL, GOOD, 'hotkey', 'tray', 'trip', 'while-closed');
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

  it('answers false on a throw and logs one fixed phrase without the error text', async () => {
    const { call, logs } = setup({
      ks: fakeKillSwitch({
        press: () => {
          throw new Error(SECRET);
        },
      }),
    });
    expect(await call(KILL_SWITCH_PRESS_CHANNEL, GOOD)).toBe(false);
    expect(logs).toEqual(['improvedbroccoli:kill-switch:press failed unexpectedly']);
    expect(logs.join('\n')).not.toContain(SECRET);
  });
});

describe('every handler', () => {
  const channels = [
    [KILL_SWITCH_STATE_CHANNEL, null],
    [KILL_SWITCH_PRESS_CHANNEL, false],
  ] as const;

  it.each(channels)('%s: a logger that throws does not change the answer', async (channel, fallback) => {
    const { call } = setup({
      ks: fakeKillSwitch({
        state: () => {
          throw new Error('x');
        },
        press: () => {
          throw new Error('x');
        },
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
    expect(ks.press).toHaveBeenCalledWith('button');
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
    expect(stripComments("killSwitch?.stop(); // was: dialog.showMessageBox(\n// built.press('tray');\nconst s = 'it\\'s // here';\n")).toBe(
      "killSwitch?.stop();\n\nconst s = 'it\\'s // here';\n",
    );
  });
});

/** The text of a source file in this folder, comments left out. */
const sourceOf = (name: string): string => stripComments(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

describe('what main adds to the state', () => {
  it('is typed as the hotkey alone, so it cannot name stopping, and the kill switch own fields are spread last', () => {
    const src = sourceOf('kill-switch-ipc.ts');
    expect(src).toContain("extraState?: () => Pick<KillSwitchState, 'hotkey'>;");
    expect(src).toContain('return { ...extra, ...state };');
  });
});

describe("the preload's channel names", () => {
  const preload = sourceOf('preload.ts');
  const killSwitchStrings = [...preload.matchAll(/'(improvedbroccoli:kill-switch[^']*)'/g)].map((m) => m[1]);

  it('its three kill-switch strings are exactly the three exported constants (the request and the broadcast differ by one character)', () => {
    expect([...killSwitchStrings].sort()).toEqual([KILL_SWITCH_STATE_CHANNEL, KILL_SWITCH_PRESS_CHANNEL, KILL_SWITCH_BROADCAST_CHANNEL].sort());
  });

  it('each is on the right call: the two invokes and the subscribe, and there is no re-arm', () => {
    expect(preload).toContain(`state: () => ipcRenderer.invoke('${KILL_SWITCH_STATE_CHANNEL}')`);
    expect(preload).toContain(`press: () => ipcRenderer.invoke('${KILL_SWITCH_PRESS_CHANNEL}')`);
    expect(preload).toContain(`onState: (listener) => subscribe<KillSwitchState>('${KILL_SWITCH_BROADCAST_CHANNEL}', listener)`);
    expect(preload).not.toMatch(/rearm|re-arm/i);
  });
});

describe('main.ts wiring of the kill switch', () => {
  const stripped = sourceOf('main.ts');
  const build = stripped.indexOf('createKillSwitch({');
  const buildBlock = stripped.slice(build, stripped.indexOf('killSwitch = built;', build));
  const exit = stripped.match(/exit: \(\) => \{[\s\S]*?app\.exit\(0\);/)?.[0] ?? '';
  /** What a quit and a failed start both release (a function of its own, so the two paths cannot differ). */
  const release = stripped.match(/function releaseWhatIsHeld\(\): void \{[\s\S]*?\n {2}\}\n/)?.[0] ?? '';
  /** The start-up's failure path: from its fixed line to the exit. */
  const startFailure = stripped.match(/\.catch\(async \(\) => \{\s*console\.log\('\[main\] start-up failed'\);[\s\S]*?app\.exit\(1\);/)?.[0] ?? '';
  /** What main does when a core says it is ready. */
  const ready = stripped.slice(stripped.indexOf("case 'ready':"), stripped.indexOf("case 'storage':"));

  it('the handlers are registered once, with ipcMain.handle, the trusted-sender check and a getter that is undefined until built', () => {
    expect(stripped.match(/registerKillSwitchHandlers\(/g)).toHaveLength(1);
    const reg = stripped.match(/registerKillSwitchHandlers\(\{[\s\S]*?\n {2}\}\);/)?.[0] ?? '';
    expect(reg).toMatch(/handle: \(channel, listener\) => ipcMain\.handle\(channel, listener\)/);
    expect(reg).toMatch(/isTrusted: trusted\b/);
    expect(reg).toMatch(/killSwitch: \(\) => killSwitch\b/);
    expect(stripped).toMatch(/let killSwitch: KillSwitch \| undefined;/);
  });

  it("the kill switch is built once, on the order groups main holds, after the loads and their quit checks, before the keys, the window and the core", () => {
    expect(stripped.match(/createKillSwitch\(/g)).toHaveLength(1);
    expect(stripped.match(/const holder = createOrderGroupsHolder\(\{/g)).toHaveLength(1);
    const load = stripped.indexOf('await holder.loadAtStart()');
    const check = stripped.indexOf('if (quitBegun())', load);
    expect(check).toBeGreaterThan(load);
    expect(build).toBeGreaterThan(check);
    // the start's last await before the build is the trading lock's load, and its quit check follows it: a start a quit overtook builds none
    const lastAwait = stripped.lastIndexOf('await ', build);
    expect(stripped.slice(lastAwait, build)).toMatch(
      /^await lockHolder\.loadAtStart\(\);[\s\S]*?if \(quitBegun\(\)\) \{\s*console\.log\('\[main\] a quit began during the trading lock load; starting nothing'\);\s*return;\s*\}/,
    );
    expect(build).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
    expect(build).toBeLessThan(stripped.indexOf('createWindow();'));
    expect(build).toBeLessThan(stripped.indexOf('supervisor.start()'));
    // The event groups main holds and, while main knows the perps subaccount, the margin group (decision 52's 142a; kill-switch-groups.ts).
    expect(buildBlock).toMatch(/\bgroups: \(\) => pressGroups\(holder\.groups\(\)\),/);
    expect(buildBlock).toMatch(/log: \(line\) => console\.log\(`\[main\] \$\{line\}`\)/);
  });

  it('the order-group trigger and reset are passed (step 8a), from one set of group calls that looks the key service up at each call', () => {
    expect(stripped.match(/createOrderGroupCalls\(/g)).toHaveLength(1);
    expect(stripped).toMatch(
      /const groupCalls = createOrderGroupCalls\(\{\s*caller: \(\) => keyService,\s*indexOf: \(id\) => groupsHolder\?\.groupIndex\(id\),\s*marginGroup: \(\) => groupsHolder\?\.marginGroup\(\),\s*log: \(line\) => console\.log\(`\[main\] \$\{line\}`\),\s*\}\);/,
    );
    expect(stripped.indexOf('createOrderGroupCalls(')).toBeLessThan(build);
    // Kenning's decision 39: the core is told each held group's exchange index at every fork
    expect(stripped).toContain('groupIndexes: groupsHolder?.savedGroupIndexes() ?? {},');
    expect(buildBlock).toMatch(/\btriggerGroup: groupCalls\.trigger,/);
    expect(buildBlock).toMatch(/\bresetGroup: groupCalls\.reset,/);
  });

  it('the kill switch tells the core running now, and is kept for the handlers at once, before the hotkey, the tray and the keys', () => {
    expect(buildBlock).toMatch(/\btellCore: \(m\) => supervisor\.send\(m\),/);
    expect(stripped.match(/killSwitch = built;/g)).toHaveLength(1);
    expect(stripped.slice(build, stripped.indexOf('killSwitch = built;'))).toMatch(/^createKillSwitch\(\{[\s\S]*?\n {4}\}\);\s*$/); // straight after the build
    expect(stripped.indexOf('killSwitch = built;')).toBeLessThan(stripped.indexOf('registerKillSwitchHotkey({'));
    expect(stripped.indexOf('killSwitch = built;')).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
  });

  it("a core that becomes ready while a press is under way is told `kill` with the press's id before it gets a key (decision 43)", () => {
    expect(ready).toMatch(/const pressId = killSwitch\?\.pressUnderWay\(\);\s*if \(pressId !== undefined\) supervisor\.send\(\{ type: 'kill', id: pressId \}\);/);
    expect(ready.indexOf("supervisor.send({ type: 'kill', id: pressId })")).toBeLessThan(ready.indexOf('keyService?.onCoreReady()'));
    expect(stripped.match(/type: 'kill'/g)).toHaveLength(1); // the kill switch's own `tellCore` sends the rest
  });

  it("the core's `kill-swept` goes to the kill switch with its id, and nothing else answers for it", () => {
    expect(stripped).toMatch(/case 'kill-swept':\s*killSwitch\?\.onSwept\(msg\.id\);\s*break;/);
    expect(stripped.match(/\.onSwept\(/g)).toHaveLength(1);
  });

  it('has no re-arm: no handler, dialog or resume of its own (decision 43: nothing waits on the owner, nothing is saved)', () => {
    expect(stripped).not.toMatch(/rearm|re-arm|resumeAtStart|latchHolder/i);
  });

  it('every state change is sent to the main window on the broadcast channel, a destroyed window guarded, with the hotkey added', () => {
    expect(stripped).toMatch(
      /const publish = \(state: KillSwitchState\): void => \{\s*let composed: KillSwitchState = state;\s*try \{\s*composed = \{ \.\.\.extraKillSwitchState\(\), \.\.\.state \};\s*\} catch \{\s*console\.log\('\[main\] the hotkey status could not be added to the kill switch state'\);\s*\}\s*try \{\s*liveWindow\(\)\?\.webContents\.send\(KILL_SWITCH_BROADCAST_CHANNEL, composed\);/,
    );
    expect(stripped).toContain('built.onState(publish);');
    expect(stripped.match(/\.send\(KILL_SWITCH_BROADCAST_CHANNEL,/g)).toHaveLength(1);
    expect(stripped).toMatch(/import \{ KILL_SWITCH_BROADCAST_CHANNEL, registerKillSwitchHandlers \} from '\.\/kill-switch-ipc';/);
  });

  it("stop() is wrapped in its own try/catch and comes before the trading lock's last save; the release and the exit have no await", () => {
    expect(release).toMatch(/try \{\s*killSwitch\?\.stop\(\);\s*\} catch \{/);
    expect(release).toContain('tradingLockHolder?.flushOnQuit();');
    expect(release.indexOf('killSwitch?.stop()')).toBeLessThan(release.indexOf('tradingLockHolder?.flushOnQuit()'));
    expect(exit).toMatch(/releaseWhatIsHeld\(\);\s*supervisor\.kill\(\);\s*app\.exit\(0\);/);
    expect(exit).not.toMatch(/\bawait\b/);
    expect(release).not.toMatch(/\bawait\b/);
  });

  it('a quit and a failed start both call the one release, and nothing but the exit follows it, with no await between (a failed start has one bounded log flush before it)', () => {
    expect(stripped.match(/releaseWhatIsHeld\(\)/g)).toHaveLength(3); // its definition and the two calls
    expect(release).not.toBe('');
    expect(exit).toMatch(/releaseWhatIsHeld\(\);\s*supervisor\.kill\(\);\s*app\.exit\(0\);/);
    expect(startFailure).toMatch(/releaseWhatIsHeld\(\);\s*app\.exit\(1\);/);
    // the one await is the log file's bounded flush, ahead of the release (the trading lock's last save and the exit stay adjacent)
    expect(startFailure).toMatch(/console\.log\('\[main\] start-up failed'\);\s*await logFile\.flush\(1000\);[^\n]*\n\s*releaseWhatIsHeld\(\);/);
    expect(startFailure.match(/\bawait\b/g)).toHaveLength(1);
    expect(exit).not.toContain('flushOnQuit'); // the flush is only in the release
    expect(startFailure).not.toContain('flushOnQuit');
    expect(stripped.match(/tradingLockHolder\?\.flushOnQuit\(\)/g)).toHaveLength(1);
  });

  it("the release lets go of the hotkey, then the tray, then the kill switch's rounds, then the trading lock's last save, each in its own try", () => {
    expect(release).toMatch(/try \{\s*hotkey\?\.dispose\(\);\s*\} catch \{/);
    expect(release).toMatch(/try \{\s*tray\?\.destroy\(\);\s*\} catch \{/);
    expect(release).toMatch(/try \{\s*killSwitch\?\.stop\(\);\s*\} catch \{/);
    const order = ['hotkey?.dispose()', 'tray?.destroy()', 'killSwitch?.stop()', 'tradingLockHolder?.flushOnQuit()'].map((s) => release.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(stripped.match(/hotkey\?\.dispose\(\)/g)).toHaveLength(1);
    expect(stripped.match(/tray\?\.destroy\(\)/g)).toHaveLength(1);
    expect(stripped.match(/killSwitch\?\.stop\(\)/g)).toHaveLength(1);
  });

  describe('the hotkey and the tray', () => {
    const followed = stripped.indexOf('built.onState(publish);');
    const hotkeyAt = stripped.indexOf('registerKillSwitchHotkey({');
    const trayAt = stripped.indexOf('createKillSwitchTray({');
    const hotkeyBlock = stripped.slice(stripped.lastIndexOf('try {', hotkeyAt), trayAt);
    const trayBlock = stripped.slice(stripped.lastIndexOf('try {', trayAt), stripped.indexOf('startDesktopKeys({'));
    const publish = stripped.match(/const publish = \(state: KillSwitchState\): void => \{[\s\S]*?\n {4}\};/)?.[0] ?? '';

    it("each is built once, after the kill switch is built and its state followed, the hotkey first, before the keys, the window and the core", () => {
      expect(stripped.match(/registerKillSwitchHotkey\(/g)).toHaveLength(1);
      expect(stripped.match(/createKillSwitchTray\(/g)).toHaveLength(1);
      expect(followed).toBeGreaterThan(build);
      expect(hotkeyAt).toBeGreaterThan(followed);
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

    it("the hotkey and the tray are released by the one release (the exit block and a failed start), each in its own try, before stop() and the trading lock's last save", () => {
      expect(release).toMatch(/try \{\s*hotkey\?\.dispose\(\);\s*\} catch \{/);
      expect(release).toMatch(/try \{\s*tray\?\.destroy\(\);\s*\} catch \{/);
      expect(release.indexOf('hotkey?.dispose()')).toBeLessThan(release.indexOf('killSwitch?.stop()'));
      expect(release.indexOf('tray?.destroy()')).toBeLessThan(release.indexOf('killSwitch?.stop()'));
      expect(release.indexOf('hotkey?.dispose()')).toBeLessThan(release.indexOf('tradingLockHolder?.flushOnQuit()'));
      expect(release.indexOf('tray?.destroy()')).toBeLessThan(release.indexOf('tradingLockHolder?.flushOnQuit()'));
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
