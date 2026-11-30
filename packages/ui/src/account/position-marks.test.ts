import { describe, expect, it } from 'vitest';
import type { AccountView } from '@improvedbroccoli/protocol';
import { ifWinsText, ifWinsTotal, positionMarks, positionTotals } from './position-marks';
import { loadNames, keptNames, marketName, nameTickers, shownQuotes, usableQuote, MAX_NAMES, NAME_RETRY_MS } from './account-extras';
import { NO_LIVE } from '../live-market-state';

const T = 'KXTEST-26NOV25-B49';
const row = (signed: number, costMicro: number | null) => ({ ticker: T, signed, costMicro });

describe('This event’s total row (the owner’s ask, 2026-11-25)', () => {
  it('sums the lines’ cost, value and P&L, each "—" when any line’s is', () => {
    const a = { row: row(300, 1_000_000), quote: { yesBid: 4400, yesAsk: 4600 } }; // value $1.32, P&L +$0.32
    const b = { row: { ticker: 'KXTEST-26NOV25-B51', signed: -200, costMicro: 800_000 }, quote: { yesBid: 3000, yesAsk: 4000 } }; // $1.20, +$0.40
    expect(positionTotals([a, b])).toEqual({ cost: '$1.80', value: '$2.52', pnl: '+$0.72' });
    expect(positionTotals([a, { ...b, quote: undefined }])).toEqual({ cost: '$1.80', value: '—', pnl: '—' });
    expect(positionTotals([a, { ...b, row: { ...b.row, costMicro: null } }])).toEqual({ cost: '—', value: '$2.52', pnl: '—' });
    // Summed exactly, rounded once: a cost of $0.4401 rounds up, a value of $0.43 stays, and the loss of $0.0101 rounds up.
    expect(positionTotals([{ row: row(100, 440_100), quote: { yesBid: 4300, yesAsk: 4500 } }])).toEqual({ cost: '$0.45', value: '$0.43', pnl: '−$0.02' });
  });
});

describe('This event’s “If it wins” (the owner’s ask, 2026-11-25)', () => {
  it('pays $1 a YES share and nothing for NO, less the cost; its total only with one market held', () => {
    // 11 YES that cost $10.10 (one at 70¢, ten at 94¢): $11.00 if it wins, +$0.90. 2 NO that cost $1.50: nothing, −$1.50.
    const yes = { signed: 1100, costMicro: 10_100_000 };
    const no = { signed: -200, costMicro: 1_500_000 };
    expect(ifWinsText(yes)).toBe('+$0.90');
    expect(ifWinsText(no)).toBe('−$1.50');
    expect(ifWinsText({ ...yes, costMicro: null })).toBe('—');
    expect(ifWinsTotal([yes])).toBe('+$0.90');
    expect(ifWinsTotal([yes, no])).toBe('');
  });
});

describe('a position’s bid, value and P&L (Kenning\'s decision 54, the event tab’s marking)', () => {
  it('values a YES held at the YES bid', () => {
    expect(positionMarks(row(300, 1_000_000), { yesBid: 4400, yesAsk: 4600 })).toEqual({ bid: '$0.44', value: '$1.32', pnl: '+$0.32' });
  });

  it('values a NO held at the NO bid, which is 1 less the YES ask', () => {
    expect(positionMarks(row(-200, 800_000), { yesBid: 3000, yesAsk: 4000 })).toEqual({ bid: '$0.60', value: '$1.20', pnl: '+$0.40' });
  });

  it('shows "—" with no bid on the side held', () => {
    const none = { bid: '—', value: '—', pnl: '—' };
    expect(positionMarks(row(100, 500_000), { yesBid: null, yesAsk: 5000 })).toEqual(none);
    expect(positionMarks(row(100, 500_000), { yesBid: 0, yesAsk: 5000 })).toEqual(none); // $0 is Kalshi's empty side
    expect(positionMarks(row(-100, 500_000), { yesBid: 4000, yesAsk: null })).toEqual(none);
    expect(positionMarks(row(-100, 500_000), { yesBid: 4000, yesAsk: 10_000 })).toEqual(none); // an ask of $1 is no ask
    expect(positionMarks(row(100, 500_000), undefined)).toEqual(none);
  });

  it('rounds a gain down and a loss up, and the value down', () => {
    // 1 contract at a 50.01¢... a bid of $0.5001 is worth $0.5001; cost $0.4000 gives +$0.1001: down to +$0.10
    expect(positionMarks(row(100, 400_000), { yesBid: 5001, yesAsk: 5100 }).pnl).toBe('+$0.10');
    expect(positionMarks(row(100, 400_000), { yesBid: 5001, yesAsk: 5100 }).value).toBe('$0.50');
    // worth $0.3999, cost $0.4000 less a hair: a loss of $0.0001 reads as −$0.01 (up), never as nothing
    expect(positionMarks(row(100, 400_000), { yesBid: 3999, yesAsk: 4100 }).pnl).toBe('−$0.01');
  });

  it('gives a value but no P&L when the cost is unknown', () => {
    expect(positionMarks(row(100, null), { yesBid: 4000, yesAsk: 4100 })).toEqual({ bid: '$0.40', value: '$0.40', pnl: '—' });
  });
});

