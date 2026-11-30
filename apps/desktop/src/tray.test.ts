import { type KillSwitchState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { HotkeyStatus } from './hotkey';
import { TRAY_ICON_DATA_URL } from './tray-icon';
import { createKillSwitchTray, latchText, type TrayMenuItem } from './tray';

const st = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ latched: true, saving: false, triggerPending: false, rearming: false, ...over });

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

describe('latchText', () => {
  it('words for each state', () => {
    expect(latchText(null)).toBe('LATCH STATUS UNKNOWN');
    expect(latchText(st({ latched: false }))).toBe('not latched');
    expect(latchText(st())).toBe('LATCHED');
    expect(latchText(st({ triggerPending: true }))).toBe('LATCHED · TRIGGER PENDING');
    expect(latchText(st({ saving: true }))).toBe('LATCHED · SAVING');
    expect(latchText(st({ triggerPending: true, saving: true }))).toBe('LATCHED · TRIGGER PENDING · SAVING');
  });

  it('a state that is not latched says only "not latched", whatever else is set', () => {
    expect(latchText(st({ latched: false, saving: true, triggerPending: true }))).toBe('not latched');
    expect(latchText(st({ latched: false, tripped: true }))).toBe('not latched');
  });

  it('TRIPPED follows LATCHED, before TRIGGER PENDING and SAVING', () => {
    expect(latchText(st({ tripped: true }))).toBe('LATCHED · TRIPPED');
    expect(latchText(st({ tripped: true, triggerPending: true }))).toBe('LATCHED · TRIPPED · TRIGGER PENDING');
    expect(latchText(st({ tripped: true, saving: true }))).toBe('LATCHED · TRIPPED · SAVING');
    expect(latchText(st({ tripped: true, triggerPending: true, saving: true }))).toBe('LATCHED · TRIPPED · TRIGGER PENDING · SAVING');
  });

  it('TRIPPED WHILE CLOSED replaces TRIPPED only for a trippedWhy of exactly while-closed on a tripped state', () => {
    expect(latchText(st({ tripped: true, trippedWhy: 'while-closed' }))).toBe('LATCHED · TRIPPED WHILE CLOSED');
    expect(latchText(st({ tripped: true, trippedWhy: 'while-closed', triggerPending: true, saving: true }))).toBe('LATCHED · TRIPPED WHILE CLOSED · TRIGGER PENDING · SAVING');
    expect(latchText(st({ latched: false, tripped: true, trippedWhy: 'while-closed' }))).toBe('not latched');
    expect(latchText(st({ tripped: false, trippedWhy: 'while-closed' }))).toBe('LATCHED');
    expect(latchText({ ...st({ tripped: true }), trippedWhy: 'live' } as unknown as KillSwitchState)).toBe('LATCHED · TRIPPED');
  });

  it('the tooltip and the status line carry it', () => {
    const { ks, tray, menu } = make();
    ks.update(st({ tripped: true, trippedWhy: 'while-closed' }), 'registered');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED · TRIPPED WHILE CLOSED');
    expect(menu()[1]?.label).toBe('LATCHED · TRIPPED WHILE CLOSED');
  });

  it('a tripped that is absent, false or not exactly true adds nothing', () => {
    expect(latchText(st())).toBe('LATCHED');
    expect(latchText(st({ tripped: false }))).toBe('LATCHED');
    for (const tripped of ['yes', 'true', 1, null, {}]) {
      expect(latchText({ ...st(), tripped } as unknown as KillSwitchState)).toBe('LATCHED');
    }
  });

  it('a state that is not known says only LATCH STATUS UNKNOWN', () => {
    expect(latchText(null)).toBe('LATCH STATUS UNKNOWN');
  });
});

