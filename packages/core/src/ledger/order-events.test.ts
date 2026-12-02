/**
 * The committed orders (step 7a; KaDesk's decision 24 points 2 and 3), tested through the real ledger store: commit (committed / repeat / key taken),
 * input checks, steps, an order's state, the open orders, the day's cost, the latest local date, an order's rows, and the append-only
 * `order_events` table. Synthetic data only.
 */
import { constants, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LedgerStore } from './ledger-store';
import type { OrderCommitInput, OrderStepInput, OrderStepKind } from './types';

const BAD = 'an order could not be read';
const TAKEN = 'the order key is taken by another order';
const NOT_AWAITING = 'the order is not awaiting a resend';
const DATED_BEFORE = 'the order is dated before the latest day committed';

/** 15:00 UTC on a local date: every sample order's `atMs` falls on its own `localDate`. */
function atOn(date: string): number {
  return Date.parse(`${date}T15:00:00Z`);
}
const T0 = atOn('2026-11-18');

/**
 * The ledger file each test starts from (decision 48). Making a new ledger's schema costs about 25 ms here (its transaction is synced to
 * disk, FULL), and nearly every one of the 681 tests opens a new ledger. So the store's own open makes one new ledger once, in
 * `beforeAll`, and closes it; the first {@link open} of each test copies that file, unchanged by any test, into the test's own new folder
 * and opens the copy. Each test still starts from an empty ledger file of its own, as the store makes it, and a later open in the same
 * test (a reopen) opens the same file again. The folders are made and removed once for the file, not once per test.
 */
let root: string | undefined;
let template: string | undefined;
let current: string | undefined;
let copied = false;
let made = 0;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'improvedbroccoli-order-events-'));
  template = path.join(root, 'template', 'ledger.db');
  LedgerStore.open(template, 'production').close();
});
afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  root = undefined;
  template = undefined;
});
beforeEach(() => {
  if (root === undefined) throw new Error('the temp folder is not made');
  made += 1;
  current = path.join(root, `t${made}`);
  copied = false;
});
afterEach(() => {
  current = undefined;
});
const tmp = {
  file(...parts: string[]): string {
    if (current === undefined) throw new Error('the temp folder is only there while a test runs');
    return path.join(current, ...parts);
  },
};
const opened: LedgerStore[] = [];

function open(): LedgerStore {
  const file = tmp.file('sub', 'ledger.db');
  if (!copied) {
    if (template === undefined) throw new Error('the template ledger is not made');
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(template, file, constants.COPYFILE_EXCL);
    copied = true;
  }
  const store = LedgerStore.open(file, 'production');
  opened.push(store);
  return store;
}

afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function rawRows(): number {
  const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM order_events').get() as { n: number | bigint }).n as number;
  } finally {
    db.close();
  }
}

const KEY = '11111111-2222-3333-4444-555555555555';
const KEY2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const KEY3 = '00000000-0000-4000-8000-000000000003';

function order(over: Partial<OrderCommitInput> = {}): OrderCommitInput {
  return {
    orderKey: KEY,
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker: 'KXTEST-1',
    eventTicker: 'KXTEST',
    bookSide: 'bid',
    yesPrice: 5000,
    count: 100,
    immediateClose: false,
    maxCost: 500_000,
    maxFee: 7_000,
    localDate: '2026-11-18',
    atMs: atOn(over.localDate ?? '2026-11-18'),
    ...over,
  };
}

/** The committed facts of `order()`, without the commit time (`getOrder` names it `committedAtMs`). */
function facts(): Omit<OrderCommitInput, 'atMs'> {
  const { atMs: _atMs, ...rest } = order();
  return rest;
}

function step(kind: OrderStepKind, over: Partial<OrderStepInput> = {}): OrderStepInput {
  return { orderKey: KEY, kind, atMs: 1_800_000_001_000, ...over };
}

describe('commitOrder', () => {
  it('commits an order, and a repeat with the same facts writes nothing and counts once', () => {
    const store = open();
    expect(store.commitOrder(order())).toBe('committed');
    expect(rawRows()).toBe(1);
    expect(store.commitOrder(order())).toBe('repeat');
    expect(rawRows()).toBe(1);
    expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
    expect(store.orderSteps(KEY)).toHaveLength(1);
    expect(store.getOrder(KEY)).toMatchObject({ orderKey: KEY, state: 'committed', committedAtMs: T0, stateAtMs: T0 });
  });

  it('returns every committed fact through getOrder', () => {
    const store = open();
    store.commitOrder(order({ subaccount: 7, bookSide: 'ask', immediateClose: true, yesPrice: 1234, count: 250 }));
    expect(store.getOrder(KEY)).toEqual({
      orderKey: KEY,
      source: 'improvedbroccoli',
      subaccount: 7,
      ticker: 'KXTEST-1',
      eventTicker: 'KXTEST',
      bookSide: 'ask',
      yesPrice: 1234,
      count: 250,
      immediateClose: true,
      maxCost: 500_000,
      maxFee: 7_000,
      localDate: '2026-11-18',
      committedAtMs: T0,
      state: 'committed',
      stateAtMs: T0,
      countedCost: 500_000,
      countedFee: 7_000,
      largestPaid: 8766,
      largestCount: 250,
    });
  });

  it.each<[string, Partial<OrderCommitInput>]>([
    ['subaccount', { subaccount: 1 }],
    ['ticker', { ticker: 'KXTEST-2' }],
    ['eventTicker', { eventTicker: 'KXOTHER' }],
    ['bookSide', { bookSide: 'ask' }],
    ['yesPrice', { yesPrice: 5001 }],
    ['count', { count: 101 }],
    ['immediateClose', { immediateClose: true }],
    ['maxCost', { maxCost: 500_001 }],
    ['maxFee', { maxFee: 7_001 }],
    ['localDate', { localDate: '2026-11-19' }],
  ])('the same key with another %s throws and writes nothing', (_name, over) => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.commitOrder(order(over))).toThrow(new Error(TAKEN));
    expect(rawRows()).toBe(1);
    expect(store.getOrder(KEY)).toMatchObject(facts());
  });

  it('atMs differing is still a repeat; source differing is not', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.commitOrder(order({ atMs: T0 + 3_600_000 }))).toBe('repeat');
    expect(() => store.commitOrder(order({ source: 'kalshi' }))).toThrow(new Error(TAKEN));
    expect(rawRows()).toBe(1);
    expect(store.getOrder(KEY)?.committedAtMs).toBe(T0);
    expect(store.getOrder(KEY)?.source).toBe('improvedbroccoli');
  });

  it('a kalshi-sourced order repeats with its own source', () => {
    const store = open();
    store.commitOrder(order({ orderKey: 'kalshi:ord-1', source: 'kalshi' }));
    expect(store.commitOrder(order({ orderKey: 'kalshi:ord-1', source: 'kalshi' }))).toBe('repeat');
    expect(rawRows()).toBe(1);
  });

  it('keeps two orders with different keys apart', () => {
    const store = open();
    expect(store.commitOrder(order())).toBe('committed');
    expect(store.commitOrder(order({ orderKey: KEY2 }))).toBe('committed');
    expect(rawRows()).toBe(2);
    expect(store.dayCost('2026-11-18', 0)).toBe(1_014_000);
  });
});

describe('commit validation', () => {
  const long = (n: number): string => 'x'.repeat(n);
  const cases: Array<[string, unknown]> = [
    ['key: upper-case UUID', { orderKey: KEY2.toUpperCase() }],
    ['key: UUID with a missing group', { orderKey: '11111111-2222-3333-4444' }],
    ['key: UUID with a non-hex digit', { orderKey: '1111111g-2222-3333-4444-555555555555' }],
    ['key: UUID with a trailing character', { orderKey: `${KEY}0` }],
    ['key: UUID with a leading character', { orderKey: `x${KEY}` }],
    ['key: UUID with a short first group', { orderKey: '1111111-2222-3333-4444-555555555555' }],
    ['key: empty', { orderKey: '' }],
    ['key: a number', { orderKey: 5 }],
    ['key: missing', { orderKey: undefined }],
    ['key: kalshi: with nothing after it', { orderKey: 'kalshi:', source: 'kalshi' }],
    ['key: kalshi: with 201 characters', { orderKey: `kalshi:${long(201)}`, source: 'kalshi' }],
    ['key: kalshi: with a control character', { orderKey: 'kalshi:ab\ncd', source: 'kalshi' }],
    ['key: kalshi: with a leading character', { orderKey: 'xkalshi:abc', source: 'kalshi' }],
    ['key: not a UUID and not kalshi:', { orderKey: 'order-1', source: 'kalshi' }],
    ['source: a improvedbroccoli order with a kalshi: key', { orderKey: 'kalshi:abc', source: 'improvedbroccoli' }],
    ['source: unknown', { source: 'other' }],
    ['source: missing', { source: undefined }],
    ['subaccount: -1', { subaccount: -1 }],
    ['subaccount: 64', { subaccount: 64 }],
    ['subaccount: 1.5', { subaccount: 1.5 }],
    ['subaccount: a string', { subaccount: '1' }],
    ['subaccount: NaN', { subaccount: Number.NaN }],
    ['ticker: empty', { ticker: '' }],
    ['ticker: 201 characters', { ticker: long(201) }],
    ['ticker: a control character', { ticker: 'KX\tTEST' }],
    ['ticker: a newline', { ticker: 'KX\nTEST' }],
    ['ticker: not a string', { ticker: 5 }],
    ['event: empty', { eventTicker: '' }],
    ['event: 201 characters', { eventTicker: long(201) }],
    ['event: a control character', { eventTicker: 'KX\u0000TEST' }],
    ['event: not a string', { eventTicker: null }],
    ['side: neither bid nor ask', { bookSide: 'yes' }],
    ['side: upper case', { bookSide: 'BID' }],
    ['price: 0', { yesPrice: 0 }],
    ['price: 10000', { yesPrice: 10_000 }],
    ['price: 50.5', { yesPrice: 50.5 }],
    ['price: a string', { yesPrice: '5000' }],
    ['count: 0', { count: 0 }],
    ['count: 1000001', { count: 1_000_001 }],
    ['count: 1.5', { count: 1.5 }],
    ['count: a string', { count: '100' }],
    ['immediateClose: 1', { immediateClose: 1 }],
    ['immediateClose: a string', { immediateClose: 'true' }],
    ['immediateClose: missing', { immediateClose: undefined }],
    ['maxCost: -1', { maxCost: -1 }],
    ['maxCost: -1 on an immediate close', { maxCost: -1, immediateClose: true }],
    ['maxCost: above 1e12', { maxCost: 1_000_000_000_001 }],
    ['maxCost: a fraction', { maxCost: 0.5 }],
    ['maxCost: Infinity', { maxCost: Number.POSITIVE_INFINITY }],
    ['maxCost: a string', { maxCost: '1' }],
    ['maxFee: -1', { maxFee: -1 }],
    ['maxFee: above 1e12', { maxFee: 1_000_000_000_001 }],
    ['maxFee: a fraction', { maxFee: 0.5 }],
    ['maxFee: not a safe integer', { maxFee: 2 ** 60 }],
    ['maxFee: a bigint', { maxFee: 1n }],
    ['date: February 30', { localDate: '2026-02-30' }],
    ['date: February 29 in a common year', { localDate: '2026-02-29' }],
    ['date: month 13', { localDate: '2026-13-01' }],
    ['date: month 0', { localDate: '2026-00-10' }],
    ['date: day 0', { localDate: '2026-11-00' }],
    ['date: day 32', { localDate: '2026-12-32' }],
    ['date: single digits', { localDate: '2026-1-1' }],
    ['date: slashes', { localDate: '2026/11/18' }],
    ['date: with a time', { localDate: '2026-11-18T00:00:00Z' }],
    ['date: not a string', { localDate: 20_261_118 }],
    ['atMs: -1', { atMs: -1, localDate: '1970-01-01' }],
    ['atMs: a fraction', { atMs: 1.5, localDate: '1970-01-01' }],
    ['atMs: above the safe integers', { atMs: Number.MAX_SAFE_INTEGER + 1, localDate: '9999-12-31' }],
    ['atMs: NaN', { atMs: Number.NaN }],
    ['atMs: a string', { atMs: String(T0) }],
    ['maxCost: 0 on an order that is not an immediate close', { maxCost: 0 }],
    ['maxCost: 0 and maxFee: 0 on an order that is not an immediate close', { maxCost: 0, maxFee: 0 }],
    ['date: more than a day after the time', { localDate: '2026-11-20', atMs: Date.parse('2026-11-18T23:59:59.999Z') }],
  ];

  it.each(cases)('refuses %s and writes nothing', (_name, over) => {
    const store = open();
    expect(() => store.commitOrder({ ...order(), ...(over as object) } as OrderCommitInput)).toThrow(new Error(BAD));
    expect(rawRows()).toBe(0);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'order'],
    ['an array', []],
  ])('refuses %s as the input', (_name, input) => {
    const store = open();
    expect(() => store.commitOrder(input as OrderCommitInput)).toThrow(new Error(BAD));
    expect(rawRows()).toBe(0);
  });

  it.each<[string, Partial<OrderCommitInput>]>([
    ['subaccount 0', { subaccount: 0 }],
    ['subaccount 63', { subaccount: 63 }],
    ['a 1-character ticker', { ticker: 'K' }],
    ['a 200-character ticker and event', { ticker: 'x'.repeat(200), eventTicker: 'y'.repeat(200) }],
    ['price 1', { yesPrice: 1 }],
    ['price 9999', { yesPrice: 9999 }],
    ['count 1', { count: 1 }],
    ['count 1,000,000', { count: 1_000_000 }],
    ['maxCost and maxFee 0 on an immediate close', { maxCost: 0, maxFee: 0, immediateClose: true }],
    ['maxCost 1 and maxFee 0 on an order that is not an immediate close', { maxCost: 1, maxFee: 0 }],
    ['maxCost and maxFee 1e12', { maxCost: 1_000_000_000_000, maxFee: 1_000_000_000_000 }],
    ['atMs 0 (dated 1970-01-01)', { atMs: 0, localDate: '1970-01-01' }],
    ['the last millisecond of 9999-12-31', { atMs: Date.parse('9999-12-31T23:59:59.999Z'), localDate: '9999-12-31' }],
    ['a leap day', { localDate: '2028-02-29' }],
    ['a kalshi order with a UUID key', { source: 'kalshi' }],
    ['a kalshi order with a kalshi: key of 200 characters', { source: 'kalshi', orderKey: `kalshi:${'k'.repeat(200)}` }],
    ['a kalshi order with a kalshi: key of 1 character', { source: 'kalshi', orderKey: 'kalshi:k' }],
  ])('accepts the bound: %s', (_name, over) => {
    const store = open();
    expect(store.commitOrder(order(over))).toBe('committed');
    const { atMs, ...rest } = over;
    expect(store.getOrder(over.orderKey ?? KEY)).toMatchObject(atMs === undefined ? rest : { ...rest, committedAtMs: atMs });
  });
});

