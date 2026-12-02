import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup as renderMarkup } from 'react-dom/server';
import { PerpsTicketView, type PerpsTicketViewProps } from './PerpsTicket';
import { EMPTY_PERPS_FORM } from './perps-ticket-model';

const noop = (): void => undefined;
const props = (over: Partial<PerpsTicketViewProps> = {}): PerpsTicketViewProps => ({
  form: EMPTY_PERPS_FORM,
  busy: null,
  result: '',
  positions: null,
  ticker: 'KXBTC-PERP',
  onSide: noop,
  onQuantity: noop,
  onPrice: noop,
  onStop: noop,
  onTake: noop,
  onClose: noop,
  ...over,
});
const filled = { side: 'long' as const, quantityText: '0.01', priceText: '100', stopText: '90' };
const position = { positions: [{ position: 1, subaccountType: 'isolated' }], error: null };

/** The `<button>` whose text is `text`, as markup. */
const button = (html: string, text: string): string => {
  const m = new RegExp(`<button[^>]*>${text}</button>`).exec(html);
  if (m === null) throw new Error(`no ${text} button`);
  return m[0];
};

describe('PerpsTicketView', () => {
  it('starts with every field empty, Long pressed, and Take and Close disabled', () => {
    const html = renderMarkup(<PerpsTicketView {...props()} />);
    for (const label of ['Quantity (contracts)', 'Limit price ($)', 'Stop-loss price ($)']) expect(html).toContain(`<input aria-label="${label}"`);
    expect(html.match(/<input [^>]*value=""\/>/g)).toHaveLength(3);
    expect(button(html, 'Long')).toContain('aria-pressed="true"');
    expect(button(html, 'Take')).toContain('disabled');
    expect(button(html, 'Close')).toContain('disabled');
    expect(html).not.toContain("What&#x27;s wrong");
    expect(html).toContain('Reading the position…');
  });
  it('enables Take for a valid form, and lists what is wrong otherwise', () => {
    expect(button(renderMarkup(<PerpsTicketView {...props({ form: filled })} />), 'Take')).not.toContain('disabled');
    const bad = renderMarkup(<PerpsTicketView {...props({ form: { ...filled, stopText: '110' } })} />);
    expect(button(bad, 'Take')).toContain('disabled');
    expect(bad).toContain('a long&#x27;s stop must be below its limit price.');
  });
  it('disables both buttons while a request is in flight', () => {
    const html = renderMarkup(<PerpsTicketView {...props({ form: filled, positions: position, busy: 'take' })} />);
    expect(button(html, 'Taking…')).toContain('disabled');
    expect(button(html, 'Close')).toContain('disabled');
  });
  it('shows the last result and the positions, and enables Close while one shows', () => {
    const html = renderMarkup(<PerpsTicketView {...props({ positions: position, result: 'Placed: 0.01 filled, 0 resting' })} />);
    expect(html).toContain('Placed: 0.01 filled, 0 resting');
    expect(html).toContain('+0.01 contracts, isolated');
    expect(button(html, 'Close')).not.toContain('disabled');
  });
  it("says by the list that it shows every position, and that the Close acts only on improvedbroccoli's own", () => {
    expect(renderMarkup(<PerpsTicketView {...props({ positions: position })} />)).toContain('Every position in this market; Close acts only on improvedbroccoli&#x27;s own.');
  });
});
