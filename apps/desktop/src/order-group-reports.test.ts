import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createOrderGroupReports, GROUP_ID } from './order-group-reports';

const ID = 'grp_ABC-123';
const OLD = 'grp_old-1';
/** Lets the awaits inside a report settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(
  o: {
    add?: (id: string, exchangeIndex: number) => Promise<boolean>;
    remove?: (id: string) => Promise<boolean>;
    holder?: 'none' | 'throws';
    holderError?: string;
    log?: (line: string) => void;
    send?: (m: { type: 'order-group-saved'; id: string }) => void;
    press?: (s: 'trip', why?: 'while-closed') => void;
  } = {},
) {
  const events: string[] = [];
  const logs: string[] = [];
  const holder = {
    addGroup: vi.fn(async (id: string, exchangeIndex: number) => {
      events.push(`add ${id}`);
      return o.add ? o.add(id, exchangeIndex) : true;
    }),
    removeGroup: vi.fn(async (id: string) => {
      events.push(`remove ${id}`);
      return o.remove ? o.remove(id) : true;
    }),
  };
  const send = vi.fn((m: { type: 'order-group-saved'; id: string }) => {
    events.push(`send ${m.id}`);
    o.send?.(m);
  });
  const press = vi.fn((s: 'trip', why?: 'while-closed') => {
    events.push(`press ${s}`);
    o.press?.(s, why);
  });
  const reports = createOrderGroupReports({
    holder: () => {
      if (o.holder === 'throws') throw new Error(o.holderError ?? 'no holder');
      return o.holder === 'none' ? undefined : holder;
    },
    send,
    press,
    log: (line) => {
      logs.push(line);
      o.log?.(line);
    },
  });
  return { reports, holder, send, press, events, logs };
}

describe('order-group', () => {
  it('saves a valid ID, then sends saved', async () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`]);
    expect(t.send).toHaveBeenCalledWith({ type: 'order-group-saved', id: ID });
    expect(t.holder.removeGroup).not.toHaveBeenCalled();
  });

  it('saves the group with the exchange index the report names, then sends saved', async () => {
    for (const index of [0, 2, 3, 1000]) {
      const t = setup();
      t.reports.onCoreMessage({ type: 'order-group', id: ID, exchangeIndex: index });
      await settle();
      expect(t.holder.addGroup).toHaveBeenCalledWith(ID, index);
      expect(t.send).toHaveBeenCalledWith({ type: 'order-group-saved', id: ID });
    }
  });

  it('a report with no exchange index, or one that is not a whole number from 0 to 1000, is refused with a fixed line: nothing is saved, sent or removed', async () => {
    for (const exchangeIndex of [undefined, null, '0', -1, 1001, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, {}, [0], true]) {
      const t = setup();
      t.reports.onCoreMessage({ type: 'order-group', id: ID, exchangeIndex, replaces: [OLD] } as never);
      await settle();
      expect(t.holder.addGroup).not.toHaveBeenCalled();
      expect(t.holder.removeGroup).not.toHaveBeenCalled();
      expect(t.send).not.toHaveBeenCalled();
      expect(t.logs).toEqual([LINE.noIndex]);
    }
    const t = setup();
    const { exchangeIndex: _left, ...bare } = { type: 'order-group' as const, id: ID, exchangeIndex: 0 };
    t.reports.onCoreMessage(bare);
    await settle();
    expect(t.holder.addGroup).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.logs).toEqual([LINE.noIndex]);
  });

  it('sends nothing before the add resolves', async () => {
    let release: (v: boolean) => void = () => undefined;
    const t = setup({ add: () => new Promise<boolean>((r) => (release = r)) });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.send).not.toHaveBeenCalled();
    release(true);
    await settle();
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('a saved replace removes the old group only after the add was saved and the answer sent', async () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`, `remove ${OLD}`]);
  });

  it('several replaced groups are all removed, in order, after the save and the answer and never before', async () => {
    let release: (v: boolean) => void = () => undefined;
    const t = setup({ add: () => new Promise<boolean>((r) => (release = r)) });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD, 'grp_old-2', 'grp_old-3'] });
    await settle();
    expect(t.events).toEqual([`add ${ID}`]);
    expect(t.holder.removeGroup).not.toHaveBeenCalled();
    release(true);
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`, `remove ${OLD}`, 'remove grp_old-2', 'remove grp_old-3']);
  });

  it('a bad entry is skipped with one line per message while the others are removed; the new ID and a repeat are not removed', async () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD, 'has space', 5, null, 'grp_old-2', ID, OLD, ''] });
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`, `remove ${OLD}`, 'remove grp_old-2']);
    expect(t.logs).toHaveLength(1);
  });

  it('one failed or rejected removal does not stop the next', async () => {
    const t = setup({
      remove: async (id) => {
        if (id === OLD) return false;
        if (id === 'grp_old-2') throw new Error('x');
        return true;
      },
    });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD, 'grp_old-2', 'grp_old-3'] });
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`, `remove ${OLD}`, 'remove grp_old-2', 'remove grp_old-3']);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.logs).toHaveLength(2);
  });

  it('an empty list removes nothing and logs nothing', async () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [] });
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`]);
    expect(t.logs).toHaveLength(0);
  });

  it('a replace is not removed while the add is still unsaved', async () => {
    let release: (v: boolean) => void = () => undefined;
    const t = setup({ add: () => new Promise<boolean>((r) => (release = r)) });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.holder.removeGroup).not.toHaveBeenCalled();
    release(true);
    await settle();
    expect(t.holder.removeGroup).toHaveBeenCalledWith(OLD);
  });

  it('an add that resolves false sends nothing and removes nothing, and logs a fixed line', async () => {
    const t = setup({ add: async () => false });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.holder.removeGroup).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(1);
  });

  it('an add that rejects sends nothing and removes nothing, and logs a fixed line', async () => {
    const t = setup({
      add: async () => {
        throw new Error(`boom ${ID}`);
      },
    });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.holder.removeGroup).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(1);
  });

  it('an add that throws synchronously is the same as a rejection', async () => {
    const t = setup();
    t.holder.addGroup.mockImplementation(() => {
      throw new Error('sync');
    });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(1);
  });

  it('a removal that fails or rejects still leaves the answer sent, and is logged', async () => {
    for (const remove of [async () => false, async () => Promise.reject(new Error('x'))]) {
      const t = setup({ remove });
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
      await settle();
      expect(t.send).toHaveBeenCalledTimes(1);
      expect(t.logs).toHaveLength(1);
    }
  });

  it('a replace equal to the new ID is not removed', async () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [ID] });
    await settle();
    expect(t.events).toEqual([`add ${ID}`, `send ${ID}`]);
  });

  it('a replaces that is not a list (the old string form included) is ignored, with its line, and the add still goes', async () => {
    for (const replaces of [OLD, 'has space', '', 'x'.repeat(201), 5, null, {}, 'a/b', true]) {
      const t = setup();
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces });
      await settle();
      expect(t.events).toEqual([`add ${ID}`, `send ${ID}`]);
      expect(t.logs).toHaveLength(1);
    }
  });

  it('a bad ID is refused with a fixed line: nothing is saved or sent', async () => {
    for (const id of ['', 'has space', 'x'.repeat(201), 'a/b', 'a\nb', undefined, null, 7, {}, ['a']]) {
      const t = setup();
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id, replaces: [OLD] });
      await settle();
      expect(t.holder.addGroup).not.toHaveBeenCalled();
      expect(t.holder.removeGroup).not.toHaveBeenCalled();
      expect(t.send).not.toHaveBeenCalled();
      expect(t.logs).toHaveLength(1);
    }
  });

  it('accepts IDs at the edges of the form', async () => {
    for (const id of ['a', 'Z_9-x', 'x'.repeat(200)]) {
      const t = setup();
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id });
      await settle();
      expect(t.send).toHaveBeenCalledWith({ type: 'order-group-saved', id });
    }
  });

  it('GROUP_ID is the core order client form', () => {
    expect(GROUP_ID.source).toBe('^[A-Za-z0-9_-]{1,200}$');
  });

  it('with no holder (undefined, or a getter that throws) it logs and sends nothing', async () => {
    for (const holder of ['none', 'throws'] as const) {
      const t = setup({ holder });
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
      await settle();
      expect(t.holder.addGroup).not.toHaveBeenCalled();
      expect(t.send).not.toHaveBeenCalled();
      expect(t.logs).toHaveLength(1);
    }
  });

  it('a holder that arrives later is used for the next report', async () => {
    let holder: { addGroup(id: string, exchangeIndex: number): Promise<boolean>; removeGroup(id: string): Promise<boolean> } | undefined;
    const send = vi.fn();
    const reports = createOrderGroupReports({ holder: () => holder, send, press: vi.fn(), log: vi.fn() });
    reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(send).not.toHaveBeenCalled();
    holder = { addGroup: async () => true, removeGroup: async () => true };
    reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('order-group-tripped', () => {
  it("presses 'trip' with its fixed line, and touches no group", () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group-tripped' });
    expect(t.press).toHaveBeenCalledTimes(1);
    expect(t.press).toHaveBeenCalledWith('trip');
    expect(t.logs).toEqual(['an order group tripped; pressing the kill switch (decision 43)']);
    expect(t.holder.addGroup).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });

  it("a report saying why: 'while-closed' presses with that reason and its own fixed line", () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group-tripped', why: 'while-closed' });
    expect(t.press).toHaveBeenCalledTimes(1);
    expect(t.press).toHaveBeenCalledWith('trip', 'while-closed');
    expect(t.logs).toEqual(['an order group may have tripped while improvedbroccoli was closed; pressing the kill switch (Kenning\'s decision 62)']);
    expect(t.holder.addGroup).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });

  it('any other why is a live trip', () => {
    for (const why of [undefined, null, '', 'while closed', 'While-Closed', 'live', 1, true, {}, ['while-closed']]) {
      const t = setup();
      t.reports.onCoreMessage({ type: 'order-group-tripped', why });
      expect(t.press).toHaveBeenCalledTimes(1);
      expect(t.press).toHaveBeenCalledWith('trip');
      expect(t.logs).toEqual(["an order group tripped; pressing the kill switch (decision 43)"]);
    }
  });

  it('presses at every report (the core repeats it while no press is under way)', () => {
    const t = setup();
    t.reports.onCoreMessage({ type: 'order-group-tripped' });
    t.reports.onCoreMessage({ type: 'order-group-tripped' });
    expect(t.press).toHaveBeenCalledTimes(2);
  });

  it('a throwing press is logged and does not throw', () => {
    const t = setup({
      press: () => {
        throw new Error('press');
      },
    });
    expect(() => t.reports.onCoreMessage({ type: 'order-group-tripped' })).not.toThrow();
    expect(t.logs).toHaveLength(2);
  });
});

describe('failures of the logger, the send and the press', () => {
  it('a throwing logger never makes onCoreMessage throw, and the work still happens', async () => {
    const throwing = (): void => {
      throw new Error('log');
    };
    const t = setup({ log: throwing, add: async () => true });
    expect(() => t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: ['bad id'] })).not.toThrow();
    await settle();
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(() => t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: '' })).not.toThrow();
    expect(() => t.reports.onCoreMessage({ type: 'order-group-tripped' })).not.toThrow();
    expect(t.press).toHaveBeenCalledWith('trip');
    await settle();
  });

  it('a throwing send is logged, and the replaced group is still removed afterwards', async () => {
    const t = setup({
      send: () => {
        throw new Error('send');
      },
    });
    expect(() => t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] })).not.toThrow();
    await settle();
    expect(t.logs).toHaveLength(1);
    expect(t.holder.removeGroup).toHaveBeenCalledWith(OLD);
  });

  it('a malformed message (null, no type) never throws', async () => {
    const t = setup();
    for (const m of [null, undefined, {}, { type: 'other' }]) {
      expect(() => t.reports.onCoreMessage(m as never)).not.toThrow();
    }
    await settle();
    expect(t.press).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });
});

describe('the log lines', () => {
  it('never hold a group ID, whichever path is taken', async () => {
    const SECRET_ID = 'zzSecretGroupIdzz';
    const SECRET_OLD = 'zzSecretOldIdzz';
    const cases: Array<() => ReturnType<typeof setup>> = [
      () => setup({ add: async () => false }),
      () => setup({ add: async () => Promise.reject(new Error(SECRET_ID)) }),
      () => setup({ remove: async () => false }),
      () => setup({ remove: async () => Promise.reject(new Error(SECRET_OLD)) }),
      () => setup({ holder: 'none' }),
      () => setup({ holder: 'throws' }),
      () =>
        setup({
          send: () => {
            throw new Error(SECRET_ID);
          },
        }),
    ];
    for (const make of cases) {
      const t = make();
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: SECRET_ID, replaces: [SECRET_OLD] });
      await settle();
      expect(t.logs.length).toBeGreaterThan(0);
      for (const line of t.logs) {
        expect(line).not.toContain(SECRET_ID);
        expect(line).not.toContain(SECRET_OLD);
      }
    }
    // A refused ID, and a refused replace, are not echoed either.
    const bad = setup();
    bad.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: 'bad id secret' });
    bad.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: ['bad replaces secret'] });
    bad.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: 'bad replaces secret' });
    await settle();
    for (const line of bad.logs) {
      expect(line).not.toContain('secret');
      expect(line).not.toContain(ID);
    }
  });
});

/** The exact lines, so that a change of which path writes a line (or of what a line holds) is seen. */
const LINE = {
  notSaved: 'an order group is not saved (refused or failed); the core repeats its report',
  addFailed: 'an order group could not be saved; the core repeats its report',
  noIndex: 'an order group report with a missing or unusable exchange index was refused; the core repeats its report',
  noHolder: 'an order group report came before the order groups holder was ready; not saved',
  tripped: 'an order group tripped; pressing the kill switch (decision 43)',
  pressThrew: 'the press for an order group that tripped threw',
  lastCatch: 'an order group report could not be handled',
};

