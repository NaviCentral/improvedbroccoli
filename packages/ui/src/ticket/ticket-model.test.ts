import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TicketIntent, TicketPreview, TicketState } from '@improvedbroccoli/protocol';
import {
  INITIAL_FORM,
  cancelText,
  centsText,
  clockText,
  clockUntilText,
  closeText,
  contractsText,
  countOf,
  dollarsDown,
  dollarsUp,
  fillUpdate,
  followUpdate,
  followedPrice,
  NOTHING_TO_TAKE,
  intentOf,
  placeText,
  putBackText,
  reasonText,
  stateView,
  summaryView,
  takeIntentOf,
  takePrice,
  takeText,
  takeView,
  withFill,
  withFollowedPrice,
  type TicketForm,
} from './ticket-model';

const TICKER = 'KXTEST-26NOV21-B1';
const form = (over: Partial<TicketForm>): TicketForm => ({ ...INITIAL_FORM, ...over });
const INTENT: TicketIntent = { ticker: TICKER, side: 'yes', action: 'buy', price: 2500, count: 100 };

type Ok = Extract<TicketPreview, { kind: 'ok' }>;
const okPreview = (over: Partial<Ok> = {}): Ok => ({
  kind: 'ok',
  maxCost: 250_000,
  maxFee: 17_500,
  dayCostBefore: 1_000_000,
  dayCostAfter: 1_267_500,
  dayCap: 5_000_000,
  wouldCross: false,
  overCap: false,
  payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 732_500, maxLoss: 267_500 },
  ...over,
});

describe('INITIAL_FORM', () => {
  it('starts as a YES buy of one contract with no price', () => {
    expect(INITIAL_FORM).toEqual({ side: 'yes', action: 'buy', priceText: '', countText: '1', priceEdited: false });
  });
});

describe('followedPrice', () => {
  it('a YES buy follows the YES bid and a YES sell the YES ask', () => {
    expect(followedPrice('yes', 'buy', 4000, 4200)).toBe(4000);
    expect(followedPrice('yes', 'sell', 4000, 4200)).toBe(4200);
  });
  it('a NO buy follows the NO bid (100% less the YES ask) and a NO sell the NO ask (100% less the YES bid)', () => {
    expect(followedPrice('no', 'buy', 4000, 4200)).toBe(5800);
    expect(followedPrice('no', 'sell', 4000, 4200)).toBe(6000);
  });
  it('is null when the needed side is empty, whatever the other side holds', () => {
    expect(followedPrice('yes', 'buy', null, 4200)).toBeNull();
    expect(followedPrice('yes', 'sell', 4000, null)).toBeNull();
    expect(followedPrice('no', 'buy', 4000, null)).toBeNull();
    expect(followedPrice('no', 'sell', null, 4200)).toBeNull();
    expect(followedPrice('yes', 'buy', null, null)).toBeNull();
  });
  it('is null for a price that cannot be an order price (0, 10000, a fraction)', () => {
    expect(followedPrice('yes', 'buy', 0, 4200)).toBeNull();
    expect(followedPrice('no', 'buy', 4000, 10000)).toBeNull();
    expect(followedPrice('no', 'sell', 1, 4200)).toBe(9999);
    expect(followedPrice('yes', 'sell', 4000, 4200.5)).toBeNull();
  });
});

describe('withFollowedPrice', () => {
  it('sets the price to the followed one while it is not edited', () => {
    expect(withFollowedPrice(form({}), 2500, 2600).priceText).toBe('25');
    expect(withFollowedPrice(form({ priceText: '25' }), 2550, 2600).priceText).toBe('25.5');
    expect(withFollowedPrice(form({ side: 'no' }), 2500, 2600).priceText).toBe('74');
  });
  it('never touches an edited price', () => {
    const f = form({ priceText: '30', priceEdited: true });
    expect(withFollowedPrice(f, 2500, 2600)).toBe(f);
  });
  it('leaves the form as it is when the followed price is null', () => {
    const f = form({ priceText: '12' });
    expect(withFollowedPrice(f, null, 2600)).toBe(f);
  });
  it('returns the same form when nothing changes', () => {
    const f = form({ priceText: '25' });
    expect(withFollowedPrice(f, 2500, 2600)).toBe(f);
  });
  it('follows a new best bid while the price is not edited', () => {
    const f = withFollowedPrice(form({ priceText: '25' }), 2700, 2800);
    expect(f.priceText).toBe('27');
    expect(f.priceEdited).toBe(false);
  });
  it('keeps the other fields', () => {
    const f = withFollowedPrice(form({ countText: '7', action: 'sell' }), 2500, 2600);
    expect(f).toEqual({ side: 'yes', action: 'sell', priceText: '26', countText: '7', priceEdited: false });
  });
});

// The panel's follow is `setForm(followUpdate(bid, ask))`, a functional update applied to the latest form. Its handlers build an object
// from the render's `shown` (stale by the time the queue runs); React applies the queued updates in order, so each case runs the queue
// [edit, follow] (the follow runs on the edit) and [follow, edit] (the edit replaces the follow's result). A Playwright run found a price
// typed as 42 placed at 47 when the follow replaced the form with a stale one.
describe('followUpdate', () => {
  /** What the render showed: its price followed the old book (YES bid 45). The book has since moved to 47 / 48. */
  const staleShown = form({ priceText: '45' });
  const follow = followUpdate(4700, 4800);
  const run = (start: TicketForm, queue: Array<TicketForm | ((latest: TicketForm) => TicketForm)>): TicketForm =>
    queue.reduce<TicketForm>((latest, update) => (typeof update === 'function' ? update(latest) : update), start);

  it('is withFollowedPrice on the latest form', () => {
    expect(follow(form({ priceText: '45' }))).toEqual(form({ priceText: '47' }));
    const edited = form({ priceText: '30', priceEdited: true });
    expect(follow(edited)).toBe(edited);
  });
  it('follows a new best bid while the price is not edited', () => {
    const result = run(staleShown, [follow]);
    expect(result.priceText).toBe('47');
    expect(result.priceEdited).toBe(false);
  });
  it('a keystroke queued before the follow stays: the follow runs on it', () => {
    const typed = { ...staleShown, priceText: '42', priceEdited: true };
    const result = run(staleShown, [typed, follow]);
    expect(result.priceText).toBe('42');
    expect(result.priceEdited).toBe(true);
  });
  it('a keystroke queued after the follow replaces its result', () => {
    const typed = { ...staleShown, priceText: '42', priceEdited: true };
    const result = run(staleShown, [follow, typed]);
    expect(result.priceText).toBe('42');
    expect(result.priceEdited).toBe(true);
  });
  it('a side change queued before the follow stays, and the follow recomputes from the new side', () => {
    const side = { ...staleShown, side: 'no' as const, priceText: '', priceEdited: false };
    const result = run(staleShown, [side, follow]);
    expect(result.side).toBe('no');
    expect(result.priceText).toBe('52');
    expect(result.priceEdited).toBe(false);
  });
  it('a side change queued after the follow replaces its result, and the next follow recomputes from the new side', () => {
    const side = { ...staleShown, side: 'no' as const, priceText: '', priceEdited: false };
    const replaced = run(staleShown, [follow, side]);
    expect(replaced.side).toBe('no');
    expect(replaced.priceText).toBe('');
    expect(follow(replaced)).toEqual({ ...side, priceText: '52' });
  });
  it('an action change queued before the follow stays, and the follow recomputes from the new action', () => {
    const action = { ...staleShown, action: 'sell' as const, priceText: '', priceEdited: false };
    const result = run(staleShown, [action, follow]);
    expect(result.action).toBe('sell');
    expect(result.priceText).toBe('48');
    expect(result.priceEdited).toBe(false);
  });
  it('an action change queued after the follow replaces its result, and the next follow recomputes from the new action', () => {
    const action = { ...staleShown, action: 'sell' as const, priceText: '', priceEdited: false };
    const replaced = run(staleShown, [follow, action]);
    expect(replaced.action).toBe('sell');
    expect(replaced.priceText).toBe('');
    expect(follow(replaced)).toEqual({ ...action, priceText: '48' });
  });
  it('a count change queued before the follow keeps the count', () => {
    const count = { ...staleShown, countText: '5' };
    const result = run(staleShown, [count, follow]);
    expect(result.countText).toBe('5');
    expect(result.priceText).toBe('47');
    expect(result.priceEdited).toBe(false);
  });
  it('a count change queued after the follow keeps the count, and the next follow brings the price up to the book', () => {
    const count = { ...staleShown, countText: '5' };
    const replaced = run(staleShown, [follow, count]);
    expect(replaced.countText).toBe('5');
    expect(follow(replaced)).toEqual(form({ countText: '5', priceText: '47' }));
  });
});

describe('the panel follows through followUpdate', () => {
  // The ui package has no DOM test environment (renderToStaticMarkup runs no effects), so the effect's wiring is pinned from the source:
  // a stale `setForm(shown)` in the follow effect would overwrite a keystroke queued next to it.
  // The ui package has no Node types, so the file system comes from the running Node by its built-in lookup (as window-render.test.tsx does).
  const node = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const fs = node?.getBuiltinModule?.('node:fs') as { readFileSync(url: URL, encoding: 'utf8'): string } | undefined;
  const source = fs?.readFileSync(new URL('./TicketPanel.tsx', import.meta.url), 'utf8') ?? '';
  it('reads the panel source', () => {
    expect(source).toContain('function Panel(');
  });
  it('the follow effect calls setForm(followUpdate(...))', () => {
    expect(source).toContain('setForm(followUpdate(');
    expect(source).toMatch(/if \(shown\.priceText !== form\.priceText\) setForm\(followUpdate\(bid, ask\)\);/);
  });
  it('no setForm(shown) remains', () => {
    expect(source).not.toMatch(/setForm\(\s*shown\s*\)/);
  });
});

describe('intentOf', () => {
  const ok = (priceText: string, countText = '1', over: Partial<TicketForm> = {}) => intentOf(TICKER, form({ priceText, countText, ...over }));

  it('turns cents with 0, 1 and 2 decimals into $0.0001 units', () => {
    expect(ok('25')).toEqual({ ok: true, intent: { ticker: TICKER, side: 'yes', action: 'buy', price: 2500, count: 100 } });
    expect(ok('25.5')).toMatchObject({ ok: true, intent: { price: 2550 } });
    expect(ok('25.55')).toMatchObject({ ok: true, intent: { price: 2555 } });
    expect(ok('25.05')).toMatchObject({ ok: true, intent: { price: 2505 } });
    expect(ok('25.50')).toMatchObject({ ok: true, intent: { price: 2550 } });
  });
  it('takes the ends: 0.01 and 99.99', () => {
    expect(ok('0.01')).toMatchObject({ ok: true, intent: { price: 1 } });
    expect(ok('99.99')).toMatchObject({ ok: true, intent: { price: 9999 } });
    expect(ok('1')).toMatchObject({ ok: true, intent: { price: 100 } });
  });
  it('refuses 0, 0.00 and 100', () => {
    expect(ok('0').ok).toBe(false);
    expect(ok('0.00').ok).toBe(false);
    expect(ok('100').ok).toBe(false);
    expect(ok('100.00').ok).toBe(false);
  });
  it('refuses three decimals and junk', () => {
    for (const bad of ['25.555', '0.001', '', ' ', 'abc', '25c', '-5', '+5', '.5', '5.', '1e1', '2 5', '25,5', '0x10', '25.5.5']) {
      const r = ok(bad);
      expect(r.ok, bad).toBe(false);
    }
  });
  it('trims spaces around the price and count', () => {
    expect(ok(' 25 ', ' 2 ')).toMatchObject({ ok: true, intent: { price: 2500, count: 200 } });
  });
  it('takes whole contracts from 1 to 10,000, in 0.01 units', () => {
    expect(ok('25', '1')).toMatchObject({ ok: true, intent: { count: 100 } });
    expect(ok('25', '10')).toMatchObject({ ok: true, intent: { count: 1000 } });
    expect(ok('25', '10000')).toMatchObject({ ok: true, intent: { count: 1_000_000 } });
  });
  it('refuses a count of 0, a fraction, 10,001, a sign and junk', () => {
    for (const bad of ['0', '00', '1.5', '0.5', '10001', '-1', '', 'one', '1e2', '1,000', '9999999']) {
      expect(ok('25', bad).ok, bad).toBe(false);
    }
  });
  it('carries the side and action', () => {
    expect(ok('25', '1', { side: 'no', action: 'sell' })).toMatchObject({ ok: true, intent: { side: 'no', action: 'sell' } });
  });
  it('refuses with a plain problem naming the field, and an empty ticker with "Pick a market"', () => {
    expect(ok('x')).toMatchObject({ ok: false, problem: expect.stringContaining('Price') });
    expect(ok('25', '0')).toMatchObject({ ok: false, problem: expect.stringContaining('Contracts') });
    expect(intentOf('', form({ priceText: '25' }))).toMatchObject({ ok: false, problem: expect.stringContaining('Pick a market') });
  });
  it('gives exactly the five intent fields', () => {
    const r = ok('25');
    expect(r.ok && Object.keys(r.intent).sort()).toEqual(['action', 'count', 'price', 'side', 'ticker']);
  });
});

