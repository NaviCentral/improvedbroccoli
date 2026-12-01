import { type KillSwitchState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { HotkeyStatus } from './hotkey';
import { TRAY_ICON_DATA_URL } from './tray-icon';
import { createKillSwitchTray, NO_PRESS, STATUS_UNKNOWN, stoppingText, type TrayMenuItem } from './tray';

/** No press under way (the state before any press, and after one ends). */
const st = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ stopping: false, ...over });
/** A press under way, waiting for `waitingFor`. */
const pressing = (waitingFor?: KillSwitchState['waitingFor']): KillSwitchState => ({ stopping: true, ...(waitingFor ? { waitingFor } : {}), cause: 'owner' });

type Failable = 'setToolTip' | 'setContextMenu' | 'destroy' | 'on';

function fakeTray(over: { throwOn?: Failable } = {}) {
  const t = {
    tooltips: [] as string[],
    menus: [] as unknown[],
    clicks: [] as Array<() => void>,
    destroyed: 0,
    /** Which calls throw now: a test removes one to let the next retry succeed. */
    failing: new Set<Failable>(over.throwOn ? [over.throwOn] : []),
    /** Every call of the tray and of buildMenu, in order. */
    order: [] as string[],
    setToolTip: vi.fn((text: string) => {
      t.order.push('setToolTip');
      if (t.failing.has('setToolTip')) throw new Error('tooltip failed');
      t.tooltips.push(text);
    }),
    setContextMenu: vi.fn((menu: unknown) => {
      t.order.push('setContextMenu');
      if (t.failing.has('setContextMenu')) throw new Error('menu failed');
      t.menus.push(menu);
    }),
    on: vi.fn((event: 'click', listener: () => void) => {
      if (t.failing.has('on')) throw new Error('on failed');
      void event;
      t.clicks.push(listener);
    }),
    destroy: vi.fn(() => {
      t.destroyed++;
      if (t.failing.has('destroy')) throw new Error('destroy failed');
    }),
  };
  return t;
}

/** Timers a test drives: `fire()` runs the one that is waiting; `stale` holds every callback ever scheduled, cancelled or not. */
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const stale: Array<() => void> = [];
  let n = 0;
  const f = {
    pending,
    stale,
    setTimer: vi.fn((fn: () => void, ms: number): unknown => {
      const id = ++n;
      pending.set(id, { fn, ms });
      stale.push(fn);
      return id;
    }),
    clearTimer: vi.fn((t: unknown): void => {
      pending.delete(t as number);
    }),
    /** The waiting timers' delays. */
    delays: (): number[] => [...pending.values()].map((p) => p.ms),
    fire(): void {
      const first = [...pending.entries()][0];
      if (!first) throw new Error('no timer is waiting');
      pending.delete(first[0]);
      first[1].fn();
    },
  };
  return f;
}