describe('which line each failure path writes', () => {
  it('an add that resolves a truthy value that is not true is not saved: nothing is sent or removed, and the not-saved line is written', async () => {
    for (const answer of [1, 'yes', {}, []]) {
      const t = setup({ add: async () => answer as never });
      t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
      await settle();
      expect(t.send).not.toHaveBeenCalled();
      expect(t.holder.removeGroup).not.toHaveBeenCalled();
      expect(t.logs).toEqual([LINE.notSaved]);
    }
  });

  it('an add that resolves false writes the not-saved line and nothing else', async () => {
    const t = setup({ add: async () => false });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.logs).toEqual([LINE.notSaved]);
  });

  it('a rejected add writes the add-failed line and nothing else (not the last catch)', async () => {
    const t = setup({
      add: async () => {
        throw new Error('boom');
      },
    });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.logs).toEqual([LINE.addFailed]);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.holder.removeGroup).not.toHaveBeenCalled();
  });

  it('an add that throws synchronously writes the add-failed line and nothing else', async () => {
    const t = setup();
    t.holder.addGroup.mockImplementation(() => {
      throw new Error('sync');
    });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.logs).toEqual([LINE.addFailed]);
  });

  it('a holder that is undefined writes the no-holder line and nothing else (not the add-failed line)', async () => {
    const t = setup({ holder: 'none' });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.logs).toEqual([LINE.noHolder]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('a holder getter that throws writes the no-holder line and nothing else (not the last catch)', async () => {
    const t = setup({ holder: 'throws' });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID, replaces: [OLD] });
    await settle();
    expect(t.logs).toEqual([LINE.noHolder]);
    expect(t.holder.addGroup).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });

  it('a throwing press writes the trip line and the press-threw line, and not the last catch', () => {
    const t = setup({
      press: () => {
        throw new Error('press');
      },
    });
    expect(() => t.reports.onCoreMessage({ type: 'order-group-tripped' })).not.toThrow();
    expect(t.press).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual([LINE.tripped, LINE.pressThrew]);
  });

  it('a message whose type cannot be read reaches the outer catch, which writes the last-catch line', () => {
    const t = setup();
    const msg = {
      get type(): string {
        throw new Error('type getter');
      },
    };
    expect(() => t.reports.onCoreMessage(msg as never)).not.toThrow();
    expect(t.logs).toEqual([LINE.lastCatch]);
    expect(t.press).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });

  it('a null or undefined message writes the last-catch line', () => {
    for (const m of [null, undefined]) {
      const t = setup();
      expect(() => t.reports.onCoreMessage(m as never)).not.toThrow();
      expect(t.logs).toEqual([LINE.lastCatch]);
    }
  });

  it('a group report whose id or replaces cannot be read makes onGroup reject: the promise is caught and the last-catch line is written', async () => {
    const throwingId = {
      type: 'order-group', exchangeIndex: 0,
      get id(): unknown {
        throw new Error('id getter');
      },
    };
    const throwingReplaces = {
      type: 'order-group', exchangeIndex: 0,
      id: ID,
      get replaces(): unknown {
        throw new Error('replaces getter');
      },
    };
    for (const msg of [throwingId, throwingReplaces]) {
      const t = setup();
      expect(() => t.reports.onCoreMessage(msg as never)).not.toThrow();
      await settle();
      expect(t.logs).toEqual([LINE.lastCatch]);
      expect(t.holder.addGroup).not.toHaveBeenCalled();
      expect(t.send).not.toHaveBeenCalled();
    }
  });

  it('a rejection of onGroup does not stop the next report', async () => {
    const t = setup();
    t.reports.onCoreMessage({
      type: 'order-group', exchangeIndex: 0,
      get id(): unknown {
        throw new Error('id getter');
      },
    } as never);
    await settle();
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.send).toHaveBeenCalledWith({ type: 'order-group-saved', id: ID });
  });
});

