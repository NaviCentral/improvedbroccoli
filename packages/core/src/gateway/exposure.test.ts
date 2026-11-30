import { describe, expect, it } from 'vitest';
import { EVENT_CAP, farSide, judgeClose, judgeExposure, MARKET_CAP, marketExposure, OPEN_ORDERS_CAP, type CountedOrder, type ExposureInput } from './exposure';

/**
 * Never-flip and the position and open-orders caps (docs/order-entry.md, "How the position caps count" and "As built (step 9b-ii)"; docs/positions.md,
 * "Never flip a position"). Units are 0.01 contracts: 100 is 1 contract. Caps: 300 a market, 300 an event, 3 open orders.
 */

const A = 'EVT-A';
const B = 'EVT-B';
const C = 'EVT-C';

function bid(ticker: string, count: number): CountedOrder {
  return { ticker, bookSide: 'bid', count };
}
function ask(ticker: string, count: number): CountedOrder {
  return { ticker, bookSide: 'ask', count };
}

/** An order in flight that is an immediate close (immediate-or-cancel, `reduce_only`). */
function immediate(order: CountedOrder): CountedOrder {
  return { ...order, immediateClose: true };
}

/** A new order on `ticker`, with the positions and resting orders given; no other open orders unless said. */
function judge(over: Partial<ExposureInput> & { ticker: string; bookSide: 'bid' | 'ask'; count: number }) {
  return judgeExposure({
    positions: new Map(),
    eventOrders: [],
    openOrders: 0,
    ...over,
  });
}

describe('the caps', () => {
  it('are 3 contracts a market, 3 an event and 3 open orders', () => {
    expect(MARKET_CAP).toBe(300);
    expect(EVENT_CAP).toBe(300);
    expect(OPEN_ORDERS_CAP).toBe(3);
  });
});

describe('marketExposure', () => {
  it('a YES position counts its size, with the bids added on top', () => {
    expect(marketExposure(200, 50, 0)).toBe(250);
  });

  it('a NO position counts its size, with the asks added on top', () => {
    expect(marketExposure(-200, 0, 50)).toBe(250);
  });

  it('a YES position with asks within it counts the position only (they are closes)', () => {
    expect(marketExposure(200, 0, 150)).toBe(200);
    expect(marketExposure(200, 0, 200)).toBe(200);
  });

  it('a NO position with bids within it counts the position only (they are closes)', () => {
    expect(marketExposure(-200, 150, 0)).toBe(200);
    expect(marketExposure(-200, 200, 0)).toBe(200);
  });

  it('a YES position counts the asks beyond it, since that much would open NO', () => {
    expect(marketExposure(100, 0, 250)).toBe(250);
    expect(marketExposure(100, 40, 250)).toBe(290);
  });

  it('a NO position counts the bids beyond it, since that much would open YES', () => {
    expect(marketExposure(-100, 250, 0)).toBe(250);
    expect(marketExposure(-100, 250, 40)).toBe(290);
  });

  it('a flat market counts every order in it, both sides', () => {
    expect(marketExposure(0, 100, 50)).toBe(150);
    expect(marketExposure(0, 100, 0)).toBe(100);
    expect(marketExposure(0, 0, 50)).toBe(50);
    expect(marketExposure(0, 0, 0)).toBe(0);
  });
});

describe('farSide', () => {
  it('the far side of a YES position is the asks, of a NO position the bids, and a flat market has none', () => {
    expect(farSide(1)).toBe('ask');
    expect(farSide(300)).toBe('ask');
    expect(farSide(-1)).toBe('bid');
    expect(farSide(-300)).toBe('bid');
    expect(farSide(0)).toBeUndefined();
  });
});