describe('addOrderStep', () => {
  it('adds a step to a committed order', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(rawRows()).toBe(2);
  });

  it('answers not-committed for an unknown key and writes nothing', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('unknown', { orderKey: KEY2 }))).toBe('not-committed');
    expect(store.addOrderStep(step('accepted', { orderKey: 'kalshi:nope', orderId: 'K-1' }))).toBe('not-committed');
    expect(rawRows()).toBe(1);
    expect(store.getOrder(KEY2)).toBeUndefined();
  });

  it('a step equal to the latest row (kind, order ID, code) is a repeat, whatever its time', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('unknown'))).toBe('added');
    expect(store.addOrderStep(step('unknown', { atMs: 1_800_000_009_000 }))).toBe('repeat');
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1', code: 'abc' }))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1', code: 'abc' }))).toBe('repeat');
    expect(rawRows()).toBe(3);
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'unknown', 'accepted']);
  });

  it('the same kind with another code is added (an ending kind again is answered after-end)', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('refused', { code: 'a' }))).toBe('added');
    expect(store.addOrderStep(step('refused', { code: 'b' }))).toBe('after-end');
    expect(store.addOrderStep(step('refused', { code: 'b' }))).toBe('repeat');
    expect(store.orderSteps(KEY).map((e) => e.code)).toEqual([undefined, 'a', 'b']);
  });

  it('the same kind with another order ID is written, and answered other-order-id', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderId: 'K-2' }))).toBe('other-order-id');
    expect(store.orderSteps(KEY).map((e) => e.orderId)).toEqual([undefined, 'K-1', 'K-2']);
    expect(rawRows()).toBe(3);
  });

  it('a step equal to an older row but not the latest is added', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('unknown'));
    store.addOrderStep(step('cancel-asked'));
    expect(store.addOrderStep(step('unknown'))).toBe('added');
    expect(rawRows()).toBe(4);
  });

  it('an unknown outcome after an accepted row is a repeat, even with other rows between, and writes nothing (rule: Kalshi has accepted the order)', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('unknown'))).toBe('repeat');
    expect(store.addOrderStep(step('unknown', { atMs: 1_800_000_009_000, code: 'timeout' }))).toBe('repeat');
    expect(store.addOrderStep(step('cancel-asked'))).toBe('added');
    expect(store.addOrderStep(step('unknown'))).toBe('repeat'); // the accepted row is not the latest, and still counts
    expect(store.addOrderStep(step('unknown', { code: 'order_already_exists' }))).toBe('repeat');
    expect(rawRows()).toBe(3);
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'accepted', 'cancel-asked']);
    expect(store.getOrder(KEY)).toMatchObject({ state: 'cancel-asked', orderId: 'K-1' });
  });

  it('an unknown outcome after an accepted row is a repeat when the order has ended, too (not after-end)', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.addOrderStep(step('canceled'));
    expect(store.addOrderStep(step('unknown'))).toBe('repeat');
    expect(rawRows()).toBe(3);
  });

  it('an unknown outcome before any accepted row is written, and is still written when an accepted row belongs to another order', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    expect(store.addOrderStep(step('unknown'))).toBe('added');
    expect(store.addOrderStep(step('cancel-asked'))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-2' }))).toBe('added');
    expect(store.addOrderStep(step('unknown', { code: 'timeout' }))).toBe('added'); // KEY has no accepted row; KEY2's does not count
    expect(store.addOrderStep(step('unknown', { orderKey: KEY2 }))).toBe('repeat');
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'unknown', 'cancel-asked', 'unknown']);
    expect(store.orderSteps(KEY2).map((e) => e.kind)).toEqual(['committed', 'accepted']);
  });

  it('an unknown outcome after another kind of row that names an order ID (no accepted row) is written', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('cancel-asked', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('unknown', { code: 'timeout' }))).toBe('added');
    expect(rawRows()).toBe(3);
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'cancel-asked', 'unknown']);
  });

  it('an unknown outcome after an accepted row is refused as a step only for a bad input, never as a repeat first', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(() => store.addOrderStep(step('unknown', { code: 'Bad Code' }))).toThrow(new Error(BAD));
    expect(store.addOrderStep(step('unknown', { orderKey: KEY2 }))).toBe('not-committed');
    expect(rawRows()).toBe(2);
  });

  it('a step is not a repeat of the commit row', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('unknown'))).toBe('added');
  });

  it('steps of one order do not repeat against another order', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    expect(store.addOrderStep(step('unknown'))).toBe('added');
    expect(store.addOrderStep(step('unknown', { orderKey: KEY2 }))).toBe('added');
  });

  it('refuses accepted without an order ID, and refused without a code, writing nothing', () => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.addOrderStep(step('accepted'))).toThrow(new Error(BAD));
    expect(() => store.addOrderStep(step('accepted', { code: 'abc' }))).toThrow(new Error(BAD));
    expect(() => store.addOrderStep(step('refused'))).toThrow(new Error(BAD));
    expect(() => store.addOrderStep(step('refused', { orderId: 'K-1' }))).toThrow(new Error(BAD));
    expect(rawRows()).toBe(1);
  });

  it('refuses a refused step whose code is order_already_exists, writing nothing: the order rests from an earlier try and stays open (KaDesk\'s decision 26 point 4)', () => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.addOrderStep(step('refused', { code: 'order_already_exists' }))).toThrow(new Error(BAD));
    expect(() => store.addOrderStep(step('refused', { code: 'order_already_exists', orderId: 'K-1' }))).toThrow(new Error(BAD));
    expect(rawRows()).toBe(1);
    expect(store.getOrder(KEY)?.state).toBe('committed');
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
    expect(store.addOrderStep(step('unknown'))).toBe('added'); // the order still takes steps
    expect(store.getOrder(KEY)?.state).toBe('unknown');
    expect(rawRows()).toBe(2);
  });

  it('still accepts a refused step with any other code, even one that contains that name', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    expect(store.addOrderStep(step('refused', { code: 'order_already_exists_x' }))).toBe('added');
    expect(store.addOrderStep(step('refused', { orderKey: KEY2, code: 'insufficient_balance' }))).toBe('added');
    expect(store.getOrder(KEY)?.state).toBe('refused');
    expect(store.getOrder(KEY2)).toMatchObject({ state: 'refused', code: 'insufficient_balance' });
  });

  it('order_already_exists is refused only as the code of a refused step', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('unknown', { code: 'order_already_exists' }))).toBe('added');
  });

  it.each(['unknown', 'cancel-asked', 'canceled', 'executed'] as const)('%s needs neither an order ID nor a code', (kind) => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step(kind))).toBe('added');
  });

  const badSteps: Array<[string, Partial<Record<keyof OrderStepInput, unknown>>]> = [
    ['kind: unknown name', { kind: 'filled' }],
    ['kind: committed', { kind: 'committed' }],
    ['kind: upper case', { kind: 'ACCEPTED', orderId: 'K-1' }],
    ['kind: not a string', { kind: 5 }],
    ['kind: missing', { kind: undefined }],
    ['code: upper case', { kind: 'refused', code: 'Bad' }],
    ['code: a space', { kind: 'refused', code: 'a b' }],
    ['code: empty', { kind: 'refused', code: '' }],
    ['code: 65 characters', { kind: 'refused', code: 'a'.repeat(65) }],
    ['code: a dot', { kind: 'unknown', code: 'a.b' }],
    ['code: not a string', { kind: 'unknown', code: 5 }],
    ['order ID: empty', { kind: 'accepted', orderId: '' }],
    ['order ID: 201 characters', { kind: 'accepted', orderId: 'x'.repeat(201) }],
    ['order ID: a control character', { kind: 'accepted', orderId: 'K\n1' }],
    ['order ID: not a string', { kind: 'accepted', orderId: 7 }],
    ['key: not a key', { orderKey: 'order-1' }],
    ['key: upper-case UUID', { orderKey: KEY2.toUpperCase() }],
    ['atMs: -1', { atMs: -1 }],
    ['atMs: a fraction', { atMs: 0.5 }],
    ['atMs: a string', { atMs: '5' }],
  ];

  it.each(badSteps)('refuses %s and writes nothing', (_name, over) => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.addOrderStep({ ...step('unknown'), ...over } as OrderStepInput)).toThrow(new Error(BAD));
    expect(rawRows()).toBe(1);
  });

  it('a bad step for an unknown key throws before looking the key up', () => {
    const store = open();
    expect(() => store.addOrderStep(step('accepted', { orderKey: KEY2 }))).toThrow(new Error(BAD));
  });

  it('accepts the bounds of a code and an order ID', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('refused', { code: 'a'.repeat(64) }))).toBe('added');
    expect(store.addOrderStep(step('refused', { code: 'a_1-z' }))).toBe('after-end');
    expect(store.addOrderStep(step('accepted', { orderId: 'x'.repeat(200) }))).toBe('after-end');
    expect(store.addOrderStep(step('accepted', { orderId: 'y' }))).toBe('other-order-id');
    expect(rawRows()).toBe(5);
  });

  it('refuses a non-object input', () => {
    const store = open();
    expect(() => store.addOrderStep(null as unknown as OrderStepInput)).toThrow(new Error(BAD));
  });

  it('steps a kalshi-keyed order', () => {
    const store = open();
    store.commitOrder(order({ orderKey: 'kalshi:ord-9', source: 'kalshi' }));
    expect(store.addOrderStep(step('executed', { orderKey: 'kalshi:ord-9' }))).toBe('added');
    expect(store.getOrder('kalshi:ord-9')?.state).toBe('executed');
  });
});

describe('an order\'s state', () => {
  it('is its latest row, with the latest order ID any row named and the latest row\'s code', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.getOrder(KEY)).toMatchObject({ state: 'committed', stateAtMs: T0 });
    expect(store.getOrder(KEY)?.orderId).toBeUndefined();
    expect(store.getOrder(KEY)?.code).toBeUndefined();

    store.addOrderStep(step('unknown', { atMs: 1_800_000_000_100, code: 'timeout' }));
    expect(store.getOrder(KEY)).toMatchObject({ state: 'unknown', stateAtMs: 1_800_000_000_100, code: 'timeout' });
    expect(store.getOrder(KEY)?.orderId).toBeUndefined();

    store.addOrderStep(step('accepted', { atMs: 1_800_000_000_200, orderId: 'K-1' }));
    const accepted = store.getOrder(KEY);
    expect(accepted).toMatchObject({ state: 'accepted', stateAtMs: 1_800_000_000_200, orderId: 'K-1' });
    expect(accepted?.code).toBeUndefined();

    // a later row naming no order ID keeps the latest one named; the code is the latest row's alone
    store.addOrderStep(step('cancel-asked', { atMs: 1_800_000_000_300 }));
    const asked = store.getOrder(KEY);
    expect(asked).toMatchObject({ state: 'cancel-asked', stateAtMs: 1_800_000_000_300, orderId: 'K-1' });
    expect(asked?.code).toBeUndefined();

    store.addOrderStep(step('canceled', { atMs: 1_800_000_000_400, code: 'by_owner' }));
    expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', orderId: 'K-1', code: 'by_owner' });

    // the order has ended (KaDesk's decision 25): a later row doesn't change its state, time or code, but its newer order ID is the latest named
    store.addOrderStep(step('accepted', { atMs: 1_800_000_000_500, orderId: 'K-2', code: 'late' }));
    expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', stateAtMs: 1_800_000_000_400, code: 'by_owner', orderId: 'K-2' });
  });

  it('an order with no ending row has its latest row as its state, whatever kinds came before', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('unknown', { atMs: 1_800_000_000_100, code: 'timeout' }));
    store.addOrderStep(step('accepted', { atMs: 1_800_000_000_200, orderId: 'K-1' }));
    store.addOrderStep(step('cancel-asked', { atMs: 1_800_000_000_400 }));
    store.addOrderStep(step('accepted', { atMs: 1_800_000_000_500, orderId: 'K-1', code: 'again' }));
    expect(store.getOrder(KEY)).toMatchObject({ state: 'accepted', stateAtMs: 1_800_000_000_500, code: 'again', orderId: 'K-1' });
    expect(store.openOrders().map((o) => [o.orderKey, o.state])).toEqual([[KEY, 'accepted']]);
  });

  it.each(['refused', 'canceled', 'executed'] as const)(
    'after a %s row, a later accepted, unknown or cancel-asked row is written but the order stays ended',
    (kind) => {
      const store = open();
      store.commitOrder(order());
      store.commitOrder(order({ orderKey: KEY2 }));
      expect(store.addOrderStep(step(kind, { atMs: 1_800_000_000_100, code: 'end' }))).toBe('added');
      expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY2]);
      const ended = { state: kind, stateAtMs: 1_800_000_000_100, code: 'end' };
      expect(store.getOrder(KEY)).toMatchObject(ended);

      // the unknown outcome comes before any accepted row: after one, an unknown is a repeat and writes nothing
      expect(store.addOrderStep(step('unknown', { atMs: 1_800_000_000_200, code: 'u' }))).toBe('after-end');
      expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY2]);
      expect(store.getOrder(KEY)).toMatchObject(ended);

      expect(store.addOrderStep(step('accepted', { atMs: 1_800_000_000_300, orderId: 'K-1', code: 'a' }))).toBe('after-end');
      expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY2]);
      expect(store.getOrder(KEY)).toMatchObject(ended);

      expect(store.addOrderStep(step('cancel-asked', { atMs: 1_800_000_000_400 }))).toBe('after-end');
      expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY2]);
      expect(store.getOrder(KEY)).toMatchObject(ended);
      expect(store.getOrder(KEY)?.orderId).toBe('K-1');

      // every row is kept
      expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', kind, 'unknown', 'accepted', 'cancel-asked']);
      expect(rawRows()).toBe(6);
    },
  );

  it('with two ending rows, the state is the later one, with its time and code', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('canceled', { atMs: 1_800_000_000_100, code: 'first' }))).toBe('added');
    expect(store.addOrderStep(step('unknown', { atMs: 1_800_000_000_150 }))).toBe('after-end');
    expect(store.addOrderStep(step('executed', { atMs: 1_800_000_000_200, code: 'second' }))).toBe('after-end');
    expect(store.addOrderStep(step('accepted', { atMs: 1_800_000_000_300, orderId: 'K-1' }))).toBe('after-end');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'executed', stateAtMs: 1_800_000_000_200, code: 'second' });
    expect(store.openOrders()).toEqual([]);
  });

  it.each(['refused', 'canceled', 'executed'] as const)('the first %s row of an open order is added; a second ending row is after-end and becomes the state', (kind) => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { atMs: 1_800_000_000_050, orderId: 'K-1' }));
    expect(store.addOrderStep(step(kind, { atMs: 1_800_000_000_100, code: 'one' }))).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state: kind, stateAtMs: 1_800_000_000_100, code: 'one' });
    const second = kind === 'executed' ? 'canceled' : 'executed';
    expect(store.addOrderStep(step(second, { atMs: 1_800_000_000_200, code: 'two' }))).toBe('after-end');
    expect(store.getOrder(KEY)).toMatchObject({ state: second, stateAtMs: 1_800_000_000_200, code: 'two', orderId: 'K-1' });
    expect(store.openOrders()).toEqual([]);
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'accepted', kind, second]);
  });

  it.each(['refused', 'canceled', 'executed'] as const)(
    'after a %s row, a step naming a different order ID is other-order-id; the state stays the ending kind and the order ID is the later one',
    (kind) => {
      const store = open();
      store.commitOrder(order());
      store.addOrderStep(step('accepted', { atMs: 1_800_000_000_050, orderId: 'K-1' }));
      expect(store.addOrderStep(step(kind, { atMs: 1_800_000_000_100, code: 'end' }))).toBe('added');
      expect(store.addOrderStep(step('accepted', { atMs: 1_800_000_000_200, orderId: 'K-2', code: 'late' }))).toBe('other-order-id');
      expect(store.getOrder(KEY)).toMatchObject({ state: kind, stateAtMs: 1_800_000_000_100, code: 'end', orderId: 'K-2' });
      expect(store.openOrders()).toEqual([]);
      expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'accepted', kind, 'accepted']);
    },
  );

  it.each(['accepted', 'unknown'] as const)('after a canceled row then %s, openOrders and getOrder agree: not open, state canceled', (later) => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('canceled', { atMs: 1_800_000_000_100, code: 'c' }))).toBe('added');
    expect(store.addOrderStep(step(later, later === 'accepted' ? { atMs: 1_800_000_000_200, orderId: 'K-1' } : { atMs: 1_800_000_000_200 }))).toBe('after-end');
    expect(store.openOrders()).toEqual([]);
    expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', stateAtMs: 1_800_000_000_100, code: 'c' });
    expect(store.openOrders().some((o) => o.orderKey === KEY)).toBe(false);
  });

  it('an order that named no order ID has none, whatever another order named', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(store.getOrder(KEY)?.orderId).toBe('K-1');
    expect(store.getOrder(KEY2)).toBeDefined();
    expect(store.getOrder(KEY2)?.orderId).toBeUndefined();
    expect(store.getOrder(KEY2)).not.toHaveProperty('orderId');
  });

  it('keeps the committed facts whatever the steps', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.addOrderStep(step('executed'));
    expect(store.getOrder(KEY)).toMatchObject({ ...facts(), committedAtMs: T0, state: 'executed' });
  });

  it('openOrders lists orders whose latest row is committed, unknown, accepted or cancel-asked, oldest commit first', () => {
    const store = open();
    const keys = [KEY3, KEY, KEY2, 'kalshi:z-last', 'kalshi:a-first', '99999999-9999-4999-8999-999999999999'];
    keys.forEach((k, i) =>
      store.commitOrder(order({ orderKey: k, source: k.startsWith('kalshi:') ? 'kalshi' : 'improvedbroccoli', atMs: T0 - i })),
    );
    store.addOrderStep(step('unknown', { orderKey: KEY }));
    store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-2' }));
    store.addOrderStep(step('cancel-asked', { orderKey: 'kalshi:z-last' }));
    expect(store.openOrders().map((o) => [o.orderKey, o.state])).toEqual([
      [KEY3, 'committed'],
      [KEY, 'unknown'],
      [KEY2, 'accepted'],
      ['kalshi:z-last', 'cancel-asked'],
      ['kalshi:a-first', 'committed'],
      ['99999999-9999-4999-8999-999999999999', 'committed'],
    ]);
  });

  it.each(['refused', 'canceled', 'executed'] as const)('openOrders leaves out an order whose latest row is %s', (kind) => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    store.addOrderStep(step(kind, kind === 'refused' ? { code: 'no' } : {}));
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY2]);
    expect(store.getOrder(KEY)?.state).toBe(kind);
  });

  it('a step after an ending one does not make the order open again (KaDesk\'s decision 25)', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('canceled'));
    expect(store.openOrders()).toEqual([]);
    store.addOrderStep(step('unknown'));
    expect(store.openOrders()).toEqual([]);
    store.addOrderStep(step('executed'));
    expect(store.openOrders()).toEqual([]);
    store.addOrderStep(step('cancel-asked'));
    expect(store.openOrders()).toEqual([]);
    expect(store.getOrder(KEY)?.state).toBe('executed');
  });

  it('openOrders is empty with no orders', () => {
    const store = open();
    expect(store.openOrders()).toEqual([]);
  });

  it('getOrder is undefined for a well-formed key with no order', () => {
    const store = open();
    expect(store.getOrder(KEY)).toBeUndefined();
    expect(store.getOrder('kalshi:none')).toBeUndefined();
  });

  it('getOrder throws for a malformed key, never undefined', () => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.getOrder('not a key')).toThrow(new Error(BAD));
  });
});

