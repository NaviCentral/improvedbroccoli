import { describe, expect, it } from 'vitest';
import type { CoreToUi, PayoffLeg, PayoffPresetSpec, PayoffPresets, UiToCore } from '@improvedbroccoli/protocol';
import { FakeCore } from './fake-core';
import { EVENTS_UNAVAILABLE, MAX_LIVE_SUBSCRIPTIONS, TOO_MANY_LIVE } from './fake-events';
import { emptyPayoffView, payoffFigures, payoffPresets, payoffView } from './fake-payoff';

const EVT = 'KXFAKEPAY-26DEC01';
const OTHER = 'KXFAKEPAY-26DEC08';
const T0 = 1_800_000_000;

function made() {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => T0 * 1000, setTimer: () => 0, clearTimer: () => undefined });
  return { core, sent };
}

const leg = (ticker = `${EVT}-A`, over: Partial<PayoffLeg> = {}): PayoffLeg => ({ ticker, side: 'yes', quantity: 100, price: null, ...over });
const preset = (over: Partial<PayoffPresetSpec> = {}): PayoffPresetSpec => ({ kind: 'above', from: 1, to: null, quantity: 100, ...over });

function sub(id: number, legs: PayoffLeg[] = [leg()], over: Partial<Extract<UiToCore, { type: 'payoff-subscribe' }>> = {}): UiToCore {
  return { type: 'payoff-subscribe', id, eventTicker: EVT, legs, ...over };
}

const views = (sent: CoreToUi[]) => sent.flatMap((m) => (m.type === 'payoff-live' ? [m] : []));