describe('never-flip', () => {
  it('a YES position of 2 contracts accepts an ask of exactly 2 contracts', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 200, positions: new Map([[A, 200]]) })).toBe('ok');
  });

  it('a YES position of 2 contracts refuses an ask one hundredth past it', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 201, positions: new Map([[A, 200]]) })).toBe('never-flip');
  });

  it('a YES position counts the asks already resting: 1 resting and 1 new fit 2, 1 resting and 1.01 new do not', () => {
    const positions = new Map([[A, 200]]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders: [ask(A, 100)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 101, positions, eventOrders: [ask(A, 100)] })).toBe('never-flip');
  });

  it('a YES position adds up several resting asks with the new one', () => {
    const positions = new Map([[A, 200]]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 50, positions, eventOrders: [ask(A, 100), ask(A, 50)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 51, positions, eventOrders: [ask(A, 100), ask(A, 50)] })).toBe('never-flip');
  });

  it('a NO position of 2 contracts accepts a bid of exactly 2 contracts and refuses one past it', () => {
    const positions = new Map([[A, -200]]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 200, positions })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 201, positions })).toBe('never-flip');
  });

  it('a NO position counts the bids already resting', () => {
    const positions = new Map([[A, -200]]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions, eventOrders: [bid(A, 100)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, positions, eventOrders: [bid(A, 100)] })).toBe('never-flip');
  });

  it('a YES position does not count resting bids against a new ask', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 200, positions: new Map([[A, 200]]), eventOrders: [bid(A, 100)] })).toBe('ok');
  });

  it('a NO position does not count resting asks against a new bid', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 200, positions: new Map([[A, -200]]), eventOrders: [ask(A, 100)] })).toBe('ok');
  });

  it('far-side orders already past the position refuse any new far-side order', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 1, positions: new Map([[A, 100]]), eventOrders: [ask(A, 250)] })).toBe('never-flip');
  });

  it('a flat market has no never-flip: a large ask or bid, alone or after resting ones, is not refused by it', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 300 })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 300 })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 200, eventOrders: [ask(A, 100)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 200, eventOrders: [bid(A, 100)] })).toBe('ok');
  });

  it('is never the reason for refusing an order on the same side as the position, even with far-side orders past it', () => {
    // YES 1 contract, asks resting for 5 (4 beyond the position), a new bid: the market cap speaks, not never-flip.
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions: new Map([[A, 100]]), eventOrders: [ask(A, 500)] })).toBe('market-cap');
    // The same for a NO position and a new ask.
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions: new Map([[A, -100]]), eventOrders: [bid(A, 500)] })).toBe('market-cap');
  });

  it("another market's far-side orders are not counted against this market's position", () => {
    const positions = new Map([
      [A, 100],
      [B, 100],
    ]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders: [ask(B, 100)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 101, positions, eventOrders: [ask(B, 100)] })).toBe('never-flip');
  });

  it("another market's position does not give this flat market a far side", () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 200, positions: new Map([[B, 100]]) })).toBe('ok');
  });
});

describe('the market cap', () => {
  it('a bid that takes a flat market to exactly 3 contracts passes', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 300 })).toBe('ok');
  });

  it('a bid that takes a flat market one hundredth past 3 contracts is refused', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 301 })).toBe('market-cap');
  });

  it('an ask that opens NO past 3 contracts from flat is refused, and exactly 3 passes', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 300 })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 301 })).toBe('market-cap');
  });

  it('a same-side order on a YES position adds to it: 2 held and 1 new passes, 1.01 new is refused', () => {
    const positions = new Map([[A, 200]]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, positions })).toBe('market-cap');
  });

  it('a same-side order on a NO position adds to it: 2 held and 1 new passes, 1.01 new is refused', () => {
    const positions = new Map([[A, -200]]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 101, positions })).toBe('market-cap');
  });

  it('counts the same-side orders already resting with the position', () => {
    const positions = new Map([[A, 100]]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions, eventOrders: [bid(A, 100)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, positions, eventOrders: [bid(A, 100)] })).toBe('market-cap');
  });

  it('a flat market counts the resting orders on both sides with the new one', () => {
    const eventOrders = [bid(A, 100), ask(A, 100)];
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, eventOrders })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, eventOrders })).toBe('market-cap');
    expect(judge({ ticker: A, bookSide: 'ask', count: 101, eventOrders })).toBe('market-cap');
  });

  it('a close within the position passes even when the market is already over 3 contracts through orders placed elsewhere', () => {
    // YES 3 contracts and resting bids for 1 more: exposure 4. An ask for 1 closes within the position and adds none.
    const positions = new Map([[A, 300]]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders: [bid(A, 100)] })).toBe('ok');
    // The same for NO: asks for 1 more on top of 3 held, and a bid for 1 as the close.
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions: new Map([[A, -300]]), eventOrders: [ask(A, 100)] })).toBe('ok');
  });

  it('a close of the whole position passes when the market is at the cap', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 300, positions: new Map([[A, 300]]) })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 300, positions: new Map([[A, -300]]) })).toBe('ok');
  });

  it("orders in other markets count toward the event cap, not the new order's market cap", () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 300, eventOrders: [bid(B, 100)] })).toBe('event-cap');
  });
});