describe('endedOrdersSince (step 14)', () => {
  const KEY4 = '99999999-9999-4999-8999-999999999999';
  const KEY5 = '88888888-8888-4888-8888-888888888888';
  const KEY6 = '77777777-7777-4777-8777-777777777777';
  const S = 1_800_000_000_000;

  /** Commits an order of the given key, then ends it with `kind` at `atMs` (a refused one carries a code, an accepted one an order ID). */
  function ended(store: LedgerStore, key: string, kind: 'executed' | 'canceled' | 'refused', atMs: number): void {
    store.commitOrder(order({ orderKey: key }));
    store.addOrderStep(step(kind, { orderKey: key, atMs, ...(kind === 'refused' ? { code: 'no' } : {}) }));
  }

  it('lists executed and canceled orders, with the order as getOrder gives it', () => {
    const store = open();
    store.commitOrder(order({ ticker: 'KXAAA-1' }));
    store.addOrderStep(step('accepted', { orderId: 'K-1', atMs: S }));
    store.addOrderStep(step('executed', { atMs: S + 500 }));
    ended(store, KEY2, 'canceled', S + 900);
    const got = store.endedOrdersSince(0, 100);
    expect(got.map((e) => [e.order.orderKey, e.order.state, e.order.stateAtMs])).toEqual([
      [KEY2, 'canceled', S + 900],
      [KEY, 'executed', S + 500],
    ]);
    expect(got[1]!.order).toEqual(store.getOrder(KEY));
    expect(got.map((e) => e.cancelAsked)).toEqual([false, false]);
    expect(got[1]!.order).toMatchObject({ ticker: 'KXAAA-1', orderId: 'K-1', source: 'improvedbroccoli', subaccount: 0 });
  });

  it('leaves out refused orders, orders still open (committed, unknown, accepted, cancel asked) and any open order', () => {
    const store = open();
    ended(store, KEY, 'executed', S + 1);
    ended(store, KEY2, 'refused', S + 2);
    store.commitOrder(order({ orderKey: KEY3 }));
    store.commitOrder(order({ orderKey: KEY4 }));
    store.addOrderStep(step('accepted', { orderKey: KEY4, orderId: 'K-4', atMs: S + 4 }));
    store.commitOrder(order({ orderKey: KEY5 }));
    store.addOrderStep(step('cancel-asked', { orderKey: KEY5, atMs: S + 5 }));
    store.commitOrder(order({ orderKey: KEY6 }));
    store.addOrderStep(step('unknown', { orderKey: KEY6, atMs: S + 6 }));
    expect(store.endedOrdersSince(0, 100).map((e) => e.order.orderKey)).toEqual([KEY]);
    expect(store.openOrders()).toHaveLength(4);
  });

  it('is empty with no orders', () => {
    expect(open().endedOrdersSince(0, 100)).toEqual([]);
  });

  it('takes an order whose end time is exactly sinceMs, and not one a millisecond before', () => {
    const store = open();
    ended(store, KEY, 'executed', S - 1);
    ended(store, KEY2, 'canceled', S);
    ended(store, KEY3, 'canceled', S + 1);
    expect(store.endedOrdersSince(S, 100).map((e) => e.order.orderKey)).toEqual([KEY3, KEY2]);
    expect(store.endedOrdersSince(S + 1, 100).map((e) => e.order.orderKey)).toEqual([KEY3]);
    expect(store.endedOrdersSince(S + 2, 100)).toEqual([]);
    expect(store.endedOrdersSince(0, 100)).toHaveLength(3);
  });

  it('goes by the end time, not the commit time or the commit order', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY, atMs: T0 }));
    store.commitOrder(order({ orderKey: KEY2, atMs: T0 + 1 }));
    store.commitOrder(order({ orderKey: KEY3, atMs: T0 + 2 }));
    store.addOrderStep(step('executed', { orderKey: KEY3, atMs: S + 10 }));
    store.addOrderStep(step('canceled', { orderKey: KEY, atMs: S + 30 }));
    store.addOrderStep(step('canceled', { orderKey: KEY2, atMs: S + 20 }));
    expect(store.endedOrdersSince(0, 100).map((e) => e.order.orderKey)).toEqual([KEY, KEY2, KEY3]);
  });

  it('comes newest end first, and orders a tie by key', () => {
    const store = open();
    ended(store, KEY2, 'executed', S + 5); // committed before KEY3, whose key sorts first
    ended(store, KEY3, 'executed', S + 5);
    ended(store, KEY, 'executed', S + 9);
    ended(store, KEY4, 'executed', S + 1);
    expect(store.endedOrdersSince(0, 100).map((e) => e.order.orderKey)).toEqual([KEY, KEY3, KEY2, KEY4]);
  });

  it('gives at most `limit`, the newest ones', () => {
    const store = open();
    ended(store, KEY, 'executed', S + 1);
    ended(store, KEY2, 'executed', S + 3);
    ended(store, KEY3, 'canceled', S + 2);
    expect(store.endedOrdersSince(0, 2).map((e) => e.order.orderKey)).toEqual([KEY2, KEY3]);
    expect(store.endedOrdersSince(0, 1).map((e) => e.order.orderKey)).toEqual([KEY2]);
    expect(store.endedOrdersSince(0, 3)).toHaveLength(3);
    expect(store.endedOrdersSince(0, 1000)).toHaveLength(3);
  });

  it('keeps the filter and the limit together: the limit counts only the orders since the time', () => {
    const store = open();
    ended(store, KEY, 'executed', S + 1);
    ended(store, KEY2, 'executed', S + 2);
    ended(store, KEY3, 'executed', S + 3);
    expect(store.endedOrdersSince(S + 2, 5).map((e) => e.order.orderKey)).toEqual([KEY3, KEY2]);
    expect(store.endedOrdersSince(S + 2, 1).map((e) => e.order.orderKey)).toEqual([KEY3]);
  });

  it('says whether a cancel was asked: a cancel-asked step before the cancel, for this order only', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY }));
    store.addOrderStep(step('accepted', { orderKey: KEY, orderId: 'K-1', atMs: S }));
    store.addOrderStep(step('cancel-asked', { orderKey: KEY, atMs: S + 1 }));
    store.addOrderStep(step('canceled', { orderKey: KEY, atMs: S + 2 }));
    ended(store, KEY2, 'canceled', S + 3); // cancelled from Kalshi's side: no cancel-asked
    ended(store, KEY3, 'executed', S + 4);
    store.commitOrder(order({ orderKey: KEY4 }));
    store.addOrderStep(step('cancel-asked', { orderKey: KEY4, atMs: S + 5 })); // another order's cancel, still open
    store.addOrderStep(step('cancel-asked', { orderKey: KEY5, atMs: S + 5 })); // no such order: nothing written
    expect(store.endedOrdersSince(0, 100).map((e) => [e.order.orderKey, e.order.state, e.cancelAsked])).toEqual([
      [KEY3, 'executed', false],
      [KEY2, 'canceled', false],
      [KEY, 'canceled', true],
    ]);
  });

  it('an order whose cancel was asked but filled first is executed, with cancelAsked true', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('cancel-asked', { atMs: S + 1 }));
    store.addOrderStep(step('executed', { atMs: S + 2 }));
    expect(store.endedOrdersSince(0, 100).map((e) => [e.order.state, e.cancelAsked])).toEqual([['executed', true]]);
  });

  it('a later row that does not end the order changes neither the state nor its time (KaDesk\'s decision 25)', () => {
    const store = open();
    ended(store, KEY, 'canceled', S + 10);
    store.addOrderStep(step('unknown', { atMs: S + 50 }));
    store.addOrderStep(step('cancel-asked', { atMs: S + 60 }));
    expect(store.endedOrdersSince(S + 11, 100)).toEqual([]);
    expect(store.endedOrdersSince(S + 10, 100).map((e) => [e.order.state, e.order.stateAtMs])).toEqual([['canceled', S + 10]]);
  });

  it('a cancel-asked row after the end still counts: a cancel that raced one on Kalshi side was asked', () => {
    const store = open();
    ended(store, KEY, 'canceled', S + 10);
    store.addOrderStep(step('cancel-asked', { atMs: S + 20 }));
    expect(store.endedOrdersSince(0, 100).map((e) => [e.order.state, e.cancelAsked])).toEqual([['canceled', true]]);
  });

  it('a later ending row replaces the first: a smaller-count canceled row moves the time, a later executed row the state', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('canceled', { atMs: S + 10, count: 500 }));
    expect(store.endedOrdersSince(S + 15, 100)).toEqual([]);
    expect(store.addOrderStep(step('canceled', { atMs: S + 20, count: 300 }))).toBe('after-end');
    expect(store.endedOrdersSince(S + 15, 100).map((e) => [e.order.state, e.order.stateAtMs])).toEqual([['canceled', S + 20]]);
    ended(store, KEY2, 'canceled', S + 10);
    store.addOrderStep(step('executed', { orderKey: KEY2, atMs: S + 30 }));
    expect(store.endedOrdersSince(0, 100).map((e) => [e.order.orderKey, e.order.state, e.order.stateAtMs])).toEqual([
      [KEY2, 'executed', S + 30],
      [KEY, 'canceled', S + 20],
    ]);
  });

  it('an executed order that a refused row follows is refused, and not listed', () => {
    const store = open();
    ended(store, KEY, 'executed', S + 10);
    store.addOrderStep(step('refused', { atMs: S + 20, code: 'no' }));
    expect(store.getOrder(KEY)?.state).toBe('refused');
    expect(store.endedOrdersSince(0, 100)).toEqual([]);
  });

  it.each([[-1], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY], ['5'], [null], [undefined]])('refuses sinceMs %j', (sinceMs) => {
    const store = open();
    ended(store, KEY, 'executed', S);
    expect(() => store.endedOrdersSince(sinceMs as never, 10)).toThrow(new Error('a request could not be read'));
  });

  it.each([[0], [-1], [1001], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], ['5'], [null], [undefined]])('refuses limit %j', (limit) => {
    const store = open();
    ended(store, KEY, 'executed', S);
    expect(() => store.endedOrdersSince(0, limit as never)).toThrow(new Error('a request could not be read'));
  });

  it('accepts a sinceMs of 0 and a limit of 1 or 1000', () => {
    const store = open();
    ended(store, KEY, 'executed', S);
    expect(store.endedOrdersSince(0, 1)).toHaveLength(1);
    expect(store.endedOrdersSince(0, 1000)).toHaveLength(1);
  });
});

describe('dayCost', () => {
  it('is 0 for a date with no orders', () => {
    const store = open();
    expect(store.dayCost('2026-11-18', 0)).toBe(0);
    store.commitOrder(order());
    expect(store.dayCost('2026-11-17', 0)).toBe(0);
  });

  it('adds maxCost and maxFee for each order committed for the date', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY, maxCost: 100_000, maxFee: 1_000 }));
    store.commitOrder(order({ orderKey: KEY2, maxCost: 200_000, maxFee: 2_000 }));
    expect(store.dayCost('2026-11-18', 0)).toBe(303_000);
  });

  it('counts the fee alone for an immediate close', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY, maxCost: 100_000, maxFee: 1_000 }));
    store.commitOrder(order({ orderKey: KEY2, maxCost: 999_999, maxFee: 2_000, immediateClose: true }));
    expect(store.dayCost('2026-11-18', 0)).toBe(103_000);
  });

  it('does not count other dates', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY, localDate: '2026-11-17', maxCost: 100, maxFee: 1 }));
    store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-18', maxCost: 200, maxFee: 2 }));
    store.commitOrder(order({ orderKey: KEY3, localDate: '2026-11-19', maxCost: 400, maxFee: 4 }));
    expect(store.dayCost('2026-11-17', 0)).toBe(101);
    expect(store.dayCost('2026-11-18', 0)).toBe(202);
    expect(store.dayCost('2026-11-19', 0)).toBe(404);
  });

  it('no step that gives nothing back changes it: a cancel with no count, a later refused or executed row (KaDesk\'s decision 58 point 2)', () => {
    const store = open();
    store.commitOrder(order({ maxCost: 100_000, maxFee: 1_000 }));
    for (const s of [step('unknown'), step('accepted', { orderId: 'K-1' }), step('cancel-asked'), step('canceled'), step('refused', { code: 'no' }), step('executed')]) {
      store.addOrderStep(s);
      expect(store.dayCost('2026-11-18', 0)).toBe(101_000);
    }
  });

  it('counts a repeated commit once', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order());
    store.commitOrder(order({ atMs: T0 + 5_000 }));
    expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
  });

  it('a refused commit with other facts changes nothing', () => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.commitOrder(order({ maxCost: 1 }))).toThrow(new Error(TAKEN));
    expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
  });

  it('stays exact for sums beyond 2^31 and with the largest values', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY, maxCost: 1_000_000_000_000, maxFee: 1_000_000_000_000 }));
    store.commitOrder(order({ orderKey: KEY2, maxCost: 1_000_000_000_000, maxFee: 1 }));
    expect(store.dayCost('2026-11-18', 0)).toBe(3_000_000_000_001);
  });

  it.each(['2026-02-30', '2026-13-01', '2026-1-1', '', 'today', '2026-11-18T00:00:00Z'])('throws for the bad date %j', (date) => {
    const store = open();
    expect(() => store.dayCost(date, 0)).toThrow(new Error(BAD));
  });

  it('throws for a date that is not a string', () => {
    const store = open();
    expect(() => store.dayCost(undefined as unknown as string, 0)).toThrow(new Error(BAD));
  });

  // KaDesk's decision 58 point 1 (the owner's choice, 2026-11-21): the day's cost counts the trading account's orders only.
  describe('the subaccount', () => {
    it('counts the given subaccount\'s orders only: 3 and 0 on the same day', () => {
      const store = open();
      store.commitOrder(order({ orderKey: KEY, subaccount: 0, maxCost: 100_000, maxFee: 1_000 }));
      store.commitOrder(order({ orderKey: KEY2, subaccount: 3, maxCost: 200_000, maxFee: 2_000 }));
      store.commitOrder(order({ orderKey: KEY3, subaccount: 3, maxCost: 400_000, maxFee: 4_000, immediateClose: true }));
      expect(store.dayCost('2026-11-18', 3)).toBe(202_000 + 4_000);
      expect(store.dayCost('2026-11-18', 0)).toBe(101_000);
      expect(store.dayCost('2026-11-18', 7)).toBe(0);
    });

    it('an amended row of a subaccount-3 order counts for 3 and not for 0', () => {
      const store = open();
      store.commitOrder(order({ orderKey: KEY, subaccount: 3, maxCost: 100_000, maxFee: 1_000 }));
      store.commitOrder(order({ orderKey: KEY2, subaccount: 0, maxCost: 10_000, maxFee: 100 }));
      store.addOrderStep({ orderKey: KEY, kind: 'amended', atMs: atOn('2026-11-19'), yesPrice: 6000, count: 150, maxCost: 300_000, maxFee: 3_000, localDate: '2026-11-19' });
      expect(store.dayCost('2026-11-18', 3)).toBe(101_000);
      expect(store.dayCost('2026-11-19', 3)).toBe(202_000);
      expect(store.dayCost('2026-11-18', 0)).toBe(10_100);
      expect(store.dayCost('2026-11-19', 0)).toBe(0);
    });

    it.each<[string, unknown]>([
      ['64', 64],
      ['-1', -1],
      ['1.5', 1.5],
      ['a string', '3'],
      ['undefined', undefined],
      ['NaN', Number.NaN],
      ['null', null],
    ])('throws for the bad subaccount %s', (_name, subaccount) => {
      const store = open();
      store.commitOrder(order());
      expect(() => store.dayCost('2026-11-18', subaccount as number)).toThrow(new Error(BAD));
    });

    it('takes the limits 0 and 63', () => {
      const store = open();
      store.commitOrder(order({ orderKey: KEY, subaccount: 63, maxCost: 100_000, maxFee: 1_000 }));
      expect(store.dayCost('2026-11-18', 63)).toBe(101_000);
      expect(store.dayCost('2026-11-18', 0)).toBe(0);
    });
  });
});