describe('formatters', () => {
  it('centsText: whole, half and hundredth cents', () => {
    expect(centsText(2500)).toBe('25¢');
    expect(centsText(2550)).toBe('25.5¢');
    expect(centsText(2555)).toBe('25.55¢');
    expect(centsText(2505)).toBe('25.05¢');
    expect(centsText(1)).toBe('0.01¢');
    expect(centsText(9999)).toBe('99.99¢');
    expect(centsText(100)).toBe('1¢');
  });
  it('centsText: a value that is not a price says unknown', () => {
    expect(centsText(Number.NaN)).toBe('unknown');
    expect(centsText(-1)).toBe('unknown');
    expect(centsText(2500.5)).toBe('unknown');
  });
  it('dollarsUp rounds up at the cent', () => {
    expect(dollarsUp(0)).toBe('$0.00');
    expect(dollarsUp(1)).toBe('$0.01');
    expect(dollarsUp(10_000)).toBe('$0.01');
    expect(dollarsUp(10_001)).toBe('$0.02');
    expect(dollarsUp(250_000)).toBe('$0.25');
    expect(dollarsUp(250_001)).toBe('$0.26');
    expect(dollarsUp(1_000_000)).toBe('$1.00');
  });
  it('dollarsDown rounds down at the cent', () => {
    expect(dollarsDown(0)).toBe('$0.00');
    expect(dollarsDown(9_999)).toBe('$0.00');
    expect(dollarsDown(10_000)).toBe('$0.01');
    expect(dollarsDown(259_999)).toBe('$0.25');
    expect(dollarsDown(260_000)).toBe('$0.26');
  });
  it('groups thousands', () => {
    expect(dollarsUp(1_234_567_000_000)).toBe('$1,234,567.00');
    expect(dollarsDown(5_000_000)).toBe('$5.00');
  });
  it('rounds negatives the cautious way: up toward zero for a cost, down away from zero for a gain', () => {
    expect(dollarsUp(-10_001)).toBe('−$0.01');
    expect(dollarsDown(-10_001)).toBe('−$0.02');
    expect(dollarsDown(-10_000)).toBe('−$0.01');
    expect(dollarsUp(-1)).toBe('$0.00');
  });
  it('a money value that is not a whole number says unknown', () => {
    expect(dollarsUp(Number.NaN)).toBe('unknown');
    expect(dollarsDown(Number.POSITIVE_INFINITY)).toBe('unknown');
    expect(dollarsUp(0.5)).toBe('unknown');
  });
  it('contractsText', () => {
    expect(contractsText(100)).toBe('1');
    expect(contractsText(150)).toBe('1.5');
    expect(contractsText(101)).toBe('1.01');
    expect(contractsText(1_000_000)).toBe('10000');
    expect(contractsText(0)).toBe('0');
    expect(contractsText(-5)).toBe('unknown');
  });
});

