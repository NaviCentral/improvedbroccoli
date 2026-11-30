/**
 * The cross-check of the payoff preview (KaDesk's decision 62 point 4; test support, not shipped): the REAL core's payoff subscription (the real
 * `DataChannel` over the real event service, `EventLive`, built as events/event-live-*.test.ts build it: a fake hub, the fixture event's
 * reads, the owner's probabilities, the account's reads and the value settings) and a `FakeCore` (packages/fake-core, fake-payoff.ts)
 * set up with the same event, both sent the same window messages (`payoff-subscribe`, `payoff-legs`). The views each pushes are
 * compared in shape (shape.ts); where a value must match too (the event, the legs, the kind, the markets, the withheld reasons), the
 * case says so. The real view is reached through the channel and the service themselves (no stand-in builder). Synthetic data only.
 *
 * The stages of one subscription: its first push, before any event read (the real core's view with no context, the fake core's
 * `emptyPayoffView` for an event the test has not set); then, once the fixture's bracket event is read and every market's live book has
 * spoken (bids of 300 at 10 cents and asks of 100 at 15 cents at the top), the real core's view, beside the fake core's once the test
 * sets the event as a Playwright script would: the test's own markets (the fixture's tickers and their labels, written out here, not
 * copied from the real view) and the rest as the builders give it, the preset cards on the real view's line (its five outcomes), with
 * the figures withheld as `no-legs` while there are no legs (the real core's order: no legs is checked after the event is supported).
 *
 * The preset cards are compared by value: each card's kind, and its ends (or its withheld reason), after the first subscription and
 * after a `payoff-presets` message to both cores. A table test sends every kind, with every end from `null` to one past the line's
 * last outcome, on lines of two to five outcomes with and without probabilities, through the real `resolveTarget` and through the
 * fake's `payoffPresets`, and compares what each makes, so a change to the real rule (the median edge, the likeliest outcome, the
 * inside and outside defaults) that the fake doesn't follow fails here.
 *
 * The known differences, each named in `PLACEHOLDERS` with its reason: the builders fill those fields with their own simple build,
 * where the real core works out each target's builds on the fixture's five outcomes. Each is checked to be needed (a stale entry fails).
 */
import { EVENTS_UNAVAILABLE, emptyPayoffView, FakeCore, payoffFigures, payoffPresets, payoffView, type PayoffSpec } from '@improvedbroccoli/fake-core/core';
import { PAYOFF_PRESET_KINDS, type CoreToUi, type PayoffLeg, type PayoffPresetKind, type PayoffPresets, type PayoffPresetSpec, type PayoffView, type UiToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel } from '../data-channel';
import { advance, harness, NOW, tick, TICKERS, useFakeClock } from '../events/event-live-test-support';
import { EVENT, liveBook } from '../events/fixtures';
import { resolveTarget } from '../pricing/presets';
import { shapeDifference } from './shape';

useFakeClock();

/**
 * The fields the builders fill on their own line, where the real core's view of the fixture event has another kind of value. A path:
 * `[]` stands for an array's items.
 */
const PLACEHOLDERS: Array<{ path: string; reason: string }> = [
  {
    path: '$.presets.value.cards[].value.narrowing',
    reason: "the builders' card has no narrowing (null); on the fixture's five-outcome line an 'above' target is a run of more than one, narrowed step by step (an array)",
  },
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

/** One contract of YES on the event's lowest market, at the live book. */
const LEG: PayoffLeg = { ticker: TICKERS[0]!, side: 'yes', quantity: 100, price: null };
/** One contract of NO on the second market, at the live book (the books' one contract at the YES ask is the NO bid close-now sells to). */
const LEG_NO: PayoffLeg = { ticker: TICKERS[1]!, side: 'no', quantity: 100, price: null };
/** Two preset cards with every end left to the core: above the median, and not the likeliest outcome. */
const PRESETS: PayoffPresetSpec[] = [
  { kind: 'above', from: null, to: null, quantity: 100 },
  { kind: 'not', from: null, to: null, quantity: 100 },
];

const ID = 21;

/** The real channel over the real event service, and the fake core, each with what it sent (the real messages as JSON copies). */
function rig() {
  const h = harness();
  h.accountStore.s.positions.set(EVENT, { state: 'read', value: false, readAt: NOW / 1000 });
  const real: CoreToUi[] = [];
  const dropped: string[] = [];
  const failures: string[] = [];
  const channel = new DataChannel({
    send: (m) => void real.push(JSON.parse(JSON.stringify(m)) as CoreToUi),
    services: () => undefined,
    events: h.service,
    onDrop: (d) => void dropped.push(d),
    onFailure: (f) => void failures.push(f),
  });
  const fake: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => void fake.push(m), now: () => NOW, setTimer: () => 0, clearTimer: () => undefined });
  return {
    h,
    channel,
    core,
    real,
    fake,
    dropped,
    failures,
    /** The same window message to both cores. */
    send(m: UiToCore): void {
      channel.handle(m);
      core.receive(m);
    },
    stop(): void {
      channel.close();
      h.service.stop();
      core.stop();
    },
  };
}
type Rig = ReturnType<typeof rig>;

