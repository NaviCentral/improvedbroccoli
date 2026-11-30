/**
 * The cross-check of the account panel's view (KaDesk's decision 62 point 4; test support, not shipped): the same window messages go to the REAL core (the
 * replay harness, sequence 10: the real account view over a scripted Kalshi) and to a `FakeCore` set up with the same market, the same order
 * placed elsewhere and the same position, and the two cores' `account-state` pushes are paired and compared in shape (shape.ts). Where a value
 * must match too (the lists' lengths, an order's side, action, price, count and state, the position, the ended order), the case says so.
 * Synthetic data only.
 *
 * The window's messages: `account-subscribe` (id 1), a `ticket-place` (id 2) of a 1-contract YES buy at 40 cents, as sequence 10's place is,
 * then a `ticket-cancel` (id 3) of that order, as sequence 10's cancel is.
 * The pairs: the first `account-state` after the subscribe, the last one with the placed order in it, and the last one after the cancel.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeCore } from '@improvedbroccoli/fake-core/core';
import type { AccountEndedOrder, AccountView, CoreToUi, TicketIntent, UiToCore } from '@improvedbroccoli/protocol';
import { useTempDir } from '../test-support/temp-dir';
import { startReplayCore, type ReplayCore } from '../test-support/replay/replay-harness';
import { loadSequence } from '../test-support/replay/sequence-format';
import { shapeDifference } from './shape';

const tmp = useTempDir('improvedbroccoli-cross-account-');

const TICKER = 'KXTEST-26NOV20-T50';
/** The place of sequence 10: a resting YES bid of 1 contract (100 units) at $0.40 (4000). */
const INTENT: TicketIntent = { ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100 };

interface Run {
  /** The real core's `account-state` pushes, in order. */
  real: AccountView[];
  /** The fake core's, in order. */
  fake: AccountView[];
  /** The two cores' replies to the place and to the cancel. */
  realPlace: CoreToUi | undefined;
  fakePlace: CoreToUi | undefined;
  realCancel: CoreToUi | undefined;
  fakeCancel: CoreToUi | undefined;
  /** Every message of each, for the pair's whole-message comparison. */
  realMessages: CoreToUi[];
  fakeMessages: CoreToUi[];
  /** The replay's own failures (the player's, an unconsumed line's included) and the process's unhandled errors. */
  failures: unknown[];
  /** The fake core's own faults and the messages it rejected. */
  fakeFaults: unknown[];
  fakeRejected: unknown[];
}

let core: ReplayCore | undefined;
let unhandled: unknown[] = [];
const onUnhandled = (e: unknown): void => void unhandled.push(e);

afterEach(async () => {
  process.off('unhandledRejection', onUnhandled);
  process.off('uncaughtException', onUnhandled);
  const c = core;
  core = undefined;
  await c?.stop();
});

const accountStates = (messages: CoreToUi[]): CoreToUi[] => messages.filter((m) => m.type === 'account-state');
const viewOf = (m: CoreToUi | undefined): AccountView => {
  if (m === undefined || m.type !== 'account-state') throw new Error('no account-state');
  return m.state;
};

/** Plays sequence 10 against the real core, then sends the same three messages to a fake core set up the same way. */
async function run(): Promise<Run> {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
  const lines = loadSequence(path.join(__dirname, '..', 'test-support', 'replay', 'sequences', '10-account-view.jsonl'));
  const c = await startReplayCore({ dir: tmp.dir, lines });
  core = c;
  await c.player.run({ owner: (act) => c.owner(act), inspect: (e, results) => c.inspect(e, results) });
  // Every line of the sequence must have been used: an unconsumed rest or out line is a read or a command the core never made.
  // (No line is marked `optional`: the sequence's read lines are one per read, so a read that went missing fails here.)
  const failures: unknown[] = [];
  try {
    c.player.assertClean();
  } catch (e) {
    failures.push(e);
  }
  // The harness's account, place and cancel acts: request ids 1, 2 and 3.
  const realMessages = [...c.port.posted];

  const fakeMessages: CoreToUi[] = [];
  const fake = new FakeCore({
    send: (m) => void fakeMessages.push(m),
    now: () => 1_795_112_500_000,
    setTimer: () => 0, // no polling: the case pushes by what it sends
    clearTimer: () => undefined,
  });
  fake.addMarket({ ticker: TICKER, title: 'Will the synthetic index close above 50?', yesBid: 4200, yesAsk: 4500, last: 4400 });
  fake.trading.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 3500, count: 200, state: 'resting' });
  fake.trading.setPosition(TICKER, 100, 400_000);
  // Sequence 10's balance answer ($123.45 cash, $200.00 portfolio value), which the real core's Account view reads as it is subscribed.
  fake.trading.setBalance({ cashMicro: 123_450_000, portfolioMicro: 200_000_000 });
  const send = (m: UiToCore): void => fake.receive(m);
  send({ type: 'account-subscribe', id: 1 });
  send({ type: 'ticket-place', id: 2, intent: INTENT });
  const orderKey = fake.trading.openOrders[0]?.orderKey;
  if (orderKey === undefined) throw new Error('the fake core holds no order after the place');
  send({ type: 'ticket-cancel', id: 3, orderKey });
  fake.stop();

  return {
    real: accountStates(realMessages).map(viewOf),
    fake: accountStates(fakeMessages).map(viewOf),
    realPlace: realMessages.find((m) => m.type === 'ticket-place-result'),
    fakePlace: fakeMessages.find((m) => m.type === 'ticket-place-result'),
    realCancel: realMessages.find((m) => m.type === 'ticket-cancel-result'),
    fakeCancel: fakeMessages.find((m) => m.type === 'ticket-cancel-result'),
    realMessages,
    fakeMessages,
    failures: [...failures, ...c.player.failures, ...unhandled],
    fakeFaults: [...fake.faults],
    fakeRejected: [...fake.rejected],
  };
}

