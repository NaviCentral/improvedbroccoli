/**
 * Which audit row each change of the trading lock and of the kill switch makes in main (step 9c-iii, KaDesk's decision 43 point 6).
 *
 * The rows: `lock` / `locked` and `unlock` / `unlocked` when the trading lock changes; `unlock` / `refused` with code `not-unlocked` when an
 * unlock ended still locked; `latch` / `latched` (code `tripped` when a trip made it) and `rearm` / `rearmed` when the kill switch changes.
 *
 * The owner's production-orders setting has its own rows below (same kinds, with codes `production-orders` and `production-orders-not-on`), made by its holder.
 *
 * The state loaded at start is not a row; only changes after it are. A press that changes nothing (a lock while locked, a trip while
 * latched) leaves no row, because the state it looks at has not changed. Nothing here throws: a failing `add` is swallowed.
 */

export type AuditRowFromMain = { kind: 'lock' | 'unlock' | 'latch' | 'rearm'; outcome: string; code?: string };

export interface LockAudit {
  /** The lock as loaded at start: not a row; from now on changes are. */
  loaded(locked: boolean): void;
  /** The holder's state after a change: a row when `locked` changed since the last look, once loaded. */
  onState(locked: boolean): void;
  /** An unlock that ended still locked: `unlock` / `refused` / `not-unlocked` (a failed save, or a later click that overtook it). */
  unlockRefused(): void;
}

function safeAdd(add: (row: AuditRowFromMain) => void, row: AuditRowFromMain): void {
  try {
    add(row);
  } catch {
    /* a failing audit log must not stop the change it records */
  }
}

export function createLockAudit(add: (row: AuditRowFromMain) => void, initialLocked: boolean): LockAudit {
  let was = initialLocked;
  let audited = false;
  return {
    loaded(locked) {
      was = locked;
      audited = true;
    },
    onState(locked) {
      if (locked === was) return;
      was = locked;
      if (audited) safeAdd(add, locked ? { kind: 'lock', outcome: 'locked' } : { kind: 'unlock', outcome: 'unlocked' });
    },
    unlockRefused() {
      safeAdd(add, { kind: 'unlock', outcome: 'refused', code: 'not-unlocked' });
    },
  };
}

/**
 * The owner's production-orders setting (step 11b, KaDesk's decision 51 point 3): the holder says when it changed and when a turn-on ended still off (it knows
 * the was-on and the loaded-at-start cases, which are not rows), and this passes on only the three fixed rows, which reuse the lock's kinds (the ledger's
 * table checks its kinds): `unlock` / `unlocked` with code `production-orders` when it was turned on, `lock` / `locked` with the same code when it was
 * turned off, and `unlock` / `refused` with code `production-orders-not-on` when a turn-on ended still off. Any other row is dropped, so no word
 * the holder was not meant to say reaches the log; the row's fields are rebuilt here, never passed through. Never throws.
 */
export function createProductionOrdersAudit(add: (row: AuditRowFromMain) => void): (row: { kind?: unknown; outcome?: unknown; code?: unknown }) => void {
  return (row) => {
    try {
      if (row.kind === 'unlock' && row.outcome === 'unlocked' && row.code === 'production-orders') safeAdd(add, { kind: 'unlock', outcome: 'unlocked', code: 'production-orders' });
      else if (row.kind === 'lock' && row.outcome === 'locked' && row.code === 'production-orders') safeAdd(add, { kind: 'lock', outcome: 'locked', code: 'production-orders' });
      else if (row.kind === 'unlock' && row.outcome === 'refused' && row.code === 'production-orders-not-on') safeAdd(add, { kind: 'unlock', outcome: 'refused', code: 'production-orders-not-on' });
    } catch {
      /* a row that can't be read is dropped */
    }
  };
}

export interface LatchAudit {
  /** The kill switch's state after a change: `latch` / `latched` (with `code: 'tripped'` when `tripped === true`) when it became latched, `rearm` / `rearmed` when it became unlatched. */
  onState(state: { latched: boolean; tripped?: boolean }): void;
}

export function createLatchAudit(add: (row: AuditRowFromMain) => void, initialLatched: boolean): LatchAudit {
  let was = initialLatched;
  return {
    onState(state) {
      if (state.latched === was) return;
      was = state.latched;
      safeAdd(add, state.latched ? { kind: 'latch', outcome: 'latched', ...(state.tripped === true ? { code: 'tripped' } : {}) } : { kind: 'rearm', outcome: 'rearmed' });
    },
  };
}