/** The payoff views pushed to `ID`, in order. */
const viewsOf = (out: CoreToUi[]): PayoffView[] => out.flatMap((m) => (m.type === 'payoff-live' && m.id === ID ? [m.view] : []));
const lastOf = (out: CoreToUi[]): PayoffView => {
  const v = viewsOf(out).at(-1);
  if (v === undefined) throw new Error('no payoff view pushed');
  return v;
};

/** The fixture event's markets as the test writes them (the tickers the fixture makes, the labels its rows carry): not read off the real view. */
const LABELS = ['70 or below', '71 to 72', '73 to 74', '75 to 76', '77 or above'];
const MARKETS: PayoffView['markets'] = TICKERS.map((ticker, i) => ({ ticker, label: LABELS[i]! }));

/**
 * What a Playwright script would set for the event: the test's markets, the rest the builders' (one leg's figures, the preset cards
 * on `line`, the real view's line when the test has it), the figures withheld as `no-legs` with no legs, as the real core withholds them.
 */
function fakeSpec(line: PayoffPresets['line'] | undefined): PayoffSpec {
  return (legs, presets) =>
    payoffView(EVENT, {
      markets: MARKETS,
      figures: legs.length === 0 ? { kind: 'withheld', reason: 'no-legs' } : { kind: 'value', value: payoffFigures(EVENT) },
      presets: presets.length === 0 ? null : { kind: 'value', value: payoffPresets(EVENT, presets, line) },
    });
}

/** What each card settles on, by value: its kind and ends and size, or why it is withheld. */
const targetsOf = (p: PayoffView['presets']): unknown =>
  p?.kind === 'value' ? p.value.cards.map((c) => (c.kind === 'value' ? { kind: 'value', spec: c.value.spec } : c)) : p;

interface Pair {
  real: PayoffView;
  fake: PayoffView;
}
interface Run {
  r: Rig;
  /** Each core's first push: before any event read. */
  first: Pair;
  /** The real core's view once the event is read and every live book is in, and the fake core's once the event is set. */
  ready: Pair;
}

/** A payoff subscription of `legs` and `presets` on the fixture event, on both cores, through the stages. */
async function run(legs: PayoffLeg[], presets: PayoffPresetSpec[] | undefined): Promise<Run> {
  const r = rig();
  r.send({ type: 'payoff-subscribe', id: ID, eventTicker: EVENT, legs, ...(presets === undefined ? {} : { presets }) });
  const first = { real: viewsOf(r.real)[0]!, fake: viewsOf(r.fake)[0]! };
  await tick(); // the event read answers
  // A live book on every market, asymmetric: bids at 10 cents (3 contracts), asks at 15 cents (1 contract).
  for (const s of [...r.h.hub.subs.values()]) r.h.hub.live(s.spec.ticker, { book: liveBook([[1000, 300]], [[1500, 100]]) });
  await advance(500);
  const real = lastOf(r.real);
  r.core.payoff.set(EVENT, fakeSpec(real.presets?.kind === 'value' ? real.presets.value.line : undefined));
  return { r, first, ready: { real, fake: lastOf(r.fake) } };
}