describe('summaryView', () => {
  const good = { ok: true, intent: INTENT } as const;
  const withPreview = (p: TicketPreview, intent: TicketIntent = INTENT) => ({ intent, preview: p });

  it('shows both the contracts and the dollar cost, always, with the fee, the day and the payoff', () => {
    const v = summaryView(good, withPreview(okPreview()));
    expect(v.lines).toEqual([
      'Buy YES: 1 contract at 25¢',
      'Cost: up to $0.25 for 1 contract',
      'Fee: up to $0.02',
      'Today’s cost: $1.00 → $1.27 (cap $5.00)',
      'As an order that opens a position: pays $1.00 if right, profit if right $0.73, most you can lose $0.27',
    ]);
    expect(v.warnings).toEqual([]);
    expect(v.canSend).toBe(true);
  });
  it('shows the contracts as typed in the plural, and a NO sell in words', () => {
    const intent: TicketIntent = { ticker: TICKER, side: 'no', action: 'sell', price: 4050, count: 1000 };
    const v = summaryView({ ok: true, intent }, withPreview(okPreview({ maxCost: 4_050_000 }), intent));
    expect(v.lines[0]).toBe('Sell NO: 10 contracts at 40.5¢');
    expect(v.lines[1]).toBe('Cost: up to $4.05 for 10 contracts');
  });
  it('rounds a cost and a fee up and a gain down', () => {
    const v = summaryView(good, withPreview(okPreview({ maxCost: 250_001, maxFee: 1, payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 749_999, maxLoss: 250_002 } })));
    expect(v.lines[1]).toBe('Cost: up to $0.26 for 1 contract');
    expect(v.lines[2]).toBe('Fee: up to $0.01');
    expect(v.lines[4]).toContain('profit if right $0.74');
    expect(v.lines[4]).toContain('most you can lose $0.26');
  });
  it('labels the payoff as for an order that opens a position', () => {
    expect(summaryView(good, withPreview(okPreview())).lines[4]).toMatch(/^As an order that opens a position/);
  });
  it('says plainly when the payoff is withheld, and why', () => {
    const a = summaryView(good, withPreview(okPreview({ payoff: { kind: 'withheld', reason: 'not-one-dollar' } })));
    expect(a.lines[4]).toBe('Payout, profit and loss are withheld: this market does not pay $1 a contract');
    const b = summaryView(good, withPreview(okPreview({ payoff: { kind: 'withheld', reason: 'payout-unknown' } })));
    expect(b.lines[4]).toBe('Payout, profit and loss are withheld: improvedbroccoli cannot tell what this market pays');
    const c = summaryView(good, withPreview(okPreview({ payoff: { kind: 'withheld', reason: 'KXTEST-26NOV21-B1 12345678' } })));
    expect(c.lines[4]).toBe('Payout, profit and loss are withheld: the reason is not known to this window');
    expect(a.canSend).toBe(true);
  });
  it('a missing, null, string or unrecognised payoff reads "could not be read", warns, and turns Send off, never throwing', () => {
    const { payoff: _dropped, ...noPayoff } = okPreview();
    const cases: Ok[] = [
      noPayoff as unknown as Ok,
      okPreview({ payoff: null as never }),
      okPreview({ payoff: 'value' as never }),
      okPreview({ payoff: 7 as never }),
      okPreview({ payoff: {} as never }),
      okPreview({ payoff: { kind: 'sideways' } as never }),
    ];
    for (const c of cases) {
      const v = summaryView(good, withPreview(c));
      expect(v.lines[4], JSON.stringify(c.payoff)).toBe('Payout, profit and loss could not be read');
      expect(v.warnings, JSON.stringify(c.payoff)).toEqual(['Some of the figures could not be read, so Send is off.']);
      expect(v.canSend, JSON.stringify(c.payoff)).toBe(false);
    }
  });
  it('warns when the order would cross with post-only on, and does not allow Send', () => {
    const v = summaryView(good, withPreview(okPreview({ wouldCross: true })), true);
    expect(v.warnings).toEqual(['This order would fill at once, and post-only is on, so it would be refused. Turn post-only off or change the price.']);
    expect(v.canSend).toBe(false);
    expect(v.lines.length).toBe(5);
  });
  it('warns when over the day’s cap, and does not allow Send', () => {
    const v = summaryView(good, withPreview(okPreview({ overCap: true, dayCostAfter: 5_500_000 })));
    expect(v.warnings).toEqual(['This order is over today’s cost cap and would be refused.']);
    expect(v.canSend).toBe(false);
  });
  it('gives both warnings when it crosses with post-only on and is over the cap', () => {
    const v = summaryView(good, withPreview(okPreview({ overCap: true, wouldCross: true })), true);
    expect(v.warnings.length).toBe(2);
    expect(v.canSend).toBe(false);
  });
  it('a resting order shows no price band line and Send is not held by one, whatever the book (fluffyfiesta\'s decision 15, cut 3)', () => {
    const v = summaryView(good, withPreview(okPreview()));
    expect(v.lines).toHaveLength(5);
    expect(v.lines[3]).toMatch(/^Today’s cost/);
    expect(v.lines[4]).toMatch(/^As an order that opens a position/);
    expect(v.lines.join('\n')).not.toMatch(/band/i);
    expect(v.warnings).toEqual([]);
    expect(v.canSend).toBe(true);
    // A band an older core might still send is ignored: it neither shows nor switches Send off, and no warning asks to confirm.
    for (const band of [{ kind: 'unreadable' }, { kind: 'no-centre' }, { kind: 'confirm', low: 4000, high: 6000 }, { kind: 'outside', low: 4000, high: 6000 }, null, 'x']) {
      const old = summaryView(good, withPreview({ ...okPreview(), band } as never));
      expect(old, JSON.stringify(band)).toEqual(v);
    }
    expect(v.warnings.join(' ')).not.toContain('confirm');
  });
  it('Send stays off for a crossing order with post-only on, an over-cap one or an unreadable figure, the switches a resting order keeps', () => {
    expect(summaryView(good, withPreview(okPreview({ wouldCross: true })), true).canSend).toBe(false);
    expect(summaryView(good, withPreview(okPreview({ overCap: true }))).canSend).toBe(false);
    expect(summaryView(good, withPreview(okPreview({ maxFee: 0.5 }))).canSend).toBe(false);
    expect(summaryView(good, withPreview(okPreview({ wouldCross: 'no' as never }))).canSend).toBe(false);
  });
  describe('the post-only toggle (fluffyfiesta\'s decision 15, cut 4; fluffyfiesta\'s decision 28 point 4)', () => {
    const FILLS = 'This order would fill at once, all or part, at your price or better, paying the taker’s fee; any part not filled rests at your price.';
    const REFUSED = 'This order would fill at once, and post-only is on, so it would be refused. Turn post-only off or change the price.';
    const crossing = withPreview(okPreview({ wouldCross: true }));
    const resting = withPreview(okPreview({ wouldCross: false }));

    it('off and crossing: one more line, after the payoff, not a warning, and Send stays on', () => {
      const v = summaryView(good, crossing, false);
      expect(v.lines).toEqual([...summaryView(good, resting, false).lines, FILLS]);
      expect(v.warnings).toEqual([]);
      expect(v.canSend).toBe(true);
    });
    it('on and crossing: the warning, no extra line, and Send is off', () => {
      const v = summaryView(good, crossing, true);
      expect(v.lines).toHaveLength(5);
      expect(v.lines).not.toContain(FILLS);
      expect(v.warnings).toEqual([REFUSED]);
      expect(v.canSend).toBe(false);
    });
    it('not crossing: neither the line nor the warning, on or off, and Send is on', () => {
      for (const on of [true, false]) {
        const v = summaryView(good, resting, on);
        expect(v.lines, String(on)).toHaveLength(5);
        expect(v.lines, String(on)).not.toContain(FILLS);
        expect(v.warnings, String(on)).toEqual([]);
        expect(v.canSend, String(on)).toBe(true);
      }
    });
    it('only an explicit false is off: absent or anything else is post-only, so a crossing order keeps Send off', () => {
      expect(summaryView(good, crossing)).toEqual(summaryView(good, crossing, true));
      for (const odd of [undefined, null, 0, '', 'false', {}] as unknown[]) {
        const v = summaryView(good, crossing, odd as boolean);
        expect(v.canSend, String(odd)).toBe(false);
        expect(v.warnings, String(odd)).toEqual([REFUSED]);
      }
    });
    it('turning it off releases nothing else: over the cap, an unreadable figure or an unread crossing flag keeps Send off', () => {
      const over = summaryView(good, withPreview(okPreview({ wouldCross: true, overCap: true })), false);
      expect(over.canSend).toBe(false);
      expect(over.warnings).toEqual(['This order is over today’s cost cap and would be refused.']);
      expect(over.lines).toContain(FILLS);
      expect(summaryView(good, withPreview(okPreview({ wouldCross: true, maxFee: 0.5 })), false).canSend).toBe(false);
      expect(summaryView(good, withPreview(okPreview({ wouldCross: true, overCap: 'no' as never })), false).canSend).toBe(false);
      for (const odd of [undefined, null, 1, 'yes', 'no', {}] as unknown[]) {
        for (const on of [true, false]) {
          const v = summaryView(good, withPreview(okPreview({ wouldCross: odd as never })), on);
          expect(v.canSend, `${String(odd)} ${on}`).toBe(false);
          expect(v.lines, `${String(odd)} ${on}`).not.toContain(FILLS);
          expect(v.warnings, `${String(odd)} ${on}`).toEqual(['Some of the figures could not be read, so Send is off.']);
        }
      }
    });
    it('a preview for another intent, or none, keeps Send off whatever the toggle', () => {
      const other: TicketIntent = { ...INTENT, price: 2600 };
      expect(summaryView(good, withPreview(okPreview({ wouldCross: true }), other), false).canSend).toBe(false);
      expect(summaryView(good, undefined, false).canSend).toBe(false);
      expect(summaryView(good, withPreview({ kind: 'unavailable', reason: 'no-live-book' }), false).canSend).toBe(false);
    });
  });
  it('an unavailable preview shows why and no figures, and does not allow Send', () => {
    const v = summaryView(good, withPreview({ kind: 'unavailable', reason: 'no-live-book' }));
    expect(v.lines).toEqual([]);
    expect(v.warnings).toEqual(['No cost can be shown: there is no live book for this market, or none heard from in the last 30 seconds.']);
    expect(v.canSend).toBe(false);
  });
  it('an unavailable reason that is not known shows its code in the fixed frame', () => {
    const v = summaryView(good, withPreview({ kind: 'unavailable', reason: 'weird-thing' }));
    expect(v.warnings).toEqual(['No cost can be shown: refused (weird-thing).']);
  });
  it('a preview with no answer says the core did not answer, not that anything may have gone', () => {
    const v = summaryView(good, withPreview({ kind: 'unavailable', reason: 'no-answer' }));
    expect(v).toEqual({ lines: [], warnings: ['No cost can be shown: the core did not answer.'], canSend: false });
  });
  it('the ticket’s own refusals read in plain words in a preview', () => {
    expect(summaryView(good, withPreview({ kind: 'unavailable', reason: 'not-available' })).warnings).toEqual(['No cost can be shown: the ticket is not available yet.']);
    expect(summaryView(good, withPreview({ kind: 'unavailable', reason: 'busy-previews' })).warnings).toEqual(['No cost can be shown: too many previews at once.']);
    expect(summaryView(good, withPreview({ kind: 'unavailable', reason: 'invalid' })).warnings).toEqual(['No cost can be shown: the request was not valid.']);
    expect(summaryView(good, withPreview({ kind: 'unavailable', reason: 'no-order-group' }))).toEqual({
      lines: [],
      warnings: ['No cost can be shown: improvedbroccoli has no order group for this market’s exchange shard (it keeps them on shards 0, 2 and 3, and the market must say which shard it is on).'],
      canSend: false,
    });
  });
  it('does not allow Send when any figure of an ok preview is not a whole number', () => {
    const bad: Partial<Ok>[] = [
      { maxCost: 250_000.5 },
      { maxFee: Number.NaN },
      { dayCostBefore: Number.POSITIVE_INFINITY },
      { dayCostAfter: 1.5 },
      { dayCap: Number.MAX_SAFE_INTEGER + 2 },
      { payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 0.5, maxLoss: 267_500 } },
    ];
    for (const over of bad) {
      const v = summaryView(good, withPreview(okPreview(over)));
      expect(v.canSend, JSON.stringify(over)).toBe(false);
      expect(v.warnings).toContain('Some of the figures could not be read, so Send is off.');
    }
  });
  it('a withheld payoff does not stop Send when the cost figures are whole numbers', () => {
    expect(summaryView(good, withPreview(okPreview({ payoff: { kind: 'withheld', reason: 'not-one-dollar' } }))).canSend).toBe(true);
  });
  it('no preview yet says it is being worked out and does not allow Send', () => {
    const v = summaryView(good, undefined);
    expect(v).toEqual({ lines: [], warnings: ['Working out the cost…'], canSend: false });
  });
  it('a preview for another intent is never shown and never allows Send, in each of the five fields', () => {
    const others: TicketIntent[] = [
      { ...INTENT, ticker: 'KXOTHER-26NOV21-B2' },
      { ...INTENT, side: 'no' },
      { ...INTENT, action: 'sell' },
      { ...INTENT, price: 2501 },
      { ...INTENT, count: 200 },
    ];
    for (const stale of others) {
      const v = summaryView(good, withPreview(okPreview(), stale));
      expect(v, JSON.stringify(stale)).toEqual({ lines: [], warnings: ['Working out the cost…'], canSend: false });
    }
  });
  it('a bad intent shows its problem and does not allow Send, whatever preview is held', () => {
    const v = summaryView({ ok: false, problem: 'Price: type cents.' }, withPreview(okPreview()));
    expect(v).toEqual({ lines: [], warnings: ['Price: type cents.'], canSend: false });
  });

  describe('while the caps are lifted (KaDesk\'s decision 59)', () => {
    // A lift ending at a local 14:05: the window says it in the PC's local time.
    const UNTIL = new Date(2026, 10, 22, 14, 5, 30).getTime();
    // The day line says "tomorrow" by the real clock's local date, so the clock is fixed: 09:00 on the lift's own day.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 10, 22, 9, 0, 0));
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const five: TicketIntent = { ...INTENT, count: 500 };
    const view = (over: Partial<Ok> = {}, intent: TicketIntent = INTENT) => summaryView({ ok: true, intent }, withPreview(okPreview({ capsLiftedUntil: UNTIL, ...over }), intent));

    it('replaces the cap with the lift in the day line, and nothing else changes', () => {
      const v = view();
      expect(v.lines[3]).toBe('Today’s cost: $1.00 → $1.27 (caps lifted until 14:05)');
      expect(v.lines.filter((l, i) => i !== 3)).toEqual(summaryView(good, withPreview(okPreview())).lines.filter((l, i) => i !== 3));
      expect(v.lines.join('\n')).not.toContain('(cap ');
      expect(v.warnings).toEqual([]);
      expect(v.canSend).toBe(true);
    });

    it('adds "tomorrow" when the lift ends on a later local date, in the day line and the note', () => {
      vi.setSystemTime(new Date(2026, 10, 21, 14, 30, 0));
      expect(view().lines[3]).toBe('Today’s cost: $1.00 → $1.27 (caps lifted until 14:05 tomorrow)');
      expect(view({}, five).warnings[0]).toContain('caps are lifted until 14:05 tomorrow, so');
      vi.setSystemTime(new Date(2026, 10, 22, 0, 0, 1));
      expect(view().lines[3]).toBe('Today’s cost: $1.00 → $1.27 (caps lifted until 14:05)');
    });

    it('allows more than 1 contract and says plainly what is not checked, and what still is', () => {
      const v = view({}, five);
      expect(v.lines[0]).toBe('Buy YES: 5 contracts at 25¢');
      expect(v.warnings).toHaveLength(1);
      expect(v.warnings[0]).toContain('caps are lifted until 14:05');
      expect(v.warnings[0]).toContain('more than 1 contract is allowed');
      expect(v.warnings[0]).toContain('one order is at most 100 contracts while the caps are lifted');
      expect(v.warnings[0]).toContain('the day’s, market, event and open-orders caps do not apply');
      expect(v.warnings[0]).toContain('Never-flip still applies');
      expect(v.warnings[0]).not.toContain('band');
      expect(v.warnings[0]).toContain('if the lift ends first the order is refused');
      expect(v.canSend).toBe(true);
    });

    it('does not add that note for one contract', () => {
      expect(view().warnings).toEqual([]);
    });

    it('still turns Send off for a crossing order with post-only on, or an unreadable figure', () => {
      expect(view({ wouldCross: true }, five).canSend).toBe(false);
      expect(view({ dayCostAfter: 0.5 }, five).canSend).toBe(false);
    });

    it('follows the core: an over-cap flag still blocks, though the core sets none while lifted', () => {
      expect(view({ overCap: true }, five).canSend).toBe(false);
    });

    it('shows the cap, as when the caps hold, when the lift is absent or unreadable', () => {
      for (const odd of [undefined, null, 0, -5, Number.NaN, Infinity, 1.5, '14:05', {}, true]) {
        const v = view({ capsLiftedUntil: odd as never }, five);
        expect(v.lines[3], String(odd)).toBe('Today’s cost: $1.00 → $1.27 (cap $5.00)');
        expect(v.warnings, String(odd)).toEqual([]);
      }
    });

    it('writes the time in the PC’s local time with two digits each', () => {
      expect(clockText(new Date(2026, 10, 22, 9, 3).getTime())).toBe('09:03');
      expect(clockText(new Date(2026, 10, 22, 23, 59, 59).getTime())).toBe('23:59');
      expect(clockText(new Date(2026, 10, 22, 0, 0).getTime())).toBe('00:00');
      for (const odd of [undefined, null, 0, -1, Number.NaN, 'x', 1e300]) expect(clockText(odd)).toBeNull();
    });

    it('clockUntilText adds " tomorrow" only for a later local date than the one given', () => {
      const at = (d: number, h: number, mi: number) => new Date(2026, 10, d, h, mi).getTime();
      expect(clockUntilText(at(22, 9, 15), at(22, 8, 0))).toBe('09:15');
      expect(clockUntilText(at(23, 9, 15), at(22, 11, 0))).toBe('09:15 tomorrow');
      expect(clockUntilText(at(23, 9, 15), at(22, 23, 59))).toBe('09:15 tomorrow');
      expect(clockUntilText(at(23, 9, 15), at(23, 0, 0))).toBe('09:15');
      expect(clockUntilText(at(21, 9, 15), at(22, 8, 0))).toBe('09:15');
      for (const odd of [undefined, null, 0, -1, Number.NaN, 'x', 1e300]) expect(clockUntilText(odd, at(22, 8, 0))).toBeNull();
    });
  });
});