/** One run for the whole file (a replay takes a few seconds), made by the first case that needs it. */
let once: Promise<Run> | undefined;
const getRun = (): Promise<Run> => (once ??= run());
const lastOf = (v: AccountView[]): AccountView => {
  const last = v.at(-1);
  if (last === undefined) throw new Error('a core pushed no account-state');
  return last;
};
/** The last push with the placed order in improvedbroccoli's list (after the place, before the cancel). */
const lastWithOrder = (messages: CoreToUi[]): CoreToUi | undefined =>
  accountStates(messages)
    .filter((m) => m.type === 'account-state' && m.state.orders?.length === 1)
    .at(-1);

const pickOrder = (o: { ticker: string; side: string; action: string; price: number; count: number; state: string } | undefined) =>
  o === undefined ? undefined : { ticker: o.ticker, side: o.side, action: o.action, price: o.price, count: o.count, state: o.state };

describe('the account view, real core against the fake core', () => {
  it('the replay itself is clean: the real core read what the sequence scripted, and the place and the cancel went through', async () => {
    const r = await getRun();
    expect(r.failures).toEqual([]);
    expect(r.realPlace).toMatchObject({ type: 'ticket-place-result', id: 2, result: { kind: 'placed' } });
    expect(r.fakePlace).toMatchObject({ type: 'ticket-place-result', id: 2, result: { kind: 'placed' } });
    expect(r.realCancel).toMatchObject({ type: 'ticket-cancel-result', id: 3, result: { kind: 'canceled' } });
    expect(r.fakeCancel).toMatchObject({ type: 'ticket-cancel-result', id: 3, result: { kind: 'canceled' } });
  });

  it('pair: the first account-state after the subscribe has the same shape', async () => {
    const r = await getRun();
    const real = accountStates(r.realMessages)[0];
    const fake = accountStates(r.fakeMessages)[0];
    expect(real, 'the real core pushed an account-state').toBeDefined();
    expect(shapeDifference(real, fake), 'the first account-state').toBeUndefined();
  });

  it('pair: the first account-state holds the same lists, the same order placed elsewhere and the same position', async () => {
    const r = await getRun();
    const real = r.real[0]!;
    const fake = r.fake[0]!;
    expect(real.account).toBe(0);
    expect(fake.account).toBe(0);
    for (const v of [real, fake]) {
      expect(v.orders).toHaveLength(0);
      expect(v.elsewhere).toHaveLength(1);
      expect(v.positions).toHaveLength(1);
      expect(v.ended).toEqual([]);
    }
    expect(real.elsewhereCount).toBe(fake.elsewhereCount);
    expect(pickOrder(real.elsewhere?.[0])).toEqual(pickOrder(fake.elsewhere?.[0]));
    expect(real.elsewhere?.[0]).toMatchObject({ ticker: TICKER, side: 'yes', action: 'buy', price: 3500, count: 200, state: 'resting' });
    // The position's exposure is read from market_exposure_dollars (0.4000, not total_traded_dollars 0.3800): 400000 on both.
    expect(real.positions?.[0]).toEqual({ ticker: TICKER, position: 100, marketExposure: 400_000 });
    expect(fake.positions?.[0]).toEqual(real.positions?.[0]);
  });

  it('pair: the last account-state with the placed order has the same shape', async () => {
    const r = await getRun();
    const real = lastWithOrder(r.realMessages);
    const fake = lastWithOrder(r.fakeMessages);
    expect(real, 'the real core pushed an account-state with the placed order').toBeDefined();
    expect(shapeDifference(real, fake), 'the last account-state with the placed order').toBeUndefined();
  });

  it('pair: that account-state shows the placed order the same way, and the lists the same lengths', async () => {
    const r = await getRun();
    const real = viewOf(lastWithOrder(r.realMessages));
    const fake = viewOf(lastWithOrder(r.fakeMessages));
    for (const v of [real, fake]) {
      expect(v.orders).toHaveLength(1);
      expect(v.elsewhere).toHaveLength(1);
      expect(v.positions).toHaveLength(1);
      expect(v.ended).toEqual([]);
    }
    expect(pickOrder(real.orders?.[0])).toEqual(pickOrder(fake.orders?.[0]));
    expect(pickOrder(real.orders?.[0])).toEqual({ ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'accepted' });
    expect(real.elsewhereCount).toBe(fake.elsewhereCount);
    expect(real.elsewhere?.[0]).toMatchObject({ ticker: TICKER, side: 'yes', action: 'buy', price: 3500, count: 200, state: 'resting' });
    expect(fake.elsewhere?.[0]).toMatchObject({ ticker: TICKER, side: 'yes', action: 'buy', price: 3500, count: 200, state: 'resting' });
    expect(real.positions?.[0]).toEqual({ ticker: TICKER, position: 100, marketExposure: 400_000 });
    expect(fake.positions?.[0]).toEqual(real.positions?.[0]);
  });

  it('pair: both views carry the day, whole micro-dollars against the same cap, and the real core counts the placed order in it', async () => {
    const r = await getRun();
    for (const v of [r.real[0]!, r.fake[0]!]) {
      expect(v.day, 'the first view has a day').not.toBeNull();
      expect(Number.isSafeInteger(v.day!.costMicro) && v.day!.costMicro >= 0).toBe(true);
    }
    expect(r.real[0]!.day!.capMicro).toBe(r.fake[0]!.day!.capMicro);
    expect(r.real[0]!.day!.capMicro).toBe(10_000_000);
    expect(r.real[0]!.day!.costMicro).toBe(0);
    // The real core's day cost rises with the place (its maximum cost and fee are committed); the fake's is a fixed figure a script sets.
    expect(viewOf(lastWithOrder(r.realMessages)).day!.costMicro).toBeGreaterThan(0);
    expect(viewOf(lastWithOrder(r.fakeMessages)).day).toEqual(r.fake[0]!.day);
  });

  it('pair: the place result has the same shape', async () => {
    const r = await getRun();
    expect(shapeDifference(r.realPlace, r.fakePlace), 'the ticket-place-result').toBeUndefined();
  });

  it('pair: the cancel result has the same shape', async () => {
    const r = await getRun();
    expect(shapeDifference(r.realCancel, r.fakeCancel), 'the ticket-cancel-result').toBeUndefined();
  });

  it('pair: the last account-state after the cancel has the same shape', async () => {
    const r = await getRun();
    const real = accountStates(r.realMessages).at(-1);
    const fake = accountStates(r.fakeMessages).at(-1);
    expect(real, 'the real core pushed an account-state after the cancel').toBeDefined();
    expect(shapeDifference(real, fake), 'the last account-state').toBeUndefined();
    // The real core's Account view held the balance reads itself (no event view is open here) and carries sequence 10's answer.
    expect(r.real.at(-1)?.balance).toMatchObject({ cashMicro: 123_450_000, portfolioMicro: 200_000_000 });
  });

  it('pair: the last account-state lists the cancelled order as ended, canceled by improvedbroccoli, the same way', async () => {
    const r = await getRun();
    const real = lastOf(r.real);
    const fake = lastOf(r.fake);
    for (const v of [real, fake]) {
      expect(v.orders).toHaveLength(0);
      expect(v.ended, 'the ended list is read').not.toBeNull();
      expect(v.ended).toHaveLength(1);
      expect(v.elsewhere).toHaveLength(1);
      expect(v.positions).toHaveLength(1);
    }
    expect(real.elsewhereCount).toBe(fake.elsewhereCount);
    // The ended order by value; endedAtMs only as a number in Unix ms (the cores' clocks differ).
    const { endedAtMs: realAt, ...realEnded } = real.ended![0] as AccountEndedOrder;
    const { endedAtMs: fakeAt, ...fakeEnded } = fake.ended![0] as AccountEndedOrder;
    expect(realEnded).toEqual({ ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, how: 'canceled-by-improvedbroccoli' });
    expect(fakeEnded).toEqual(realEnded);
    for (const at of [realAt, fakeAt]) {
      expect(typeof at).toBe('number');
      expect(at).toBeGreaterThan(1_700_000_000_000);
      expect(at).toBeLessThan(1_900_000_000_000);
    }
    expect(real.elsewhere?.[0]).toMatchObject({ ticker: TICKER, side: 'yes', action: 'buy', price: 3500, count: 200, state: 'resting' });
    expect(real.positions?.[0]).toEqual({ ticker: TICKER, position: 100, marketExposure: 400_000 });
    expect(fake.positions?.[0]).toEqual(real.positions?.[0]);
  });

  it('the fake core faulted nowhere and rejected no message', async () => {
    const r = await getRun();
    expect(r.fakeMessages.length).toBeGreaterThan(0);
    expect(r.fakeFaults).toEqual([]);
    expect(r.fakeRejected).toEqual([]);
  });
});