describe('the event cap', () => {
  it('sums the positions of the markets: 2 and 1 held already make 3, so any order that adds more is refused', () => {
    const positions = new Map([
      [A, 200],
      [B, 100],
    ]);
    // Event is at 300 already. Any bid anywhere adds exposure past the cap.
    expect(judge({ ticker: C, bookSide: 'bid', count: 1, positions })).toBe('event-cap');
    expect(judge({ ticker: A, bookSide: 'bid', count: 1, positions })).toBe('event-cap');
  });

  it('positions in two markets and a new order in a third pass up to exactly 3 contracts and are refused one hundredth past', () => {
    const positions = new Map([
      [A, 100],
      [B, -100],
    ]);
    expect(judge({ ticker: C, bookSide: 'bid', count: 100, positions })).toBe('ok');
    expect(judge({ ticker: C, bookSide: 'bid', count: 101, positions })).toBe('event-cap');
  });

  it('sums resting orders across markets', () => {
    const eventOrders = [bid(A, 100), ask(B, 100)];
    expect(judge({ ticker: C, bookSide: 'bid', count: 100, eventOrders })).toBe('ok');
    expect(judge({ ticker: C, bookSide: 'ask', count: 101, eventOrders })).toBe('event-cap');
  });

  it('sums positions and resting orders together', () => {
    const positions = new Map([[A, 100]]);
    const eventOrders = [bid(B, 100)];
    expect(judge({ ticker: C, bookSide: 'bid', count: 100, positions, eventOrders })).toBe('ok');
    expect(judge({ ticker: C, bookSide: 'bid', count: 101, positions, eventOrders })).toBe('event-cap');
  });

  it("counts a market's far-side orders beyond its position in the event's total", () => {
    // B: YES 1 with asks for 2.5, which is 1.5 beyond the position, so B's exposure is 2.5. With C's new 0.5 the event is 3.0.
    const positions = new Map([[B, 100]]);
    const eventOrders = [ask(B, 250)];
    expect(judge({ ticker: C, bookSide: 'bid', count: 50, positions, eventOrders })).toBe('ok');
    expect(judge({ ticker: C, bookSide: 'bid', count: 51, positions, eventOrders })).toBe('event-cap');
  });

  it('a close within the position is never refused by it, even with the event over 3 contracts', () => {
    // A: YES 3. B: YES 1. The event holds 4. An ask of 1 on A is a close.
    const positions = new Map([
      [A, 300],
      [B, 100],
    ]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions })).toBe('ok');
  });

  it("a close within the position is never refused by it when the event is over through another market's orders", () => {
    const positions = new Map([[A, 100]]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders: [bid(B, 500)] })).toBe('ok');
  });

  it('a market with neither a position nor orders adds only the new order: 3 passes, 3.01 is the market cap', () => {
    expect(judge({ ticker: C, bookSide: 'bid', count: 300 })).toBe('ok');
    expect(judge({ ticker: C, bookSide: 'bid', count: 301 })).toBe('market-cap');
  });

  it('a market with neither a position nor orders adds its new order to the rest of the event', () => {
    const positions = new Map([[A, 250]]);
    expect(judge({ ticker: C, bookSide: 'bid', count: 50, positions })).toBe('ok');
    expect(judge({ ticker: C, bookSide: 'bid', count: 51, positions })).toBe('event-cap');
  });
});

describe('the open-orders cap', () => {
  it('2 open orders before the new one pass: that makes 3', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, openOrders: 2 })).toBe('ok');
  });

  it('3 open orders before the new one are refused: that would make 4', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, openOrders: 3 })).toBe('open-orders-cap');
  });

  it('refuses a close within the position like any order (it rests)', () => {
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions: new Map([[A, 100]]), openOrders: 3 })).toBe('open-orders-cap');
  });

  it('counts orders, not contracts: 3 open orders refuse even a tiny order', () => {
    expect(judge({ ticker: C, bookSide: 'bid', count: 1, openOrders: 3 })).toBe('open-orders-cap');
  });

  it('is checked after the others: an order that passes them is refused only by it', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 300, openOrders: 3 })).toBe('open-orders-cap');
    expect(judge({ ticker: A, bookSide: 'bid', count: 300, openOrders: 2 })).toBe('ok');
  });
});

