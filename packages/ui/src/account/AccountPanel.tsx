/**
 * The account-wide orders and positions panel (step 14; a guarded path: its Cancel is on the money path).
 *
 * It shows, in the trading account: improvedbroccoli's open orders in every market (each with Cancel), the orders placed elsewhere (read-only),
 * every position (each with Open, which makes the ticker box watch that market), and the orders improvedbroccoli had that ended today. The window
 * shows only what the core sent: every text comes from `account-model`, and Cancel's result words from the ticket's `cancelText` (through
 * `account-cancels`, which holds the Cancel logic). The panel keeps no money arithmetic of its own. Nothing here logs.
 *
 * On the page it is also "This event": `eventMarkets` cuts it to one event's markets, `compact` drops the account-wide lines (the funding
 * and the read time), and `tabId` makes it tell the tab registry whether the event holds a resting order or an order whose outcome is
 * unknown (stakes that stop the tab being replaced). The account state then comes from the one shared subscription.
 *
 * On the Account tab (not compact) it leads with the figures (Kalshi's cash and portfolio value, with the read's age), names each market in
 * words (the ticker stays in the element's title), and shows the positions as a table with the bid, value and P&L (`position-marks`: the
 * event tab's marking, "—" unless the feed is live). Cancel is as it was: the same order key, the same button, the same conditions.
 *
 * "This event" shows the same positions table, cut to the event, with a total row for the event (the owner's ask, 2026-11-25): the
 * lines' own figures summed (`positionTotals`), valued from the event tab's own quotes and named by its markets' labels (`marks`).
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { AccountView } from '@improvedbroccoli/protocol';
import type { AccountStateEvent } from '../request-client';
import type { AccountClient } from './account-client';
import { cancelAllowed, createAccountCancels, listedOrders, NO_CANCELS, type CancelNote, type CancelsSnapshot } from './account-cancels';
import { reportStake } from '../shell/tab-registry';
import { accountModel, accountStakes, ageText, type AccountModel, type Section } from './account-model';
import { MAX_LIVE_POSITIONS, useAccountExtras, type ExtrasSource } from './account-extras';
import { ifWinsText, ifWinsTotal, NO_MARK, positionMarks, positionTotals, type BidQuote } from './position-marks';
import { StatusWord, SideWords, Signed } from '../theme/semantic';

const small: CSSProperties = { fontSize: 12, color: 'var(--improvedbroccoli-text-secondary)' };
const heading: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-heading)' };
const valueColor: CSSProperties = { color: 'var(--improvedbroccoli-text-value)' };
const buttonStyle: CSSProperties = { padding: '2px 8px', fontSize: 12 };
const listStyle: CSSProperties = { margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 2 };
const rowStyle: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 14 };

/** The held state: the last view heard, and whether the core's state is available now (an `unavailable` or `reset` greys the last one). */
export interface HeldAccount {
  view: AccountView | undefined;
  available: boolean;
}

/** The held state after an event: a state is available, anything else greys what was last heard. */
export function heldAfter(held: HeldAccount, e: AccountStateEvent): HeldAccount {
  return e.kind === 'state' ? { view: e.state, available: true } : { ...held, available: false };
}

/**
 * Cancel is offered while the state is available and, for that order, none is in flight, none is held after a result (until a newer view
 * no longer lists the order or shows it in another state), and the core has not already asked Kalshi to cancel it (`cancel-asked`).
 */
export function cancelOffered(
  available: boolean,
  cancels: Pick<CancelsSnapshot, 'cancelling' | 'held'>,
  order: { key: string; state: string },
): boolean {
  return available && cancelAllowed(cancels, order);
}

