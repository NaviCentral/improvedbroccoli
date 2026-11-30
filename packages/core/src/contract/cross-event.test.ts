/**
 * The cross-check of the event grid's live view (KaDesk's decision 62 point 4; test support, not shipped): the REAL core's event service
 * (`EventLive`, built as events/event-live-*.test.ts build it: a fake hub, the fixture event's reads, the owner's probabilities, the
 * account's reads and the value settings) and a `FakeCore` set up with the same event (the same tickers, labels and quotes, taken from
 * the real view), each subscribed once; their first `ready` `event-live` views are compared in shape (shape.ts). The real view is
 * reached through the service itself (no stand-in builder). Where a value must match too (the tickers in order, the labels, the best bid
 * and ask, the sums, the weight of money), the case says so. Synthetic data only.
 *
 * Two stages of the one event: its first ready view (no live book yet: every quote and sum null) and the view once every market's live
 * book has spoken (bids of 300 and asks of 100 at the top, so a weight of money worked out the wrong way round shows). Two events: the fixture's bracket event, which the pricing core proves and prices (so the real view is full of
 * figures), and the same event flagged by Kalshi as not mutually exclusive (nothing proven, nothing priced), which is the state the
 * fake builder's placeholders stand for.
 *
 * The views before any read has answered (`emptyEventView`: reading, failed, not-found) are compared with the real core's own, the first
 * one being the real core's first push on a subscription.
 *
 * The known differences, each named in `PLACEHOLDERS` with its reason: the builder fills those fields with a placeholder on purpose
 * (event-view.ts). Each is checked to be needed (a stale entry fails), and on the unproven event the placeholders are compared with no
 * exception, where the builder's value is the real core's own.
 */
