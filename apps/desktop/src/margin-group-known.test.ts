import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createMarginGroupKnown, type MarginGroupKnownMessage } from './margin-group-known';
import { createOrderGroupsHolder } from './order-groups-holder';
import type { OrderGroupsRead, OrderGroupsStore } from './order-groups-file';

const KNOWN_TOLD = 'order groups: the margin group is known now; the core is told';
const SEND_FAILED = 'order groups: the core could not be told the margin group is known';
const KNOWN_UNREADABLE = 'order groups: whether the margin group is known could not be read; taken as unknown';
const GROUP_UNREADABLE = 'order groups: the margin group could not be read; the core keeps waiting';

/** A holder the test sets by hand: `known`, the margin group held and the one saved; 'throws' makes that call throw. */
function fakeHolder() {
  const h = {
    known: false as boolean | 'throws' | unknown,
    held: undefined as string | undefined | 'throws',
    saved: undefined as unknown,
  };
  const holder = {
    marginGroupKnown: () => {
      if (h.known === 'throws') throw new Error('known failed grp_SECRET');
      return h.known as boolean;
    },
    marginGroup: () => {
      if (h.held === 'throws') throw new Error('held failed grp_SECRET');
      return h.held;
    },
    savedMarginGroup: () => h.saved as string | undefined,
  };
  return { h, holder };
}

function setup(o: { noHolder?: boolean; sendThrows?: boolean; logThrows?: boolean; currentThrows?: boolean } = {}) {
  const { h, holder } = fakeHolder();
  const sent: MarginGroupKnownMessage[] = [];
  const logs: string[] = [];
  const cores = { current: undefined as unknown };
  const state = { holder: o.noHolder ? undefined : holder };
  const follow = createMarginGroupKnown({
    holder: () => state.holder,
    current: () => {
      if (o.currentThrows) throw new Error('current failed');
      return cores.current;
    },
    send: (m) => {
      if (o.sendThrows) throw new Error('send failed grp_SECRET');
      sent.push(m);
    },
    log: (line) => {
      if (o.logThrows) throw new Error('log failed');
      logs.push(line);
    },
  });
  /** Forks a core as main does: asks `knownNow`, then reports the fork with that answer; the new core is the current one. */
  const fork = (name: string): boolean => {
    const known = follow.knownNow();
    cores.current = name;
    follow.forked(name, known);
    return known;
  };
  return { h, holder, state, follow, sent, logs, cores, fork };
}

describe('knownNow', () => {
  it('is true only when the holder says exactly true', () => {
    const t = setup();
    for (const v of [false, undefined, null, 1, 'true', {}]) {
      t.h.known = v;
      expect(t.follow.knownNow()).toBe(false);
    }
    t.h.known = true;
    expect(t.follow.knownNow()).toBe(true);
    expect(t.logs).toEqual([]);
  });

  it('is false with no holder', () => {
    const t = setup({ noHolder: true });
    expect(t.follow.knownNow()).toBe(false);
  });

  it('is false while the margin group held is not the one saved (a set in flight or waiting for its retry), and true once it is', () => {
    const t = setup();
    t.h.known = true;
    t.h.held = 'grp_NEW-1';
    t.h.saved = undefined;
    expect(t.follow.knownNow()).toBe(false);
    t.h.saved = 'grp_NEW-1';
    expect(t.follow.knownNow()).toBe(true);
    t.h.held = undefined;
    t.h.saved = undefined;
    expect(t.follow.knownNow()).toBe(true);
  });

  it('is false when the margin group held cannot be read, with a fixed line naming no ID', () => {
    const t = setup();
    t.h.known = true;
    t.h.held = 'throws';
    expect(t.follow.knownNow()).toBe(false);
    expect(t.logs).toEqual(['order groups: the margin group could not be read; taken as unknown']);
  });

  it('is false when the holder throws, with a fixed line naming no ID', () => {
    const t = setup();
    t.h.known = 'throws';
    expect(t.follow.knownNow()).toBe(false);
    expect(t.logs).toEqual([KNOWN_UNREADABLE]);
  });
});

