import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrivateEvent } from '../live-wiring';
import type { PrivateOrderUpdate } from '../live/private-messages';
import { OrderTracker, type OrderTrackerOptions } from './order-tracker';
import type { CommittedOrder, OrderStepInput, OrderStepResult } from './types';

// The order tracker against a fake ledger and fake timers: everything here is synthetic.

const KEY = 'SECRET-KEY-1';
const OID = 'SECRET-OID-1';
const TICKER = 'SECRET-TICKER-1';
const CLIENT_UUID = '123e4567-e89b-42d3-a456-426614174000';

const AFTER_END = 'ledger: an order update came after its order had ended; it is kept but does not count';
const OTHER_ID = 'ledger: an order update named a second Kalshi order ID for one order';
const DROPPED = 'ledger: an order update could not be recorded';
const RETRY = 'ledger: order updates could not be recorded yet; trying again';
const PILING = 'ledger: order updates are piling up; the newest are dropped';
const UNREADABLE = 'an order could not be read';
const MISSING = "ledger: an order update came for an order keyed like improvedbroccoli's that the store does not hold; it is looked up";
const UNKNOWN_STATUS = 'ledger: an order update had a status improvedbroccoli does not know; nothing was recorded';
const UNREADABLE_UPDATE = 'ledger: an order update could not be read';
const PERMANENT_MESSAGES = [
  'an order could not be read',
  'a request could not be read',
  'the ledger was asked something it does not do',
  'the ledger could not be asked',
  'the ledger could not post its answer',
];

type Answer = OrderStepResult | { reject: unknown } | { throws: unknown };

class FakeLedger {
  /** Every step handed over, in the order of the calls. */
  calls: OrderStepInput[] = [];
  /** What the next calls answer, taken from the front; 'added' when empty. */
  answers: Answer[] = [];
  /** When set, a call waits for it before answering. */
  hold?: Promise<void>;
  /** The calls that have started but not answered, to check one-at-a-time. */
  inFlight = 0;
  maxInFlight = 0;
  /** The Kalshi order IDs `orderKeyFor` was asked about, in the order of the calls. */
  keyCalls: string[] = [];
  /** The key the store holds for a Kalshi order ID; no entry answers undefined. */
  keys = new Map<string, string>();
  /** What the next `orderKeyFor` calls do instead, taken from the front: a rejection or a synchronous throw. */
  keyFaults: ({ reject: unknown } | { throws: unknown })[] = [];
  /** When set, `orderKeyFor` waits for it before answering. */
  keyHold?: Promise<void>;
  orderKeyFor = vi.fn((orderId: string): Promise<string | undefined> => {
    this.keyCalls.push(orderId);
    const f = this.keyFaults.shift();
    if (f !== undefined && 'throws' in f) throw f.throws;
    const hold = this.keyHold;
    return (async () => {
      if (hold) await hold;
      if (f !== undefined) throw f.reject;
      return this.keys.get(orderId);
    })();
  });
  /** The order keys `getOrder` was asked about, in the order of the calls. */
  getCalls: string[] = [];
  /** The order the store holds for an order key; no entry answers undefined. */
  held = new Map<string, CommittedOrder>();
  /** What the next `getOrder` calls do instead, taken from the front: a rejection or a synchronous throw. */
  getFaults: ({ reject: unknown } | { throws: unknown })[] = [];
  /** When set, `getOrder` waits for it before answering. */
  getHold?: Promise<void>;
  getOrder = vi.fn((orderKey: string): Promise<CommittedOrder | undefined> => {
    this.getCalls.push(orderKey);
    const f = this.getFaults.shift();
    if (f !== undefined && 'throws' in f) throw f.throws;
    const hold = this.getHold;
    return (async () => {
      if (hold) await hold;
      if (f !== undefined) throw f.reject;
      return this.held.get(orderKey);
    })();
  });
  addOrderStep = vi.fn((input: OrderStepInput): Promise<OrderStepResult> => {
    this.calls.push(input);
    const a: Answer = this.answers.shift() ?? 'added';
    if (typeof a === 'object' && 'throws' in a) throw a.throws;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    const hold = this.hold;
    return (async () => {
      try {
        if (hold) await hold;
        if (typeof a === 'object') throw a.reject;
        return a;
      } finally {
        this.inFlight--;
      }
    })();
  });
}

let ledger: FakeLedger;
let lines: string[];
let clock: number;

function make(over: Partial<OrderTrackerOptions> = {}): OrderTracker {
  return new OrderTracker({ ledger, log: (l) => lines.push(l), now: () => clock, ...over });
}

function step(n: number, over: Partial<OrderStepInput> = {}): OrderStepInput {
  return { orderKey: `${KEY}-${n}`, kind: 'accepted', atMs: 1000 + n, orderId: `${OID}-${n}`, ...over };
}

function steps(count: number): OrderStepInput[] {
  return Array.from({ length: count }, (_, i) => step(i + 1));
}

function update(over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate {
  return {
    orderId: OID,
    clientOrderId: CLIENT_UUID,
    ticker: TICKER,
    status: 'resting',
    bookSide: 'bid',
    yesPrice: 500_000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    ...over,
  };
}

function holdLedger(): () => void {
  let release!: () => void;
  ledger.hold = new Promise<void>((res) => (release = res));
  return release;
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function ids(): number[] {
  return ledger.calls.map((c) => c.atMs - 1000);
}

beforeEach(() => {
  vi.useFakeTimers();
  ledger = new FakeLedger();
  lines = [];
  clock = 1_700_000_000_000;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('onPrivate', () => {
  it('turns an order update into its step, keyed by the client UUID, with the order ID and the clock', async () => {
    clock = 5_555;
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ status: 'canceled' }) });
    await settle();
    expect(ledger.calls).toEqual([{ orderKey: CLIENT_UUID, kind: 'canceled', atMs: 5_555, count: 100, orderId: OID }]);
    expect(lines).toEqual([]);
  });

  it('keys an order without a UUID client ID by kalshi:<order ID>', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ clientOrderId: '', status: 'executed' }) });
    await settle();
    expect(ledger.calls).toEqual([{ orderKey: `kalshi:${OID}`, kind: 'executed', atMs: clock, orderId: OID }]);
  });

  it('ignores every event kind but order', async () => {
    const t = make();
    const events = [
      { kind: 'fill', fill: {}, raw: '' },
      { kind: 'group', update: { eventType: 'created', orderGroupId: 'g' } },
      { kind: 'stream-start', channel: 'orders' },
      { kind: 'missed', channel: undefined, why: 'gap' },
      { kind: 'state', state: 'live' },
    ] as unknown as PrivateEvent[];
    for (const e of events) t.onPrivate(e);
    await settle();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([]);
  });

  it('writes nothing for an order update of unknown status, and says so', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    await settle();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([UNKNOWN_STATUS]);
  });

  it('says the unknown-status line at most once a minute', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    clock += 59_999;
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    expect(lines).toEqual([UNKNOWN_STATUS]);
    clock += 1;
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    expect(lines).toEqual([UNKNOWN_STATUS, UNKNOWN_STATUS]);
    await settle();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
  });

  it('does not say the unknown-status line for a known status or another event kind', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ status: 'resting' }) });
    t.onPrivate({ kind: 'state', state: 'live' } as unknown as PrivateEvent);
    await settle();
    expect(lines).toEqual([]);
  });

  it('never throws, even for a malformed event, and says it could not be read', async () => {
    const t = make();
    expect(() => t.onPrivate({ kind: 'order', order: undefined } as unknown as PrivateEvent)).not.toThrow();
    expect(lines).toEqual([UNREADABLE_UPDATE]);
    expect(() => t.onPrivate(null as unknown as PrivateEvent)).not.toThrow();
    await settle();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(0);
  });

  it('says the could-not-be-read line at most once a minute', () => {
    const t = make();
    const bad = { kind: 'order', order: undefined } as unknown as PrivateEvent;
    t.onPrivate(bad);
    t.onPrivate(bad);
    clock += 59_999;
    t.onPrivate(bad);
    expect(lines).toEqual([UNREADABLE_UPDATE]);
    clock += 1;
    t.onPrivate(bad);
    expect(lines).toEqual([UNREADABLE_UPDATE, UNREADABLE_UPDATE]);
  });

  it('never throws when the clock throws, in the update or in the could-not-be-read line', () => {
    const t = make({
      now: () => {
        throw new Error('clock failed');
      },
    });
    expect(() => t.onPrivate({ kind: 'order', order: update() })).not.toThrow();
    expect(() => t.onPrivate({ kind: 'order', order: undefined } as unknown as PrivateEvent)).not.toThrow();
    expect(() => t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) })).not.toThrow();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([]);
  });

  it('tracks an order update after a malformed one', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: undefined } as unknown as PrivateEvent);
    t.onPrivate({ kind: 'order', order: update() });
    await settle();
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([CLIENT_UUID]);
  });
});