import { emptyEventView, eventView, FakeCore } from '@improvedbroccoli/fake-core/core';
import type { CoreToUi, EventLiveView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { advance, harness, NOW, tick, TICKERS, useFakeClock } from '../events/event-live-test-support';
import { EVENT, liveBook } from '../events/fixtures';
import { shapeDifference } from './shape';

useFakeClock();

/**
 * The fields the builder fills with a placeholder on purpose, where the real core's priced event has another kind (or another variant)
 * of value. A path: `[]` stands for an array's items. The reason is the builder's (event-view.ts's header).
 */
const PLACEHOLDERS: Array<{ path: string; reason: string }> = [
  { path: '$.subTitle', reason: "the builder gives no sub-title (null); the real one is Kalshi's text" },
  { path: '$.seriesTicker', reason: "the builder gives no series (null); the real one is the event's series" },
  { path: '$.markets[].probability', reason: 'null in the builder (no fair probability); a number on a proven event' },
  { path: '$.markets[].value.fair.yes', reason: 'withheld `not-proven` in the builder; priced (a probability, expected value and Kelly) on a proven event' },
  { path: '$.markets[].value.fair.no', reason: 'withheld `not-proven` in the builder; priced (a probability, expected value and Kelly) on a proven event' },
  { path: '$.coverage', reason: '`not-proven` in the builder; `proven` for the fixture bracket event' },
  { path: '$.arbitrage', reason: 'withheld `not-proven` in the builder; a value (both sides) on a proven event with live books' },
  { path: '$.probability', reason: '`none` in the builder; `fair` on a proven bracket event' },
  { path: '$.distribution', reason: '`none` in the builder; a value (bins) on a proven bracket event' },
];
const PLACEHOLDER_PATHS = PLACEHOLDERS.map((p) => p.path);

const segments = (path: string): string[] => path.replace(/^\$\.?/, '').split('.').flatMap((s) => (s.endsWith('[]') ? [s.slice(0, -2), '[]'] : [s]));

/** The value at a placeholder's path (an array taken at its first item), or undefined. */
function pick(v: unknown, path: string): unknown {
  let cur = v;
  for (const s of segments(path)) {
    if (s === '[]') cur = Array.isArray(cur) ? cur[0] : undefined;
    else cur = cur !== null && typeof cur === 'object' ? (cur as Record<string, unknown>)[s] : undefined;
    if (cur === undefined) return undefined;
  }
  return cur;
}

/** A copy of `v` with the value at each path (in every item of the arrays on the way) replaced by null. */
function blank<T>(v: T, paths: string[]): T {
  const copy = JSON.parse(JSON.stringify(v)) as unknown;
  const walk = (node: unknown, segs: string[]): void => {
    const [head, ...rest] = segs;
    if (head === undefined || node === null || typeof node !== 'object') return;
    if (head === '[]') {
      if (!Array.isArray(node)) return;
      for (let i = 0; i < node.length; i++) {
        if (rest.length === 0) node[i] = null;
        else walk(node[i], rest);
      }
      return;
    }
    const o = node as Record<string, unknown>;
    if (!(head in o)) return;
    if (rest.length === 0) o[head] = null;
    else walk(o[head], rest);
  };
  for (const p of paths) walk(copy, segments(p));
  return copy as T;
}

type Stage = 'first ready view (no live book)' | 'every live book in';
const STAGES: Stage[] = ['first ready view (no live book)', 'every live book in'];
interface Pair {
  real: EventLiveView;
  fake: EventLiveView;
  /** The fake core's own faults and the messages it rejected. */
  faults: unknown[];
  rejected: unknown[];
}

/** The fake core's version of the real view's event: the same tickers, labels and quotes, and the rest as the builder gives it, pushed to one subscription. */
function fakeOf(real: EventLiveView): Omit<Pair, 'real'> {
  const messages: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => void messages.push(m), now: () => NOW, setTimer: () => 0, clearTimer: () => undefined });
  const view = eventView(
    real.eventTicker,
    real.markets.map((m) => ({
      ticker: m.ticker,
      label: m.label,
      status: m.status,
      result: m.result,
      openTs: m.openTs,
      closeTs: m.closeTs,
      yesBid: m.yesBid,
      yesBidQty: m.yesBidQty,
      yesAsk: m.yesAsk,
      yesAskQty: m.yesAskQty,
      last: m.last,
      volume: m.volume,
      openInterest: m.openInterest,
      book: m.book,
      strikeLo: m.strikeLo,
      strikeHi: m.strikeHi,
    })),
    { title: real.title, category: real.category },
  );
  core.events.set(real.eventTicker, view);
  core.receive({ type: 'event-subscribe', id: 1, eventTicker: real.eventTicker, record: false });
  const first = messages.find((m) => m.type === 'event-live');
  core.stop();
  if (first === undefined || first.type !== 'event-live') throw new Error('the fake core pushed no event-live');
  return { fake: first.view, faults: [...core.faults], rejected: [...core.rejected] };
}

/** The real service's views of the event in the two stages, each with the fake core's. `proven`: the fixture bracket event; else the same event, not mutually exclusive. */
async function run(proven: boolean): Promise<Record<Stage, Pair>> {
  const h = harness();
  h.accountStore.s.positions.set(EVENT, { state: 'read', value: false, readAt: NOW / 1000 });
  if (!proven) h.c.state.event = { mutually_exclusive: false };
  h.subscribe();
  await tick();
  const firstReady = h.pushes.find((v) => v.state === 'ready');
  if (firstReady === undefined) throw new Error('the real service pushed no ready view');
  const snapshot = (v: EventLiveView): EventLiveView => JSON.parse(JSON.stringify(v)) as EventLiveView;
  const first = snapshot(firstReady);
  // A live book on every market, asymmetric: bids at 10 cents (3 contracts), asks at 15 cents (1 contract).
  for (const sub of [...h.hub.subs.values()]) h.hub.live(sub.spec.ticker, { book: liveBook([[1000, 300]], [[1500, 100]]) });
  await advance(500);
  const live = snapshot(h.last());
  return {
    'first ready view (no live book)': { real: first, ...fakeOf(first) },
    'every live book in': { real: live, ...fakeOf(live) },
  };
}

