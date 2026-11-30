import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccountView } from '@improvedbroccoli/protocol';
import type { AccountClient } from './account-client';
import type { AccountStateEvent } from '../request-client';
import { NO_CANCELS, type CancelNote, type CancelsSnapshot } from './account-cancels';
import {
  AccountPanel,
  AccountPanelView,
  cancelOffered,
  heldAfter,
  startAccountPanel,
  type AccountActions,
  type AccountPanelViewProps,
  type HeldAccount,
} from './AccountPanel';
import { accountModel } from './account-model';

const T1 = 'KXTEST-26NOV21-B1';
const T2 = 'KXOTHER-26DEC01-T5.5';
const at = (h: number, m: number): number => new Date(2026, 10, 21, h, m).getTime();

const FULL: AccountView = {
  account: 0,
  orders: [
    { orderKey: 'k1', ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 200, state: 'resting' },
    { orderKey: 'k2', ticker: T2, side: 'no', action: 'sell', price: 6000, count: 100, state: 'resting' },
  ],
  elsewhere: [{ ticker: T2, side: 'yes', action: 'buy', price: 1000, count: 500, state: 'resting' }],
  elsewhereCount: 4,
  positions: [
    { ticker: T1, position: 300, marketExposure: 1_234_500 },
    { ticker: T2, position: -150, marketExposure: null },
  ],
  ended: [{ ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 100, how: 'canceled-by-improvedbroccoli', endedAtMs: at(9, 30) }],
  readAtMs: at(10, 15),
  balance: { cashMicro: 120_500_000, portfolioMicro: 15_250_000, readAtMs: at(10, 15) },
  funding: null,
  day: null,
};

const noActions: AccountActions = { onCancel: () => {}, onDismiss: () => {}, onOpen: () => {} };
const snap = (over: Partial<CancelsSnapshot> = {}): CancelsSnapshot => ({ ...NO_CANCELS, ...over });
const NOT_CONFIRMED = 'Kalshi did not confirm the cancel: the order may still rest. Look at the orders list.';

function props(over: Partial<AccountPanelViewProps> = {}): AccountPanelViewProps {
  return { model: accountModel(FULL), available: true, cancels: NO_CANCELS, actions: noActions, ...over };
}
const html = (over: Partial<AccountPanelViewProps> = {}): string => renderToStaticMarkup(<AccountPanelView {...props(over)} />);

const never = <T,>(): Promise<T> => new Promise<T>(() => {});
const idleClient: AccountClient = { state: () => () => {}, cancel: () => never() };

/**
 * Expands the view's own function components (they hold no hooks) into plain elements, so a button's `onClick` can be found and called
 * without a DOM: the existing tests render on the server only.
 */
function expand(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expand);
  if (!isValidElement(node)) return node;
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (typeof el.type === 'function') return expand((el.type as (p: unknown) => ReactNode)(el.props));
  return { ...el, props: { ...el.props, children: expand(el.props.children) } } as ReactElement;
}
function buttons(node: ReactNode, out: { label: string; text: string; disabled: boolean; click: () => void }[] = []) {
  if (Array.isArray(node)) {
    node.forEach((n) => buttons(n, out));
    return out;
  }
  if (!isValidElement(node)) return out;
  const p = (node as ReactElement<Record<string, unknown>>).props as { 'aria-label'?: string; children?: ReactNode; disabled?: boolean; onClick?: () => void };
  if (node.type === 'button') {
    out.push({ label: p['aria-label'] ?? '', text: flatText(p.children), disabled: p.disabled === true, click: p.onClick ?? (() => {}) });
  }
  buttons(p.children, out);
  return out;
}
function flatText(n: ReactNode): string {
  if (Array.isArray(n)) return n.map(flatText).join('');
  return typeof n === 'string' || typeof n === 'number' ? String(n) : '';
}
const buttonsOf = (over: Partial<AccountPanelViewProps> = {}) => buttons(expand(AccountPanelView(props(over)) as ReactNode));

