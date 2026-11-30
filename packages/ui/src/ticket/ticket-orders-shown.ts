/**
 * The ticket's own orders at the price and count they rest at (plan step 6, fluffyfiesta's decisions 29 point 1 and 30).
 *
 * The ticket's state lists each of improvedbroccoli's orders at the price and count it was committed at; after a move, Kalshi lists it at its new
 * price, which the account view carries (`AccountOrder`). The window shows an order where it rests, so a moved order is drawn and listed at its
 * new price, and a further move starts from there. Pure: no money is worked out, only which of two readings of the same order is shown.
 */
import { TICKET_MAX_PRICE } from '@improvedbroccoli/protocol';
import type { AccountOrder, TicketOrder } from '@improvedbroccoli/protocol';

/** An account entry's price and count, when they can be shown: a whole YES price from 1 to 9999, and a count that is a positive safe integer. */
function restingOf(entry: unknown): { key: string; price: number; count: number } | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const { orderKey, price, count } = entry as Record<string, unknown>;
  if (typeof orderKey !== 'string' || orderKey === '') return null;
  if (typeof price !== 'number' || !Number.isInteger(price) || price < 1 || price > TICKET_MAX_PRICE) return null;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return null;
  return { key: orderKey, price, count };
}

/**
 * The ticket's own orders as the window shows them: each one the account view also lists (the same key) at the account view's price and count,
 * which are where Kalshi lists it resting (a moved order at its new price); the others as the ticket's state has them. Order and keys unchanged.
 *
 * Fails closed on odd input: only the key matters (an entry for another ticker still counts), but an entry whose price isn't a whole number from
 * 1 to 9999 or whose count isn't a positive safe integer is not used, and neither is any entry of a key the account view lists more than once.
 * An order not used keeps the ticket's own reading.
 */
export function ordersAsResting(orders: readonly TicketOrder[], account: readonly AccountOrder[] | null | undefined): TicketOrder[] {
  const list: readonly unknown[] = Array.isArray(orders) ? orders : [];
  if (!Array.isArray(account) || account.length === 0) return [...list] as TicketOrder[];
  const seen = new Set<string>();
  const twice = new Set<string>();
  const resting = new Map<string, { price: number; count: number }>();
  for (const entry of account as readonly unknown[]) {
    const key = typeof entry === 'object' && entry !== null ? (entry as { orderKey?: unknown }).orderKey : undefined;
    if (typeof key === 'string') {
      if (seen.has(key)) twice.add(key);
      seen.add(key);
    }
    const r = restingOf(entry);
    if (r !== null) resting.set(r.key, { price: r.price, count: r.count });
  }
  return list.map((o) => {
    const key = typeof o === 'object' && o !== null ? (o as { orderKey?: unknown }).orderKey : undefined;
    if (typeof key !== 'string' || twice.has(key)) return o as TicketOrder;
    const r = resting.get(key);
    return r === undefined ? (o as TicketOrder) : { ...(o as TicketOrder), price: r.price, count: r.count };
  });
}
