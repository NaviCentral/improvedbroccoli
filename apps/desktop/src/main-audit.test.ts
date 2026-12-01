import { describe, expect, it } from 'vitest';
import { createLatchAudit, createLockAudit, type AuditRowFromMain } from './main-audit';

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