describe('a core whose init said unknown', () => {
  it('is sent one margin-group-known with the group held, once the holder says known, and never again', () => {
    const t = setup();
    expect(t.fork('A')).toBe(false);
    t.follow.onHolderStatus(); // still unknown
    expect(t.sent).toEqual([]);
    t.h.known = true;
    t.h.held = 'grp_1';
    t.h.saved = 'grp_1';
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([{ type: 'margin-group-known', id: 'grp_1' }]);
    expect(t.logs).toEqual([KNOWN_TOLD]);
    t.h.held = 'grp_2';
    t.h.saved = 'grp_2';
    t.follow.onHolderStatus();
    t.follow.onHolderStatus();
    expect(t.sent).toHaveLength(1);
  });

  it('a holder that holds none: the message has no id at all', () => {
    const t = setup();
    t.fork('A');
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([{ type: 'margin-group-known' }]);
    expect('id' in t.sent[0]!).toBe(false);
  });

  it('waits while the group held is waiting for its save (never "none" in doubt), and sends it once saved', () => {
    const t = setup();
    t.fork('A');
    t.h.known = true;
    t.h.held = 'grp_new'; // set, in flight: not saved yet
    t.h.saved = undefined;
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    t.h.held = 'grp_new';
    t.h.saved = 'grp_old'; // can't be, but neither is sent
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    t.h.saved = 'grp_new';
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([{ type: 'margin-group-known', id: 'grp_new' }]);
  });

  it('a saved group that is not a string: waits', () => {
    for (const bad of [5, null, {}, ['grp_1']]) {
      const t = setup();
      t.fork('A');
      t.h.known = true;
      t.h.held = bad as never;
      t.h.saved = bad;
      t.follow.onHolderStatus();
      expect(t.sent).toEqual([]);
    }
  });

  it('a holder whose margin group throws: a fixed line, the core keeps waiting, and a later status sends', () => {
    const t = setup();
    t.fork('A');
    t.h.known = true;
    t.h.held = 'throws';
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    expect(t.logs).toEqual([GROUP_UNREADABLE]);
    t.h.held = 'grp_1';
    t.h.saved = 'grp_1';
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([{ type: 'margin-group-known', id: 'grp_1' }]);
  });

  it('no holder at the status: nothing, and the core keeps waiting until there is one', () => {
    const t = setup({ noHolder: true });
    expect(t.fork('A')).toBe(false);
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    t.state.holder = t.holder;
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([{ type: 'margin-group-known' }]);
  });

  it('a holder whose known throws at the status: nothing sent, the core keeps waiting', () => {
    const t = setup();
    t.fork('A');
    t.h.known = 'throws';
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toHaveLength(1);
  });

  it('a core that is gone by then is told nothing, and is never told later', () => {
    const t = setup();
    t.fork('A');
    t.cores.current = undefined; // exited; the restart is pending
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    t.cores.current = 'A'; // can't be, but the record is dropped
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
    expect(t.logs).toEqual([]);
  });

  it('a current() that throws counts as the core gone', () => {
    const t = setup({ currentThrows: true });
    t.follow.forked('A', false);
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
  });

  it('a send that throws: a fixed line naming no ID, nothing thrown, and not sent again', () => {
    const t = setup({ sendThrows: true });
    t.fork('A');
    t.h.known = true;
    t.h.held = 'grp_SECRET';
    t.h.saved = 'grp_SECRET';
    expect(() => t.follow.onHolderStatus()).not.toThrow();
    expect(t.logs).toEqual([SEND_FAILED]);
    t.follow.onHolderStatus();
    expect(t.logs).toEqual([SEND_FAILED]);
  });

  it('a logger that throws changes nothing', () => {
    const t = setup({ logThrows: true });
    t.h.known = 'throws';
    expect(t.follow.knownNow()).toBe(false);
    t.h.known = false;
    t.fork('A');
    t.h.known = true;
    t.h.held = 'grp_1';
    t.h.saved = 'grp_1';
    expect(() => t.follow.onHolderStatus()).not.toThrow();
    expect(t.sent).toEqual([{ type: 'margin-group-known', id: 'grp_1' }]);
  });

  it('no line ever holds a group ID', () => {
    const t = setup();
    t.fork('A');
    t.h.known = true;
    t.h.held = 'grp_SECRET';
    t.h.saved = 'grp_SECRET';
    t.follow.onHolderStatus();
    expect(t.logs.join('|')).not.toContain('SECRET');
  });
});