describe('the ledger-matched key (orderKeyFor)', () => {
  const kalshiStep = (over: Partial<OrderStepInput> = {}): OrderStepInput => ({ orderKey: `kalshi:${OID}`, kind: 'executed', atMs: 1001, orderId: OID, ...over });

  it('asks for every step that carries an order ID, whatever its key, and for none without one', async () => {
    const t = make();
    t.record([
      step(1), // a key that is not kalshi:
      { orderKey: CLIENT_UUID, kind: 'accepted', atMs: 1002, orderId: OID }, // a UUID key with an order ID
      { orderKey: `kalshi:${OID}-3`, kind: 'accepted', atMs: 1003 }, // a kalshi: key without an order ID
      { orderKey: `xkalshi:${OID}-4`, kind: 'accepted', atMs: 1004, orderId: `${OID}-4` }, // kalshi: not at the start
      { orderKey: `kalshi:${OID}-5`, kind: 'accepted', atMs: 1005, orderId: `${OID}-5` },
      { orderKey: CLIENT_UUID, kind: 'accepted', atMs: 1006 }, // a UUID key without an order ID
    ]);
    await settle();
    expect(ledger.calls.length).toBe(6);
    expect(ledger.keyCalls).toEqual([`${OID}-1`, OID, `${OID}-4`, `${OID}-5`]);
    // not found, and not kalshi:-keyed (the prefix must be at the start): the held order is asked for, by the step's key
    expect(ledger.getCalls).toEqual([`${KEY}-1`, CLIENT_UUID, `xkalshi:${OID}-4`]);
  });

  it('asks with the step\'s order ID, not its key', async () => {
    const t = make();
    t.record([kalshiStep({ orderKey: 'kalshi:KEYPART', orderId: 'IDPART' })]);
    await settle();
    expect(ledger.keyCalls).toEqual(['IDPART']);
  });

  it('writes the step under the key it answers, the rest of the step unchanged', async () => {
    ledger.keys.set(OID, CLIENT_UUID);
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ clientOrderId: '', status: 'executed' }) });
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.calls).toEqual([{ orderKey: CLIENT_UUID, kind: 'executed', atMs: clock, orderId: OID }]);
    expect(t.pending()).toBe(0);
  });

  it('keeps the kalshi: key, and the same step, when it answers undefined', async () => {
    const t = make();
    const s = kalshiStep();
    t.record([s]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.calls.length).toBe(1);
    expect(ledger.calls[0]).toBe(s);
    expect(ledger.calls[0]!.orderKey).toBe(`kalshi:${OID}`);
  });

  it('does not change the step handed in (a copy is written)', async () => {
    ledger.keys.set(OID, CLIENT_UUID);
    const t = make();
    const s = kalshiStep();
    t.record([s]);
    await settle();
    expect(s.orderKey).toBe(`kalshi:${OID}`);
    expect(ledger.calls[0]).not.toBe(s);
  });

  it('asks for each step in turn and writes each under its own answer', async () => {
    ledger.keys.set('A', 'key-a');
    const t = make();
    t.record([kalshiStep({ orderKey: 'kalshi:A', orderId: 'A', atMs: 1001 }), kalshiStep({ orderKey: 'kalshi:B', orderId: 'B', atMs: 1002 })]);
    await settle();
    expect(ledger.keyCalls).toEqual(['A', 'B']);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual(['key-a', 'kalshi:B']);
  });

  it('waits for the answer before writing, and asks for only one step at a time', async () => {
    ledger.keys.set('A', 'key-a');
    let release!: () => void;
    ledger.keyHold = new Promise<void>((res) => (release = res));
    const t = make();
    t.record([kalshiStep({ orderKey: 'kalshi:A', orderId: 'A', atMs: 1001 }), kalshiStep({ orderKey: 'kalshi:B', orderId: 'B', atMs: 1002 })]);
    t.record([kalshiStep({ orderKey: 'kalshi:C', orderId: 'C', atMs: 1003 })]);
    await settle();
    expect(ledger.keyCalls).toEqual(['A']);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(3);
    ledger.keyHold = undefined;
    release();
    await settle();
    expect(ledger.keyCalls).toEqual(['A', 'B', 'C']);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual(['key-a', 'kalshi:B', 'kalshi:C']);
    expect(ledger.maxInFlight).toBe(1);
  });

  it('retries a rejection of orderKeyFor like any other: the step stays first, asked again after 1 s', async () => {
    ledger.keyFaults = [{ reject: new Error('the ledger is not ready') }];
    ledger.keys.set(OID, CLIENT_UUID);
    const t = make();
    t.record([kalshiStep(), kalshiStep({ orderKey: 'kalshi:Z', orderId: 'Z', atMs: 1002 })]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(2);
    expect(lines).toEqual([RETRY]);
    await vi.advanceTimersByTimeAsync(999);
    expect(ledger.keyCalls).toEqual([OID]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.keyCalls).toEqual([OID, OID, 'Z']);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([CLIENT_UUID, 'kalshi:Z']);
    expect(t.pending()).toBe(0);
  });

  it('retries a synchronous throw of orderKeyFor, and a non-Error rejection', async () => {
    ledger.keyFaults = [{ throws: new Error('the ledger is not ready') }, { reject: 'boom' }];
    const t = make();
    t.record([kalshiStep()]);
    await settle();
    expect(lines).toEqual([RETRY]);
    expect(ledger.keyCalls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ledger.keyCalls.length).toBe(2);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1999);
    expect(ledger.keyCalls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.keyCalls.length).toBe(3);
    expect(ledger.calls.length).toBe(1);
    expect(t.pending()).toBe(0);
  });

  it('drops the step when orderKeyFor refuses for good, and the next goes on', async () => {
    ledger.keyFaults = [{ reject: new Error('the ledger could not be asked') }];
    const t = make();
    t.record([kalshiStep(), step(2)]);
    await settle();
    expect(lines).toEqual([DROPPED]);
    expect(ledger.calls.map((c) => c.atMs)).toEqual([1002]);
    expect(t.pending()).toBe(0);
  });

  it('asks again after addOrderStep is refused for now (the answer may have changed)', async () => {
    ledger.answers = [{ reject: new Error('the ledger is not ready') }];
    const t = make();
    t.record([kalshiStep()]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([`kalshi:${OID}`]);
    ledger.keys.set(OID, CLIENT_UUID);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ledger.keyCalls).toEqual([OID, OID]);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([`kalshi:${OID}`, CLIENT_UUID]);
  });

  it('is not asked again once the step is written', async () => {
    const t = make();
    t.record([kalshiStep()]);
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ledger.keyCalls).toEqual([OID]);
  });

  it('holds the step under its original key while orderKeyFor is in flight', async () => {
    let release!: () => void;
    ledger.keyHold = new Promise<void>((res) => (release = res));
    const t = make();
    t.record([kalshiStep()]);
    await settle();
    expect(t.holds(`kalshi:${OID}`)).toBe(true);
    ledger.keyHold = undefined;
    release();
    await settle();
    expect(t.holds(`kalshi:${OID}`)).toBe(false);
  });
});