describe('the builders', () => {
  it('payoffFigures prices one YES contract on the A market coherently, and `over` replaces a field', () => {
    const f = payoffFigures(EVT);
    const [order] = f.orders;
    expect(order).toEqual({ ticker: `${EVT}-A`, side: 'yes', quantity: 100, typedPrice: null, price: 510_000, feeBound: 20_000, cost: 530_000 });
    expect(f.cost).toBe(530_000);
    expect(f.outcomes.map((o) => [o.yes, o.payout, o.settle])).toEqual([
      [[`${EVT}-A`], 1_000_000, 470_000],
      [[`${EVT}-B`], 0, -530_000],
    ]);
    expect(f.closeNow).toEqual({ kind: 'value', value: { proceeds: 470_000, feeBound: 20_000, value: 450_000, pnl: -80_000 } });
    expect([f.maxProfit, f.maxLoss]).toEqual([470_000, -530_000]);
    expect(f.market).toEqual({ kind: 'value', value: { pProfit: 0.5, expected: -30_000, total: 1, source: 'fair', method: 'power', adjusted: false } });
    expect(f.mine).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(f.interest).toBeNull();
    expect(payoffFigures(EVT, { interest: { days: 40, amount: 2_000, rate: 0.035 } }).interest).toEqual({ days: 40, amount: 2_000, rate: 0.035 });
  });

  it('payoffView fills every field of a proven bracket with the figures, and `over` replaces any', () => {
    const v = payoffView(EVT);
    expect(v).toEqual({
      eventTicker: EVT,
      kind: 'bracket',
      legs: [leg()],
      markets: [
        { ticker: `${EVT}-A`, label: `Outcome ${EVT}-A` },
        { ticker: `${EVT}-B`, label: `Outcome ${EVT}-B` },
      ],
      figures: { kind: 'value', value: payoffFigures(EVT) },
      refusedLeg: null,
      holdsAny: false,
      ownerState: 'ready',
      presets: null,
    });
    expect(payoffView(EVT, { kind: null, figures: { kind: 'withheld', reason: 'not-mutually-exclusive' } })).toMatchObject({ kind: null, figures: { kind: 'withheld', reason: 'not-mutually-exclusive' } });
  });

  it("payoffPresets fills a setting's null ends by the real core's rule, and withholds a card whose target is no or every outcome", () => {
    const nulls = (kind: PayoffPresetSpec['kind']) => preset({ kind, from: null, to: null });
    const ends = (cards: PayoffPresets['cards']) => cards.map((c) => (c.kind === 'value' ? [c.value.spec.from, c.value.spec.to] : c.reason));
    // On the two outcomes at 50% each: the median edge is 1, the likeliest outcome 0 (the lowest on a tie), and a default range that
    // would be the whole line loses its upper end.
    expect(ends(payoffPresets(EVT, [nulls('above'), nulls('below'), nulls('inside'), nulls('outside'), nulls('not')]).cards)).toEqual([[1, 1], [0, 0], [0, 0], [0, 0], [0, 0]]);
    const invalid = payoffPresets(EVT, [preset({ kind: 'inside', from: 0, to: 1 }), preset({ kind: 'above', from: 0 }), preset({ kind: 'below', to: 1 }), preset({ kind: 'not', from: 2 })]).cards;
    expect(invalid).toEqual([1, 2, 3, 4].map(() => ({ kind: 'withheld', reason: 'input-invalid' })));
    // On a line given, its own probabilities set the defaults: the median edge of 10/40/30/20% is 2, the likeliest outcome 1.
    const line = [0.1, 0.4, 0.3, 0.2].map((market) => ({ lower: null, upper: null, market }));
    expect(ends(payoffPresets(EVT, [nulls('above'), nulls('inside')], line).cards)).toEqual([[2, 3], [0, 2]]);
  });

  it('payoffPresets gives the line and one card per setting', () => {
    const p = payoffPresets(EVT, [preset(), preset({ kind: 'not', from: 0, to: null, quantity: 200 })]);
    expect(p.line).toEqual([
      { lower: null, upper: { value: '50', inclusive: false }, market: 0.5 },
      { lower: { value: '50', inclusive: true }, upper: null, market: 0.5 },
    ]);
    expect(p.cards).toHaveLength(2);
    const [a, b] = p.cards;
    expect(a).toMatchObject({ kind: 'value', value: { spec: { kind: 'above', from: 1, to: 1, quantity: 100 }, cheapest: 0, narrowing: null } });
    expect(b?.kind === 'value' && b.value.builds[0]).toMatchObject({ legs: [leg(`${EVT}-A`, { quantity: 200 })], figures: { kind: 'value', value: { cost: 1_060_000, net: 1_060_000, guaranteed: 0, maxProfit: 940_000, maxLoss: -1_060_000 } }, refusedLeg: null });
  });

  it('emptyPayoffView is the real core view with no event context: no kind, no markets, every figure withheld for the reason', () => {
    expect(emptyPayoffView(EVT, [leg()], [])).toEqual({
      eventTicker: EVT,
      kind: null,
      legs: [leg()],
      figures: { kind: 'withheld', reason: 'no-fresh-event-read' },
      refusedLeg: null,
      markets: [],
      holdsAny: null,
      ownerState: 'ready',
      presets: null,
    });
    expect(emptyPayoffView(EVT, [], [preset()], 'event-not-found')).toMatchObject({ figures: { kind: 'withheld', reason: 'event-not-found' }, presets: { kind: 'withheld', reason: 'event-not-found' } });
  });
});