/** The fields a ready view's values must agree on, the figures and the preset cards aside. */
const frame = (v: PayoffView) => ({ eventTicker: v.eventTicker, kind: v.kind, legs: v.legs, markets: v.markets, refusedLeg: v.refusedLeg, holdsAny: v.holdsAny, ownerState: v.ownerState });

describe("the views before any event read, real core against `emptyPayoffView`", () => {
  for (const presets of [undefined, PRESETS]) {
    const label = presets === undefined ? 'with no preset settings' : 'with preset settings';
    it(`${label}: the real core's first push is the fake core's first push for an event it has no view for, which is \`emptyPayoffView\``, async () => {
      const { r, first } = await run([LEG], presets);
      expect(shapeDifference(first.real, first.fake)).toBeUndefined();
      expect(first.real).toEqual(emptyPayoffView(EVENT, [LEG], presets ?? []));
      expect(first.fake).toEqual(first.real);
      expect(first.real.figures).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
      expect(first.real.presets).toEqual(presets === undefined ? null : { kind: 'withheld', reason: 'no-fresh-event-read' });
      r.stop();
    });
  }
});

describe('the fixture bracket event, real core against the fake core', () => {
  it('with no legs: both withhold the figures as `no-legs`, and the views are alike in shape and in every value', async () => {
    const { r, ready } = await run([], undefined);
    expect(shapeDifference(ready.real, ready.fake)).toBeUndefined();
    expect(ready.real.figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
    expect(ready.fake).toEqual(ready.real);
    expect(ready.real).toMatchObject({ kind: 'bracket', legs: [], refusedLeg: null, holdsAny: false, ownerState: 'ready', presets: null });
    expect(ready.real.markets.map((m) => m.ticker)).toEqual(TICKERS);
    expect(ready.real.markets.map((m) => m.label)).toEqual(['70 or below', '71 to 72', '73 to 74', '75 to 76', '77 or above']);
    r.stop();
  });

  it('with one leg: the real view is the priced one these cases need', async () => {
    const { r, ready } = await run([LEG], undefined);
    const f = ready.real.figures;
    if (f.kind !== 'value') throw new Error(`the real figures are withheld: ${f.reason}`);
    expect(f.value.closeNow.kind).toBe('value');
    expect(f.value.market).toMatchObject({ kind: 'value', value: { source: 'fair', method: 'power' } });
    expect(f.value.outcomes).toHaveLength(TICKERS.length);
    expect(f.value.orders).toHaveLength(1);
    r.stop();
  });

  it('with one leg: the views have the same shape, and the same event, legs, kind, markets and holdings', async () => {
    const { r, ready } = await run([LEG], undefined);
    expect(shapeDifference(ready.real, ready.fake)).toBeUndefined();
    expect(frame(ready.fake)).toEqual(frame(ready.real));
    expect(ready.real.legs).toEqual([LEG]);
    expect(ready.real.presets).toBeNull();
    expect(ready.fake.presets).toBeNull();
    r.stop();
  });

  it("with one leg: the figures' parts have the same shape: the outcomes, the orders, close-now, and the market's and the owner's odds", async () => {
    const { r, ready } = await run([LEG], undefined);
    const real = ready.real.figures;
    const fake = ready.fake.figures;
    if (real.kind !== 'value' || fake.kind !== 'value') throw new Error('a side is withheld');
    expect(shapeDifference(real.value, fake.value, '$.figures.value')).toBeUndefined();
    for (const part of ['outcomes', 'orders', 'closeNow', 'market', 'mine', 'breakevens', 'interest'] as const) {
      expect(shapeDifference(real.value[part], fake.value[part], `$.figures.value.${part}`), part).toBeUndefined();
    }
    // The order is the leg's, on both: the fake's builders price YES on the event's `-A` market, the fixture's lowest.
    const term = (o: { ticker: string; side: string; quantity: number; typedPrice: number | null }) => ({ ticker: o.ticker, side: o.side, quantity: o.quantity, typedPrice: o.typedPrice });
    expect(fake.value.orders.map(term)).toEqual(real.value.orders.map(term));
    expect(real.value.orders.map(term)).toEqual([{ ticker: LEG.ticker, side: 'yes', quantity: 100, typedPrice: null }]);
    // Every outcome's market probability is a number on both (the market's view is priced), and the owner's null (withheld).
    for (const o of [...real.value.outcomes, ...fake.value.outcomes]) {
      expect(typeof o.market).toBe('number');
      expect(o.mine).toBeNull();
    }
    // The owner's view is withheld for the same reason on both: no probability set.
    expect(fake.value.mine).toEqual(real.value.mine);
    // No interest on either: the fixture's markets closed before the clock's day, and the builder's figures carry none.
    expect(real.value.interest).toBeNull();
    r.stop();
  });

  it("with preset settings: the cards have the same shape, but for the named placeholders, and the same kinds and ends, one card per setting in order", async () => {
    const { r, ready } = await run([LEG], PRESETS);
    const real = ready.real.presets;
    const fake = ready.fake.presets;
    expect(real?.kind).toBe('value');
    expect(fake?.kind).toBe('value');
    expect(shapeDifference(blank(ready.real, PLACEHOLDER_PATHS), blank(ready.fake, PLACEHOLDER_PATHS))).toBeUndefined();
    if (real?.kind !== 'value' || fake?.kind !== 'value') throw new Error('a side is withheld');
    expect(real.value.cards.map((c) => c.kind)).toEqual(['value', 'value']);
    expect(fake.value.cards.map((c) => c.kind)).toEqual(['value', 'value']);
    expect(real.value.line).toHaveLength(TICKERS.length);
    expect(shapeDifference(real.value.line, fake.value.line, '$.presets.value.line')).toBeUndefined();
    for (let i = 0; i < PRESETS.length; i++) {
      const a = real.value.cards[i]!;
      const b = fake.value.cards[i]!;
      if (a.kind !== 'value' || b.kind !== 'value') throw new Error(`card ${i} is withheld`);
      expect(a.value.spec.kind).toBe(PRESETS[i]!.kind);
      expect(b.value.spec.kind).toBe(PRESETS[i]!.kind);
      expect(a.value.builds.length).toBeGreaterThan(0);
      expect(shapeDifference(a.value.builds, b.value.builds, `$.presets.value.cards[${i}].value.builds`)).toBeUndefined();
      expect(b.value.spec, `card ${i}: the ends the fake settles on`).toEqual(a.value.spec);
    }
    expect(targetsOf(fake)).toEqual(targetsOf(real));
    // The 'not' card is one outcome on both lines: its narrowing is null on both, compared with no exception.
    const notCard = (p: PayoffPresets) => (p.cards[1]?.kind === 'value' ? p.cards[1].value : undefined);
    expect(notCard(real.value)?.narrowing).toBeNull();
    expect(notCard(fake.value)?.narrowing).toBeNull();
    expect(shapeDifference(notCard(real.value), notCard(fake.value))).toBeUndefined();
    r.stop();
  });

  it('every placeholder is needed: the real view and the fake differ there', async () => {
    const { r, ready } = await run([LEG], PRESETS);
    for (const p of PLACEHOLDERS) {
      const a = pick(ready.real, p.path);
      const b = pick(ready.fake, p.path);
      expect(a, `${p.path} is in the real view`).not.toBeUndefined();
      expect(b, `${p.path} is in the fake view`).not.toBeUndefined();
      expect(shapeDifference(a, b, p.path), `${p.path} (${p.reason}) no longer differs: take it off the list`).toBeDefined();
    }
    r.stop();
  });
});

/** Five cards of every kind and a mix of ends, one of them off the line: the settings a `payoff-presets` message carries. */
const MORE_PRESETS: PayoffPresetSpec[] = [
  { kind: 'below', from: null, to: null, quantity: 100 },
  { kind: 'inside', from: null, to: null, quantity: 200 },
  { kind: 'outside', from: 1, to: null, quantity: 100 },
  { kind: 'not', from: 2, to: 99, quantity: 100 },
  { kind: 'above', from: 9, to: null, quantity: 100 },
];

describe('a preset-settings update, real core against the fake core', () => {
  it('both push cards for the new settings, each kind settling on the same ends (or the same refusal), a target off the line withheld as `input-invalid`', async () => {
    const { r, ready } = await run([LEG], PRESETS);
    expect(targetsOf(ready.fake.presets)).toEqual(targetsOf(ready.real.presets));
    const before = { real: viewsOf(r.real).length, fake: viewsOf(r.fake).length };
    r.send({ type: 'payoff-presets', id: ID, presets: MORE_PRESETS });
    await tick(); // the real core builds again at the next tick; the fake core pushes at once
    expect(viewsOf(r.real).length, 'the real core pushed a new view').toBe(before.real + 1);
    expect(viewsOf(r.fake).length, 'the fake core pushed a new view').toBe(before.fake + 1);
    const real = lastOf(r.real);
    const fake = lastOf(r.fake);
    expect(real.presets?.kind).toBe('value');
    expect(fake.presets?.kind).toBe('value');
    expect(targetsOf(fake.presets)).toEqual(targetsOf(real.presets));
    // The ends are the real rule's, not a stand-in's: the last card is off the line on both, and the rest settled.
    if (real.presets?.kind !== 'value') throw new Error('the real cards are withheld');
    expect(real.presets.value.cards.map((c) => (c.kind === 'value' ? c.value.spec.kind : c.reason))).toEqual(['below', 'inside', 'outside', 'not', 'input-invalid']);
    expect(shapeDifference(blank(real, PLACEHOLDER_PATHS), blank(fake, PLACEHOLDER_PATHS))).toBeUndefined();
    expect(frame(fake)).toEqual(frame(real));
    // An empty list asks for none, on both.
    r.send({ type: 'payoff-presets', id: ID, presets: [] });
    await tick();
    expect(lastOf(r.real).presets).toBeNull();
    expect(lastOf(r.fake).presets).toBeNull();
    r.stop();
  });
});

describe("the fake core's preset targets against the real `resolveTarget`", () => {
  const ENDS = (n: number): Array<number | null> => [null, -1, 0, 1, n - 1, n];
  /** The market's probabilities to try on a line of `n` outcomes: none, even, each outcome the likeliest, a half-way tie, a non-number. */
  const MARKETS_OF = (n: number): Array<number[] | null> => [
    null,
    Array.from({ length: n }, () => 1 / n),
    ...Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, k) => (k === i ? 0.7 : 0.3 / (n - 1)))),
    Array.from({ length: n }, (_, k) => (k < 2 ? 0.5 : 0)),
    Array.from({ length: n }, (_, k) => (k === 0 ? Number.NaN : 1 / n)),
  ];

  it('every kind, every end, lines of 2 to 5 outcomes, with and without probabilities: the fake settles on what the real rule does, or refuses where it does', () => {
    const differences: string[] = [];
    const kinds = new Set<string>();
    let settled = 0;
    let refused = 0;
    for (const n of [2, 3, 4, 5]) {
      for (const market of MARKETS_OF(n)) {
        const line: PayoffPresets['line'] = Array.from({ length: n }, (_, i) => ({ lower: null, upper: null, market: market === null ? null : market[i]! }));
        for (const kind of PAYOFF_PRESET_KINDS as readonly PayoffPresetKind[]) {
          for (const from of ENDS(n)) {
            for (const to of ENDS(n)) {
              const spec: PayoffPresetSpec = { kind, from, to, quantity: 100 };
              const target = resolveTarget(kind, from, to, n, market);
              const expected = target === null ? { kind: 'withheld', reason: 'input-invalid' } : { kind: 'value', spec: { kind, from: target.from, to: target.to, quantity: 100 } };
              const card = payoffPresets(EVENT, [spec], line).cards[0]!;
              const actual = card.kind === 'value' ? { kind: 'value', spec: card.value.spec } : card;
              if (JSON.stringify(actual) !== JSON.stringify(expected)) differences.push(`n=${n} market=${JSON.stringify(market)} ${kind} ${from}..${to}: real ${JSON.stringify(expected)}, fake ${JSON.stringify(actual)}`);
              if (target === null) refused++;
              else {
                settled++;
                kinds.add(kind);
              }
            }
          }
        }
      }
    }
    expect(differences.slice(0, 10)).toEqual([]);
    // The table reaches both outcomes and every kind (it would pass for nothing if the real rule refused them all).
    expect([...kinds].sort()).toEqual([...PAYOFF_PRESET_KINDS].sort());
    expect(settled).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(1000);
  });

  it('a line with a market missing an outcome has no probabilities for the fake, as for the real rule', () => {
    const line: PayoffPresets['line'] = [0, 1, 2, 3].map((i) => ({ lower: null, upper: null, market: i === 2 ? null : 0.25 }));
    for (const kind of PAYOFF_PRESET_KINDS as readonly PayoffPresetKind[]) {
      const target = resolveTarget(kind, null, null, 4, null);
      const card = payoffPresets(EVENT, [{ kind, from: null, to: null, quantity: 100 }], line).cards[0]!;
      expect(card.kind === 'value' ? card.value.spec : card, kind).toEqual(target === null ? { kind: 'withheld', reason: 'input-invalid' } : { kind, from: target.from, to: target.to, quantity: 100 });
    }
  });
});