describe('the order of the verdicts', () => {
  it('never-flip comes before the market, the event and the open orders', () => {
    // YES 1, asks of 1 resting, bids of 2.5 resting: a new ask of 1 flips (asks 2 > 1), and the market (4.5) and the event are over too.
    const positions = new Map([
      [A, 100],
      [B, 100],
    ]);
    const eventOrders = [ask(A, 100), bid(A, 250), bid(B, 250)];
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders, openOrders: 3 })).toBe('never-flip');
  });

  it('the market cap comes before the event cap and the open orders', () => {
    const positions = new Map([[B, 100]]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 301, positions, openOrders: 3 })).toBe('market-cap');
  });

  it('the event cap comes before the open orders', () => {
    const positions = new Map([[B, 200]]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, positions, openOrders: 3 })).toBe('event-cap');
  });

});

describe('judgeClose (step 9e-i: whether an order is an immediate close)', () => {
  const close = (over: Partial<Parameters<typeof judgeClose>[0]> & { bookSide: 'bid' | 'ask'; count: number }) =>
    judgeClose({ ticker: A, positions: new Map(), eventOrders: [], ...over });
  const yes = new Map([[A, 200]]);
  const no = new Map([[A, -200]]);

  it('a YES position is closed by an ask within it', () => {
    expect(close({ bookSide: 'ask', count: 100, positions: yes })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 1, positions: yes })).toBe('ok');
  });

  it('a NO position is closed by a bid within it', () => {
    expect(close({ bookSide: 'bid', count: 100, positions: no })).toBe('ok');
    expect(close({ bookSide: 'bid', count: 1, positions: no })).toBe('ok');
  });

  it('a count equal to the position is a close; one contract over is not', () => {
    expect(close({ bookSide: 'ask', count: 200, positions: yes })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 300, positions: yes })).toBe('not-a-close');
    expect(close({ bookSide: 'bid', count: 200, positions: no })).toBe('ok');
    expect(close({ bookSide: 'bid', count: 300, positions: no })).toBe('not-a-close');
  });

  it('a count one hundredth over the position is not a close', () => {
    expect(close({ bookSide: 'ask', count: 201, positions: yes })).toBe('not-a-close');
    expect(close({ bookSide: 'bid', count: 201, positions: no })).toBe('not-a-close');
  });

  it('a flat market has no close, whether the market is listed with 0 or missing', () => {
    expect(close({ bookSide: 'ask', count: 100 })).toBe('not-a-close');
    expect(close({ bookSide: 'bid', count: 100 })).toBe('not-a-close');
    expect(close({ bookSide: 'ask', count: 100, positions: new Map([[A, 0]]) })).toBe('not-a-close');
  });

  it("another market's position does not make this market's order a close", () => {
    expect(close({ bookSide: 'ask', count: 100, positions: new Map([[B, 200]]) })).toBe('not-a-close');
  });

  it('the near side adds to the position and is not a close', () => {
    expect(close({ bookSide: 'bid', count: 100, positions: yes })).toBe('not-a-close');
    expect(close({ bookSide: 'ask', count: 100, positions: no })).toBe('not-a-close');
  });

  it('a count that is not a whole positive number is not a close', () => {
    for (const count of [0, -100, 0.5, 100.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(close({ bookSide: 'ask', count, positions: yes })).toBe('not-a-close');
      expect(close({ bookSide: 'bid', count, positions: no })).toBe('not-a-close');
    }
  });

  it('far-side orders resting in this market count: with the close they may not pass the position', () => {
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [ask(A, 100)] })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 101, positions: yes, eventOrders: [ask(A, 100)] })).toBe('never-flip');
    expect(close({ bookSide: 'ask', count: 1, positions: yes, eventOrders: [ask(A, 200)] })).toBe('never-flip');
    expect(close({ bookSide: 'ask', count: 50, positions: yes, eventOrders: [ask(A, 100), ask(A, 50)] })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 51, positions: yes, eventOrders: [ask(A, 100), ask(A, 50)] })).toBe('never-flip');
    expect(close({ bookSide: 'bid', count: 100, positions: no, eventOrders: [bid(A, 100)] })).toBe('ok');
    expect(close({ bookSide: 'bid', count: 101, positions: no, eventOrders: [bid(A, 100)] })).toBe('never-flip');
  });

  it('near-side orders in this market, and orders in other markets, do not count', () => {
    expect(close({ bookSide: 'ask', count: 200, positions: yes, eventOrders: [bid(A, 500)] })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 200, positions: yes, eventOrders: [ask(B, 500)] })).toBe('ok');
    expect(close({ bookSide: 'bid', count: 200, positions: no, eventOrders: [ask(A, 500)] })).toBe('ok');
    expect(close({ bookSide: 'bid', count: 200, positions: no, eventOrders: [bid(B, 500)] })).toBe('ok');
  });

  it('is not a close, rather than never-flip, when the order itself is past the position', () => {
    expect(close({ bookSide: 'ask', count: 300, positions: yes, eventOrders: [ask(A, 100)] })).toBe('not-a-close');
  });

  it('is exempt from the caps: a close passes with the market and event already over them through near-side orders', () => {
    const positions = new Map([
      [A, 300],
      [B, 300],
    ]);
    expect(close({ bookSide: 'ask', count: 300, positions, eventOrders: [bid(A, 300), bid(B, 300)] })).toBe('ok');
  });

  it('a far-side order whose count is not a non-negative whole number is never-flip (fail closed)', () => {
    for (const count of [Number.NaN, -100, 0.5, 100.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [ask(A, count)] })).toBe('never-flip');
      expect(close({ bookSide: 'bid', count: 100, positions: no, eventOrders: [bid(A, count)] })).toBe('never-flip');
    }
  });

  it('a far-side order of 0 contracts adds nothing and is not never-flip: the close is ok, resting or immediate, alone or among others', () => {
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [ask(A, 0)] })).toBe('ok');
    expect(close({ bookSide: 'bid', count: 100, positions: no, eventOrders: [bid(A, 0)] })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [immediate(ask(A, 0))] })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [ask(A, 100), ask(A, 0)] })).toBe('ok');
    expect(close({ bookSide: 'ask', count: 101, positions: yes, eventOrders: [ask(A, 100), ask(A, 0)] })).toBe('never-flip');
  });

  it('a bad far-side count is never-flip even when it is an immediate close, or sits among good ones', () => {
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [immediate(ask(A, Number.NaN))] })).toBe('never-flip');
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [ask(A, 50), immediate(ask(A, -1))] })).toBe('never-flip');
  });

  it('a bad count on the near side, or in another market, is not looked at', () => {
    expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [bid(A, Number.NaN), ask(B, Number.NaN)] })).toBe('ok');
  });

  describe('immediate closes in flight (KaDesk\'s decision 46 point 2)', () => {
    it('a second close with only another immediate close on the far side passes, even when the two add up past the position', () => {
      expect(close({ bookSide: 'ask', count: 200, positions: yes, eventOrders: [immediate(ask(A, 200))] })).toBe('ok');
      expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [immediate(ask(A, 100)), immediate(ask(A, 200))] })).toBe('ok');
      expect(close({ bookSide: 'bid', count: 200, positions: no, eventOrders: [immediate(bid(A, 200))] })).toBe('ok');
    });

    it('with a resting far-side order as well, every far-side order counts: past the position is never-flip', () => {
      const resting = [ask(A, 50), immediate(ask(A, 100))];
      expect(close({ bookSide: 'ask', count: 50, positions: yes, eventOrders: resting })).toBe('ok');
      expect(close({ bookSide: 'ask', count: 51, positions: yes, eventOrders: resting })).toBe('never-flip');
      const restingNo = [bid(A, 50), immediate(bid(A, 100))];
      expect(close({ bookSide: 'bid', count: 50, positions: no, eventOrders: restingNo })).toBe('ok');
      expect(close({ bookSide: 'bid', count: 51, positions: no, eventOrders: restingNo })).toBe('never-flip');
    });

    it('a flag that is not true counts as a resting order', () => {
      const flagged = { ticker: A, bookSide: 'ask', count: 200, immediateClose: false } as const;
      expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [flagged] })).toBe('never-flip');
      expect(close({ bookSide: 'ask', count: 100, positions: yes, eventOrders: [{ ...flagged, immediateClose: 1 as unknown as boolean }] })).toBe('never-flip');
    });

    it('an immediate close on the near side or in another market changes nothing', () => {
      expect(close({ bookSide: 'ask', count: 200, positions: yes, eventOrders: [immediate(bid(A, 500)), immediate(ask(B, 500))] })).toBe('ok');
      expect(close({ bookSide: 'ask', count: 101, positions: yes, eventOrders: [ask(A, 100), immediate(ask(B, 500))] })).toBe('never-flip');
    });

    it('does not make a bad close a close: not-a-close still comes first', () => {
      expect(close({ bookSide: 'ask', count: 300, positions: yes, eventOrders: [immediate(ask(A, 100))] })).toBe('not-a-close');
      expect(close({ bookSide: 'ask', count: 100, eventOrders: [immediate(ask(A, 100))] })).toBe('not-a-close');
    });

    it('judgeExposure still counts an immediate close at its count', () => {
      const positions = new Map([[A, 200]]);
      expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders: [immediate(ask(A, 100))] })).toBe('ok');
      expect(judge({ ticker: A, bookSide: 'ask', count: 101, positions, eventOrders: [immediate(ask(A, 100))] })).toBe('never-flip');
      // the market cap: YES 1 with an immediate ask of 2.5 (1.5 beyond the position counts, exposure 2.5): a new bid of 1 takes it to 3.5
      expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions: new Map([[A, 100]]), eventOrders: [immediate(ask(A, 250))] })).toBe('market-cap');
      // and a flat market counts an immediate order's contracts toward the cap like any other
      expect(judge({ ticker: A, bookSide: 'bid', count: 101, eventOrders: [immediate(ask(A, 200))] })).toBe('market-cap');
      expect(judge({ ticker: A, bookSide: 'bid', count: 100, eventOrders: [immediate(ask(A, 200))] })).toBe('ok');
    });
  });
});

