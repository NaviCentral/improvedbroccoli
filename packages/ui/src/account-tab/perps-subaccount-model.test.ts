import { describe, expect, it } from 'vitest';
import { PERPS_TRANSFER_MAX_CENTS, type PerpsSubaccountView } from '@improvedbroccoli/protocol';
import {
  CORE_NOT_TAKEN_TEXT,
  INITIAL_PERPS_SUBACCOUNT_STATE,
  MAKE_SUBACCOUNT_FIRST_TEXT,
  centsText,
  moveAmount,
  moveResultText,
  parseAmount,
  perpsSubaccountScreen,
  unitsText,
  type PerpsSubaccountState,
} from './perps-subaccount-model';

const CAP = 100_000_000; // $100 in $0.000001 units
const view = (over: Partial<PerpsSubaccountView> = {}): PerpsSubaccountView => ({ subaccount: 2, balance: 40_000_000, primaryBalance: 250_000_000, cap: CAP, ...over });
const stateWith = (over: Partial<PerpsSubaccountState> = {}): PerpsSubaccountState => ({ ...INITIAL_PERPS_SUBACCOUNT_STATE, read: { view: view(), error: null }, ...over });

describe('parseAmount', () => {
  it('parses dollars exactly into cents, by the digits', () => {
    expect(parseAmount('25')).toEqual({ ok: true, cents: 2500 });
    expect(parseAmount('25.5')).toEqual({ ok: true, cents: 2550 });
    expect(parseAmount('0.29')).toEqual({ ok: true, cents: 29 });
    expect(parseAmount('.07')).toEqual({ ok: true, cents: 7 });
    expect(parseAmount('  $12.30 ')).toEqual({ ok: true, cents: 1230 });
    expect(parseAmount('100')).toEqual({ ok: true, cents: PERPS_TRANSFER_MAX_CENTS });
    expect(parseAmount('100.00')).toEqual({ ok: true, cents: 10_000 });
    expect(parseAmount('007.10')).toEqual({ ok: true, cents: 710 });
    // 0.1 + 0.2 in floating point is 0.30000000000000004: the digits give 30 cents exactly.
    expect(parseAmount('0.30')).toEqual({ ok: true, cents: 30 });
    expect(parseAmount('1.15')).toEqual({ ok: true, cents: 115 });
  });

  it('refuses empty, not a number, negative, zero, more than 2 decimals and over $100', () => {
    expect(parseAmount('')).toEqual({ ok: false, problem: 'Type an amount in dollars.' });
    expect(parseAmount('   ')).toMatchObject({ ok: false, problem: 'Type an amount in dollars.' });
    for (const t of ['abc', '1e2', '1,000', '.', '12.3.4', '+5', 'Infinity', '0x10']) expect(parseAmount(t)).toMatchObject({ ok: false, problem: expect.stringMatching(/^Not an amount/) });
    expect(parseAmount('-5')).toEqual({ ok: false, problem: 'The amount must be more than $0.' });
    expect(parseAmount('0')).toEqual({ ok: false, problem: 'The amount must be more than $0.' });
    expect(parseAmount('0.00')).toEqual({ ok: false, problem: 'The amount must be more than $0.' });
    expect(parseAmount('1.001')).toEqual({ ok: false, problem: 'At most 2 decimals (whole cents).' });
    expect(parseAmount('0.005')).toMatchObject({ ok: false, problem: 'At most 2 decimals (whole cents).' });
    expect(parseAmount('100.01')).toEqual({ ok: false, problem: 'At most $100.00 in one move.' });
    expect(parseAmount('101')).toMatchObject({ ok: false, problem: 'At most $100.00 in one move.' });
    expect(parseAmount('99999999999999999999')).toMatchObject({ ok: false, problem: 'At most $100.00 in one move.' });
  });
});

