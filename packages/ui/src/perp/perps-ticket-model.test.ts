import { describe, expect, it } from 'vitest';
import {
  EMPTY_PERPS_FORM,
  exactUnits,
  perpsCloseEnabled,
  perpsCloseText,
  perpsPositionText,
  perpsPositionsView,
  perpsTakeEnabled,
  perpsTakeText,
  toPerpsIntent,
  type PerpsForm,
} from './perps-ticket-model';

const form = (over: Partial<PerpsForm> = {}): PerpsForm => ({ side: 'long', quantityText: '1.5', priceText: '100.25', stopText: '95', ...over });

describe('exactUnits', () => {
  it('reads exact text into integer units, never through floating point', () => {
    expect(exactUnits('0.29', 2)).toEqual({ ok: true, units: 29 });
    expect(exactUnits('1.1', 6)).toEqual({ ok: true, units: 1_100_000 });
    expect(exactUnits(' 0.000001 ', 6)).toEqual({ ok: true, units: 1 });
    expect(exactUnits('.5', 2)).toEqual({ ok: true, units: 50 });
    expect(exactUnits('2.', 2)).toEqual({ ok: true, units: 200 });
    expect(exactUnits('1.500', 2)).toEqual({ ok: true, units: 150 });
  });
  it('refuses empty, not a number, zero, negative, too many decimals and too large', () => {
    expect(exactUnits('', 2)).toEqual({ ok: false, why: 'empty' });
    expect(exactUnits('abc', 2)).toEqual({ ok: false, why: 'not-a-number' });
    expect(exactUnits('1e3', 2)).toEqual({ ok: false, why: 'not-a-number' });
    expect(exactUnits('1.2.3', 2)).toEqual({ ok: false, why: 'not-a-number' });
    expect(exactUnits('0', 2)).toEqual({ ok: false, why: 'not-positive' });
    expect(exactUnits('0.00', 2)).toEqual({ ok: false, why: 'not-positive' });
    expect(exactUnits('-1', 2)).toEqual({ ok: false, why: 'not-positive' });
    expect(exactUnits('−1', 2)).toEqual({ ok: false, why: 'not-positive' });
    expect(exactUnits('0.001', 2)).toEqual({ ok: false, why: 'too-many-decimals' });
    expect(exactUnits('1.0000001', 6)).toEqual({ ok: false, why: 'too-many-decimals' });
    expect(exactUnits('99999999999999999', 2)).toEqual({ ok: false, why: 'too-large' });
  });
});

describe('toPerpsIntent', () => {
  it('maps a long to a bid and a short to an ask, in 0.01-contract and $0.000001 units', () => {
    expect(toPerpsIntent('KXBTC-PERP', form())).toEqual({ ok: true, intent: { ticker: 'KXBTC-PERP', side: 'bid', count: 150, price: 100_250_000, stopLossPrice: 95_000_000 } });
    expect(toPerpsIntent('KXBTC-PERP', form({ side: 'short', stopText: '101' }))).toEqual({
      ok: true,
      intent: { ticker: 'KXBTC-PERP', side: 'ask', count: 150, price: 100_250_000, stopLossPrice: 101_000_000 },
    });
  });
  it('fills in nothing: the empty form says each field is empty', () => {
    const check = toPerpsIntent('T', EMPTY_PERPS_FORM);
    expect(check).toEqual({ ok: false, problems: ['Quantity: type a number.', 'Limit price: type a number.', 'Stop-loss: type a number.'] });
  });
  it('lists not a number, zero, negative and too many decimals per field', () => {
    expect(toPerpsIntent('T', form({ quantityText: 'x' }))).toEqual({ ok: false, problems: ['Quantity: not a number.'] });
    expect(toPerpsIntent('T', form({ quantityText: '0' }))).toEqual({ ok: false, problems: ['Quantity: must be above zero.'] });
    expect(toPerpsIntent('T', form({ priceText: '-5' }))).toEqual({ ok: false, problems: ['Limit price: must be above zero.'] });
    expect(toPerpsIntent('T', form({ quantityText: '1.001' }))).toEqual({ ok: false, problems: ['Quantity: at most 2 decimals (0.01 contracts).'] });
    expect(toPerpsIntent('T', form({ stopText: '9.0000001' }))).toEqual({ ok: false, problems: ['Stop-loss: at most 6 decimals ($0.000001).'] });
  });
  it("refuses a long's stop not below its price and a short's not above it", () => {
    const longBad = ["Stop-loss: a long's stop must be below its limit price."];
    const shortBad = ["Stop-loss: a short's stop must be above its limit price."];
    expect(toPerpsIntent('T', form({ stopText: '100.25' }))).toEqual({ ok: false, problems: longBad });
    expect(toPerpsIntent('T', form({ stopText: '101' }))).toEqual({ ok: false, problems: longBad });
    expect(toPerpsIntent('T', form({ side: 'short', stopText: '100.25' }))).toEqual({ ok: false, problems: shortBad });
    expect(toPerpsIntent('T', form({ side: 'short', stopText: '95' }))).toEqual({ ok: false, problems: shortBad });
    expect(toPerpsIntent('T', form({ stopText: '100.249999' })).ok).toBe(true);
    expect(toPerpsIntent('T', form({ side: 'short', stopText: '100.250001' })).ok).toBe(true);
  });
  it('refuses with no market', () => {
    expect(toPerpsIntent('', form())).toEqual({ ok: false, problems: ['Pick a market first.'] });
  });
});

