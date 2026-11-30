import type { LiveBook } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { LiveMarketInfo } from '../live/hub';
import { readEventView, readPastResults, type EventViewReads, type PastResults } from '../pricing/reads';
import { buildEventParts, DEFAULT_VALUE_SETTINGS, NO_KEY_ACCOUNT, type ViewInput } from './event-rows';
import { depsOf, E1, EVENT, fakeClient, infoWithMarks, liveBook, RESOLUTIONS, SERIES, tickerOf } from './fixtures';
import { NO_LIVE, type HeldLive } from './live-pricing';
import { buildPayoffView } from './payoff-view';

// SYNTHETIC data only.

/**
 * The grid's rows, the threshold view (ladder and distribution) and the payoff context are built from the same
 * merged markets, so a `custom_strike` that a live message changes (a different player's ID) must reach all three: the markets then
 * don't measure the same thing, and none of the three may call them a ladder.
 */
describe("a threshold event's measure, from the hub's live custom_strike", () => {
  const player = (id: string) => JSON.stringify({ football_player: id });
  const above = (key: string, bound: number): (typeof E1)[number] => [
    key,
    { strike_type: 'greater', floor_strike: bound, cap_strike: null, yes_sub_title: `Above ${bound}`, custom_strike: { football_player: 'p1' } },
  ];
  const book = (mid: number): LiveBook => liveBook([[mid - 100, 100_000]], [[mid + 100, 100_000]]);
  const live = (customStrike: string): LiveMarketInfo => ({ ...infoWithMarks([]), strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike } });

  async function world() {
    const c = fakeClient();
    c.state.markets = [above('A', 70), above('B', 80), above('C', 90), above('D', 100)];
    c.state.event = { mutually_exclusive: false };
    const deps = depsOf(c.client);
    const reads: EventViewReads = await readEventView(deps, EVENT);
    const past: PastResults = (await readPastResults(deps, SERIES)).value;
    const tickers = c.state.markets.map(([k]) => tickerOf(k));
    const held = new Map<string, HeldLive>(tickers.map((t, n) => [t, { ...NO_LIVE, book: book([8050, 5550, 6050, 2050][n]!) }]));
    const input = (infos: Map<string, LiveMarketInfo>): ViewInput => ({
      eventTicker: EVENT,
      state: 'ready',
      reads,
      held,
      infos,
      flows: new Map(),
      flowWindowSec: 0,
      feeUpdates: [],
      resolutions: RESOLUTIONS,
      pastResults: past,
      createdTickers: [],
      sessionChanged: false,
      method: 'power',
      owner: { state: 'ready', method: 'power', values: new Map() },
      valueSettings: DEFAULT_VALUE_SETTINGS,
      settingsRead: true,
      account: NO_KEY_ACCOUNT,
      now: Math.floor(Date.now() / 1000),
    });
    return { tickers, input };
  }

  /** What the grid, the distribution and the payoff each say about the event, one leg on its first market. */
  function verdicts(w: Awaited<ReturnType<typeof world>>, infos: Map<string, LiveMarketInfo>) {
    const { view, payoff } = buildEventParts(w.input(infos));
    const preview = buildPayoffView({
      eventTicker: EVENT,
      eventState: 'ready',
      context: payoff,
      legs: [{ ticker: w.tickers[0]!, side: 'yes', quantity: 100, price: null }],
      presets: [],
      interestRate: 0,
      settingsRead: true,
    });
    return {
      gridLadder: view.probability.kind === 'reference' && w.tickers.every((t) => view.markets.find((m) => m.ticker === t)?.probability !== null),
      distribution: view.distribution.kind,
      contextDistribution: payoff!.distribution?.kind ?? null,
      kind: preview.kind,
      figures: preview.figures.kind,
    };
  }

  it('is a ladder in the grid, the distribution and the payoff while the markets share their custom_strike', async () => {
    const w = await world();
    expect(verdicts(w, new Map())).toEqual({ gridLadder: true, distribution: 'value', contextDistribution: 'value', kind: 'threshold', figures: 'value' });
  });

  it('is no ladder, no distribution and no payoff kind in all three when a live message gives one market another custom_strike, and a ladder again when they agree', async () => {
    const w = await world();
    const [a, b] = w.tickers as [string, string, string, string];

    // B is now another player's market (the others are p1's, from the read).
    const split = verdicts(w, new Map([[b, live(player('p2'))]]));
    expect(split).toEqual({ gridLadder: false, distribution: 'none', contextDistribution: null, kind: null, figures: 'withheld' });

    // Every market gives the same live custom_strike, though it is not the read's: the same measure, so a ladder again.
    const agree = new Map(w.tickers.map((t) => [t, live(player('p2'))]));
    expect(verdicts(w, agree)).toEqual({ gridLadder: true, distribution: 'value', contextDistribution: 'value', kind: 'threshold', figures: 'value' });

    // The live value of the one market that differed is back to the read's: a ladder again, whichever market it was.
    expect(verdicts(w, new Map([[a, live(player('p1'))]]))).toEqual({ gridLadder: true, distribution: 'value', contextDistribution: 'value', kind: 'threshold', figures: 'value' });
  });
});
