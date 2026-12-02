/**
 * The perps subaccount section's requests, apart from React (decision 50, 118a): one move at a time, one read at a time, never polled.
 *
 * - `refresh` reads now, unless a read is out or a move is in flight (its own read follows it).
 * - A move goes only if the model takes the amount for that direction and nothing is in flight (no move, no read: a move in's cap check needs
 *   the balance as read). Its result line shows when it answers, and a read follows it. A moved amount clears the field.
 * - `setKeySubaccount` takes the key status's number. Main tells the page a new number before the core has it, so a read can answer none
 *   while the status has one: the controller then reads once more after `CORE_CATCH_UP_MS`, once per number the status brings.
 * - `dispose` drops every answer still to come, and the read still to make.
 */
import type { Timers } from '../data-port';
import type { PerpsSubaccountClient } from './perps-subaccount-client';
import {
  INITIAL_PERPS_SUBACCOUNT_STATE,
  coreBehindKeyStatus,
  moveAmount,
  moveResultText,
  type PerpsMoveDirection,
  type PerpsSubaccountState,
} from './perps-subaccount-model';

/** The wait before the one read again, when the core hasn't taken the key status's number yet. */
export const CORE_CATCH_UP_MS = 1_000;

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface PerpsSubaccountController {
  /** Reads now, unless a read is out. */
  refresh(): void;
  setAmount(text: string): void;
  /** The key status's subaccount number (undefined while it has none). */
  setKeySubaccount(subaccount: number | undefined): void;
  /** Sends the move, if the amount is good for it and nothing is in flight. */
  move(direction: PerpsMoveDirection): void;
  dispose(): void;
}

export function createPerpsSubaccountController(
  client: PerpsSubaccountClient,
  onChange: (state: PerpsSubaccountState) => void,
  timers: Timers = realTimers,
): PerpsSubaccountController {
  let state: PerpsSubaccountState = INITIAL_PERPS_SUBACCOUNT_STATE;
  let disposed = false;
  /** The one read again is still to come for the key status's number. */
  let catchUpArmed = false;
  let catchUpTimer: unknown = null;

  const set = (next: Partial<PerpsSubaccountState>): void => {
    if (disposed) return;
    state = { ...state, ...next };
    onChange(state);
  };

  const clearCatchUp = (): void => {
    if (catchUpTimer === null) return;
    timers.clearTimeout(catchUpTimer);
    catchUpTimer = null;
  };

  const refresh = (): void => {
    // While a move is in flight its own read follows it.
    if (disposed || state.reading || state.moving !== null) return;
    clearCatchUp();
    set({ reading: true });
    void client.read().then((read) => {
      set({ read, reading: false });
      if (disposed || !catchUpArmed || !coreBehindKeyStatus(state)) return;
      catchUpArmed = false;
      catchUpTimer = timers.setTimeout(() => {
        catchUpTimer = null;
        refresh();
      }, CORE_CATCH_UP_MS);
    });
  };

  return {
    refresh,
    setAmount(text) {
      set({ amountText: text });
    },
    setKeySubaccount(subaccount) {
      const next = subaccount ?? null;
      if (disposed || next === state.keySubaccount) return;
      catchUpArmed = next !== null;
      if (next === null) clearCatchUp();
      set({ keySubaccount: next });
    },
    move(direction) {
      if (disposed || state.moving !== null || state.reading) return;
      const amount = moveAmount(state.amountText, direction, state.read?.view ?? null);
      if (!amount.ok) return;
      set({ moving: direction, result: null });
      void client.transfer(direction, amount.cents).then((result) => {
        const line = moveResultText(direction, amount.cents, result);
        set({ moving: null, result: line, ...(result.kind === 'moved' ? { amountText: '' } : {}) });
        refresh();
      });
    },
    dispose() {
      disposed = true;
      clearCatchUp();
    },
  };
}