describe('no log line holds an error text', () => {
  const SECRET = 'zzSecretErrorTextzz';
  const throwSecret = (): never => {
    throw new Error(SECRET);
  };

  it('a press that throws an error holding a secret: no line holds it', () => {
    const t = setup({ press: throwSecret });
    t.reports.onCoreMessage({ type: 'order-group-tripped' });
    expect(t.logs).toHaveLength(2);
    for (const line of t.logs) expect(line).not.toContain(SECRET);
  });

  it('a holder getter that throws an error holding a secret: no line holds it', async () => {
    const t = setup({ holder: 'throws', holderError: SECRET });
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.logs).toHaveLength(1);
    for (const line of t.logs) expect(line).not.toContain(SECRET);
  });

  it('a message whose type or id getter throws an error holding a secret: no line holds it', async () => {
    const t = setup();
    t.reports.onCoreMessage({
      get type(): string {
        return throwSecret();
      },
    } as never);
    t.reports.onCoreMessage({
      type: 'order-group', exchangeIndex: 0,
      get id(): unknown {
        return throwSecret();
      },
    } as never);
    await settle();
    expect(t.logs).toHaveLength(2);
    for (const line of t.logs) expect(line).not.toContain(SECRET);
  });

  it('a synchronous add that throws an error holding a secret: no line holds it', async () => {
    const t = setup();
    t.holder.addGroup.mockImplementation(throwSecret);
    t.reports.onCoreMessage({ type: 'order-group', exchangeIndex: 0, id: ID });
    await settle();
    expect(t.logs).toHaveLength(1);
    for (const line of t.logs) expect(line).not.toContain(SECRET);
  });
});