describe('the key of a step that names an order ID (orderKeyFor, then getOrder)', () => {
  const uuidStep = (over: Partial<OrderStepInput> = {}): OrderStepInput => ({ orderKey: CLIENT_UUID, kind: 'accepted', atMs: 1001, orderId: OID, ...over });
  const held = (orderKey: string, orderId?: string): CommittedOrder => ({ orderKey, orderId }) as CommittedOrder;

  it('a UUID-keyed step asks orderKeyFor with its order ID and is written under the key found, without asking getOrder', async () => {
    ledger.keys.set(OID, 'kalshi:FOUND');
    ledger.held.set(CLIENT_UUID, held(CLIENT_UUID, 'OTHER-OID'));
    const t = make();
    t.record([uuidStep({ kind: 'executed', atMs: 1234 })]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.getCalls).toEqual([]);
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(ledger.calls).toEqual([{ orderKey: 'kalshi:FOUND', kind: 'executed', atMs: 1234, orderId: OID }]);
    expect(t.pending()).toBe(0);
  });

  it('a key found that is the step\'s own key is written as it is', async () => {
    ledger.keys.set(OID, CLIENT_UUID);
    const t = make();
    t.record([uuidStep()]);
    await settle();
    expect(ledger.getCalls).toEqual([]);
    expect(ledger.calls).toEqual([uuidStep()]);
  });

  it('not found: asks getOrder with the step\'s key, after orderKeyFor and before addOrderStep, each once', async () => {
    const t = make();
    t.record([uuidStep()]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(ledger.getOrder).toHaveBeenCalledTimes(1);
    expect(ledger.getOrder).toHaveBeenCalledWith(CLIENT_UUID);
    expect(ledger.addOrderStep).toHaveBeenCalledTimes(1);
    const [k] = ledger.orderKeyFor.mock.invocationCallOrder;
    const [g] = ledger.getOrder.mock.invocationCallOrder;
    const [a] = ledger.addOrderStep.mock.invocationCallOrder;
    expect(k!).toBeLessThan(g!);
    expect(g!).toBeLessThan(a!);
  });

  it('held with the same order ID: written under the UUID, the very step handed in', async () => {
    ledger.held.set(CLIENT_UUID, held(CLIENT_UUID, OID));
    const t = make();
    const s = uuidStep();
    t.record([s]);
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.calls).toHaveLength(1);
    expect(ledger.calls[0]).toBe(s);
    expect(ledger.calls[0]!.orderKey).toBe(CLIENT_UUID);
  });

  it('held with no order ID yet: written under the UUID', async () => {
    ledger.held.set(CLIENT_UUID, held(CLIENT_UUID, undefined));
    const t = make();
    t.record([uuidStep()]);
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.calls).toEqual([uuidStep()]);
  });

  it('not held at all: written under the UUID', async () => {
    const t = make();
    t.record([uuidStep()]);
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.calls).toEqual([uuidStep()]);
  });

  it('held with another order ID (a reused client order ID): written under kalshi:<order ID>, the rest of the step unchanged, the step handed in untouched', async () => {
    ledger.held.set(CLIENT_UUID, held(CLIENT_UUID, 'OTHER-OID'));
    const t = make();
    const s = uuidStep({ kind: 'executed', atMs: 1500 });
    t.record([s]);
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.calls).toEqual([{ orderKey: `kalshi:${OID}`, kind: 'executed', atMs: 1500, orderId: OID }]);
    expect(ledger.calls[0]).not.toBe(s);
    expect(s.orderKey).toBe(CLIENT_UUID);
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([]);
  });

  it('the same holds for a key that is not a UUID, such as the default test key', async () => {
    ledger.held.set(`${KEY}-1`, held(`${KEY}-1`, 'OTHER-OID'));
    const t = make();
    t.record([step(1), step(2)]);
    await settle();
    expect(ledger.getCalls).toEqual([`${KEY}-1`, `${KEY}-2`]);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([`kalshi:${OID}-1`, `${KEY}-2`]);
  });

  it('held with another order ID and the answer not-committed: onNotCommitted gets the step as queued, the ledger got the kalshi: copy', async () => {
    ledger.held.set(CLIENT_UUID, held(CLIENT_UUID, 'OTHER-OID'));
    ledger.answers = ['not-committed'];
    const seen: OrderStepInput[] = [];
    const t = make({ onNotCommitted: (s) => void seen.push(s) });
    const queued = uuidStep();
    t.record([queued]);
    await settle();
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([`kalshi:${OID}`]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(queued);
    expect(seen[0]!.orderKey).toBe(CLIENT_UUID);
    expect(lines).toEqual([MISSING]);
    expect(t.pending()).toBe(0);
  });

  it('a kalshi: key not found: no getOrder call, the step written as it is', async () => {
    const t = make();
    const s = uuidStep({ orderKey: `kalshi:${OID}` });
    t.record([s]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(ledger.getCalls).toEqual([]);
    expect(ledger.calls[0]).toBe(s);
  });

  it('a step without an order ID: neither orderKeyFor nor getOrder is asked, the step is written as it is', async () => {
    const t = make();
    const s = uuidStep({ orderId: undefined });
    t.record([s, { orderKey: `kalshi:${OID}`, kind: 'accepted', atMs: 1002 }]);
    await settle();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(ledger.calls).toHaveLength(2);
    expect(ledger.calls[0]).toBe(s);
  });

  it('a step for an order that came through onPrivate without a client ID asks only orderKeyFor', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ clientOrderId: '' }) });
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.getCalls).toEqual([]);
  });

  it('waits for getOrder before writing, and asks for one step at a time', async () => {
    let release!: () => void;
    ledger.getHold = new Promise<void>((res) => (release = res));
    const t = make();
    t.record([uuidStep(), uuidStep({ orderId: 'B', atMs: 1002 })]);
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(2);
    expect(t.holds(CLIENT_UUID)).toBe(true);
    ledger.getHold = undefined;
    release();
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID, CLIENT_UUID]);
    expect(ledger.calls.map((c) => c.atMs)).toEqual([1001, 1002]);
    expect(t.pending()).toBe(0);
  });

  it('a getOrder rejection is retried like any failed write: the step stays first, and the wait grows (1 s, then 2 s)', async () => {
    ledger.getFaults = [{ reject: new Error('the ledger is not ready') }, { reject: new Error('the ledger is not ready') }];
    const t = make();
    t.record([uuidStep(), step(2)]);
    await settle();
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(2);
    expect(lines).toEqual([RETRY]);
    await vi.advanceTimersByTimeAsync(999);
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.getCalls).toEqual([CLIENT_UUID, CLIENT_UUID]);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(ledger.getCalls).toEqual([CLIENT_UUID, CLIENT_UUID]);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.getCalls).toEqual([CLIENT_UUID, CLIENT_UUID, CLIENT_UUID, `${KEY}-2`]);
    expect(ledger.keyCalls).toEqual([OID, OID, OID, `${OID}-2`]);
    expect(ledger.calls.map((c) => c.atMs)).toEqual([1001, 1002]);
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([RETRY]);
  });

  it('a synchronous throw of getOrder and a non-Error rejection are retried too', async () => {
    ledger.getFaults = [{ throws: new Error('the ledger is not ready') }, { reject: 'boom' }];
    const t = make();
    t.record([uuidStep()]);
    await settle();
    expect(lines).toEqual([RETRY]);
    expect(ledger.getCalls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ledger.getCalls.length).toBe(2);
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1999);
    expect(ledger.getCalls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.getCalls.length).toBe(3);
    expect(ledger.calls).toEqual([uuidStep()]);
    expect(t.pending()).toBe(0);
  });

  it('drops the step when getOrder refuses for good, and the next goes on', async () => {
    ledger.getFaults = [{ reject: new Error('the ledger could not be asked') }];
    const t = make();
    t.record([uuidStep(), step(2)]);
    await settle();
    expect(lines).toEqual([DROPPED]);
    expect(ledger.calls.map((c) => c.atMs)).toEqual([1002]);
    expect(t.pending()).toBe(0);
  });

  it('asks both again on each try: what changed between tries is used', async () => {
    ledger.answers = [{ reject: new Error('the ledger is not ready') }];
    const t = make();
    t.record([uuidStep()]);
    await settle();
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([CLIENT_UUID]);
    ledger.held.set(CLIENT_UUID, held(CLIENT_UUID, 'OTHER-OID'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ledger.keyCalls).toEqual([OID, OID]);
    expect(ledger.getCalls).toEqual([CLIENT_UUID, CLIENT_UUID]);
    expect(ledger.calls.map((c) => c.orderKey)).toEqual([CLIENT_UUID, `kalshi:${OID}`]);
    ledger.answers = [];
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ledger.getCalls).toHaveLength(2);
  });

  it('is not asked again once the step is written', async () => {
    const t = make();
    t.record([uuidStep()]);
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ledger.keyCalls).toEqual([OID]);
    expect(ledger.getCalls).toEqual([CLIENT_UUID]);
  });
});

describe('writing in order', () => {
  it('writes the steps one at a time, the second only after the first has answered', async () => {
    const release = holdLedger();
    const t = make();
    t.record(steps(3));
    await settle();
    expect(ids()).toEqual([1]);
    expect(t.pending()).toBe(3);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(ledger.maxInFlight).toBe(1);
    expect(t.pending()).toBe(0);
  });

  it('keeps the order across separate record calls made while one is in flight', async () => {
    const release = holdLedger();
    const t = make();
    t.record([step(1)]);
    t.record([step(2)]);
    t.record([step(3), step(4)]);
    await settle();
    expect(ids()).toEqual([1]);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1, 2, 3, 4]);
    expect(ledger.maxInFlight).toBe(1);
  });

  it('says nothing for added, repeat and not-committed', async () => {
    ledger.answers = ['added', 'repeat', 'not-committed'];
    const t = make();
    t.record(steps(3));
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(lines).toEqual([]);
    expect(t.pending()).toBe(0);
  });

  it('says nothing for not-committed on a key improvedbroccoli did not make (kalshi:, an upper-case UUID, any other)', async () => {
    ledger.answers = ['not-committed', 'not-committed', 'not-committed'];
    const t = make();
    t.record([
      { orderKey: `kalshi:${OID}`, kind: 'accepted', atMs: 1001 },
      { orderKey: CLIENT_UUID.toUpperCase(), kind: 'accepted', atMs: 1002 },
      { orderKey: 'not-a-uuid', kind: 'accepted', atMs: 1003 },
    ]);
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(lines).toEqual([]);
  });

  it('says its line for not-committed on a lower-case UUID key (it cannot happen: improvedbroccoli commits before it sends), and goes on', async () => {
    ledger.answers = ['not-committed', 'added'];
    const t = make();
    t.record([step(1, { orderKey: CLIENT_UUID }), step(2)]);
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(lines).toEqual([MISSING]);
    expect(t.pending()).toBe(0);
  });

  it('says that line at most once a minute', async () => {
    ledger.answers = ['not-committed', 'not-committed', 'not-committed', 'not-committed'];
    const t = make();
    t.record([step(1, { orderKey: CLIENT_UUID }), step(2, { orderKey: CLIENT_UUID })]);
    await settle();
    expect(lines).toEqual([MISSING]);
    clock += 59_999;
    t.record([step(3, { orderKey: CLIENT_UUID })]);
    await settle();
    expect(lines).toEqual([MISSING]);
    clock += 1;
    t.record([step(4, { orderKey: CLIENT_UUID })]);
    await settle();
    expect(ids()).toEqual([1, 2, 3, 4]);
    expect(lines).toEqual([MISSING, MISSING]);
  });

  it('does not say that line for added or repeat on a UUID key', async () => {
    ledger.answers = ['added', 'repeat'];
    const t = make();
    t.record([step(1, { orderKey: CLIENT_UUID }), step(2, { orderKey: CLIENT_UUID })]);
    await settle();
    expect(lines).toEqual([]);
  });

  it('says its exact line for after-end and for other-order-id, and goes on', async () => {
    ledger.answers = ['after-end', 'other-order-id', 'added'];
    const t = make();
    t.record(steps(3));
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(lines).toEqual([AFTER_END, OTHER_ID]);
    expect(t.pending()).toBe(0);
  });

  const AMENDED = { kind: 'amended', yesPrice: 600_000, count: 10_000, maxCost: 1, maxFee: 1, localDate: '2026-11-17' } as const;

  it('says no line for an amended step answered after-end (it still counts, KaDesk\'s decision 28), and the next step goes on', async () => {
    ledger.answers = ['after-end', 'added'];
    const t = make();
    t.record([step(1, AMENDED), step(2)]);
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(ledger.calls[0]?.kind).toBe('amended');
    expect(lines).toEqual([]);
    expect(t.pending()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says its line for any other kind answered after-end, and none for the amended step between them', async () => {
    ledger.answers = ['after-end', 'after-end', 'after-end'];
    const t = make();
    t.record([step(1), step(2, AMENDED), step(3, { kind: 'refused', orderId: undefined, code: 'some_code' })]);
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(lines).toEqual([AFTER_END, AFTER_END]);
    expect(t.pending()).toBe(0);
  });

  it('still says the other-order-id line for an amended step', async () => {
    ledger.answers = ['other-order-id'];
    const t = make();
    t.record([step(1, AMENDED)]);
    await settle();
    expect(lines).toEqual([OTHER_ID]);
  });
});

