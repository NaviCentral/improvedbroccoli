import { describe, expect, it } from 'vitest';
import { createLockAudit, createPressAudit, type AuditRowFromMain } from './main-audit';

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

describe("createPressAudit (decision 43's 69a)", () => {
  it("makes one latch / pressed row for the owner's press, with no code", () => {
    const { rows, add } = collect();
    createPressAudit(add).onPress('owner');
    expect(rows).toEqual([{ kind: 'latch', outcome: 'pressed' }]);
    expect(rows[0]).not.toHaveProperty('code');
  });

  it('carries the code trip for a trip seen live, and while-closed for one the start-up check found', () => {
    const { rows, add } = collect();
    const a = createPressAudit(add);
    a.onPress('trip');
    a.onPress('while-closed');
    expect(rows).toEqual([
      { kind: 'latch', outcome: 'pressed', code: 'trip' },
      { kind: 'latch', outcome: 'pressed', code: 'while-closed' },
    ]);
  });

  it('makes a row for every press, a press during a press included, and never a rearm row', () => {
    const { rows, add } = collect();
    const a = createPressAudit(add);
    a.onPress('owner');
    a.onPress('owner');
    a.onPress('trip');
    a.onPress('owner');
    expect(rows).toEqual([
      { kind: 'latch', outcome: 'pressed' },
      { kind: 'latch', outcome: 'pressed' },
      { kind: 'latch', outcome: 'pressed', code: 'trip' },
      { kind: 'latch', outcome: 'pressed' },
    ]);
    expect(rows.some((r) => r.kind === 'rearm')).toBe(false);
  });

  it('swallows an add that throws, and still adds the next press', () => {
    const rows: AuditRowFromMain[] = [];
    let fail = true;
    const a = createPressAudit((r) => {
      if (fail) throw new Error('boom');
      rows.push(r);
    });
    expect(() => a.onPress('trip')).not.toThrow();
    fail = false;
    a.onPress('owner');
    expect(rows).toEqual([{ kind: 'latch', outcome: 'pressed' }]);
  });
});
