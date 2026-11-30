import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TICKET_FILL_MAX_AGE_MS,
  peekTicketFill,
  requestTicketFill,
  setTicketFillClock,
  subscribeTicketFill,
  takeTicketFill,
  ticketFillNow,
  ticketFillFor,
  ticketFillTitle,
  type TicketFill,
  type TicketFillCell,
} from './ticket-fill';

const A = 'KXFILL-26NOV22-A';
const B = 'KXFILL-26NOV22-B';
const T1 = 'tab-1';
const T2 = 'tab-2';
const row = (yesBid: number | null, yesAsk: number | null, ticker = A) => ({ ticker, yesBid, yesAsk });

describe('ticketFillFor in the YES view', () => {
  it('a YES bid and a NO ask buy YES at the YES bid', () => {
    expect(ticketFillFor('yesBid', row(5200, 5300), 'yes')).toEqual({ ticker: A, side: 'yes', price: 5200 });
    expect(ticketFillFor('noAsk', row(5200, 5300), 'yes')).toEqual({ ticker: A, side: 'yes', price: 5200 });
  });

  it('a NO bid and a YES ask buy NO at 100¢ less the YES ask (a 53¢ YES ask gives buy NO at 47¢)', () => {
    expect(ticketFillFor('noBid', row(5200, 5300), 'yes')).toEqual({ ticker: A, side: 'no', price: 4700 });
    expect(ticketFillFor('yesAsk', row(5200, 5300), 'yes')).toEqual({ ticker: A, side: 'no', price: 4700 });
  });

  it('keeps sub-cent prices whole', () => {
    expect(ticketFillFor('yesBid', row(5250, 5255), 'yes')).toEqual({ ticker: A, side: 'yes', price: 5250 });
    expect(ticketFillFor('yesAsk', row(5250, 5255), 'yes')).toEqual({ ticker: A, side: 'no', price: 4745 });
    expect(ticketFillFor('yesBid', row(1, 9999), 'yes')?.price).toBe(1);
    expect(ticketFillFor('noBid', row(1, 9999), 'yes')?.price).toBe(1);
    expect(ticketFillFor('noBid', row(1, 1), 'yes')?.price).toBe(9999);
  });

  it('gives null when the price that cell uses is missing, whatever the other side', () => {
    expect(ticketFillFor('yesBid', row(null, 5300), 'yes')).toBeNull();
    expect(ticketFillFor('noAsk', row(null, 5300), 'yes')).toBeNull();
    expect(ticketFillFor('noBid', row(5200, null), 'yes')).toBeNull();
    expect(ticketFillFor('yesAsk', row(5200, null), 'yes')).toBeNull();
    // the other side missing does not matter
    expect(ticketFillFor('yesBid', row(5200, null), 'yes')).not.toBeNull();
    expect(ticketFillFor('yesAsk', row(null, 5300), 'yes')).not.toBeNull();
  });

  it('gives null for a price that is not 1 to 9999 (Kalshi’s $0 and $1 placeholders included) or not whole, in either view', () => {
    for (const view of ['yes', 'no'] as const) {
      for (const bad of [0, 10000, -1, 52.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        for (const cell of ['yesBid', 'yesAsk', 'noBid', 'noAsk'] as const) {
          expect(ticketFillFor(cell, row(bad, bad), view)).toBeNull();
        }
      }
      expect(ticketFillFor('yesBid', row('5200' as unknown as number, '5300' as unknown as number), view)).toBeNull();
    }
  });

  it('gives null for a row with no ticker, a cell it does not know, or a view it does not know', () => {
    expect(ticketFillFor('yesBid', row(5200, 5300, ''), 'yes')).toBeNull();
    expect(ticketFillFor('yesBid', { ticker: undefined as unknown as string, yesBid: 5200, yesAsk: 5300 }, 'yes')).toBeNull();
    expect(ticketFillFor('last' as TicketFillCell, row(5200, 5300), 'yes')).toBeNull();
    expect(ticketFillFor('last' as TicketFillCell, row(5200, 5300), 'no')).toBeNull();
    expect(ticketFillFor('yesBid', row(5200, 5300), 'maybe' as 'yes')).toBeNull();
  });
});

describe('ticketFillFor in the NO view: a price clicked there is a NO order at the NO price (the open item), or rests at its YES equal', () => {
  // YES bid 52¢, YES ask 53¢: the NO bid is 47¢ (100 less the YES ask), the NO ask 48¢ (100 less the YES bid).
  const r = row(5200, 5300);

  it('the quoted side’s bid (shown as the NO bid, 47¢) buys NO at 47¢', () => {
    expect(ticketFillFor('yesBid', r, 'no')).toEqual({ ticker: A, side: 'no', price: 4700 });
  });

  it('the quoted side’s ask (shown as the NO ask, 48¢) buys YES at the YES bid, 52¢: the order that rests there (100¢ less 48¢)', () => {
    expect(ticketFillFor('yesAsk', r, 'no')).toEqual({ ticker: A, side: 'yes', price: 5200 });
  });

  it('the other side’s cells read the other way: the YES bid (52¢) buys YES at 52¢, the YES ask (53¢) buys NO at 47¢', () => {
    expect(ticketFillFor('noBid', r, 'no')).toEqual({ ticker: A, side: 'yes', price: 5200 });
    expect(ticketFillFor('noAsk', r, 'no')).toEqual({ ticker: A, side: 'no', price: 4700 });
  });

  it('every cell of the NO view is the mirror of the YES view’s, and the YES view is unchanged by it', () => {
    const mirror: Record<TicketFillCell, TicketFillCell> = { yesBid: 'noBid', yesAsk: 'noAsk', noBid: 'yesBid', noAsk: 'yesAsk' };
    for (const cell of ['yesBid', 'yesAsk', 'noBid', 'noAsk'] as const) {
      expect(ticketFillFor(cell, r, 'no')).toEqual(ticketFillFor(mirror[cell], r, 'yes'));
    }
    expect(ticketFillFor('yesBid', r, 'yes')).toEqual({ ticker: A, side: 'yes', price: 5200 });
    expect(ticketFillFor('noBid', r, 'yes')).toEqual({ ticker: A, side: 'no', price: 4700 });
  });

  it('a NO-view click on the NO bid is never the YES price: a YES bid of 30¢ and ask of 40¢ give buy NO at 60¢, not 30¢', () => {
    expect(ticketFillFor('yesBid', row(3000, 4000), 'no')).toEqual({ ticker: A, side: 'no', price: 6000 });
  });

  it('gives null when the price that cell needs is missing, as in the YES view', () => {
    expect(ticketFillFor('yesBid', row(5200, null), 'no')).toBeNull(); // the NO bid needs the YES ask
    expect(ticketFillFor('yesAsk', row(null, 5300), 'no')).toBeNull(); // the NO ask's order needs the YES bid
    expect(ticketFillFor('noBid', row(null, 5300), 'no')).toBeNull();
    expect(ticketFillFor('noAsk', row(5200, null), 'no')).toBeNull();
  });
});

describe('ticketFillTitle', () => {
  it('says what the click puts in this tab’s ticket, in the ticket’s cents', () => {
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5200 })).toBe("Click: set this tab's ticket to buy YES at 52¢ (sends nothing)");
    expect(ticketFillTitle({ ticker: A, side: 'no', price: 4700 })).toBe("Click: set this tab's ticket to buy NO at 47¢ (sends nothing)");
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5250 })).toBe("Click: set this tab's ticket to buy YES at 52.5¢ (sends nothing)");
    expect(ticketFillTitle({ ticker: A, side: 'no', price: 1 })).toBe("Click: set this tab's ticket to buy NO at 0.01¢ (sends nothing)");
  });

  it('unarmed (false, or not given) is the same words: the click only fills the ticket', () => {
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5200 }, false)).toBe("Click: set this tab's ticket to buy YES at 52¢ (sends nothing)");
    expect(ticketFillTitle({ ticker: A, side: 'no', price: 4700 }, false)).toBe("Click: set this tab's ticket to buy NO at 47¢ (sends nothing)");
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5200 }, undefined)).toBe("Click: set this tab's ticket to buy YES at 52¢ (sends nothing)");
  });

  it('armed (One-click), says the click places that buy at once with the ticket’s count, for either side, and never "sends nothing"', () => {
    const yes = ticketFillTitle({ ticker: A, side: 'yes', price: 5200 }, true);
    const no = ticketFillTitle({ ticker: A, side: 'no', price: 4700 }, true);
    expect(yes).toBe("Click: place buy YES at 52¢ at once, with the ticket's count (One-click)");
    expect(no).toBe("Click: place buy NO at 47¢ at once, with the ticket's count (One-click)");
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5250 }, true)).toBe("Click: place buy YES at 52.5¢ at once, with the ticket's count (One-click)");
    for (const t of [yes, no]) {
      expect(t).not.toContain('sends nothing');
      expect(t).not.toContain("set this tab's ticket");
    }
  });

  it('only true arms the words: a value that is not true reads as unarmed', () => {
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5200 }, 'yes' as unknown as boolean)).toBe("Click: set this tab's ticket to buy YES at 52¢ (sends nothing)");
  });

  it('carries no ticker', () => {
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5200 })).not.toContain(A);
    expect(ticketFillTitle({ ticker: A, side: 'yes', price: 5200 }, true)).not.toContain(A);
  });
});

