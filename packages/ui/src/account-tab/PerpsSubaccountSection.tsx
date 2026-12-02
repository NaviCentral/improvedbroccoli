/**
 * The Account tab's perps subaccount section (decision 50, 118a): the app's perps subaccount's cash, the perps primary's, the $100 cap, and
 * the owner's move of cash between them.
 *
 * Screen choices (for the commit message):
 * - In the Status column under the key panel, laid out as it: an uppercase heading, plain lines, buttons in a wrapping row.
 * - The balances are read when the tab is shown, after each move and with Refresh; never polled.
 * - Before the subaccount exists the section says only to make it first (in the key panel above); no field is offered. When the key status has
 *   the number but the core's read says none (main tells the page first), it says the core hasn't taken it yet, not to make it, and reads once
 *   more a second later.
 * - One amount field in dollars, with Move in (primary to subaccount) and Move out buttons. Nothing is filled in by itself. What's wrong with
 *   the amount shows once something is typed; a button stays disabled while the amount is wrong for it, or a move or a read is out.
 * - One move at a time; the result line is a fixed text per result, and an unknown says to check the balances before moving again.
 * - The model (perps-subaccount-model.ts) decides every text and state; this draws it.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { PerpsSubaccountClient } from './perps-subaccount-client';
import { createPerpsSubaccountController, type PerpsSubaccountController } from './perps-subaccount-controller';
import { INITIAL_PERPS_SUBACCOUNT_STATE, perpsSubaccountScreen, type PerpsMoveDirection, type PerpsSubaccountScreen, type PerpsSubaccountState } from './perps-subaccount-model';

const label: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-heading)' };
const button: CSSProperties = { padding: '6px 12px', fontSize: 14 };

export interface PerpsSubaccountPanelProps {
  screen: PerpsSubaccountScreen;
  amountText: string;
  onAmount: (text: string) => void;
  onMove: (direction: PerpsMoveDirection) => void;
  onRefresh: () => void;
}

/** Draws the section from the model's screen. */
export function PerpsSubaccountPanel({ screen, amountText, onAmount, onMove, onRefresh }: PerpsSubaccountPanelProps) {
  return (
    <section aria-label="Perps subaccount" style={{ display: 'grid', gap: 6 }}>
      <div style={label}>Perps subaccount</div>
      {screen.notice !== null ? <div style={{ fontSize: 14 }}>{screen.notice}</div> : null}
      {screen.lines !== null ? (
        <div style={{ fontSize: 14, display: 'grid', gap: 2 }}>
          {screen.lines.map((l) => (
            <div key={l.label}>
              {l.label}: {l.text}
            </div>
          ))}
        </div>
      ) : null}
      {screen.showMove ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            type="text"
            aria-label="Amount to move ($)"
            placeholder="Amount ($)"
            value={amountText}
            disabled={!screen.amountEnabled}
            autoComplete="off"
            spellCheck={false}
            inputMode="decimal"
            onChange={(e) => onAmount(e.target.value)}
            style={{ padding: '6px 8px', fontSize: 14, width: 110 }}
          />
          <button type="button" disabled={!screen.moveInEnabled} style={button} onClick={() => onMove('in')}>
            Move in
          </button>
          <button type="button" disabled={!screen.moveOutEnabled} style={button} onClick={() => onMove('out')}>
            Move out
          </button>
        </div>
      ) : null}
      {screen.amountProblem !== null ? <div style={{ fontSize: 13, color: 'var(--improvedbroccoli-danger-text)' }}>{screen.amountProblem}</div> : null}
      <div>
        <button type="button" disabled={!screen.refreshEnabled} style={button} onClick={onRefresh}>
          Refresh
        </button>
      </div>
      {screen.result !== null ? (
        <div role={screen.result.failed ? 'alert' : 'status'} style={{ fontSize: 14, color: screen.result.failed ? 'var(--improvedbroccoli-danger-text)' : undefined }}>
          {screen.result.text}
        </div>
      ) : null}
    </section>
  );
}

/**
 * The section's container: one controller for its life. `shown` (the tab in view) reads on each opening; `subaccount` (the key status's
 * number) reads again when it changes, so a subaccount just made shows, and tells the model and the controller the core may be behind it.
 */
export function PerpsSubaccountSection({ client, shown, subaccount }: { client: PerpsSubaccountClient; shown: boolean; subaccount: number | undefined }) {
  const [state, setState] = useState<PerpsSubaccountState>(INITIAL_PERPS_SUBACCOUNT_STATE);
  const controller = useRef<PerpsSubaccountController | null>(null);
  useEffect(() => {
    const c = createPerpsSubaccountController(client, setState);
    controller.current = c;
    return () => {
      c.dispose();
      controller.current = null;
    };
  }, [client]);
  useEffect(() => {
    controller.current?.setKeySubaccount(subaccount);
  }, [subaccount, client]);
  useEffect(() => {
    if (shown) controller.current?.refresh();
  }, [shown, subaccount, client]);
  return (
    <PerpsSubaccountPanel
      screen={perpsSubaccountScreen(state)}
      amountText={state.amountText}
      onAmount={(t) => controller.current?.setAmount(t)}
      onMove={(d) => controller.current?.move(d)}
      onRefresh={() => controller.current?.refresh()}
    />
  );
}