describe('a market missing from the positions', () => {
  it('counts as flat: no never-flip, and every order in it counts', () => {
    // No position for A at all: an ask of 3 contracts opens NO and is not a never-flip case.
    expect(judge({ ticker: A, bookSide: 'ask', count: 300, positions: new Map() })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'ask', count: 301, positions: new Map() })).toBe('market-cap');
  });

  it('counts its resting orders on both sides', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions: new Map(), eventOrders: [bid(A, 100), ask(A, 100)] })).toBe('ok');
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, positions: new Map(), eventOrders: [bid(A, 100), ask(A, 100)] })).toBe('market-cap');
  });
});

describe('the caps\' lift (KaDesk\'s decision 59 points 5 to 7)', () => {
  it('capsLifted: true skips the market cap', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 301 })).toBe('market-cap');
    expect(judge({ ticker: A, bookSide: 'bid', count: 301, capsLifted: true })).toBe('ok');
  });

  it('capsLifted: true skips the event cap', () => {
    const positions = new Map([
      [B, 200],
      [C, 100],
    ]);
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions })).toBe('event-cap');
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, positions, capsLifted: true })).toBe('ok');
  });

  it('capsLifted: true skips the open-orders cap', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, openOrders: 3 })).toBe('open-orders-cap');
    expect(judge({ ticker: A, bookSide: 'bid', count: 100, openOrders: 3, capsLifted: true })).toBe('ok');
  });

  it('never-flip is never lifted', () => {
    const positions = new Map([[A, 100]]);
    expect(judge({ ticker: A, bookSide: 'ask', count: 101, positions })).toBe('never-flip');
    expect(judge({ ticker: A, bookSide: 'ask', count: 101, positions, capsLifted: true })).toBe('never-flip');
    expect(judge({ ticker: A, bookSide: 'ask', count: 100, positions, eventOrders: [ask(A, 1)], capsLifted: true })).toBe('never-flip');
    expect(judge({ ticker: A, bookSide: 'bid', count: 101, positions: new Map([[A, -100]]), eventOrders: [bid(A, 100)], capsLifted: true })).toBe('never-flip');
  });

  it('only exactly true lifts: false and absent leave the caps on', () => {
    expect(judge({ ticker: A, bookSide: 'bid', count: 301, capsLifted: false })).toBe('market-cap');
    expect(judge({ ticker: A, bookSide: 'bid', count: 301, capsLifted: 1 as unknown as boolean })).toBe('market-cap');
  });
});
