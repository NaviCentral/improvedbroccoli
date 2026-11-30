import { describe, expect, it } from 'vitest';
import { createLatchAudit, createLockAudit, createProductionOrdersAudit, type AuditRowFromMain } from './main-audit';

const collect = (): { rows: AuditRowFromMain[]; add: (r: AuditRowFromMain) => void } => {
  const rows: AuditRowFromMain[] = [];
  return { rows, add: (r) => void rows.push(r) };
};

describe('createLockAudit', () => {
  it('makes no row for the state loaded at start', () => {
    const { rows, add } = collect();
    const a = createLockAudit(add, true);
    a.loaded(false);
    expect(rows).toEqual([]);
    a.onState(false); // same as the loaded state
    expect(rows).toEqual([]);
  });

  it('makes a row for each change after the load, and only for a change', () => {
    const { rows, add } = collect();
    const a = createLockAudit(add, true);
    a.loaded(true);
    a.onState(true); // a lock while locked
    expect(rows).toEqual([]);
    a.onState(false);
    a.onState(false);
    a.onState(true);
    a.onState(true);
    expect(rows).toEqual([
      { kind: 'unlock', outcome: 'unlocked' },
      { kind: 'lock', outcome: 'locked' },
    ]);
  });

  it('makes no row for a change before loaded, and takes it as the state to compare with', () => {
    const { rows, add } = collect();
    const a = createLockAudit(add, true);
    a.onState(false); // during the load
    expect(rows).toEqual([]);
    a.loaded(false);
    a.onState(false);
    expect(rows).toEqual([]);
    a.onState(true);
    expect(rows).toEqual([{ kind: 'lock', outcome: 'locked' }]);
  });

  it('makes the refused unlock row with the code not-unlocked', () => {
    const { rows, add } = collect();
    const a = createLockAudit(add, true);
    a.loaded(true);
    a.unlockRefused();
    expect(rows).toEqual([{ kind: 'unlock', outcome: 'refused', code: 'not-unlocked' }]);
  });

  it('swallows an add that throws, and keeps tracking the state', () => {
    const rows: AuditRowFromMain[] = [];
    let fail = true;
    const a = createLockAudit((r) => {
      if (fail) throw new Error('boom');
      rows.push(r);
    }, false);
    a.loaded(false);
    expect(() => a.onState(true)).not.toThrow();
    expect(() => a.unlockRefused()).not.toThrow();
    fail = false;
    a.onState(true); // already seen as locked: no row
    a.onState(false);
    expect(rows).toEqual([{ kind: 'unlock', outcome: 'unlocked' }]);
  });
});

