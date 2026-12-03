/**
 * The account-wide orders and positions panel (step 14), read-only: the window places and cancels nothing (decision 53).
 *
 * It shows, in the trading account: the resting orders in every market (every order is the account's, decision 53) and every position
 * (each with Open, which makes the ticker box watch that market). Below them, the perps account (the chart-first window's step 3b: Kalshi's
 * margin account, every subaccount): each perps position long or short, its entry price per contract and the P&L Kalshi marks it at, each
 * with Open, which opens its perp tab. The window shows only what the core sent: every text comes from `account-model`. The panel keeps no
 * money arithmetic of its own. Nothing here logs.
 *
 * On the page it is also the side panel's Account section (decision 54; the chart-first window's step 3, which replaced the event tab's
 * "This event"): the whole account, `compact` (no figures, no read-time line and no heading of its own: the section's heading names it; one
 * small line of the cash, the portfolio value and the perps equity instead), with the active tab's markets first (`first`, `marketsFirst`),
 * valued as the Account tab's panel is (`watch`). The account state comes from the one shared subscription. A tab's stakes (a resting order
 * among them) are the tab's to report, from the view it holds: this panel is the page's, not a tab's, and unmounts while the side panel is
 * collapsed.
 *
 * On the Account tab (not compact) it leads with the figures (Kalshi's cash and portfolio value, with the balance read's age, and the perps
 * equity), names each market in words (the ticker stays in the element's title), and shows the positions as a table with the bid, value
 * and P&L (`position-marks`: the event tab's marking, "—" unless the feed is live). A perps position's P&L is Kalshi's own mark, as read.
 *
 * Compact, it shows the same positions table with an "If YES" column and a total row (the owner's ask, 2026-11-25, first for the event
 * tab's "This event"): the lines' own figures summed (`positionTotals`).
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type { AccountView } from '@improvedbroccoli/protocol';
import type { AccountStateEvent } from '../request-client';
import type { AccountClient } from './account-client';
import { accountModel, ageText, marketsFirst, type AccountModel, type Section } from './account-model';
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
  /** Opens a position's market; without it a position has no Open button. */
  onOpen?(ticker: string): void;
  /** Opens a perps position's market in its perp tab; without it a perps position has no Open button. */
  onOpenPerp?(ticker: string): void;
}