/** Source text without its comments (as kill-switch-ipc.test.ts does), for the pins that read main.ts. */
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

describe('main.ts wiring of the order-group reports', () => {
  const stripped = stripComments(readFileSync(new URL('./main.ts', import.meta.url), 'utf8'));

  it('init carries the holder groups, worked out at the fork, empty without a holder, and no latch', () => {
    const init = stripped.match(/init: \{\s*type: 'init',[\s\S]*?\n {8}\},/)?.[0] ?? '';
    expect(init).toContain('groups: groupsHolder?.savedGroups() ?? [],');
    expect(init).toContain('groupIndexes: groupsHolder?.savedGroupIndexes() ?? {},');
    expect(init).not.toContain('groupsHolder?.groups()');
    expect(init).not.toContain('latched');
  });

  it('the module is built once, after createKillSwitch, with the holder looked up at each message, the send, a trip press and main log lines', () => {
    expect(stripped.match(/createOrderGroupReports\(\{/g)).toHaveLength(1);
    const ks = stripped.indexOf('createKillSwitch({');
    const reports = stripped.indexOf('createOrderGroupReports({');
    expect(ks).toBeGreaterThan(-1);
    expect(reports).toBeGreaterThan(ks);
    expect(stripped.indexOf('killSwitch = built;')).toBeLessThan(reports);
    const block = stripped.slice(reports, stripped.indexOf('});', reports));
    expect(block).toContain('holder: () => groupsHolder,');
    expect(block).toContain('send: (m) => supervisor.send(m),');
    expect(block).toContain('press: (s, why) => void killSwitch?.press(s, why),');
    expect(block).toContain('log: (line) => console.log(`[main] ${line}`),');
  });

  it('handleCoreMessage routes both cases to it, and drops (logged) one that comes before it is built', () => {
    const handler = stripped.match(/function handleCoreMessage\([\s\S]*?\n {2}\}\n/)?.[0] ?? '';
    expect(handler).toMatch(/case 'order-group':\s*case 'order-group-tripped':/);
    expect(handler).toContain('if (orderGroupReports) orderGroupReports.onCoreMessage(msg);');
    expect(handler).toMatch(/else console\.log\('\[main\] an order group report came before it could be handled; dropped'\);/);
    expect(stripped).toMatch(/let orderGroupReports: OrderGroupReports \| undefined;/);
    expect(stripped).toContain('orderGroupReports = createOrderGroupReports({');
  });
});