describe('the result lines', () => {
  it('words each take result, the refusal reason as given', () => {
    expect(perpsTakeText({ kind: 'refused', reason: 'over-cap' })).toBe('Not sent: over-cap');
    expect(perpsTakeText({ kind: 'placed', filled: 150, resting: 0 })).toBe('Placed: 1.5 filled, 0 resting');
    expect(perpsTakeText({ kind: 'placed', filled: 0, resting: 100 })).toBe('Placed: 0 filled, 1 resting');
    expect(perpsTakeText({ kind: 'placed', filled: 0, resting: 0 })).toBe('Not filled: nothing was taken');
    expect(perpsTakeText({ kind: 'not-placed', code: 'insufficient_balance' })).toBe('Not placed: insufficient_balance');
    expect(perpsTakeText({ kind: 'unknown' })).toBe('Unknown whether it was placed: the position says');
  });
  it('words each close result', () => {
    expect(perpsCloseText({ kind: 'closed' })).toBe("Closed: improvedbroccoli's position is flat");
    expect(perpsCloseText({ kind: 'refused', reason: 'not-available' })).toBe('Close not sent: not-available');
    expect(perpsCloseText({ kind: 'stopped' })).toBe('The close stopped before the position was flat');
    expect(perpsCloseText({ kind: 'unknown' })).toBe('Unknown whether the close went: the position says');
  });
  it('words a position, signed, with its subaccount type', () => {
    expect(perpsPositionText({ position: 150, subaccountType: 'isolated' })).toBe('+1.5 contracts, isolated');
    expect(perpsPositionText({ position: -200, subaccountType: 'cross' })).toBe('−2 contracts, cross');
  });
});

describe('the positions and the buttons', () => {
  const some = { positions: [{ position: 0, subaccountType: 'isolated' }, { position: 1, subaccountType: 'isolated' }], error: null };
  it('shows the positions that are not flat, or a note', () => {
    expect(perpsPositionsView(null)).toEqual({ lines: [], note: 'Reading the position…' });
    expect(perpsPositionsView({ positions: null, error: 'no-answer' })).toEqual({ lines: [], note: "Couldn't read the position: no-answer" });
    expect(perpsPositionsView({ positions: null, error: 'busy' })).toEqual({ lines: [], note: "Couldn't read the position: busy" });
    expect(perpsPositionsView({ positions: [], error: null })).toEqual({ lines: [], note: 'No position' });
    expect(perpsPositionsView(some)).toEqual({ lines: ['+0.01 contracts, isolated'], note: '' });
  });
  it('offers Take only with an intent and nothing in flight', () => {
    expect(perpsTakeEnabled(toPerpsIntent('T', form()), false)).toBe(true);
    expect(perpsTakeEnabled(toPerpsIntent('T', form()), true)).toBe(false);
    expect(perpsTakeEnabled(toPerpsIntent('T', EMPTY_PERPS_FORM), false)).toBe(false);
  });
  it('offers Close while a position shows, or the read failed (111a), and nothing is in flight', () => {
    expect(perpsCloseEnabled(some, false)).toBe(true);
    expect(perpsCloseEnabled(some, true)).toBe(false);
    expect(perpsCloseEnabled(null, false)).toBe(false);
    expect(perpsCloseEnabled({ positions: [{ position: 0, subaccountType: 'isolated' }], error: null }, false)).toBe(false);
    expect(perpsCloseEnabled({ positions: null, error: 'read-failed' }, false)).toBe(true);
    expect(perpsCloseEnabled({ positions: null, error: 'busy' }, false)).toBe(true);
    expect(perpsCloseEnabled({ positions: null, error: 'read-failed' }, true)).toBe(false);
  });
});
