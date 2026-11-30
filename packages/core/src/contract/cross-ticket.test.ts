/**
 * The cross-check of the ticket's messages (KaDesk's decision 62 point 4; test support, not shipped): the real core, as the replay harness runs it on
 * sequences 01 (a resting bid placed through the ticket) and 02 (placed, then cancelled), against a `FakeCore` (packages/fake-core) given the
 * same market and book and sent the same window messages in the same order. The pairs: the subscribe's first `ticket-state`, the place's
 * `ticket-place-result`, the cancel's `ticket-cancel-result`, the last `ticket-state` after each act, the ticket's preview (an ok one, and one for a
 * count over the per-order cap), a place refused for that count, the takes' `ticket-take-result`, and a take's preview. Each pair must have the same
 * shape (shape.ts), and the values that must agree (the result kinds, the refusals' reasons, the order's terms and state, the orders' length, a take
 * preview's slippage limit and crossing) must be equal. The sequences are rewritten in memory
 * only (the ticket subscription, the previews, the refused place); the files are not touched. Synthetic data only.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FakeCore } from '@improvedbroccoli/fake-core/core';
import type { CoreToUi, TicketOrder, TicketState, UiToCore } from '@improvedbroccoli/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startReplayCore, type ReplayCore } from '../test-support/replay/replay-harness';
import { loadSequence, type Line } from '../test-support/replay/sequence-format';
import { shapeDifference } from './shape';

const SEQUENCES = path.join(__dirname, '..', 'test-support', 'replay', 'sequences');
const T_SUBSCRIBE = 1795112495000;
const BASE = '/trade-api/v2';
const SUBSCRIPTION_ID = 1;
/** When the previews are asked in the real core's run: after the place's result (sequence 01's checks at 502 s), with the book heard and the order held. */
const T_PREVIEW = 1795112503000;
/** The gateway's reads of one place in sequences 01 and 02 run from the market's read (500.2 s) to the fee's last read (500.6 s). */
const T_GATEWAY_AFTER_MARKET = 1795112500200;
const T_GATEWAY_END = 1795112500700;
/** The window's ids of the two previews (the real harness numbers its own requests from 1, so these never collide). */
const PREVIEW_OK_ID = 901;
const PREVIEW_OVER_ID = 902;
/** A count over the per-order cap (100 contracts is 10_000 units; the sequences place 100 units, a contract). */
const OVER_COUNT = 200;
/** A YES buy shown at $0.41: its slippage limit, 3 steps of $0.01 up ($0.44), stays below the best ask of the book (bid $0.42, ask $0.45), so the take does not cross. */
const NOT_CROSSING_PRICE = 4100;
/**
 * When the window presses a take: just after the book's snapshot (500.05 s) is heard, since the press prices the take from the live book before the
 * gateway runs (ticket-service.ts `takePriceOf`), and a press before it is `book-not-live`. The book is watched from the place's time (500 s) by the
 * take's preview, as the ticket previews a take before Take is pressed; the gateway's reads come after the press, as the place's do.
 */
const T_TAKE = 1795112500060;
/** The window's id of the take's preview (asked before Take is pressed; a pair: its slippage limit and crossing must agree). */
const TAKE_PREVIEW_ID = 904;

type StateMessage = Extract<CoreToUi, { type: 'ticket-state' }>;
type PlaceMessage = Extract<CoreToUi, { type: 'ticket-place-result' }>;
type CancelMessage = Extract<CoreToUi, { type: 'ticket-cancel-result' }>;
type TakeMessage = Extract<CoreToUi, { type: 'ticket-take-result' }>;
type PreviewMessage = Extract<CoreToUi, { type: 'ticket-preview-result' }>;
type Intent = { ticker: string; side: 'yes' | 'no'; action: 'buy' | 'sell'; price: number; count: number };

/** What one core said, in the cross-check's pairs. */
interface Said {
  /** The subscribe's first `ticket-state`. */
  first: StateMessage | undefined;
  /** The first `ticket-state` that carries a position (the real service pushes the orders first, with no position yet). */
  firstWithPosition: StateMessage | undefined;
  place: PlaceMessage | undefined;
  /** The take's answer (only where a take was sent instead of the place). */
  take: TakeMessage | undefined;
  afterPlace: StateMessage | undefined;
  cancel: CancelMessage | undefined;
  afterCancel: StateMessage | undefined;
  /** The preview of the sequence's intent, and of the same intent over the per-order cap (only where previews were asked). */
  preview: PreviewMessage | undefined;
  overPreview: PreviewMessage | undefined;
  /** The take's preview (only where a take was sent). */
  takePreview: PreviewMessage | undefined;
}

