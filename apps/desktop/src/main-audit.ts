/**
 * Which audit row each change of the trading lock and each press of the kill switch makes in main (step 9c-iii, KaDesk's decision 43 point 6;
 * decision 43's 69a).
 *
 * The rows: `lock` / `locked` and `unlock` / `unlocked` when the trading lock changes; `unlock` / `refused` with code `not-unlocked` when an
 * unlock ended still locked; `latch` / `pressed` at each press of the kill switch, with the code `trip` for an order group seen to trip and
 * `while-closed` for one the start-up check found, and no code for the owner's press (the button, the tray or the hotkey). The kill switch
 * no longer latches (decision 43), so no `rearm` row is made; the `latch` / `latched` and `rearm` / `rearmed` rows of earlier runs stay
 * readable, with no ledger migration.
 *
 * The trading lock's state loaded at start is not a row; only changes after it are, and a lock while locked leaves no row, because the state
 * it looks at has not changed. Every press is a row, a press during a press included. Nothing here throws: a failing `add` is swallowed.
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

export interface PressAudit {
  /** A press of the kill switch: one `latch` / `pressed` row, with the code `trip` or `while-closed` for a trip, and none for the owner's press. */
  onPress(cause: 'owner' | 'trip' | 'while-closed'): void;
}

export function createPressAudit(add: (row: AuditRowFromMain) => void): PressAudit {
  return {
    onPress(cause) {
      safeAdd(add, cause === 'trip' || cause === 'while-closed' ? { kind: 'latch', outcome: 'pressed', code: cause } : { kind: 'latch', outcome: 'pressed' });
    },
  };
}