describe('moveAmount', () => {
  it("refuses a move in over what the cap leaves in the subaccount, and lets one up to it through", () => {
    expect(moveAmount('60', 'in', view())).toEqual({ ok: true, cents: 6000 });
    expect(moveAmount('60.01', 'in', view())).toEqual({ ok: false, problem: 'Over the cap: the subaccount can take at most $60.00 more (cap $100.00).' });
    expect(moveAmount('0.01', 'in', view({ balance: CAP }))).toMatchObject({ ok: false, problem: expect.stringContaining('at most $0.00 more') });
    expect(moveAmount('1', 'in', view({ balance: CAP + 5 }))).toMatchObject({ ok: false });
    // The room in $0.000001 units: 1 unit short of a cent leaves no cent.
    expect(moveAmount('0.01', 'in', view({ balance: CAP - 9_999 }))).toMatchObject({ ok: false });
    expect(moveAmount('0.01', 'in', view({ balance: CAP - 10_000 }))).toEqual({ ok: true, cents: 1 });
  });

  it("refuses a move in while the subaccount's balance isn't read", () => {
    expect(moveAmount('1', 'in', view({ balance: null }))).toEqual({ ok: false, problem: "The subaccount's balance isn't read: press Refresh first." });
    expect(moveAmount('1', 'in', null)).toMatchObject({ ok: false });
  });

  it('holds a move out to the amount rules only', () => {
    expect(moveAmount('100', 'out', view({ balance: CAP }))).toEqual({ ok: true, cents: 10_000 });
    expect(moveAmount('100', 'out', null)).toEqual({ ok: true, cents: 10_000 });
    expect(moveAmount('0', 'out', view())).toMatchObject({ ok: false });
  });
});

describe('the money texts', () => {
  it('formats cents and $0.000001 units as dollars', () => {
    expect(centsText(0)).toBe('$0.00');
    expect(centsText(10_000)).toBe('$100.00');
    expect(centsText(705)).toBe('$7.05');
    expect(unitsText(0)).toBe('$0.00');
    expect(unitsText(1_500_000)).toBe('$1.50');
    expect(unitsText(1_234_567)).toBe('$1.234567');
    expect(unitsText(100_000_000)).toBe('$100.00');
    expect(unitsText(-2_500_000)).toBe('-$2.50');
  });
});

describe('moveResultText', () => {
  it('gives fixed texts per result', () => {
    expect(moveResultText('in', 2550, { kind: 'moved' })).toEqual({ text: 'Moved $25.50 from the perps primary into the subaccount.', failed: false });
    expect(moveResultText('out', 100, { kind: 'moved' })).toEqual({ text: 'Moved $1.00 from the subaccount out to the perps primary.', failed: false });
    expect(moveResultText('in', 1, { kind: 'refused', reason: 'no-connection' })).toEqual({ text: 'Not moved: no connection to the core.', failed: true });
    expect(moveResultText('out', 1, { kind: 'unknown' })).toEqual({ text: "Whether the move went isn't known. Check the balances (Refresh) before moving again.", failed: true });
  });

  it("words the core's refusals plainly, and shows any other word as it is", () => {
    const refused = (reason: string) => moveResultText('in', 1, { kind: 'refused', reason });
    expect(refused('over-cap')).toEqual({ text: 'Not moved: the subaccount would hold more than $100.', failed: true });
    expect(refused('balance-unreadable').text).toBe("Not moved: the subaccount's balance couldn't be read; nothing moved.");
    expect(refused('permission-denied').text).toBe("Not moved: Kalshi refused it (around a settlement or funding run, or the key's scope); nothing moved.");
    expect(refused('position-open').text).toBe('Not moved: a position is open in the subaccount; close it before moving cash in.');
    for (const word of ['no-subaccount', 'no-money-key', 'unavailable', 'synthetic']) expect(refused(word).text).not.toContain(word);
    expect(refused('insufficient_balance')).toEqual({ text: 'Not moved: insufficient_balance.', failed: true });
  });
});

