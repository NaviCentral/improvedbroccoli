/** The ladder's reads, against invented events and a fake client (no real data). */
import { describe, expect, it } from 'vitest';
import { Priority } from '../kalshi/rate-limiter';
import { createLadderReads, EVENT_CANDLE_CAP, type LadderCandleBar, type LadderClient } from './ladder-reads';

const SERIES = 'KXSYNHIGH';
const T0 = 1_800_000_000; // a Unix second that is on the hour (1_800_000_000 / 3600 = 500_000)

const live = () => new AbortController().signal;

// ---- the history ----------------------------------------------------------------------------------------------------------

const bar = (endTs: number, bid: number | null, ask: number | null): LadderCandleBar => ({ endTs, yesBidClose: bid, yesAskClose: ask });

interface CandleCall {
  seriesTicker: string;
  eventTicker: string;
  periodMinutes: number;
  startTs: number;
  endTs: number;
  priority?: Priority;
}

/** A client whose candles come from `answer`, which gets each call (and its number, from 0). */
function candleClient(answer: (call: CandleCall, n: number) => ReturnType<LadderClient['eventCandles']> | Awaited<ReturnType<LadderClient['eventCandles']>>) {
  const calls: CandleCall[] = [];
  const client: LadderClient = {
    eventsWithMarkets: async () => {
      throw new Error('not used');
    },
    eventCandles: async (seriesTicker, eventTicker, q, priority) => {
      const call = { seriesTicker, eventTicker, ...q, priority };
      calls.push(call);
      return answer(call, calls.length - 1);
    },
  };
  return { client, calls };
}

const EV = `${SERIES}-26NOV12`;
const historyRead = (client: LadderClient, period: 1 | 60, from: number, to: number, signal = live()) =>
  createLadderReads(client, Priority.Interactive).eventHistory(SERIES, EV, period, from, to, signal);
/** Just the markets' lines; the tests of `incomplete` use `historyRead`. */
const history = async (client: LadderClient, period: 1 | 60, from: number, to: number, signal = live()) => (await historyRead(client, period, from, to, signal)).markets;