describe('countOf (the count as typed, which intentOf and a move share)', () => {
  // The same texts intentOf's tests use, and the count each one gives (0.01-contract units), or null where intentOf refuses it.
  const GOOD: [string, number][] = [
    ['1', 100],
    ['2', 200],
    ['5', 500],
    ['10', 1000],
    ['10000', 1_000_000],
    [' 2 ', 200],
  ];
  const BAD = ['0', '00', '1.5', '0.5', '10001', '-1', '', ' ', 'one', '1e2', '1,000', '9999999', '+1', '0x10'];

  it('gives whole contracts from 1 to 10,000 in 0.01 units, with spaces trimmed', () => {
    for (const [text, count] of GOOD) expect(countOf(text), text).toBe(count);
  });
  it('is null for 0, a fraction, more than 10,000, a sign and junk', () => {
    for (const text of BAD) expect(countOf(text), text).toBeNull();
  });
  it('is null for anything that is not text', () => {
    for (const odd of [undefined, null, 1, 100, {}, ['1']] as unknown[]) expect(countOf(odd as string), String(odd)).toBeNull();
  });
  it('is the count intentOf puts in the intent, and null exactly where intentOf refuses the count', () => {
    for (const text of [...GOOD.map(([t]) => t), ...BAD]) {
      const r = intentOf(TICKER, form({ priceText: '25', countText: text }));
      const count = countOf(text);
      if (count === null) expect(r, text).toMatchObject({ ok: false, problem: expect.stringContaining('Contracts') });
      else expect(r, text).toEqual({ ok: true, intent: { ...INTENT, count } });
    }
  });
});

describe('the count while the caps are lifted', () => {
  it('is whole contracts up to 10,000 in the window; the limits that bind are the core’s, which follow the lift', () => {
    const ok = (countText: string) => intentOf(TICKER, form({ priceText: '25', countText }));
    expect(ok('5')).toEqual({ ok: true, intent: { ...INTENT, count: 500 } });
    expect(ok('10000')).toMatchObject({ ok: true });
    expect(ok('10001')).toMatchObject({ ok: false });
    expect(ok('0')).toMatchObject({ ok: false });
  });
});

