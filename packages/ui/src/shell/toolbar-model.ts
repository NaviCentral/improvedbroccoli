/** The toolbar's words: what its summary says (docs/screen.md, rule 6). Pure, so a test can read them. */
import { pnlText } from '../event-tab/tab-pnl';

const NONE = '—';

/** The open orders the toolbar counts: improvedbroccoli's own plus those placed elsewhere (the core's count, which may be more than it listed); null when the orders aren't read. */
export function openOrders(orders: readonly unknown[] | null | undefined, elsewhereCount: unknown): number | null {
  if (!Array.isArray(orders)) return null;
  return orders.length + (typeof elsewhereCount === 'number' && Number.isSafeInteger(elsewhereCount) && elsewhereCount > 0 ? elsewhereCount : 0);
}

/** "orders 3": '—' while the account view doesn't hold the orders (not read yet). */
export function summaryWords(orders: number | null): string {
  return `orders ${orders === null ? NONE : orders}`;
}

/**
 * An event's title shortened for a tab's label: no trailing "?", no year after a date, and the daily-temperature titles shortest:
 * "Highest temperature in New York City on Nov 25, 2026?" is "High temp New York City, Nov 25". Any other title only loses the "?" and the year.
 * The tab clips what is still too long with an ellipsis; "" when the title isn't known.
 */
export function eventWords(title: string | null | undefined): string {
  const t = (title ?? '').trim().replace(/\?+$/, '').replace(/\b([A-Z][a-z]{2,8}\.? \d{1,2}),? 20\d\d\b/g, '$1').trim();
  const m = /^(highest|lowest) temperature in (.+?) on (.+)$/i.exec(t);
  return m ? `${m[1]?.toLowerCase() === 'highest' ? 'High' : 'Low'} temp ${m[2]}, ${m[3]}` : t;
}

/** An event's name in the search list: its title shortened as the tab strip shortens it, or its ticker when the catalog has no title for it. */
export function eventRowWords(title: string | null | undefined, eventTicker: string): string {
  return eventWords(title) || eventTicker;
}

/** A tab's position, as its label shows it: "+2" for 2 YES, "−1" for 1 NO, "YES 2 · NO 2" when both are held (never netted); nothing when flat or not known. */
export function contractsWords(yes: number | null, no: number | null): string {
  const y = yes !== null && yes > 0;
  const n = no !== null && no > 0;
  if (y && n) return `YES ${yes} · NO ${no}`;
  if (y) return `+${yes}`;
  if (n) return `−${no}`;
  return '';
}

/** A tab's P&L, as its label shows it ("+$1.30", "−$0.40": a gain rounded down, a loss up, as the tab's `pnlText`); nothing when not known. */
export function pnlWords(pnlMicro: number | null): string {
  return pnlMicro === null ? '' : pnlText(pnlMicro);
}