describe('eventHistory', () => {
  it('asks for the range once, in the period given', async () => {
    const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: null }));
    await history(client, 60, T0, T0 + 4 * 3600);
    expect(calls).toEqual([{ seriesTicker: SERIES, eventTicker: EV, periodMinutes: 60, startTs: T0 + 1, endTs: T0 + 4 * 3600, priority: Priority.Interactive }]);
  });

  it('gives one point per slot, each stamped with its end, and the mid of the bar that ends in it', async () => {
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 3600, 4000, 4600), bar(T0 + 7200, 5000, 5200), bar(T0 + 10_800, 6000, 6400)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 60, T0, T0 + 3 * 3600);
    expect(m).toEqual({
      ticker: `${EV}-A`,
      points: [
        { ts: T0 + 3600, mid: 0.43 },
        { ts: T0 + 7200, mid: 0.51 },
        { ts: T0 + 10_800, mid: 0.62 },
      ],
    });
  });

  it('is null before the first bar with a mid, then carries the last mid forward through a gap', async () => {
    const { client } = candleClient(() => ({
      // The first two bars have both sides empty: a $0 bid and no ask, then no bid and a $1 ask.
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 0, null), bar(T0 + 120, null, 10_000), bar(T0 + 180, 3000, 3200), bar(T0 + 360, 4000, 4200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 7 * 60);
    expect(m!.points.map((p) => p.mid)).toEqual([null, null, 0.31, 0.31, 0.31, 0.41, 0.41]);
    expect(m!.points.map((p) => p.ts)).toEqual([60, 120, 180, 240, 300, 360, 420].map((s) => T0 + s));
  });

  it('takes a mid only from a bar with both sides, whatever form Kalshi gives an empty side', async () => {
    const { client } = candleClient(() => ({
      markets: [
        {
          ticker: `${EV}-A`,
          bars: [
            bar(T0 + 60, 2000, 3000), // both sides: (2000 + 3000) / 2
            bar(T0 + 120, 4000, 10_000), // a $1 ask is empty: no mid, carries 0.25
            bar(T0 + 180, 0, 2000), // a $0 bid is empty: carries 0.25
            bar(T0 + 240, 6000, 0), // a $0 ask is empty: carries 0.25
            bar(T0 + 300, 5000, 5200),
          ],
        },
      ],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 300);
    expect(m!.points.map((p) => p.mid)).toEqual([0.25, 0.25, 0.25, 0.25, 0.51]);
  });

  it('draws no mid from a bid-only bar (1c bid, no ask), and null while it is the first bar', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 100, null), bar(T0 + 120, 4000, null)] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 120);
    expect(m!.points.map((p) => p.mid)).toEqual([null, null]);
  });

  it('draws no mid from an ask-only bar, and null while it is the first bar', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, null, 9900), bar(T0 + 120, null, 3000)] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 120);
    expect(m!.points.map((p) => p.mid)).toEqual([null, null]);
  });

  it('gives a one-sided bar a mid only when its side pins the price: a lone bid of 90% or more, a lone ask of 10% or less', async () => {
    const { client } = candleClient(() => ({
      markets: [
        { ticker: `${EV}-A`, bars: [bar(T0 + 60, 9800, null), bar(T0 + 120, 9000, null), bar(T0 + 180, 8999, null)] },
        { ticker: `${EV}-B`, bars: [bar(T0 + 60, null, 200), bar(T0 + 120, null, 1000), bar(T0 + 180, null, 1001)] },
      ],
      adjustedEndTs: null,
    }));
    const [a, b] = await history(client, 1, T0, T0 + 180);
    // A lone 89.99% bid gives none, so the 95% before it is carried; a lone 10.01% ask likewise.
    expect(a!.points.map((p) => p.mid)).toEqual([0.99, 0.95, 0.95]);
    expect(b!.points.map((p) => p.mid)).toEqual([0.01, 0.05, 0.05]);
  });

  it('carries the last two-sided mid forward over one-sided bars', async () => {
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 4000, 4200), bar(T0 + 120, 100, null), bar(T0 + 180, null, 9900), bar(T0 + 240, 6000, 6200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 240);
    expect(m!.points.map((p) => p.mid)).toEqual([0.41, 0.41, 0.41, 0.61]);
  });

  it('carries the last mid over a bar with both sides empty, or a crossed one, rather than breaking the line', async () => {
    const { client } = candleClient(() => ({
      markets: [
        {
          ticker: `${EV}-A`,
          bars: [
            bar(T0 + 60, 2000, 2200),
            bar(T0 + 120, 0, 10_000), // Kalshi's empty-book placeholders
            bar(T0 + 180, null, null),
            bar(T0 + 240, 0, 0), // a $0 bid and a $0 ask: both empty
            bar(T0 + 300, 5000, 4000), // crossed
          ],
        },
      ],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 300);
    expect(m!.points.map((p) => p.mid)).toEqual([0.21, 0.21, 0.21, 0.21, 0.21]);
  });

  it('is null in a slot whose only bar has no mid, before any other', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 0, 10_000)] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 60);
    expect(m!.points.map((p) => p.mid)).toEqual([null]);
  });

  it('ignores bars outside the range: at or before the start, and after the last slot', async () => {
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 - 60, 1000, 1200), bar(T0, 9000, 9200), bar(T0 + 120, 5000, 5200), bar(T0 + 180, 7000, 7200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 120);
    expect(m!.points).toEqual([
      { ts: T0 + 60, mid: null },
      { ts: T0 + 120, mid: 0.51 },
    ]);
  });

  it('puts a bar in the slot it ends in when the range is off the period grid, the latest bar winning', async () => {
    const from = T0 + 30; // slots end at T0 + 90, T0 + 150
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 120, 5000, 5200), bar(T0 + 90, 2000, 2200), bar(T0 + 60, 1000, 1200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, from, T0 + 150);
    expect(m!.points).toEqual([
      { ts: T0 + 90, mid: 0.21 }, // the bars ending at T0 + 60 and T0 + 90 are both in the first slot
      { ts: T0 + 150, mid: 0.51 },
    ]);
  });

  it('counts a range that ends inside a slot as a whole slot', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null }));
    const [m] = await history(client, 60, T0, T0 + 3600 + 1);
    expect(m!.points.map((p) => p.ts)).toEqual([T0 + 3600, T0 + 7200]);
  });

  it('answers each market Kalshi returned, in its order', async () => {
    const { client } = candleClient(() => ({
      markets: [
        { ticker: `${EV}-B`, bars: [bar(T0 + 60, 1000, 1000)] },
        { ticker: `${EV}-A`, bars: [] },
      ],
      adjustedEndTs: null,
    }));
    const got = await history(client, 1, T0, T0 + 60);
    expect(got).toEqual([
      { ticker: `${EV}-B`, points: [{ ts: T0 + 60, mid: 0.1 }] },
      { ticker: `${EV}-A`, points: [{ ts: T0 + 60, mid: null }] },
    ]);
  });

  describe("Kalshi's cap of 5,000 periods times markets", () => {
    const SLOTS = 1440; // a day of 1-minute slots
    const MARKETS = 8; // 8 * 1440 is over the cap; 8 * 624 = 4,992 is under it

    it('asks again for just the newest slots when the answer is cut short, and returns those', async () => {
      const tickers = Array.from({ length: MARKETS }, (_, i) => `${EV}-M${i}`);
      const { client, calls } = candleClient((call, n) => {
        if (n === 0) return { markets: tickers.map((ticker) => ({ ticker, bars: [bar(T0 + 60, 1000, 1200)] })), adjustedEndTs: T0 + 624 * 60 }; // the oldest part only
        return { markets: tickers.map((ticker) => ({ ticker, bars: [bar(call.endTs, 6000, 6200)] })), adjustedEndTs: null };
      });
      const got = await history(client, 1, T0, T0 + SLOTS * 60);
      const fit = Math.floor(EVENT_CANDLE_CAP / MARKETS) - 1; // 624
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ startTs: T0 + 1, endTs: T0 + SLOTS * 60 });
      // The second asks for the last `fit` slots: from the end of the slot before them (inclusive of nothing older), to the very end.
      expect(calls[1]).toMatchObject({ startTs: T0 + (SLOTS - fit) * 60 + 1, endTs: T0 + SLOTS * 60 });
      expect(((calls[1]!.endTs - calls[1]!.startTs + 1) / 60) * MARKETS).toBeLessThanOrEqual(EVENT_CANDLE_CAP);
      expect(got).toHaveLength(MARKETS);
      for (const m of got) {
        expect(m.points).toHaveLength(fit);
        expect(m.points[0]!.ts).toBe(T0 + (SLOTS - fit + 1) * 60);
        expect(m.points.at(-1)).toEqual({ ts: T0 + SLOTS * 60, mid: 0.61 });
        // The first answer's bars are not used: the first slot of the newest part has no value yet.
        expect(m.points[0]!.mid).toBeNull();
      }
    });

    it('asks again the same way for 60-minute periods, with the slot size in hours', async () => {
      const HOURS = 1000; // 8 markets * 1000 hours is over the cap; 8 * 624 = 4,992 is under it
      const tickers = Array.from({ length: MARKETS }, (_, i) => `${EV}-M${i}`);
      const { client, calls } = candleClient((call, n) => {
        if (n === 0) return { markets: tickers.map((ticker) => ({ ticker, bars: [] })), adjustedEndTs: T0 + 624 * 3600 };
        return { markets: tickers.map((ticker) => ({ ticker, bars: [bar(call.endTs, 6000, 6200)] })), adjustedEndTs: null };
      });
      const got = await history(client, 60, T0, T0 + HOURS * 3600);
      const fit = Math.floor(EVENT_CANDLE_CAP / MARKETS) - 1; // 624
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ periodMinutes: 60, startTs: T0 + (HOURS - fit) * 3600 + 1, endTs: T0 + HOURS * 3600 });
      for (const m of got) {
        expect(m.points).toHaveLength(fit);
        expect(m.points[0]!.ts).toBe(T0 + (HOURS - fit + 1) * 3600);
        expect(m.points.at(-1)).toEqual({ ts: T0 + HOURS * 3600, mid: 0.61 });
      }
    });

    it('asks only twice when the second answer is cut short as well, and says the history is incomplete', async () => {
      const tickers = Array.from({ length: MARKETS }, (_, i) => `${EV}-M${i}`);
      const { client, calls } = candleClient((call, n) => ({
        markets: tickers.map((ticker) => ({ ticker, bars: [bar(call.startTs + 59, 6000, 6200)] })),
        adjustedEndTs: n === 0 ? T0 + 624 * 60 : call.startTs + 300 * 60, // the second still stops well before the end
      }));
      const { markets, incomplete } = await historyRead(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(2);
      expect(incomplete).toBe(true);
      expect(markets).toHaveLength(MARKETS);
      expect(markets[0]!.points).toHaveLength(Math.floor(EVENT_CANDLE_CAP / MARKETS) - 1);
    });

    it('does not ask again when the answer covers the whole range', async () => {
      // 8 markets, so that a second request would have been made if the answer's end, equal to the range's, were taken for a cut
      const markets = Array.from({ length: MARKETS }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] }));
      const { client, calls } = candleClient(() => ({ markets, adjustedEndTs: T0 + SLOTS * 60 }));
      const got = await history(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(1);
      expect(got[0]!.points).toHaveLength(SLOTS);
      expect((await historyRead(candleClient(() => ({ markets, adjustedEndTs: T0 + SLOTS * 60 })).client, 1, T0, T0 + SLOTS * 60)).incomplete).toBe(false);
    });

    it('does not ask again when the answer has no adjusted end, even with many markets', async () => {
      const markets = Array.from({ length: MARKETS }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] }));
      const { client, calls } = candleClient(() => ({ markets, adjustedEndTs: null }));
      const got = await history(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(1);
      expect(got[0]!.points).toHaveLength(SLOTS);
    });

    it('does not ask again when the answer names no market, or the whole range would fit the cap anyway', async () => {
      const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: T0 + 60 }));
      await history(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(1);
      const one = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: T0 + 60 }));
      const got = await history(one.client, 1, T0, T0 + 600);
      expect(one.calls).toHaveLength(1); // 1 market * 10 slots is far under the cap, so a cut is not the cap's doing: the answer is used
      expect(got[0]!.points).toHaveLength(10);
    });

    it('fails when the second read fails', async () => {
      const { client } = candleClient((_call, n) => {
        if (n === 0) return { markets: Array.from({ length: MARKETS }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: T0 + 60 };
        throw new Error('second failed');
      });
      await expect(history(client, 1, T0, T0 + SLOTS * 60)).rejects.toThrow('second failed');
    });
  });

  describe('incomplete', () => {
    const cut = (n: number) => ({ markets: Array.from({ length: 8 }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: n });
    it('is false when Kalshi marked nothing and the answer reaches the end', async () => {
      const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null, incomplete: false }));
      expect((await historyRead(client, 1, T0, T0 + 600)).incomplete).toBe(false);
    });

    it("is true when Kalshi's answer says a bar could not be read", async () => {
      const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null, incomplete: true }));
      expect((await historyRead(client, 1, T0, T0 + 600)).incomplete).toBe(true);
    });

    it('is true when only the first of two reads was marked, the second being whole', async () => {
      const { client } = candleClient((_call, n) => (n === 0 ? { ...cut(T0 + 60), incomplete: true } : { ...cut(T0 + 1440 * 60), incomplete: false }));
      const read = await historyRead(client, 1, T0, T0 + 1440 * 60);
      expect(read.incomplete).toBe(true);
    });

    it('is true when only the second of two reads was marked', async () => {
      const { client } = candleClient((_call, n) => (n === 0 ? { ...cut(T0 + 60), incomplete: false } : { ...cut(T0 + 1440 * 60), incomplete: true }));
      const read = await historyRead(client, 1, T0, T0 + 1440 * 60);
      expect(read.incomplete).toBe(true);
    });

    it('is false after a second read that is whole, though the first was cut (the cap is handled, not a hole)', async () => {
      const { client, calls } = candleClient((_call, n) => (n === 0 ? cut(T0 + 60) : cut(T0 + 1440 * 60)));
      expect((await historyRead(client, 1, T0, T0 + 1440 * 60)).incomplete).toBe(false);
      expect(calls).toHaveLength(2);
    });

    it('is true when the answer is cut short but cannot be asked about again (no market named)', async () => {
      const { client } = candleClient(() => ({ markets: [], adjustedEndTs: T0 + 60 }));
      expect((await historyRead(client, 1, T0, T0 + 1440 * 60)).incomplete).toBe(true);
    });
  });

  it.each([
    { name: 'an empty range', from: T0, to: T0 },
    { name: 'a reversed range', from: T0 + 60, to: T0 },
    { name: 'more than 5,000 slots', from: T0, to: T0 + 5001 * 60 },
    { name: 'a fraction of a second', from: T0 + 0.5, to: T0 + 120 },
  ])('refuses $name', async ({ from, to }) => {
    const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: null }));
    await expect(history(client, 1, from, to)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it('accepts exactly 5,000 slots', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 5000 * 60);
    expect(m!.points).toHaveLength(5000);
  });

  it('stops when the signal has fired, before the read and after it', async () => {
    const before = new AbortController();
    before.abort();
    const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: null }));
    await expect(history(client, 1, T0, T0 + 60, before.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(0);
    const during = new AbortController();
    const slow = candleClient(() => {
      during.abort();
      return { markets: [], adjustedEndTs: null };
    });
    await expect(history(slow.client, 1, T0, T0 + 60, during.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it("hands its signal to each call to the client, the second read of a cut-short answer's included", async () => {
    const ac = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const client: LadderClient = {
      eventsWithMarkets: async () => {
        throw new Error('not used');
      },
      eventCandles: async (_s, _e, _q, _p, signal) => {
        seen.push(signal);
        return { markets: Array.from({ length: 8 }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: seen.length === 1 ? T0 + 60 : null };
      },
    };
    await history(client, 1, T0, T0 + 1440 * 60, ac.signal);
    expect(seen).toEqual([ac.signal, ac.signal]);
  });

  it('stops between the two reads of a cut-short answer', async () => {
    const ac = new AbortController();
    const { client, calls } = candleClient(() => {
      ac.abort();
      return { markets: Array.from({ length: 8 }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: T0 + 60 };
    });
    await expect(history(client, 1, T0, T0 + 1440 * 60, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(1);
  });
});
