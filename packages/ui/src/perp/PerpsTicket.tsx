/**
 * The small perps ticket (decision 46's 99a and 100a), in the perp tab under the book, for the tab's market. Takes only until step 6; the
 * form gives way to step 8's chart tool, and the result and position lines stay.
 *
 * Screen choices (for the commit message):
 * - Laid out as the event ticket (`TicketPanel`): an uppercase heading, a Long/Short pair of pressed chips, the fields in a wrapping row,
 *   the Take button, then the result line, the positions and the Close button.
 * - It fills in no price or quantity by itself: every field starts empty and only the owner's typing changes it, so a run sheet can name
 *   each one. Long is pressed at first, as the event ticket starts on YES.
 * - What's wrong with the form is listed under the fields, all at once, once the owner has typed something; Take stays disabled until
 *   nothing is.
 * - One request at a time: Take and Close are both disabled while a take or a Close is in flight.
 * - The positions are every subaccount's, signed, with the subaccount type, read when the tab opens, after each take and Close, and every
 *   5 s while the tab is shown, one read at a time. Close is offered while one isn't flat, or the read failed (111a). A line under the heading says the list is every
 *   position in the market while the Close acts only on improvedbroccoli's own (decisions 39 and 45).
 * - The model (perps-ticket-model.ts) decides every text and every enabled state; this draws it.
 */
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import type { PerpsTicketClient } from './perps-ticket-client';
import { INITIAL_PERPS_TICKET_STATE, PERPS_POSITION_POLL_MS, createPerpsTicketController, type PerpsTicketController, type PerpsTicketState } from './perps-ticket-controller';
import {
  EMPTY_PERPS_FORM,
  PERPS_POSITIONS_SCOPE_NOTE,
  perpsCloseEnabled,
  perpsPositionsView,
  perpsTakeEnabled,
  toPerpsIntent,
  type PerpsForm,
  type PerpsPositionsRead,
} from './perps-ticket-model';

export { PERPS_POSITION_POLL_MS };

const heading: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-heading)' };
const buttonStyle: CSSProperties = { padding: '4px 12px', fontSize: 14 };
const inputStyle: CSSProperties = { width: 110, padding: '4px 6px', fontSize: 14 };
const chip = (pressed: boolean): CSSProperties => ({
  font: 'inherit',
  fontSize: 13,
  padding: '3px 12px',
  border: '1px solid var(--improvedbroccoli-border)',
  background: pressed ? 'var(--improvedbroccoli-bg-pressed, var(--improvedbroccoli-border))' : 'transparent',
  color: 'inherit',
  fontWeight: pressed ? 'bold' : 'normal',
});

export interface PerpsTicketViewProps {
  form: PerpsForm;
  /** A take or a Close is in flight. */
  busy: 'take' | 'close' | null;
  /** The last result's line ('' for none yet). */
  result: string;
  positions: PerpsPositionsRead | null;
  ticker: string;
  onSide(side: PerpsForm['side']): void;
  onQuantity(text: string): void;
  onPrice(text: string): void;
  onStop(text: string): void;
  onTake(): void;
  onClose(): void;
}

/** Whether the owner has typed anything yet (the problems show only then). */
const typedAny = (f: PerpsForm): boolean => f.quantityText !== '' || f.priceText !== '' || f.stopText !== '';

