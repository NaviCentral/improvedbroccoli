import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccountView } from '@improvedbroccoli/protocol';
import type { AccountClient } from './account-client';
import type { AccountStateEvent } from '../request-client';
import { AccountPanel, AccountPanelView, heldAfter, startAccountPanel, type AccountActions, type AccountPanelViewProps, type HeldAccount } from './AccountPanel';
import { accountModel } from './account-model';

const T1 = 'KXTEST-26NOV21-B1';
const T2 = 'KXOTHER-26DEC01-T5.5';
const at = (h: number, m: number): number => new Date(2026, 10, 21, h, m).getTime();

const FULL: AccountView = {
  account: 0,
  orders: [
    { orderId: 'k1', ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 200, state: 'resting' },
    { orderId: 'k2', ticker: T2, side: 'no', action: 'sell', price: 6000, count: 100, state: 'resting' },
    { orderId: 'k3', ticker: T2, side: 'yes', action: 'buy', price: 1000, count: 500, state: 'resting' },
  ],
  ordersCount: 6,
  positions: [
    { ticker: T1, position: 300, marketExposure: 1_234_500 },
    { ticker: T2, position: -150, marketExposure: null },
  ],
  readAtMs: at(10, 15),
  balance: { cashMicro: 120_500_000, portfolioMicro: 15_250_000, readAtMs: at(10, 15) },
  perpPositions: [],
  perpOrders: [],
  perpOrdersCount: 0,
  perpEquity: 40_000_000,
};
const PERP = 'KXBTCPERP';

const noActions: AccountActions = { onOpen: () => {} };

function props(over: Partial<AccountPanelViewProps> = {}): AccountPanelViewProps {
  return { model: accountModel(FULL), available: true, actions: noActions, ...over };
}
const html = (over: Partial<AccountPanelViewProps> = {}): string => renderToStaticMarkup(<AccountPanelView {...props(over)} />);

const idleClient: AccountClient = { state: () => () => {} };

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

  it('has the heading and the two sections', () => {
    expect(out).toContain('aria-label="Account: orders and positions"');
    expect(out).toContain('>Account: orders and positions<');
    expect(out).toContain('>Resting orders<');
    expect(out).toContain('>Positions<');
    expect(out).not.toContain('elsewhere');
    expect(out).not.toContain('Ended today');
  });

  it('shows the resting orders with the market, the order and the state, read-only (decision 53), and "N more"', () => {
    expect(out).toContain(`>${T1}<`);
    expect(plain(out)).toContain('>Buy YES 45¢ × 2<');
    expect(plain(out)).toContain('>Sell NO 60¢ × 1<');
    expect(plain(out)).toContain('>Buy YES 10¢ × 5<');
    expect(out).toContain('>resting<');
    expect(out).toContain('>3 more<');
    expect(out).not.toContain('aria-label="Cancel');
    expect(buttonsOf().map((b) => b.text)).toEqual(['Open', 'Open']); // the only buttons: no Cancel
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
    expect(o).not.toContain('No resting orders');
    expect(o).not.toContain('No positions');
  });

  it('says "can’t be read right now" under a null list and the none line under an empty one', () => {
    const o = html({ model: accountModel({ ...FULL, orders: null, ordersCount: null, positions: [] }) });
    expect(o.match(/can’t be read right now/g)).toHaveLength(1);
    expect(o).toContain('No positions.');
    expect(html({ model: accountModel({ ...FULL, orders: [], ordersCount: 0 }) })).toContain('No resting orders.');
  });

  it('greys the view when the account’s state is not available', () => {
    const o = html({ available: false });
    expect(o).toContain('the account’s state is not available');
    expect(o).toContain('opacity:0.45');
  });
});