// KaDesk's decision 58 point 2 (the owner's choice, 2026-11-21): the day's cost counts what can still cost money. Every fill counts in full, and so
// does the full maximum of each order still resting or of unknown outcome; a refused order counts nothing, and a cancel Kalshi confirms
// gives back the part that didn't fill (its `count`: the contracts the cancel took off), the cost only, never the fee.
describe('dayCost: what can still cost money (KaDesk\'s decision 58 point 2)', () => {
  /** One contract: a cost of $0.65 and a fee of $0.03, so $0.68 in all. */
  const ONE: Partial<OrderCommitInput> = { count: 100, maxCost: 650_000, maxFee: 30_000 };
  /** Two contracts. */
  const TWO: Partial<OrderCommitInput> = { count: 200, maxCost: 1_300_000, maxFee: 60_000 };
  const DAY = '2026-11-18';

  function committed(over: Partial<OrderCommitInput> = ONE): LedgerStore {
    const store = open();
    store.commitOrder(order(over));
    return store;
  }

  function counts(): Array<number | null> {
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
    try {
      return (db.prepare("SELECT count FROM order_events WHERE kind = 'canceled' ORDER BY id").all() as Array<{ count: number | null }>).map((r) => r.count);
    } finally {
      db.close();
    }
  }

  it.each<[string, OrderStepInput[]]>([
    ['open (only committed)', []],
    ['accepted', [step('accepted', { orderId: 'K-1' })]],
    ['unknown', [step('unknown')]],
    ['cancel asked', [step('accepted', { orderId: 'K-1' }), step('cancel-asked')]],
    ['executed', [step('executed')]],
    ['executed, then a cancel with a count (after the end)', [step('executed'), step('canceled', { count: 100 })]],
  ])('an order that is %s counts in full: cost and fee', (_name, steps) => {
    const store = committed();
    for (const s of steps) store.addOrderStep(s);
    expect(store.dayCost(DAY, 0)).toBe(680_000);
  });

  it('a canceled order whose cancel took off all its contracts counts its fee alone', () => {
    const store = committed();
    expect(store.addOrderStep(step('canceled', { count: 100 }))).toBe('added');
    expect(store.dayCost(DAY, 0)).toBe(30_000);
  });

  it.each<[string, Partial<OrderStepInput>]>([
    ['no count', {}],
    ['a count of 0', { count: 0 }],
    ['a count above the order\'s largest', { count: 101 }],
    ['the largest count allowed, far above the order\'s', { count: 1_000_000 }],
  ])('a canceled order with %s gives nothing back', (_name, over) => {
    const store = committed();
    store.addOrderStep(step('canceled', over));
    expect(store.dayCost(DAY, 0)).toBe(680_000);
  });

  it('gives back the part of the cost that didn\'t fill, never the fee: two contracts, one taken off', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(650_000 + 60_000);
  });

  // A canceled row with a count is a repeat when the order already has a canceled row with a count at most as large (its give-back is as
  // large or larger, and the smallest wins), so a source can't add rows without bound; a smaller count is written.
  it.each<[string, number[], Array<'added' | 'after-end' | 'repeat'>, number[]]>([
    ['100 then 50', [100, 50], ['added', 'after-end'], [100, 50]],
    ['50 then 100', [50, 100], ['added', 'repeat'], [50]],
    ['100, 50 and 75', [100, 50, 75], ['added', 'after-end', 'repeat'], [100, 50]],
    ['100 then 150', [100, 150], ['added', 'repeat'], [100]],
    ['100 then 100', [100, 100], ['added', 'repeat'], [100]],
  ])('with canceled rows whose counts disagree (%s), the smallest give-back wins and a larger or equal count is a repeat', (_name, list, results, written) => {
    const store = committed(TWO);
    for (const [i, count] of list.entries()) expect(store.addOrderStep(step('canceled', { count }))).toBe(results[i]);
    expect(counts()).toEqual(written);
    expect(store.dayCost(DAY, 0)).toBe(written.includes(50) ? 975_000 + 60_000 : 650_000 + 60_000); // 50 taken off: 1,300,000 x 150 / 200; else 100
  });

  it('a count already seen more than one row back is still a repeat when it is at least the smallest', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 100 }));
    store.addOrderStep(step('canceled', { count: 50 }));
    store.addOrderStep(step('canceled'));
    expect(store.addOrderStep(step('canceled', { count: 120 }))).toBe('repeat');
    expect(store.addOrderStep(step('canceled', { count: 30 }))).toBe('after-end');
    expect(counts()).toEqual([100, 50, null, 30]);
  });

  it('a canceled row with a count and another order ID or code is written, not a repeat of the earlier row', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 100, orderId: 'K-1', code: 'a' }));
    expect(store.addOrderStep(step('canceled', { count: 100, orderId: 'K-1', code: 'a' }))).toBe('repeat');
    expect(store.addOrderStep(step('canceled', { count: 100, orderId: 'K-1', code: 'b' }))).toBe('after-end');
    expect(store.addOrderStep(step('canceled', { count: 100, orderId: 'K-2', code: 'a' }))).toBe('other-order-id');
    expect(store.addOrderStep(step('canceled', { count: 100, orderId: 'K-1' }))).toBe('other-order-id'); // K-2 is named by an earlier row
    expect(counts()).toEqual([100, 100, 100, 100]);
  });

  it('another order\'s canceled row is not this order\'s repeat', () => {
    const store = committed(TWO);
    store.commitOrder(order({ ...TWO, orderKey: KEY2 }));
    store.addOrderStep(step('canceled', { count: 50, orderKey: KEY2 }));
    expect(store.addOrderStep(step('canceled', { count: 100 }))).toBe('added');
    expect(counts()).toEqual([50, 100]);
  });

  it('a canceled row with no count beside one with a count still gives back that count', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 100 }));
    store.addOrderStep(step('canceled'));
    expect(counts()).toEqual([100, null]);
    expect(store.dayCost(DAY, 0)).toBe(650_000 + 60_000);
  });

  it('a canceled row repeated with the same count writes nothing; another count is written', () => {
    const store = committed(TWO);
    expect(store.addOrderStep(step('canceled', { count: 100 }))).toBe('added');
    expect(store.addOrderStep(step('canceled', { count: 100 }))).toBe('repeat');
    expect(counts()).toEqual([100]);
    expect(store.addOrderStep(step('canceled', { count: 50 }))).toBe('after-end');
    expect(counts()).toEqual([100, 50]);
    expect(store.addOrderStep(step('canceled'))).toBe('after-end');
    expect(store.addOrderStep(step('canceled'))).toBe('repeat');
    expect(counts()).toEqual([100, 50, null]);
  });

  it('a give-back above the order\'s largest count gives nothing back: 300 taken off an order of 200', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 300 }));
    expect(store.dayCost(DAY, 0)).toBe(1_360_000);
  });

  it('the smallest give-back wins even when another canceled row is out of range', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 300 }));
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(650_000 + 60_000);
  });

  it('rounds the cost counted up, never down: 1,000,001 for 300 with 100 taken off counts 666,668', () => {
    const store = committed({ count: 300, maxCost: 1_000_001, maxFee: 1_000 });
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(666_668 + 1_000); // 1,000,001 x 200 / 300 = 666,667.33
  });

  it('counts exactly at the largest values (the product stays an exact integer)', () => {
    const store = committed({ count: 1_000_000, maxCost: 1_000_000_000_000, maxFee: 1 });
    store.addOrderStep(step('canceled', { count: 1 }));
    expect(store.dayCost(DAY, 0)).toBe(999_999_000_000 + 1); // 10^12 x 999,999 / 10^6, and the fee of 1
  });

  it('a refused order counts nothing: neither cost nor fee', () => {
    const store = committed();
    store.addOrderStep(step('refused', { code: 'insufficient_balance' }));
    expect(store.dayCost(DAY, 0)).toBe(0);
  });

  it('an order whose first ending row is refused counts nothing even when a cancel with a count follows', () => {
    const store = committed();
    store.addOrderStep(step('refused', { code: 'no' }));
    store.addOrderStep(step('canceled', { count: 50 }));
    store.addOrderStep(step('executed'));
    expect(store.dayCost(DAY, 0)).toBe(0);
  });

  it('an order whose first ending row is canceled still gives back when a refused row follows', () => {
    const store = committed();
    store.addOrderStep(step('canceled', { count: 100 }));
    store.addOrderStep(step('refused', { code: 'no' }));
    expect(store.dayCost(DAY, 0)).toBe(30_000);
  });

  it('a refused order counts nothing on its amended days either', () => {
    const store = committed();
    store.addOrderStep({ orderKey: KEY, kind: 'amended', atMs: atOn('2026-11-19'), yesPrice: 6000, count: 200, maxCost: 1_300_000, maxFee: 60_000, localDate: '2026-11-19' });
    store.addOrderStep(step('refused', { code: 'no' }));
    expect(store.dayCost('2026-11-18', 0)).toBe(0);
    expect(store.dayCost('2026-11-19', 0)).toBe(0);
  });

  it('refusing one order leaves the others counted', () => {
    const store = committed();
    store.commitOrder(order({ ...ONE, orderKey: KEY2 }));
    store.addOrderStep(step('refused', { code: 'no' }));
    expect(store.dayCost(DAY, 0)).toBe(680_000);
  });

  it('an immediate close counts its fee only, and nothing when refused', () => {
    const store = committed({ ...ONE, immediateClose: true });
    expect(store.dayCost(DAY, 0)).toBe(30_000);
    store.addOrderStep(step('refused', { code: 'no' }));
    expect(store.dayCost(DAY, 0)).toBe(0);
  });

  it('an immediate close that is canceled counts its fee', () => {
    const store = committed({ ...ONE, immediateClose: true });
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(30_000);
  });

  it('an order canceled the day after its commit has its commit day\'s cost reduced', () => {
    const store = committed();
    expect(store.dayCost(DAY, 0)).toBe(680_000);
    store.addOrderStep(step('canceled', { atMs: atOn('2026-11-19'), count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(30_000);
    expect(store.dayCost('2026-11-19', 0)).toBe(0);
  });

  // An order placed elsewhere and amended has a price or count that changed, priced by a floor: its cost isn't proportional to its count,
  // so nothing is given back (it fails closed).
  it('an order with an amended row gives nothing back when canceled with a count: its full cost counts on each day', () => {
    const store = committed();
    store.addOrderStep({ orderKey: KEY, kind: 'amended', atMs: atOn('2026-11-19'), yesPrice: 6500, count: 200, maxCost: 1_300_000, maxFee: 60_000, localDate: '2026-11-19' });
    expect(store.dayCost('2026-11-18', 0)).toBe(680_000);
    expect(store.dayCost('2026-11-19', 0)).toBe(680_000);
    expect(store.addOrderStep(step('canceled', { atMs: atOn('2026-11-19'), count: 100 }))).toBe('added');
    expect(store.dayCost('2026-11-18', 0)).toBe(680_000);
    expect(store.dayCost('2026-11-19', 0)).toBe(680_000);
    store.addOrderStep(step('canceled', { atMs: atOn('2026-11-19'), count: 200 })); // even the whole order taken off
    expect(store.dayCost('2026-11-18', 0)).toBe(680_000);
  });

  it('an amended row written after the cancel (after the end) takes the give-back away too', () => {
    const store = committed(TWO);
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(650_000 + 60_000);
    expect(
      store.addOrderStep({ orderKey: KEY, kind: 'amended', atMs: T0 + 5_000, yesPrice: 6500, count: 300, maxCost: 1_950_000, maxFee: 90_000, localDate: DAY }),
    ).toBe('after-end');
    expect(store.dayCost(DAY, 0)).toBe(2_040_000);
  });

  it('another order\'s amended row does not take away this order\'s give-back', () => {
    const store = committed(TWO);
    store.commitOrder(order({ ...TWO, orderKey: KEY2 }));
    store.addOrderStep({ orderKey: KEY2, kind: 'amended', atMs: T0 + 1_000, yesPrice: 6500, count: 300, maxCost: 1_950_000, maxFee: 90_000, localDate: DAY });
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(650_000 + 60_000 + 2_040_000);
  });

  // The lookup writes `refused` when Kalshi's lists show nothing after an unknown outcome, and a resend can be refused after an earlier
  // `unknown`: the order may in fact have been placed, so such a refusal proves nothing and the order counts in full.
  describe('a refusal after an unknown or accepted row counts in full', () => {
    it('committed, then unknown, then refused (not-found): counts in full', () => {
      const store = committed();
      store.addOrderStep(step('unknown'));
      store.addOrderStep(step('refused', { code: 'not-found' }));
      expect(store.dayCost(DAY, 0)).toBe(680_000);
    });

    it('committed, then accepted, then refused: counts in full', () => {
      const store = committed();
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(step('refused', { code: 'no' }));
      expect(store.dayCost(DAY, 0)).toBe(680_000);
    });

    it('committed, then refused: counts nothing', () => {
      const store = committed();
      store.addOrderStep(step('refused', { code: 'no' }));
      expect(store.dayCost(DAY, 0)).toBe(0);
    });

    it('an unknown or accepted row after the refusal does not make it count', () => {
      const store = committed();
      store.addOrderStep(step('refused', { code: 'no' }));
      store.addOrderStep(step('unknown'));
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      expect(store.dayCost(DAY, 0)).toBe(0);
    });

    it('an unknown row before the refusal counts it in full even when a cancel follows', () => {
      const store = committed();
      store.addOrderStep(step('unknown'));
      store.addOrderStep(step('refused', { code: 'not-found' }));
      store.addOrderStep(step('canceled', { count: 100 }));
      expect(store.dayCost(DAY, 0)).toBe(680_000);
    });

    it.each<[string, OrderStepInput[], number]>([
      ['refused first: nothing', [step('refused', { code: 'no' })], 0],
      ['unknown, then refused: its fee in full', [step('unknown'), step('refused', { code: 'not-found' })], 30_000],
      ['accepted, then refused: its fee in full', [step('accepted', { orderId: 'K-3' }), step('refused', { code: 'no' })], 30_000],
    ])('an immediate close follows the same rule for its fee (%s)', (_name, steps, expected) => {
      const store = committed({ ...ONE, immediateClose: true });
      for (const s of steps) store.addOrderStep(s);
      expect(store.dayCost(DAY, 0)).toBe(expected);
    });

    it('is worked per order: another order\'s earlier ending row does not make this one\'s refusal count', () => {
      const store = committed();
      store.commitOrder(order({ ...ONE, orderKey: KEY2 }));
      store.addOrderStep(step('executed', { orderKey: KEY2 }));
      store.addOrderStep(step('refused', { code: 'no' }));
      expect(store.dayCost(DAY, 0)).toBe(680_000); // KEY2 only
    });

    it('is worked per order: another order\'s unknown row does not make this one\'s refusal count', () => {
      const store = committed();
      store.commitOrder(order({ ...ONE, orderKey: KEY2 }));
      store.addOrderStep(step('unknown', { orderKey: KEY2 }));
      store.addOrderStep(step('refused', { code: 'no' }));
      expect(store.dayCost(DAY, 0)).toBe(680_000); // KEY2 only
    });
  });

  it('counts the given subaccount\'s orders only, with the give-back worked per order', () => {
    const store = committed({ ...ONE, subaccount: 3 });
    store.commitOrder(order({ ...ONE, orderKey: KEY2, subaccount: 0 }));
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 3)).toBe(30_000);
    expect(store.dayCost(DAY, 0)).toBe(680_000);
  });

  it('works each order\'s give-back and largest count from its own rows only', () => {
    const store = committed(); // one contract, 100 taken off
    store.commitOrder(order({ ...TWO, orderKey: KEY2 })); // two contracts, a cancel with no count
    store.addOrderStep(step('canceled', { count: 100 }));
    store.addOrderStep(step('canceled', { orderKey: KEY2 }));
    expect(store.dayCost(DAY, 0)).toBe(30_000 + 1_360_000);
  });

  it('finds each order\'s first ending row among its own rows: another order that ended first as executed does not stop a cancel\'s give-back', () => {
    const store = committed(); // one contract, 100 taken off
    store.commitOrder(order({ ...ONE, orderKey: KEY2 }));
    store.addOrderStep(step('executed', { orderKey: KEY2 })); // the table's first ending row, but KEY2's
    store.addOrderStep(step('canceled', { count: 100 }));
    expect(store.dayCost(DAY, 0)).toBe(680_000 + 30_000); // KEY2 in full; KEY's fee alone
  });

  it('a canceled row with a count out of range in the file (a negative one, written raw) gives nothing back', () => {
    const store = committed();
    store.addOrderStep(step('canceled'));
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
    try {
      db.prepare("INSERT INTO order_events (order_key, environment, kind, at_ms, count) VALUES (?, 'production', 'canceled', ?, ?)").run(KEY, 1_800_000_002_000, -50);
    } finally {
      db.close();
    }
    expect(store.dayCost(DAY, 0)).toBe(680_000);
  });

  describe('a canceled step\'s count', () => {
    it.each<[string, unknown]>([
      ['-1', -1],
      ['1.5', 1.5],
      ['1,000,001', 1_000_001],
      ['the text "1"', '1'],
      ['null', null],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
    ])('fails when it is %s, and writes nothing', (_name, count) => {
      const store = committed();
      expect(() => store.addOrderStep(step('canceled', { count: count as number }))).toThrow(new Error(BAD));
      expect(rawRows()).toBe(1);
    });

    it.each([0, 1, 100, 1_000_000])('takes %i and stores it in the count column', (count) => {
      const store = committed();
      expect(store.addOrderStep(step('canceled', { count }))).toBe('added');
      expect(counts()).toEqual([count]);
    });

    it('is stored as null when the step carries none, and as undefined taken as none', () => {
      const store = committed();
      store.addOrderStep(step('canceled', { count: undefined }));
      expect(counts()).toEqual([null]);
    });

    it.each<[OrderStepKind, Partial<OrderStepInput>]>([
      ['accepted', { orderId: 'K-1' }],
      ['refused', { code: 'no' }],
      ['unknown', {}],
      ['cancel-asked', {}],
      ['executed', {}],
    ])('fails on a %s step, and writes nothing', (kind, base) => {
      const store = committed();
      expect(() => store.addOrderStep(step(kind, { ...base, count: 100 }))).toThrow(new Error(BAD));
      expect(rawRows()).toBe(1);
    });

    it('changes neither the order\'s state nor what it counts', () => {
      const store = committed();
      store.addOrderStep(step('canceled', { count: 100 }));
      expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', count: 100, largestCount: 100, countedCost: 650_000, countedFee: 30_000 });
      store.addOrderStep(step('canceled', { count: 100, atMs: 1_800_000_002_000, code: 'again' }));
      expect(store.getOrder(KEY)?.largestCount).toBe(100);
    });

    it('does not make an amended row look like a raise: its count stays among the commit and amended rows', () => {
      const store = committed({ ...ONE, count: 100 });
      store.addOrderStep(step('canceled', { count: 900_000 }));
      expect(store.getOrder(KEY)?.largestCount).toBe(100);
      // an amended row at the commit's own largest count is still a repeat, so the cancel's count was not read as the order's largest
      expect(
        store.addOrderStep({ orderKey: KEY, kind: 'amended', atMs: T0 + 2_000, yesPrice: 5000, count: 100, maxCost: 650_000, maxFee: 30_000, localDate: '2026-11-18' }),
      ).toBe('repeat');
    });
  });
});

describe('latestLocalDate', () => {
  it('is undefined with no orders', () => {
    const store = open();
    expect(store.latestLocalDate()).toBeUndefined();
  });

  it('is the latest date committed, and an earlier date is refused', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY, localDate: '2026-11-18' }));
    expect(store.latestLocalDate()).toBe('2026-11-18');
    expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-17' }))).toThrow(new Error(DATED_BEFORE));
    expect(store.latestLocalDate()).toBe('2026-11-18');
    store.commitOrder(order({ orderKey: KEY3, localDate: '2027-01-02' }));
    expect(store.latestLocalDate()).toBe('2027-01-02');
    expect(() => store.commitOrder(order({ orderKey: 'kalshi:late', source: 'kalshi', localDate: '2026-12-31' }))).toThrow(new Error(DATED_BEFORE));
    expect(store.latestLocalDate()).toBe('2027-01-02');
    expect(rawRows()).toBe(2);
  });

  it('is not changed by steps, and a refused commit does not move it', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('executed'));
    expect(() => store.commitOrder(order({ localDate: '2030-01-01' }))).toThrow(new Error(TAKEN));
    expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2030-02-30' }))).toThrow(new Error(BAD));
    expect(store.latestLocalDate()).toBe('2026-11-18');
  });
});

describe('orderSteps and getOrder', () => {
  it('lists every row oldest first, the commit first', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    store.addOrderStep(step('unknown', { atMs: 1_800_000_000_100 }));
    store.addOrderStep(step('accepted', { atMs: 1_800_000_000_200, orderId: 'K-1' }));
    store.addOrderStep(step('unknown', { orderKey: KEY2, atMs: 1_800_000_000_250 }));
    store.addOrderStep(step('refused', { atMs: 1_800_000_000_300, code: 'nope', orderId: 'K-1' }));
    expect(store.orderSteps(KEY)).toEqual([
      { kind: 'committed', atMs: T0 },
      { kind: 'unknown', atMs: 1_800_000_000_100 },
      { kind: 'accepted', atMs: 1_800_000_000_200, orderId: 'K-1' },
      { kind: 'refused', atMs: 1_800_000_000_300, orderId: 'K-1', code: 'nope' },
    ]);
    expect(store.orderSteps(KEY2)).toEqual([
      { kind: 'committed', atMs: T0 },
      { kind: 'unknown', atMs: 1_800_000_000_250 },
    ]);
  });

  it('orders rows by when they were written, not by atMs', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('unknown', { atMs: 9_000 }));
    store.addOrderStep(step('accepted', { atMs: 1_000, orderId: 'K-1' }));
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'unknown', 'accepted']);
    expect(store.getOrder(KEY)).toMatchObject({ state: 'accepted', stateAtMs: 1_000 });
  });

  it('is [] for an unknown key, and getOrder is undefined', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.orderSteps(KEY2)).toEqual([]);
    expect(store.getOrder(KEY2)).toBeUndefined();
    expect(store.orderSteps('kalshi:none')).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['not a key', 'not a key'],
    ['empty', ''],
    ['upper-case UUID', KEY2.toUpperCase()],
    ['UUID with a leading character', `x${KEY}`],
    ['UUID with a short first group', '1111111-2222-3333-4444-555555555555'],
    ['kalshi: with a leading character', 'xkalshi:abc'],
    ['kalshi: with nothing after it', 'kalshi:'],
    ['kalshi: with 201 characters', `kalshi:${'x'.repeat(201)}`],
    ['kalshi: with a control character', 'kalshi:ab\ncd'],
    ['a number', 5],
    ['undefined', undefined],
  ])('throws for a malformed key (%s), never undefined or []', (_name, key) => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.getOrder(key as string)).toThrow(new Error(BAD));
    expect(() => store.orderSteps(key as string)).toThrow(new Error(BAD));
  });

  it('survives closing and reopening the store', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.close();
    opened.length = 0;
    const again = open();
    expect(again.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'accepted']);
    expect(again.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
    expect(again.dayCost('2026-11-18', 0)).toBe(507_000);
    // accepted is not a state awaiting a resend
    expect(() => again.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
  });
});