describe('which core is told', () => {
  it('a core whose init carried the group is never sent the message', () => {
    const t = setup();
    t.h.known = true;
    t.h.held = 'grp_1';
    t.h.saved = 'grp_1';
    expect(t.fork('A')).toBe(true);
    t.follow.onHolderStatus();
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
  });

  it('a restart replaces the waiting core: only the new one is told', () => {
    const t = setup();
    t.fork('A');
    t.fork('B'); // A exited, B forked while still unknown
    t.cores.current = 'A';
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]); // A is not the waiting one, and the record is dropped
    const u = setup();
    u.fork('A');
    u.fork('B');
    u.h.known = true;
    u.follow.onHolderStatus();
    expect(u.sent).toEqual([{ type: 'margin-group-known' }]);
  });

  it('a waiting core replaced by one forked once known: nothing is sent', () => {
    const t = setup();
    t.fork('A');
    t.h.known = true;
    t.cores.current = undefined;
    expect(t.fork('B')).toBe(true);
    t.follow.onHolderStatus();
    expect(t.sent).toEqual([]);
  });

  it('a core told, then a restart while known: the new core gets the group in init and no message', () => {
    const t = setup();
    t.fork('A');
    t.h.known = true;
    t.follow.onHolderStatus();
    expect(t.sent).toHaveLength(1);
    expect(t.fork('B')).toBe(true);
    t.follow.onHolderStatus();
    expect(t.sent).toHaveLength(1);
  });
});

describe('joined to the real holder', () => {
  const unreadable = (): OrderGroupsRead => ({ groups: [], groupIndexes: {}, notice: 'unreadable' });
  /** A real holder on a store whose reads come from `reads` in turn (the last repeats), with timers the test fires. */
  function joined(reads: OrderGroupsRead[]) {
    const queue = [...reads];
    const store: OrderGroupsStore = {
      load: async () => (queue.length > 1 ? queue.shift()! : queue[0]!),
      add: async () => true,
      remove: async () => true,
      setMarginGroup: async () => true,
    };
    const timers: (() => void)[] = [];
    const holder = createOrderGroupsHolder({ store, log: () => undefined, setTimer: (fn) => timers.push(fn), clearTimer: () => undefined });
    const sent: MarginGroupKnownMessage[] = [];
    const cores = { current: undefined as unknown };
    const follow = createMarginGroupKnown({ holder: () => holder, current: () => cores.current, send: (m) => sent.push(m), log: () => undefined });
    holder.onStatus(() => follow.onHolderStatus());
    const fork = (name: string): boolean => {
      const known = follow.knownNow();
      cores.current = name;
      follow.forked(name, known);
      return known;
    };
    return { holder, sent, fork, fire: () => timers.shift()!() };
  }
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it('an unreadable start: the core forked meanwhile is told the file margin group once the reload reads it', async () => {
    const j = joined([unreadable(), { groups: [], groupIndexes: {}, marginGroup: 'grp_file' }]);
    await j.holder.loadAtStart();
    expect(j.fork('A')).toBe(false);
    expect(j.sent).toEqual([]);
    j.fire();
    await settle();
    expect(j.sent).toEqual([{ type: 'margin-group-known', id: 'grp_file' }]);
  });

  it('an unreadable start, then a missing file: told none', async () => {
    const j = joined([unreadable(), { groups: [], groupIndexes: {}, notice: 'missing' }]);
    await j.holder.loadAtStart();
    j.fork('A');
    j.fire();
    await settle();
    expect(j.sent).toEqual([{ type: 'margin-group-known' }]);
  });

  it('a fork while a margin set is in flight: the core is told the new group once its save lands, once', async () => {
    let release: (ok: boolean) => void = () => undefined;
    const store: OrderGroupsStore = {
      load: async () => ({ groups: [], groupIndexes: {}, marginGroup: 'grp_old-1' }) as OrderGroupsRead,
      add: async () => true,
      remove: async () => true,
      setMarginGroup: () => new Promise<boolean>((r) => (release = r)),
    };
    const holder = createOrderGroupsHolder({ store, log: () => undefined, setTimer: () => undefined, clearTimer: () => undefined });
    const sent: MarginGroupKnownMessage[] = [];
    const cores = { current: undefined as unknown };
    const follow = createMarginGroupKnown({ holder: () => holder, current: () => cores.current, send: (m) => sent.push(m), log: () => undefined });
    holder.onStatus(() => follow.onHolderStatus());
    await holder.loadAtStart();
    const saving = holder.setMarginGroup('grp_new-1');
    const known = follow.knownNow();
    cores.current = 'A';
    follow.forked('A', known);
    expect(known).toBe(false);
    expect(sent).toEqual([]);
    release(true);
    await saving;
    await settle();
    expect(sent).toEqual([{ type: 'margin-group-known', id: 'grp_new-1' }]);
    holder.onStatus(() => undefined);
    follow.onHolderStatus();
    expect(sent).toHaveLength(1);
  });

  it('a readable start: the core is forked knowing, and is sent nothing', async () => {
    const j = joined([{ groups: [], groupIndexes: {}, marginGroup: 'grp_file' }]);
    await j.holder.loadAtStart();
    expect(j.fork('A')).toBe(true);
    expect(j.holder.savedMarginGroup()).toBe('grp_file');
    expect(j.sent).toEqual([]);
  });
});