describe('stateView', () => {
  const state = (over: Partial<TicketState> = {}): TicketState => ({ position: 0, orders: [], others: 0, elsewhere: [], offered: 0, ...over });
  const away = (side: 'yes' | 'no', action: 'buy' | 'sell', price: number, count = 100, st = 'resting') => ({ side, action, price, count, state: st });

  it('a YES position', () => {
    expect(stateView(state({ position: 100 }))).toMatchObject({ position: '+1 YES', canClose: true, closeNote: null });
    expect(stateView(state({ position: 1000 }))).toMatchObject({ position: '+10 YES', canClose: true, closeNote: null });
  });
  it('a NO position, with its signed figure', () => {
    expect(stateView(state({ position: -100 }))).toMatchObject({ position: '1 NO (−1)', canClose: true, closeNote: null });
    expect(stateView(state({ position: -250 }))).toMatchObject({ position: '2.5 NO (−2.5)', canClose: true });
  });
  it('flat can not be closed and has no note', () => {
    expect(stateView(state({ position: 0 }))).toMatchObject({ position: 'flat', canClose: false, closeNote: null });
  });
  it('an unknown position can not be closed and has no note', () => {
    expect(stateView(state({ position: null }))).toMatchObject({ position: 'position unknown', canClose: false, closeNote: null });
    expect(stateView(state({ position: 1.5 }))).toMatchObject({ position: 'position unknown', canClose: false, closeNote: null });
    expect(stateView(state({ position: Number.NaN }))).toMatchObject({ position: 'position unknown', canClose: false, closeNote: null });
  });
  it('a position of at least one contract with a fraction can be closed for its whole contracts, and the note says so', () => {
    expect(stateView(state({ position: 150 }))).toEqual(
      expect.objectContaining({
        position: '+1.5 YES',
        canClose: true,
        closeNote: 'a fraction of a contract is held: the Close closes the whole contracts (1); the fraction is closed on Kalshi’s site',
      }),
    );
    expect(stateView(state({ position: -250 })).closeNote).toBe(
      'a fraction of a contract is held: the Close closes the whole contracts (2); the fraction is closed on Kalshi’s site',
    );
    expect(stateView(state({ position: 101 })).closeNote).toContain('(1)');
    expect(stateView(state({ position: 1099 })).closeNote).toContain('(10)');
  });
  it('under one contract is shown, can not be closed, and the note says to use Kalshi’s site', () => {
    for (const position of [50, -50, 1, -99]) {
      const v = stateView(state({ position }));
      expect(v.canClose, String(position)).toBe(false);
      expect(v.closeNote, String(position)).toBe('only a fraction of a contract is held: close it on Kalshi’s site');
    }
    expect(stateView(state({ position: 50 })).position).toBe('+0.5 YES');
  });
  it('no state is an unknown position, orders not known yet, with nothing offered', () => {
    expect(stateView(undefined)).toEqual({
      position: 'position unknown',
      canClose: false,
      closeNote: null,
      ordersKnown: false,
      orders: [],
      elsewhere: [],
      elsewhereMore: null,
      offered: 0,
    });
    expect(stateView(null as never).ordersKnown).toBe(false);
  });
  it('a state, even with no orders, has its orders known', () => {
    expect(stateView(state({ orders: [] }))).toMatchObject({ ordersKnown: true, orders: [] });
    expect(stateView(state({ orders: undefined as never }))).toMatchObject({ ordersKnown: true, orders: [] });
  });
  it('skips a null or malformed order and keeps the rest, never throwing', () => {
    const good = { orderKey: 'k-good', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' } as const;
    const junk: unknown[] = [
      null,
      undefined,
      7,
      'order',
      {},
      { ...good, orderKey: 5 },
      { ...good, orderKey: '' },
      { ...good, side: 'maybe' },
      { ...good, action: 'hold' },
      { ...good, price: '2500' },
      { ...good, price: 0 },
      { ...good, price: 10_000 },
      { ...good, price: 25.5 },
      { ...good, count: -1 },
      { ...good, count: Number.NaN },
    ];
    const v = stateView(state({ orders: [junk[0], good, ...junk.slice(1)] as never }));
    expect(v.orders).toEqual([{ key: 'k-good', text: 'Buy YES 1 @ 25¢ · resting' }]);
    expect(v.ordersKnown).toBe(true);
  });
  it('an order state that is not a string shows as open', () => {
    const v = stateView(state({ orders: [{ orderKey: 'k', side: 'yes', action: 'buy', price: 2500, count: 100, state: 5 as never }] }));
    expect(v.orders[0]?.text).toBe('Buy YES 1 @ 25¢ · open');
  });
  it('lists the orders in the order given, keyed by their key, without the key in the text', () => {
    const v = stateView(
      state({
        orders: [
          { orderKey: 'k-one-0123456789', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' },
          { orderKey: 'k-two-0123456789', side: 'no', action: 'sell', price: 6050, count: 250, state: 'pending' },
        ],
      }),
    );
    expect(v.orders).toEqual([
      { key: 'k-one-0123456789', text: 'Buy YES 1 @ 25¢ · resting' },
      { key: 'k-two-0123456789', text: 'Sell NO 2.5 @ 60.5¢ (same as buy YES @ 39.5¢) · pending' },
    ]);
  });
  it('a sell adds the other side’s reading (the NO terms of a YES sell), and a buy does not', () => {
    const text = (side: 'yes' | 'no', action: 'buy' | 'sell', price: number) =>
      stateView(state({ orders: [{ orderKey: 'k', side, action, price, count: 100, state: 'resting' }] })).orders[0]?.text;
    expect(text('yes', 'sell', 6000)).toBe('Sell YES 1 @ 60¢ (same as buy NO @ 40¢) · resting');
    expect(text('no', 'sell', 4000)).toBe('Sell NO 1 @ 40¢ (same as buy YES @ 60¢) · resting');
    expect(text('yes', 'sell', 1)).toBe('Sell YES 1 @ 0.01¢ (same as buy NO @ 99.99¢) · resting');
    expect(text('yes', 'sell', 9999)).toBe('Sell YES 1 @ 99.99¢ (same as buy NO @ 0.01¢) · resting');
    expect(text('yes', 'buy', 6000)).toBe('Buy YES 1 @ 60¢ · resting');
    expect(text('no', 'buy', 4000)).toBe('Buy NO 1 @ 40¢ · resting');
  });
  it('an order state that is not plain words shows as open', () => {
    const v = stateView(state({ orders: [{ orderKey: 'k', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'ID-123456789012' }] }));
    expect(v.orders[0]?.text).toBe('Buy YES 1 @ 25¢ · open');
  });
  it('with no order listed, says how many orders were placed elsewhere', () => {
    expect(stateView(state({ others: 0 })).elsewhereMore).toBeNull();
    expect(stateView(state({ others: 1 })).elsewhereMore).toBe('1 order placed elsewhere also rests here');
    expect(stateView(state({ others: 2 })).elsewhereMore).toBe('2 orders placed elsewhere also rest here');
    expect(stateView(state({ others: 2 })).elsewhere).toEqual([]);
  });
  it('an `others` that is not a positive whole number counts as none', () => {
    for (const others of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined, '2', null]) {
      expect(stateView(state({ others: others as never })).elsewhereMore, String(others)).toBeNull();
      expect(stateView(state({ others: others as never, elsewhere: [away('yes', 'buy', 2500)] })).elsewhereMore, String(others)).toBeNull();
    }
  });
  it('lists each order placed elsewhere in the own orders’ row text, in the order given, without a key', () => {
    const v = stateView(
      state({
        others: 3,
        elsewhere: [away('yes', 'buy', 2500), away('yes', 'sell', 6000, 250, 'pending'), away('no', 'sell', 4000)],
      }),
    );
    expect(v.elsewhere).toEqual([
      'Buy YES 1 @ 25¢ · resting',
      'Sell YES 2.5 @ 60¢ (same as buy NO @ 40¢) · pending',
      'Sell NO 1 @ 40¢ (same as buy YES @ 60¢) · resting',
    ]);
    expect(v.elsewhereMore).toBeNull();
    expect(v.orders).toEqual([]);
  });
  it('the orders placed elsewhere read like the own orders', () => {
    const own = stateView(state({ orders: [{ orderKey: 'k', ...away('yes', 'sell', 6000) }] })).orders[0]?.text;
    expect(stateView(state({ others: 1, elsewhere: [away('yes', 'sell', 6000)] })).elsewhere[0]).toBe(own);
  });
  it('says how many more are placed elsewhere than are listed', () => {
    expect(stateView(state({ others: 4, elsewhere: [away('yes', 'buy', 2500)] })).elsewhereMore).toBe('and 3 more placed elsewhere');
    expect(stateView(state({ others: 2, elsewhere: [away('yes', 'buy', 2500)] })).elsewhereMore).toBe('and 1 more placed elsewhere');
    expect(stateView(state({ others: 1, elsewhere: [away('yes', 'buy', 2500)] })).elsewhereMore).toBeNull();
    expect(stateView(state({ others: 0, elsewhere: [away('yes', 'buy', 2500)] })).elsewhereMore).toBeNull();
  });
  it('counts the more against the rows listed, not the rows received', () => {
    const v = stateView(state({ others: 3, elsewhere: [away('yes', 'buy', 2500), { nonsense: true } as never] }));
    expect(v.elsewhere).toEqual(['Buy YES 1 @ 25¢ · resting']);
    expect(v.elsewhereMore).toBe('and 2 more placed elsewhere');
  });
  it('skips a malformed row placed elsewhere and keeps the rest; not an array gives none, never throwing', () => {
    const good = away('yes', 'buy', 2500);
    const junk: unknown[] = [null, undefined, 7, 'order', {}, { ...good, side: 'maybe' }, { ...good, action: 'hold' }, { ...good, price: '2500' }, { ...good, price: 0 }, { ...good, price: 10_000 }, { ...good, price: 25.5 }, { ...good, count: -1 }, { ...good, count: Number.NaN }];
    const v = stateView(state({ others: junk.length + 1, elsewhere: [junk[0], good, ...junk.slice(1)] as never }));
    expect(v.elsewhere).toEqual(['Buy YES 1 @ 25¢ · resting']);
    expect(v.elsewhereMore).toBe(`and ${junk.length} more placed elsewhere`);
    for (const elsewhere of [undefined, null, 'rows', 5, {}]) {
      const w = stateView(state({ others: 2, elsewhere: elsewhere as never }));
      expect(w.elsewhere, String(elsewhere)).toEqual([]);
      expect(w.elsewhereMore, String(elsewhere)).toBe('2 orders placed elsewhere also rest here');
    }
  });
  it('a row placed elsewhere that carries a key still shows no key, and a state shown for it is plain words', () => {
    const v = stateView(state({ others: 1, elsewhere: [{ ...away('yes', 'buy', 2500), orderKey: 'KEY-0123456789abcdef' } as never] }));
    expect(v.elsewhere).toEqual(['Buy YES 1 @ 25¢ · resting']);
    const w = stateView(state({ others: 1, elsewhere: [away('yes', 'buy', 2500, 100, 'ID-123456789012')] }));
    expect(w.elsewhere).toEqual(['Buy YES 1 @ 25¢ · open']);
  });
  it('offers the cancelled closing orders that can be put back', () => {
    expect(stateView(state({ offered: 0 })).offered).toBe(0);
    expect(stateView(state({ offered: 3 })).offered).toBe(3);
    expect(stateView(state({ offered: -1 })).offered).toBe(0);
    expect(stateView(state({ offered: 1.5 })).offered).toBe(0);
  });
});

describe('result texts', () => {
  it('placeText', () => {
    expect(placeText({ kind: 'placed' }, true)).toBe('Placed: it rests on the book until it fills or you cancel it.');
    expect(placeText({ kind: 'refused', reason: 'stopping' })).toBe('Not placed: the kill switch is stopping: no new order goes until its press ends (a few seconds).');
    expect(placeText({ kind: 'refused', reason: 'not-sent' })).toBe('Not placed: the request was not sent: nothing reached Kalshi.');
    expect(placeText({ kind: 'not-placed', code: 'off-grid' })).toBe('Not placed: the price is not on this market’s price grid.');
    expect(placeText({ kind: 'not-placed', code: 'something-new' })).toBe('Not placed: refused (something-new).');
    expect(placeText({ kind: 'unknown' })).toBe('The order may have gone. Look at the orders list before trying again.');
  });
  it('placeText for an order sent with post-only off does not say it rests whole (fluffyfiesta\'s decision 15, cut 4)', () => {
    expect(placeText({ kind: 'placed' }, false)).toBe('Placed: any part that did not fill at once rests until it fills or you cancel it.');
    expect(placeText({ kind: 'placed' }, true)).toBe('Placed: it rests on the book until it fills or you cancel it.');
    // The other results read the same either way.
    for (const r of [{ kind: 'refused', reason: 'stopping' }, { kind: 'not-placed', code: 'off-grid' }, { kind: 'unknown' }] as const) {
      expect(placeText(r, false)).toBe(placeText(r, true));
    }
  });
  it('placeText without the flag, or with anything but an exact true, gives the careful words, true either way (fluffyfiesta\'s decision 15, cut 4)', () => {
    const careful = 'Placed: any part that did not fill at once rests until it fills or you cancel it.';
    expect(placeText({ kind: 'placed' })).toBe(careful);
    for (const odd of [undefined, null, 0, 1, 'true', {}] as unknown[]) expect(placeText({ kind: 'placed' }, odd as boolean), String(odd)).toBe(careful);
  });
  it('the would-cross refusal says post-only is on, and how to get past it', () => {
    expect(placeText({ kind: 'refused', reason: 'would-cross' })).toBe('Not placed: the order would fill at once and post-only is on. Turn post-only off or change the price.');
  });
  it('cancelText', () => {
    expect(cancelText({ kind: 'canceled' })).toBe('Cancelled.');
    expect(cancelText({ kind: 'not-confirmed' })).toContain('may still rest');
    expect(cancelText({ kind: 'not-sent', reason: 'ended' })).toBe('The cancel was not sent: the order has already ended.');
    expect(cancelText({ kind: 'not-sent', reason: 'not-sent' })).toContain('nothing reached Kalshi');
  });
  it('closeText for a refusal', () => {
    expect(closeText({ kind: 'refused', reason: 'busy' })).toBe('Not closed: improvedbroccoli is busy with another close.');
    expect(closeText({ kind: 'refused', reason: 'in-flight' })).toBe('Not closed: an order is still on its way.');
  });
  it('closeText for flat', () => {
    expect(closeText({ kind: 'flat', fractionLeft: false })).toBe('Already flat: nothing to close.');
    expect(closeText({ kind: 'flat', fractionLeft: true })).toBe('Nothing more improvedbroccoli can close: less than a whole contract is left. Close it on Kalshi’s site.');
  });
  it('never says a fraction "cannot be closed": it can, on Kalshi’s site (the checkpoint of 2026-11-20)', () => {
    const texts = [
      closeText({ kind: 'flat', fractionLeft: true }),
      ...[
        [200, 34],
        [0, 50],
        [100, 150],
        [0, 150],
        [null, null],
      ].map(([filled, left]) => closeText({ kind: 'placed', filled: filled ?? null, left: left ?? null, fractionLeft: true, putBack: 0 })),
    ];
    for (const t of texts) {
      expect(t).not.toContain('cannot be closed');
      expect(t).toContain('Kalshi’s site');
    }
  });
  it('closeText for blocked says an order improvedbroccoli did not place must be cancelled on Kalshi’s site', () => {
    const t = closeText({ kind: 'blocked' });
    expect(t).toContain('did not place');
    expect(t).toContain('Cancel it on Kalshi’s site');
  });
  it('closeText for not placed, with the put-back offer', () => {
    expect(closeText({ kind: 'not-placed', reason: 'slippage', putBack: 0 })).toBe('The close was not placed: the price moved more than 3 ticks before the order went; the order wasn’t sent.');
    expect(closeText({ kind: 'not-placed', reason: 'no-price', putBack: 1 })).toBe('The close was not placed: there is no price to close at. 1 cancelled order can be put back.');
    expect(closeText({ kind: 'not-placed', reason: 'no-price', putBack: 2 })).toContain('2 cancelled orders can be put back');
  });
  it('closeText for unknown says it may have gone, to check the position before closing again or putting orders back', () => {
    const t = closeText({ kind: 'unknown', putBack: 2 });
    expect(t).toContain('may have gone');
    expect(t).toContain('Check the position before closing again or putting orders back');
    expect(t).not.toContain('put back.');
  });
  it('closeText for placed says what really happened: the close is immediate-or-cancel, so it has ended', () => {
    const placed = (filled: number | null, left: number | null, fractionLeft = false) =>
      closeText({ kind: 'placed', filled, left, fractionLeft, putBack: 0 });
    expect(placed(0, 100)).toBe('The close filled nothing and has ended. The position is unchanged (1 left).');
    expect(placed(0, 150)).toBe('The close filled nothing and has ended. The position is unchanged (1.5 left). The fraction of a contract is closed on Kalshi’s site.');
    expect(placed(0, 0)).toBe('The close filled nothing and has ended. The position is flat.');
    // under a whole contract left: the Close can't take it, so never "close again"
    expect(placed(50, 50)).toBe('Closed 0.5 contracts; 0.5 left. The rest of the close has ended. Less than a whole contract stays open: close it on Kalshi’s site.');
    expect(placed(100, 200)).toBe('Closed 1 contract; 2 left. The rest of the close has ended. Close again to finish.');
    expect(placed(100, 0)).toBe('Closed and filled.');
    expect(placed(null, null)).toBe('Close placed. Check the position.');
    expect(placed(null, 100)).toBe('Close placed. Check the position.');
    // a figure that is not a whole number is treated as not known
    expect(placed(1.5, 0)).toBe('Close placed. Check the position.');
    expect(placed(-1, 0)).toBe('Close placed. Check the position.');
    expect(placed(100, null)).toBe('Closed 1 contract. The rest of the close has ended. Check the position.');
    expect(placed(0, null)).toBe('The close filled nothing and has ended. Check the position.');
    expect(placed(100, 1.5)).toBe('Closed 1 contract. The rest of the close has ended. Check the position.');
    // never the old "left to fill": nothing is left resting
    for (const t of [placed(0, 100), placed(50, 50), placed(100, 0), placed(null, null)]) expect(t).not.toContain('left to fill');
  });
  it('closeText for placed says what is left by what is left: the fraction for Kalshi’s site, "close again" only for whole contracts', () => {
    const placed = (filled: number | null, left: number | null) => closeText({ kind: 'placed', filled, left, fractionLeft: true, putBack: 0 });
    const under = ' Less than a whole contract stays open: close it on Kalshi’s site.';
    // the checkpoint of 2026-11-20: 2.34 held, the 2 whole contracts closed
    expect(placed(200, 34)).toBe(`Closed 2 contracts; 0.34 left. The rest of the close has ended.${under}`);
    expect(placed(100, 50)).toBe(`Closed 1 contract; 0.5 left. The rest of the close has ended.${under}`);
    expect(placed(0, 50)).toBe(`The close filled nothing and has ended. The position is unchanged (0.5 left).${under}`);
    // at least a whole contract and a fraction left: the Close takes the whole contracts, the site the fraction
    expect(placed(100, 150)).toBe('Closed 1 contract; 1.5 left. The rest of the close has ended. Close again for the whole contracts; the fraction is closed on Kalshi’s site.');
    expect(placed(0, 150)).toBe('The close filled nothing and has ended. The position is unchanged (1.5 left). The fraction of a contract is closed on Kalshi’s site.');
    // a whole number left: no fraction to speak of, whatever was held before
    expect(placed(100, 200)).toBe('Closed 1 contract; 2 left. The rest of the close has ended. Close again to finish.');
    // flat: nothing stays open, so nothing is said of a fraction
    expect(placed(100, 0)).toBe('Closed and filled.');
    expect(placed(0, 0)).toBe('The close filled nothing and has ended. The position is flat.');
    // what is left not known: the fraction held when it was sized is still said
    expect(placed(null, null)).toBe('Close placed. Check the position. A fraction of a contract is closed on Kalshi’s site.');
    expect(placed(100, null)).toBe('Closed 1 contract. The rest of the close has ended. Check the position. A fraction of a contract is closed on Kalshi’s site.');
    // never "close again" with less than a whole contract left
    for (const t of [placed(200, 34), placed(100, 50), placed(0, 50)]) expect(t).not.toContain('Close again');
  });
  it('putBackText', () => {
    expect(putBackText({ kind: 'none' })).toBe('Nothing to put back.');
    expect(putBackText({ kind: 'refused', reason: 'busy' })).toBe('Not put back: improvedbroccoli is busy with another close.');
    expect(putBackText({ kind: 'refused', reason: 'no-answer' })).toContain('Look at the orders list');
    expect(putBackText({ kind: 'refused', reason: 'unknown' })).toContain('Look at the orders list');
    expect(putBackText({ kind: 'done', placed: 2, refused: 1, dropped: 0, unknown: 0 })).toBe('Put back: 2 placed, 1 refused.');
    expect(putBackText({ kind: 'done', placed: 1, refused: 0, dropped: 3, unknown: 0 })).toBe('Put back: 1 placed, 3 dropped.');
    expect(putBackText({ kind: 'done', placed: 0, refused: 0, dropped: 0, unknown: 0 })).toBe('Put back: nothing was placed.');
    expect(putBackText({ kind: 'done', placed: 1, refused: 0, dropped: 0, unknown: 2 })).toBe('Put back: 1 placed. 2 may have gone. Look at the orders list before trying again.');
  });
  it('a result the window does not know is never read as success', () => {
    expect(placeText({ kind: 'surprise' } as never)).toContain('may have gone');
    expect(cancelText({ kind: 'surprise' } as never)).toContain('may still rest');
    expect(closeText({ kind: 'surprise' } as never)).toContain('may have gone');
    expect(putBackText({ kind: 'surprise' } as never)).toContain('may have gone');
  });
});

describe('reasonText', () => {
  const KNOWN = [
    'malformed', 'simulated', 'cancels-only', 'no-subaccount', 'caps-restored', 'stopping', 'locked', 'error-alarm',
    'no-order-group', 'group-tripped', 'status-unreadable', 'exchange-paused', 'trading-paused', 'clock-unknown', 'clock-off',
    'private-feed-down', 'private-feed-stale', 'book-not-watched', 'book-not-live', 'book-stale', 'market-unreadable', 'market-not-active',
    'off-grid', 'per-order-cap', 'orders-not-checked', 'positions-unreadable', 'orders-unreadable', 'positions-behind', 'portfolio-stale',
    'netting-new-event', 'not-a-close', 'never-flip', 'market-cap', 'event-cap', 'open-orders-cap', 'unpriced', 'daily-cap', 'slippage',
    'nothing-to-fill', 'identical', 'would-cross', 'not-crossing', 'store-failed', 'stopped',
    'no-live-book', 'over-per-order-cap', 'bad-order', 'day-unreadable', 'failed',
    'busy', 'in-flight', 'cancels-not-confirmed', 'no-price', 'not-active', 'unreadable',
    'no-such-order', 'not-accepted', 'ended', 'not-sent', 'no-answer', 'unknown',
    'not-available', 'busy-previews', 'busy-orders', 'invalid',
    'insufficient_balance', 'insufficient_shard_balance',
    'funding-off', 'funding-paused', 'funding-unreadable', 'funding-limit', 'funding-source', 'funding-refused', 'funding-timeout', 'funding-unknown',
    'funding-short',
  ];

  it('has fixed words for every code the owner can meet', () => {
    for (const code of KNOWN) {
      const t = reasonText(code);
      expect(t, code).not.toMatch(/^refused \(/);
      expect(t.length, code).toBeGreaterThan(8);
    }
  });
  it('says a slippage refusal in plain words, and has no words for the price band any more (fluffyfiesta\'s decision 15, cut 3)', () => {
    expect(reasonText('slippage')).toBe('the price moved more than 3 ticks before the order went; the order wasn’t sent');
    expect(placeText({ kind: 'refused', reason: 'slippage' })).toBe('Not placed: the price moved more than 3 ticks before the order went; the order wasn’t sent.');
    expect(closeText({ kind: 'refused', reason: 'slippage' })).toBe('Not closed: the price moved more than 3 ticks before the order went; the order wasn’t sent.');
    expect(reasonText('price-band')).toBe('refused (price-band)');
    expect(reasonText('no-price-band')).toBe('refused (no-price-band)');
  });
  it('has no words for a native confirmation any more: nothing asks about an order (fluffyfiesta\'s decision 15, cut 2)', () => {
    expect(reasonText('not-confirmed')).toBe('refused (not-confirmed)');
    expect(placeText({ kind: 'refused', reason: 'not-confirmed' })).toBe('Not placed: refused (not-confirmed).');
    // The cancel's own not-confirmed (Kalshi didn't confirm a cancel) and the Close's cancels-not-confirmed keep their words.
    expect(cancelText({ kind: 'not-confirmed' })).toBe('Kalshi did not confirm the cancel: the order may still rest. Look at the orders list.');
    expect(reasonText('cancels-not-confirmed')).toBe('Kalshi did not confirm the cancels of the orders in the way');
  });
  it('has no words for the confirming click any more: a take and a Close are one press each (fluffyfiesta\'s decision 15, cut 1)', () => {
    expect(reasonText('extra-press')).toBe('refused (extra-press)');
    expect(reasonText('no-press')).toBe('refused (no-press)');
  });
  it('says what the owner needs for the main ones', () => {
    expect(reasonText('stopping')).toBe('the kill switch is stopping: no new order goes until its press ends (a few seconds)');
    // The latch and its re-arm are gone (decisions 41 and 43): the old word shows its code, and nothing tells the owner to re-arm.
    expect(reasonText('latched')).toBe('refused (latched)');
    expect(reasonText('stopping')).not.toMatch(/re-?arm|latch/i);
    expect(reasonText('locked')).toContain('locked');
    expect(reasonText('daily-cap')).toContain('cap');
    expect(reasonText('market-cap')).toContain('cap');
    expect(reasonText('never-flip')).toContain('other side');
    expect(reasonText('would-cross')).toContain('post-only is on');
    expect(reasonText('would-cross')).toContain('Turn post-only off or change the price');
    expect(reasonText('off-grid')).toContain('grid');
    expect(reasonText('no-answer')).toContain('may have gone');
  });
  it('has the words for the ticket’s own refusals', () => {
    expect(reasonText('not-available')).toBe('the ticket is not available yet');
    expect(reasonText('busy-previews')).toBe('too many previews at once');
    expect(reasonText('busy-orders')).toBe('too many ticket requests at once: try again shortly');
    expect(reasonText('invalid')).toBe('the request was not valid');
    expect(placeText({ kind: 'refused', reason: 'busy-orders' })).toBe('Not placed: too many ticket requests at once: try again shortly.');
    expect(cancelText({ kind: 'not-sent', reason: 'not-available' })).toBe('The cancel was not sent: the ticket is not available yet.');
    expect(closeText({ kind: 'refused', reason: 'invalid' })).toBe('Not closed: the request was not valid.');
    expect(putBackText({ kind: 'refused', reason: 'not-available' })).toBe('Not put back: the ticket is not available yet.');
  });
  it('says in every frame that improvedbroccoli has no account to trade in (KaDesk\'s decision 57)', () => {
    const words = 'improvedbroccoli has no account to trade in: restart improvedbroccoli, and if it stays, set up the keys again';
    expect(reasonText('no-subaccount')).toBe(words);
    expect(placeText({ kind: 'refused', reason: 'no-subaccount' })).toBe(`Not placed: ${words}.`);
    expect(closeText({ kind: 'refused', reason: 'no-subaccount' })).toBe(`Not closed: ${words}.`);
    expect(putBackText({ kind: 'refused', reason: 'no-subaccount' })).toBe(`Not put back: ${words}.`);
  });
  it('says in plain words that improvedbroccoli has no order group for a shard (Kenning\'s decision 39)', () => {
    const words = 'improvedbroccoli has no order group for this market’s exchange shard (it keeps them on shards 0, 2 and 3, and the market must say which shard it is on)';
    expect(reasonText('no-order-group')).toBe(words);
    expect(placeText({ kind: 'refused', reason: 'no-order-group' })).toBe(`Not placed: ${words}.`);
  });
  it('says in plain words what Kalshi’s two cash answers mean, in a not-placed result (Kenning\'s decision 40)', () => {
    expect(placeText({ kind: 'not-placed', code: 'insufficient_balance' })).toBe(
      'Not placed: Kalshi says the cash on this market’s exchange shard doesn’t cover the order (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi’s site).',
    );
  });
  it('says Kalshi’s words for the shard cash answer in an unknown result, and still says the order may have gone (Kenning\'s decision 40)', () => {
    expect(placeText({ kind: 'unknown', code: 'insufficient_shard_balance' })).toBe(
      'Kalshi says there is no cash on this market’s exchange shard (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi’s site). The order may have gone. Look at the orders list before trying again.',
    );
    expect(closeText({ kind: 'unknown', putBack: 1, code: 'insufficient_shard_balance' })).toBe(
      'Kalshi says there is no cash on this market’s exchange shard (improvedbroccoli moves cash itself when its key can, or move cash by hand on Kalshi’s site). The close may have gone, and may have filled. Check the position before closing again or putting orders back.',
    );
    // A code this window doesn't know is not shown (it isn't a refusal), and the order may have gone all the same.
    for (const code of ['brand-new-code', 'KX-1', undefined, 5]) {
      expect(placeText({ kind: 'unknown', code } as never), String(code)).toBe('The order may have gone. Look at the orders list before trying again.');
    }
  });
  it('says in plain words why an order was refused for want of cash on its shard, in the not-placed frame (shard funding)', () => {
    const words: Record<string, string> = {
      'funding-off': 'improvedbroccoli can’t move cash to this market’s exchange shard right now (its key can’t move cash, moves are stopped, or its funding journal was damaged today); the order wasn’t sent; move cash by hand on Kalshi’s site',
      'funding-paused': 'Kalshi says cash moves are paused for this market’s exchange shard (or improvedbroccoli couldn’t read that); the order wasn’t sent',
      'funding-unreadable': 'improvedbroccoli couldn’t read the cash on this market’s exchange shard; the order wasn’t sent',
      'funding-limit': 'this order needs more cash moved than improvedbroccoli may move today ($100) or than its shards can spare; move cash by hand on Kalshi’s site',
      'funding-source': 'improvedbroccoli’s other exchange shards don’t hold enough free cash (above their floors and what their orders hold) to fund this order’s shard; the order wasn’t sent; move cash by hand on Kalshi’s site',
      'funding-refused': 'Kalshi refused moving cash to this market’s exchange shard; the order wasn’t sent',
      'funding-timeout': 'moving cash to this market’s exchange shard is taking too long; the order wasn’t sent. The move may still complete',
      'funding-unknown': 'improvedbroccoli couldn’t tell whether the cash move went through; it’s being looked up, and the order wasn’t sent',
      'funding-short': 'this market’s exchange shard doesn’t show enough cash for the order (a cash move may have just finished); the order wasn’t sent',
    };
    for (const [code, text] of Object.entries(words)) {
      expect(reasonText(code), code).toBe(text);
      expect(placeText({ kind: 'refused', reason: code }), code).toBe(`Not placed: ${text}.`);
    }
  });
  it('shows an unknown code in the fixed frame', () => {
    expect(reasonText('brand-new-code')).toBe('refused (brand-new-code)');
    expect(reasonText('insufficient_other')).toBe('refused (insufficient_other)');
  });
  it('never echoes anything that is not a plain lower-case code (a ticker, a price, an ID, a key)', () => {
    for (const odd of ['KXHIGHNY-26NOV21-B62.5', 'order 12345678-aaaa', '2500', '', 'abc123456789', 'ABCDEF', 'a'.repeat(60), '0a1b2c3d-0000-1111-2222-333344445555']) {
      expect(reasonText(odd), odd).toBe('refused (unrecognised reason)');
    }
    expect(reasonText(undefined as never)).toBe('refused (unrecognised reason)');
  });
  it('does not treat inherited object names as known codes', () => {
    expect(reasonText('constructor')).toBe('refused (constructor)');
    expect(reasonText('__proto__')).toBe('refused (unrecognised reason)');
    expect(reasonText('toString')).toBe('refused (unrecognised reason)');
  });
});

describe('fixed phrases carry no ticker, price, ID or key', () => {
  it('no text for a known code, or a result, holds a run of four digits or a ticker', () => {
    const texts: string[] = [];
    for (const code of ['stopping', 'locked', 'slippage', 'daily-cap', 'no-live-book', 'busy', 'no-such-order', 'unknown', 'xyz-new']) {
      texts.push(
        reasonText(code),
        placeText({ kind: 'refused', reason: code }),
        placeText({ kind: 'not-placed', code }),
        cancelText({ kind: 'not-sent', reason: code }),
        closeText({ kind: 'refused', reason: code }),
        closeText({ kind: 'not-placed', reason: code, putBack: 1 }),
        putBackText({ kind: 'refused', reason: code }),
      );
    }
    texts.push(
      placeText({ kind: 'placed' }),
      placeText({ kind: 'unknown' }),
      cancelText({ kind: 'canceled' }),
      cancelText({ kind: 'not-confirmed' }),
      closeText({ kind: 'blocked' }),
      closeText({ kind: 'unknown', putBack: 1 }),
      closeText({ kind: 'flat', fractionLeft: true }),
      closeText({ kind: 'placed', filled: 1, left: 1, fractionLeft: true, putBack: 1 }),
      putBackText({ kind: 'none' }),
      putBackText({ kind: 'done', placed: 1, refused: 1, dropped: 1, unknown: 1 }),
    );
    for (const t of texts) {
      expect(t).not.toMatch(/\d{4,}/);
      expect(t).not.toContain('KX');
    }
  });
  it('the summary and the state carry the ticket’s own figures only, never the ticker or an order key', () => {
    const v = summaryView({ ok: true, intent: INTENT }, { intent: INTENT, preview: okPreview() });
    for (const l of [...v.lines, ...v.warnings]) expect(l).not.toContain(TICKER);
    const s = stateView({
      position: 100,
      orders: [{ orderKey: 'KEY-0123456789abcdef', side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' }],
      others: 1,
      elsewhere: [{ side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' }],
      offered: 1,
    });
    expect(s.orders[0]?.text).not.toContain('KEY');
  });
});

describe('withFill (a click on a price in the ladder or the event grid)', () => {
  it('sets the fill’s side, Buy and its price in cents, marked edited, and keeps the count', () => {
    const before = form({ side: 'no', action: 'sell', priceText: '61', countText: '3', priceEdited: false });
    expect(withFill(before, { side: 'yes', price: 5200 })).toEqual({ side: 'yes', action: 'buy', priceText: '52', countText: '3', priceEdited: true });
    expect(withFill(form({ countText: '2' }), { side: 'no', price: 4700 })).toEqual({ side: 'no', action: 'buy', priceText: '47', countText: '2', priceEdited: true });
  });

  it('starts a fresh form with the fresh form’s count', () => {
    expect(withFill(INITIAL_FORM, { side: 'no', price: 4700 })).toEqual({ ...INITIAL_FORM, side: 'no', action: 'buy', priceText: '47', priceEdited: true });
    expect(INITIAL_FORM.countText).toBe('1');
  });

  it('keeps the price as the form keeps cents, and the intent reads it back exactly', () => {
    for (const [price, text] of [[5250, '52.5'], [5255, '52.55'], [1, '0.01'], [9999, '99.99'], [5000, '50'], [105, '1.05']] as const) {
      const f = withFill(INITIAL_FORM, { side: 'yes', price });
      expect(f.priceText).toBe(text);
      expect(intentOf(TICKER, f)).toEqual({ ok: true, intent: { ticker: TICKER, side: 'yes', action: 'buy', price, count: 100 } });
    }
  });

  it('does not follow the book afterwards', () => {
    const f = withFill(INITIAL_FORM, { side: 'yes', price: 5200 });
    expect(withFollowedPrice(f, 6000, 6100)).toBe(f);
    expect(followUpdate(6000, 6100)(f)).toBe(f);
  });

  it('replaces an earlier fill’s side and price', () => {
    const first = withFill(form({ countText: '4' }), { side: 'yes', price: 5200 });
    expect(withFill(first, { side: 'no', price: 4700 })).toEqual({ side: 'no', action: 'buy', priceText: '47', countText: '4', priceEdited: true });
  });

  it('leaves the form as it is for a fill that is not YES or NO with an order’s price', () => {
    const f = form({ priceText: '25', countText: '2' });
    for (const bad of [0, 10000, -1, 52.5, Number.NaN]) expect(withFill(f, { side: 'yes', price: bad })).toBe(f);
    expect(withFill(f, { side: 'maybe' as 'yes', price: 5200 })).toBe(f);
    expect(withFill(f, { side: 'yes', price: '52' as unknown as number })).toBe(f);
  });

  it('fillUpdate applies the fill to the latest form, keeping a count typed just before', () => {
    const typed = form({ countText: '7' });
    expect(fillUpdate({ side: 'no', price: 4700 })(typed)).toEqual({ side: 'no', action: 'buy', priceText: '47', countText: '7', priceEdited: true });
  });
});

// ---- the take order (Kenning's decision 46) ----------------------------------------------------------------------------------------------

describe('takePrice (the best opposite price of the book)', () => {
  it('a YES buy takes the YES ask and a YES sell the YES bid', () => {
    expect(takePrice('yes', 'buy', 4000, 4200)).toBe(4200);
    expect(takePrice('yes', 'sell', 4000, 4200)).toBe(4000);
  });
  it('a NO buy takes the NO ask (100% less the YES bid) and a NO sell the NO bid (100% less the YES ask)', () => {
    expect(takePrice('no', 'buy', 4000, 4200)).toBe(6000);
    expect(takePrice('no', 'sell', 4000, 4200)).toBe(5800);
  });
  it('is not the price the order follows: that is the order’s own side of the book', () => {
    for (const side of ['yes', 'no'] as const) {
      for (const action of ['buy', 'sell'] as const) expect(takePrice(side, action, 4000, 4200)).not.toBe(followedPrice(side, action, 4000, 4200));
    }
  });
  it('is none when the side it takes from is empty, or its price can’t be an order’s', () => {
    expect(takePrice('yes', 'buy', 4000, null)).toBeNull();
    expect(takePrice('yes', 'sell', null, 4200)).toBeNull();
    expect(takePrice('no', 'buy', null, 4200)).toBeNull();
    expect(takePrice('no', 'sell', 4000, null)).toBeNull();
    expect(takePrice('yes', 'buy', 4000, 0)).toBeNull();
    expect(takePrice('yes', 'sell', 10_000, 4200)).toBeNull();
    expect(takePrice('no', 'buy', 10_000, 4200)).toBeNull(); // 100% less a $1 placeholder is $0
    expect(takePrice('yes', 'buy', 4000, 42.5)).toBeNull();
  });
});

describe('takeIntentOf', () => {
  it('is the form’s side, action and count at the best opposite price, whatever the price field says', () => {
    expect(takeIntentOf(TICKER, form({ priceText: '1', priceEdited: true, countText: '3' }), 4000, 4200)).toEqual({
      ok: true,
      intent: { ticker: TICKER, side: 'yes', action: 'buy', price: 4200, count: 300 },
    });
    expect(takeIntentOf(TICKER, form({ side: 'no', action: 'sell' }), 4000, 4250)).toEqual({
      ok: true,
      intent: { ticker: TICKER, side: 'no', action: 'sell', price: 5750, count: 100 },
    });
    expect(takeIntentOf(TICKER, form({ action: 'sell' }), 4000, 4200)).toEqual({ ok: true, intent: { ticker: TICKER, side: 'yes', action: 'sell', price: 4000, count: 100 } });
  });
  it('is not good when there is nothing to take, no market, or a count that can’t be sent', () => {
    expect(takeIntentOf(TICKER, form({}), 4000, null)).toEqual({ ok: false, problem: NOTHING_TO_TAKE });
    expect(takeIntentOf('', form({}), 4000, 4200)).toEqual({ ok: false, problem: 'Pick a market first.' });
    expect(takeIntentOf(TICKER, form({ countText: '0' }), 4000, 4200).ok).toBe(false);
    expect(takeIntentOf(TICKER, form({ countText: '1.5' }), 4000, 4200).ok).toBe(false);
  });
});

describe('takeView', () => {
  const TAKE: TicketIntent = { ticker: TICKER, side: 'yes', action: 'buy', price: 4200, count: 100 };
  const check = { ok: true, intent: TAKE } as const;
  const crossing = (over: Partial<Ok> = {}): Ok => okPreview({ wouldCross: true, slippage: { kind: 'limit', price: 4500 }, ...over });
  const viewOf = (preview: TicketPreview, c: typeof check = check) => takeView(c, { intent: c.intent, preview });

  it('labels a buy with the shown price and the limit it pays at most, for each side', () => {
    expect(viewOf(crossing()).label).toBe('Take: buy YES at 42¢, at most 45¢');
    const noBuy = { ok: true, intent: { ...TAKE, side: 'no', price: 6000 } } as const;
    expect(viewOf(crossing({ slippage: { kind: 'limit', price: 6300 } }), noBuy).label).toBe('Take: buy NO at 60¢, at most 63¢');
    // A limit stopped at the grid's end, or on a deci-cent grid, is shown as the core gives it.
    expect(viewOf(crossing({ slippage: { kind: 'limit', price: 4203 } })).label).toBe('Take: buy YES at 42¢, at most 42.03¢');
  });

  it('labels a sell with the shown price and the limit it gets at least, for each side', () => {
    const sell = { ok: true, intent: { ...TAKE, action: 'sell', price: 5000 } } as const;
    expect(viewOf(crossing({ slippage: { kind: 'limit', price: 4700 } }), sell).label).toBe('Take: sell YES at 50¢, at least 47¢');
    const noSell = { ok: true, intent: { ...TAKE, side: 'no', action: 'sell', price: 5800 } } as const;
    expect(viewOf(crossing({ slippage: { kind: 'limit', price: 5500 } }), noSell).label).toBe('Take: sell NO at 58¢, at least 55¢');
  });

  it('labels the button with the shown price alone while there is no limit to show', () => {
    expect(takeView(check, undefined).label).toBe('Take: buy YES at 42¢');
    expect(viewOf({ kind: 'unavailable', reason: 'no-live-book' }).label).toBe('Take: buy YES at 42¢');
    expect(viewOf(crossing({ slippage: { kind: 'nothing-to-fill' } })).label).toBe('Take: buy YES at 42¢');
  });

  it('allows the take for an ok preview with a limit that crosses and is under the cap, and shows the core’s figures at the limit', () => {
    const v = viewOf(crossing());
    expect(v.canTake).toBe(true);
    expect(v.limit).toBe(4500); // the core's limit, passed on to the fill's words
    expect(v.warnings).toEqual([]);
    expect(v.lines).toEqual([
      'Take: Buy YES, 1 contract, paying at most 45¢ a contract',
      'Cost: up to $0.25 for 1 contract',
      'Fee: up to $0.02',
      'Today’s cost: $1.00 → $1.27 (cap $5.00)',
      'As an order that opens a position: pays $1.00 if right, profit if right $0.73, most you can lose $0.27',
      'Fills now or not at all. Nothing is left resting.',
    ]);
    expect(v.lines.join('\n')).not.toMatch(/band/i);
  });

  it('a sell says it gets at least the limit', () => {
    const sell = { ok: true, intent: { ...TAKE, action: 'sell', price: 4000, count: 200 } } as const;
    const v = viewOf(crossing({ slippage: { kind: 'limit', price: 3700 } }), sell);
    expect(v.lines[0]).toBe('Take: Sell YES, 2 contracts, getting at least 37¢ a contract');
  });

  it('is off, with a short warning, when the preview says the order would not cross (the other way round from Send)', () => {
    const v = viewOf(crossing({ wouldCross: false }));
    expect(v.canTake).toBe(false);
    expect(v.warnings).toContain('The price is no longer the best on the book, so Take is off.');
    expect(v.warnings.join(' ')).not.toContain('Nothing was sent');
    // And Send’s own reading of the same preview is unchanged: a crossing order is the one Send refuses.
    expect(summaryView(check, { intent: TAKE, preview: crossing() }).canSend).toBe(false);
  });

  it('is off, saying the other side is empty, when the core finds nothing to fill', () => {
    const v = viewOf(crossing({ slippage: { kind: 'nothing-to-fill' } }));
    expect(v).toEqual({ label: 'Take: buy YES at 42¢', lines: [], warnings: ['The other side of the book is empty: there is nothing to fill, so Take is off.'], canTake: false, limit: null });
  });

  it('is off, saying the price can’t be judged, when the core can’t read the grid or the book', () => {
    const v = viewOf(crossing({ slippage: { kind: 'unreadable' } }));
    expect(v).toEqual({
      label: 'Take: buy YES at 42¢',
      lines: [],
      warnings: ['improvedbroccoli can’t judge the take’s price now (the market’s price grid or book can’t be read), so Take is off.'],
      canTake: false,
      limit: null,
    });
  });

  it('is off with a missing or malformed limit, never throwing', () => {
    const { slippage: _dropped, ...noSlippage } = crossing();
    const bad: unknown[] = [
      null, 'limit', 7, {}, { kind: 'sideways' }, { kind: 'limit' }, { kind: 'limit', price: '4500' }, { kind: 'limit', price: 0 },
      { kind: 'limit', price: 10_000 }, { kind: 'limit', price: 4500.5 }, { kind: 'limit', price: Number.NaN }, { kind: 'limit', price: -3 },
      { kind: 'inside', low: 3900, high: 4500 },
    ];
    const views = [viewOf(noSlippage as Ok), ...bad.map((slippage) => viewOf(crossing({ slippage: slippage as never })))];
    for (const [n, v] of views.entries()) {
      expect(v, String(n)).toEqual({ label: 'Take: buy YES at 42¢', lines: [], warnings: ['The take’s price limit could not be read, so Take is off.'], canTake: false, limit: null });
    }
  });

  it('is off over the day’s cap', () => {
    expect(viewOf(crossing({ overCap: true })).canTake).toBe(false);
    expect(viewOf(crossing({ overCap: true })).warnings.join(' ')).toContain('over today’s cost cap');
  });

  it('is off when a figure or the payoff can’t be read', () => {
    expect(viewOf(crossing({ maxFee: 1.5 })).canTake).toBe(false);
    expect(viewOf(crossing({ payoff: undefined as never })).canTake).toBe(false);
    expect(viewOf(crossing({ payoff: { kind: 'withheld', reason: 'not-one-dollar' } })).canTake).toBe(true);
  });

  it('is off, without a figure, while the preview is for another intent or not there, and when the preview is unavailable', () => {
    expect(takeView(check, undefined)).toMatchObject({ canTake: false, lines: [], warnings: ['Working out the cost…'] });
    expect(takeView(check, { intent: { ...TAKE, price: 4300 }, preview: crossing() })).toMatchObject({ canTake: false, lines: [] });
    const gone = viewOf({ kind: 'unavailable', reason: 'no-live-book' });
    expect(gone.canTake).toBe(false);
    expect(gone.warnings[0]).toContain('no live book');
    expect(viewOf({ kind: 'unavailable', reason: 'no-answer' }).warnings[0]).toBe('No cost can be shown: the core did not answer.');
  });

  it('is off with plain Take and the reason when there is nothing to take, and without a warning for a count problem (Send already says it)', () => {
    expect(takeView({ ok: false, problem: NOTHING_TO_TAKE }, undefined)).toEqual({ label: 'Take', lines: [], warnings: [NOTHING_TO_TAKE], canTake: false, limit: null });
    expect(takeView({ ok: false, problem: 'Contracts: type a whole number from 1 to 10,000.' }, undefined)).toMatchObject({ canTake: false, warnings: [] });
  });
});

describe('takeText', () => {
  it('says a full fill with the limit the core sent as its bound, for a buy and a sell, and that nothing rests (fluffyfiesta\'s decision 26 point 3)', () => {
    // A buy whose limit is 49¢ fills at 49¢ or less; a sell whose limit is 39¢ at 39¢ or more: "or better" either way.
    expect(takeText({ kind: 'filled', filled: 100, left: 0, limit: 4900 })).toBe('Filled: took 1 contract at 49¢ or better. Nothing is resting.');
    expect(takeText({ kind: 'filled', filled: 300, left: 0, limit: 4900 })).toBe('Filled: took 3 contracts at 49¢ or better. Nothing is resting.');
    expect(takeText({ kind: 'filled', filled: 100, left: 0, limit: 3900 })).toBe('Filled: took 1 contract at 39¢ or better. Nothing is resting.');
    expect(takeText({ kind: 'filled', filled: 100, left: 0, limit: 4203 })).toBe('Filled: took 1 contract at 42.03¢ or better. Nothing is resting.');
  });
  it('says a partial fill with the limit the core sent as its bound, for a buy and a sell', () => {
    expect(takeText({ kind: 'partial', filled: 200, left: 100, limit: 4900 })).toBe(
      'Partly filled: took 2 of 3 contracts at 49¢ or better. The other 1 could not be filled at that price and has been cancelled. Nothing is resting.',
    );
    expect(takeText({ kind: 'partial', filled: 100, left: 100, limit: 3900 })).toBe(
      'Partly filled: took 1 of 2 contracts at 39¢ or better. The other 1 could not be filled at that price and has been cancelled. Nothing is resting.',
    );
  });
  it("states the limit the core sent over the preview's, which the book may have moved from between the preview and the press", () => {
    // Previewed at 54¢, sent at 51¢ (the ask fell): the bound is 51¢.
    expect(takeText({ kind: 'filled', filled: 100, left: 0, limit: 5100 }, 5400)).toBe('Filled: took 1 contract at 51¢ or better. Nothing is resting.');
    expect(takeText({ kind: 'partial', filled: 200, left: 100, limit: 5100 }, 5400)).toBe(
      'Partly filled: took 2 of 3 contracts at 51¢ or better. The other 1 could not be filled at that price and has been cancelled. Nothing is resting.',
    );
  });
  it("falls back to the preview's limit when the result's is missing or not a price", () => {
    for (const limit of [undefined, null, 0, 10_000, 49.5, Number.NaN, '5100']) {
      expect(takeText({ kind: 'filled', filled: 100, left: 0, limit } as never, 4900), String(limit)).toBe('Filled: took 1 contract at 49¢ or better. Nothing is resting.');
      expect(takeText({ kind: 'partial', filled: 200, left: 100, limit } as never, 4900), String(limit)).toBe(
        'Partly filled: took 2 of 3 contracts at 49¢ or better. The other 1 could not be filled at that price and has been cancelled. Nothing is resting.',
      );
    }
  });
  it('claims no price for a fill when neither the result nor the preview has a readable limit', () => {
    for (const limit of [null, undefined, 0, 10_000, 49.5, Number.NaN] as (number | null)[]) {
      expect(takeText({ kind: 'filled', filled: 100, left: 0, limit } as never, limit), String(limit)).toBe('Filled: took 1 contract. Nothing is resting.');
      expect(takeText({ kind: 'partial', filled: 200, left: 100, limit } as never, limit), String(limit)).toBe(
        'Partly filled: took 2 of 3 contracts. The other 1 could not be filled and has been cancelled. Nothing is resting.',
      );
    }
  });
  it('says nothing filled, with the note that Kalshi does not trade against the owner’s own resting order', () => {
    const t = takeText({ kind: 'none', limit: 4900 });
    expect(t).toContain('Nothing filled');
    expect(t).toContain('traded against your own resting order');
    expect(t).toContain('Nothing is resting.');
  });
  it('says what is refused, in the gateway’s words, and that nothing was sent', () => {
    expect(takeText({ kind: 'refused', reason: 'not-crossing' })).toBe(
      'Not taken: the price is no longer the best price on the book, so nothing would fill. Nothing was sent. Look at the new price and press Take again.',
    );
    expect(takeText({ kind: 'refused', reason: 'per-order-cap' })).toBe('Not taken: the order is over the per-order cap (1 contract; 100 while the caps are lifted).');
    expect(takeText({ kind: 'refused', reason: 'slippage' })).toBe('Not taken: the price moved more than 3 ticks before the order went; the order wasn’t sent.');
    expect(takeText({ kind: 'refused', reason: 'identical' })).toContain('Not taken:');
    expect(takeText({ kind: 'refused', reason: 'xyz-new' })).toBe('Not taken: refused (xyz-new).');
    // Nothing was sent, so no price is claimed, whatever the preview's limit.
    expect(takeText({ kind: 'refused', reason: 'not-crossing' }, 4900)).not.toContain('¢');
  });
  it('says Kalshi refused it and nothing was placed', () => {
    expect(takeText({ kind: 'not-placed', code: 'insufficient_balance', limit: 4900 })).toContain('Not taken: Kalshi says the cash');
    expect(takeText({ kind: 'not-placed', code: 'insufficient_balance', limit: 4900 })).toContain('Nothing was placed.');
  });
  it('says an unknown outcome may have gone and filled, with Kalshi’s own words when it gave a code known here', () => {
    expect(takeText({ kind: 'unknown' })).toBe('The take may have gone, and may have filled. Check the position before taking again.');
    expect(takeText({ kind: 'unknown', limit: 4900 })).toBe('The take may have gone, and may have filled. Check the position before taking again.');
    expect(takeText({ kind: 'unknown', code: 'insufficient_balance' })).toMatch(/^Kalshi says the cash.*The take may have gone/);
    expect(takeText({ kind: 'unknown', code: 'not-a-known-code' })).toBe('The take may have gone, and may have filled. Check the position before taking again.');
  });
  it('says placed but unreadable, and reads a fill it can’t trust as unreadable too', () => {
    const unreadable = 'The take was placed, but improvedbroccoli could not read how much filled. Check the position.';
    expect(takeText({ kind: 'unreadable', placed: true, limit: 4900 })).toBe(unreadable);
    expect(takeText({ kind: 'filled', filled: 1.5, left: 0, limit: 4900 })).toBe(unreadable);
    expect(takeText({ kind: 'partial', filled: 100, left: -1, limit: 4900 })).toBe(unreadable);
    expect(takeText({ kind: 'filled', filled: 0, left: 300, limit: 4900 })).toContain('Nothing filled');
  });
  it('treats a result of an odd kind as an unknown outcome, never as a refusal', () => {
    expect(takeText({ kind: 'surprise' } as never)).toBe('The take may have gone, and may have filled. Check the position before taking again.');
  });
  it('carries no ticker, no four-digit run and no key', () => {
    for (const r of [
      { kind: 'filled', filled: 300, left: 0, limit: 4900 },
      { kind: 'partial', filled: 200, left: 100, limit: 4900 },
      { kind: 'none', limit: 4900 },
      { kind: 'refused', reason: 'not-crossing' },
      { kind: 'not-placed', code: 'xyz-new', limit: 4900 },
      { kind: 'unknown' },
      { kind: 'unreadable', placed: true, limit: 4900 },
    ] as const) {
      const t = takeText(r, 4900);
      expect(t).not.toMatch(/\d{4,}/);
      expect(t).not.toContain('KX');
    }
  });
});
