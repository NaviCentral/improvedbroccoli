import { describe, expect, it } from 'vitest';
import type { MarketQuery } from '../kalshi/client';
import { Priority } from '../kalshi/rate-limiter';
import type { CountedList, Market } from '../kalshi/types';
import { MAX_OUTCOME_PAGES, MAX_TICKERS_CHARS, readOutcomes, TICKERS_PER_REQUEST, type OutcomesClient, type WantedEvent } from './outcomes';

/**
 * Just the fields the read looks at. The settlement time (Unix seconds) is what the fake live tier filters on; by default it is later
 * than every bound the tests ask about, so a market is returned unless a test gives it an earlier one.
 */
const market = (eventTicker: string, suffix: string, result: string | null, expirationValue: string | null, settlementTs = 1_000_000): Market =>
  ({ ticker: `${eventTicker}-${suffix}`, eventTicker, result, expirationValue, settlementTs }) as Market;

/** An event asked about, whose markets can't have closed before 1000 unless said otherwise, with the tickers the caller knows (by default one, `-A`). */
const ev = (eventTicker: string, notBeforeTs = 1000, tickers: readonly string[] = [`${eventTicker}-A`]): WantedEvent => ({ eventTicker, notBeforeTs, tickers });

const counted = (markets: Market[]): CountedList<Market> => Object.assign(markets, { skipped: 0 });

/**
 * A client whose live tier serves the pages given, one page per cursor step, keeping only the markets that settled at or after the
 * query's `minSettledTs` as Kalshi does, and whose historical tier answers each request with the markets it holds that were asked for
 * by ticker, noting how many pages were pulled and with what.
 */
function fakeClient(live: Market[][], historical: Market[], opts: { failLive?: boolean; failHistorical?: boolean; onPage?: (tier: 'live' | 'historical', n: number) => void } = {}) {
  const calls: { tier: 'live' | 'historical'; q: MarketQuery; priority: Priority | undefined }[] = [];
  const pulled = { live: 0, historical: 0 };
  const serve = (tier: 'live' | 'historical', pagesOf: (q: MarketQuery) => Market[][], fail: boolean | undefined) =>
    async function* (q: MarketQuery, priority?: Priority): AsyncGenerator<CountedList<Market>> {
      calls.push({ tier, q, priority });
      if (fail) throw new Error('the request failed');
      for (const page of pagesOf(q)) {
        pulled[tier] += 1;
        opts.onPage?.(tier, pulled[tier]);
        yield counted(page);
      }
    };
  const client: OutcomesClient = {
    markets: serve('live', (q) => live.map((page) => page.filter((m) => q.minSettledTs === undefined || (m.settlementTs ?? 0) >= q.minSettledTs)), opts.failLive),
    historicalMarkets: serve('historical', (q) => [historical.filter((m) => q.tickers?.includes(m.ticker))], opts.failHistorical),
  };
  return { client, calls, pulled };
}