/** Source text without its comments (as order-group-reports.test.ts does), for the pins that read main.ts. */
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

describe("main.ts wiring of the margin group's known state (96a)", () => {
  const stripped = stripComments(readFileSync(new URL('./main.ts', import.meta.url), 'utf8'));

  it('the module is built once, before the supervisor, with the holder looked up at each call, the running core, its send and main log lines', () => {
    expect(stripped.match(/createMarginGroupKnown\(\{/g)).toHaveLength(1);
    const at = stripped.indexOf('const marginGroupFollow = createMarginGroupKnown({');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(stripped.indexOf('const supervisor = new CoreSupervisor({'));
    const block = stripped.slice(at, stripped.indexOf('});', at));
    expect(block).toContain('holder: () => groupsHolder,');
    expect(block).toContain('current: () => supervisor.current,');
    expect(block).toContain('send: (m) => supervisor.send(m),');
    expect(block).toContain('log: (line) => console.log(`[main] ${line}`),');
  });

  it('each fork asks knownNow, builds init from that answer, then reports the fork with it before returning the child', () => {
    const fork = stripped.match(/fork: \(\) => \{[\s\S]*?\n {6}return child;\n {4}\},/)?.[0] ?? '';
    expect(fork).not.toBe('');
    const asked = fork.indexOf('const marginKnown = marginGroupFollow.knownNow();');
    const forked = fork.indexOf('const child = forkCore({');
    const reported = fork.indexOf('marginGroupFollow.forked(child, marginKnown);');
    expect(asked).toBeGreaterThan(-1);
    expect(forked).toBeGreaterThan(asked);
    expect(reported).toBeGreaterThan(forked);
    expect(fork.match(/marginGroupFollow\./g)).toHaveLength(2);
  });

  it('init carries the saved margin group only when known, and otherwise says unknown with no margin group', () => {
    const init = stripped.match(/init: \{\s*type: 'init',[\s\S]*?\n {8}\},/)?.[0] ?? '';
    expect(init).toMatch(
      /\.\.\.\(marginKnown\s*\?\s*\{\s*marginGroup: groupsHolder\?\.savedMarginGroup\(\),\s*\}\s*:\s*\{ marginGroupUnknown: true as const \}\),/,
    );
    expect(init.match(/marginGroup:/g)).toHaveLength(1);
    expect(init.match(/marginGroupUnknown/g)).toHaveLength(1);
  });

  it('the holder status is followed from right after the holder is set, before its load', () => {
    const set = stripped.indexOf('groupsHolder = holder;');
    const listen = stripped.indexOf('holder.onStatus(() => marginGroupFollow.onHolderStatus());');
    const load = stripped.indexOf('await holder.loadAtStart();');
    expect(set).toBeGreaterThan(-1);
    expect(listen).toBeGreaterThan(set);
    expect(load).toBeGreaterThan(listen);
    expect(stripped.match(/marginGroupFollow\.onHolderStatus\(\)/g)).toHaveLength(1);
  });
});