export interface AccountPanelViewProps {
  model: AccountModel;
  /** The core's account state is available now (false greys the last view). */
  available: boolean;
  actions: AccountActions;
  /** The side panel's Account section: no heading of its own (the section's names it) or read-time line, one balance line; a total row. */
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
export function AccountPanelView({ model, available, actions, compact = false, names, quotes, live = false, now }: AccountPanelViewProps) {
  const greyed = !available;
  /** The market in words when its name is known, else as the core gave it (the ticker); the ticker is the element's title. */
  const nameOf = (market: string): string => names?.get(market) ?? market;
  const titleOf = (market: string): string | undefined => (market === 'unknown market' ? undefined : market);
  /** The live quote a position is valued at, or undefined ("—") while not live. */
  const quoteOf = (ticker: string | null): BidQuote | undefined => (live && ticker !== null ? quotes?.get(ticker) : undefined);
  const age = now === undefined ? null : ageText(model.balance.readAtMs, now);
  return (
    <section aria-label={compact ? 'Orders and positions' : 'Account: orders and positions'} data-testid="account" style={{ display: 'grid', gap: 8 }}>
      {!compact ? <div style={heading}>Account: orders and positions</div> : null}
      {!compact ? (
        <div data-testid="balance" style={{ display: 'flex', gap: 32, alignItems: 'flex-end', flexWrap: 'wrap', opacity: greyed ? 0.45 : 1 }}>
          <Figure label="Cash" text={model.balance.cash} />
          <Figure label="Portfolio value" text={model.balance.portfolio} />
          <Figure label="Perps equity" text={model.balance.perpEquity} />
          {age !== null ? <span style={small}>{age}</span> : null}
        </div>
      ) : null}
      {compact && model.known ? (
        <div data-testid="balance-line" style={{ ...small, fontVariantNumeric: 'tabular-nums', opacity: greyed ? 0.45 : 1 }}>
          {`Cash ${model.balance.cash} · Portfolio ${model.balance.portfolio} · Perps ${model.balance.perpEquity}`}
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
                {model.orders.rows.map((o) => (
                  <li key={o.key} style={rowStyle}>
                    <span title={titleOf(o.market)} style={valueColor}>{nameOf(o.market)}</span>
                    <span style={valueColor}><SideWords text={o.order} /></span>
                    <span style={small}><StatusWord word={o.state} /></span>
                  </li>
                ))}
              </ul>
            ) : null}
            {model.orders.more !== null ? <div style={{ fontSize: 14 }}>{model.orders.more}</div> : null}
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
                          <tr data-testid="position-totals">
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

          <Group section={model.perps}>
            {model.perps.rows.length > 0 ? (
              <table aria-label={model.perps.title} style={{ borderCollapse: 'collapse', fontSize: 14, width: '100%' }}>
                <thead>
                  <tr>
                    <th scope="col" style={thStyle}>Market</th>
                    <th scope="col" style={thStyle}>Held</th>
                    <th scope="col" style={{ ...thStyle, textAlign: 'right' }}>Entry</th>
                    <th scope="col" style={{ ...thStyle, textAlign: 'right' }} title="Kalshi's mark to market, before fees">
                      P&amp;L
                    </th>
                    <th scope="col" style={thStyle} />
                  </tr>
                </thead>
                <tbody>
                  {model.perps.rows.map((p) => (
                    <tr key={p.key}>
                      <td style={cellStyle} title={titleOf(p.market)}>{nameOf(p.market)}</td>
                      <td style={cellStyle}>{p.held}</td>
                      <td style={numStyle}>{p.entry}</td>
                      <td style={numStyle}><Signed text={p.pnl} /></td>
                      <td style={cellStyle}>
                        {p.ticker !== null && actions.onOpenPerp !== undefined ? <OpenButton ticker={p.ticker} onOpen={actions.onOpenPerp} /> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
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
  /** Opens this perp's market in its perp tab; without it no perps position has an Open button. */
  onOpenPerp?: (ticker: string) => void;
  /** The side panel's Account section: no heading or read-time line, one balance line; a total row. */
  compact?: boolean;
  /** These markets' rows lead (the side panel's Account section: the active tab's markets), each group in the order it had. */
  first?: readonly string[];
  /** Look up the markets' names and value the positions from the live feed (only while `inView`): the Account tab's and the side panel's. */
  watch?: ExtrasSource;
}

/** The panel's moving part without React: follows the client's account state (telling `onHeld`) until the returned stop is called. */
export function startAccountPanel(client: AccountClient, onHeld: (h: HeldAccount) => void): () => void {
  let stopped = false;
  let held: HeldAccount = { view: undefined, available: true };
  const stopState = client.state((e) => {
    if (stopped) return;
    held = heldAfter(held, e);
    onHeld(held);
  });
  return () => {
    if (stopped) return;
    stopped = true;
    stopState();
  };
}

/** The panel: subscribes to the core's account view while it is on screen. */
export function AccountPanel({ client, onOpen, onOpenPerp, compact, first, watch }: AccountPanelProps) {
  const [held, setHeld] = useState<HeldAccount>({ view: undefined, available: true });

  useEffect(() => startAccountPanel(client, setHeld), [client]);

  // The names and bids: asked for only while the panel is in view; the clock moves the balance's age.
  const extras = useAccountExtras(held.view, watch);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (compact) return;
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, [compact]);
  // Marked only while the account's state and the feed are live and the panel in view (Kenning's decision 46): else "—", never a bid from before.
  const live = held.available && watch?.feedLive === true && watch.inView;

  return (
    <AccountPanelView
      model={marketsFirst(accountModel(held.view), first)}
      available={held.available}
      actions={{ onOpen, onOpenPerp }}
      compact={compact}
      names={extras.names}
      quotes={extras.quotes}
      live={live}
      now={now}
    />
  );
}