function make(
  over: Partial<{
    synthetic: boolean;
    press: () => unknown;
    showWindow: () => unknown;
    quit: () => unknown;
    log: (l: string) => void;
    tray: ReturnType<typeof fakeTray>;
    makeTray: () => ReturnType<typeof fakeTray>;
    buildMenu: (template: TrayMenuItem[]) => unknown;
    initial: { state: KillSwitchState | null; hotkey: HotkeyStatus };
    timers: ReturnType<typeof fakeTimers>;
  }> = {},
) {
  const tray = over.tray ?? fakeTray();
  const timers = over.timers ?? fakeTimers();
  const lines: string[] = [];
  const press = vi.fn(over.press ?? (() => undefined));
  const showWindow = vi.fn(over.showWindow ?? (() => undefined));
  const quit = vi.fn(over.quit ?? (() => undefined));
  const buildMenu = vi.fn((template: TrayMenuItem[]): unknown => {
    tray.order.push('buildMenu');
    if (over.buildMenu) return over.buildMenu(template);
    return template;
  });
  const makeTray = vi.fn(over.makeTray ?? (() => tray));
  const ks = createKillSwitchTray({
    makeTray,
    buildMenu,
    press: press as () => void,
    showWindow: showWindow as () => void,
    quit: quit as () => void,
    synthetic: over.synthetic ?? false,
    log: over.log ?? ((l) => void lines.push(l)),
    ...(over.initial ? { initial: over.initial } : {}),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const menu = (i = tray.menus.length - 1): TrayMenuItem[] => tray.menus[i] as TrayMenuItem[];
  const labels = (): Array<string | undefined> => menu().map((m) => m.label);
  return { ks, tray, lines, press, showWindow, quit, buildMenu, makeTray, menu, labels, timers };
}

describe('stoppingText', () => {
  it('words for each state: unknown, STOPPING and what it waits for, and nothing while no press is under way', () => {
    expect(STATUS_UNKNOWN).toBe('KILL SWITCH STATUS UNKNOWN');
    expect(stoppingText(null)).toBe('KILL SWITCH STATUS UNKNOWN');
    expect(stoppingText(st())).toBeUndefined();
    expect(stoppingText(pressing('triggers'))).toBe('STOPPING (triggering order groups)');
    expect(stoppingText(pressing('cancels'))).toBe('STOPPING (cancelling orders)');
    expect(stoppingText(pressing('resets'))).toBe('STOPPING (resetting order groups)');
    expect(stoppingText(pressing())).toBe('STOPPING');
  });

  it('a waitingFor that is not one of the three says STOPPING alone, and one while not stopping says nothing', () => {
    expect(stoppingText({ ...pressing(), waitingFor: 'sweeps' } as unknown as KillSwitchState)).toBe('STOPPING');
    expect(stoppingText(st({ waitingFor: 'cancels' }))).toBeUndefined();
  });

  it('anything but a stopping of exactly false is a press under way', () => {
    for (const stopping of [true, 'false', 0, null, undefined, {}]) {
      expect(stoppingText({ stopping } as unknown as KillSwitchState), String(stopping)).toBe('STOPPING');
    }
  });

  it("the cause and the last press's end change nothing: after a press the tray reads as before any", () => {
    for (const cause of ['owner', 'trip', 'while-closed'] as const) {
      expect(stoppingText(st({ cause, done: { atMs: 1, groupsReset: 2 } }))).toBeUndefined();
      expect(stoppingText({ ...pressing('cancels'), cause })).toBe('STOPPING (cancelling orders)');
    }
  });
});

describe('creation', () => {
  it("builds the tray at once, with the kill switch's state unknown, a tooltip and a menu", () => {
    const { tray, makeTray, labels } = make();
    expect(makeTray).toHaveBeenCalledTimes(1);
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · KILL SWITCH STATUS UNKNOWN']);
    expect(tray.menus).toHaveLength(1);
    expect(labels()[1]).toBe('KILL SWITCH STATUS UNKNOWN');
  });

  it('a tray that cannot be made is logged and every call is then harmless', () => {
    const { ks, lines } = make({
      makeTray: () => {
        throw new Error('no tray');
      },
    });
    expect(lines).toEqual(['the tray could not be created']);
    expect(() => ks.update(st(), 'registered')).not.toThrow();
    expect(() => ks.destroy()).not.toThrow();
  });

  it('a click listener that cannot be added is logged in its own words, and the tray still shows', () => {
    const tray = fakeTray({ throwOn: 'on' });
    const { lines, timers } = make({ tray });
    expect(lines).toEqual(["the tray's click handler could not be added"]);
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · KILL SWITCH STATUS UNKNOWN']);
    expect(tray.menus).toHaveLength(1);
    expect(timers.pending.size).toBe(0);
  });

  it('the first look is the initial state and hotkey status when given', () => {
    const { tray, labels } = make({ initial: { state: pressing('triggers'), hotkey: 'unavailable' } });
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · STOPPING (triggering order groups) · HOTKEY UNAVAILABLE']);
    expect(labels()[1]).toBe('STOPPING (triggering order groups)');
    expect(labels()[2]).toBe('Hotkey Ctrl+Alt+Shift+J unavailable: another program holds it');
  });

  it('an initial state of null is the unknown state, and a given state is a copy main cannot change later', () => {
    const { tray } = make({ initial: { state: null, hotkey: 'registered' } });
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · KILL SWITCH STATUS UNKNOWN']);
    const state = pressing('cancels');
    const t2 = make({ initial: { state, hotkey: 'registered' }, tray: fakeTray({ throwOn: 'setContextMenu' }) });
    state.stopping = false; // main goes on changing its object; the tray's retry must show what was given
    t2.tray.failing.clear();
    t2.timers.fire();
    expect(t2.tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · STOPPING (cancelling orders)');
  });
});

describe('the tooltip', () => {
  it.each([
    [false, st(), 'registered', 'improvedbroccoli · PRODUCTION'],
    [true, st(), 'registered', 'improvedbroccoli · SIMULATED PRODUCTION'],
    [false, pressing('triggers'), 'registered', 'improvedbroccoli · PRODUCTION · STOPPING (triggering order groups)'],
    [false, pressing('cancels'), 'registered', 'improvedbroccoli · PRODUCTION · STOPPING (cancelling orders)'],
    [false, pressing('resets'), 'registered', 'improvedbroccoli · PRODUCTION · STOPPING (resetting order groups)'],
    [false, pressing(), 'registered', 'improvedbroccoli · PRODUCTION · STOPPING'],
    [false, st({ cause: 'trip', done: { atMs: 1, groupsReset: 2 } }), 'registered', 'improvedbroccoli · PRODUCTION'],
    [false, null, 'registered', 'improvedbroccoli · PRODUCTION · KILL SWITCH STATUS UNKNOWN'],
    [false, st(), 'unavailable', 'improvedbroccoli · PRODUCTION · HOTKEY UNAVAILABLE'],
    [true, pressing('cancels'), 'unavailable', 'improvedbroccoli · SIMULATED PRODUCTION · STOPPING (cancelling orders) · HOTKEY UNAVAILABLE'],
    [false, null, 'unavailable', 'improvedbroccoli · PRODUCTION · KILL SWITCH STATUS UNKNOWN · HOTKEY UNAVAILABLE'],
  ] as const)('simulated %s, %j, hotkey %s', (synthetic, state, hotkey, expected) => {
    const { ks, tray } = make({ synthetic });
    ks.update(state === null ? null : { ...state }, hotkey as HotkeyStatus);
    expect(tray.tooltips.at(-1)).toBe(expected);
  });

  it('stays within the 127 characters Windows shows', () => {
    // The longest a simulated production run says, stopping and unknown.
    const { ks, tray } = make({ synthetic: true });
    ks.update(pressing('triggers'), 'unavailable');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · SIMULATED PRODUCTION · STOPPING (triggering order groups) · HOTKEY UNAVAILABLE');
    ks.update(null, 'unavailable');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · SIMULATED PRODUCTION · KILL SWITCH STATUS UNKNOWN · HOTKEY UNAVAILABLE');
    for (const tip of tray.tooltips) expect(tip.length).toBeLessThan(127);
  });

  it("says nothing of the trading lock or the caps lift: the page shows those (Kenning's decision 55)", () => {
    const { ks, tray } = make();
    ks.update(st(), 'registered');
    expect(tray.tooltips.join(' ')).not.toMatch(/LOCK|ORDERS|CAPS/);
  });

  it('says nothing of a latch or a re-arm, in any state (decision 43)', () => {
    const { ks, tray } = make();
    for (const state of [st(), pressing('triggers'), pressing('cancels'), pressing('resets'), null]) ks.update(state, 'registered');
    expect(tray.tooltips).toHaveLength(6);
    expect(tray.tooltips.join(' ')).not.toMatch(/latch|re-arm|rearm/i);
  });
});

describe('the menu', () => {
  it('is, in order: cancel everything now, the status, the hotkey, a separator, show, quit', () => {
    const { ks, menu } = make();
    ks.update(st(), 'registered');
    const m = menu();
    expect(m).toHaveLength(6);
    expect(m[0]?.label).toBe('Kill switch: cancel everything now');
    expect(m[1]).toEqual({ label: 'No press under way', enabled: false });
    expect(m[2]).toEqual({ label: 'Hotkey: Ctrl+Alt+Shift+J', enabled: false });
    expect(m[3]).toEqual({ type: 'separator' });
    expect(m[4]?.label).toBe('Show improvedbroccoli');
    expect(m[5]?.label).toBe('Quit improvedbroccoli');
  });

  it('the cancel everything now, show and quit items are enabled and the status and hotkey lines are disabled, while a press is under way too', () => {
    const { ks, menu } = make();
    for (const state of [st(), pressing('cancels')]) {
      ks.update(state, 'registered');
      const m = menu();
      for (const i of [0, 4, 5]) {
        expect(m[i]?.enabled).not.toBe(false);
        expect(typeof m[i]?.click).toBe('function');
      }
      for (const i of [1, 2]) {
        expect(m[i]?.enabled).toBe(false);
        expect(m[i]?.click).toBeUndefined();
      }
    }
  });

  it("has no lock or caps item: the page sets those (Kenning's decision 55)", () => {
    const { ks, labels } = make();
    ks.update(st(), 'registered');
    expect(labels().join('|')).not.toMatch(/lock trading|production orders|caps/i);
  });

  it('the status line has the words of each state', () => {
    const { ks, menu } = make();
    for (const [state, text] of [
      [st(), NO_PRESS],
      [pressing('triggers'), 'STOPPING (triggering order groups)'],
      [pressing('cancels'), 'STOPPING (cancelling orders)'],
      [pressing('resets'), 'STOPPING (resetting order groups)'],
      [st({ cause: 'while-closed', done: { atMs: 1, groupsReset: 3 } }), NO_PRESS],
      [null, 'KILL SWITCH STATUS UNKNOWN'],
    ] as const) {
      ks.update(state, 'registered');
      expect(menu()[1]?.label).toBe(text);
    }
    expect(NO_PRESS).toBe('No press under way');
  });

  it('an unavailable hotkey is said in its own disabled line', () => {
    const { ks, menu } = make();
    ks.update(st(), 'unavailable');
    expect(menu()[2]).toEqual({ label: 'Hotkey Ctrl+Alt+Shift+J unavailable: another program holds it', enabled: false });
  });

  it('has no re-arm, no latch and no other item, in any state', () => {
    const { ks, labels } = make();
    for (const state of [st(), pressing('cancels'), null]) {
      ks.update(state, 'registered');
      expect(labels()).toHaveLength(6);
      expect(labels().join('|')).not.toMatch(/re-arm|rearm|latch/i);
    }
  });

  it('is built by buildMenu from the template, and what buildMenu returns is what the tray gets', () => {
    const built = { built: true };
    const { ks, buildMenu, tray } = make({ buildMenu: () => built });
    ks.update(st(), 'registered');
    expect(buildMenu).toHaveBeenCalledTimes(2);
    expect((buildMenu.mock.calls.at(-1)?.[0] as TrayMenuItem[]).map((m) => m.label)).toEqual([
      'Kill switch: cancel everything now',
      'No press under way',
      'Hotkey: Ctrl+Alt+Shift+J',
      undefined,
      'Show improvedbroccoli',
      'Quit improvedbroccoli',
    ]);
    expect(tray.menus).toEqual([built, built]);
    expect(tray.menus.at(-1)).toBe(built);
  });
});

describe('the actions', () => {
  it('cancel everything now calls press once, and nothing else', () => {
    const { ks, menu, press, showWindow, quit } = make();
    ks.update(st(), 'registered');
    menu()[0]?.click?.();
    expect(press).toHaveBeenCalledTimes(1);
    expect(showWindow).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('cancel everything now presses during a press too (a press during a press starts over)', () => {
    const { ks, menu, press } = make();
    ks.update(pressing('resets'), 'registered');
    menu()[0]?.click?.();
    expect(press).toHaveBeenCalledTimes(1);
  });

  it('show calls showWindow, and nothing else', () => {
    const { ks, menu, press, showWindow, quit } = make();
    ks.update(st(), 'registered');
    menu()[4]?.click?.();
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('quit calls quit, and nothing else', () => {
    const { ks, menu, press, showWindow, quit } = make();
    ks.update(st(), 'registered');
    menu()[5]?.click?.();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
    expect(showWindow).not.toHaveBeenCalled();
  });

  it('the first menu, built before any update, acts too', () => {
    const { menu, press } = make();
    menu(0)[0]?.click?.();
    expect(press).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['press', 0, null, "the tray's kill switch press failed"],
    ['showWindow', 4, null, "the tray's show window failed"],
    ['quit', 5, null, "the tray's quit failed"],
  ] as const)('a throw from %s is logged as a fixed phrase and never escapes', (name, index, _unused, phrase) => {
    const boom = () => {
      throw new Error('secret failure text');
    };
    const { ks, menu, lines } = make({ [name]: boom });
    ks.update(st(), 'registered');
    expect(() => menu()[index]?.click?.()).not.toThrow();
    expect(lines).toEqual([phrase]);
    expect(lines.join('\n')).not.toContain('secret');
  });

  it.each([
    ['press', 0, null, "the tray's kill switch press failed"],
  ] as const)('a rejected promise from %s is logged too, as a fixed phrase', async (name, index, _unused, phrase) => {
    const { ks, menu, lines } = make({ [name]: () => Promise.reject(new Error('secret')) });
    ks.update(st(), 'registered');
    expect(() => menu()[index]?.click?.()).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(lines).toEqual([phrase]);
    expect(lines.join('\n')).not.toContain('secret');
  });

  it('a logger that throws changes nothing', () => {
    const { ks, menu } = make({
      press: () => {
        throw new Error('x');
      },
      log: () => {
        throw new Error('log failed');
      },
    });
    ks.update(st(), 'registered');
    expect(() => menu()[0]?.click?.()).not.toThrow();
  });
});

describe('the left click', () => {
  it('is listened for once, and calls showWindow only', () => {
    const { tray, showWindow, press, quit } = make();
    expect(tray.on).toHaveBeenCalledTimes(1);
    expect(tray.on.mock.calls[0]?.[0]).toBe('click');
    tray.clicks[0]?.();
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('a throw from showWindow is logged and never escapes', () => {
    const { tray, lines } = make({
      showWindow: () => {
        throw new Error('window gone');
      },
    });
    expect(() => tray.clicks[0]?.()).not.toThrow();
    expect(lines).toEqual(["the tray's show window failed"]);
  });
});

describe('update', () => {
  it('rebuilds the menu and the tooltip when the text changes', () => {
    const { ks, tray, buildMenu } = make();
    ks.update(st(), 'registered');
    ks.update(pressing('triggers'), 'registered');
    ks.update(pressing('triggers'), 'unavailable');
    expect(tray.tooltips).toHaveLength(4);
    expect(tray.menus).toHaveLength(4);
    expect(buildMenu).toHaveBeenCalledTimes(4);
  });

  it('does nothing when the text is the same', () => {
    const { ks, tray, buildMenu } = make();
    ks.update(st(), 'registered');
    ks.update(st(), 'registered');
    ks.update(st({ cause: 'owner', done: { atMs: 5, groupsReset: 1 } }), 'registered');
    expect(tray.tooltips).toHaveLength(2);
    expect(tray.menus).toHaveLength(2);
    expect(buildMenu).toHaveBeenCalledTimes(2);
  });

  it('an unknown state twice changes nothing the second time', () => {
    const { ks, tray } = make();
    ks.update(null, 'registered');
    expect(tray.tooltips).toHaveLength(1);
  });

  it('a hotkey change with the same state rebuilds', () => {
    const { ks, tray } = make();
    ks.update(st(), 'registered');
    ks.update(st(), 'unavailable');
    ks.update(st(), 'registered');
    expect(tray.tooltips).toHaveLength(4);
  });

  it.each(['setToolTip', 'setContextMenu'] as const)('a throw from %s is logged, never escapes, and the next update tries again', (name) => {
    const tray = fakeTray({ throwOn: name });
    const { ks, lines } = make({ tray });
    expect(lines).toContain('the tray could not be updated');
    const before = tray.setToolTip.mock.calls.length + tray.setContextMenu.mock.calls.length;
    // the same text as the failed first build: it is tried again, because nothing was recorded as shown
    expect(() => ks.update(null, 'registered')).not.toThrow();
    expect(tray.setToolTip.mock.calls.length + tray.setContextMenu.mock.calls.length).toBeGreaterThan(before);
    expect(lines).toEqual(['the tray could not be updated']);
    expect(lines.join('\n')).not.toContain('tooltip failed');
    expect(lines.join('\n')).not.toContain('menu failed');
  });

  it('a throw from buildMenu is logged', () => {
    const tray = fakeTray();
    const lines: string[] = [];
    const ks = createKillSwitchTray({
      makeTray: () => tray,
      buildMenu: () => {
        throw new Error('menu failed');
      },
      press: () => undefined,
      showWindow: () => undefined,
      quit: () => undefined,
      synthetic: false,
      log: (l) => void lines.push(l),
    });
    expect(() => ks.update(st(), 'registered')).not.toThrow();
    expect(lines).toEqual(['the tray could not be updated']);
    expect(lines.join('\n')).not.toContain('menu failed');
  });

  it('the order is: the menu is built, then the tooltip is set, then the menu', () => {
    const { ks, tray } = make();
    tray.order.length = 0;
    ks.update(st(), 'registered');
    expect(tray.order).toEqual(['buildMenu', 'setToolTip', 'setContextMenu']);
  });

  it('a menu that cannot be built leaves the tray as it was: the new tooltip is never set, only the unknown one', () => {
    let fail = false;
    const { ks, tray } = make({
      buildMenu: (t) => {
        if (fail) throw new Error('menu failed');
        return t;
      },
    });
    fail = true;
    tray.order.length = 0;
    ks.update(pressing('cancels'), 'registered');
    expect(tray.tooltips).not.toContain('improvedbroccoli · PRODUCTION · STOPPING (cancelling orders)');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · KILL SWITCH STATUS UNKNOWN');
    expect(tray.menus).toHaveLength(1);
    expect(tray.order).toEqual(['buildMenu', 'setToolTip']); // the fallback tooltip alone
  });
});

describe('a failed update is retried', () => {
  /** A tray already built (the first look shown) whose menu cannot be set. */
  function failing() {
    const m = make();
    m.tray.failing.add('setContextMenu');
    return m;
  }

  it('lands with no later update: the retry shows the latest wanted state in 5 s', () => {
    const { ks, tray, timers, labels } = failing();
    ks.update(pressing('cancels'), 'registered');
    expect(timers.delays()).toEqual([5000]);
    expect(tray.menus).toHaveLength(1); // still the first look's
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · STOPPING (cancelling orders)');
    expect(labels()[1]).toBe('STOPPING (cancelling orders)');
    expect(timers.pending.size).toBe(0);
  });

  it('keeps retrying every 5 s while it keeps failing, with one timer at most', () => {
    const { ks, tray, timers, lines } = failing();
    ks.update(st(), 'registered');
    for (let i = 0; i < 4; i++) {
      expect(timers.delays()).toEqual([5000]);
      timers.fire();
    }
    expect(timers.delays()).toEqual([5000]);
    expect(timers.setTimer).toHaveBeenCalledTimes(5);
    expect(lines).toEqual(['the tray could not be updated']); // logged once, not every 5 s
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION');
    expect(lines).toEqual(['the tray could not be updated', 'the tray is updated again']);
  });

  it('after a recovery the failure flag is clear: a later success is quiet and a later failure is logged again', () => {
    const { ks, tray, timers, lines } = failing();
    ks.update(st(), 'registered');
    tray.failing.clear();
    timers.fire();
    expect(lines).toEqual(['the tray could not be updated', 'the tray is updated again']);
    ks.update(pressing('resets'), 'registered'); // an ordinary success: nothing to say
    expect(lines).toHaveLength(2);
    tray.failing.add('setContextMenu');
    ks.update(pressing('triggers'), 'registered');
    expect(lines).toEqual(['the tray could not be updated', 'the tray is updated again', 'the tray could not be updated']);
  });

  it('a new update replaces what is wanted, and the old timer is cancelled', () => {
    const { ks, tray, timers } = failing();
    ks.update(st(), 'registered');
    ks.update(pressing('triggers'), 'registered');
    expect(timers.pending.size).toBe(1);
    expect(timers.setTimer).toHaveBeenCalledTimes(2);
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · STOPPING (triggering order groups)');
  });

  it('a state main goes on changing after a failed update is not what the retry shows: the update was copied', () => {
    const { ks, tray, timers } = failing();
    const state = pressing('cancels');
    ks.update(state, 'registered');
    state.stopping = false;
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · STOPPING (cancelling orders)');
  });

  it('with no timers passed in it uses the real ones, for the build retry and for cancelling an update retry', () => {
    vi.useFakeTimers();
    try {
      const tray = fakeTray();
      let n = 0;
      const ks = createKillSwitchTray({
        makeTray: () => {
          if (n++ < 1) throw new Error('no tray');
          return tray;
        },
        buildMenu: (t) => t,
        press: () => undefined,
        showWindow: () => undefined,
        quit: () => undefined,
        synthetic: false,
        log: () => undefined,
      });
      expect(n).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(59_999);
      expect(n).toBe(1);
      vi.advanceTimersByTime(1);
      expect(n).toBe(2);
      expect(tray.tooltips).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      tray.failing.add('setContextMenu');
      ks.update(st(), 'registered');
      expect(vi.getTimerCount()).toBe(1);
      tray.failing.clear();
      ks.update(pressing('resets'), 'registered');
      expect(vi.getTimerCount()).toBe(0);
      ks.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a success cancels the retry', () => {
    const { ks, tray, timers } = failing();
    ks.update(st(), 'registered');
    expect(timers.pending.size).toBe(1);
    tray.failing.clear();
    ks.update(pressing('triggers'), 'registered');
    expect(timers.pending.size).toBe(0);
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · STOPPING (triggering order groups)');
  });

  it('destroy cancels it, and a callback that runs anyway does nothing', () => {
    const { ks, tray, timers } = failing();
    ks.update(st(), 'registered');
    ks.destroy();
    expect(timers.pending.size).toBe(0);
    tray.failing.clear();
    const calls = tray.setToolTip.mock.calls.length;
    for (const fn of timers.stale) fn();
    expect(tray.setToolTip.mock.calls.length).toBe(calls);
    expect(timers.setTimer).toHaveBeenCalledTimes(1);
  });

  it('a failure also puts the unknown-state tooltip on the tray, so a stale one is not confident', () => {
    const { ks, tray } = failing();
    ks.update(st(), 'registered');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · KILL SWITCH STATUS UNKNOWN');
  });

  it('a fallback tooltip that throws too changes nothing: no throw, and the retry is still scheduled', () => {
    const tray = fakeTray({ throwOn: 'setToolTip' });
    const { ks, timers, lines } = make({ tray });
    expect(() => ks.update(st(), 'registered')).not.toThrow();
    expect(timers.delays()).toEqual([5000]);
    expect(lines).toEqual(['the tray could not be updated']);
  });

  it('after a failure the next update writes both again, even when its text equals what was shown before', () => {
    const { ks, tray, timers } = failing();
    ks.update(st(), 'registered'); // fails; the tray now says the state is unknown (the fallback)
    tray.failing.clear();
    ks.update(null, 'registered'); // the same text as the first look: the tray must still be written
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · KILL SWITCH STATUS UNKNOWN');
    expect(tray.menus).toHaveLength(2); // the first look and this one
    expect(timers.pending.size).toBe(0);
  });

  it('a timer that cannot be set, or cancelled, is logged and harms nothing', () => {
    const timers = fakeTimers();
    const { ks, tray, lines } = make({ timers });
    timers.setTimer.mockImplementation(() => {
      throw new Error('no timer');
    });
    tray.failing.add('setContextMenu');
    expect(() => ks.update(st(), 'registered')).not.toThrow();
    expect(lines).toEqual(['the tray could not be updated', 'the tray could not schedule a retry']);

    const t2 = fakeTimers();
    const m = make({ timers: t2 });
    m.tray.failing.add('setContextMenu');
    m.ks.update(st(), 'registered');
    t2.clearTimer.mockImplementation(() => {
      throw new Error('no clear');
    });
    m.tray.failing.clear();
    expect(() => m.ks.update(pressing('resets'), 'registered')).not.toThrow();
    expect(m.lines).toContain('the tray could not cancel a retry');
    expect(m.tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · STOPPING (resetting order groups)');
  });
});

describe('a tray that fails to build is retried', () => {
  function flaky(failures: number) {
    const tray = fakeTray();
    let n = 0;
    return make({
      tray,
      makeTray: () => {
        if (n++ < failures) throw new Error('no tray');
        return tray;
      },
    });
  }

  it('every 60 s until it is built, and then it shows the latest wanted state', () => {
    const { ks, tray, timers, makeTray, lines, showWindow } = flaky(1);
    expect(timers.delays()).toEqual([60000]);
    expect(tray.tooltips).toHaveLength(0);
    ks.update(pressing('triggers'), 'unavailable'); // nothing to show it in yet; remembered
    expect(tray.tooltips).toHaveLength(0);
    timers.fire();
    expect(makeTray).toHaveBeenCalledTimes(2);
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · STOPPING (triggering order groups) · HOTKEY UNAVAILABLE']);
    expect(timers.pending.size).toBe(0);
    tray.clicks[0]?.();
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['the tray could not be created', 'the tray was created after a failed attempt']);
  });

  it('keeps trying while it keeps failing, logging once, with one timer at most', () => {
    const { timers, makeTray, lines } = flaky(3);
    for (let i = 0; i < 2; i++) {
      expect(timers.delays()).toEqual([60000]);
      timers.fire();
    }
    expect(timers.delays()).toEqual([60000]);
    expect(makeTray).toHaveBeenCalledTimes(3);
    expect(lines).toEqual(['the tray could not be created']);
    timers.fire();
    expect(makeTray).toHaveBeenCalledTimes(4);
    expect(timers.pending.size).toBe(0);
  });

  it('destroy cancels the wait, and a callback that runs anyway builds nothing', () => {
    const { ks, timers, makeTray, tray } = flaky(5);
    ks.destroy();
    expect(timers.pending.size).toBe(0);
    for (const fn of timers.stale) fn();
    expect(makeTray).toHaveBeenCalledTimes(1);
    expect(tray.tooltips).toHaveLength(0);
  });

  it('the first look is shown once it is built', () => {
    const tray = fakeTray();
    let n = 0;
    const { timers } = make({
      tray,
      initial: { state: st(), hotkey: 'registered' },
      makeTray: () => {
        if (n++ < 1) throw new Error('no tray');
        return tray;
      },
    });
    timers.fire();
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION']);
  });

  it('an update with no tray yet is harmless and builds nothing', () => {
    const { ks, makeTray, timers } = flaky(1);
    expect(() => ks.update(st(), 'registered')).not.toThrow();
    expect(timers.pending.size).toBe(1);
    expect(makeTray).toHaveBeenCalledTimes(1);
  });
});

describe('destroy', () => {
  it('destroys the tray once and is idempotent', () => {
    const { ks, tray } = make();
    ks.destroy();
    ks.destroy();
    expect(tray.destroyed).toBe(1);
  });

  it('an update after it does nothing', () => {
    const { ks, tray } = make();
    ks.destroy();
    const n = tray.setToolTip.mock.calls.length;
    ks.update(st(), 'registered');
    expect(tray.setToolTip.mock.calls.length).toBe(n);
  });

  it('a tray made after it (a build callback that runs anyway) is not kept: nothing is shown in it', () => {
    const tray = fakeTray();
    let n = 0;
    const { ks, timers } = make({
      tray,
      makeTray: () => {
        if (n++ < 1) throw new Error('no tray');
        return tray;
      },
    });
    ks.destroy();
    ks.update(st(), 'registered');
    for (const fn of timers.stale) fn();
    expect(tray.setToolTip).not.toHaveBeenCalled();
    expect(tray.on).not.toHaveBeenCalled();
  });

  it('never throws, even when the tray does', () => {
    const tray = fakeTray({ throwOn: 'destroy' });
    const { ks, lines } = make({ tray });
    expect(() => ks.destroy()).not.toThrow();
    expect(() => ks.destroy()).not.toThrow();
    expect(tray.destroyed).toBe(1);
    expect(lines).toContain('the tray could not be destroyed');
  });
});

describe('the icon', () => {
  const PREFIX = 'data:image/png;base64,';

  it('is a PNG data URL', () => {
    expect(TRAY_ICON_DATA_URL.startsWith(PREFIX)).toBe(true);
  });

  it('decodes to a PNG signature and a 32 x 32 IHDR', () => {
    const png = Buffer.from(TRAY_ICON_DATA_URL.slice(PREFIX.length), 'base64');
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.readUInt32BE(8)).toBe(13); // the IHDR chunk's length
    expect(png.subarray(12, 16).toString('latin1')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(32);
    expect(png.readUInt32BE(20)).toBe(32);
  });

  it('ends with an IEND chunk', () => {
    const png = Buffer.from(TRAY_ICON_DATA_URL.slice(PREFIX.length), 'base64');
    expect(png.subarray(png.length - 8, png.length - 4).toString('latin1')).toBe('IEND');
  });
});