describe('the commit date (KaDesk\'s decision 24 point 2)', () => {
  const DAY = '2026-11-18';
  const at = (iso: string): number => Date.parse(iso);

  it.each<[string, string, string]>([
    ['the first millisecond of the day, the same date', '2026-11-18T00:00:00.000Z', '2026-11-18'],
    ['the first millisecond of the day, the day before', '2026-11-18T00:00:00.000Z', '2026-11-17'],
    ['the first millisecond of the day, the day after', '2026-11-18T00:00:00.000Z', '2026-11-19'],
    ['the last millisecond of the day, the day before', '2026-11-18T23:59:59.999Z', '2026-11-17'],
    ['the last millisecond of the day, the day after', '2026-11-18T23:59:59.999Z', '2026-11-19'],
    ['a month end into the next month', '2026-11-30T12:00:00.000Z', '2026-12-01'],
  ])('accepts one day either side: %s', (_name, iso, localDate) => {
    const store = open();
    expect(store.commitOrder(order({ atMs: at(iso), localDate }))).toBe('committed');
    expect(store.getOrder(KEY)).toMatchObject({ localDate, committedAtMs: at(iso) });
    expect(rawRows()).toBe(1);
  });

  it.each<[string, string, string]>([
    ['the first millisecond of the day, two days before', '2026-11-18T00:00:00.000Z', '2026-11-16'],
    ['the first millisecond of the day, two days after', '2026-11-18T00:00:00.000Z', '2026-11-20'],
    ['the last millisecond of the day, two days before', '2026-11-18T23:59:59.999Z', '2026-11-16'],
    ['the last millisecond of the day, two days after', '2026-11-18T23:59:59.999Z', '2026-11-20'],
    ['the next day starting, two days before', '2026-11-19T00:00:00.000Z', '2026-11-17'],
    ['a year away', '2026-11-18T12:00:00.000Z', '2027-11-18'],
  ])('refuses two days or more away: %s', (_name, iso, localDate) => {
    const store = open();
    expect(() => store.commitOrder(order({ atMs: at(iso), localDate }))).toThrow(new Error(BAD));
    expect(rawRows()).toBe(0);
    expect(store.getOrder(KEY)).toBeUndefined();
  });

  it('refuses a repeat commit whose time is two days from its date, too', () => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.commitOrder(order({ atMs: T0 + 2 * 86_400_000 }))).toThrow(new Error(BAD));
    expect(rawRows()).toBe(1);
  });

  it('a new order dated before the latest day committed throws exactly that and writes nothing', () => {
    const store = open();
    store.commitOrder(order({ localDate: DAY }));
    expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-17' }))).toThrow(new Error(DATED_BEFORE));
    expect(rawRows()).toBe(1);
    expect(store.getOrder(KEY2)).toBeUndefined();
    expect(store.dayCost('2026-11-17', 0)).toBe(0);
    expect(store.latestLocalDate()).toBe(DAY);
  });

  it('the same day, and a later day, are accepted after the latest', () => {
    const store = open();
    store.commitOrder(order({ localDate: DAY }));
    expect(store.commitOrder(order({ orderKey: KEY2, localDate: DAY }))).toBe('committed');
    expect(store.commitOrder(order({ orderKey: KEY3, localDate: '2026-11-19' }))).toBe('committed');
    expect(rawRows()).toBe(3);
  });

  it('counts the latest day over orders in any state, and orders of either source', () => {
    const store = open();
    store.commitOrder(order({ orderKey: 'kalshi:ord-1', source: 'kalshi', localDate: DAY }));
    store.addOrderStep(step('executed', { orderKey: 'kalshi:ord-1' }));
    expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-17' }))).toThrow(new Error(DATED_BEFORE));
  });

  it('a repeat of an older-dated order is still a repeat after a later day was committed', () => {
    const store = open();
    store.commitOrder(order({ localDate: '2026-11-17' }));
    store.commitOrder(order({ orderKey: KEY2, localDate: DAY }));
    expect(store.commitOrder(order({ localDate: '2026-11-17' }))).toBe('repeat');
    expect(rawRows()).toBe(2);
  });

  it('a malformed commit dated before the latest day is still read as malformed', () => {
    const store = open();
    store.commitOrder(order({ localDate: DAY }));
    expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2026-02-30' }))).toThrow(new Error(BAD));
  });
});

describe('a repeat commit (KaDesk\'s decision 24 point 3)', () => {
  it('is a repeat while the latest row is the commit or an unknown outcome', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.commitOrder(order())).toBe('repeat');
    store.addOrderStep(step('unknown'));
    expect(store.commitOrder(order())).toBe('repeat');
    store.addOrderStep(step('unknown', { code: 'timeout' }));
    expect(store.commitOrder(order())).toBe('repeat');
    expect(rawRows()).toBe(3);
    expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
  });

  it('an unknown outcome after an accepted row writes nothing, so it does not make a repeat commit possible', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(store.addOrderStep(step('unknown'))).toBe('repeat');
    expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
    expect(rawRows()).toBe(2);
    expect(store.getOrder(KEY)?.state).toBe('accepted');
    expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
  });

  it('an unknown outcome written before an accepted row does not keep the commit repeatable once accepted', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('unknown'));
    expect(store.commitOrder(order())).toBe('repeat');
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(store.addOrderStep(step('unknown', { code: 'timeout' }))).toBe('repeat');
    expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
    expect(rawRows()).toBe(3);
  });

  it.each<[OrderStepKind, Partial<OrderStepInput>]>([
    ['accepted', { orderId: 'K-1' }],
    ['cancel-asked', {}],
    ['refused', { code: 'no' }],
    ['canceled', {}],
    ['executed', {}],
  ])('throws exactly "not awaiting a resend" when the latest row is %s, and writes nothing', (kind, over) => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step(kind, over));
    expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
    expect(rawRows()).toBe(2);
    expect(store.getOrder(KEY)?.state).toBe(kind);
    expect(store.dayCost('2026-11-18', 0)).toBe(kind === 'refused' ? 0 : 507_000); // a refused order counts nothing (KaDesk's decision 58 point 2)
  });

  it.each(['refused', 'canceled', 'executed'] as const)(
    'is refused after a %s row then an unknown, and after an unknown then that ending row (KaDesk\'s decision 25)',
    (kind) => {
      const store = open();
      const over: Partial<OrderStepInput> = kind === 'refused' ? { code: 'no' } : {};
      // an ending row, then an unknown outcome
      store.commitOrder(order());
      store.addOrderStep(step(kind, over));
      store.addOrderStep(step('unknown'));
      expect(store.getOrder(KEY)?.state).toBe(kind);
      expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
      expect(rawRows()).toBe(3);

      // an unknown outcome, then an ending row
      store.commitOrder(order({ orderKey: KEY2 }));
      store.addOrderStep(step('unknown', { orderKey: KEY2 }));
      expect(store.commitOrder(order({ orderKey: KEY2 }))).toBe('repeat');
      store.addOrderStep(step(kind, { orderKey: KEY2, ...over }));
      expect(() => store.commitOrder(order({ orderKey: KEY2 }))).toThrow(new Error(NOT_AWAITING));
      expect(rawRows()).toBe(6);
    },
  );

  it('other facts are the key taken, whatever the state', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('executed'));
    expect(() => store.commitOrder(order({ count: 101 }))).toThrow(new Error(TAKEN));
    expect(() => store.commitOrder(order({ source: 'kalshi' }))).toThrow(new Error(TAKEN));
  });

  it('the same facts with another source is the key taken, while the order awaits a resend', () => {
    const store = open();
    store.commitOrder(order());
    expect(() => store.commitOrder(order({ source: 'kalshi' }))).toThrow(new Error(TAKEN));
    store.addOrderStep(step('unknown'));
    expect(() => store.commitOrder(order({ source: 'kalshi' }))).toThrow(new Error(TAKEN));
    expect(rawRows()).toBe(2);
  });
});

describe('the maximum cost (KaDesk\'s decision 24 point 3)', () => {
  it('an order that is not an immediate close needs maxCost of at least 1', () => {
    const store = open();
    expect(() => store.commitOrder(order({ maxCost: 0 }))).toThrow(new Error(BAD));
    expect(() => store.commitOrder(order({ maxCost: 0, maxFee: 0 }))).toThrow(new Error(BAD));
    expect(rawRows()).toBe(0);
    expect(store.commitOrder(order({ maxCost: 1, maxFee: 0 }))).toBe('committed');
    expect(store.dayCost('2026-11-18', 0)).toBe(1);
  });

  it('an immediate close may have a maxCost of 0, and counts its fee only', () => {
    const store = open();
    expect(store.commitOrder(order({ immediateClose: true, maxCost: 0, maxFee: 3_000 }))).toBe('committed');
    expect(store.getOrder(KEY)).toMatchObject({ immediateClose: true, maxCost: 0, maxFee: 3_000 });
    expect(store.dayCost('2026-11-18', 0)).toBe(3_000);
  });
});

describe('another order ID on one key (KaDesk\'s decision 24 point 3)', () => {
  it('the same order ID again is added, and another is other-order-id with the row written', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('cancel-asked', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('canceled', { orderId: 'K-1' }))).toBe('added');
    expect(rawRows()).toBe(4);
    expect(store.addOrderStep(step('executed', { orderId: 'K-2' }))).toBe('other-order-id');
    expect(rawRows()).toBe(5);
    expect(store.orderSteps(KEY).map((e) => [e.kind, e.orderId])).toEqual([
      ['committed', undefined],
      ['accepted', 'K-1'],
      ['cancel-asked', 'K-1'],
      ['canceled', 'K-1'],
      ['executed', 'K-2'],
    ]);
    expect(store.getOrder(KEY)).toMatchObject({ state: 'executed', orderId: 'K-2' });
  });

  it('the first order ID of an order, and a step naming none, are added', () => {
    const store = open();
    store.commitOrder(order());
    expect(store.addOrderStep(step('unknown'))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('cancel-asked'))).toBe('added');
    expect(store.addOrderStep(step('canceled'))).toBe('added');
  });

  it('a refused step naming another order ID answers other-order-id, too', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(store.addOrderStep(step('refused', { code: 'no', orderId: 'K-2' }))).toBe('other-order-id');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'refused', orderId: 'K-2', code: 'no' });
  });

  it('the same order ID on another key is not another order ID', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-1' }))).toBe('added');
  });

  it('an order ID named by another order is not another order ID', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-2' }))).toBe('added');
    expect(store.getOrder(KEY)?.orderId).toBe('K-1');
    expect(store.getOrder(KEY2)?.orderId).toBe('K-2');
  });

  it('a step equal to the latest row is a repeat, nothing written', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.addOrderStep(step('accepted', { orderId: 'K-2' }));
    expect(store.addOrderStep(step('accepted', { orderId: 'K-2' }))).toBe('repeat');
    expect(rawRows()).toBe(3);
  });
});

describe('orderKeyFor (step 7b)', () => {
  it('is the key of the order whose rows named the Kalshi order ID', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-2' }));
    expect(store.orderKeyFor('K-1')).toBe(KEY);
    expect(store.orderKeyFor('K-2')).toBe(KEY2);
  });

  it('is found from any kind of row that names the ID, and from an ID named after the first one', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.addOrderStep(step('accepted', { orderId: 'K-1b' })); // another order ID on the same key (other-order-id)
    store.addOrderStep(step('refused', { orderKey: KEY2, orderId: 'K-2', code: 'no' }));
    expect(store.orderKeyFor('K-1b')).toBe(KEY);
    expect(store.orderKeyFor('K-2')).toBe(KEY2);
  });

  it('is the first order when two orders named the same ID, whichever key sorts first', () => {
    const store = open();
    store.commitOrder(order({ orderKey: KEY2 }));
    store.commitOrder(order({ orderKey: KEY }));
    expect(store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-1' }))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderKey: KEY, orderId: 'K-1' }))).toBe('added');
    expect(store.orderKeyFor('K-1')).toBe(KEY2);
    // a later row of the second order naming it again changes nothing
    store.addOrderStep(step('cancel-asked', { orderKey: KEY, orderId: 'K-1' }));
    expect(store.orderKeyFor('K-1')).toBe(KEY2);
  });

  it('is the first order written, not the one with the earlier time, when two orders named the same ID', () => {
    const store = open();
    store.commitOrder(order());
    store.commitOrder(order({ orderKey: KEY2 }));
    expect(store.addOrderStep(step('accepted', { orderId: 'K-1', atMs: 1_800_000_009_000 }))).toBe('added');
    expect(store.addOrderStep(step('accepted', { orderKey: KEY2, orderId: 'K-1', atMs: 1_800_000_002_000 }))).toBe('added');
    expect(store.orderKeyFor('K-1')).toBe(KEY);
  });

  it('is undefined for an ID no order named, and with no orders', () => {
    const store = open();
    expect(store.orderKeyFor('K-1')).toBeUndefined();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(store.orderKeyFor('K-2')).toBeUndefined();
    expect(store.orderKeyFor('k-1')).toBeUndefined(); // a different case is a different ID
    expect(store.orderKeyFor(KEY)).toBeUndefined(); // an order key is not an order ID
  });

  it('is undefined for the ID of an order that has not named one yet, and writes nothing', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('unknown'));
    expect(store.orderKeyFor('unknown')).toBeUndefined();
    expect(rawRows()).toBe(2);
  });

  it('still finds the ID once the order has ended', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    store.addOrderStep(step('executed'));
    expect(store.orderKeyFor('K-1')).toBe(KEY);
  });

  it("is a kalshi: order's key for an ID that order named", () => {
    const store = open();
    store.commitOrder(order({ orderKey: 'kalshi:ord-9', source: 'kalshi' }));
    store.addOrderStep(step('accepted', { orderKey: 'kalshi:ord-9', orderId: 'ord-9' }));
    expect(store.orderKeyFor('ord-9')).toBe('kalshi:ord-9');
  });

  it('accepts the bounds of an order ID', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'x'.repeat(200) }));
    expect(store.orderKeyFor('x'.repeat(200))).toBe(KEY);
    expect(store.orderKeyFor('y')).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ['empty', ''],
    ['201 characters', 'x'.repeat(201)],
    ['a control character', 'K\n1'],
    ['a NUL character', 'K\u00001'],
    ['a number', 5],
    ['null', null],
    ['undefined', undefined],
    ['an object', { id: 'K-1' }],
  ])('throws for a malformed order ID (%s), never undefined', (_name, orderId) => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    expect(() => store.orderKeyFor(orderId as string)).toThrow(new Error(BAD));
  });
});