describe('a refusal for good', () => {
  it('drops the step with its line and the next goes on, with no wait', async () => {
    ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added'];
    const t = make();
    t.record(steps(2));
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(lines).toEqual([DROPPED]);
    expect(t.pending()).toBe(0);
  });

  for (const message of PERMANENT_MESSAGES) {
    it(`drops the step for "${message}", with its line, and the next goes on with no wait`, async () => {
      ledger.answers = [{ reject: new Error(message) }, 'added'];
      const t = make();
      t.record(steps(2));
      await settle();
      expect(ids()).toEqual([1, 2]);
      expect(lines).toEqual([DROPPED]);
      expect(t.pending()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it(`drops the step for "${message}" thrown synchronously`, async () => {
      ledger.answers = [{ throws: new Error(message) }, 'added'];
      const t = make();
      t.record(steps(2));
      await settle();
      expect(ids()).toEqual([1, 2]);
      expect(lines).toEqual([DROPPED]);
    });

    it(`does not drop the step for "${message}" with more text, or as a non-Error`, async () => {
      ledger.answers = [{ reject: new Error(`${message}.`) }, { reject: message }];
      const t = make();
      t.record(steps(1));
      await settle();
      expect(lines).toEqual([RETRY]);
      expect(t.pending()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ids()).toEqual([1, 1]);
      expect(t.pending()).toBe(1);
      expect(lines).not.toContain(DROPPED);
    });
  }

  it('drops the step when addOrderStep throws that error synchronously', async () => {
    ledger.answers = [{ throws: new Error(UNREADABLE) }, 'added'];
    const t = make();
    t.record(steps(2));
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(lines).toEqual([DROPPED]);
  });

  it('does not treat a non-Error carrying that text as a refusal for good', async () => {
    ledger.answers = [{ reject: UNREADABLE }, 'added'];
    const t = make();
    t.record(steps(1));
    await settle();
    expect(ids()).toEqual([1]);
    expect(lines).toEqual([RETRY]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 1]);
    expect(t.pending()).toBe(0);
  });

  it('does not treat a plain object carrying that message as a refusal for good', async () => {
    ledger.answers = [{ reject: { message: UNREADABLE } }, 'added'];
    const t = make();
    t.record(steps(1));
    await settle();
    expect(ids()).toEqual([1]);
    expect(lines).toEqual([RETRY]);
    expect(t.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 1]);
    expect(t.pending()).toBe(0);
    expect(lines).not.toContain(DROPPED);
  });

  it('says its lines for each of two answers within a minute: the dropped line, after-end and other-order-id are not limited', async () => {
    ledger.answers = [{ reject: new Error(UNREADABLE) }, { reject: new Error(UNREADABLE) }, 'after-end', 'after-end', 'other-order-id', 'other-order-id'];
    const t = make();
    t.record(steps(6));
    await settle();
    expect(ids()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(lines).toEqual([DROPPED, DROPPED, AFTER_END, AFTER_END, OTHER_ID, OTHER_ID]);
  });

  it('does not treat an error with a longer message as a refusal for good', async () => {
    ledger.answers = [{ reject: new Error(`${UNREADABLE}!`) }];
    const t = make();
    t.record(steps(1));
    await settle();
    expect(lines).toEqual([RETRY]);
    expect(t.pending()).toBe(1);
  });
});

describe('a refusal for now', () => {
  const NOW_ERRORS: [string, unknown][] = [
    ['the ledger is not ready', new Error('the ledger is not ready')],
    ['the ledger is unavailable', new Error('the ledger is unavailable')],
    ['a step could not be written', new Error('an order step could not be written')],
    ['a string', 'boom'],
    ['undefined', undefined],
    ['a plain object', { message: 'the ledger is not ready' }],
  ];

  for (const [name, err] of NOW_ERRORS) {
    it(`keeps the step first and tries it again after 1 s when ${name}`, async () => {
      ledger.answers = [{ reject: err }];
      const t = make();
      t.record(steps(2));
      await settle();
      expect(ids()).toEqual([1]);
      expect(t.pending()).toBe(2);
      expect(lines).toEqual([RETRY]);
      await vi.advanceTimersByTimeAsync(999);
      expect(ids()).toEqual([1]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ids()).toEqual([1, 1, 2]);
      expect(ledger.calls[1]).toBe(ledger.calls[0]);
      expect(t.pending()).toBe(0);
    });
  }

  it('counts a throwing addOrderStep as a rejection', async () => {
    ledger.answers = [{ throws: new Error('the ledger is not ready') }, { throws: 'boom' }];
    const t = make();
    t.record(steps(2));
    await settle();
    expect(ids()).toEqual([1]);
    expect(lines).toEqual([RETRY]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(ids()).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual([1, 1, 1, 2]);
    expect(t.pending()).toBe(0);
  });

  it('doubles the wait: 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s at most', async () => {
    ledger.answers = Array.from({ length: 8 }, () => ({ reject: new Error('the ledger is not ready') }));
    const t = make();
    t.record(steps(2));
    await settle();
    let calls = 1;
    for (const wait of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(ledger.calls.length).toBe(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls++;
      expect(ledger.calls.length).toBe(calls);
    }
    // the eighth call is the last refusal; one more wait (30 s) and the step gets through, then the second
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ids()).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 2]);
    expect(t.pending()).toBe(0);
  });

  it('skips no step while the first waits, however many are queued behind it', async () => {
    ledger.answers = [{ reject: new Error('the ledger is not ready') }];
    const t = make();
    t.record(steps(3));
    await settle();
    t.record([step(4)]);
    await vi.advanceTimersByTimeAsync(500);
    expect(ids()).toEqual([1]);
    expect(t.pending()).toBe(4);
    await vi.advanceTimersByTimeAsync(500);
    expect(ids()).toEqual([1, 1, 2, 3, 4]);
  });

  it('resets the wait to 1 s after a success', async () => {
    ledger.answers = [
      { reject: new Error('x') },
      { reject: new Error('x') },
      { reject: new Error('x') }, // 1 s, 2 s, then 4 s next
      'added', // step 1 written after waits of 1 s, 2 s, 4 s
      { reject: new Error('x') }, // step 2 refused: the wait must be 1 s again
    ];
    const t = make();
    t.record(steps(2));
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(4000);
    expect(ids()).toEqual([1, 1, 1, 1, 2]);
    expect(t.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(ids()).toEqual([1, 1, 1, 1, 2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual([1, 1, 1, 1, 2, 2]);
    expect(t.pending()).toBe(0);
  });

  it('keeps the wait growing after a rejection for good (only a success resets it)', async () => {
    ledger.answers = [{ reject: new Error('x') }, { reject: new Error(UNREADABLE) }, { reject: new Error('x') }];
    const t = make();
    t.record(steps(2));
    await settle();
    await vi.advanceTimersByTimeAsync(1000); // step 1 refused for good, dropped; step 2 refused for now (wait 2 s)
    expect(ids()).toEqual([1, 1, 2]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(ids()).toEqual([1, 1, 2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual([1, 1, 2, 2]);
  });

  it('honours custom retryBaseMs and retryMaxMs', async () => {
    ledger.answers = Array.from({ length: 4 }, () => ({ reject: new Error('x') }));
    const t = make({ retryBaseMs: 10, retryMaxMs: 25 });
    t.record(steps(1));
    await settle();
    for (const wait of [10, 20, 25]) {
      const before = ledger.calls.length;
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(ledger.calls.length).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(ledger.calls.length).toBe(before + 1);
    }
    expect(t.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(25);
    expect(t.pending()).toBe(0);
  });

  it('does not start a second call while waiting, even if record is called again', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = make();
    t.record([step(1)]);
    await settle();
    t.record([step(2)]);
    await settle();
    expect(ids()).toEqual([1]);
  });
});

describe('the retry line', () => {
  it('is said at most once a minute', async () => {
    ledger.answers = Array.from({ length: 12 }, () => ({ reject: new Error('x') }));
    const t = make();
    t.record(steps(1));
    await settle();
    expect(lines).toEqual([RETRY]);
    // refusals at clock +0 (said), then more refusals with the clock still inside the minute
    clock += 59_999;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ledger.calls.length).toBe(3);
    expect(lines).toEqual([RETRY]);
    clock += 1; // exactly a minute after the first line
    await vi.advanceTimersByTimeAsync(4000);
    expect(ledger.calls.length).toBe(4);
    expect(lines).toEqual([RETRY, RETRY]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(lines).toEqual([RETRY, RETRY]);
  });

  it('is said again when the clock has gone backwards', async () => {
    ledger.answers = [{ reject: new Error('x') }, { reject: new Error('x') }];
    const t = make();
    t.record(steps(1));
    await settle();
    clock -= 5000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(lines).toEqual([RETRY, RETRY]);
  });
});

describe('the bound', () => {
  it('holds at most maxQueue steps and drops the newest with the piling line', async () => {
    const release = holdLedger();
    const t = make({ maxQueue: 3 });
    t.record(steps(5));
    await settle();
    expect(t.pending()).toBe(3);
    expect(lines).toEqual([PILING]);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(t.pending()).toBe(0);
  });

  it('says nothing when the queue is exactly full', async () => {
    const release = holdLedger();
    const t = make({ maxQueue: 3 });
    t.record(steps(3));
    await settle();
    expect(t.pending()).toBe(3);
    expect(lines).toEqual([]);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
  });

  it('counts the step in flight and the steps waiting for a retry', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = make({ maxQueue: 2 });
    t.record(steps(1));
    await settle();
    t.record([step(2), step(3)]);
    expect(t.pending()).toBe(2);
    expect(lines).toEqual([RETRY, PILING]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 1, 2]);
  });

  it('says the piling line at most once a minute, across record calls', async () => {
    const release = holdLedger();
    const t = make({ maxQueue: 1 });
    t.record(steps(3));
    t.record(steps(2));
    expect(lines).toEqual([PILING]);
    clock += 59_999;
    t.record(steps(1));
    expect(lines).toEqual([PILING]);
    clock += 1;
    t.record(steps(1));
    expect(lines).toEqual([PILING, PILING]);
    expect(t.pending()).toBe(1);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1]);
  });

  it('takes steps again once room is made, in order, after dropping', async () => {
    const release = holdLedger();
    const t = make({ maxQueue: 2 });
    t.record([step(1), step(2), step(3)]);
    ledger.hold = undefined;
    release();
    await settle();
    t.record([step(4)]);
    await settle();
    expect(ids()).toEqual([1, 2, 4]);
  });
});

describe('record', () => {
  it('is ignored after stop', async () => {
    const t = make();
    t.stop();
    t.record(steps(2));
    t.onPrivate({ kind: 'order', order: update() });
    await settle();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([]);
  });

  it('with no steps does nothing', async () => {
    const t = make();
    t.record([]);
    await settle();
    expect(ledger.addOrderStep).not.toHaveBeenCalled();
  });
});

describe('stop', () => {
  it('says the count of steps not yet sent, leaving out the one in flight, and writes nothing more', async () => {
    const release = holdLedger();
    const t = make();
    t.record(steps(3));
    await settle();
    t.stop();
    expect(lines).toEqual(['ledger: 2 order updates not yet recorded at shutdown']);
    expect(t.pending()).toBe(0);
    ledger.hold = undefined;
    release();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ids()).toEqual([1]);
    expect(lines).toEqual(['ledger: 2 order updates not yet recorded at shutdown']);
  });

  it('says nothing when the only step is the one in flight', async () => {
    const release = holdLedger();
    const t = make();
    t.record(steps(1));
    await settle();
    t.stop();
    expect(lines).toEqual([]);
    expect(t.pending()).toBe(0);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1]);
    expect(lines).toEqual([]);
  });

  it('leaves out the step whose orderKeyFor is in flight, too', async () => {
    let release!: () => void;
    ledger.keyHold = new Promise<void>((res) => (release = res));
    const t = make();
    t.record([{ orderKey: `kalshi:${OID}`, kind: 'executed', atMs: 1001, orderId: OID }, step(2), step(3)]);
    await settle();
    t.stop();
    expect(lines).toEqual(['ledger: 2 order updates not yet recorded at shutdown']);
    ledger.keyHold = undefined;
    release();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ids()).toEqual([1]);
  });

  it('counts every step when none is in flight (the first waits for a retry)', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = make();
    t.record(steps(3));
    await settle();
    t.stop();
    expect(lines).toEqual([RETRY, 'ledger: 3 order updates not yet recorded at shutdown']);
  });

  it('says nothing when no step waits', async () => {
    const t = make();
    t.record(steps(2));
    await settle();
    t.stop();
    expect(lines).toEqual([]);
  });

  it('says nothing when nothing was ever recorded', () => {
    const t = make();
    t.stop();
    expect(lines).toEqual([]);
  });

  it('clears the retry timer: no call after stop', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = make();
    t.record(steps(2));
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    t.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(lines).toEqual([RETRY, 'ledger: 2 order updates not yet recorded at shutdown']);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ids()).toEqual([1]);
  });

  it('does nothing when an answer arrives after stop: no retry, no line, no next step', async () => {
    const release = holdLedger();
    ledger.answers = [{ reject: new Error('the ledger is not ready') }];
    const t = make();
    t.record(steps(2));
    await settle();
    t.stop();
    lines.length = 0;
    release();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ids()).toEqual([1]);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does nothing when a fault in handling an answer comes after stop: no retry timer, no next step', async () => {
    let t!: OrderTracker;
    let armed = true;
    ledger.answers = [{ reject: new Error('the ledger is not ready') }];
    t = make({
      now: () => {
        if (armed) {
          armed = false;
          t.stop(); // the fault comes with a stop, while the refusal is being handled
          throw new Error('clock failed');
        }
        return clock;
      },
    });
    t.record(steps(2));
    await settle();
    expect(lines).toEqual(['ledger: 2 order updates not yet recorded at shutdown']);
    expect(vi.getTimerCount()).toBe(0);
    expect(t.pending()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ids()).toEqual([1]);
    expect(lines).toEqual(['ledger: 2 order updates not yet recorded at shutdown']);
  });

  it('does nothing when a success or a refusal for good arrives after stop', async () => {
    for (const answer of ['added', { reject: new Error(UNREADABLE) }, 'other-order-id'] as Answer[]) {
      lines.length = 0;
      ledger.calls.length = 0;
      const release = holdLedger();
      ledger.answers = [answer];
      const t = make();
      t.record(steps(3));
      await settle();
      t.stop();
      lines.length = 0;
      ledger.hold = undefined;
      release();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(ids()).toEqual([1]);
      expect(lines).toEqual([]);
      expect(t.pending()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('does nothing when a success arriving after stop was an after-end', async () => {
    const release = holdLedger();
    ledger.answers = ['after-end'];
    const t = make();
    t.record(steps(2));
    await settle();
    t.stop();
    lines.length = 0;
    release();
    await settle();
    expect(lines).toEqual([]);
    expect(ids()).toEqual([1]);
  });

  it('twice is harmless and says its line once', async () => {
    const release = holdLedger();
    const t = make();
    t.record(steps(2));
    await settle();
    t.stop();
    expect(() => t.stop()).not.toThrow();
    expect(lines).toEqual(['ledger: 1 order updates not yet recorded at shutdown']);
    ledger.hold = undefined;
    release();
    await settle();
    expect(ids()).toEqual([1]);
  });
});

describe('a throwing log', () => {
  it('never escapes, and the tracker goes on', async () => {
    const log = vi.fn(() => {
      throw new Error('log failed');
    });
    ledger.answers = ['after-end', { reject: new Error(UNREADABLE) }, { reject: new Error('x') }, 'other-order-id'];
    const t = make({ log, maxQueue: 4 });
    expect(() => t.record(steps(6))).not.toThrow();
    await settle();
    // step 1 after-end, step 2 dropped, step 3 refused for now (wait 1 s)
    expect(ids()).toEqual([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 2, 3, 3, 4]);
    expect(t.pending()).toBe(0);
    expect(log).toHaveBeenCalled();
    expect(() => t.stop()).not.toThrow();
  });

  it('does not stop stop from clearing and counting', async () => {
    const log = vi.fn(() => {
      throw new Error('log failed');
    });
    ledger.answers = [{ reject: new Error('x') }];
    const t = make({ log });
    t.record(steps(2));
    await settle();
    expect(() => t.stop()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(t.pending()).toBe(0);
  });
});

describe('the lines', () => {
  it('carry no order ID, key or ticker, nor any count but the number of steps at shutdown', async () => {
    ledger.answers = [
      'after-end',
      { reject: new Error(`${KEY} ${OID} ${TICKER}`) },
      'other-order-id',
      { reject: new Error(UNREADABLE) },
    ];
    const t = make({ maxQueue: 3 });
    t.onPrivate({ kind: 'order', order: update({ status: 'canceled', ticker: TICKER }) });
    t.record([step(1, { orderKey: KEY, orderId: OID, code: TICKER }), step(2), step(3), step(4), step(5)]);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    t.stop();
    expect(t.pending()).toBe(0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(KEY);
      expect(line).not.toContain(OID);
      expect(line).not.toContain(TICKER);
      expect(line).not.toContain(CLIENT_UUID);
    }
    for (const line of lines) expect(line).not.toMatch(/\d/);
    expect(lines).toContain(AFTER_END);
    expect(lines).toContain(OTHER_ID);
    expect(lines).toContain(DROPPED);
    expect(lines).toContain(PILING);
    expect(lines).toContain(RETRY);
  });
});

describe('holds', () => {
  it('is true for a key while one of its steps waits (in flight, behind the first, or for a retry), false for another key', async () => {
    const release = holdLedger();
    const t = make();
    t.record([step(1), step(2), step(2, { orderKey: `${KEY}-1`, kind: 'canceled' })]);
    await settle();
    expect(t.holds(`${KEY}-1`)).toBe(true);
    expect(t.holds(`${KEY}-2`)).toBe(true);
    expect(t.holds(`${KEY}-3`)).toBe(false);
    expect(t.holds('')).toBe(false);
    ledger.hold = undefined;
    release();
    await settle();
  });

  it('is false for a key once its last step is written, step by step', async () => {
    const release = holdLedger();
    const t = make();
    t.record([step(1), step(2, { orderKey: `${KEY}-1` }), step(3)]);
    await settle();
    ledger.hold = undefined;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(ids()).toEqual([1, 2, 3]);
    expect(t.holds(`${KEY}-1`)).toBe(false);
    expect(t.holds(`${KEY}-3`)).toBe(false);
  });

  it('stays true while the step waits for a retry, then false once written', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = make();
    t.record(steps(1));
    await settle();
    expect(t.holds(`${KEY}-1`)).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(t.holds(`${KEY}-1`)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.holds(`${KEY}-1`)).toBe(false);
  });

  it('is false once the step is dropped for good', async () => {
    ledger.answers = [{ reject: new Error(UNREADABLE) }];
    const t = make();
    t.record(steps(1));
    expect(t.holds(`${KEY}-1`)).toBe(true);
    await settle();
    expect(t.holds(`${KEY}-1`)).toBe(false);
  });

  it('is false once the step got not-committed, after-end or other-order-id', async () => {
    ledger.answers = ['not-committed', 'after-end', 'other-order-id'];
    const t = make();
    t.record(steps(3));
    await settle();
    for (const n of [1, 2, 3]) expect(t.holds(`${KEY}-${n}`)).toBe(false);
  });

  it('is false for a step dropped for piling, and for every step after stop', async () => {
    const release = holdLedger();
    const t = make({ maxQueue: 1 });
    t.record(steps(2));
    await settle();
    expect(t.holds(`${KEY}-1`)).toBe(true);
    expect(t.holds(`${KEY}-2`)).toBe(false);
    t.stop();
    expect(t.holds(`${KEY}-1`)).toBe(false);
    ledger.hold = undefined;
    release();
    await settle();
  });

  it('is false for everything when nothing was recorded', () => {
    expect(make().holds(`${KEY}-1`)).toBe(false);
  });
});

describe('a fault while handling an answer', () => {
  it('keeps the first step and tries it again after the wait, with no line', async () => {
    let boom = true;
    ledger.answers = [{ reject: new Error('x') }];
    const t = make({
      now: () => {
        if (boom) throw new Error('clock failed');
        return clock;
      },
    });
    t.record(steps(2));
    await settle();
    expect(ids()).toEqual([1]);
    expect(t.pending()).toBe(2);
    expect(t.holds(`${KEY}-1`)).toBe(true);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    boom = false;
    await vi.advanceTimersByTimeAsync(999);
    expect(ids()).toEqual([1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual([1, 1, 2]);
    expect(t.pending()).toBe(0);
  });

  it('doubles the wait when the fault comes again', async () => {
    ledger.answers = [{ reject: new Error('x') }, { reject: new Error('x') }];
    const t = make({
      now: () => {
        throw new Error('clock failed');
      },
    });
    t.record(steps(2));
    await settle();
    await vi.advanceTimersByTimeAsync(999);
    expect(ids()).toEqual([1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(ids()).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual([1, 1, 1, 2]);
    expect(t.pending()).toBe(0);
  });

  it('does not write a step again that was written when the fault came after it', async () => {
    let boom = true;
    ledger.answers = ['not-committed'];
    const t = make({
      now: () => {
        if (boom) throw new Error('clock failed');
        return clock;
      },
    });
    t.record([step(1, { orderKey: CLIENT_UUID }), step(2)]);
    await settle();
    expect(ids()).toEqual([1]);
    expect(t.pending()).toBe(1);
    boom = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 2]);
    expect(t.pending()).toBe(0);
  });

  it('is not stuck: a later record call after the retry goes through in order', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = make({
      now: (() => {
        let first = true;
        return () => {
          if (first) {
            first = false;
            throw new Error('clock failed');
          }
          return clock;
        };
      })(),
    });
    t.record([step(1)]);
    await settle();
    t.record([step(2)]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 1, 2]);
    expect(t.pending()).toBe(0);
  });
});

describe('the once-a-minute lines are limited each on its own', () => {
  it('says each of the five lines once in a minute, and each again after it', async () => {
    const t = make({ maxQueue: 2 });
    const round = async (): Promise<void> => {
      ledger.answers = [{ reject: new Error('x') }, 'not-committed'];
      t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
      t.onPrivate(null as unknown as PrivateEvent);
      t.record([step(1, { orderKey: CLIENT_UUID })]);
      await settle(); // the retry line
      t.record([step(2), step(3)]); // the piling line
      await vi.advanceTimersByTimeAsync(1000); // the missing line
    };
    await round();
    expect(lines).toEqual([UNKNOWN_STATUS, UNREADABLE_UPDATE, RETRY, PILING, MISSING]);
    expect(t.pending()).toBe(0);
    clock += 59_999;
    await round();
    expect(lines.length).toBe(5);
    expect(t.pending()).toBe(0);
    clock += 1;
    await round();
    expect(lines).toEqual([UNKNOWN_STATUS, UNREADABLE_UPDATE, RETRY, PILING, MISSING, UNKNOWN_STATUS, UNREADABLE_UPDATE, RETRY, PILING, MISSING]);
  });

  it('does not let one line use up another\'s turn', async () => {
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    clock += 30_000;
    t.onPrivate(null as unknown as PrivateEvent);
    clock += 30_000; // a minute since the unknown-status line, half a minute since the other
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
    t.onPrivate(null as unknown as PrivateEvent);
    expect(lines).toEqual([UNKNOWN_STATUS, UNREADABLE_UPDATE, UNKNOWN_STATUS]);
  });
});

describe('the new lines', () => {
  it('carry no order ID, key, ticker or digit', async () => {
    ledger.answers = ['not-committed'];
    const t = make();
    t.onPrivate({ kind: 'order', order: update({ status: 'unknown', ticker: TICKER }) });
    t.onPrivate(null as unknown as PrivateEvent);
    t.record([step(1, { orderKey: CLIENT_UUID, orderId: OID, code: TICKER })]);
    await settle();
    expect(lines).toEqual([UNKNOWN_STATUS, UNREADABLE_UPDATE, MISSING]);
    for (const line of lines) {
      for (const secret of [KEY, OID, TICKER, CLIENT_UUID]) expect(line).not.toContain(secret);
      expect(line).not.toMatch(/\d/);
    }
  });
});

describe('defaults', () => {
  it('uses Date.now when no clock is given, and a 1 s first wait', async () => {
    ledger.answers = [{ reject: new Error('x') }];
    const t = new OrderTracker({ ledger, log: (l) => lines.push(l) });
    vi.setSystemTime(7_777);
    t.onPrivate({ kind: 'order', order: update() });
    await settle();
    expect(ledger.calls[0]!.atMs).toBe(7_777);
    await vi.advanceTimersByTimeAsync(999);
    expect(ledger.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.calls.length).toBe(2);
  });

  it('holds 10,000 steps by default and drops the newest past that', async () => {
    const release = holdLedger();
    const t = new OrderTracker({ ledger, log: (l) => lines.push(l), now: () => clock });
    t.record(steps(10_001));
    expect(t.pending()).toBe(10_000);
    expect(lines).toEqual([PILING]);
    t.stop();
    expect(lines[1]).toBe('ledger: 9999 order updates not yet recorded at shutdown');
    ledger.hold = undefined;
    release();
    await settle();
  });
});

describe('onNotCommitted', () => {
  it('is called once with the step as queued when the answer is not-committed and the step names an order ID', async () => {
    ledger.answers = ['not-committed'];
    const seen: OrderStepInput[] = [];
    const t = make({ onNotCommitted: (s) => void seen.push(s) });
    const queued = step(1);
    t.record([queued]);
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(queued);
    expect(seen[0]).toEqual({ orderKey: `${KEY}-1`, kind: 'accepted', atMs: 1001, orderId: `${OID}-1` });
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(1);
    expect(ledger.calls).toHaveLength(1);
  });

  it('is called for each such step, in order, and the later steps are still written', async () => {
    ledger.answers = ['not-committed', 'not-committed', 'not-committed'];
    const seen: string[] = [];
    const t = make({ onNotCommitted: (s) => void seen.push(s.orderId ?? 'none') });
    t.record(steps(3));
    await settle();
    expect(seen).toEqual([`${OID}-1`, `${OID}-2`, `${OID}-3`]);
    expect(ids()).toEqual([1, 2, 3]);
  });

  it('is not called when the step has no order ID', async () => {
    ledger.answers = ['not-committed', 'not-committed'];
    const onNotCommitted = vi.fn();
    const t = make({ onNotCommitted });
    t.record([step(1, { orderId: undefined }), { orderKey: CLIENT_UUID, kind: 'accepted', atMs: 1002 }]);
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(onNotCommitted).not.toHaveBeenCalled();
  });

  it.each(['added', 'repeat', 'after-end', 'other-order-id'] as const)('is not called for %s', async (answer) => {
    ledger.answers = [answer];
    const onNotCommitted = vi.fn();
    const t = make({ onNotCommitted });
    t.record([step(1)]);
    await settle();
    expect(ids()).toEqual([1]);
    expect(onNotCommitted).not.toHaveBeenCalled();
  });

  it('is not called for a write that failed, whether it is dropped for good or kept to be tried again', async () => {
    ledger.answers = [{ reject: new Error('an order could not be read') }, { reject: new Error('x') }, 'added'];
    const onNotCommitted = vi.fn();
    const t = make({ onNotCommitted });
    t.record([step(1), step(2)]);
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(onNotCommitted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 2, 2]);
    expect(onNotCommitted).not.toHaveBeenCalled();
  });

  it('is called once for a step that failed first and got not-committed on the retry', async () => {
    ledger.answers = [{ reject: new Error('x') }, 'not-committed'];
    const onNotCommitted = vi.fn();
    const t = make({ onNotCommitted });
    t.record([step(1)]);
    await settle();
    expect(onNotCommitted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids()).toEqual([1, 1]);
    expect(onNotCommitted).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0);
  });

  it('a throwing one does not stop the tracker: the step is done, the next is written, and the line for a UUID key still comes', async () => {
    ledger.answers = ['not-committed', 'not-committed', 'added'];
    const onNotCommitted = vi.fn(() => {
      throw new Error('callback failed');
    });
    const t = make({ onNotCommitted });
    t.record([step(1, { orderKey: CLIENT_UUID }), step(2), step(3)]);
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(onNotCommitted).toHaveBeenCalledTimes(2);
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([MISSING]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ids()).toEqual([1, 2, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still says the line for a UUID key, and says nothing for another key, when it is called', async () => {
    ledger.answers = ['not-committed', 'not-committed'];
    const onNotCommitted = vi.fn();
    const t = make({ onNotCommitted });
    t.record([step(1, { orderKey: CLIENT_UUID }), step(2, { orderKey: `kalshi:${OID}` })]);
    await settle();
    expect(onNotCommitted).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([MISSING]);
  });

  it('is told of the step as queued, not as matched to a key: a kalshi: step the ledger answers for under its UUID key', async () => {
    ledger.keys.set(OID, CLIENT_UUID);
    ledger.answers = ['not-committed'];
    const seen: OrderStepInput[] = [];
    const t = make({ onNotCommitted: (s) => void seen.push(s) });
    const queued: OrderStepInput = { orderKey: `kalshi:${OID}`, kind: 'accepted', atMs: 1001, orderId: OID };
    t.record([queued]);
    await settle();
    expect(ledger.calls[0]!.orderKey).toBe(CLIENT_UUID);
    expect(seen).toEqual([queued]);
  });

  it('with no onNotCommitted given, not-committed with an order ID throws nothing and goes on', async () => {
    ledger.answers = ['not-committed', 'added'];
    const t = make();
    t.record([step(1), step(2)]);
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(t.pending()).toBe(0);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is called for an order update that came in through onPrivate and was not committed', async () => {
    ledger.answers = ['not-committed'];
    const seen: OrderStepInput[] = [];
    const t = make({ onNotCommitted: (s) => void seen.push(s) });
    t.onPrivate({ kind: 'order', order: update() });
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.orderId).toBe(OID);
  });
});

describe('onDropped', () => {
  /** The log's lines and the calls of `onDropped`, in one list, to pin the order. */
  function withEvents(over: Partial<OrderTrackerOptions> = {}): { t: OrderTracker; events: string[]; onDropped: ReturnType<typeof vi.fn> } {
    const events: string[] = [];
    const onDropped = vi.fn(() => void events.push('dropped'));
    const t = make({ log: (l) => events.push(`line: ${l}`), onDropped, ...over });
    return { t, events, onDropped };
  }

  describe('a step refused for good', () => {
    it.each(PERMANENT_MESSAGES)('is told once, after the dropped line, for "%s"', async (message) => {
      ledger.answers = [{ reject: new Error(message) }];
      const { t, events, onDropped } = withEvents();
      t.record([step(1)]);
      await settle();
      expect(events).toEqual([`line: ${DROPPED}`, 'dropped']);
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(onDropped).toHaveBeenCalledWith();
      expect(t.pending()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(ids()).toEqual([1]);
    });

    it('is told when the step has already left the line, and before the next step is sent', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added'];
      const pendingAtCall: number[] = [];
      const callsAtCall: number[] = [];
      const t = make({
        onDropped: () => {
          pendingAtCall.push(t.pending());
          callsAtCall.push(ledger.calls.length);
        },
      });
      t.record([step(1), step(2)]);
      await settle();
      expect(pendingAtCall).toEqual([1]);
      expect(callsAtCall).toEqual([1]);
      expect(ids()).toEqual([1, 2]);
    });

    it('is told once for each step dropped, in order, with the later steps still written', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added', { reject: new Error('a request could not be read') }, 'added'];
      const { t, events, onDropped } = withEvents();
      t.record(steps(4));
      await settle();
      expect(ids()).toEqual([1, 2, 3, 4]);
      expect(onDropped).toHaveBeenCalledTimes(2);
      expect(events).toEqual([`line: ${DROPPED}`, 'dropped', `line: ${DROPPED}`, 'dropped']);
    });

    it('is told for each of several steps dropped one after another', async () => {
      ledger.answers = PERMANENT_MESSAGES.map((m) => ({ reject: new Error(m) }));
      const { t, onDropped } = withEvents();
      t.record(steps(5));
      await settle();
      expect(onDropped).toHaveBeenCalledTimes(5);
      expect(t.pending()).toBe(0);
      expect(ids()).toEqual([1, 2, 3, 4, 5]);
    });

    it('is told for an order update that came in through onPrivate and was refused for good', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }];
      const { t, events } = withEvents();
      t.onPrivate({ kind: 'order', order: update() });
      await settle();
      expect(events).toEqual([`line: ${DROPPED}`, 'dropped']);
    });

    it('is told once for a step that failed first for another reason and was then refused for good', async () => {
      ledger.answers = [{ reject: new Error('x') }, { reject: new Error(UNREADABLE) }];
      const { t, events, onDropped } = withEvents();
      t.record([step(1)]);
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(events).toEqual([`line: ${RETRY}`, `line: ${DROPPED}`, 'dropped']);
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('a full line', () => {
    it('is told once, after the piling line, when a step is dropped', async () => {
      const release = holdLedger();
      const { t, events, onDropped } = withEvents({ maxQueue: 3 });
      t.record(steps(4));
      await settle();
      expect(events).toEqual([`line: ${PILING}`, 'dropped']);
      expect(onDropped).toHaveBeenCalledTimes(1);
      ledger.hold = undefined;
      release();
      await settle();
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(ids()).toEqual([1, 2, 3]);
    });

    it('is told once for one record call with many steps over the bound', async () => {
      const release = holdLedger();
      const { t, onDropped } = withEvents({ maxQueue: 2 });
      t.record(steps(50));
      await settle();
      expect(t.pending()).toBe(2);
      expect(onDropped).toHaveBeenCalledTimes(1);
      ledger.hold = undefined;
      release();
      await settle();
      expect(onDropped).toHaveBeenCalledTimes(1);
    });

    it('is told once per record call that overflows: two calls, twice, even when the piling line is limited', async () => {
      const release = holdLedger();
      const { t, events, onDropped } = withEvents({ maxQueue: 2 });
      t.record(steps(5));
      t.record(steps(5));
      expect(events).toEqual([`line: ${PILING}`, 'dropped', 'dropped']);
      expect(onDropped).toHaveBeenCalledTimes(2);
      t.record(steps(1));
      expect(onDropped).toHaveBeenCalledTimes(3);
      await settle();
      ledger.hold = undefined;
      release();
      await settle();
      expect(onDropped).toHaveBeenCalledTimes(3);
    });

    it('is told with the line already at its bound', async () => {
      const release = holdLedger();
      const pendingAtCall: number[] = [];
      const t = make({ maxQueue: 3, onDropped: () => void pendingAtCall.push(t.pending()) });
      t.record(steps(4));
      expect(pendingAtCall).toEqual([3]);
      await settle();
      ledger.hold = undefined;
      release();
      await settle();
      expect(pendingAtCall).toEqual([3]);
    });

    it('is not told when the line is exactly full, nor for a call with no steps', async () => {
      const release = holdLedger();
      const { t, onDropped } = withEvents({ maxQueue: 3 });
      t.record(steps(3));
      t.record([]);
      await settle();
      expect(t.pending()).toBe(3);
      expect(onDropped).not.toHaveBeenCalled();
      ledger.hold = undefined;
      release();
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('is told when a step finds the line full of steps waiting for a retry', async () => {
      ledger.answers = [{ reject: new Error('x') }];
      const { t, onDropped } = withEvents({ maxQueue: 2 });
      t.record(steps(1));
      await settle();
      t.record([step(2)]);
      expect(onDropped).not.toHaveBeenCalled();
      t.record([step(3)]);
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(t.pending()).toBe(2);
    });

    it('is not told for a record call after stop, whatever the line held', async () => {
      const release = holdLedger();
      const { t, onDropped } = withEvents({ maxQueue: 1 });
      t.record(steps(1));
      await settle();
      t.stop();
      t.record(steps(5));
      expect(onDropped).not.toHaveBeenCalled();
      ledger.hold = undefined;
      release();
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('is told once for an overflow and once for a refusal for good in the same run, each when it happens', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }];
      const release = holdLedger();
      const { t, events, onDropped } = withEvents({ maxQueue: 1 });
      t.record(steps(2)); // step 2 piles
      expect(events).toEqual([`line: ${PILING}`, 'dropped']);
      await settle();
      ledger.hold = undefined;
      release();
      await settle();
      expect(events).toEqual([`line: ${PILING}`, 'dropped', `line: ${DROPPED}`, 'dropped']);
      expect(onDropped).toHaveBeenCalledTimes(2);
    });
  });

  describe('not told', () => {
    it('for a failure that is tried again, whatever the error', async () => {
      ledger.answers = [
        { reject: new Error('x') },
        { reject: 'an order could not be read' }, // not an Error: it has no message, so it is retried
        { reject: new Error('an order could not be read ') }, // not exactly a refusal phrase
        'added',
      ];
      const onDropped = vi.fn();
      const t = make({ onDropped });
      t.record([step(1)]);
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(onDropped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(onDropped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4000);
      expect(ids()).toEqual([1, 1, 1, 1]);
      expect(onDropped).not.toHaveBeenCalled();
      expect(t.pending()).toBe(0);
    });

    it.each(['added', 'repeat', 'after-end', 'other-order-id'] as const)('for the answer %s', async (answer) => {
      ledger.answers = [answer];
      const { t, onDropped } = withEvents();
      t.record([step(1)]);
      await settle();
      expect(ids()).toEqual([1]);
      expect(onDropped).not.toHaveBeenCalled();
    });

    it.each([
      ['a step that names an order ID', {}],
      ['a step that names none', { orderId: undefined }],
      ['a step keyed like improvedbroccoli', { orderKey: CLIENT_UUID }],
    ] as const)('for not-committed, %s', async (_name, over) => {
      ledger.answers = ['not-committed'];
      const { t, onDropped } = withEvents({ onNotCommitted: vi.fn() });
      t.record([step(1, over)]);
      await settle();
      expect(ids()).toEqual([1]);
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('for not-committed when onNotCommitted throws', async () => {
      ledger.answers = ['not-committed'];
      const { t, onDropped } = withEvents({
        onNotCommitted: () => {
          throw new Error('callback failed');
        },
      });
      t.record([step(1)]);
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('for the steps dropped at stop, the one in flight included', async () => {
      const release = holdLedger();
      const { t, events, onDropped } = withEvents();
      t.record(steps(4));
      await settle();
      t.stop();
      expect(events).toEqual(['line: ledger: 3 order updates not yet recorded at shutdown']);
      ledger.hold = undefined;
      release();
      await settle();
      expect(ids()).toEqual([1]);
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('for the steps dropped at stop while the first waits for a retry', async () => {
      ledger.answers = [{ reject: new Error('x') }];
      const { t, onDropped } = withEvents();
      t.record(steps(3));
      await settle();
      t.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ids()).toEqual([1]);
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('for a refusal for good that arrives after stop', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }];
      const release = holdLedger();
      const { t, onDropped } = withEvents();
      t.record([step(1)]);
      await settle();
      t.stop();
      release();
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('for stop twice, or with nothing held', () => {
      const { t, onDropped } = withEvents();
      t.stop();
      t.stop();
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('for an order update with an unknown status, or an event that is not an order', async () => {
      const { t, onDropped } = withEvents();
      t.onPrivate({ kind: 'order', order: update({ status: 'unknown' }) });
      t.onPrivate({ kind: 'state', state: 'live' } as unknown as PrivateEvent);
      await settle();
      expect(onDropped).not.toHaveBeenCalled();
    });
  });

  describe('a throwing onDropped', () => {
    it('does not stop the tracker after a refusal for good: the next step is still written, and nothing is retried', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added', 'added'];
      const onDropped = vi.fn(() => {
        throw new Error('callback failed');
      });
      const t = make({ onDropped });
      t.record(steps(3));
      await settle();
      expect(ids()).toEqual([1, 2, 3]);
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(t.pending()).toBe(0);
      expect(lines).toEqual([DROPPED]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ids()).toEqual([1, 2, 3]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is told for each refusal even when every call throws', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, { reject: new Error(UNREADABLE) }, 'added'];
      const onDropped = vi.fn(() => {
        throw new Error('callback failed');
      });
      const t = make({ onDropped });
      t.record(steps(3));
      await settle();
      expect(onDropped).toHaveBeenCalledTimes(2);
      expect(ids()).toEqual([1, 2, 3]);
    });

    it('does not stop record on a full line: it still breaks after one drop, keeps the line, and writes it', async () => {
      const release = holdLedger();
      const onDropped = vi.fn(() => {
        throw new Error('callback failed');
      });
      const t = make({ maxQueue: 3, onDropped });
      expect(() => t.record(steps(10))).not.toThrow();
      expect(onDropped).toHaveBeenCalledTimes(1);
      expect(t.pending()).toBe(3);
      expect(lines).toEqual([PILING]);
      await settle();
      ledger.hold = undefined;
      release();
      await settle();
      expect(ids()).toEqual([1, 2, 3]);
      expect(onDropped).toHaveBeenCalledTimes(1);
      t.record([step(4)]);
      await settle();
      expect(ids()).toEqual([1, 2, 3, 4]);
    });

    it('does not escape from onPrivate', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added'];
      const t = make({
        onDropped: () => {
          throw new Error('callback failed');
        },
      });
      expect(() => t.onPrivate({ kind: 'order', order: update() })).not.toThrow();
      await settle();
      t.onPrivate({ kind: 'order', order: update({ orderId: `${OID}-2`, clientOrderId: '' }) });
      await settle();
      expect(ledger.calls).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not stop the tracker when what it throws is not an Error', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added'];
      const t = make({
        onDropped: () => {
          throw 'not an error';
        },
      });
      t.record(steps(2));
      await settle();
      expect(ids()).toEqual([1, 2]);
    });
  });

  describe('with no onDropped given', () => {
    it('a refusal for good drops the step, says its line, and goes on', async () => {
      ledger.answers = [{ reject: new Error(UNREADABLE) }, 'added'];
      const t = make();
      expect(() => t.record(steps(2))).not.toThrow();
      await settle();
      expect(ids()).toEqual([1, 2]);
      expect(lines).toEqual([DROPPED]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a full line drops the newest, says its line, and goes on', async () => {
      const release = holdLedger();
      const t = make({ maxQueue: 2 });
      expect(() => t.record(steps(5))).not.toThrow();
      expect(t.pending()).toBe(2);
      expect(lines).toEqual([PILING]);
      await settle();
      ledger.hold = undefined;
      release();
      await settle();
      expect(ids()).toEqual([1, 2]);
    });
  });
});