/** The ticket as drawn from its props: no state, no requests. */
export function PerpsTicketView(p: PerpsTicketViewProps): ReactNode {
  const check = toPerpsIntent(p.ticker, p.form);
  const busy = p.busy !== null;
  const takeEnabled = perpsTakeEnabled(check, busy);
  const closeEnabled = perpsCloseEnabled(p.positions, busy);
  const positions = perpsPositionsView(p.positions);
  const problems = !check.ok && typedAny(p.form) ? check.problems : [];
  const field = (label: string, value: string, on: (t: string) => void): ReactNode => (
    <label style={{ display: 'grid', gap: 2, fontSize: 12 }}>
      <span style={heading}>{label}</span>
      <input aria-label={label} inputMode="decimal" autoComplete="off" spellCheck={false} value={value} onChange={(e) => on(e.target.value)} style={inputStyle} />
    </label>
  );
  return (
    <section aria-label="Perps ticket" data-testid="perps-ticket" style={{ display: 'grid', gap: 8, padding: '6px 8px', background: 'var(--improvedbroccoli-bg)' }}>
      <div style={heading}>Perps ticket</div>
      <span role="group" aria-label="Side" style={{ display: 'inline-flex', gap: 2 }}>
        <button type="button" aria-pressed={p.form.side === 'long'} onClick={() => p.onSide('long')} style={chip(p.form.side === 'long')}>
          Long
        </button>
        <button type="button" aria-pressed={p.form.side === 'short'} onClick={() => p.onSide('short')} style={chip(p.form.side === 'short')}>
          Short
        </button>
      </span>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {field('Quantity (contracts)', p.form.quantityText, p.onQuantity)}
        {field('Limit price ($)', p.form.priceText, p.onPrice)}
        {field('Stop-loss price ($)', p.form.stopText, p.onStop)}
      </div>
      {problems.length > 0 ? (
        <ul aria-label="What's wrong" style={{ margin: 0, paddingLeft: 16, fontSize: 13, color: 'var(--improvedbroccoli-warning)' }}>
          {problems.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      ) : null}
      <div>
        <button type="button" disabled={!takeEnabled} onClick={p.onTake} style={buttonStyle}>
          {p.busy === 'take' ? 'Taking…' : 'Take'}
        </button>
      </div>
      <div role="status" aria-live="polite" aria-label="Last result" data-testid="perps-result" style={{ fontSize: 14 }}>
        {p.result}
      </div>
      <div role="group" aria-label="Positions in this market" data-testid="perps-positions" style={{ display: 'grid', gap: 2, fontSize: 14, fontVariantNumeric: 'tabular-nums' }}>
        <span style={heading}>Position</span>
        <div style={{ fontSize: 12, color: 'var(--improvedbroccoli-text-secondary)' }}>{PERPS_POSITIONS_SCOPE_NOTE}</div>
        {positions.lines.map((line, i) => (
          <div key={i}>{line}</div>
        ))}
        {positions.note ? <div style={{ color: 'var(--improvedbroccoli-text-secondary)' }}>{positions.note}</div> : null}
      </div>
      <div>
        <button type="button" disabled={!closeEnabled} onClick={p.onClose} style={buttonStyle}>
          {p.busy === 'close' ? 'Closing…' : 'Close'}
        </button>
      </div>
    </section>
  );
}

export interface PerpsTicketProps {
  ticker: string;
  /** False while the tab is hidden: the positions aren't read. */
  shown: boolean;
  client: PerpsTicketClient;
}

/** The ticket with its state: the form here, and the requests, the timer and their results in the controller (perps-ticket-controller.ts). */
export function PerpsTicket({ ticker, shown, client }: PerpsTicketProps): ReactNode {
  const [form, setForm] = useState<PerpsForm>(EMPTY_PERPS_FORM);
  const [state, setState] = useState<PerpsTicketState>(INITIAL_PERPS_TICKET_STATE);
  const controller = useRef<PerpsTicketController | null>(null);

  // Made in an effect, so StrictMode's second mount gets a live one and an unmount stops its timer.
  useEffect(() => {
    const c = createPerpsTicketController(client, setState);
    controller.current = c;
    return () => {
      c.dispose();
      if (controller.current === c) controller.current = null;
    };
  }, [client]);

  // A new market starts empty: no form, no result, no positions.
  useEffect(() => {
    setForm(EMPTY_PERPS_FORM);
    controller.current?.setMarket(ticker);
  }, [client, ticker]);

  useEffect(() => {
    controller.current?.setShown(shown);
  }, [client, shown]);

  return (
    <PerpsTicketView
      form={form}
      busy={state.busy}
      result={state.result}
      positions={state.positions}
      ticker={ticker}
      onSide={(side) => setForm((f) => ({ ...f, side }))}
      onQuantity={(quantityText) => setForm((f) => ({ ...f, quantityText }))}
      onPrice={(priceText) => setForm((f) => ({ ...f, priceText }))}
      onStop={(stopText) => setForm((f) => ({ ...f, stopText }))}
      onTake={() => controller.current?.take(form)}
      onClose={() => controller.current?.close()}
    />
  );
}
