/**
 * The account panel's Cancel logic, apart from React (step 14; a guarded path: it sends the Cancel on the money path).
 *
 * It keeps which cancels are in flight, which orders are held after a result, and one note per order key (each naming its market). Rules:
 * - a click on an order that is not listed, is in flight, is held after a result, or is `cancel-asked` sends nothing, so a double click
 *   sends once;
 * - a result (or a rejection, which reads as "not confirmed") becomes that order's own note; a failure's note stays until `dismiss`, even
 *   after the order's row is gone, a success's note goes when the order is no longer listed;
 * - after a `canceled` result the order stays held (Cancel disabled) until a newer view no longer lists it, or lists it in another state than
 *   the one it had at the result; after a failure (not sent, stopped, not confirmed) the hold ends at the first newer view, or at `dismiss`
 *   (the order's state may never change: a failure that left it as it was must not leave Cancel off for good; a not-confirmed order is
 *   `cancel-asked` by then and stays off by its state);
 * - after `dispose` (the panel is gone) later results and views are ignored.
 *
 * A view whose orders list could not be read (`null`) changes nothing: an unreadable list is not an order that is gone. The words of a
 * note come from the ticket's `cancelText`. Nothing here logs.
 */
import type { TicketCancelResult } from '@improvedbroccoli/protocol';
import { cancelText } from '../ticket/ticket-model';
import { NOT_READABLE, type AccountModel, type OrderRow } from './account-model';

/** The one order state in which a second cancel is pointless: the core already asked Kalshi to cancel it. */
export const CANCEL_ASKED = 'cancel-asked';

export interface CancelNote {
  orderKey: string;
  market: string;
  /** "KXTEST-26NOV21-B1: Cancelled." and the like. */
  text: string;
  /** A failure's note stays until dismissed. */
  failed: boolean;
}

export interface CancelsSnapshot {
  /** Order keys with a cancel in flight. */
  cancelling: ReadonlySet<string>;
  /** Order keys held after a result: Cancel stays off for them (see the rules above). */
  held: ReadonlySet<string>;
  /** One note per order key, oldest first. */
  notes: readonly CancelNote[];
}

export const NO_CANCELS: CancelsSnapshot = { cancelling: new Set(), held: new Set(), notes: [] };

/** An order as the controller needs it: the model's row. */
export type ListedOrder = Pick<OrderRow, 'key' | 'market' | 'state'>;

/** The listed orders of a model, or null when the view has none to trust (no view yet, or the orders list could not be read). */
export function listedOrders(model: AccountModel): ListedOrder[] | null {
  if (!model.known || model.orders.note === NOT_READABLE) return null;
  return model.orders.rows;
}

export interface AccountCancels {
  snapshot(): CancelsSnapshot;
  /** Calls the listener with each new snapshot; returns the way to stop. */
  subscribe(listener: (s: CancelsSnapshot) => void): () => void;
  /** Sends the cancel for a listed order; false when nothing was sent. */
  cancel(orderKey: string): boolean;
  /** Takes the order key's note away. */
  dismiss(orderKey: string): void;
  /** A newer view's orders (`null`: not readable, no change). */
  observe(orders: readonly ListedOrder[] | null): void;
  /** The panel is gone: later results and views are ignored. */
  dispose(): void;
}

/** The cancel Cancel is offered for: nothing in flight or held for it, and not already asked of Kalshi. */
export function cancelAllowed(s: Pick<CancelsSnapshot, 'cancelling' | 'held'>, order: Pick<ListedOrder, 'key' | 'state'>): boolean {
  return !s.cancelling.has(order.key) && !s.held.has(order.key) && order.state !== CANCEL_ASKED;
}

export function createAccountCancels(send: (orderKey: string) => Promise<TicketCancelResult>): AccountCancels {
  let disposed = false;
  let latest = new Map<string, ListedOrder>();
  const cancelling = new Set<string>();
  /** Order key -> the state it had at the result, and whether the result was a failure (then the first newer view or a dismiss ends the hold). */
  const held = new Map<string, { state: string; failure: boolean }>();
  const notes = new Map<string, CancelNote>();
  const listeners = new Set<(s: CancelsSnapshot) => void>();
  let current: CancelsSnapshot = NO_CANCELS;

  const emit = (): void => {
    current = { cancelling: new Set(cancelling), held: new Set(held.keys()), notes: [...notes.values()] };
    for (const l of [...listeners]) {
      try {
        l(current);
      } catch {
        // A listener's own failure: nothing to do here.
      }
    }
  };

  const finish = (orderKey: string, market: string, r: TicketCancelResult): void => {
    if (disposed) return;
    cancelling.delete(orderKey);
    notes.delete(orderKey);
    notes.set(orderKey, { orderKey, market, text: `${market}: ${cancelText(r)}`, failed: r.kind !== 'canceled' });
    const now = latest.get(orderKey);
    if (now !== undefined) held.set(orderKey, { state: now.state, failure: r.kind !== 'canceled' });
    else held.delete(orderKey);
    emit();
  };

  return {
    snapshot: () => current,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    cancel(orderKey) {
      if (disposed) return false;
      const order = latest.get(orderKey);
      if (order === undefined || !cancelAllowed({ cancelling, held: new Set(held.keys()) }, order)) return false;
      notes.delete(orderKey);
      held.delete(orderKey);
      cancelling.add(orderKey);
      emit();
      let sent: Promise<TicketCancelResult>;
      try {
        sent = send(orderKey);
      } catch {
        sent = Promise.reject(new Error('cancel not sent'));
      }
      void sent.then(
        (r) => finish(orderKey, order.market, r),
        () => finish(orderKey, order.market, { kind: 'not-confirmed' }),
      );
      return true;
    },

    dismiss(orderKey) {
      if (disposed) return;
      const hadNote = notes.delete(orderKey);
      const released = held.get(orderKey)?.failure === true && held.delete(orderKey);
      if (hadNote || released) emit();
    },

    observe(orders) {
      if (disposed || orders === null) return;
      latest = new Map(orders.map((o) => [o.key, o]));
      let changed = false;
      for (const [key, h] of [...held]) {
        const now = latest.get(key);
        if (h.failure || now === undefined || now.state !== h.state) {
          held.delete(key);
          changed = true;
        }
      }
      for (const [key, note] of [...notes]) {
        if (!note.failed && !latest.has(key) && !cancelling.has(key)) {
          notes.delete(key);
          changed = true;
        }
      }
      if (changed) emit();
    },

    dispose() {
      disposed = true;
      listeners.clear();
      cancelling.clear();
      held.clear();
      notes.clear();
    },
  };
}