// A run is made inside the first case that needs it: it takes the fake clock that case set (a run takes no real time).
let provenRun: Promise<Record<Stage, Pair>> | undefined;
let unprovenRun: Promise<Record<Stage, Pair>> | undefined;
const proven = (): Promise<Record<Stage, Pair>> => (provenRun ??= run(true));
const unproven = (): Promise<Record<Stage, Pair>> => (unprovenRun ??= run(false));

const quote = (m: EventLiveView['markets'][number]) => ({
  ticker: m.ticker,
  label: m.label,
  yesBid: m.yesBid,
  yesBidQty: m.yesBidQty,
  yesAsk: m.yesAsk,
  yesAskQty: m.yesAskQty,
  weightOfMoney: m.weightOfMoney,
});

describe('the event grid view, real core against the fake core: the fixture bracket event, priced', () => {
  it('the real view is the full one these cases need: ready, and proven and priced once the books are in', async () => {
    const r = await proven();
    for (const s of STAGES) expect(r[s].real.state).toBe('ready');
    expect(r['every live book in'].real).toMatchObject({ coverage: { kind: 'proven' }, probability: { kind: 'fair' }, distribution: { kind: 'value' }, arbitrage: { kind: 'value' } });
    expect(r['every live book in'].real.markets[0]?.value.fair.yes.ev.kind).toBe('value');
  });

  for (const stage of STAGES) {
    it(`${stage}: the views have the same shape, but for the named placeholders`, async () => {
      const { real, fake } = (await proven())[stage];
      expect(shapeDifference(blank(real, PLACEHOLDER_PATHS), blank(fake, PLACEHOLDER_PATHS))).toBeUndefined();
    });

    it(`${stage}: the same event, the same tickers in order, and the same labels, quotes, sums and weight of money`, async () => {
      const { real, fake } = (await proven())[stage];
      expect(real.eventTicker).toBe(EVENT);
      expect(fake.eventTicker).toBe(EVENT);
      expect(fake.state).toBe('ready');
      expect(real.markets.map((m) => m.ticker)).toEqual(TICKERS);
      expect(fake.markets.map((m) => m.ticker)).toEqual(TICKERS);
      expect(fake.markets.map((m) => m.label)).toEqual(['70 or below', '71 to 72', '73 to 74', '75 to 76', '77 or above']);
      expect(fake.markets.map(quote)).toEqual(real.markets.map(quote));
      expect(fake.bidSum).toBe(real.bidSum);
      expect(fake.askSum).toBe(real.askSum);
      if (stage === 'every live book in') {
        // The books are bids at 10 cents and asks at 15 cents in every market (`run`).
        expect(real.markets.map((m) => [m.yesBid, m.yesAsk])).toEqual(TICKERS.map(() => [1000, 1500]));
        expect(real.bidSum).toBe(5000);
        expect(real.askSum).toBe(7500);
        // 300 of 400 at the top is 0.75 (the inverted formula would give 0.25), on both.
        expect(real.markets.every((m) => m.weightOfMoney === 0.75)).toBe(true);
        expect(fake.markets.every((m) => m.weightOfMoney === 0.75)).toBe(true);
      } else {
        expect(real.bidSum).toBeNull();
        expect(fake.askSum).toBeNull();
      }
    });
  }

  it('every placeholder is needed: the real view and the fake differ there, where the real one is priced', async () => {
    const { real, fake } = (await proven())['every live book in'];
    for (const p of PLACEHOLDERS) {
      const a = pick(real, p.path);
      const b = pick(fake, p.path);
      expect(a, `${p.path} is in the real view`).not.toBeUndefined();
      expect(b, `${p.path} is in the fake view`).not.toBeUndefined();
      expect(shapeDifference(a, b, p.path), `${p.path} (${p.reason}) no longer differs: take it off the list`).toBeDefined();
    }
  });

  it('a market row has the same keys and the same shape, the priced figures aside', async () => {
    const { real, fake } = (await proven())['every live book in'];
    const row = ['$.probability', '$.value.fair.yes', '$.value.fair.no'];
    for (let i = 0; i < real.markets.length; i++) {
      expect(Object.keys(fake.markets[i]!).sort(), `row ${i}'s keys`).toEqual(Object.keys(real.markets[i]!).sort());
      expect(shapeDifference(blank(real.markets[i], row), blank(fake.markets[i], row), `$.markets[${i}]`)).toBeUndefined();
    }
    // The strike bounds: the lower open tail and the upper one are null in both.
    expect(fake.markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual(real.markets.map((m) => [m.strikeLo, m.strikeHi]));
    expect(real.markets[0]?.strikeLo).toBeNull();
    expect(real.markets[4]?.strikeHi).toBeNull();
  });

  it('the account block and the owner block have the same shape, with no exception', async () => {
    for (const stage of STAGES) {
      const { real, fake } = (await proven())[stage];
      expect(shapeDifference(real.account, fake.account), `${stage}: account`).toBeUndefined();
      expect(shapeDifference(real.owner, fake.owner), `${stage}: owner`).toBeUndefined();
      expect(Object.keys(fake.account).sort()).toEqual(Object.keys(real.account).sort());
      // The reads are `read` on both, the bankroll sized by the portfolio value.
      for (const v of [real, fake]) {
        expect(v.account.portfolio.state).toBe('read');
        expect(v.account.positions).toMatchObject({ state: 'read', holdsAny: false });
        expect(v.account.settings).toBe('read');
        expect(v.account.bankroll?.source).toBe('portfolio');
        expect(v.owner).toEqual({ state: 'ready', method: 'power' });
      }
    }
  });

  it("the value figures' withheld form is the same: the owner's side before a probability is set, on both", async () => {
    const { real, fake } = (await proven())['every live book in'];
    const realMine = real.markets[0]!.value.mine;
    const fakeMine = fake.markets[0]!.value.mine;
    expect(shapeDifference(realMine, fakeMine)).toBeUndefined();
    expect(realMine.yes.ev).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(realMine.yes.kelly).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(fakeMine.yes.ev).toEqual(realMine.yes.ev);
    expect(fakeMine.no.kelly).toEqual(realMine.no.kelly);
    expect(fakeMine.yes.probability).toBeNull();
    expect(realMine.yes.probability).toBeNull();
    // The builder's withheld figure is also the form of the fair side's in the real core's priced row (a `withheld` figure sits where a `value` one is).
    const withheld = real.markets[0]!.value.fair.no.kelly;
    expect(withheld.kind).toBe('withheld');
    expect(shapeDifference(withheld, fake.markets[0]!.value.fair.no.kelly)).toBeUndefined();
  });
});

describe('the event grid view, real core against the fake core: an event nothing proves, the placeholders compared with no exception', () => {
  for (const stage of STAGES) {
    it(`${stage}: the views have the same shape but for the event's own text`, async () => {
      const { real, fake } = (await unproven())[stage];
      expect(real.state).toBe('ready');
      const own = ['$.subTitle', '$.seriesTicker'];
      expect(shapeDifference(blank(real, own), blank(fake, own))).toBeUndefined();
      // Kalshi's flag is a boolean on a ready view, and the builder's `false` is the real one here.
      expect(real.mutuallyExclusive).toBe(false);
      expect(fake.mutuallyExclusive).toBe(false);
      // The coverage, the arbitrage, the probability, the distribution and every row's figures are compared whole.
      expect(shapeDifference(real.coverage, fake.coverage)).toBeUndefined();
      expect(shapeDifference(real.arbitrage, fake.arbitrage)).toBeUndefined();
      expect(shapeDifference(real.probability, fake.probability)).toBeUndefined();
      expect(shapeDifference(real.distribution, fake.distribution)).toBeUndefined();
    });

    it(`${stage}: the real core's words for an unproven event are the builder's, and no row is priced`, async () => {
      const { real, fake } = (await unproven())[stage];
      expect(real.coverage.kind).toBe('not-proven');
      expect(fake.coverage).toEqual(real.coverage);
      expect(fake.arbitrage).toEqual(real.arbitrage);
      expect(fake.probability).toEqual(real.probability);
      expect(fake.distribution).toEqual(real.distribution);
      expect(fake.markets.map((m) => m.probability)).toEqual(real.markets.map((m) => m.probability));
      // On an unproven event both sides are withheld alike: the fair side `not-proven` (the event's coverage), the owner's `no-probability`.
      expect(fake.markets.map((m) => m.value.mine)).toEqual(real.markets.map((m) => m.value.mine));
      expect(fake.markets.map((m) => m.value.fair)).toEqual(real.markets.map((m) => m.value.fair));
      for (const m of [...real.markets, ...fake.markets]) {
        for (const side of [m.value.fair.yes, m.value.fair.no]) {
          expect(side.probability).toBeNull();
          expect(side.ev.kind).toBe('withheld');
          expect(side.kelly.kind).toBe('withheld');
        }
      }
      expect(real.markets[0]?.value.fair.yes.ev).toEqual({ kind: 'withheld', reason: 'not-proven' });
      expect(fake.markets[0]?.value.fair.yes.ev).toEqual({ kind: 'withheld', reason: 'not-proven' });
    });
  }
});

describe('the views before a read has answered, real core against `emptyEventView`', () => {
  /** The fake core's first push for an event it has no view for. */
  function fakeFirst(): EventLiveView {
    const messages: CoreToUi[] = [];
    const core = new FakeCore({ send: (m) => void messages.push(m), now: () => NOW, setTimer: () => 0, clearTimer: () => undefined });
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVENT, record: false });
    core.stop();
    const first = messages[0];
    if (first === undefined || first.type !== 'event-live') throw new Error('the fake core pushed no event-live');
    return first.view;
  }

  /** The two views alike in shape, and equal in value but for the account block's read times (the real core's are its clock's). */
  function expectAlike(real: EventLiveView, fake: EventLiveView): void {
    expect(shapeDifference(real, fake)).toBeUndefined();
    expect({ ...fake, account: undefined }).toEqual({ ...real, account: undefined });
    expect(fake.account).toMatchObject({ settings: real.account.settings, portfolio: { state: real.account.portfolio.state }, positions: { state: real.account.positions.state }, bankroll: { source: 'portfolio' } });
  }

  const harnessWithPositions = () => {
    const h = harness();
    h.accountStore.s.positions.set(EVENT, { state: 'read', value: false, readAt: NOW / 1000 });
    return h;
  };

  it("the real core's first push on a subscription is `reading` and is the fake core's first push for an event with no view, which is `emptyEventView`", () => {
    const h = harnessWithPositions();
    h.subscribe();
    const real = h.pushes[0];
    expect(real?.state).toBe('reading');
    expectAlike(real!, fakeFirst());
    expectAlike(real!, emptyEventView(EVENT, 'reading'));
  });

  it("`failed` is the real core's view after a read that failed", async () => {
    const h = harnessWithPositions();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 500;
    h.subscribe();
    await tick();
    expect(h.last().state).toBe('failed');
    expectAlike(h.last(), emptyEventView(EVENT, 'failed'));
  });

  it("`not-found` is the real core's view after a re-read that says there is no such event", async () => {
    const h = harnessWithPositions();
    h.subscribe();
    await tick();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await advance(5_000);
    expect(h.last().state).toBe('not-found');
    expectAlike(h.last(), emptyEventView(EVENT, 'not-found'));
  });
});

describe('the fake core', () => {
  it('faulted nowhere and rejected no message, for either event', async () => {
    for (const r of [await proven(), await unproven()]) {
      for (const s of STAGES) {
        expect(r[s].faults).toEqual([]);
        expect(r[s].rejected).toEqual([]);
      }
    }
  });
});