describe('payoff-subscribe', () => {
  it('answers an event the test has not set as one with no fresh read, at once, the preset cards withheld too when asked for', () => {
    const { core, sent } = made();
    core.receive(sub(1));
    core.receive(sub(2, [], { presets: [preset()] }));
    expect(sent).toEqual([
      { type: 'payoff-live', id: 1, view: emptyPayoffView(EVT, [leg()], []) },
      { type: 'payoff-live', id: 2, view: emptyPayoffView(EVT, [], [preset()]) },
    ]);
    expect(views(sent)[1]?.view.presets).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
  });

  it('pushes the set fields at once, with the subscription event and the legs the page sent in place of the spec ones', () => {
    const { core, sent } = made();
    core.payoff.set(EVT, payoffView(OTHER, { holdsAny: true }));
    const legs = [leg(`${EVT}-B`, { side: 'no', quantity: 300, price: 4000 })];
    core.receive(sub(1, legs));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ type: 'payoff-live', id: 1, view: { ...payoffView(OTHER, { holdsAny: true }), eventTicker: EVT, legs } });
  });

  it('gives a function spec the legs and presets the page sent (an absent presets as [])', () => {
    const { core, sent } = made();
    const seen: Array<[PayoffLeg[], PayoffPresetSpec[]]> = [];
    core.payoff.set(EVT, (legs, presets) => {
      seen.push([legs, presets]);
      return payoffView(EVT, { refusedLeg: legs.length - 1, presets: presets.length === 0 ? null : { kind: 'value', value: payoffPresets(EVT, presets) } });
    });
    core.receive(sub(1, [leg(), leg(`${EVT}-B`)]));
    core.receive(sub(2, [leg()], { presets: [preset()] }));
    expect(seen).toEqual([
      [[leg(), leg(`${EVT}-B`)], []],
      [[leg()], [preset()]],
    ]);
    expect(views(sent).map((m) => [m.id, m.view.refusedLeg, m.view.presets?.kind ?? null])).toEqual([
      [1, 1, null],
      [2, 0, 'value'],
    ]);
  });

  it('drops a subscribe whose id any subscription holds, as the real channel does', () => {
    const { core, sent } = made();
    core.receive(sub(1));
    core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXFAKE-1', periodMinutes: 1, book: false });
    core.receive({ type: 'event-subscribe', id: 3, eventTicker: EVT, record: false });
    core.receive({ type: 'account-subscribe', id: 4 });
    sent.length = 0;
    for (const id of [1, 2, 3, 4]) core.receive(sub(id));
    expect(sent).toEqual([]);
    expect(core.payoff.subscriptions().map((s) => s.id)).toEqual([1]);
  });

  it('holds its id against the other kinds: their requests with it are dropped, and an invalid message with it is not answered', () => {
    const { core, sent } = made();
    core.receive(sub(5));
    sent.length = 0;
    core.receive({ type: 'settings-load', id: 5 });
    core.receive({ type: 'live-subscribe', id: 5, ticker: 'KXFAKE-1', periodMinutes: 1, book: false });
    core.receive({ type: 'event-subscribe', id: 5, eventTicker: EVT, record: false });
    core.receive({ type: 'payoff-legs', id: 5, legs: 'nonsense' });
    expect(sent).toEqual([]);
    expect(core.rejected).toHaveLength(1);
  });

  it('refusePayoff refuses with its words and holds no subscription; cleared, the next subscribe is answered', () => {
    const { core, sent } = made();
    core.refusePayoff = EVENTS_UNAVAILABLE;
    core.receive(sub(1));
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'live data is not available' }]);
    expect(core.payoff.size).toBe(0);
    core.receive({ type: 'payoff-legs', id: 1, legs: [] });
    expect(sent).toHaveLength(1);
    core.refusePayoff = null;
    core.receive(sub(1));
    expect(sent[1]).toMatchObject({ type: 'payoff-live', id: 1 });
  });

  it('counts toward the shared limit of 100 live, event and payoff subscriptions, in the real channel words', () => {
    const { core, sent } = made();
    let id = 0;
    for (let i = 0; i < 40; i++) core.receive({ type: 'live-subscribe', id: ++id, ticker: 'KXFAKE-1', periodMinutes: 1, book: false });
    for (let i = 0; i < 30; i++) core.receive({ type: 'event-subscribe', id: ++id, eventTicker: EVT, record: false });
    for (let i = 0; i < MAX_LIVE_SUBSCRIPTIONS - 70; i++) core.receive(sub(++id));
    expect(core.payoff.size).toBe(30);
    sent.length = 0;
    core.receive(sub(++id));
    core.receive({ type: 'live-subscribe', id: ++id, ticker: 'KXFAKE-1', periodMinutes: 1, book: false });
    core.receive({ type: 'event-subscribe', id: ++id, eventTicker: EVT, record: false });
    expect(sent).toEqual([
      { type: 'error', id: id - 2, message: TOO_MANY_LIVE },
      { type: 'error', id: id - 1, message: TOO_MANY_LIVE },
      { type: 'error', id, message: TOO_MANY_LIVE },
    ]);
    core.receive({ type: 'payoff-unsubscribe', id: 71 });
    core.receive(sub(++id));
    expect(sent[3]).toMatchObject({ type: 'payoff-live', id });
  });
});