describe('a legs update, real core against the fake core', () => {
  it('both push a new view carrying the new legs: priced after none, and again for a second leg; then `no-legs` when they are taken away', async () => {
    const { r, ready } = await run([], undefined);
    expect(ready.fake.figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
    for (const legs of [[LEG], [LEG, LEG_NO], []]) {
      const before = { real: viewsOf(r.real).length, fake: viewsOf(r.fake).length };
      r.send({ type: 'payoff-legs', id: ID, legs });
      await tick(); // the real core builds again at the next tick; the fake core pushes at once
      expect(viewsOf(r.real).length, 'the real core pushed a new view').toBe(before.real + 1);
      expect(viewsOf(r.fake).length, 'the fake core pushed a new view').toBe(before.fake + 1);
      const real = lastOf(r.real);
      const fake = lastOf(r.fake);
      expect(real.legs).toEqual(legs);
      expect(fake.legs).toEqual(legs);
      expect(shapeDifference(real, fake), `legs ${legs.length}`).toBeUndefined();
      expect(frame(fake)).toEqual(frame(real));
      expect(real.figures.kind).toBe(legs.length === 0 ? 'withheld' : 'value');
      if (legs.length === 0) expect(fake.figures).toEqual(real.figures);
    }
    r.stop();
  });
});

describe('a refusal, real core against the fake core', () => {
  it('a core with no event service refuses with `live data is not available`: `refusePayoff` set to EVENTS_UNAVAILABLE gives the same message', () => {
    const real: CoreToUi[] = [];
    const channel = new DataChannel({ send: (m) => void real.push(m), services: () => undefined });
    const fake: CoreToUi[] = [];
    const core = new FakeCore({ send: (m) => void fake.push(m), now: () => NOW, setTimer: () => 0, clearTimer: () => undefined });
    core.refusePayoff = EVENTS_UNAVAILABLE;
    const m: UiToCore = { type: 'payoff-subscribe', id: 30, eventTicker: EVENT, legs: [LEG], presets: PRESETS };
    channel.handle(m);
    core.receive(m);
    expect(real).toEqual([{ type: 'error', id: 30, message: 'live data is not available' }]);
    expect(fake).toEqual(real);
    // Neither holds the refused subscription: a legs update for the id is dropped by both, unanswered.
    channel.handle({ type: 'payoff-legs', id: 30, legs: [] });
    core.receive({ type: 'payoff-legs', id: 30, legs: [] });
    expect(real).toHaveLength(1);
    expect(fake).toHaveLength(1);
    expect(core.payoff.size).toBe(0);
    channel.close();
    core.stop();
  });
});

describe('both cores', () => {
  it('the real channel dropped and failed nothing, and the fake core faulted nowhere and rejected no message', async () => {
    for (const [legs, presets] of [[[], undefined], [[LEG], undefined], [[LEG], PRESETS]] as const) {
      const { r } = await run([...legs], presets === undefined ? undefined : [...presets]);
      r.send({ type: 'payoff-legs', id: ID, legs: [LEG_NO] });
      await tick();
      expect(r.dropped).toEqual([]);
      expect(r.failures).toEqual([]);
      expect(r.h.service.viewFailures).toBe(0);
      expect(r.core.faults).toEqual([]);
      expect(r.core.rejected).toEqual([]);
      r.stop();
    }
  });
});