const isState = (m: CoreToUi): m is StateMessage => m.type === 'ticket-state';
const lastState = (posted: readonly CoreToUi[]): StateMessage | undefined => [...posted].reverse().find(isState);

function said(posted: readonly CoreToUi[], afterPlace: StateMessage | undefined, afterCancel: StateMessage | undefined): Said {
  return {
    first: posted.find(isState),
    firstWithPosition: posted.find((m): m is StateMessage => isState(m) && m.state.position !== null),
    place: posted.find((m): m is PlaceMessage => m.type === 'ticket-place-result'),
    take: posted.find((m): m is TakeMessage => m.type === 'ticket-take-result'),
    afterPlace,
    cancel: posted.find((m): m is CancelMessage => m.type === 'ticket-cancel-result'),
    afterCancel,
    preview: posted.find((m): m is PreviewMessage => m.type === 'ticket-preview-result' && m.id === PREVIEW_OK_ID),
    overPreview: posted.find((m): m is PreviewMessage => m.type === 'ticket-preview-result' && m.id === PREVIEW_OVER_ID),
    takePreview: posted.find((m): m is PreviewMessage => m.type === 'ticket-preview-result' && m.id === TAKE_PREVIEW_ID),
  };
}

/** The sequence's place act, whose intent the fake core is sent too. */
function placeIntent(lines: Line[]): Intent {
  const act = lines.find((l): l is Extract<Line, { k: 'act' }> => l.k === 'act' && l.do === 'place');
  if (act?.intent === undefined) throw new Error('the sequence has no place act');
  return act.intent as Intent;
}

/**
 * The sequence with a ticket subscription opened before the place (the sequences themselves only place): the subscription reads the market's
 * event and the positions, and again every 5 s, so those two routes answer every time (empty positions, the market as the place reads it).
 */
function withSubscription(lines: Line[], ticker: string): Line[] {
  type Rest = Extract<Line, { k: 'rest' }>;
  const isRest = (l: Line): l is Rest => l.k === 'rest';
  const market = lines.filter(isRest).find((l) => l.method === 'GET' && l.path === `${BASE}/markets/${ticker}`);
  const positions = lines.filter(isRest).find((l) => l.method === 'GET' && l.path === `${BASE}/portfolio/positions`);
  if (market === undefined || positions === undefined) throw new Error('the sequence reads no market or positions');
  const out: Line[] = lines
    .filter((l) => !(isRest(l) && l.method === 'GET' && (l.path === market.path || l.path === positions.path)))
    // The preview reads the event, the series and both fee-change lists again (the gateway's reads are the first), so those answer every time too.
    .map((l) => (isRest(l) && l.method === 'GET' && (l.path.startsWith(`${BASE}/events/`) || l.path.startsWith(`${BASE}/series/`)) ? { ...l, repeat: true } : l));
  out.push({ ...market, t: T_SUBSCRIBE, repeat: true }, { ...positions, t: T_SUBSCRIBE, repeat: true });
  out.push({ t: T_SUBSCRIBE, k: 'act', do: 'subscribe', as: 's', ticker });
  return out;
}

/**
 * The sequences' market doesn't say how it settles (no `settlement_bounds_type`), so the real preview would withhold the payoff as "not one dollar";
 * the fake core's market pays a dollar. The market says `default` here (the field Kalshi sends), so the payoff is a value in both.
 */
function settles(l: Line): Line {
  if (l.k !== 'rest' || l.method !== 'GET' || !l.path.includes('/markets/') || l.m === undefined) return l;
  const m = l.m.replace('"strike_type":"greater",', '"strike_type":"greater","settlement_bounds_type":"default",');
  if (m === l.m) throw new Error('the market has no strike_type to put the settlement bounds after');
  return { ...l, m };
}