describe('perpsSubaccountScreen', () => {
  it('says it is reading before the first answer, with no form', () => {
    const s = perpsSubaccountScreen(INITIAL_PERPS_SUBACCOUNT_STATE);
    expect(s.notice).toBe('Reading the perps subaccount…');
    expect(s).toMatchObject({ lines: null, showMove: false, moveInEnabled: false, moveOutEnabled: false, refreshEnabled: true });
  });

  it('says to make the subaccount first while none is made', () => {
    const s = perpsSubaccountScreen(stateWith({ read: { view: view({ subaccount: null, balance: null }), error: null }, amountText: '5' }));
    expect(s.notice).toBe(MAKE_SUBACCOUNT_FIRST_TEXT);
    expect(s.notice).toBe('Make the perps subaccount first (Keys, above: Make perps subaccount)');
    expect(s).toMatchObject({ lines: null, showMove: false, moveInEnabled: false, moveOutEnabled: false, amountProblem: null });
  });

  it("says the core hasn't taken the number yet, not to make it, when the key status has one but the read says none", () => {
    const none = { view: view({ subaccount: null, balance: null }), error: null };
    const s = perpsSubaccountScreen(stateWith({ read: none, keySubaccount: 2, amountText: '5' }));
    expect(s.notice).toBe(CORE_NOT_TAKEN_TEXT);
    expect(s.notice).toBe("The core hasn't taken the subaccount's number yet: press Refresh");
    expect(s).toMatchObject({ lines: null, showMove: false, moveInEnabled: false, moveOutEnabled: false, refreshEnabled: true });
    // A read that failed says so; a read with the number shows the balances.
    expect(perpsSubaccountScreen(stateWith({ read: { view: null, error: 'unreadable' }, keySubaccount: 2 })).notice).toMatch(/^The perps subaccount couldn't be read/);
    expect(perpsSubaccountScreen(stateWith({ keySubaccount: 2 })).notice).toBeNull();
  });

  it("says why a read failed", () => {
    expect(perpsSubaccountScreen(stateWith({ read: { view: null, error: 'unreadable' } })).notice).toBe("The perps subaccount couldn't be read (unreadable). Press Refresh.");
  });

  it('shows the balances and the cap, and the moves once the amount is good', () => {
    const s = perpsSubaccountScreen(stateWith({ amountText: '10' }));
    expect(s.notice).toBeNull();
    expect(s.lines).toEqual([
      { label: 'Subaccount 2', text: '$40.00' },
      { label: 'Perps primary', text: '$250.00' },
      { label: 'Cap in the subaccount', text: '$100.00' },
    ]);
    expect(s).toMatchObject({ showMove: true, amountProblem: null, moveInEnabled: true, moveOutEnabled: true, refreshEnabled: true, amountEnabled: true, result: null });
    expect(perpsSubaccountScreen(stateWith({ read: { view: view({ balance: null, primaryBalance: null }), error: null } })).lines?.map((l) => l.text)).toEqual(['not read', 'not read', '$100.00']);
  });

  it('disables both moves while the amount is empty or wrong, and shows what is wrong once typed', () => {
    const empty = perpsSubaccountScreen(stateWith());
    expect(empty).toMatchObject({ moveInEnabled: false, moveOutEnabled: false, amountProblem: null });
    const bad = perpsSubaccountScreen(stateWith({ amountText: '1.234' }));
    expect(bad).toMatchObject({ moveInEnabled: false, moveOutEnabled: false, amountProblem: 'At most 2 decimals (whole cents).' });
  });

  it('disables only Move in over the cap, and says so', () => {
    const s = perpsSubaccountScreen(stateWith({ amountText: '61' }));
    expect(s).toMatchObject({ moveInEnabled: false, moveOutEnabled: true });
    expect(s.amountProblem).toMatch(/^Over the cap/);
  });

  it('disables the moves, the field and Refresh while a move is in flight, and says which', () => {
    const s = perpsSubaccountScreen(stateWith({ amountText: '10', moving: 'in', result: { text: 'old', failed: false } }));
    expect(s).toMatchObject({ moveInEnabled: false, moveOutEnabled: false, refreshEnabled: false, amountEnabled: false, result: { text: 'Moving in…', failed: false } });
    expect(perpsSubaccountScreen(stateWith({ amountText: '10', moving: 'out' })).result?.text).toBe('Moving out…');
  });

  it('disables the moves and Refresh while a read is out', () => {
    expect(perpsSubaccountScreen(stateWith({ amountText: '10', reading: true }))).toMatchObject({ moveInEnabled: false, moveOutEnabled: false, refreshEnabled: false, amountEnabled: true });
  });
});