describe('the pushes after the first', () => {
  it('a set pushes at once to the event running subscriptions only, and only when it changes their view', () => {
    const { core, sent } = made();
    core.receive(sub(1));
    core.receive(sub(2, [leg(`${OTHER}-A`)], { eventTicker: OTHER }));
    core.receive(sub(3, []));
    sent.length = 0;
    core.payoff.set(EVT, payoffView(EVT));
    expect(views(sent).map((m) => [m.id, m.view.eventTicker, m.view.legs])).toEqual([
      [1, EVT, [leg()]],
      [3, EVT, []],
    ]);
    sent.length = 0;
    core.payoff.set(EVT, payoffView(EVT)); // the same view: the real core pushes only a view that changed
    expect(sent).toEqual([]);
    core.payoff.set(EVT, payoffView(EVT, { holdsAny: true }));
    expect(views(sent).map((m) => [m.id, m.view.holdsAny])).toEqual([
      [1, true],
      [3, true],
    ]);
  });

  it('payoff-legs replaces the legs and pushes when the view differs from the last push, not when it is the same', () => {
    const { core, sent } = made();
    core.payoff.set(EVT, (legs) => payoffView(EVT, { figures: legs.length === 0 ? { kind: 'withheld', reason: 'no-legs' } : { kind: 'value', value: payoffFigures(EVT) } }));
    core.receive(sub(1, []));
    expect(views(sent)[0]?.view.figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
    core.receive({ type: 'payoff-legs', id: 1, legs: [leg()] });
    expect(views(sent)[1]?.view).toMatchObject({ legs: [leg()], figures: { kind: 'value' } });
    core.receive({ type: 'payoff-legs', id: 1, legs: [leg()] });
    expect(sent).toHaveLength(2);
    expect(core.payoff.subscriptions()).toEqual([{ id: 1, eventTicker: EVT, legs: [leg()], presets: [] }]);
  });

  it('payoff-legs pushes the new legs with a fixed spec too (the view carries them), and with no spec the unread view', () => {
    const { core, sent } = made();
    core.payoff.set(OTHER, payoffView(OTHER));
    core.receive(sub(1, [leg(`${OTHER}-A`)], { eventTicker: OTHER }));
    core.receive(sub(2, []));
    core.receive({ type: 'payoff-legs', id: 1, legs: [leg(`${OTHER}-B`)] });
    core.receive({ type: 'payoff-legs', id: 2, legs: [leg()] });
    expect(views(sent).slice(2)).toEqual([
      { type: 'payoff-live', id: 1, view: { ...payoffView(OTHER), legs: [leg(`${OTHER}-B`)] } },
      { type: 'payoff-live', id: 2, view: emptyPayoffView(EVT, [leg()], []) },
    ]);
  });

  it('payoff-presets replaces the settings and pushes when the view differs; an empty list asks for none', () => {
    const { core, sent } = made();
    core.payoff.set(EVT, (_legs, presets) => payoffView(EVT, { presets: presets.length === 0 ? null : { kind: 'value', value: payoffPresets(EVT, presets) } }));
    core.receive(sub(1));
    core.receive({ type: 'payoff-presets', id: 1, presets: [preset()] });
    core.receive({ type: 'payoff-presets', id: 1, presets: [preset()] });
    core.receive({ type: 'payoff-presets', id: 1, presets: [] });
    expect(views(sent).map((m) => m.view.presets?.kind ?? null)).toEqual([null, 'value', null]);
    expect(core.payoff.subscriptions()[0]?.presets).toEqual([]);
  });

  it('drops a payoff-legs or payoff-presets for an id that is not a payoff subscription, without an answer', () => {
    const { core, sent } = made();
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    sent.length = 0;
    core.receive({ type: 'payoff-legs', id: 1, legs: [leg()] });
    core.receive({ type: 'payoff-presets', id: 1, presets: [preset()] });
    core.receive({ type: 'payoff-legs', id: 9, legs: [leg()] });
    core.receive({ type: 'payoff-presets', id: 9, presets: [] });
    core.receive({ type: 'payoff-unsubscribe', id: 9 });
    expect(sent).toEqual([]);
    expect(core.payoff.size).toBe(0);
  });

  it('clear pushes nothing; the subscription next push and a later subscribe are the unread view, and a set pushes again', () => {
    const { core, sent } = made();
    core.payoff.set(EVT, payoffView(EVT));
    core.receive(sub(1));
    core.payoff.clear(EVT);
    expect(sent).toHaveLength(1);
    core.receive({ type: 'payoff-legs', id: 1, legs: [leg(`${EVT}-B`)] });
    core.receive(sub(2));
    expect(views(sent).slice(1)).toEqual([
      { type: 'payoff-live', id: 1, view: emptyPayoffView(EVT, [leg(`${EVT}-B`)], []) },
      { type: 'payoff-live', id: 2, view: emptyPayoffView(EVT, [leg()], []) },
    ]);
    core.payoff.set(EVT, payoffView(EVT));
    expect(views(sent).slice(3).map((m) => [m.id, m.view.kind])).toEqual([
      [1, 'bracket'],
      [2, 'bracket'],
    ]);
  });

  it('an unsubscribe stops it: no push on a later set, its legs dropped, and the id free again', () => {
    const { core, sent } = made();
    core.receive(sub(1));
    core.receive({ type: 'payoff-unsubscribe', id: 1 });
    sent.length = 0;
    core.payoff.set(EVT, payoffView(EVT));
    core.receive({ type: 'payoff-legs', id: 1, legs: [] });
    expect(sent).toEqual([]);
    core.receive({ type: 'settings-load', id: 1 });
    expect(sent[0]).toMatchObject({ type: 'settings', id: 1 });
  });
});

describe('the rest of the fake core', () => {
  it('reset forgets the payoff subscriptions but keeps the specs', () => {
    const { core, sent } = made();
    core.payoff.set(EVT, payoffView(EVT));
    core.receive(sub(1));
    core.reset();
    expect(core.payoff.size).toBe(0);
    sent.length = 0;
    core.payoff.set(EVT, payoffView(EVT, { holdsAny: true }));
    expect(sent).toEqual([]);
    core.receive(sub(1));
    expect(views(sent)[0]?.view.holdsAny).toBe(true);
  });

  it('answers nothing while silent (but records), and nothing after stop', () => {
    const { core, sent } = made();
    core.silent = true;
    core.receive(sub(1));
    expect(sent).toEqual([]);
    expect(core.received).toHaveLength(1);
    core.silent = false;
    core.stop();
    core.payoff.set(EVT, payoffView(EVT));
    core.receive(sub(2));
    expect(sent).toEqual([]);
    expect(core.payoff.size).toBe(0);
  });

  it('a spec function that throws reaches the caller, and a page message that meets it lands in faults', () => {
    const { core, sent } = made();
    core.payoff.set(EVT, () => {
      throw new Error('boom');
    });
    core.receive(sub(1));
    expect(sent).toEqual([]);
    expect(core.faults).toHaveLength(1);
    expect(() => core.payoff.set(EVT, () => {
      throw new Error('again');
    })).toThrow('again');
  });
});