/** The two previews as in-memory acts (the harness has no preview act; `runReal`'s owner sends them through the window's port at their time). */
function withPreviews(lines: Line[], intent: Intent): Line[] {
  const act = (t: number, as: string, i: Intent): Line => ({ t, k: 'act', do: 'preview', as, intent: i }) as unknown as Line;
  return [...lines.map(settles), act(T_PREVIEW, `preview-${PREVIEW_OK_ID}`, intent), act(T_PREVIEW + 500, `preview-${PREVIEW_OVER_ID}`, { ...intent, count: OVER_COUNT })];
}

/**
 * The sequence's place refused for a count over the per-order cap: the gateway stops at its check 10, after the market's read, so what it would
 * read next, the create, the order's feed frame and the sequence's expectations (about a placed order) are not in the run. The reads after the
 * market's are marked `optional` (a refused place leaves them unread, which is the point); nothing else is.
 */
function withRefusedPlace(lines: Line[], count: number): Line[] {
  return lines
    .filter(
      (l) =>
        l.k !== 'expect' &&
        !(l.k === 'rest' && l.method === 'POST' && l.path === `${BASE}/portfolio/events/orders`) &&
        !(l.k === 'in' && l.s === 'private' && l.m.includes('"user_order"')),
    )
    .map((l): Line => {
      if (l.k === 'act' && l.do === 'place') return { ...l, intent: { ...l.intent, count } };
      if (l.k === 'rest' && l.t > T_GATEWAY_AFTER_MARKET && l.t <= T_GATEWAY_END) return { ...l, optional: true };
      return l;
    });
}

interface RealOptions {
  /** Ask the two previews after the place. */
  previews?: boolean;
  /** Place a count over the per-order cap instead (refused). */
  refused?: boolean;
  /** With `refused` or `notCrossing`: the window sends a take instead of the place. */
  take?: boolean;
  /** The take's price does not reach the best opposing price: the place's lines are those of a refusal, at the sequence's own count. */
  notCrossing?: boolean;
}