describe('createProductionOrdersAudit', () => {
  it('passes on the three fixed rows, rebuilt with exactly those fields', () => {
    const { rows, add } = collect();
    const audit = createProductionOrdersAudit(add);
    audit({ kind: 'unlock', outcome: 'unlocked', code: 'production-orders' });
    audit({ kind: 'lock', outcome: 'locked', code: 'production-orders' });
    audit({ kind: 'unlock', outcome: 'refused', code: 'production-orders-not-on' });
    expect(rows).toEqual([
      { kind: 'unlock', outcome: 'unlocked', code: 'production-orders' },
      { kind: 'lock', outcome: 'locked', code: 'production-orders' },
      { kind: 'unlock', outcome: 'refused', code: 'production-orders-not-on' },
    ]);
  });

  it('keeps no field of the holder\'s row beyond the three, so no other word can reach the log', () => {
    const { rows, add } = collect();
    const audit = createProductionOrdersAudit(add);
    audit({ kind: 'unlock', outcome: 'unlocked', code: 'production-orders', ticker: 'KXTEST-1', price: 40 } as never);
    audit({ kind: 'lock', outcome: 'locked', code: 'production-orders', ticker: 'KXTEST-1', price: 40 } as never);
    audit({ kind: 'unlock', outcome: 'refused', code: 'production-orders-not-on', ticker: 'KXTEST-1', price: 40 } as never);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['code', 'kind', 'outcome']);
  });

  it.each([
    [{ kind: 'unlock', outcome: 'unlocked' }],
    [{ kind: 'unlock', outcome: 'unlocked', code: 'not-unlocked' }],
    [{ kind: 'lock', outcome: 'locked' }],
    [{ kind: 'lock', outcome: 'unlocked', code: 'production-orders' }],
    [{ kind: 'unlock', outcome: 'locked', code: 'production-orders' }],
    [{ kind: 'unlock', outcome: 'refused', code: 'production-orders' }],
    [{ kind: 'unlock', outcome: 'refused', code: 'not-unlocked' }],
    [{ kind: 'lock', outcome: 'refused', code: 'production-orders-not-on' }],
    [{ kind: 'latch', outcome: 'latched', code: 'production-orders' }],
    [{ kind: 'rearm', outcome: 'rearmed', code: 'production-orders' }],
    [{ kind: 'unlock', outcome: 'unlocked', code: 'production-orders-not-on' }],
    [{}],
  ])('drops any other row (%j)', (row) => {
    const { rows, add } = collect();
    createProductionOrdersAudit(add)(row);
    expect(rows).toEqual([]);
  });

  it('swallows an add that throws, and a row that cannot be read', () => {
    const audit = createProductionOrdersAudit(() => {
      throw new Error('boom');
    });
    expect(() => audit({ kind: 'lock', outcome: 'locked', code: 'production-orders' })).not.toThrow();
    const { rows, add } = collect();
    const unreadable = createProductionOrdersAudit(add);
    const hostile = {
      get kind(): never {
        throw new Error('no kind');
      },
    };
    expect(() => unreadable(hostile)).not.toThrow();
    expect(rows).toEqual([]);
  });
});

describe('createLatchAudit', () => {
  it('makes a latch row when it became latched, and a rearm row when it became unlatched', () => {
    const { rows, add } = collect();
    const a = createLatchAudit(add, false);
    a.onState({ latched: true });
    a.onState({ latched: false });
    expect(rows).toEqual([
      { kind: 'latch', outcome: 'latched' },
      { kind: 'rearm', outcome: 'rearmed' },
    ]);
  });

  it('makes no row for the first state when it equals the initial one', () => {
    const { rows, add } = collect();
    const a = createLatchAudit(add, true);
    a.onState({ latched: true });
    expect(rows).toEqual([]);
  });

  it('adds the code tripped only when tripped is true', () => {
    const { rows, add } = collect();
    const a = createLatchAudit(add, false);
    a.onState({ latched: true, tripped: true });
    a.onState({ latched: false, tripped: true }); // a rearm never carries the code
    a.onState({ latched: true, tripped: false });
    expect(rows).toEqual([
      { kind: 'latch', outcome: 'latched', code: 'tripped' },
      { kind: 'rearm', outcome: 'rearmed' },
      { kind: 'latch', outcome: 'latched' },
    ]);
  });

  it('makes no row for a state that does not change latched (tripped added later, a trip while latched)', () => {
    const { rows, add } = collect();
    const a = createLatchAudit(add, false);
    a.onState({ latched: true });
    a.onState({ latched: true, tripped: true });
    a.onState({ latched: true });
    expect(rows).toEqual([{ kind: 'latch', outcome: 'latched' }]);
  });

  it('swallows an add that throws, and keeps tracking the state', () => {
    const rows: AuditRowFromMain[] = [];
    let fail = true;
    const a = createLatchAudit((r) => {
      if (fail) throw new Error('boom');
      rows.push(r);
    }, false);
    expect(() => a.onState({ latched: true })).not.toThrow();
    fail = false;
    a.onState({ latched: true }); // already seen as latched
    a.onState({ latched: false });
    expect(rows).toEqual([{ kind: 'rearm', outcome: 'rearmed' }]);
  });
});