describe('the figures and the positions table (the Account tab)', () => {
  it('leads with cash, portfolio value and the perps equity, and says how old the read is', () => {
    const out = html({ now: at(10, 15) + 12_000 });
    expect(out.indexOf('data-testid="balance"')).toBeLessThan(out.indexOf('Resting orders'));
    expect(out).toContain('>$120.50<');
    expect(out).toContain('>$15.25<');
    expect(out).toContain('>Perps equity<');
    expect(out).toContain('>$40.00<');
    expect(out).toContain('>read 12 s ago<');
    expect(out).not.toContain('balance-line');
    expect(html({ model: accountModel({ ...FULL, balance: null }) })).toContain('>—<');
  });

  it('names a market in words with its ticker in the title', () => {
    const out = html({ names: new Map([[T1, 'High temp New York City, Nov 25 · 49° to 50°']]) });
    expect(out).toContain(`title="${T1}">High temp New York City, Nov 25 · 49° to 50°<`);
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

  it("shows the side panel's Account section (compact) as the positions table with a total row, without the account figures or a heading of its own", () => {
    const quotes = new Map([[T1, { yesBid: 4400, yesAsk: 4600 }]]);
    const totals = (out: string): string => /<tr data-testid="position-totals">(.*?)<\/tr>/.exec(out)?.[1] ?? '';
    // One position held (T1's), so the total row is that line's own figures.
    const oneHeld = accountModel({ ...FULL, positions: [{ ticker: T1, position: 300, marketExposure: 1_234_500 }] });
    const one = html({ compact: true, model: oneHeld, quotes, live: true });
    expect(one).not.toContain('data-testid="balance"');
    expect(one).toContain('aria-label="Orders and positions"');
    expect(one).not.toContain('>Account: orders and positions<'); // the panel's section heading names it
    expect(one).not.toContain('As of');
    expect(one).toContain('<table aria-label="Positions"');
    expect(totals(one)).toMatch(/\$1\.24.*\$1\.32.*\+\$0\.08/); // cost, value, P&L: the one line's own
    expect(totals(html({ compact: true, quotes, live: true }))).not.toMatch(/\$/); // a line with no cost or no bid: every sum "—"
    expect(html({ quotes, live: true })).not.toContain('position-totals'); // the Account tab has no total row
    // Not live (the account or the feed): the cost alone, never a value marked at an old bid.
    expect(totals(html({ compact: true, model: oneHeld, quotes, live: false }))).toMatch(/^(?!.*\$1\.32).*\$1\.24.*—.*—/);
  });

  it('shows the side panel one balance line at the top, the perps equity "—" on its own when unreadable, and none before the first view', () => {
    const line = (out: string): string => /<div data-testid="balance-line"[^>]*>(.*?)<\/div>/.exec(out)?.[1] ?? '';
    const out = html({ compact: true });
    expect(line(out)).toBe('Cash $120.50 · Portfolio $15.25 · Perps $40.00');
    expect(out.indexOf('balance-line')).toBeLessThan(out.indexOf('Resting orders'));
    expect(line(html({ compact: true, model: accountModel({ ...FULL, perpEquity: null }) }))).toBe('Cash $120.50 · Portfolio $15.25 · Perps —');
    expect(html({ compact: true, model: accountModel(undefined) })).not.toContain('balance-line');
  });
});

describe('the perps positions', () => {
  const withPerp = accountModel({ ...FULL, perpPositions: [{ ticker: PERP, subaccount: 0, position: -5, entryPrice: 9_501_200, unrealizedPnl: 1_209_999 }] });

  it('shows each in a table: the market, short or long, the entry per contract and the P&L in its colour', () => {
    const out = html({ model: withPerp });
    expect(out).toContain('<table aria-label="Perps"');
    const row = /<table aria-label="Perps".*?<tbody>(.*?)<\/tbody>/.exec(out)?.[1] ?? '';
    expect(row).toContain(`>${PERP}<`);
    expect(row).toContain('>Short 0.05<');
    expect(row).toContain('>$9.5012<');
    expect(row).toMatch(/<span class="[^"]+">\+\$1\.20<\/span>/);
    expect(html({ compact: true, model: withPerp })).toContain('<table aria-label="Perps"');
    expect(html()).toContain('No perps positions.');
  });

  it('opens a perps position in its perp tab, and offers no Open without the action', () => {
    const onOpen = vi.fn();
    const onOpenPerp = vi.fn();
    const opens = buttonsOf({ model: withPerp, actions: { onOpen, onOpenPerp } }).filter((b) => b.label === `Open ${PERP}`);
    expect(opens).toHaveLength(1);
    opens[0]?.click();
    expect(onOpenPerp).toHaveBeenCalledWith(PERP);
    expect(onOpen).not.toHaveBeenCalled();
    expect(buttonsOf({ model: withPerp }).filter((b) => b.label === `Open ${PERP}`)).toEqual([]);
  });
});

describe('Open', () => {
  it('calls onOpen with that position’s ticker', () => {
    const onOpen = vi.fn();
    const opens = buttonsOf({ actions: { onOpen } }).filter((b) => b.text === 'Open');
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

/** A client whose state listener the test drives; `stops` counts the state subscription's ends. */
function fakeClient() {
  let listener: ((e: AccountStateEvent) => void) | null = null;
  const stops = { n: 0 };
  const client: AccountClient = {
    state: (l) => {
      listener = l;
      return () => {
        stops.n++;
        listener = null;
      };
    },
  };
  return { client, stops, emit: (e: AccountStateEvent) => listener?.(e), listening: () => listener !== null };
}

describe('the panel’s subscription (what its effect runs)', () => {
  it('follows the state, greying it on unavailable and taking the next view', () => {
    const f = fakeClient();
    const helds: HeldAccount[] = [];
    startAccountPanel(f.client, (h) => helds.push(h));
    f.emit({ kind: 'state', state: FULL });
    expect(helds.at(-1)).toEqual({ view: FULL, available: true });
    f.emit({ kind: 'unavailable', message: 'x' });
    expect(helds.at(-1)).toEqual({ view: FULL, available: false });
    f.emit({ kind: 'state', state: { ...FULL, orders: [] } });
    expect(helds.at(-1)).toEqual({ view: { ...FULL, orders: [] }, available: true });
  });

  it('ends the subscription on stop, once, and ignores later views', () => {
    const f = fakeClient();
    const helds: HeldAccount[] = [];
    const stop = startAccountPanel(f.client, (h) => helds.push(h));
    f.emit({ kind: 'state', state: FULL });
    stop();
    stop();
    expect(f.stops.n).toBe(1);
    expect(f.listening()).toBe(false);
    expect(helds).toHaveLength(1);
  });
});