describe('what the Account tab asks of the core', () => {
  it('names a market by the event shortened and its own label', () => {
    expect(marketName({ eventTitle: 'Highest temperature in New York City on Nov 25, 2026?', yesSubTitle: '49° to 50°', title: 'x' })).toBe('High temp New York City, Nov 25 · 49° to 50°');
    expect(marketName({ eventTitle: null, yesSubTitle: 'Yes', title: '' })).toBe('Yes');
    expect(marketName({})).toBe('');
  });

  it('uses a quote only once data came and the market is open', () => {
    const quote = { last: null, yesBid: 4000, yesAsk: 4100, volume: null, openInterest: null, ts: 1 };
    expect(usableQuote(undefined)).toBeUndefined();
    expect(usableQuote(NO_LIVE)).toBeUndefined();
    expect(usableQuote({ ...NO_LIVE, received: true, quote })).toEqual({ yesBid: 4000, yesAsk: 4100 });
    expect(usableQuote({ ...NO_LIVE, received: true, quote, status: { status: 'closed', result: null } })).toBeUndefined();
  });

  it('keeps a name only when the reply is for the ticker asked, and asks a failed lookup again after a minute', async () => {
    let clock = 1000;
    let right = false;
    const asked: string[] = [];
    const client = {
      request: async (d: { ticker: string }) => {
        asked.push(d.ticker);
        return { type: 'market', market: { ticker: right ? d.ticker : 'KXOTHER-26NOV25-B1', eventTitle: null, yesSubTitle: 'Yes', title: '' } } as never;
      },
    };
    const T2 = 'KXNAME-26NOV25-B50';
    const run = async (): Promise<void> => {
      loadNames(client, [T2], () => undefined, () => clock);
      await new Promise((r) => setTimeout(r, 0));
    };
    await run();
    expect(keptNames.has(T2)).toBe(false);
    clock += NAME_RETRY_MS - 1;
    await run();
    expect(asked).toEqual([T2]);
    clock += 1;
    right = true;
    await run();
    expect(asked).toEqual([T2, T2]);
    expect(keptNames.get(T2)).toBe('Yes');
  });

  it('asks for at most 60 names, positions first, then orders, then orders placed elsewhere', () => {
    const rows = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ ticker: `${prefix}${i}` }));
    const view = { positions: rows('POS', 59), orders: rows('ORD', 3), elsewhere: rows('ELS', 3) } as unknown as AccountView;
    const t = nameTickers(view);
    expect(t).toHaveLength(MAX_NAMES);
    expect(t[0]).toBe('POS0');
    expect(t.slice(59)).toEqual(['ORD0']);
  });

  it('shows no quote while the feed is not live', () => {
    const quote = { last: null, yesBid: 4000, yesAsk: 4100, volume: null, openInterest: null, ts: 1 };
    const held = new Map([[T, { ...NO_LIVE, received: true, quote }]]);
    expect(shownQuotes(held, true).get(T)).toEqual({ yesBid: 4000, yesAsk: 4100 });
    expect(shownQuotes(held, false).size).toBe(0);
  });
});