describe('readOutcomes', () => {
  it("asks the live tier for the series' markets that settled since the earliest bound, and the historical tier by ticker only for what the live tier lacked, each at the priority given", async () => {
    const f = fakeClient([[market('E1', 'A', 'yes', '70')]], [market('E2', 'A', 'no', '71')]);
    await readOutcomes(f.client, 'KXS', [ev('E1', 1500), ev('E2', 1000)], Priority.Background);
    expect(f.calls.map((c) => c.tier)).toEqual(['live', 'historical']);
    expect(f.calls[0]!.q).toEqual({ seriesTicker: 'KXS', status: 'settled', minSettledTs: 1000, limit: 1000 });
    expect(f.calls[1]!.q).toEqual({ tickers: ['E2-A'], limit: 1000 }); // E1-A came from the live tier; the historical list takes no time filter
    expect(f.calls.map((c) => c.priority)).toEqual([Priority.Background, Priority.Background]);
  });

  it("reads at the owner's priority by default", async () => {
    const f = fakeClient([[market('E1', 'A', 'yes', '70')]], []);
    await readOutcomes(f.client, 'KXS', [ev('E1')]);
    expect(f.calls[0]!.priority).toBe(Priority.Interactive);
  });

  it("builds one outcome per event from the markets' results and the settled value", async () => {
    const f = fakeClient([[market('E1', 'A', 'no', '70'), market('E1', 'B', 'yes', '70'), market('E1', 'C', 'no', '70')]], []);
    expect(await readOutcomes(f.client, 'KXS', [ev('E1', 1000, ['E1-A', 'E1-B', 'E1-C'])])).toEqual({
      outcomes: [{ eventTicker: 'E1', settledValue: 70, markets: [{ ticker: 'E1-A', result: 'no' }, { ticker: 'E1-B', result: 'yes' }, { ticker: 'E1-C', result: 'no' }] }],
      partial: false,
    });
  });

  it("adds the historical tier's events to the live tier's, in the order the events were asked for", async () => {
    const f = fakeClient([[market('E2', 'A', 'yes', '5')]], [market('E1', 'A', 'no', '4.5')]);
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E2')]);
    expect(outcomes.map((o) => [o.eventTicker, o.settledValue])).toEqual([['E1', 4.5], ['E2', 5]]);
  });

  it('reads in full an event whose markets sit in both tiers, asking the historical tier only for the ones the live tier lacked', async () => {
    const f = fakeClient([[market('E1', 'A', 'yes', '70')]], [market('E1', 'B', 'no', '70'), market('E1', 'C', 'no', '70'), market('E9', 'A', 'yes', '1')]);
    const { outcomes, partial } = await readOutcomes(f.client, 'KXS', [ev('E1', 1000, ['E1-A', 'E1-B', 'E1-C'])]);
    expect(outcomes).toEqual([{ eventTicker: 'E1', settledValue: 70, markets: [{ ticker: 'E1-A', result: 'yes' }, { ticker: 'E1-B', result: 'no' }, { ticker: 'E1-C', result: 'no' }] }]);
    expect(partial).toBe(false);
    expect(f.calls[1]!.q.tickers).toEqual(['E1-B', 'E1-C']);
  });

  it('leaves out the events that were not asked for, and returns nothing for an event with no settled market', async () => {
    const f = fakeClient([[market('E1', 'A', 'yes', '70'), market('OTHER', 'A', 'yes', '1')]], [market('OTHER2', 'A', 'no', '2')]);
    const { outcomes, partial } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E-NOT-SETTLED')]);
    expect(outcomes.map((o) => o.eventTicker)).toEqual(['E1']);
    expect(partial).toBe(false); // the lists simply ended: nothing was cut short
  });

  it('makes no request when no event is asked for', async () => {
    const f = fakeClient([[market('E1', 'A', 'yes', '70')]], []);
    expect(await readOutcomes(f.client, 'KXS', [])).toEqual({ outcomes: [], partial: false });
    expect(f.calls).toEqual([]);
  });

  describe('reading the live tier', () => {
    it('reads to the end of the cursor whatever the order of the pages, since Kalshi lists by creation and not by close', async () => {
      // The wanted event is on the last page, after pages of events that have nothing to do with it.
      const f = fakeClient([[market('E-OTHER', 'A', 'yes', '1')], [market('E-OTHER2', 'A', 'yes', '1')], [market('E1', 'A', 'yes', '70')]], []);
      const { outcomes, partial } = await readOutcomes(f.client, 'KXS', [ev('E1')]);
      expect(outcomes.map((o) => o.eventTicker)).toEqual(['E1']);
      expect(partial).toBe(false);
      expect(f.pulled.live).toBe(3);
    });

    it('keeps every market of an event whose markets straddle a page boundary', async () => {
      const f = fakeClient([[market('E1', 'A', 'no', '70')], [market('E0', 'A', 'yes', '1')], [market('E1', 'B', 'yes', '70')]], []);
      const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1', 1000, ['E1-A', 'E1-B'])]);
      expect(outcomes).toEqual([{ eventTicker: 'E1', settledValue: 70, markets: [{ ticker: 'E1-A', result: 'no' }, { ticker: 'E1-B', result: 'yes' }] }]);
    });

    it('starts at the earliest time asked about, in whole seconds', async () => {
      const f = fakeClient([], []);
      await readOutcomes(f.client, 'KXS', [ev('E1', 5000.9), ev('E2', 4000.5), ev('E3', 6000)]);
      expect(f.calls[0]!.q.minSettledTs).toBe(4000);
    });

    it('reads from the historical tier, by ticker, a market the live tier left out because it settled before the bound', async () => {
      // E1-B settled before the bound (1500) so Kalshi's live list leaves it out; the historical tier has it, with its own result.
      const f = fakeClient([[market('E1', 'A', 'yes', '70', 2000), market('E1', 'B', 'yes', '70', 1000)]], [market('E1', 'B', 'no', '70', 1000)]);
      const out = await readOutcomes(f.client, 'KXS', [ev('E1', 1500, ['E1-A', 'E1-B'])]);
      expect(f.calls[0]!.q.minSettledTs).toBe(1500);
      expect(f.pulled.live).toBe(1);
      expect(f.calls[1]!.q.tickers).toEqual(['E1-B']);
      expect(out).toEqual({ outcomes: [{ eventTicker: 'E1', settledValue: 70, markets: [{ ticker: 'E1-A', result: 'yes' }, { ticker: 'E1-B', result: 'no' }] }], partial: false });
    });

    it('stops at the page cap and says partial when a market asked about is still missing', async () => {
      const many = Array.from({ length: MAX_OUTCOME_PAGES + 5 }, (_, i) => [market(`E-OTHER-${i}`, 'A', 'yes', '1')]);
      const f = fakeClient(many, []);
      expect(await readOutcomes(f.client, 'KXS', [ev('E-MISSING')])).toEqual({ outcomes: [], partial: true });
      expect(f.pulled.live).toBe(MAX_OUTCOME_PAGES);
    });

    it('is not partial when the cap was hit but every market asked about had been found, or the historical tier found the rest', async () => {
      const filler = Array.from({ length: MAX_OUTCOME_PAGES + 5 }, (_, i) => [market(`E-OTHER-${i}`, 'A', 'yes', '1')]);
      const found = fakeClient([[market('E1', 'A', 'yes', '1')], ...filler], []);
      expect((await readOutcomes(found.client, 'KXS', [ev('E1')])).partial).toBe(false);
      expect(found.pulled.live).toBe(MAX_OUTCOME_PAGES);

      const later = fakeClient(filler, [market('E1', 'A', 'yes', '1')]);
      expect(await readOutcomes(later.client, 'KXS', [ev('E1')])).toMatchObject({ outcomes: [{ eventTicker: 'E1' }], partial: false });
    });
  });

  describe('reading the historical tier', () => {
    const tickersOf = (n: number): string[] => Array.from({ length: n }, (_, i) => `E-BIG-${i}`);

    it('asks for the markets in batches of at most 200 tickers, each ticker once however many events name it', async () => {
      const all = tickersOf(450);
      const f = fakeClient([], []);
      await readOutcomes(f.client, 'KXS', [ev('E-BIG', 1000, all), ev('E-BIG2', 1000, [all[0]!])]);
      const asked = f.calls.filter((c) => c.tier === 'historical').map((c) => c.q.tickers!);
      expect(asked.map((t) => t.length)).toEqual([200, 200, 50]);
      expect(asked.flat()).toEqual(all);
    });

    it('also splits a batch before its comma-joined tickers pass the length limit, keeping the order and each ticker once', async () => {
      const long = Array.from({ length: 300 }, (_, i) => `KXLONGSERIES-26NOV12-${String(i).padStart(4, '0')}-${'X'.repeat(120)}`);
      const f = fakeClient([], []);
      await readOutcomes(f.client, 'KXS', [ev('E-LONG', 1000, long), ev('E-LONG2', 1000, [long[5]!, long[0]!])]);
      const asked = f.calls.filter((c) => c.tier === 'historical').map((c) => c.q.tickers!);
      expect(asked.length).toBeGreaterThan(Math.ceil(long.length / TICKERS_PER_REQUEST)); // the count alone would have made 2
      for (const batch of asked) {
        expect(batch.length).toBeLessThanOrEqual(TICKERS_PER_REQUEST);
        expect(batch.join(',').length).toBeLessThanOrEqual(MAX_TICKERS_CHARS);
      }
      expect(asked.flat()).toEqual(long);
    });

    it('sends a single ticker longer than the length limit on its own', async () => {
      const huge = 'H'.repeat(MAX_TICKERS_CHARS + 10);
      const f = fakeClient([], []);
      await readOutcomes(f.client, 'KXS', [ev('E-HUGE', 1000, ['E-HUGE-A', huge, 'E-HUGE-B'])]);
      expect(f.calls.filter((c) => c.tier === 'historical').map((c) => c.q.tickers)).toEqual([['E-HUGE-A'], [huge], ['E-HUGE-B']]);
    });

    it('stops at the request cap and says partial while markets asked about are unread', async () => {
      const f = fakeClient([], []);
      const out = await readOutcomes(f.client, 'KXS', [ev('E-BIG', 1000, tickersOf(TICKERS_PER_REQUEST * (MAX_OUTCOME_PAGES + 1)))]);
      expect(out).toEqual({ outcomes: [], partial: true });
      expect(f.pulled.historical).toBe(MAX_OUTCOME_PAGES);
    });

    it('is not partial when the last request the cap allowed was the last one needed', async () => {
      const f = fakeClient([], []);
      expect(await readOutcomes(f.client, 'KXS', [ev('E-BIG', 1000, tickersOf(TICKERS_PER_REQUEST * MAX_OUTCOME_PAGES))])).toEqual({ outcomes: [], partial: false });
      expect(f.pulled.historical).toBe(MAX_OUTCOME_PAGES);
    });

    it('reads what the requests within the cap returned, and still says partial for the batch it never asked', async () => {
      const wanted = tickersOf(TICKERS_PER_REQUEST * (MAX_OUTCOME_PAGES + 1));
      const held = wanted.map((t) => ({ ticker: t, eventTicker: 'E-BIG', result: 'yes', expirationValue: '1' }) as Market);
      const out = await readOutcomes(fakeClient([], held).client, 'KXS', [ev('E-BIG', 1000, wanted)]);
      expect(out.partial).toBe(true);
      expect(out.outcomes[0]!.markets).toHaveLength(TICKERS_PER_REQUEST * MAX_OUTCOME_PAGES);
    });
  });

  describe('an event with no recorded market tickers', () => {
    it('is found when the live tier has it, and makes no historical request', async () => {
      const f = fakeClient([[market('E1', 'A', 'yes', '70')]], []);
      const out = await readOutcomes(f.client, 'KXS', [ev('E1', 1000, [])]);
      expect(out.outcomes.map((o) => o.eventTicker)).toEqual(['E1']);
      expect(f.calls.map((c) => c.tier)).toEqual(['live']);
    });

    it('otherwise has no outcome, and the read is partial only if the page cap kept the live tier from being read to its end', async () => {
      const f = fakeClient([[market('E-OTHER', 'A', 'yes', '1')]], [market('E1', 'A', 'yes', '70')]);
      expect(await readOutcomes(f.client, 'KXS', [ev('E1', 1000, [])])).toEqual({ outcomes: [], partial: false });
      expect(f.calls.map((c) => c.tier)).toEqual(['live']); // the historical tier can't be asked about it

      const many = Array.from({ length: MAX_OUTCOME_PAGES + 5 }, (_, i) => [market(`E-OTHER-${i}`, 'A', 'yes', '1')]);
      expect(await readOutcomes(fakeClient(many, []).client, 'KXS', [ev('E1', 1000, [])])).toEqual({ outcomes: [], partial: true });
    });
  });

  it('reads results that are not yes or no as null, and a settled value it cannot read as null', async () => {
    const f = fakeClient(
      [
        [
          market('E1', 'A', '', '70'), // voided
          market('E1', 'B', 'scalar', '70'),
          market('E1', 'C', 'YES', '70'), // Kalshi writes lower case; anything else is not read as a result
          market('E1', 'D', null, null),
          market('E2', 'A', 'yes', 'rainy'),
          market('E3', 'A', 'yes', '"1e999"'), // a value Kalshi sent as a number the client kept as quoted text
          market('E4', 'A', 'no', '1e2'),
          market('E5', 'A', 'no', '70-71'),
          market('E6', 'A', 'no', ''),
        ],
      ],
      [],
    );
    const { outcomes } = await readOutcomes(f.client, 'KXS', ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'].map((t) => ev(t)));
    expect(outcomes[0]!.markets.map((m) => m.result)).toEqual([null, null, null, null]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([70, null, null, 100, null, null]);
  });

  it('gives no settled value for a number too large for a double, though its text is a valid decimal', async () => {
    const f = fakeClient([[market('E1', 'A', 'yes', '1e400'), market('E2', 'A', 'no', '1e400'), market('E2', 'B', 'no', '1e400')]], []);
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E2', 1000, ['E2-A', 'E2-B'])]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([null, null]); // Number('1e400') is Infinity: no value to score against
    expect(outcomes.map((o) => o.markets.length)).toEqual([1, 2]);
  });

  it('takes the settled value from any market that has one, and gives none when two markets name different values', async () => {
    const f = fakeClient([[market('E1', 'A', 'no', null), market('E1', 'B', 'yes', '70'), market('E2', 'A', 'yes', '70'), market('E2', 'B', 'no', '71'), market('E3', 'A', 'no', '70.0'), market('E3', 'B', 'no', '70')]], []);
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E2'), ev('E3')]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([70, null, 70]);
  });

  it("ignores a market's empty value beside others that agree on a valid one, wherever it comes in the list", async () => {
    const f = fakeClient(
      [[market('E1', 'A', 'no', '70'), market('E1', 'B', 'yes', ''), market('E1', 'C', 'no', '70'), market('E2', 'A', 'no', ''), market('E2', 'B', 'yes', '70.0')]],
      [],
    );
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E2')]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([70, 70]);
  });

  it("gives no settled value when any market's value is not a number, even if the others state one", async () => {
    const f = fakeClient(
      [[market('E1', 'A', 'no', '70'), market('E1', 'B', 'yes', 'rainy'), market('E2', 'A', 'no', 'rainy'), market('E2', 'B', 'yes', '70'), market('E3', 'A', 'no', '70'), market('E3', 'B', 'yes', '"1e999"'), market('E3', 'C', 'no', '')]],
      [],
    );
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E2'), ev('E3')]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([null, null, null]); // whichever order they come in
  });

  it("gives no settled value when a market whose value is not a number comes first and every later market names the same valid one", async () => {
    // A value that is not a number must make the value unknown by itself: it can't be left to the later markets' disagreement with it,
    // since the markets after it agree with each other.
    const f = fakeClient([[market('E1', 'A', 'no', 'rainy'), market('E1', 'B', 'yes', '70'), market('E1', 'C', 'no', '70')]], []);
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1', 1000, ['E1-A', 'E1-B', 'E1-C'])]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([null]);
  });

  it('compares values by their exact decimal text, not as floats', async () => {
    // These two differ in the 20th digit, so they are the same double; read as numbers they would agree.
    const f = fakeClient([[market('E1', 'A', 'no', '0.10000000000000000001'), market('E1', 'B', 'yes', '0.10000000000000000002'), market('E2', 'A', 'no', '1e1'), market('E2', 'B', 'yes', '10.00')]], []);
    const { outcomes } = await readOutcomes(f.client, 'KXS', [ev('E1'), ev('E2')]);
    expect(outcomes.map((o) => o.settledValue)).toEqual([null, 10]);
  });

  it('fails when a tier cannot be read, so an event in it is not mistaken for one that did not settle', async () => {
    const live = fakeClient([[market('E1', 'A', 'yes', '70')]], [], { failLive: true });
    await expect(readOutcomes(live.client, 'KXS', [ev('E1')])).rejects.toThrow('the request failed');
    const historical = fakeClient([[market('E1', 'A', 'yes', '70')]], [], { failHistorical: true });
    await expect(readOutcomes(historical.client, 'KXS', [ev('E1'), ev('E2')])).rejects.toThrow('the request failed');
    // ...but a historical tier that fails is never asked when the live one had every market
    await expect(readOutcomes(historical.client, 'KXS', [ev('E1')])).resolves.toMatchObject({ outcomes: [{ eventTicker: 'E1' }] });
  });

  it('stops between pages once aborted, and makes no later request', async () => {
    const controller = new AbortController();
    const f = fakeClient([[market('E-A', 'A', 'yes', '1')], [market('E-B', 'A', 'yes', '1')], [market('E-C', 'A', 'yes', '1')]], [market('E-D', 'A', 'yes', '1')], {
      onPage: (tier, n) => {
        if (tier === 'live' && n === 2) controller.abort();
      },
    });
    await expect(readOutcomes(f.client, 'KXS', [ev('E-MISSING')], Priority.Interactive, controller.signal)).rejects.toThrow('aborted');
    expect(f.pulled).toEqual({ live: 2, historical: 0 });
    expect(f.calls.map((c) => c.tier)).toEqual(['live']);
  });

  it('stops between historical batches once aborted', async () => {
    const controller = new AbortController();
    const wanted = Array.from({ length: TICKERS_PER_REQUEST * 2 + 1 }, (_, i) => `E-BIG-${i}`);
    const f = fakeClient([], [], { onPage: (tier) => tier === 'historical' && controller.abort() });
    await expect(readOutcomes(f.client, 'KXS', [ev('E-BIG', 1000, wanted)], Priority.Interactive, controller.signal)).rejects.toThrow('aborted');
    expect(f.calls.filter((c) => c.tier === 'historical')).toHaveLength(1);
  });

  it('makes no request when it is aborted already', async () => {
    const controller = new AbortController();
    controller.abort();
    const f = fakeClient([[market('E1', 'A', 'yes', '1')]], []);
    await expect(readOutcomes(f.client, 'KXS', [ev('E1')], Priority.Interactive, controller.signal)).rejects.toThrow('aborted');
    expect(f.calls).toEqual([]);
  });

  it('throws on an abort that arrives during the last page, rather than answering a caller that has gone', async () => {
    const controller = new AbortController();
    const f = fakeClient([[market('E1', 'A', 'yes', '1')]], [], { onPage: () => controller.abort() });
    await expect(readOutcomes(f.client, 'KXS', [ev('E1')], Priority.Interactive, controller.signal)).rejects.toThrow('aborted');
  });
});
