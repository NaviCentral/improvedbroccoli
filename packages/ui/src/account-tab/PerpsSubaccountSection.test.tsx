import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup as renderMarkup } from 'react-dom/server';
import type { PerpsSubaccountView } from '@improvedbroccoli/protocol';
import { PerpsSubaccountPanel } from './PerpsSubaccountSection';
import { INITIAL_PERPS_SUBACCOUNT_STATE, perpsSubaccountScreen, type PerpsSubaccountState } from './perps-subaccount-model';

const noop = (): void => undefined;
const view = (over: Partial<PerpsSubaccountView> = {}): PerpsSubaccountView => ({ subaccount: 2, balance: 40_000_000, primaryBalance: 250_000_000, cap: 100_000_000, ...over });
const render = (over: Partial<PerpsSubaccountState> = {}): string => {
  const state: PerpsSubaccountState = { ...INITIAL_PERPS_SUBACCOUNT_STATE, read: { view: view(), error: null }, ...over };
  return renderMarkup(<PerpsSubaccountPanel screen={perpsSubaccountScreen(state)} amountText={state.amountText} onAmount={noop} onMove={noop} onRefresh={noop} />);
};

/** The `<button>` whose text is `text`, as markup. */
const button = (html: string, text: string): string => {
  const m = new RegExp(`<button[^>]*>${text}</button>`).exec(html);
  if (m === null) throw new Error(`no ${text} button`);
  return m[0];
};

describe('PerpsSubaccountPanel', () => {
  it('shows the balances and the cap, an empty amount field, and both moves disabled', () => {
    const html = render();
    expect(html).toContain('aria-label="Perps subaccount"');
    expect(html).toContain('Subaccount 2: $40.00');
    expect(html).toContain('Perps primary: $250.00');
    expect(html).toContain('Cap in the subaccount: $100.00');
    expect(html).toMatch(/<input type="text" aria-label="Amount to move \(\$\)"[^>]*value=""/);
    expect(button(html, 'Move in')).toContain('disabled');
    expect(button(html, 'Move out')).toContain('disabled');
    expect(button(html, 'Refresh')).not.toContain('disabled');
  });

  it('enables the moves for a good amount, and shows what is wrong with a bad one', () => {
    const good = render({ amountText: '10' });
    expect(button(good, 'Move in')).not.toContain('disabled');
    expect(button(good, 'Move out')).not.toContain('disabled');
    const over = render({ amountText: '61' });
    expect(button(over, 'Move in')).toContain('disabled');
    expect(button(over, 'Move out')).not.toContain('disabled');
    expect(over).toContain('Over the cap: the subaccount can take at most $60.00 more (cap $100.00).');
  });

  it('says to make the subaccount first, with no field or moves', () => {
    const html = render({ read: { view: view({ subaccount: null, balance: null }), error: null } });
    expect(html).toContain('Make the perps subaccount first (Keys, above: Make perps subaccount)');
    expect(html).not.toContain('Amount to move');
    expect(html).not.toContain('Move in');
    expect(html).toContain('Refresh');
  });

  it("says the core hasn't taken the number yet when the key status has it, with no field or moves", () => {
    const html = render({ read: { view: view({ subaccount: null, balance: null }), error: null }, keySubaccount: 2 });
    expect(html).toContain('The core hasn&#x27;t taken the subaccount&#x27;s number yet: press Refresh');
    expect(html).not.toContain('Make the perps subaccount first');
    expect(html).not.toContain('Amount to move');
    expect(button(html, 'Refresh')).not.toContain('disabled');
  });

  it('shows the move in flight, and a result as an alert when it failed', () => {
    const moving = render({ amountText: '10', moving: 'in' });
    expect(moving).toContain('Moving in…');
    expect(button(moving, 'Move in')).toContain('disabled');
    expect(button(moving, 'Refresh')).toContain('disabled');
    expect(render({ result: { text: 'Moved $10.00 from the perps primary into the subaccount.', failed: false } })).toContain('role="status"');
    const unknown = render({ result: { text: "Whether the move went isn't known.", failed: true } });
    expect(unknown).toContain('role="alert"');
  });

  it('says it is reading before the first answer', () => {
    expect(render({ read: null })).toContain('Reading the perps subaccount…');
  });
});