/** The real core, as the replay harness runs it on a sequence, with the page's ticket subscription open before the place. */
async function runReal(name: string, options: RealOptions = {}): Promise<{ said: Said; intent: Intent }> {
  const base = loadSequence(path.join(SEQUENCES, name));
  const intent = options.notCrossing === true ? { ...placeIntent(base), price: NOT_CROSSING_PRICE } : placeIntent(base);
  let lines = withSubscription(base, intent.ticker);
  if (options.refused === true) lines = withRefusedPlace(lines, OVER_COUNT);
  if (options.notCrossing === true) lines = withRefusedPlace(lines, intent.count).map((l): Line => (l.k === 'act' && l.do === 'place' ? { ...l, intent: { ...l.intent, price: NOT_CROSSING_PRICE } } : l));
  if (options.take === true) {
    const asTake = (l: Extract<Line, { k: 'act' }>): Line[] => [{ ...l, do: 'preview', as: `preview-${TAKE_PREVIEW_ID}` } as unknown as Line, { ...l, do: 'take', t: T_TAKE } as unknown as Line];
    // The take's preview is a pair too, so its market settles as the fake core's does.
    lines = lines.flatMap((l): Line[] => (l.k === 'act' && l.do === 'place' ? asTake(l) : [settles(l)]));
  }
  if (options.previews === true) lines = withPreviews(lines, intent);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'improvedbroccoli-cross-ticket-'));
  let started: ReplayCore | undefined;
  try {
    const core = await startReplayCore({ dir, lines });
    started = core;
    let marker: 'place' | 'cancel' | undefined;
    let afterPlace: StateMessage | undefined;
    let afterCancel: StateMessage | undefined;
    await core.player.run({
      owner: (act) => {
        if ((act.do as string) === 'preview') {
          const id = Number(act.as?.replace('preview-', ''));
          core.port.send({ type: 'ticket-preview', id, intent: act.intent as Intent, ...(id === TAKE_PREVIEW_ID ? { take: true as const } : {}) } satisfies UiToCore);
          return Promise.resolve(undefined);
        }
        if ((act.do as string) === 'take') {
          core.port.send({ type: 'ticket-take', id: 903, intent: act.intent as Intent } satisfies UiToCore);
          return Promise.resolve(undefined);
        }
        if (act.do === 'place' || act.do === 'cancel') marker = act.do;
        return core.owner(act);
      },
      // The first check after an act is the state the window has then (the sequences place their checks a second or two after each act).
      inspect: (e, results) => {
        if (marker === 'place') afterPlace = lastState(core.port.posted);
        if (marker === 'cancel') afterCancel = lastState(core.port.posted);
        marker = undefined;
        return core.inspect(e, results);
      },
    });
    const subscription = (core.player.results.get('s') as { subscription?: number } | undefined)?.subscription;
    if (subscription !== undefined) core.port.send({ type: 'ticket-unsubscribe', id: subscription } satisfies UiToCore);
    await vi.advanceTimersByTimeAsync(0);
    // Every scripted read was used (but the lines marked optional) and nothing unscripted was asked, as in every other replay test.
    core.player.assertClean();
    const result = said([...core.port.posted], afterPlace, afterCancel);
    await core.stop();
    return { said: result, intent };
  } finally {
    // A run that threw still stops the core (safe after a stop too), so the fake timers and the stubbed `fetch` are put back before the next run.
    await started?.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/** A fake core with the sequence's market and book (the bid $0.42 with 10 contracts, and the ask $0.45 with 5: the snapshot's NO level, already in YES terms), sent the same messages. */
function runFake(intent: Intent, options: { cancel?: boolean; previews?: boolean; take?: boolean } = {}): Said {
  const sent: CoreToUi[] = [];
  const fake = new FakeCore({ send: (m) => sent.push(m), now: () => T_SUBSCRIBE, setTimer: () => 0, clearTimer: () => undefined });
  fake.addMarket({
    ticker: intent.ticker,
    yesBid: 4200,
    yesAsk: 4500,
    book: { bids: [{ price: 4200, qty: 1000 }], asks: [{ price: 4500, qty: 500 }], synced: true, reliable: true, unavailable: false },
  });
  fake.receive({ type: 'ticket-subscribe', id: SUBSCRIPTION_ID, ticker: intent.ticker } satisfies UiToCore);
  if (options.take === true) {
    // The take's preview first, as the ticket previews a take before Take is pressed (and as the real run sends it).
    fake.receive({ type: 'ticket-preview', id: TAKE_PREVIEW_ID, intent, take: true } satisfies UiToCore);
    fake.receive({ type: 'ticket-take', id: 903, intent } satisfies UiToCore);
  } else fake.receive({ type: 'ticket-place', id: 2, intent } satisfies UiToCore);
  const afterPlace = lastState(sent);
  let afterCancel: StateMessage | undefined;
  if (options.cancel === true) {
    const orderKey = fake.trading.openOrders[0]?.orderKey;
    if (orderKey === undefined) throw new Error('the fake core holds no order to cancel');
    fake.receive({ type: 'ticket-cancel', id: 3, orderKey } satisfies UiToCore);
    afterCancel = lastState(sent);
  }
  if (options.previews === true) {
    fake.receive({ type: 'ticket-preview', id: PREVIEW_OK_ID, intent } satisfies UiToCore);
    fake.receive({ type: 'ticket-preview', id: PREVIEW_OVER_ID, intent: { ...intent, count: OVER_COUNT } } satisfies UiToCore);
  }
  expect(fake.faults).toEqual([]);
  expect(fake.rejected).toEqual([]);
  fake.stop();
  return said(sent, afterPlace, afterCancel);
}

const stateOf = (m: StateMessage | undefined): TicketState => {
  if (m === undefined) throw new Error('no ticket-state');
  return m.state;
};
const orderOf = (m: StateMessage | undefined): TicketOrder => {
  const o = stateOf(m).orders[0];
  if (o === undefined) throw new Error('no order in the ticket-state');
  return o;
};
const kindOf = (m: PlaceMessage | CancelMessage | undefined): string => {
  if (m === undefined) throw new Error('no result');
  return m.result.kind;
};
const termsOf = (o: TicketOrder): Pick<TicketOrder, 'side' | 'action' | 'price' | 'count' | 'state'> => ({ side: o.side, action: o.action, price: o.price, count: o.count, state: o.state });

/** One pair: the same shape, the pair named in the failure. */
function expectSameShape(pair: string, real: unknown, fake: unknown): void {
  expect(real, `${pair}: the real core said nothing`).toBeDefined();
  expect(fake, `${pair}: the fake core said nothing`).toBeDefined();
  expect(shapeDifference(real, fake), `${pair}: the real core's and the fake core's shapes differ`).toBeUndefined();
}

describe('the ticket cross-check: sequence 01 (a place)', () => {
  let real: Said;
  let fake: Said;
  let intent: Intent;
  beforeAll(async () => {
    const r = await runReal('01-place-feed-beats-answer.jsonl', { previews: true });
    real = r.said;
    intent = r.intent;
    fake = runFake(intent, { previews: true });
  });

  it('the sequence places a 1-contract YES bid of $0.40 (the intent both cores are sent)', () => {
    expect(intent).toMatchObject({ side: 'yes', action: 'buy', price: 4000, count: 100 });
  });

  // The real service pushes the orders as soon as the store answers, with the position not yet read (`position: null`; ticket-service.ts `read`'s
  // first `pushState(..., lastPosition)`, `lastPosition` being null before the first read), then pushes again with the position; the fake core does
  // the same (the cross-check's first finding, fixed in fake-trading.ts).
  it('pair ticket-state after the subscribe: the first state has the same shape, its position not read yet in both', () => {
    expectSameShape('ticket-state after the subscribe', real.first, fake.first);
    expect(real.first?.state.position).toBeNull();
    expect(fake.first?.state.position).toBeNull();
  });

  it('pair ticket-state after the subscribe: the first state that carries a position has the same shape', () => {
    expectSameShape('ticket-state after the subscribe, with a position', real.firstWithPosition, fake.firstWithPosition);
  });

  it('pair ticket-place-result: the same shape, and the same kind (placed)', () => {
    expectSameShape('ticket-place-result', real.place, fake.place);
    expect(kindOf(real.place)).toBe('placed');
    expect(kindOf(fake.place)).toBe(kindOf(real.place));
  });

  it('pair ticket-state after the place: the same shape, and the order has the same side, action, price, count and state', () => {
    expectSameShape('ticket-state after the place', real.afterPlace, fake.afterPlace);
    expect(stateOf(real.afterPlace).orders).toHaveLength(1);
    expect(stateOf(fake.afterPlace).orders).toHaveLength(1);
    const a = orderOf(real.afterPlace);
    expect(termsOf(orderOf(fake.afterPlace))).toEqual(termsOf(a));
    expect(termsOf(a)).toEqual({ side: 'yes', action: 'buy', price: 4000, count: 100, state: 'accepted' });
  });

  // The ticket window's preview (ticket.e2e.ts reads its fields): the ok preview's figures, and the one for a count over the per-order cap.
  it('pair ticket-preview-result: the same shape, an ok preview in both, with the same crossing, cap flag, day cap, slippage and payoff kind', () => {
    expectSameShape('ticket-preview-result (ok)', real.preview, fake.preview);
    const r = real.preview?.preview;
    const f = fake.preview?.preview;
    expect(r?.kind).toBe('ok');
    expect(f?.kind).toBe('ok');
    if (r?.kind !== 'ok' || f?.kind !== 'ok') return;
    expect({ wouldCross: f.wouldCross, overCap: f.overCap, dayCap: f.dayCap, slippage: f.slippage, payoff: f.payoff.kind }).toEqual({
      wouldCross: r.wouldCross,
      overCap: r.overCap,
      dayCap: r.dayCap,
      slippage: r.slippage,
      payoff: r.payoff.kind,
    });
    // the previews are of a resting bid: no slippage limit in either (a resting order has no band)
    expect(r.slippage).toBeUndefined();
  });

  it('pair ticket-preview-result for a count over the per-order cap: the same shape, unavailable for the same reason', () => {
    expectSameShape('ticket-preview-result (over the per-order cap)', real.overPreview, fake.overPreview);
    expect(real.overPreview?.preview).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
    expect(fake.overPreview?.preview).toEqual(real.overPreview?.preview);
  });
});

describe('the ticket cross-check: sequence 01 with a count over the per-order cap (a refused place)', () => {
  let real: Said;
  let fake: Said;
  beforeAll(async () => {
    const r = await runReal('01-place-feed-beats-answer.jsonl', { refused: true });
    real = r.said;
    fake = runFake({ ...r.intent, count: OVER_COUNT });
  });

  it('pair ticket-place-result: the same shape, refused for the same reason (per-order-cap)', () => {
    expectSameShape('ticket-place-result (refused)', real.place, fake.place);
    expect(real.place?.result).toEqual({ kind: 'refused', reason: 'per-order-cap' });
    expect(fake.place?.result).toEqual(real.place?.result);
  });
});

describe('the ticket cross-check: sequence 01 with a take for a count over the per-order cap (a refused take, Kenning\'s decision 46)', () => {
  let real: Said;
  let fake: Said;
  beforeAll(async () => {
    const r = await runReal('01-place-feed-beats-answer.jsonl', { refused: true, take: true });
    real = r.said;
    fake = runFake({ ...r.intent, count: OVER_COUNT }, { take: true });
  });

  it('pair ticket-take-result: the same shape, refused for the same reason (per-order-cap), and no place was answered', () => {
    expectSameShape('ticket-take-result (refused)', real.take, fake.take);
    expect(real.take?.result).toEqual({ kind: 'refused', reason: 'per-order-cap' });
    expect(fake.take?.result).toEqual(real.take?.result);
    expect(real.place).toBeUndefined();
    expect(fake.place).toBeUndefined();
  });
});

describe('the ticket cross-check: sequence 01 with a take that does not cross (Kenning\'s decision 46)', () => {
  let real: Said;
  let fake: Said;
  beforeAll(async () => {
    const r = await runReal('01-place-feed-beats-answer.jsonl', { notCrossing: true, take: true });
    real = r.said;
    fake = runFake(r.intent, { take: true });
  });

  it('pair ticket-take-result: the same shape, refused for the same reason (not-crossing), and no place was answered', () => {
    expectSameShape('ticket-take-result (not crossing)', real.take, fake.take);
    expect(real.take?.result).toEqual({ kind: 'refused', reason: 'not-crossing' });
    expect(fake.take?.result).toEqual(real.take?.result);
    expect(real.place).toBeUndefined();
    expect(fake.place).toBeUndefined();
  });

  it("pair ticket-preview-result for the take: the same shape, an ok preview in both, with the same slippage limit and crossing", () => {
    expectSameShape('ticket-preview-result (take)', real.takePreview, fake.takePreview);
    const r = real.takePreview?.preview;
    const f = fake.takePreview?.preview;
    expect(r?.kind).toBe('ok');
    expect(f?.kind).toBe('ok');
    if (r?.kind !== 'ok' || f?.kind !== 'ok') return;
    expect({ slippage: f.slippage, wouldCross: f.wouldCross }).toEqual({ slippage: r.slippage, wouldCross: r.wouldCross });
    // A YES buy shown at $0.41 on the book $0.42 / $0.45: 3 steps of $0.01 up from the price shown ($0.44), and it does not cross (Take off).
    expect({ slippage: r.slippage, wouldCross: r.wouldCross }).toEqual({ slippage: { kind: 'limit', price: 4400 }, wouldCross: false });
  });
});

describe('the ticket cross-check: sequence 02 (a place, then a cancel)', () => {
  let real: Said;
  let fake: Said;
  beforeAll(async () => {
    const r = await runReal('02-cancel.jsonl');
    real = r.said;
    fake = runFake(r.intent, { cancel: true });
  });

  it('pair ticket-place-result: the same shape and kind', () => {
    expectSameShape('ticket-place-result', real.place, fake.place);
    expect(kindOf(real.place)).toBe('placed');
    expect(kindOf(fake.place)).toBe(kindOf(real.place));
  });

  it('pair ticket-state after the place: the same shape, and the same order terms', () => {
    expectSameShape('ticket-state after the place', real.afterPlace, fake.afterPlace);
    expect(termsOf(orderOf(fake.afterPlace))).toEqual(termsOf(orderOf(real.afterPlace)));
  });

  it('pair ticket-cancel-result: the same shape, and the same kind (canceled)', () => {
    expectSameShape('ticket-cancel-result', real.cancel, fake.cancel);
    expect(kindOf(real.cancel)).toBe('canceled');
    expect(kindOf(fake.cancel)).toBe(kindOf(real.cancel));
  });

  it('pair ticket-state after the cancel: the same shape, and no order left in either', () => {
    expectSameShape('ticket-state after the cancel', real.afterCancel, fake.afterCancel);
    expect(stateOf(real.afterCancel).orders).toHaveLength(0);
    expect(stateOf(fake.afterCancel).orders).toHaveLength(stateOf(real.afterCancel).orders.length);
  });
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