describe('the account panel renders each section', () => {
  const out = html();
  /** The sides' words sit in their own coloured spans (the colour scheme); the text read straight through is what these check. */
  const plain = (h: string): string => h.replace(/<span class="[^"]*">([^<]*)<\/span>/g, '$1');

  it('has the heading and the four sections', () => {
    expect(out).toContain('aria-label="Account: orders and positions"');
    expect(out).toContain('>Account: orders and positions<');
    expect(out).toContain('>improvedbroccoli’s orders<');
    expect(out).toContain('>Orders placed elsewhere (cancel them on Kalshi’s site)<');
    expect(out).toContain('>Positions<');
    expect(out).toContain('>Ended today<');
  });

  it('shows improvedbroccoli’s orders with the market, the order, the state and Cancel', () => {
    expect(out).toContain(`>${T1}<`);
    expect(plain(out)).toContain('>Buy YES 45¢ × 2<');
    expect(plain(out)).toContain('>Sell NO 60¢ × 1<');
    expect(out).toContain('>resting<');
    expect(out).toContain('aria-label="Cancel: KXTEST-26NOV21-B1 Buy YES 45¢ × 2"');
  });

  it('shows the elsewhere orders read-only, with "N more"', () => {
    expect(plain(out)).toContain('>Buy YES 10¢ × 5<');
    expect(out).toContain('>3 more<');
    expect(out.match(/>Cancel</g)).toHaveLength(2); // only improvedbroccoli's two
  });

  it('shows positions with the cost basis and an Open for each', () => {
    expect(plain(out)).toContain('>YES 3<');
    expect(plain(out)).toContain('>NO 1.5<');
    expect(out).toContain('>$1.24<');
    expect(out).not.toContain('Cost $0.00');
    expect(out).toContain(`aria-label="Open ${T1}"`);
    expect(out).toContain(`aria-label="Open ${T2}"`);
    expect(out.match(/>Open</g)).toHaveLength(2);
  });

  it('shows the ended order with its local time and how it ended', () => {
    expect(out).toContain('>09:30<');
    expect(out).toContain('>Cancelled by improvedbroccoli<');
  });

  it('shows the read time', () => {
    expect(out).toContain('>As of 10:15<');
  });

  it('shows only one line when no view has arrived: reading, or not available once the state is greyed', () => {
    const model = accountModel(undefined);
    const reading = html({ model });
    expect(reading).toContain('Reading the account…');
    expect(reading).not.toContain('not available');
    const grey = html({ model, available: false });
    expect(grey).toContain('the account’s state is not available');
    expect(grey).not.toContain('Reading the account…');
  });

  it('says it is reading before the first view, never "none"', () => {
    const o = html({ model: accountModel(undefined) });
    expect(o).toContain('Reading the account…');
    expect(o).not.toContain('No open orders');
    expect(o).not.toContain('No positions');
  });

  it('says "can’t be read right now" under a null list and the none line under an empty one', () => {
    const o = html({ model: accountModel({ ...FULL, orders: null, ended: [], positions: null, elsewhere: [], elsewhereCount: 0 }) });
    expect(o.match(/can’t be read right now/g)).toHaveLength(2);
    expect(o).toContain('None ended today.');
    expect(o).toContain('None placed elsewhere.');
  });

  it('shows each Cancel result note on its own order’s row, naming the market', () => {
    const notes: CancelNote[] = [
      { orderKey: 'k2', market: T2, text: `${T2}: ${NOT_CONFIRMED}`, failed: true },
      { orderKey: 'k1', market: T1, text: `${T1}: Cancelled.`, failed: false },
    ];
    const out = html({ cancels: snap({ notes }) });
    expect(out).toContain(`>${T2}: ${NOT_CONFIRMED}<`);
    expect(out).toContain(`>${T1}: Cancelled.<`);
    // Each note sits in its own row's list item: k1's row holds k1's note, k2's row holds k2's.
    const rows = out.split('<li ').filter((r) => r.includes('Cancel:'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(`${T1}: Cancelled.`);
    expect(rows[0]).not.toContain('did not confirm');
    expect(rows[1]).toContain('did not confirm');
    expect(rows[1]).not.toContain('Cancelled.<');
    expect(out).not.toContain('Cancel notes');
    expect(html()).not.toContain('role="status" aria-live="polite"');
  });

  it('offers Dismiss on a failure’s note only', () => {
    const notes: CancelNote[] = [
      { orderKey: 'k1', market: T1, text: `${T1}: Cancelled.`, failed: false },
      { orderKey: 'k2', market: T2, text: `${T2}: ${NOT_CONFIRMED}`, failed: true },
    ];
    const dismisses = buttonsOf({ cancels: snap({ notes }) }).filter((b) => b.text === 'Dismiss');
    expect(dismisses.map((b) => b.label)).toEqual([`Dismiss: ${T2}: ${NOT_CONFIRMED}`]);
  });

  it('keeps a failure’s note under improvedbroccoli’s orders after its row is gone, with Dismiss', () => {
    const onDismiss = vi.fn();
    const gone = { orderKey: 'k9', market: 'KXGONE-26NOV21-B1', text: 'KXGONE-26NOV21-B1: the cancel was not sent: Cancel is off.', failed: true };
    const model = accountModel({ ...FULL, orders: [] });
    const out = html({ model, cancels: snap({ notes: [gone] }) });
    expect(out).toContain('aria-label="Cancel notes"');
    expect(out).toContain('>KXGONE-26NOV21-B1: the cancel was not sent: Cancel is off.<');
    const dismiss = buttonsOf({ model, cancels: snap({ notes: [gone] }), actions: { ...noActions, onDismiss } }).filter((b) => b.text === 'Dismiss');
    expect(dismiss).toHaveLength(1);
    dismiss[0]?.click();
    expect(onDismiss).toHaveBeenCalledWith('k9');
  });
});

describe('the figures and the positions table (the Account tab)', () => {
  it('leads with cash and portfolio value, and says how old the read is', () => {
    const out = html({ now: at(10, 15) + 12_000 });
    expect(out.indexOf('data-testid="balance"')).toBeLessThan(out.indexOf('improvedbroccoli’s orders'));
    expect(out).toContain('>$120.50<');
    expect(out).toContain('>$15.25<');
    expect(out).toContain('>read 12 s ago<');
    expect(html({ model: accountModel({ ...FULL, balance: null }) })).toContain('>—<');
  });

  it('names a market in words with its ticker in the title, and keeps the ticker in Cancel’s label', () => {
    const out = html({ names: new Map([[T1, 'High temp New York City, Nov 25 · 49° to 50°']]) });
    expect(out).toContain(`title="${T1}">High temp New York City, Nov 25 · 49° to 50°<`);
    expect(out).toContain(`aria-label="Cancel: ${T1} Buy YES 45¢ × 2"`);
    expect(out).toContain(`>${T2}<`); // no name known: the ticker
  });

  it('values a position from its live bid only while live, else "—"', () => {
    const quotes = new Map([[T1, { yesBid: 4400, yesAsk: 4600 }]]);
    const live = html({ quotes, live: true });
    expect(live).toContain('>$0.44<'); // the bid
    expect(live).toContain('>$1.32<'); // 3 × 44¢
    expect(live).toContain('>+$0.08<'); // $1.32 less the $1.2345 cost is $0.0855, rounded down
    const grey = html({ quotes, live: false });
    expect(grey).not.toContain('$1.32');
    expect(grey).not.toContain('+$0.08');
  });

  it('shows "This event" as the positions table with a total row, without the account figures (the owner, 2026-11-25)', () => {
    const quotes = new Map([[T1, { yesBid: 4400, yesAsk: 4600 }]]);
    const totals = (out: string): string => /<tr data-testid="event-totals">(.*?)<\/tr>/.exec(out)?.[1] ?? '';
    const one = html({ compact: true, model: accountModel(FULL, [T1]), quotes, live: true });
    expect(one).not.toContain('data-testid="balance"');
    expect(one).toContain('<table aria-label="Positions"');
    expect(totals(one)).toMatch(/\$1\.24.*\$1\.32.*\+\$0\.08/); // cost, value, P&L: the one line's own
    expect(totals(html({ compact: true, quotes, live: true }))).not.toMatch(/\$/); // a line with no cost or no bid: every sum "—"
    expect(html({ quotes, live: true })).not.toContain('event-totals'); // the Account tab has no total row
    // Not live (the account, the feed or the event): the cost alone, never a value marked at an old bid.
    expect(totals(html({ compact: true, model: accountModel(FULL, [T1]), quotes, live: false }))).toMatch(/^(?!.*\$1\.32).*\$1\.24.*—.*—/);
  });
});

describe('the funding line', () => {
  const KEPT: NonNullable<AccountView['funding']> = {
    state: 'kept',
    stopReason: null,
    inFlight: 0,
    stuck: false,
    orderWaiting: false,
    shards: [{ exchangeIndex: 0, availableMicro: 120_500_000, floorMicro: 10_000_000 }],
    movedTodayMicro: 25_000_000,
    dayMaxMicro: 100_000_000,
    notice: null,
  };
  const withFunding = (funding: AccountView['funding']) => html({ model: accountModel({ ...FULL, funding }) });

  it('shows nothing when the core sent no funding status', () => {
    expect(html()).not.toContain('data-testid="funding"');
  });

  it('shows the line above the sections, greyed with the rest when the state is not available', () => {
    const out = withFunding(KEPT);
    expect(out).toContain('data-testid="funding"');
    expect(out).toContain('Funding on: shard 0 $120.50 · moved today $25.00 of $100.00');
    expect(out.indexOf('Funding on')).toBeLessThan(out.indexOf('improvedbroccoli’s orders'));
    expect(html({ available: false, model: accountModel({ ...FULL, funding: KEPT }) })).toContain('opacity:0.45');
  });
});

describe('Cancel', () => {
  it('is enabled for every order when nothing is in flight', () => {
    const cancels = buttonsOf().filter((b) => b.label.startsWith('Cancel:'));
    expect(cancels).toHaveLength(2);
    expect(cancels.every((b) => !b.disabled && b.text === 'Cancel')).toBe(true);
  });

  it('is disabled for the order whose cancel is in flight only, and says so', () => {
    const cancels = buttonsOf({ cancels: snap({ cancelling: new Set(['k1']) }) }).filter((b) => b.label.startsWith('Cancel:'));
    expect(cancels.map((b) => [b.disabled, b.text])).toEqual([
      [true, 'Cancelling…'],
      [false, 'Cancel'],
    ]);
  });

  it('is disabled for every order while the account’s state is not available', () => {
    const o = html({ available: false });
    expect(o).toContain('the account’s state is not available');
    expect(buttonsOf({ available: false }).filter((b) => b.label.startsWith('Cancel:')).every((b) => b.disabled)).toBe(true);
  });

  it('calls onCancel with that order’s key', () => {
    const onCancel = vi.fn();
    const cancels = buttonsOf({ actions: { ...noActions, onCancel } }).filter((b) => b.label.startsWith('Cancel:'));
    cancels[1]?.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith('k2');
  });

  it('stays disabled for an order held after a result, and for one the core already asked Kalshi to cancel', () => {
    const cancels = buttonsOf({ cancels: snap({ held: new Set(['k2']) }) }).filter((b) => b.label.startsWith('Cancel:'));
    expect(cancels.map((b) => [b.disabled, b.text])).toEqual([
      [false, 'Cancel'],
      [true, 'Cancel'],
    ]);
    const asked = accountModel({ ...FULL, orders: [{ orderKey: 'k1', ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 200, state: 'cancel-asked' }] });
    const b = buttonsOf({ model: asked }).filter((x) => x.label.startsWith('Cancel:'));
    expect(b.map((x) => x.disabled)).toEqual([true]);
  });

  it('is offered only while available, not in flight, not held and not cancel-asked', () => {
    const k = { key: 'k', state: 'resting' };
    expect(cancelOffered(true, NO_CANCELS, k)).toBe(true);
    expect(cancelOffered(false, NO_CANCELS, k)).toBe(false);
    expect(cancelOffered(true, snap({ cancelling: new Set(['k']) }), k)).toBe(false);
    expect(cancelOffered(true, snap({ held: new Set(['k']) }), k)).toBe(false);
    expect(cancelOffered(true, snap({ cancelling: new Set(['other']), held: new Set(['other']) }), k)).toBe(true);
    expect(cancelOffered(true, NO_CANCELS, { key: 'k', state: 'cancel-asked' })).toBe(false);
  });
});

describe('Open', () => {
  it('calls onOpen with that position’s ticker', () => {
    const onOpen = vi.fn();
    const opens = buttonsOf({ actions: { ...noActions, onOpen } }).filter((b) => b.text === 'Open');
    expect(opens.map((b) => b.label)).toEqual([`Open ${T1}`, `Open ${T2}`]);
    opens[1]?.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(T2);
  });

  it('stays enabled while the state is greyed: it only watches a market', () => {
    expect(buttonsOf({ available: false }).filter((b) => b.text === 'Open').every((b) => !b.disabled)).toBe(true);
  });

  it('is not offered for a position whose ticker is not one', () => {
    const model = accountModel({ ...FULL, positions: [{ ticker: 'no good', position: 100, marketExposure: null }] });
    expect(buttonsOf({ model }).filter((b) => b.text === 'Open')).toEqual([]);
  });
});

describe('the held state', () => {
  const start: HeldAccount = { view: undefined, available: true };

  it('takes a state and is available', () => {
    expect(heldAfter({ view: undefined, available: false }, { kind: 'state', state: FULL })).toEqual({ view: FULL, available: true });
  });

  it('greys the last view on unavailable or reset, and keeps it', () => {
    const h = heldAfter(start, { kind: 'state', state: FULL });
    expect(heldAfter(h, { kind: 'unavailable', message: 'x' })).toEqual({ view: FULL, available: false });
    expect(heldAfter(h, { kind: 'reset' })).toEqual({ view: FULL, available: false });
  });
});

describe('the panel, first render', () => {
  it('shows the heading and that it is reading, before any state arrives', () => {
    const out = renderToStaticMarkup(<AccountPanel client={idleClient} onOpen={() => {}} />);
    expect(out).toContain('>Account: orders and positions<');
    expect(out).toContain('Reading the account…');
    expect(out).not.toContain('not available');
  });
});

/** A client whose state listener and cancels the test drives; `stops` counts the state subscription's ends. */
function fakeClient() {
  let listener: ((e: AccountStateEvent) => void) | null = null;
  const sent: string[] = [];
  const results: ((r: { kind: 'canceled' } | { kind: 'not-confirmed' }) => void)[] = [];
  const stops = { n: 0 };
  const client: AccountClient = {
    state: (l) => {
      listener = l;
      return () => {
        stops.n++;
        listener = null;
      };
    },
    cancel: (k) => {
      sent.push(k);
      return new Promise((res) => results.push(res));
    },
  };
  return { client, sent, results, stops, emit: (e: AccountStateEvent) => listener?.(e), listening: () => listener !== null };
}
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('the panel’s subscription (what its effect runs)', () => {
  it('follows the state, feeds the orders to the Cancels, and sends a Cancel once', async () => {
    const f = fakeClient();
    const helds: HeldAccount[] = [];
    const snaps: CancelsSnapshot[] = [];
    const rt = startAccountPanel(f.client, (h) => helds.push(h), (s) => snaps.push(s));
    expect(rt.cancel('k1')).toBe(false); // no view yet: nothing is listed
    f.emit({ kind: 'state', state: FULL });
    expect(helds.at(-1)).toEqual({ view: FULL, available: true });
    expect(rt.cancel('k1')).toBe(true);
    expect(rt.cancel('k1')).toBe(false); // a double click
    expect(f.sent).toEqual(['k1']);
    f.results[0]?.({ kind: 'canceled' });
    await flush();
    expect(snaps.at(-1)?.notes).toEqual([{ orderKey: 'k1', market: T1, text: `${T1}: Cancelled.`, failed: false }]);
    expect(snaps.at(-1)?.held.has('k1')).toBe(true);
  });

  it('sends nothing while the state is greyed', () => {
    const f = fakeClient();
    const rt = startAccountPanel(f.client, () => {}, () => {});
    f.emit({ kind: 'state', state: FULL });
    f.emit({ kind: 'unavailable', message: 'x' });
    expect(rt.cancel('k1')).toBe(false);
    expect(f.sent).toEqual([]);
    f.emit({ kind: 'state', state: FULL });
    expect(rt.cancel('k1')).toBe(true);
  });

  it('ends the subscription on stop, once, and ignores later views and Cancel results', async () => {
    const f = fakeClient();
    const helds: HeldAccount[] = [];
    const snaps: CancelsSnapshot[] = [];
    const rt = startAccountPanel(f.client, (h) => helds.push(h), (s) => snaps.push(s));
    f.emit({ kind: 'state', state: FULL });
    expect(rt.cancel('k1')).toBe(true);
    rt.stop();
    rt.stop();
    expect(f.stops.n).toBe(1);
    expect(f.listening()).toBe(false);
    const before = [helds.length, snaps.length];
    f.results[0]?.({ kind: 'not-confirmed' });
    await flush();
    expect([helds.length, snaps.length]).toEqual(before);
    expect(rt.cancel('k2')).toBe(false);
    expect(f.sent).toEqual(['k1']);
  });

  it('keeps a failure’s note across a view without its order, until dismissed', async () => {
    const f = fakeClient();
    const snaps: CancelsSnapshot[] = [];
    const rt = startAccountPanel(f.client, () => {}, (s) => snaps.push(s));
    f.emit({ kind: 'state', state: FULL });
    rt.cancel('k1');
    f.results[0]?.({ kind: 'not-confirmed' });
    await flush();
    f.emit({ kind: 'state', state: { ...FULL, orders: [] } });
    expect(snaps.at(-1)?.notes.map((n) => n.text)).toEqual([`${T1}: ${NOT_CONFIRMED}`]);
    rt.dismiss('k1');
    expect(snaps.at(-1)?.notes).toEqual([]);
  });
});