function Note({ note, onDismiss }: { note: CancelNote; onDismiss: (orderKey: string) => void }): ReactNode {
  return (
    <div role="status" aria-live="polite" style={{ fontSize: 14, color: 'var(--improvedbroccoli-warning)', display: 'flex', gap: 8, alignItems: 'center', flexBasis: '100%' }}>
      <span>{note.text}</span>
      {note.failed ? (
        <button type="button" aria-label={`Dismiss: ${note.text}`} onClick={() => onDismiss(note.orderKey)} style={buttonStyle}>
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

function Group<T>({ section, children }: { section: Section<T>; children?: ReactNode }) {
  return (
    <div role="group" aria-label={section.title} style={{ display: 'grid', gap: 4 }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--improvedbroccoli-text-heading)' }}>{section.title}</div>
      {section.note !== null ? <div style={small}>{section.note}</div> : null}
      {children}
    </div>
  );
}

export interface AccountActions {
  onCancel(orderKey: string): void;
  onDismiss(orderKey: string): void;
  /** Opens a position's market; without it a position has no Open button. */
  onOpen?(ticker: string): void;
}

export interface AccountPanelViewProps {
  model: AccountModel;
  /** The core's account state is available now (false greys the last view and its buttons). */
  available: boolean;
  /** The Cancels' own state: in flight, held after a result, and one note per order. */
  cancels: CancelsSnapshot;
  actions: AccountActions;
  /** The page's "This event": a heading of its own, and no funding or read-time line (they are the account's, not the event's). */
  compact?: boolean;
  /** Markets' names in words by ticker (the Account tab's); a market without one shows its ticker. */
  names?: ReadonlyMap<string, string>;
  /** The live quotes that value the positions, by ticker; with `live` false (or no quote) the value and P&L read "—". */
  quotes?: ReadonlyMap<string, BidQuote>;
  live?: boolean;
  /** The page's clock (Unix ms), for the balance's age. */
  now?: number;
}

const thStyle: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-secondary)', fontWeight: 400, textAlign: 'left', padding: '2px 8px 2px 0' };
const numStyle: CSSProperties = { ...valueColor, textAlign: 'right', fontVariantNumeric: 'tabular-nums', padding: '3px 8px 3px 0', whiteSpace: 'nowrap' };
const cellStyle: CSSProperties = { ...valueColor, padding: '3px 8px 3px 0' };

function Figure({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <div style={heading}>{label}</div>
      <div style={{ fontSize: 28, fontVariantNumeric: 'tabular-nums', ...valueColor }}>{text}</div>
    </div>
  );
}

/** What the panel shows, from what it holds: no state, no timers, so it renders on its own. */
export function AccountPanelView({ model, available, cancels, actions, compact = false, names, quotes, live = false, now }: AccountPanelViewProps) {
  const greyed = !available;
  /** The market in words when its name is known, else as the core gave it (the ticker); the ticker is the element's title. */
  const nameOf = (market: string): string => names?.get(market) ?? market;
  const titleOf = (market: string): string | undefined => (market === 'unknown market' ? undefined : market);
  /** The live quote a position is valued at, or undefined ("—") while not live. */
  const quoteOf = (ticker: string | null): BidQuote | undefined => (live && ticker !== null ? quotes?.get(ticker) : undefined);
  const age = now === undefined ? null : ageText(model.balance.readAtMs, now);
  const noteOf = new Map(cancels.notes.map((n) => [n.orderKey, n]));
  const listed = new Set(model.orders.rows.map((o) => o.key));
  // A note whose order's row is not on screen (gone, or not readable now) is listed under improvedbroccoli's orders.
  const loose = cancels.notes.filter((n) => !listed.has(n.orderKey));
  return (
    <section aria-label={compact ? 'This event' : 'Account: orders and positions'} data-testid="account" style={{ display: 'grid', gap: 8 }}>
      <div style={heading}>{compact ? 'This event' : 'Account: orders and positions'}</div>
      {!compact ? (
        <div data-testid="balance" style={{ display: 'flex', gap: 32, alignItems: 'flex-end', flexWrap: 'wrap', opacity: greyed ? 0.45 : 1 }}>
          <Figure label="Cash" text={model.balance.cash} />
          <Figure label="Portfolio value" text={model.balance.portfolio} />
          {age !== null ? <span style={small}>{age}</span> : null}
        </div>
      ) : null}
      {model.funding !== null && !compact ? (
        <div data-testid="funding" style={{ fontSize: 14, opacity: greyed ? 0.45 : 1 }}>
          {model.funding}
        </div>
      ) : null}
      {greyed ? (
        <div role="status" style={{ fontSize: 14, color: 'var(--improvedbroccoli-warning)' }}>
          the account’s state is not available
        </div>
      ) : null}
      {!model.known ? (
        greyed ? null : <div style={small}>Reading the account…</div>
      ) : (
        <div style={{ display: 'grid', gap: 10, opacity: greyed ? 0.45 : 1 }}>
          {model.asOf !== null && !compact ? <div style={small}>{model.asOf}</div> : null}

          <Group section={model.orders}>
            {model.orders.rows.length > 0 ? (
              <ul aria-label={model.orders.title} style={listStyle}>
                {model.orders.rows.map((o) => {
                  const note = noteOf.get(o.key);
                  return (
                    <li key={o.key} style={rowStyle}>
                      <span title={titleOf(o.market)} style={valueColor}>{nameOf(o.market)}</span>
                      <span style={valueColor}><SideWords text={o.order} /></span>
                      <span style={small}><StatusWord word={o.state} /></span>
                      <button
                        type="button"
                        aria-label={`Cancel: ${o.market} ${o.order}`}
                        disabled={!cancelOffered(available, cancels, o)}
                        onClick={() => actions.onCancel(o.key)}
                        style={buttonStyle}
                      >
                        {cancels.cancelling.has(o.key) ? 'Cancelling…' : 'Cancel'}
                      </button>
                      {note !== undefined ? <Note note={note} onDismiss={actions.onDismiss} /> : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {loose.length > 0 ? (
              <ul aria-label="Cancel notes" style={listStyle}>
                {loose.map((n) => (
                  <li key={n.orderKey} style={rowStyle}>
                    <Note note={n} onDismiss={actions.onDismiss} />
                  </li>
                ))}
              </ul>
            ) : null}
          </Group>

          <Group section={model.elsewhere}>
            {model.elsewhere.rows.length > 0 ? (
              <ul aria-label={model.elsewhere.title} style={listStyle}>
                {model.elsewhere.rows.map((o, i) => (
                  <li key={i} style={rowStyle}>
                    <span title={titleOf(o.market)} style={valueColor}>{nameOf(o.market)}</span>
                    <span style={valueColor}><SideWords text={o.order} /></span>
                    <span style={small}><StatusWord word={o.state} /></span>
                  </li>
                ))}
              </ul>
            ) : null}
            {model.elsewhere.more !== null ? <div style={{ fontSize: 14 }}>{model.elsewhere.more}</div> : null}
          </Group>

          <Group section={model.positions}>
            {model.positions.rows.length > 0 ? (
              <>
                <table aria-label={model.positions.title} style={{ borderCollapse: 'collapse', fontSize: 14, width: '100%' }}>
                  <thead>
                    <tr>
                      <th scope="col" style={thStyle}>Market</th>
                      <th scope="col" style={thStyle}>Held</th>
                      <th scope="col" style={{ ...thStyle, textAlign: 'right' }}>Cost</th>
                      <th scope="col" style={{ ...thStyle, textAlign: 'right' }}>Bid</th>
                      <th scope="col" style={{ ...thStyle, textAlign: 'right' }}>Value</th>
                      <th scope="col" style={{ ...thStyle, textAlign: 'right' }}>P&amp;L</th>
                      {compact ? (
                        <th scope="col" style={{ ...thStyle, textAlign: 'right' }} title="If this market resolves YES: YES shares pay $1 each, NO shares nothing, less what they cost">
                          If YES
                        </th>
                      ) : null}
                      <th scope="col" style={thStyle} />
                    </tr>
                  </thead>
                  <tbody>
                    {model.positions.rows.map((p, i) => {
                      const marks = positionMarks(p, quoteOf(p.ticker));
                      return (
                        <tr key={`${p.market}-${i}`}>
                          <td style={cellStyle} title={titleOf(p.market)}>{nameOf(p.market)}</td>
                          <td style={cellStyle}><SideWords text={p.position} /></td>
                          <td style={numStyle}>{p.costText ?? NO_MARK}</td>
                          <td style={numStyle}>{marks.bid}</td>
                          <td style={numStyle}>{marks.value}</td>
                          <td style={numStyle}><Signed text={marks.pnl} /></td>
                          {compact ? (
                            <td
                              style={numStyle}
                              data-testid="if-wins"
                              title={`If this market resolves YES, ${p.signed > 0 ? 'these YES shares pay $1 each' : 'these NO shares pay nothing'}, less what they cost.`}
                            >
                              <Signed text={ifWinsText(p)} />
                            </td>
                          ) : null}
                          <td style={cellStyle}>
                            {p.ticker !== null && actions.onOpen !== undefined ? <OpenButton ticker={p.ticker} onOpen={actions.onOpen} /> : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  {compact ? (
                    <tfoot>
                      {(() => {
                        const total = positionTotals(model.positions.rows.map((p) => ({ row: p, quote: quoteOf(p.ticker) })));
                        return (
                          <tr data-testid="event-totals">
                            <th scope="row" style={{ ...thStyle, paddingTop: 6 }}>
                              Total
                            </th>
                            <td style={cellStyle} />
                            <td style={numStyle}>{total.cost}</td>
                            <td style={numStyle} />
                            <td style={numStyle}>{total.value}</td>
                            <td style={numStyle}><Signed text={total.pnl} /></td>
                            <td
                              style={numStyle}
                              data-testid="if-wins-total"
                              title={model.positions.rows.length > 1 ? "Blank: only one market of an event can win, so the rows don't add up." : undefined}
                            >
                              <Signed text={ifWinsTotal(model.positions.rows)} />
                            </td>
                            <td style={cellStyle} />
                          </tr>
                        );
                      })()}
                    </tfoot>
                  ) : null}
                </table>
                {!compact && model.positions.rows.length > MAX_LIVE_POSITIONS ? (
                  <div style={small}>Bid, value and P&amp;L are shown for the first {MAX_LIVE_POSITIONS} positions only.</div>
                ) : null}
              </>
            ) : null}
          </Group>

          <Group section={model.ended}>
            {model.ended.rows.length > 0 ? (
              <ul aria-label={model.ended.title} style={listStyle}>
                {model.ended.rows.map((e, i) => (
                  <li key={i} style={rowStyle}>
                    <span style={{ fontVariantNumeric: 'tabular-nums', ...valueColor }}>{e.time}</span>
                    <span style={valueColor}>{e.market}</span>
                    <span style={valueColor}><SideWords text={e.order} /></span>
                    <span style={small}><StatusWord word={e.how} /></span>
                  </li>
                ))}
              </ul>
            ) : null}
          </Group>
        </div>
      )}
    </section>
  );
}

function OpenButton({ ticker, onOpen }: { ticker: string; onOpen: (ticker: string) => void }) {
  return (
    <button
      type="button"
      aria-label={`Open ${ticker}`}
      onClick={() => onOpen(ticker)}
      style={{ ...buttonStyle, background: 'none', border: 'none', color: 'var(--improvedbroccoli-text-link)', textDecoration: 'underline', cursor: 'pointer' }}
    >
      Open
    </button>
  );
}

export interface AccountPanelProps {
  client: AccountClient;
  /** Makes the ticker box watch this market (on the page: selects it in the tab); without it no position has an Open button. */
  onOpen?: (ticker: string) => void;
  /** Only this event's markets: its orders, positions and today's ended orders. */
  eventMarkets?: string[];
  /** The page's "This event" cut: no funding or read-time line. */
  compact?: boolean;
  /** The tab this is the "This event" of: it reports the event's resting orders and unknown outcomes as the tab's stakes. */
  tabId?: string;
  /** The Account tab's: look up the markets' names and value the positions from the live feed (only while `inView`). */
  watch?: ExtrasSource;
  /**
   * This event's (the owner's ask, 2026-11-25): the event tab's own quotes and its markets' labels, so the positions are valued from the
   * prices the tab already holds (no second subscription), and `live` as the tab's summary has it (the feed and the event live; the
   * account's availability is the panel's own).
   */
  marks?: { quotes: ReadonlyMap<string, BidQuote>; names: ReadonlyMap<string, string>; live: boolean };
}

export interface AccountPanelRuntime {
  /** Sends the Cancel for a listed order while the state is available; false when nothing was sent. */
  cancel(orderKey: string): boolean;
  dismiss(orderKey: string): void;
  /** The panel is gone: the subscription ends, and later results and views are ignored. */
  stop(): void;
}

/**
 * The panel's moving parts without React: follows the client's account state (telling `onHeld`), feeds each view's orders to the Cancels'
 * controller (telling `onCancels` with each change) and sends the Cancels. `stop` ends all of it.
 */
export function startAccountPanel(
  client: AccountClient,
  onHeld: (h: HeldAccount) => void,
  onCancels: (s: CancelsSnapshot) => void,
): AccountPanelRuntime {
  let stopped = false;
  let held: HeldAccount = { view: undefined, available: true };
  const cancels = createAccountCancels((orderKey) => client.cancel(orderKey));
  const offCancels = cancels.subscribe(onCancels);
  const stopState = client.state((e) => {
    if (stopped) return;
    held = heldAfter(held, e);
    if (e.kind === 'state') cancels.observe(listedOrders(accountModel(e.state)));
    onHeld(held);
  });
  return {
    cancel: (orderKey) => !stopped && held.available && cancels.cancel(orderKey),
    dismiss: (orderKey) => cancels.dismiss(orderKey),
    stop() {
      if (stopped) return;
      stopped = true;
      stopState();
      offCancels();
      cancels.dispose();
    },
  };
}

/** The panel: subscribes to the core's account view while it is on screen, and sends the Cancels. */
export function AccountPanel({ client, onOpen, eventMarkets, compact, tabId, watch, marks }: AccountPanelProps) {
  const [held, setHeld] = useState<HeldAccount>({ view: undefined, available: true });
  const [cancels, setCancels] = useState<CancelsSnapshot>(NO_CANCELS);
  const runtime = useRef<AccountPanelRuntime | null>(null);

  useEffect(() => {
    const r = startAccountPanel(client, setHeld, setCancels);
    runtime.current = r;
    return () => {
      r.stop();
      runtime.current = null;
    };
  }, [client]);

  // What the event holds at stake goes to the tab's registry; a part that can't be told now (no view, an unreadable list) keeps its last word.
  const marketsKey = eventMarkets === undefined ? null : eventMarkets.join('\u0000');
  useEffect(() => {
    if (tabId === undefined || marketsKey === null) return;
    const stakes = accountStakes(held.view, marketsKey === '' ? [] : marketsKey.split('\u0000'));
    if (stakes.orders !== undefined) reportStake(tabId, 'orders', stakes.orders);
    if (stakes.unknown !== undefined) reportStake(tabId, 'unknown-order', stakes.unknown);
  }, [tabId, marketsKey, held.view]);

  // The names and bids (the Account tab's): asked for only while it is in view; the clock moves the balance's age.
  const extras = useAccountExtras(held.view, watch);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (compact) return;
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, [compact]);
  // Marked only while the account's state, the feed and the tab are all live (Kenning's decision 46): else "—", never a bid from before.
  const live = held.available && (marks ? marks.live : watch?.feedLive === true && watch.inView);

  const actions: AccountActions = {
    onCancel: (orderKey) => {
      runtime.current?.cancel(orderKey);
    },
    onDismiss: (orderKey) => runtime.current?.dismiss(orderKey),
    onOpen,
  };

  return (
    <AccountPanelView
      model={accountModel(held.view, eventMarkets)}
      available={held.available}
      cancels={cancels}
      actions={actions}
      compact={compact}
      names={marks?.names ?? extras.names}
      quotes={marks?.quotes ?? extras.quotes}
      live={live}
      now={now}
    />
  );
}