describe('creation', () => {
  it('builds the tray at once, with the unknown latch, a tooltip and a menu', () => {
    const { tray, makeTray, labels } = make();
    expect(makeTray).toHaveBeenCalledTimes(1);
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · LATCH STATUS UNKNOWN']);
    expect(tray.menus).toHaveLength(1);
    expect(labels()[1]).toBe('LATCH STATUS UNKNOWN');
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
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · LATCH STATUS UNKNOWN']);
    expect(tray.menus).toHaveLength(1);
    expect(timers.pending.size).toBe(0);
  });

  it('the first look is the initial state and hotkey status when given', () => {
    const { tray, labels } = make({ initial: { state: st({ triggerPending: true }), hotkey: 'unavailable' } });
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · LATCHED · TRIGGER PENDING · HOTKEY UNAVAILABLE']);
    expect(labels()[1]).toBe('LATCHED · TRIGGER PENDING');
    expect(labels()[2]).toBe('Hotkey Ctrl+Alt+Shift+K unavailable: another program holds it');
  });

  it('an initial state of null is the unknown latch, and a given state is a copy main cannot change later', () => {
    const { tray } = make({ initial: { state: null, hotkey: 'registered' } });
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · LATCH STATUS UNKNOWN']);
    const state = st();
    const t2 = make({ initial: { state, hotkey: 'registered' }, tray: fakeTray({ throwOn: 'setContextMenu' }) });
    state.latched = false; // main goes on changing its object; the tray's retry must show what was given
    t2.tray.failing.clear();
    t2.timers.fire();
    expect(t2.tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED');
  });
});

describe('the tooltip', () => {
  it.each([
    [false, st(), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED'],
    [true, st(), 'registered', 'improvedbroccoli · SIMULATED PRODUCTION · LATCHED'],
    [false, st({ latched: false }), 'registered', 'improvedbroccoli · PRODUCTION · not latched'],
    [false, st({ triggerPending: true }), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED · TRIGGER PENDING'],
    [false, st({ saving: true }), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED · SAVING'],
    [false, st({ triggerPending: true, saving: true }), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED · TRIGGER PENDING · SAVING'],
    [false, st({ tripped: true }), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED · TRIPPED'],
    [false, st({ tripped: false }), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED'],
    [false, st({ latched: false, tripped: true }), 'registered', 'improvedbroccoli · PRODUCTION · not latched'],
    [false, st({ tripped: true, triggerPending: true, saving: true }), 'registered', 'improvedbroccoli · PRODUCTION · LATCHED · TRIPPED · TRIGGER PENDING · SAVING'],
    [false, null, 'registered', 'improvedbroccoli · PRODUCTION · LATCH STATUS UNKNOWN'],
    [false, st(), 'unavailable', 'improvedbroccoli · PRODUCTION · LATCHED · HOTKEY UNAVAILABLE'],
    [true, st({ triggerPending: true, saving: true }), 'unavailable', 'improvedbroccoli · SIMULATED PRODUCTION · LATCHED · TRIGGER PENDING · SAVING · HOTKEY UNAVAILABLE'],
    [false, st({ latched: false }), 'unavailable', 'improvedbroccoli · PRODUCTION · not latched · HOTKEY UNAVAILABLE'],
  ] as const)('simulated %s, %j, hotkey %s', (synthetic, state, hotkey, expected) => {
    const { ks, tray } = make({ synthetic });
    ks.update(state === null ? null : { ...state }, hotkey as HotkeyStatus);
    expect(tray.tooltips.at(-1)).toBe(expected);
  });

  it('stays within the 127 characters Windows shows', () => {
    // The longest a simulated production run says (every note at once).
    const { ks, tray } = make({ synthetic: true });
    ks.update(st({ tripped: true, triggerPending: true, saving: true }), 'unavailable');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · SIMULATED PRODUCTION · LATCHED · TRIPPED · TRIGGER PENDING · SAVING · HOTKEY UNAVAILABLE');
    expect(tray.tooltips.at(-1)?.length).toBeLessThan(127);
  });

  it('says nothing of the trading lock, the production orders setting or the caps lift: the page shows those (Kenning\'s decision 55)', () => {
    const { ks, tray } = make();
    ks.update(st(), 'registered');
    expect(tray.tooltips.join(' ')).not.toMatch(/LOCK|ORDERS|CAPS/);
  });
});

describe('the menu', () => {
  it('is, in order: latch now, the status, the hotkey, a separator, show, quit', () => {
    const { ks, menu } = make();
    ks.update(st(), 'registered');
    const m = menu();
    expect(m).toHaveLength(6);
    expect(m[0]?.label).toBe('Kill switch: latch now');
    expect(m[1]).toEqual({ label: 'LATCHED', enabled: false });
    expect(m[2]).toEqual({ label: 'Hotkey: Ctrl+Alt+Shift+K', enabled: false });
    expect(m[3]).toEqual({ type: 'separator' });
    expect(m[4]?.label).toBe('Show improvedbroccoli');
    expect(m[5]?.label).toBe('Quit improvedbroccoli');
  });

  it('the latch now, show and quit items are enabled and the status and hotkey lines are disabled', () => {
    const { ks, menu } = make();
    ks.update(st(), 'registered');
    const m = menu();
    for (const i of [0, 4, 5]) {
      expect(m[i]?.enabled).not.toBe(false);
      expect(typeof m[i]?.click).toBe('function');
    }
    for (const i of [1, 2]) {
      expect(m[i]?.enabled).toBe(false);
      expect(m[i]?.click).toBeUndefined();
    }
  });

  it('has no lock, production orders or caps item: the page sets those (Kenning\'s decision 55)', () => {
    const { ks, labels } = make();
    ks.update(st(), 'registered');
    expect(labels().join('|')).not.toMatch(/lock trading|production orders|caps/i);
  });

  it('the status line has the latch text of each state', () => {
    const { ks, menu } = make();
    for (const [state, text] of [
      [st({ latched: false }), 'not latched'],
      [st({ triggerPending: true, saving: true }), 'LATCHED · TRIGGER PENDING · SAVING'],
      [st({ tripped: true }), 'LATCHED · TRIPPED'],
      [st({ tripped: true, triggerPending: true, saving: true }), 'LATCHED · TRIPPED · TRIGGER PENDING · SAVING'],
      [st({ latched: false, tripped: true }), 'not latched'],
      [st({ tripped: false }), 'LATCHED'],
      [null, 'LATCH STATUS UNKNOWN'],
    ] as const) {
      ks.update(state, 'registered');
      expect(menu()[1]?.label).toBe(text);
    }
  });

  it('an unavailable hotkey is said in its own disabled line', () => {
    const { ks, menu } = make();
    ks.update(st(), 'unavailable');
    expect(menu()[2]).toEqual({ label: 'Hotkey Ctrl+Alt+Shift+K unavailable: another program holds it', enabled: false });
  });

  it('has no re-arm and no other item', () => {
    const { ks, labels } = make();
    ks.update(st(), 'registered');
    expect(labels().join('|').toLowerCase()).not.toContain('re-arm');
    expect(labels().join('|').toLowerCase()).not.toContain('rearm');
  });

  it('is built by buildMenu from the template, and what buildMenu returns is what the tray gets', () => {
    const built = { built: true };
    const { ks, buildMenu, tray } = make({ buildMenu: () => built });
    ks.update(st(), 'registered');
    expect(buildMenu).toHaveBeenCalledTimes(2);
    expect((buildMenu.mock.calls.at(-1)?.[0] as TrayMenuItem[]).map((m) => m.label)).toEqual([
      'Kill switch: latch now',
      'LATCHED',
      'Hotkey: Ctrl+Alt+Shift+K',
      undefined,
      'Show improvedbroccoli',
      'Quit improvedbroccoli',
    ]);
    expect(tray.menus).toEqual([built, built]);
    expect(tray.menus.at(-1)).toBe(built);
  });
});

describe('the actions', () => {
  it('latch now calls press once, and nothing else', () => {
    const { ks, menu, press, showWindow, quit } = make();
    ks.update(st(), 'registered');
    menu()[0]?.click?.();
    expect(press).toHaveBeenCalledTimes(1);
    expect(showWindow).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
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
    ks.update(st({ triggerPending: true }), 'registered');
    ks.update(st({ triggerPending: true }), 'unavailable');
    expect(tray.tooltips).toHaveLength(4);
    expect(tray.menus).toHaveLength(4);
    expect(buildMenu).toHaveBeenCalledTimes(4);
  });

  it('does nothing when the text is the same', () => {
    const { ks, tray, buildMenu } = make();
    ks.update(st(), 'registered');
    ks.update(st(), 'registered');
    ks.update({ ...st(), rearming: true }, 'registered');
    expect(tray.tooltips).toHaveLength(2);
    expect(tray.menus).toHaveLength(2);
    expect(buildMenu).toHaveBeenCalledTimes(2);
  });

  it('an unknown state twice changes nothing the second time', () => {
    const { ks, tray } = make();
    ks.update(null, 'registered');
    expect(tray.tooltips).toHaveLength(1);
  });

  it('a hotkey change with the same latch rebuilds', () => {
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
    ks.update(st(), 'registered');
    expect(tray.tooltips).not.toContain('improvedbroccoli · PRODUCTION · LATCHED');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · LATCH STATUS UNKNOWN');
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
    ks.update(st(), 'registered');
    expect(timers.delays()).toEqual([5000]);
    expect(tray.menus).toHaveLength(1); // still the first look's
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED');
    expect(labels()[1]).toBe('LATCHED');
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
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED');
    expect(lines).toEqual(['the tray could not be updated', 'the tray is updated again']);
  });

  it('after a recovery the failure flag is clear: a later success is quiet and a later failure is logged again', () => {
    const { ks, tray, timers, lines } = failing();
    ks.update(st(), 'registered');
    tray.failing.clear();
    timers.fire();
    expect(lines).toEqual(['the tray could not be updated', 'the tray is updated again']);
    ks.update(st({ saving: true }), 'registered'); // an ordinary success: nothing to say
    expect(lines).toHaveLength(2);
    tray.failing.add('setContextMenu');
    ks.update(st({ triggerPending: true }), 'registered');
    expect(lines).toEqual(['the tray could not be updated', 'the tray is updated again', 'the tray could not be updated']);
  });

  it('a new update replaces what is wanted, and the old timer is cancelled', () => {
    const { ks, tray, timers } = failing();
    ks.update(st(), 'registered');
    ks.update(st({ triggerPending: true }), 'registered');
    expect(timers.pending.size).toBe(1);
    expect(timers.setTimer).toHaveBeenCalledTimes(2);
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED · TRIGGER PENDING');
  });

  it('a state main goes on changing after a failed update is not what the retry shows: the update was copied', () => {
    const { ks, tray, timers } = failing();
    const state = st();
    ks.update(state, 'registered');
    state.latched = false;
    tray.failing.clear();
    timers.fire();
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED');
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
      ks.update(st({ saving: true }), 'registered');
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
    ks.update(st({ triggerPending: true }), 'registered');
    expect(timers.pending.size).toBe(0);
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED · TRIGGER PENDING');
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

  it('a failure also puts the unknown-latch tooltip on the tray, so a stale one is not confident', () => {
    const { ks, tray } = failing();
    ks.update(st(), 'registered');
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · LATCH STATUS UNKNOWN');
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
    ks.update(st(), 'registered'); // fails; the tray now says the latch is unknown (the fallback)
    tray.failing.clear();
    ks.update(null, 'registered'); // the same text as the first look: the tray must still be written
    expect(tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCH STATUS UNKNOWN');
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
    expect(() => m.ks.update(st({ saving: true }), 'registered')).not.toThrow();
    expect(m.lines).toContain('the tray could not cancel a retry');
    expect(m.tray.tooltips.at(-1)).toBe('improvedbroccoli · PRODUCTION · LATCHED · SAVING');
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
    ks.update(st({ triggerPending: true }), 'unavailable'); // nothing to show it in yet; remembered
    expect(tray.tooltips).toHaveLength(0);
    timers.fire();
    expect(makeTray).toHaveBeenCalledTimes(2);
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · LATCHED · TRIGGER PENDING · HOTKEY UNAVAILABLE']);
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
      initial: { state: st({ latched: false }), hotkey: 'registered' },
      makeTray: () => {
        if (n++ < 1) throw new Error('no tray');
        return tray;
      },
    });
    timers.fire();
    expect(tray.tooltips).toEqual(['improvedbroccoli · PRODUCTION · not latched']);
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