describe('the pending fill, per tab', () => {
  // A clock of the test's own, so each request's time is known and no fill from another test is still young.
  let t = 1_000_000;
  const setup = (): void => {
    t += 10 * TICKET_FILL_MAX_AGE_MS;
    setTicketFillClock(() => t);
    // Anything an earlier test left is old now: a take drops it.
    for (const tab of [T1, T2]) for (const ticker of [A, B]) takeTicketFill(tab, ticker, t);
  };
  afterEach(() => setTicketFillClock(null));

  it('has nothing before the first request', () => {
    setup();
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    expect(peekTicketFill(T1, A, ticketFillNow())).toBeNull();
  });

  it('a fill for one tab is never seen, taken or heard by another, whatever the market', () => {
    setup();
    const told1 = vi.fn();
    const told2 = vi.fn();
    const off1 = subscribeTicketFill(T1, told1);
    const off2 = subscribeTicketFill(T2, told2);
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    expect(told1).toHaveBeenCalledTimes(1);
    expect(told2).not.toHaveBeenCalled(); // listen
    expect(peekTicketFill(T2, A, ticketFillNow())).toBeNull(); // peek, the same market
    expect(takeTicketFill(T2, A, ticketFillNow())).toBeNull(); // take, the same market
    expect(peekTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 }); // the other tab's take left it alone
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
    off1();
    off2();
  });

  it('two tabs on different markets each keep their own fill; a later one for a tab replaces only that tab’s', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    requestTicketFill({ ticker: B, side: 'no', price: 4000 }, T2);
    expect(peekTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
    expect(peekTicketFill(T2, B, ticketFillNow())).toEqual({ ticker: B, side: 'no', price: 4000 });
    // neither tab sees the other's market
    expect(peekTicketFill(T1, B, ticketFillNow())).toBeNull();
    expect(peekTicketFill(T2, A, ticketFillNow())).toBeNull();
    requestTicketFill({ ticker: A, side: 'no', price: 4700 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'no', price: 4700 });
    expect(takeTicketFill(T2, B, ticketFillNow())).toEqual({ ticker: B, side: 'no', price: 4000 });
  });

  it('a tab’s later request replaces its pending one, for the same market or another', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    requestTicketFill({ ticker: A, side: 'no', price: 4700 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'no', price: 4700 });
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    requestTicketFill({ ticker: B, side: 'yes', price: 3000 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    expect(takeTicketFill(T1, B, ticketFillNow())).toEqual({ ticker: B, side: 'yes', price: 3000 });
  });

  it('a take for another market of the tab gets null and leaves the fill for its own market', () => {
    setup();
    requestTicketFill({ ticker: B, side: 'no', price: 4000 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    t += 1000;
    expect(takeTicketFill(T1, B, ticketFillNow())).toEqual({ ticker: B, side: 'no', price: 4000 });
  });

  it('is consumed by its take: a second take gets null', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow())).not.toBeNull();
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
  });

  it('a stale fill is dropped (a take at 15 s or later gets null and drops it), and only for its own tab', () => {
    setup();
    expect(TICKET_FILL_MAX_AGE_MS).toBe(15_000);
    const start = ticketFillNow();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    requestTicketFill({ ticker: A, side: 'yes', price: 5300 }, T2);
    t = start + TICKET_FILL_MAX_AGE_MS - 1;
    expect(peekTicketFill(T1, A, ticketFillNow())).not.toBeNull();
    t = start + TICKET_FILL_MAX_AGE_MS;
    expect(peekTicketFill(T1, A, ticketFillNow())).toBeNull(); // a peek drops nothing, but sees nothing old
    expect(takeTicketFill(T1, B, ticketFillNow())).toBeNull(); // a take for another market drops a stale one too
    t = start; // the clock back where it was: the fill is gone, not kept for later
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    expect(takeTicketFill(T2, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5300 }); // the other tab's was never aged by T1's takes
  });

  it('drops a fill stamped after the time asked (the clock went back), and one asked at a time that is not a number', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow() - 1)).toBeNull();
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    expect(takeTicketFill(T1, A, Number.NaN)).toBeNull();
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
  });

  it('times the age on its own clock, not the date: the wall clock stepping back or forward changes nothing', () => {
    setTicketFillClock(null);
    for (const tab of [T1]) takeTicketFill(tab, A, Number.POSITIVE_INFINITY);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
      wall.mockReturnValue(1_600_000_000_000); // stepped back a long way between the click and the mount
      expect(peekTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
      expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
      requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
      wall.mockReturnValue(1_800_000_000_000); // stepped far forward: the fill is not aged by it either
      expect(takeTicketFill(T1, A, ticketFillNow())).not.toBeNull();
    } finally {
      wall.mockRestore();
    }
  });

  it('stamps and ages the fill on the clock it is given', () => {
    setup();
    const start = ticketFillNow();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    t = start + TICKET_FILL_MAX_AGE_MS - 1;
    expect(peekTicketFill(T1, A, ticketFillNow())).not.toBeNull();
    t = start + TICKET_FILL_MAX_AGE_MS;
    expect(peekTicketFill(T1, A, ticketFillNow())).toBeNull();
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
    setTicketFillClock(null);
    expect(ticketFillNow()).not.toBe(t); // the real clock is back
  });

  it('peeks without consuming or changing anything: any number of peeks, then the take still gets it', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'no', price: 4700 }, T1);
    const first = peekTicketFill(T1, A, ticketFillNow());
    expect(first).toEqual({ ticker: A, side: 'no', price: 4700 });
    expect(peekTicketFill(T1, A, ticketFillNow())).toEqual(first);
    expect(peekTicketFill(T1, A, ticketFillNow())).not.toBe(first); // a copy: changing it changes nothing
    first!.price = 100;
    expect(peekTicketFill(T1, A, ticketFillNow())?.price).toBe(4700);
    expect(peekTicketFill(T1, B, ticketFillNow())).toBeNull(); // another market's
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'no', price: 4700 });
    expect(peekTicketFill(T1, A, ticketFillNow())).toBeNull(); // taken
  });

  it('a peek of one too old, or stamped after the time asked, gets null and leaves it where it is', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    const start = ticketFillNow();
    expect(peekTicketFill(T1, A, start + TICKET_FILL_MAX_AGE_MS)).toBeNull();
    expect(peekTicketFill(T1, A, start - 1)).toBeNull();
    expect(peekTicketFill(T1, A, Number.NaN)).toBeNull();
    expect(peekTicketFill(T1, A, start)).not.toBeNull(); // a peek drops nothing
    expect(takeTicketFill(T1, A, start)).not.toBeNull();
  });

  it('keeps its own copy: changing the requested object later changes nothing', () => {
    setup();
    const fill: TicketFill = { ticker: A, side: 'yes', price: 5200 };
    requestTicketFill(fill, T1);
    fill.price = 100;
    fill.side = 'no';
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
  });

  it('records nothing and tells no one for a fill that is not well formed, or a request with no tab', () => {
    setup();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    const told = vi.fn();
    const off = subscribeTicketFill(T1, told);
    const bad: unknown[] = [
      { ticker: '', side: 'yes', price: 5200 },
      { ticker: A, side: 'maybe', price: 5200 },
      { ticker: A, side: 'yes', price: 0 },
      { ticker: A, side: 'yes', price: 10000 },
      { ticker: A, side: 'yes', price: 52.5 },
      { ticker: A, side: 'yes' },
      null,
    ];
    for (const b of bad) requestTicketFill(b as TicketFill, T1);
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, '');
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, undefined as unknown as string);
    off();
    expect(told).not.toHaveBeenCalled();
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 }); // the good one is still the pending one
  });

  it('keeps the ticker as the ticker box watches it, and records nothing for one the box would refuse', () => {
    setup();
    requestTicketFill({ ticker: ` ${A.toLowerCase()} `, side: 'yes', price: 5200 }, T1);
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
    requestTicketFill({ ticker: 'KX FILL', side: 'yes', price: 5200 }, T1);
    requestTicketFill({ ticker: '-KXFILL', side: 'yes', price: 5200 }, T1);
    requestTicketFill({ ticker: 'KXFİLL', side: 'yes', price: 5200 }, T1);
    expect(takeTicketFill(T1, 'KX FILL', ticketFillNow())).toBeNull();
    expect(takeTicketFill(T1, A, ticketFillNow())).toBeNull();
  });

  it('tells every listener of the tab even when one throws, then throws the first error', () => {
    setup();
    const second = vi.fn();
    const off1 = subscribeTicketFill(T1, () => {
      throw new Error('first');
    });
    const off2 = subscribeTicketFill(T1, second);
    expect(() => requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1)).toThrow('first');
    expect(second).toHaveBeenCalledTimes(1);
    off1();
    off2();
    expect(takeTicketFill(T1, A, ticketFillNow())).toEqual({ ticker: A, side: 'yes', price: 5200 });
  });

  it('an unsubscribed listener is not told again, and another listener of the same tab stays', () => {
    setup();
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeTicketFill(T1, a);
    const offB = subscribeTicketFill(T1, b);
    offA();
    requestTicketFill({ ticker: A, side: 'yes', price: 5200 }, T1);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    offB();
    takeTicketFill(T1, A, ticketFillNow());
  });
});