describe('amended rows (KaDesk\'s decision 28)', () => {
  /** Two seconds after the sample commit: on the commit's own date (2026-11-18, UTC). */
  const AMENDED_AT = T0 + 2_000;
  const MONEY_MAX = 1_000_000_000_000;

  /**
   * An amended step for the sample order (commit: bid, 5000, 100, max cost 500,000, max fee 7,000, dated 2026-11-18): a raise of both money
   * amounts, dated the commit's own day.
   */
  function amend(over: Partial<OrderStepInput> = {}): OrderStepInput {
    return { orderKey: KEY, kind: 'amended', atMs: AMENDED_AT, yesPrice: 6000, count: 150, maxCost: 600_000, maxFee: 8_000, localDate: '2026-11-18', ...over };
  }

  /** An amended step that raises nothing but what `over` names: the sample commit's own price, count, cost and fee. */
  function same(over: Partial<OrderStepInput> = {}): OrderStepInput {
    return amend({ yesPrice: 5000, count: 100, maxCost: 500_000, maxFee: 7_000, ...over });
  }

  /** An amended step dated, and made on, a local date. */
  function amendOn(date: string, over: Partial<OrderStepInput> = {}): OrderStepInput {
    return amend({ atMs: atOn(date), localDate: date, ...over });
  }

  function raw<T>(work: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  function committedStore(over: Partial<OrderCommitInput> = {}): LedgerStore {
    const store = open();
    store.commitOrder(order(over));
    return store;
  }

  describe('input checks', () => {
    it.each<[string, Partial<OrderStepInput>]>([
      ['price 1', { yesPrice: 1 }],
      ['price 2', { yesPrice: 2 }],
      ['price 9999', { yesPrice: 9999 }],
      ['price 9998', { yesPrice: 9998 }],
      ['count 1', { count: 1 }],
      ['count 2', { count: 2 }],
      ['count 1,000,000', { count: 1_000_000 }],
      ['count 999,999', { count: 999_999 }],
      ['max cost 0 (the fee raises)', { maxCost: 0 }],
      ['max cost 1 (the fee raises)', { maxCost: 1 }],
      ['max cost 10^12', { maxCost: MONEY_MAX }],
      ['max cost 10^12 - 1', { maxCost: MONEY_MAX - 1 }],
      ['max fee 0 (the cost raises)', { maxFee: 0 }],
      ['max fee 1 (the cost raises)', { maxFee: 1 }],
      ['max fee 10^12', { maxFee: MONEY_MAX }],
      ['max fee 10^12 - 1', { maxFee: MONEY_MAX - 1 }],
    ])('accepts %s and writes the row', (_name, over) => {
      const store = committedStore();
      expect(store.addOrderStep(amend(over))).toBe('added');
      expect(rawRows()).toBe(2);
    });

    it('accepts time 0 (an order committed at time 0 and amended then) and writes the row', () => {
      const store = committedStore({ localDate: '1970-01-01', atMs: 0 });
      expect(store.addOrderStep(amend({ atMs: 0, localDate: '1970-01-01' }))).toBe('added');
      expect(rawRows()).toBe(2);
      expect(store.orderSteps(KEY)[1]).toMatchObject({ kind: 'amended', atMs: 0, localDate: '1970-01-01' });
    });

    it('writes each bound as given', () => {
      const store = committedStore();
      store.addOrderStep(amend({ yesPrice: 9999, count: 1_000_000, maxCost: MONEY_MAX, maxFee: MONEY_MAX }));
      expect(store.orderSteps(KEY)[1]).toStrictEqual({
        kind: 'amended',
        atMs: AMENDED_AT,
        yesPrice: 9999,
        count: 1_000_000,
        maxCost: MONEY_MAX,
        maxFee: MONEY_MAX,
        localDate: '2026-11-18',
      });
      expect(store.getOrder(KEY)).toMatchObject({ countedCost: MONEY_MAX, countedFee: MONEY_MAX, largestPaid: 9999, largestCount: 1_000_000 });
      expect(store.dayCost('2026-11-18', 0)).toBe(2 * MONEY_MAX);
    });

    it.each<[string, Partial<OrderStepInput>]>([
      ['price 0', { yesPrice: 0 }],
      ['price -1', { yesPrice: -1 }],
      ['price 10000', { yesPrice: 10_000 }],
      ['price 10001', { yesPrice: 10_001 }],
      ['price 1.5', { yesPrice: 1.5 }],
      ['price 5000.5', { yesPrice: 5000.5 }],
      ['price a string', { yesPrice: '6000' as unknown as number }],
      ['price NaN', { yesPrice: Number.NaN }],
      ['price Infinity', { yesPrice: Number.POSITIVE_INFINITY }],
      ['price null', { yesPrice: null as unknown as number }],
      ['price missing', { yesPrice: undefined }],
      ['count 0', { count: 0 }],
      ['count -1', { count: -1 }],
      ['count 1,000,001', { count: 1_000_001 }],
      ['count 1.5', { count: 1.5 }],
      ['count 100.5', { count: 100.5 }],
      ['count a string', { count: '150' as unknown as number }],
      ['count NaN', { count: Number.NaN }],
      ['count null', { count: null as unknown as number }],
      ['count missing', { count: undefined }],
      ['max cost -1', { maxCost: -1 }],
      ['max cost 10^12 + 1', { maxCost: MONEY_MAX + 1 }],
      ['max cost 1.5', { maxCost: 1.5 }],
      ['max cost a string', { maxCost: '600000' as unknown as number }],
      ['max cost NaN', { maxCost: Number.NaN }],
      ['max cost Infinity', { maxCost: Number.POSITIVE_INFINITY }],
      ['max cost null', { maxCost: null as unknown as number }],
      ['max cost unsafe', { maxCost: 2 ** 53 }],
      ['max cost missing', { maxCost: undefined }],
      ['max fee -1', { maxFee: -1 }],
      ['max fee 10^12 + 1', { maxFee: MONEY_MAX + 1 }],
      ['max fee 1.5', { maxFee: 1.5 }],
      ['max fee a string', { maxFee: '8000' as unknown as number }],
      ['max fee NaN', { maxFee: Number.NaN }],
      ['max fee null', { maxFee: null as unknown as number }],
      ['max fee unsafe', { maxFee: 2 ** 53 }],
      ['max fee missing', { maxFee: undefined }],
      ['time -1', { atMs: -1 }],
      ['time 1.5', { atMs: 1.5 }],
      ['a local date missing', { localDate: undefined }],
      ['a local date null', { localDate: null as unknown as string }],
      ['a local date a number', { localDate: 20261118 as unknown as string }],
      ['a local date empty', { localDate: '' }],
      ['a local date without zero padding', { localDate: '2026-11-8' }],
      ['a local date without dashes', { localDate: '20261118' }],
      ['a local date with slashes', { localDate: '2026/11/18' }],
      ['a local date with a time', { localDate: '2026-11-18T00:00:00Z' }],
      ['a local date with a trailing space', { localDate: '2026-11-18 ' }],
      ['a local date that is not a date (month 13)', { localDate: '2026-13-01' }],
      ['a local date that is not a date (month 0)', { localDate: '2026-00-10' }],
      ['a local date that is not a date (February 30)', { localDate: '2026-02-30' }],
      ['a local date that is not a date (November 31)', { localDate: '2026-11-31' }],
      ['a local date that is not a date (day 0)', { localDate: '2026-11-00' }],
      ['a local date two days after the time\'s UTC date', { localDate: '2026-11-20' }],
      ['a local date a year after the time\'s UTC date', { localDate: '2027-11-18' }],
      ['an order ID', { orderId: 'K-1' }],
      ['a code', { code: 'abc' }],
      ['an empty order ID', { orderId: '' }],
      ['an empty code', { code: '' }],
      ['an order ID and a code', { orderId: 'K-1', code: 'abc' }],
    ])('throws for an amended step with %s, and writes nothing', (_name, over) => {
      const store = committedStore();
      expect(() => store.addOrderStep(amend(over))).toThrow(new Error(BAD));
      expect(rawRows()).toBe(1);
    });

    it('takes an explicit undefined order ID and code as absent', () => {
      const store = committedStore();
      expect(store.addOrderStep(amend({ orderId: undefined, code: undefined }))).toBe('added');
      expect(rawRows()).toBe(2);
    });

    it('checks the input before looking for the commit (an invalid step for an uncommitted key throws)', () => {
      const store = open();
      expect(() => store.addOrderStep(amend({ yesPrice: 0 }))).toThrow(new Error(BAD));
      expect(() => store.addOrderStep(amend({ orderId: 'K-1' }))).toThrow(new Error(BAD));
    });

    // The local date must be within a day of the time's UTC date, both ways (every time zone is). The commit is dated early enough that only
    // this rule can refuse a date.
    it.each<[string, string, string, 'added' | 'bad']>([
      ['the same UTC date', '2026-11-18T12:00:00.000Z', '2026-11-18', 'added'],
      ['the day after, at the first millisecond', '2026-11-18T00:00:00.000Z', '2026-11-19', 'added'],
      ['the day after, at the last millisecond', '2026-11-18T23:59:59.999Z', '2026-11-19', 'added'],
      ['the day before, at the first millisecond', '2026-11-18T00:00:00.000Z', '2026-11-17', 'added'],
      ['the day before, at the last millisecond', '2026-11-18T23:59:59.999Z', '2026-11-17', 'added'],
      ['two days after, at the first millisecond', '2026-11-18T00:00:00.000Z', '2026-11-20', 'bad'],
      ['two days after, at the last millisecond', '2026-11-18T23:59:59.999Z', '2026-11-20', 'bad'],
      ['two days before, at the first millisecond', '2026-11-18T00:00:00.000Z', '2026-11-16', 'bad'],
      ['two days before, at the last millisecond', '2026-11-18T23:59:59.999Z', '2026-11-16', 'bad'],
      ['a month before', '2026-11-18T12:00:00.000Z', '2026-10-18', 'bad'],
      ['across a month end, a day after', '2026-11-30T12:00:00.000Z', '2026-12-01', 'added'],
      ['across a month end, two days after', '2026-11-30T12:00:00.000Z', '2026-12-02', 'bad'],
      ['across a year end, a day before', '2027-01-01T12:00:00.000Z', '2026-12-31', 'added'],
      ['across a year end, two days before', '2027-01-01T12:00:00.000Z', '2026-12-30', 'bad'],
    ])('dates an amended row within a day of its time\'s UTC date: %s', (_name, time, date, expected) => {
      const store = committedStore({ localDate: '2026-10-01', atMs: atOn('2026-10-01') });
      const result = (): string => store.addOrderStep(amend({ atMs: Date.parse(time), localDate: date }));
      if (expected === 'bad') {
        expect(result).toThrow(new Error(BAD));
        expect(rawRows()).toBe(1);
      } else {
        expect(result()).toBe('added');
        expect(rawRows()).toBe(2);
        expect(store.orderSteps(KEY)[1]).toMatchObject({ kind: 'amended', atMs: Date.parse(time), localDate: date });
      }
    });

    // Only an amended row carries its amounts and its local date, whatever they hold.
    const carrying: Array<[string, Partial<OrderStepInput>]> = [
      ['a local date', { localDate: '2026-11-18' }],
      ['an empty local date', { localDate: '' }],
      ['a null local date', { localDate: null as unknown as string }],
      ['a local date and all four amounts', { yesPrice: 6000, count: 150, maxCost: 600_000, maxFee: 8_000, localDate: '2026-11-18' }],
      ['a price', { yesPrice: 5000 }],
      ['a count', { count: 100 }],
      ['a max cost', { maxCost: 500_000 }],
      ['a max fee', { maxFee: 7_000 }],
      ['a price of 0', { yesPrice: 0 }],
      ['a count of 0', { count: 0 }],
      ['a max cost of 0', { maxCost: 0 }],
      ['a max fee of 0', { maxFee: 0 }],
      ['a null price', { yesPrice: null as unknown as number }],
      ['all four', { yesPrice: 6000, count: 150, maxCost: 600_000, maxFee: 8_000 }],
    ];
    const otherKinds: Array<[OrderStepKind, Partial<OrderStepInput>]> = [
      ['accepted', { orderId: 'K-1' }],
      ['refused', { code: 'a' }],
      ['unknown', {}],
      ['cancel-asked', {}],
      ['canceled', {}],
      ['executed', {}],
    ];
    for (const [kind, base] of otherKinds) {
      // a canceled row may carry a count of its own (KaDesk's decision 58 point 2; the day's cost tests below), so a count alone is not refused there
      it.each(carrying.filter(([name]) => !(kind === 'canceled' && name.startsWith('a count'))))(`throws for ${kind} carrying %s, and writes nothing`, (_name, over) => {
        const store = committedStore();
        expect(() => store.addOrderStep(step(kind, { ...base, ...over }))).toThrow(new Error(BAD));
        expect(rawRows()).toBe(1);
        // the same step without them is taken, so the refusal was theirs
        expect(store.addOrderStep(step(kind, base))).toBe('added');
      });
    }

    it('takes explicit undefined amounts on another kind as absent', () => {
      const store = committedStore();
      expect(store.addOrderStep(step('unknown', { yesPrice: undefined, count: undefined, maxCost: undefined, maxFee: undefined, localDate: undefined }))).toBe('added');
    });
  });

  describe('addOrderStep', () => {
    it('answers not-committed without a commit, whatever its amounts, and writes nothing', () => {
      const store = open();
      expect(store.addOrderStep(amend())).toBe('not-committed');
      expect(store.addOrderStep(amend({ maxCost: 0, maxFee: 0 }))).toBe('not-committed');
      store.commitOrder(order({ orderKey: KEY2 }));
      expect(store.addOrderStep(amend())).toBe('not-committed');
      expect(store.addOrderStep(amend({ orderKey: 'kalshi:nope' }))).toBe('not-committed');
      expect(rawRows()).toBe(1);
    });

    it('writes the row with its four amounts, no order ID and no code, and answers added', () => {
      const store = committedStore();
      expect(store.addOrderStep(amend())).toBe('added');
      expect(rawRows()).toBe(2);
      const row = raw((db) => db.prepare("SELECT * FROM order_events WHERE kind = 'amended'").get()) as Record<string, unknown>;
      expect(row['order_key']).toBe(KEY);
      expect(row['environment']).toBe('production');
      expect(row['at_ms']).toBe(AMENDED_AT);
      expect(row['yes_price']).toBe(6000);
      expect(row['count']).toBe(150);
      expect(row['max_cost']).toBe(600_000);
      expect(row['max_fee']).toBe(8_000);
      expect(row['local_date']).toBe('2026-11-18');
      expect(row['order_id']).toBeNull();
      expect(row['code']).toBeNull();
    });

    it('writes the local date it was given, not the time\'s date or the commit\'s', () => {
      const store = committedStore();
      expect(store.addOrderStep(amend({ atMs: atOn('2026-11-18'), localDate: '2026-11-19' }))).toBe('added');
      const row = raw((db) => db.prepare("SELECT local_date FROM order_events WHERE kind = 'amended'").get()) as Record<string, unknown>;
      expect(row['local_date']).toBe('2026-11-19');
    });

    it('writes no local date for any other kind', () => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(step('executed'));
      const rows = raw((db) => db.prepare('SELECT kind, local_date FROM order_events ORDER BY id').all()) as Array<{ kind: string; local_date: string | null }>;
      expect(rows.map((r) => [r.kind, r.local_date])).toEqual([
        ['committed', '2026-11-18'],
        ['accepted', null],
        ['executed', null],
      ]);
    });

    it('has the lookup of amended rows by date', () => {
      committedStore();
      const names = raw((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'order_events'").all()) as Array<{ name: string }>;
      expect(names.map((n) => n.name)).toContain('order_events_amended_by_date');
    });

    it('writes a production row for a production store', () => {
      const file = tmp.file('prod', 'ledger.db');
      const store = LedgerStore.open(file, 'production');
      opened.push(store);
      store.commitOrder(order());
      expect(store.addOrderStep(amend())).toBe('added');
      const db = new DatabaseSync(file);
      try {
        expect((db.prepare("SELECT environment FROM order_events WHERE kind = 'amended'").get() as { environment: string }).environment).toBe('production');
      } finally {
        db.close();
      }
    });

    it.each<[string, Partial<OrderStepInput>, 'added' | 'repeat']>([
      ['equal cost and fee', { maxCost: 500_000, maxFee: 7_000 }, 'repeat'],
      ['both lower', { maxCost: 499_999, maxFee: 6_999 }, 'repeat'],
      ['zero and zero', { maxCost: 0, maxFee: 0 }, 'repeat'],
      ['equal cost, a lower fee', { maxCost: 500_000, maxFee: 6_999 }, 'repeat'],
      ['a lower cost, an equal fee', { maxCost: 499_999, maxFee: 7_000 }, 'repeat'],
      ['one more cost, an equal fee', { maxCost: 500_001, maxFee: 7_000 }, 'added'],
      ['an equal cost, one more fee', { maxCost: 500_000, maxFee: 7_001 }, 'added'],
      ['one more of both', { maxCost: 500_001, maxFee: 7_001 }, 'added'],
      ['a higher cost, a lower fee', { maxCost: 600_000, maxFee: 1_000 }, 'added'],
      ['a lower cost, a higher fee', { maxCost: 1_000, maxFee: 8_000 }, 'added'],
      ['a higher cost, a zero fee', { maxCost: 600_000, maxFee: 0 }, 'added'],
      ['a zero cost, a higher fee', { maxCost: 0, maxFee: 8_000 }, 'added'],
    ])('against the commit (500,000 and 7,000): %s is %s', (_name, over, expected) => {
      const store = committedStore();
      expect(store.addOrderStep(same(over))).toBe(expected);
      expect(rawRows()).toBe(expected === 'added' ? 2 : 1);
    });

    it('a repeat ignores the time and the date, and a lower price and count (it raises nothing the order counts)', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ atMs: T0 + 3_600_000 }))).toBe('repeat');
      expect(store.addOrderStep(amendOn('2026-11-19', { yesPrice: 5000, count: 100, maxCost: 500_000, maxFee: 7_000 }))).toBe('repeat');
      expect(store.addOrderStep(amend({ yesPrice: 1, count: 1, maxCost: 0, maxFee: 0 }))).toBe('repeat');
      expect(rawRows()).toBe(1);
      expect(store.orderSteps(KEY)).toHaveLength(1);
    });

    // The four parts of the repeat rule: the row is written when it raises the largest max cost, the largest max fee, the largest price
    // paid (the yes price for a bid, 10000 less it for an ask) or the largest count; else it is a repeat. The sample commit pays 5000 for 100.
    it.each<[string, 'bid' | 'ask', Partial<OrderStepInput>, 'added' | 'repeat']>([
      ['nothing higher (all equal)', 'bid', {}, 'repeat'],
      ['only the price paid higher, by one', 'bid', { yesPrice: 5001 }, 'added'],
      ['only the price paid equal', 'bid', { yesPrice: 5000 }, 'repeat'],
      ['only the price paid lower, by one', 'bid', { yesPrice: 4999 }, 'repeat'],
      ['only the price paid higher, to the top', 'bid', { yesPrice: 9999 }, 'added'],
      ['only the count higher, by one', 'bid', { count: 101 }, 'added'],
      ['only the count equal', 'bid', { count: 100 }, 'repeat'],
      ['only the count lower, by one', 'bid', { count: 99 }, 'repeat'],
      ['only the count higher, to the top', 'bid', { count: 1_000_000 }, 'added'],
      ['only the max cost higher, by one', 'bid', { maxCost: 500_001 }, 'added'],
      ['only the max fee higher, by one', 'bid', { maxFee: 7_001 }, 'added'],
      ['nothing higher (all equal)', 'ask', {}, 'repeat'],
      ['only the price paid higher (a yes price one lower)', 'ask', { yesPrice: 4999 }, 'added'],
      ['only the price paid higher (a yes price far lower)', 'ask', { yesPrice: 1 }, 'added'],
      ['only the price paid equal', 'ask', { yesPrice: 5000 }, 'repeat'],
      ['only the yes price higher (a lower price paid)', 'ask', { yesPrice: 5001 }, 'repeat'],
      ['only the yes price higher, to the top', 'ask', { yesPrice: 9999 }, 'repeat'],
      ['only the count higher, by one', 'ask', { count: 101 }, 'added'],
      ['only the count equal', 'ask', { count: 100 }, 'repeat'],
      ['only the count lower, by one', 'ask', { count: 99 }, 'repeat'],
      ['only the max cost higher, by one', 'ask', { maxCost: 500_001 }, 'added'],
      ['only the max fee higher, by one', 'ask', { maxFee: 7_001 }, 'added'],
    ])('against the commit (pays 5000 for 100, max cost 500,000, max fee 7,000), %s (%s): %s', (_name, bookSide, over, expected) => {
      const store = committedStore({ bookSide });
      expect(store.addOrderStep(same(over))).toBe(expected);
      expect(rawRows()).toBe(expected === 'added' ? 2 : 1);
    });

    it('writes a raise by the price paid alone, and counts it in getOrder but not in the money', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ yesPrice: 9000 }))).toBe('added');
      expect(store.getOrder(KEY)).toMatchObject({ largestPaid: 9000, largestCount: 100, countedCost: 500_000, countedFee: 7_000 });
      expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
    });

    it('writes a raise by the count alone, and counts it in getOrder but not in the money', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ count: 900 }))).toBe('added');
      expect(store.getOrder(KEY)).toMatchObject({ largestPaid: 5000, largestCount: 900, countedCost: 500_000, countedFee: 7_000 });
      expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
    });

    it('compares the price paid with the largest of the commit and every amended row, not the latest (a bid)', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ yesPrice: 6000 }))).toBe('added');
      expect(store.addOrderStep(same({ yesPrice: 5500 }))).toBe('repeat'); // above the commit's, below the largest
      expect(store.addOrderStep(same({ yesPrice: 6000 }))).toBe('repeat');
      expect(store.addOrderStep(same({ yesPrice: 6001 }))).toBe('added');
      expect(rawRows()).toBe(3);
    });

    it('compares the price paid with the largest of the commit and every amended row, not the latest (an ask)', () => {
      const store = committedStore({ bookSide: 'ask' });
      expect(store.addOrderStep(same({ yesPrice: 4000 }))).toBe('added'); // pays 6000
      expect(store.addOrderStep(same({ yesPrice: 4500 }))).toBe('repeat'); // pays 5500
      expect(store.addOrderStep(same({ yesPrice: 4000 }))).toBe('repeat');
      expect(store.addOrderStep(same({ yesPrice: 3999 }))).toBe('added');
      expect(rawRows()).toBe(3);
    });

    it('compares the count with the largest of the commit and every amended row, not the latest', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ count: 300 }))).toBe('added');
      expect(store.addOrderStep(same({ count: 200 }))).toBe('repeat');
      expect(store.addOrderStep(same({ count: 300 }))).toBe('repeat');
      expect(store.addOrderStep(same({ count: 301 }))).toBe('added');
      expect(rawRows()).toBe(3);
    });

    it('takes each of the four parts against its own largest over several rows', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ maxCost: 600_000, yesPrice: 4000, count: 50 }))).toBe('added');
      expect(store.addOrderStep(same({ maxCost: 600_000, yesPrice: 4000, count: 50 }))).toBe('repeat');
      expect(store.addOrderStep(same({ maxCost: 600_000, yesPrice: 5001, count: 50 }))).toBe('added');
      expect(store.addOrderStep(same({ maxCost: 600_000, yesPrice: 5001, count: 101 }))).toBe('added');
      expect(store.addOrderStep(same({ maxCost: 600_000, yesPrice: 5001, count: 101 }))).toBe('repeat');
      expect(store.addOrderStep(same({ maxCost: 600_000, yesPrice: 5001, count: 101, maxFee: 7_001 }))).toBe('added');
      expect(rawRows()).toBe(5);
    });

    it('is refused when dated before the commit\'s date, even when it raises nothing', () => {
      const store = committedStore();
      expect(() => store.addOrderStep(amendOn('2026-11-17'))).toThrow(new Error(BAD));
      expect(() => store.addOrderStep(amend({ atMs: atOn('2026-11-18'), localDate: '2026-11-17' }))).toThrow(new Error(BAD));
      expect(() => store.addOrderStep(same({ atMs: atOn('2026-11-17'), localDate: '2026-11-17' }))).toThrow(new Error(BAD));
      expect(rawRows()).toBe(1);
    });

    it('is refused when dated before the commit\'s date once the order has ended too', () => {
      const store = committedStore();
      store.addOrderStep(step('executed'));
      expect(() => store.addOrderStep(amendOn('2026-11-17'))).toThrow(new Error(BAD));
      expect(rawRows()).toBe(2);
    });

    it('is refused when dated before the commit\'s date, however late an earlier amended row was dated', () => {
      const store = committedStore();
      expect(store.addOrderStep(amendOn('2026-11-20'))).toBe('added');
      expect(() => store.addOrderStep(amendOn('2026-11-17', { maxCost: 900_000 }))).toThrow(new Error(BAD));
      expect(rawRows()).toBe(2);
    });

    it.each([
      ['the commit\'s own day', '2026-11-18'],
      ['the day after', '2026-11-19'],
      ['two days after', '2026-11-20'],
      ['a month after', '2026-12-18'],
    ])('writes an amended row dated %s', (_name, date) => {
      const store = committedStore();
      expect(store.addOrderStep(amendOn(date))).toBe('added');
      expect(rawRows()).toBe(2);
      expect(store.orderSteps(KEY)[1]).toMatchObject({ kind: 'amended', localDate: date });
    });

    it('dates an amended row against its own order\'s commit, not another order\'s', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-19' }));
      expect(store.addOrderStep(amendOn('2026-11-18'))).toBe('added'); // KEY was committed for 11-18
      expect(() => store.addOrderStep(amendOn('2026-11-18', { orderKey: KEY2 }))).toThrow(new Error(BAD)); // KEY2 for 11-19
      expect(store.addOrderStep(amendOn('2026-11-19', { orderKey: KEY2 }))).toBe('added');
      expect(rawRows()).toBe(4);
    });

    it('compares with the largest of the commit and every amended row, not the latest', () => {
      const store = committedStore();
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 7_000 }))).toBe('added');
      expect(store.addOrderStep(amend({ maxCost: 550_000, maxFee: 9_000 }))).toBe('added'); // the fee is above every earlier one
      expect(rawRows()).toBe(3);
      // the latest row is (550,000, 9,000); the largest cost is 600,000 (an earlier row) and the largest fee 9,000
      expect(store.addOrderStep(amend({ maxCost: 590_000, maxFee: 7_000 }))).toBe('repeat'); // above the latest's cost, not the largest
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 9_000 }))).toBe('repeat');
      expect(store.addOrderStep(amend({ maxCost: 560_000, maxFee: 8_500 }))).toBe('repeat');
      expect(store.addOrderStep(amend({ maxCost: 600_001, maxFee: 0 }))).toBe('added');
      expect(store.addOrderStep(amend({ maxCost: 0, maxFee: 9_001 }))).toBe('added');
      expect(rawRows()).toBe(5);
    });

    it('a lower amended row never lowers what is compared (a later amend back below stays a repeat)', () => {
      const store = committedStore();
      expect(store.addOrderStep(amend({ maxCost: 900_000, maxFee: 20_000 }))).toBe('added');
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000 }))).toBe('repeat');
      expect(store.addOrderStep(amend({ maxCost: 900_000, maxFee: 20_000 }))).toBe('repeat');
      expect(store.addOrderStep(amend({ maxCost: 900_001, maxFee: 20_000 }))).toBe('added');
      expect(rawRows()).toBe(3);
    });

    it('compares per order (another order\'s amended rows do not count)', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2 }));
      expect(store.addOrderStep(amend({ orderKey: KEY2, maxCost: 900_000, maxFee: 20_000 }))).toBe('added');
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000 }))).toBe('added');
      expect(rawRows()).toBe(4);
    });

    it.each<[string, OrderStepInput]>([
      ['refused', step('refused', { code: 'a' })],
      ['canceled', step('canceled')],
      ['executed', step('executed')],
    ])('answers after-end once the order has %s, writing the row', (_name, ending) => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(ending);
      expect(rawRows()).toBe(3);
      expect(store.addOrderStep(amend())).toBe('after-end');
      expect(rawRows()).toBe(4);
      const row = raw((db) => db.prepare("SELECT * FROM order_events WHERE kind = 'amended'").get()) as Record<string, unknown>;
      expect(row).toMatchObject({ order_key: KEY, yes_price: 6000, count: 150, max_cost: 600_000, max_fee: 8_000 });
      expect(row['order_id']).toBeNull();
      expect(row['code']).toBeNull();
    });

    it('after the end, an amended row that raises nothing is a repeat and writes nothing', () => {
      const store = committedStore();
      store.addOrderStep(step('executed'));
      expect(store.addOrderStep(same({ maxCost: 500_000, maxFee: 7_000 }))).toBe('repeat');
      expect(store.addOrderStep(same({ maxCost: 499_999, maxFee: 0 }))).toBe('repeat');
      expect(rawRows()).toBe(2);
    });

    it('after the end, the second amend is added or repeated by the same rule', () => {
      const store = committedStore();
      store.addOrderStep(step('canceled'));
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 7_000 }))).toBe('after-end');
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 7_000 }))).toBe('repeat');
      expect(store.addOrderStep(amend({ maxCost: 600_000, maxFee: 7_001 }))).toBe('after-end');
      expect(rawRows()).toBe(4);
    });

    it('answers added, not after-end, for an order that has not ended (an unknown or cancel-asked one)', () => {
      const store = committedStore();
      store.addOrderStep(step('unknown'));
      expect(store.addOrderStep(amend())).toBe('added');
      store.addOrderStep(step('cancel-asked'));
      expect(store.addOrderStep(amend({ maxCost: 700_000 }))).toBe('added');
    });

    it('is not answered other-order-id even when the order named two IDs', () => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(step('accepted', { orderId: 'K-2' }));
      expect(store.addOrderStep(amend())).toBe('added');
    });
  });

  describe('the order\'s state', () => {
    it('stays committed after an amended row', () => {
      const store = committedStore();
      store.addOrderStep(amend());
      expect(store.getOrder(KEY)).toMatchObject({ state: 'committed', stateAtMs: T0 });
      expect(store.getOrder(KEY)?.code).toBeUndefined();
      expect(store.openOrders().map((o) => [o.orderKey, o.state, o.stateAtMs])).toEqual([[KEY, 'committed', T0]]);
    });

    it('stays accepted, with its time and order ID, after an amended row', () => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1', atMs: 1_800_000_001_000 }));
      store.addOrderStep(amend({ atMs: T0 + 9_000 }));
      const o = store.getOrder(KEY);
      expect(o).toMatchObject({ state: 'accepted', stateAtMs: 1_800_000_001_000, orderId: 'K-1' });
      expect(o?.code).toBeUndefined();
      expect(store.openOrders().map((x) => [x.orderKey, x.state, x.stateAtMs, x.orderId])).toEqual([[KEY, 'accepted', 1_800_000_001_000, 'K-1']]);
    });

    it('keeps an unknown, a refused code and a cancel-asked state after an amended row', () => {
      const a = committedStore();
      a.addOrderStep(step('unknown', { code: 'timeout' }));
      a.addOrderStep(amend());
      expect(a.getOrder(KEY)).toMatchObject({ state: 'unknown', stateAtMs: 1_800_000_001_000, code: 'timeout' });
      a.addOrderStep(step('cancel-asked', { atMs: 1_800_000_003_000 }));
      a.addOrderStep(amend({ maxCost: 700_000 }));
      expect(a.getOrder(KEY)).toMatchObject({ state: 'cancel-asked', stateAtMs: 1_800_000_003_000 });
    });

    it('an ended order keeps its ending row as the state after an amended row (later or earlier)', () => {
      const store = committedStore();
      store.addOrderStep(amend({ atMs: T0 + 500 }));
      store.addOrderStep(step('executed', { atMs: T0 + 5_000 }));
      store.addOrderStep(amend({ maxCost: 700_000, atMs: T0 + 9_000 }));
      expect(store.getOrder(KEY)).toMatchObject({ state: 'executed', stateAtMs: T0 + 5_000 });
      expect(store.openOrders()).toEqual([]);
    });

    it('a following accepted with the same order ID is still a repeat, and writes nothing', () => {
      const store = committedStore();
      expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
      expect(store.addOrderStep(amend())).toBe('added');
      expect(store.addOrderStep(step('accepted', { orderId: 'K-1', atMs: 1_800_000_009_000 }))).toBe('repeat');
      expect(rawRows()).toBe(3);
      expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'accepted', 'amended']);
    });

    it('a following accepted with another order ID is answered other-order-id', () => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(amend());
      expect(store.addOrderStep(step('accepted', { orderId: 'K-2' }))).toBe('other-order-id');
    });

    it('a step after only the commit and an amended row is compared with the commit, not the amended row', () => {
      const store = committedStore();
      store.addOrderStep(amend());
      expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('added');
      expect(store.addOrderStep(amend({ maxCost: 700_000 }))).toBe('added');
      expect(store.addOrderStep(step('accepted', { orderId: 'K-1' }))).toBe('repeat');
      expect(rawRows()).toBe(4);
    });

    it('an unknown after an unknown with an amended row between is a repeat; after an accepted one too', () => {
      const store = committedStore();
      store.addOrderStep(step('unknown'));
      store.addOrderStep(amend());
      expect(store.addOrderStep(step('unknown'))).toBe('repeat');
      expect(rawRows()).toBe(3);
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(amend({ maxCost: 700_000 }));
      expect(store.addOrderStep(step('unknown', { code: 'late_timeout' }))).toBe('repeat'); // accepted, so an unknown tells nothing new
      expect(store.getOrder(KEY)?.state).toBe('accepted');
    });

    it('a refused step after an amended row is written and ends the order', () => {
      const store = committedStore();
      store.addOrderStep(amend());
      expect(store.addOrderStep(step('refused', { code: 'a' }))).toBe('added');
      expect(store.getOrder(KEY)).toMatchObject({ state: 'refused', code: 'a' });
      expect(store.openOrders()).toEqual([]);
    });
  });

  describe('a resend commit (KaDesk\'s decision 25)', () => {
    it('is a repeat after the commit and an amended row (awaiting a resend)', () => {
      const store = committedStore();
      store.addOrderStep(amend());
      expect(store.commitOrder(order())).toBe('repeat');
      expect(rawRows()).toBe(2);
    });

    it('is a repeat after an unknown and an amended row (awaiting a resend)', () => {
      const store = committedStore();
      store.addOrderStep(step('unknown'));
      store.addOrderStep(amend());
      expect(store.commitOrder(order())).toBe('repeat');
      expect(rawRows()).toBe(3);
    });

    it('is a repeat with the commit\'s own facts, whatever the amended row counts (the key is not taken)', () => {
      const store = committedStore();
      store.addOrderStep(amend({ maxCost: 900_000, maxFee: 20_000 }));
      expect(store.commitOrder(order())).toBe('repeat');
      expect(() => store.commitOrder(order({ maxCost: 900_000 }))).toThrow(new Error(TAKEN));
      expect(() => store.commitOrder(order({ maxFee: 20_000 }))).toThrow(new Error(TAKEN));
      expect(() => store.commitOrder(order({ yesPrice: 6000 }))).toThrow(new Error(TAKEN));
    });

    it('is refused after an accepted row and an amended row (not awaiting a resend)', () => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1' }));
      store.addOrderStep(amend());
      expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
      expect(rawRows()).toBe(3);
    });

    it('is refused after the order has ended and an amended row followed', () => {
      const store = committedStore();
      store.addOrderStep(step('executed'));
      store.addOrderStep(amend());
      expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
    });

    it('is refused when the amended row follows a cancel-asked row', () => {
      const store = committedStore();
      store.addOrderStep(step('cancel-asked'));
      store.addOrderStep(amend());
      expect(() => store.commitOrder(order())).toThrow(new Error(NOT_AWAITING));
    });
  });

  describe('dayCost', () => {
    it('counts a bid at its largest maximum cost plus its largest maximum fee', () => {
      const store = committedStore();
      expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000);
    });

    it('counts an ask the same way', () => {
      const store = committedStore({ bookSide: 'ask' });
      expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000);
    });

    it('takes the largest cost and the largest fee separately, over several rows, not the latest', () => {
      const store = committedStore();
      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 5_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(607_000);
      store.addOrderStep(amend({ maxCost: 550_000, maxFee: 9_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(609_000);
      store.addOrderStep(amend({ maxCost: 400_000, maxFee: 12_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(612_000);
      store.addOrderStep(amend({ maxCost: 100_000, maxFee: 100 })); // raises nothing: a repeat
      expect(store.dayCost('2026-11-18', 0)).toBe(612_000);
    });

    it('does not lower the cost below the commit\'s (an amended row with only the fee raised)', () => {
      const store = committedStore();
      store.addOrderStep(amend({ maxCost: 100_000, maxFee: 9_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(509_000);
    });

    it('counts an immediate close at its largest fee only', () => {
      const store = committedStore({ immediateClose: true });
      expect(store.dayCost('2026-11-18', 0)).toBe(7_000);
      store.addOrderStep(amend({ maxCost: 900_000, maxFee: 7_000 })); // only the cost is raised, which an immediate close does not count
      expect(store.dayCost('2026-11-18', 0)).toBe(7_000);
      store.addOrderStep(amend({ maxCost: 100_000, maxFee: 9_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(9_000);
      store.addOrderStep(amend({ maxCost: 100_000, maxFee: 8_000 })); // both below the largest: a repeat
      expect(store.dayCost('2026-11-18', 0)).toBe(9_000);
    });

    it('counts an amended row written after the end', () => {
      const store = committedStore();
      store.addOrderStep(step('executed'));
      expect(store.addOrderStep(amend())).toBe('after-end');
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000);
    });

    it('counts each order once on its commit\'s date: two on one date, one on another', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2 }));
      store.commitOrder(order({ orderKey: KEY3, localDate: '2026-11-19', maxCost: 300_000, maxFee: 4_000 }));
      expect(store.dayCost('2026-11-18', 0)).toBe(1_014_000);
      expect(store.dayCost('2026-11-19', 0)).toBe(304_000);

      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000 })); // KEY: 608,000
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000 + 507_000);
      expect(store.dayCost('2026-11-19', 0)).toBe(304_000);

      store.addOrderStep(amendOn('2026-11-19', { orderKey: KEY3, maxCost: 700_000, maxFee: 9_000 })); // KEY3: 709,000
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000 + 507_000);
      expect(store.dayCost('2026-11-19', 0)).toBe(709_000);

      store.addOrderStep(amend({ orderKey: KEY2, maxCost: 510_000, maxFee: 7_000 })); // KEY2: 517,000
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000 + 517_000);
      expect(store.dayCost('2026-11-20', 0)).toBe(0);
    });

    it('an amended row counts against its own local date, not its time\'s date', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-19', maxCost: 1, maxFee: 1 }));
      store.addOrderStep(amend({ atMs: atOn('2026-11-19') })); // made on the 19th (UTC), but dated the 18th: KEY's own day
      expect(store.dayCost('2026-11-19', 0)).toBe(2);
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000);
    });

    it('mixes immediate closes and others on one date', () => {
      const store = committedStore({ immediateClose: true });
      store.commitOrder(order({ orderKey: KEY2 }));
      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000 })); // KEY, immediate: 8,000
      store.addOrderStep(amend({ orderKey: KEY2, maxCost: 600_000, maxFee: 8_000 })); // KEY2: 608,000
      expect(store.dayCost('2026-11-18', 0)).toBe(616_000);
    });

    // KaDesk's decision 28 point 2: each day counts how much an order's largest max cost and largest max fee grew that day.
    const D = '2026-11-18';
    const D1 = '2026-11-19';
    const D2 = '2026-11-20';
    const D3 = '2026-11-21';

    it('counts a raise on the commit\'s day with the commit: the largest on the day', () => {
      const store = committedStore(); // 500,000 and 7,000 on D
      expect(store.addOrderStep(amendOn(D, { maxCost: 600_000, maxFee: 7_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(607_000);
      expect(store.addOrderStep(amendOn(D, { maxCost: 600_000, maxFee: 8_500 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(608_500);
      expect(store.dayCost(D1, 0)).toBe(0);
    });

    it('counts the rise on each later day, and keeps the earlier days as they were', () => {
      const store = committedStore(); // 500,000 and 7,000 on D
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.addOrderStep(amendOn(D, { maxCost: 600_000, maxFee: 8_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(608_000); // 600,000 + 8,000
      expect(store.dayCost(D1, 0)).toBe(0);

      expect(store.addOrderStep(amendOn(D1, { maxCost: 800_000, maxFee: 9_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(608_000); // stays on the 600,000-based figure
      expect(store.dayCost(D1, 0)).toBe(201_000); // (800,000 - 600,000) + (9,000 - 8,000)
      expect(store.dayCost(D2, 0)).toBe(0);

      // a raise of the fee alone: the cost part is 0 (it is not lowered to the row's own 300,000)
      expect(store.addOrderStep(amendOn(D2, { maxCost: 300_000, maxFee: 12_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(608_000);
      expect(store.dayCost(D1, 0)).toBe(201_000);
      expect(store.dayCost(D2, 0)).toBe(3_000); // 0 + (12,000 - 9,000)
      expect(store.dayCost(D3, 0)).toBe(0);
      expect(store.dayCost('2026-11-17', 0)).toBe(0);

      // summed over the days an order counts at its largest once
      expect(store.dayCost(D, 0) + store.dayCost(D1, 0) + store.dayCost(D2, 0)).toBe(812_000);
      expect(store.getOrder(KEY)).toMatchObject({ countedCost: 800_000, countedFee: 12_000, maxCost: 500_000, maxFee: 7_000 });
    });

    it('counts a raise of the cost alone on a later day as the cost rise only', () => {
      const store = committedStore();
      expect(store.addOrderStep(amendOn(D1, { maxCost: 650_000, maxFee: 7_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(150_000);
    });

    it('counts the rise on a later day against the commit alone when no row was dated between', () => {
      const store = committedStore();
      expect(store.addOrderStep(amendOn(D2, { maxCost: 800_000, maxFee: 9_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(0);
      expect(store.dayCost(D2, 0)).toBe(302_000);
    });

    it('counts several raises on one later day as one rise over what the earlier days had', () => {
      const store = committedStore();
      store.addOrderStep(amendOn(D1, { maxCost: 700_000, maxFee: 8_000 }));
      expect(store.dayCost(D1, 0)).toBe(201_000);
      store.addOrderStep(amendOn(D1, { maxCost: 800_000, maxFee: 9_000 }));
      expect(store.dayCost(D1, 0)).toBe(302_000);
      store.addOrderStep(amendOn(D1, { maxCost: 650_000, maxFee: 10_000 })); // a lower cost; only the fee raises
      expect(store.dayCost(D1, 0)).toBe(303_000); // (800,000 - 500,000) + (10,000 - 7,000)
      expect(store.dayCost(D, 0)).toBe(507_000);
    });

    it('counts a later-written row dated an earlier day on that day, and takes the later day\'s rise over it', () => {
      const store = committedStore(); // 500,000 and 7,000 on D
      store.addOrderStep(amendOn(D1, { maxCost: 800_000, maxFee: 8_000 }));
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(301_000);
      // written after it, dated before it: it raises the fee (9,000 over 8,000), so it is written
      expect(store.addOrderStep(amendOn(D, { maxCost: 600_000, maxFee: 9_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(609_000); // 600,000 + 9,000
      expect(store.dayCost(D1, 0)).toBe(200_000); // (800,000 - 600,000) + (9,000 - 9,000)
      expect(store.dayCost(D, 0) + store.dayCost(D1, 0)).toBe(809_000);
    });

    it('counts an immediate close\'s raise on a later day as its fee rise only', () => {
      const store = committedStore({ immediateClose: true }); // fee 7,000 on D
      expect(store.dayCost(D, 0)).toBe(7_000);
      // the cost rises, the fee does not (the row is written for its price and count too): nothing counts on D1
      expect(store.addOrderStep(amendOn(D1, { maxCost: 900_000, maxFee: 7_000 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(7_000);
      expect(store.dayCost(D1, 0)).toBe(0);
      expect(store.addOrderStep(amendOn(D1, { maxCost: 100_000, maxFee: 9_500 }))).toBe('added');
      expect(store.dayCost(D, 0)).toBe(7_000);
      expect(store.dayCost(D1, 0)).toBe(2_500);
      expect(store.addOrderStep(amendOn(D2, { maxCost: 2_000_000, maxFee: 9_500 }))).toBe('added');
      expect(store.dayCost(D2, 0)).toBe(0);
      expect(store.addOrderStep(amendOn(D2, { maxCost: 2_000_000, maxFee: 10_000 }))).toBe('added');
      expect(store.dayCost(D2, 0)).toBe(500);
      expect(store.dayCost(D, 0) + store.dayCost(D1, 0) + store.dayCost(D2, 0)).toBe(10_000);
    });

    it('counts an immediate close\'s raise on its commit\'s day as the fee rise only', () => {
      const store = committedStore({ immediateClose: true });
      store.addOrderStep(amendOn(D, { maxCost: 900_000, maxFee: 8_000 }));
      expect(store.dayCost(D, 0)).toBe(8_000);
    });

    it('counts an order raised on the day another order is committed beside that order\'s own', () => {
      const store = committedStore(); // KEY: 500,000 and 7,000 on D
      store.commitOrder(order({ orderKey: KEY2, localDate: D1, maxCost: 300_000, maxFee: 4_000 }));
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(304_000);

      store.addOrderStep(amendOn(D1, { maxCost: 800_000, maxFee: 9_000 })); // KEY raised on D1
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(606_000); // KEY2's 304,000 + KEY's (300,000 + 2,000)

      store.addOrderStep(amendOn(D1, { orderKey: KEY2, maxCost: 350_000, maxFee: 5_000 })); // KEY2 raised on its own day
      expect(store.dayCost(D1, 0)).toBe(657_000); // KEY2's 355,000 + KEY's 302,000

      store.addOrderStep(amendOn(D2, { orderKey: KEY2, maxCost: 400_000, maxFee: 6_000 })); // KEY2 raised the day after
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(657_000);
      expect(store.dayCost(D2, 0)).toBe(51_000);
      expect(store.dayCost(D, 0) + store.dayCost(D1, 0) + store.dayCost(D2, 0)).toBe(507_000 + 355_000 + 302_000 + 51_000);
    });

    it('counts a raise written after the order ended on the day it is dated', () => {
      const store = committedStore();
      store.addOrderStep(step('executed'));
      expect(store.addOrderStep(amendOn(D1, { maxCost: 800_000, maxFee: 7_000 }))).toBe('after-end');
      expect(store.dayCost(D, 0)).toBe(507_000);
      expect(store.dayCost(D1, 0)).toBe(300_000);
    });

    it('is still 0 for a day no order was committed on or raised on', () => {
      const store = committedStore();
      store.addOrderStep(amendOn(D2));
      expect(store.dayCost(D1, 0)).toBe(0);
      expect(store.dayCost(D3, 0)).toBe(0);
    });
  });

  describe('getOrder and openOrders', () => {
    it('give the counted amounts equal to the commit\'s when nothing was amended', () => {
      const store = committedStore();
      expect(store.getOrder(KEY)).toMatchObject({ countedCost: 500_000, countedFee: 7_000, largestPaid: 5000, largestCount: 100 });
      expect(store.openOrders()[0]).toMatchObject({ countedCost: 500_000, countedFee: 7_000, largestPaid: 5000, largestCount: 100 });
    });

    it('give the largest cost and fee among the commit and amended rows, and the commit\'s own maxCost and maxFee', () => {
      const store = committedStore();
      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 5_000 }));
      store.addOrderStep(amend({ maxCost: 550_000, maxFee: 9_000 }));
      const o = store.getOrder(KEY);
      expect(o).toMatchObject({ countedCost: 600_000, countedFee: 9_000, maxCost: 500_000, maxFee: 7_000, yesPrice: 5000, count: 100 });
      expect(store.openOrders()[0]).toMatchObject({ countedCost: 600_000, countedFee: 9_000, maxCost: 500_000, maxFee: 7_000, yesPrice: 5000, count: 100 });
    });

    it('give a lower amended row\'s money no say (the commit\'s stay the largest)', () => {
      const store = committedStore();
      store.addOrderStep(amend({ maxCost: 400_000, maxFee: 9_000 })); // fee raised, cost lower
      expect(store.getOrder(KEY)).toMatchObject({ countedCost: 500_000, countedFee: 9_000 });
    });

    it('give the largest price paid for a bid: the highest yes price, not the latest', () => {
      const store = committedStore();
      store.addOrderStep(amend({ yesPrice: 6000, maxCost: 600_000 }));
      store.addOrderStep(amend({ yesPrice: 4000, maxCost: 700_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(6000);
      store.addOrderStep(amend({ yesPrice: 9999, maxCost: 800_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(9999);
    });

    it('give the commit\'s price paid for a bid when every amended row is lower', () => {
      const store = committedStore();
      store.addOrderStep(amend({ yesPrice: 4000, maxCost: 700_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(5000);
    });

    it('give the largest price paid for an ask: 10000 less the lowest yes price', () => {
      const store = committedStore({ bookSide: 'ask' });
      expect(store.getOrder(KEY)?.largestPaid).toBe(5000); // 10000 - 5000
      store.addOrderStep(amend({ yesPrice: 4500, maxCost: 600_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(5500);
      store.addOrderStep(amend({ yesPrice: 4000, maxCost: 700_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(6000);
      store.addOrderStep(amend({ yesPrice: 7000, maxCost: 800_000 })); // a higher yes price pays less for an ask
      expect(store.getOrder(KEY)?.largestPaid).toBe(6000);
      expect(store.openOrders()[0]?.largestPaid).toBe(6000);
    });

    it('give the commit\'s price paid for an ask when every amended row pays less', () => {
      const store = committedStore({ bookSide: 'ask', yesPrice: 1234 });
      expect(store.getOrder(KEY)?.largestPaid).toBe(8766);
      store.addOrderStep(amend({ yesPrice: 6000, maxCost: 600_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(8766);
      store.addOrderStep(amend({ yesPrice: 1, maxCost: 700_000 }));
      expect(store.getOrder(KEY)?.largestPaid).toBe(9999);
    });

    it('give the largest count, not the latest, and the commit\'s when every amended row is smaller', () => {
      const store = committedStore();
      store.addOrderStep(amend({ count: 50, maxCost: 600_000 }));
      expect(store.getOrder(KEY)?.largestCount).toBe(100);
      store.addOrderStep(amend({ count: 250, maxCost: 700_000 }));
      store.addOrderStep(amend({ count: 150, maxCost: 800_000 }));
      expect(store.getOrder(KEY)).toMatchObject({ largestCount: 250, count: 100 });
      expect(store.openOrders()[0]).toMatchObject({ largestCount: 250, count: 100 });
    });

    it('give the largest price paid of the order\'s own rows, whatever another order pays (a bid, an ask)', () => {
      const store = committedStore(); // bid, pays 5000
      store.commitOrder(order({ orderKey: KEY2, bookSide: 'ask', yesPrice: 4000 })); // pays 6000
      store.commitOrder(order({ orderKey: KEY3, yesPrice: 9000 })); // a bid paying 9000
      store.addOrderStep(amend({ orderKey: KEY2, yesPrice: 500, maxCost: 600_000 })); // pays 9500
      expect(store.getOrder(KEY)?.largestPaid).toBe(5000);
      expect(store.getOrder(KEY2)?.largestPaid).toBe(9500);
      expect(store.getOrder(KEY3)?.largestPaid).toBe(9000);
      expect(store.openOrders().map((o) => o.largestPaid)).toEqual([5000, 9500, 9000]);
    });

    it('give each order its own amounts, in commit order, and leave an ended order out of openOrders', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2, bookSide: 'ask', yesPrice: 3000, count: 10, maxCost: 100_000, maxFee: 1_000 }));
      store.commitOrder(order({ orderKey: KEY3 }));
      store.addOrderStep(amend({ maxCost: 600_000, maxFee: 8_000, count: 300 }));
      store.addOrderStep(amend({ orderKey: KEY2, yesPrice: 2000, count: 20, maxCost: 200_000, maxFee: 2_000 }));
      store.addOrderStep(step('executed', { orderKey: KEY3 }));
      store.addOrderStep(amend({ orderKey: KEY3, maxCost: 900_000 }));
      expect(store.openOrders().map((o) => [o.orderKey, o.countedCost, o.countedFee, o.largestPaid, o.largestCount])).toEqual([
        [KEY, 600_000, 8_000, 6000, 300],
        [KEY2, 200_000, 2_000, 8000, 20],
      ]);
      expect(store.getOrder(KEY3)).toMatchObject({ state: 'executed', countedCost: 900_000, countedFee: 8_000 });
    });
  });

  describe('orderSteps', () => {
    it('gives an amended row with its four amounts and its local date and without an order ID or code, in order', () => {
      const store = committedStore();
      store.addOrderStep(step('accepted', { orderId: 'K-1', atMs: T0 + 1_000 }));
      store.addOrderStep(amend({ yesPrice: 6000, count: 150, maxCost: 600_000, maxFee: 8_000, atMs: T0 + 2_000, localDate: '2026-11-18' }));
      store.addOrderStep(amend({ yesPrice: 4000, count: 90, maxCost: 650_000, maxFee: 7_500, atMs: T0 + 3_000, localDate: '2026-11-19' }));
      store.addOrderStep(step('canceled', { atMs: T0 + 4_000 }));
      expect(store.orderSteps(KEY)).toStrictEqual([
        { kind: 'committed', atMs: T0 },
        { kind: 'accepted', atMs: T0 + 1_000, orderId: 'K-1' },
        { kind: 'amended', atMs: T0 + 2_000, yesPrice: 6000, count: 150, maxCost: 600_000, maxFee: 8_000, localDate: '2026-11-18' },
        { kind: 'amended', atMs: T0 + 3_000, yesPrice: 4000, count: 90, maxCost: 650_000, maxFee: 7_500, localDate: '2026-11-19' },
        { kind: 'canceled', atMs: T0 + 4_000 },
      ]);
    });

    it('gives an after-end amended row too, and none for a repeat', () => {
      const store = committedStore();
      store.addOrderStep(step('executed', { atMs: 1_800_000_001_000 }));
      store.addOrderStep(amend());
      store.addOrderStep(amend());
      expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'executed', 'amended']);
    });

    it('gives only the asked order\'s rows', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2 }));
      store.addOrderStep(amend({ orderKey: KEY2 }));
      expect(store.orderSteps(KEY)).toStrictEqual([{ kind: 'committed', atMs: T0 }]);
      expect(store.orderSteps(KEY2).map((e) => e.kind)).toEqual(['committed', 'amended']);
    });
  });

  describe('latestLocalDate and the date a new commit may take', () => {
    it('takes an amended row dated after every commit', () => {
      const store = committedStore(); // dated 2026-11-18
      expect(store.latestLocalDate()).toBe('2026-11-18');
      expect(store.addOrderStep(amendOn('2026-11-19'))).toBe('added');
      expect(store.latestLocalDate()).toBe('2026-11-19');
      expect(store.addOrderStep(amendOn('2026-11-20', { maxCost: 700_000 }))).toBe('added');
      expect(store.latestLocalDate()).toBe('2026-11-20');
    });

    it('is not moved back by an amended row dated before the latest, or by one that is only a repeat', () => {
      const store = committedStore();
      store.addOrderStep(amendOn('2026-11-19'));
      expect(store.addOrderStep(amendOn('2026-11-18', { maxCost: 700_000 }))).toBe('added');
      expect(store.latestLocalDate()).toBe('2026-11-19');
      expect(store.addOrderStep(same({ atMs: atOn('2026-11-20'), localDate: '2026-11-20' }))).toBe('repeat'); // raises nothing: not written
      expect(store.latestLocalDate()).toBe('2026-11-19');
    });

    it('takes an amended row written after the order ended', () => {
      const store = committedStore();
      store.addOrderStep(step('executed'));
      expect(store.addOrderStep(amendOn('2026-11-19'))).toBe('after-end');
      expect(store.latestLocalDate()).toBe('2026-11-19');
    });

    it('takes the latest of the commits and the amended rows over several orders', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-19' }));
      expect(store.latestLocalDate()).toBe('2026-11-19');
      store.addOrderStep(amendOn('2026-11-21', { orderKey: KEY2 }));
      expect(store.latestLocalDate()).toBe('2026-11-21');
    });

    it('refuses a commit dated before an amended row\'s date, and takes one on that date or after', () => {
      const store = committedStore();
      store.addOrderStep(amendOn('2026-11-20'));
      // the other commit is dated on its own UTC date, and so within a day of its time
      expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-18' }))).toThrow(new Error(DATED_BEFORE));
      expect(() => store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-19' }))).toThrow(new Error(DATED_BEFORE));
      expect(rawRows()).toBe(2);
      expect(store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-20' }))).toBe('committed');
      expect(store.commitOrder(order({ orderKey: KEY3, localDate: '2026-11-21' }))).toBe('committed');
      expect(rawRows()).toBe(4);
    });

    it('refuses a commit dated before an amended row\'s date even when every commit is earlier', () => {
      const store = committedStore();
      store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-19' }));
      store.addOrderStep(amendOn('2026-11-22', { orderKey: KEY2 }));
      expect(() => store.commitOrder(order({ orderKey: KEY3, localDate: '2026-11-21' }))).toThrow(new Error(DATED_BEFORE));
      expect(store.commitOrder(order({ orderKey: KEY3, localDate: '2026-11-22' }))).toBe('committed');
    });

    it('takes an amended row\'s date into the rule only once it is written (a repeat does not move it)', () => {
      const store = committedStore();
      expect(store.addOrderStep(same({ atMs: atOn('2026-11-20'), localDate: '2026-11-20' }))).toBe('repeat');
      expect(store.commitOrder(order({ orderKey: KEY2, localDate: '2026-11-18' }))).toBe('committed');
    });

    it('still answers repeat to the same commit again after a later-dated amended row (the date rule is for a new commit)', () => {
      const store = committedStore();
      store.addOrderStep(amendOn('2026-11-20'));
      expect(store.commitOrder(order())).toBe('repeat');
      expect(rawRows()).toBe(2);
    });
  });

  describe('the rows are append-only', () => {
    it('refuses a raw UPDATE and DELETE of an amended row', () => {
      const store = committedStore();
      store.addOrderStep(amend());
      raw((db) => {
        expect(() => db.exec("UPDATE order_events SET max_cost = 0 WHERE kind = 'amended'")).toThrow(/append-only/);
        expect(() => db.exec("DELETE FROM order_events WHERE kind = 'amended'")).toThrow(/append-only/);
      });
      expect(store.dayCost('2026-11-18', 0)).toBe(608_000);
    });
  });
});

describe('the environment column', () => {
  function environments(file: string): string[] {
    const db = new DatabaseSync(file);
    try {
      return (db.prepare('SELECT environment FROM order_events ORDER BY id').all() as Array<{ environment: string }>).map((r) => r.environment);
    } finally {
      db.close();
    }
  }

  it('a production store writes production for a commit and for a step', () => {
    const file = tmp.file('prod', 'ledger.db');
    const store = LedgerStore.open(file, 'production');
    opened.push(store);
    store.commitOrder(order());
    store.addOrderStep(step('unknown'));
    expect(environments(file)).toEqual(['production', 'production']);
  });
});

describe('the rows are append-only', () => {
  function withRaw(work: (db: DatabaseSync) => void): void {
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
    try {
      work(db);
    } finally {
      db.close();
    }
  }

  it('refuses a raw UPDATE and DELETE of a commit and of a step', () => {
    const store = open();
    store.commitOrder(order());
    store.addOrderStep(step('accepted', { orderId: 'K-1' }));
    withRaw((db) => {
      expect(() => db.exec('UPDATE order_events SET max_cost = 0')).toThrow(/append-only/);
      expect(() => db.exec("UPDATE order_events SET kind = 'executed' WHERE kind = 'accepted'")).toThrow(/append-only/);
      expect(() => db.exec('DELETE FROM order_events')).toThrow(/append-only/);
      expect(() => db.exec("DELETE FROM order_events WHERE kind = 'accepted'")).toThrow(/append-only/);
      expect((db.prepare('SELECT COUNT(*) AS n FROM order_events').get() as { n: number }).n).toBe(2);
    });
    expect(store.getOrder(KEY)).toMatchObject({ maxCost: 500_000, state: 'accepted' });
    expect(store.dayCost('2026-11-18', 0)).toBe(507_000);
  });

  it('refuses a raw row with an environment the check does not know', () => {
    const store = open();
    store.commitOrder(order());
    const insert = (environment: string): string =>
      `INSERT INTO order_events (order_key, environment, kind, at_ms, source, subaccount, ticker, event_ticker, book_side, yes_price, count, immediate_close, max_cost, max_fee, local_date)
       VALUES ('${KEY2}', '${environment}', 'committed', 1, 'improvedbroccoli', 0, 'T', 'E', 'bid', 1, 1, 0, 1, 1, '2026-11-18')`;
    withRaw((db) => {
      expect(() => db.exec(insert('staging'))).toThrow();
      expect((db.prepare('SELECT COUNT(*) AS n FROM order_events').get() as { n: number }).n).toBe(1);
      // the same row with a known environment is taken, so the refusal above was the environment's
      db.exec(insert('production'));
      expect((db.prepare('SELECT COUNT(*) AS n FROM order_events').get() as { n: number }).n).toBe(2);
    });
  });

  it('refuses a raw second commit of the same key', () => {
    const store = open();
    store.commitOrder(order());
    withRaw((db) => {
      expect(() =>
        db.exec(
          `INSERT INTO order_events (order_key, environment, kind, at_ms, source, subaccount, ticker, event_ticker, book_side, yes_price, count, immediate_close, max_cost, max_fee, local_date)
           VALUES ('${KEY}', 'production', 'committed', 1, 'improvedbroccoli', 0, 'T', 'E', 'bid', 1, 1, 0, 1, 1, '2026-11-18')`,
        ),
      ).toThrow();
    });
    expect(rawRows()).toBe(1);
  });
});
