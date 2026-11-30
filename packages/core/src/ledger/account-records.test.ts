import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReadAuth } from '../kalshi/client';
import { AccountRecords, type AccountRecordsOptions, type RecordsClient, type RecordsLedger, type RecordsPageLike } from './account-records';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';
import type { AddRecordResult, LedgerRecordInput, RecordKind } from './types';

// The account-records reader against a fake client, a fake ledger and fake timers: everything here is synthetic.

const MARK = 'ZZ-MARKER-7731';
const AUTH = { signer: {}, keyId: 'synthetic-key' } as unknown as ReadAuth;
const HOUR = 3_600_000;
const NOT_READY = 'the ledger is not ready';

type Pages = Array<RecordsPageLike | Error>;

class FakeClient implements RecordsClient {
  settlements: Record<number, Pages> = {};
  deposits: Pages = [{ items: [], cursor: '' }];
  withdrawals: Pages = [{ items: [], cursor: '' }];
  credits: Pages = [{ items: [], cursor: '' }];
  subTransfers: Pages = [{ items: [], cursor: '' }];
  intTransfers: Pages = [{ items: [], cursor: '' }];
  calls: string[] = [];
  queries: Array<{ list: string; q: Record<string, unknown> }> = [];
  hold?: Promise<void>;

  private async serve(list: string, pages: Pages, q: { cursor?: string }): Promise<RecordsPageLike> {
    this.calls.push(list);
    this.queries.push({ list, q: { ...q } });
    if (this.hold) await this.hold;
    const i = q.cursor ? Number(q.cursor.slice(1)) : 0;
    const page = pages[i] ?? { items: [], cursor: '' };
    if (page instanceof Error) throw page;
    return { items: page.items, cursor: page.cursor };
  }
  /** What the account says it has; an Error makes the call fail. */
  accountSubaccounts: number[] | Error = [0];
  subaccountNumbers = vi.fn(async (_a: ReadAuth) => {
    if (this.accountSubaccounts instanceof Error) throw this.accountSubaccounts;
    return this.accountSubaccounts;
  });
  settlementsPage = vi.fn((_a: ReadAuth, q: { subaccount: number; minTs?: number; cursor?: string }) =>
    this.serve(`settlements:${q.subaccount}`, this.settlements[q.subaccount] ?? [{ items: [], cursor: '' }], q),
  );
  depositsPage = vi.fn((_a: ReadAuth, q: { cursor?: string }) => this.serve('deposits', this.deposits, q));
  withdrawalsPage = vi.fn((_a: ReadAuth, q: { cursor?: string }) => this.serve('withdrawals', this.withdrawals, q));
  creditHistoryPage = vi.fn((_a: ReadAuth, q: { minTs?: number; cursor?: string }) => this.serve('credits', this.credits, q));
  subaccountTransfersPage = vi.fn((_a: ReadAuth, q: { cursor?: string }) => this.serve('subaccount transfers', this.subTransfers, q));
  internalTransfersPage = vi.fn((_a: ReadAuth, q: { cursor?: string }) => this.serve('internal transfers', this.intTransfers, q));
}

class FakeLedger implements RecordsLedger {
  ready = true;
  subaccounts = [0];
  latest: Record<string, number | undefined> = {};
  results: AddRecordResult[] = [];
  /** Throws on the n-th addRecord (1-based) with this error. */
  failAt?: { n: number; error: Error };
  added: LedgerRecordInput[] = [];
  addRecord = vi.fn(async (input: LedgerRecordInput): Promise<AddRecordResult> => {
    const n = this.added.length + 1;
    this.added.push(input);
    if (this.failAt && this.failAt.n === n) throw this.failAt.error;
    return this.results.shift() ?? 'added';
  });
  latestRecordTimeMs = vi.fn(async (kind: RecordKind, subaccount?: number) => this.latest[subaccount === undefined ? kind : `${kind}:${subaccount}`]);
  fillSubaccounts = vi.fn(async () => this.subaccounts);
  isReady = vi.fn(() => this.ready);
}

let client: FakeClient;
let ledger: FakeLedger;
let lines: string[];
let auth: ReadAuth | undefined;
let clock: number;

function make(over: Partial<AccountRecordsOptions> = {}): AccountRecords {
  return new AccountRecords({ client, ledger, auth: () => auth, log: (l) => lines.push(l), now: () => clock, ...over });
}

const settlement = (ticker: string, settledTime = '2026-03-01T12:00:00Z'): Record<string, unknown> => ({
  ticker,
  settled_time: settledTime,
  market_result: 'yes',
  note: MARK,
});

beforeEach(() => {
  vi.useFakeTimers();
  client = new FakeClient();
  ledger = new FakeLedger();
  lines = [];
  auth = AUTH;
  clock = 1_700_000_000_000;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('AccountRecords schedule', () => {
  it('runs a first round after the first delay, then every hour', async () => {
    const r = make();
    r.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(client.depositsPage).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.depositsPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(client.depositsPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.depositsPage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(client.depositsPage).toHaveBeenCalledTimes(3);
    r.stop();
  });

  it('never runs two rounds at once: runNow returns the one in flight', async () => {
    let release!: () => void;
    client.hold = new Promise<void>((res) => (release = res));
    const r = make();
    const a = r.runNow();
    const b = r.runNow();
    expect(b).toBe(a);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.settlementsPage).toHaveBeenCalledTimes(1);
    release();
    await a;
    expect(client.settlementsPage).toHaveBeenCalledTimes(1);
    await r.runNow();
    expect(client.settlementsPage).toHaveBeenCalledTimes(2);
  });

  it('does not start a timed round while one is in flight', async () => {
    let release!: () => void;
    client.hold = new Promise<void>((res) => (release = res));
    const r = make({ firstDelayMs: 10, everyMs: 100 });
    r.start();
    await vi.advanceTimersByTimeAsync(10 + 500);
    expect(client.settlementsPage).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    r.stop();
  });

  it('stop clears the timers', async () => {
    const r = make();
    r.start();
    r.stop();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(client.settlementsPage).not.toHaveBeenCalled();
  });

  it('stop ends a round in flight: it writes and says nothing more', async () => {
    let release!: () => void;
    client.hold = new Promise<void>((res) => (release = res));
    client.settlements[0] = [{ items: [settlement('T1')], cursor: '' }];
    const r = make();
    const p = r.runNow();
    await vi.advanceTimersByTimeAsync(0);
    r.stop();
    release();
    await p;
    expect(ledger.addRecord).not.toHaveBeenCalled();
    expect(client.depositsPage).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('start again clears the earlier first timer: the first round comes one delay after the latest start', async () => {
    const r = make({ firstDelayMs: 100, everyMs: 1000 });
    r.start();
    await vi.advanceTimersByTimeAsync(50);
    r.start();
    await vi.advanceTimersByTimeAsync(99);
    expect(client.depositsPage).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.depositsPage).toHaveBeenCalledTimes(1);
    r.stop();
  });

  it('stop clears the hourly interval once it is running', async () => {
    const r = make({ firstDelayMs: 10, everyMs: 100 });
    r.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(client.depositsPage).toHaveBeenCalledTimes(1);
    r.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(client.depositsPage).toHaveBeenCalledTimes(1);
  });

  it('a throwing log callback cannot escape the round', async () => {
    client.deposits = [new Error('boom')];
    const r = make({
      log: () => {
        throw new Error('log failed');
      },
    });
    await expect(r.runNow()).resolves.toBeUndefined();
  });
});

describe('AccountRecords preconditions', () => {
  it('does nothing without a read key, and says nothing', async () => {
    auth = undefined;
    await make().runNow();
    expect(client.calls).toEqual([]);
    expect(ledger.addRecord).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('does nothing while the ledger is not ready, and runs again once it is', async () => {
    ledger.ready = false;
    const r = make();
    await r.runNow();
    expect(client.calls).toEqual([]);
    expect(lines).toEqual([]);
    ledger.ready = true;
    await r.runNow();
    expect(client.calls.length).toBeGreaterThan(0);
  });
});

describe('AccountRecords reading', () => {
  it('reads settlements per subaccount, then deposits, withdrawals, credits and the two transfer lists, in that order', async () => {
    ledger.subaccounts = [0, 2];
    await make().runNow();
    expect(client.calls).toEqual([
      'settlements:0',
      'settlements:2',
      'deposits',
      'withdrawals',
      'credits',
      'subaccount transfers',
      'internal transfers',
    ]);
  });

  it('reads both transfer lists in full: no minTs, even when records are kept', async () => {
    ledger.latest = { 'subaccount-transfer': 1_700_000_000_000, 'internal-transfer': 1_700_000_000_000 };
    await make().runNow();
    for (const list of ['subaccount transfers', 'internal transfers']) {
      expect(client.queries.find((x) => x.list === list)!.q).toEqual({ cursor: undefined });
    }
    expect(ledger.latestRecordTimeMs).not.toHaveBeenCalledWith('subaccount-transfer');
    expect(ledger.latestRecordTimeMs).not.toHaveBeenCalledWith('internal-transfer');
  });

  it('follows the cursor and stops at maxPages for each transfer list', async () => {
    client.subTransfers = [
      { items: [{ transfer_id: 's1' }], cursor: 'p1' },
      { items: [{ transfer_id: 's2' }], cursor: 'p2' },
      { items: [{ transfer_id: 's3' }], cursor: '' },
    ];
    client.intTransfers = [
      { items: [{ transfer_id: 'i1' }], cursor: 'p1' },
      { items: [{ transfer_id: 'i2' }], cursor: 'p2' },
      { items: [{ transfer_id: 'i3' }], cursor: '' },
    ];
    await make({ maxPages: 2 }).runNow();
    expect(client.queries.filter((x) => x.list === 'subaccount transfers').map((x) => x.q.cursor)).toEqual([undefined, 'p1']);
    expect(client.queries.filter((x) => x.list === 'internal transfers').map((x) => x.q.cursor)).toEqual([undefined, 'p1']);
    expect(ledger.added.map((a) => a.key)).toEqual(['s1', 's2', 'i1', 'i2']);
    expect(lines).toEqual([
      'ledger: subaccount transfers has more pages than one round reads; the rest next hour',
      'ledger: internal transfers has more pages than one round reads; the rest next hour',
      'ledger: account records read (4 new, 0 changed)',
    ]);
  });

  it('follows every page of a transfer list when under maxPages', async () => {
    client.intTransfers = [
      { items: [{ transfer_id: 'i1' }], cursor: 'p1' },
      { items: [{ transfer_id: 'i2' }], cursor: '' },
    ];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['i1', 'i2']);
  });

  it("reads settlements and credits from the latest kept time minus the margin, and from the records' start when there is none", async () => {
    ledger.subaccounts = [0, 1];
    ledger.latest = { 'settlement:0': 1_780_000_000_500, credit: 1_775_000_000_000 };
    await make({ marginMs: 7 * 24 * HOUR }).runNow();
    const q = (list: string) => client.queries.find((x) => x.list === list)!.q;
    expect(q('settlements:0').minTs).toBe(Math.floor((1_780_000_000_500 - 7 * 24 * HOUR) / 1000));
    expect(q('settlements:1').minTs).toBe(RECORDS_START_MIN_TS);
    expect(q('credits').minTs).toBe(Math.floor((1_775_000_000_000 - 7 * 24 * HOUR) / 1000));
    expect('minTs' in q('deposits')).toBe(false);
  });

  it('reads from a week before the latest kept time by default', async () => {
    ledger.latest = { 'settlement:0': 1_780_000_000_000, credit: 1_780_000_000_000 };
    await make().runNow();
    const expected = (1_780_000_000_000 - 7 * 24 * HOUR) / 1000;
    expect(client.queries.find((x) => x.list === 'settlements:0')!.q.minTs).toBe(expected);
    expect(client.queries.find((x) => x.list === 'credits')!.q.minTs).toBe(expected);
  });

  it("reads credits and settlements from one second before the records' start when nothing is kept, never from the beginning", async () => {
    await make().runNow();
    expect(client.queries.find((x) => x.list === 'credits')!.q.minTs).toBe(RECORDS_START_MIN_TS);
    expect(client.queries.find((x) => x.list === 'settlements:0')!.q.minTs).toBe(RECORDS_START_MIN_TS);
    expect(RECORDS_START_MIN_TS).toBe(RECORDS_START_MS / 1000 - 1);
  });

  it("never sends a minTs before the records' start: a kept time whose margin reaches past it reads from the start", async () => {
    ledger.latest = { 'settlement:0': RECORDS_START_MS + 2 * 24 * HOUR, credit: 5 };
    await make({ marginMs: 7 * 24 * HOUR }).runNow();
    expect(client.queries.find((x) => x.list === 'settlements:0')!.q.minTs).toBe(RECORDS_START_MIN_TS);
    expect(client.queries.find((x) => x.list === 'credits')!.q.minTs).toBe(RECORDS_START_MIN_TS);
  });

  it("reads from the margin once the margin no longer reaches the records' start", async () => {
    const latest = RECORDS_START_MS + 7 * 24 * HOUR + 1000; // the margin ends one second after the start
    ledger.latest = { 'settlement:0': latest, credit: latest };
    await make({ marginMs: 7 * 24 * HOUR }).runNow();
    expect(client.queries.find((x) => x.list === 'settlements:0')!.q.minTs).toBe(RECORDS_START_MS / 1000 + 1);
    expect(client.queries.find((x) => x.list === 'credits')!.q.minTs).toBe(RECORDS_START_MS / 1000 + 1);
  });

  it('follows the cursor to the last page', async () => {
    client.deposits = [
      { items: [{ id: 'd1' }], cursor: 'p1' },
      { items: [{ id: 'd2' }], cursor: 'p2' },
      { items: [{ id: 'd3' }], cursor: '' },
    ];
    await make().runNow();
    expect(client.queries.filter((x) => x.list === 'deposits').map((x) => x.q.cursor)).toEqual([undefined, 'p1', 'p2']);
    expect(ledger.added.map((a) => a.key)).toEqual(['d1', 'd2', 'd3']);
    expect(lines).toEqual(['ledger: account records read (3 new, 0 changed)']);
  });

  it('stops at maxPages and says the rest is read next hour', async () => {
    client.withdrawals = [
      { items: [{ id: 'w1' }], cursor: 'p1' },
      { items: [{ id: 'w2' }], cursor: 'p2' },
      { items: [{ id: 'w3' }], cursor: '' },
    ];
    await make({ maxPages: 2 }).runNow();
    expect(client.queries.filter((x) => x.list === 'withdrawals')).toHaveLength(2);
    expect(ledger.added.map((a) => a.key)).toEqual(['w1', 'w2']);
    expect(lines).toEqual([
      'ledger: withdrawals has more pages than one round reads; the rest next hour',
      'ledger: account records read (2 new, 0 changed)',
    ]);
  });

  it('does not say anything when the last page falls exactly on maxPages', async () => {
    client.withdrawals = [
      { items: [{ id: 'w1' }], cursor: 'p1' },
      { items: [{ id: 'w2' }], cursor: '' },
    ];
    await make({ maxPages: 2 }).runNow();
    expect(lines).toEqual(['ledger: account records read (2 new, 0 changed)']);
  });
});

describe('AccountRecords records', () => {
  it('turns a settlement into its record', async () => {
    ledger.subaccounts = [3];
    const item = settlement('TICK-A', '2026-03-01T12:00:00Z');
    client.settlements[3] = [{ items: [item], cursor: '' }];
    await make().runNow();
    expect(ledger.added).toEqual([
      {
        kind: 'settlement',
        key: '3|TICK-A|2026-03-01T12:00:00Z',
        subaccount: 3,
        recordTimeMs: Date.parse('2026-03-01T12:00:00Z'),
        receivedAtMs: clock,
        raw: JSON.stringify(item),
      },
    ]);
  });

  it('keeps a settlement whose time does not parse, without a record time', async () => {
    client.settlements[0] = [{ items: [settlement('T', 'not-a-time')], cursor: '' }];
    await make().runNow();
    expect(ledger.added).toHaveLength(1);
    expect(ledger.added[0]!.key).toBe('0|T|not-a-time');
    expect('recordTimeMs' in ledger.added[0]!).toBe(false);
  });

  it('turns a deposit and a withdrawal into records, with created_ts in seconds', async () => {
    const dep = { id: 'dep-1', status: 'pending', created_ts: 1_780_000_123, note: MARK };
    const wd = { id: 'wd-1', status: 'applied', created_ts: 1_780_000_456, note: MARK };
    client.deposits = [{ items: [dep], cursor: '' }];
    client.withdrawals = [{ items: [wd], cursor: '' }];
    await make().runNow();
    expect(ledger.added).toEqual([
      { kind: 'deposit', key: 'dep-1', recordTimeMs: 1_780_000_123_000, receivedAtMs: clock, raw: JSON.stringify(dep) },
      { kind: 'withdrawal', key: 'wd-1', recordTimeMs: 1_780_000_456_000, receivedAtMs: clock, raw: JSON.stringify(wd) },
    ]);
  });

  it('leaves the record time out when created_ts is not a safe non-negative integer', async () => {
    client.deposits = [
      {
        items: [
          { id: 'a', created_ts: -5 },
          { id: 'b', created_ts: 1.5 },
          { id: 'c', created_ts: '1700000000' },
          { id: 'd' },
        ],
        cursor: '',
      },
    ];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['a', 'b', 'c', 'd']);
    expect(ledger.added.every((a) => !('recordTimeMs' in a))).toBe(true);
  });

  it("keeps a record time of exactly the records' start on every kind", async () => {
    const iso = new Date(RECORDS_START_MS).toISOString();
    const sec = RECORDS_START_MS / 1000;
    client.settlements[0] = [{ items: [settlement('E', iso)], cursor: '' }];
    client.deposits = [{ items: [{ id: 'e', created_ts: sec }], cursor: '' }];
    client.withdrawals = [{ items: [{ id: 'e', created_ts: sec }], cursor: '' }];
    client.credits = [{ items: [{ credit_id: 'e', created_time: iso }], cursor: '' }];
    client.subTransfers = [{ items: [{ transfer_id: 'e', created_ts: sec }], cursor: '' }];
    client.intTransfers = [{ items: [{ transfer_id: 'e', created_ts: sec }], cursor: '' }];
    await make().runNow();
    expect(ledger.added).toHaveLength(6);
    for (const a of ledger.added) expect(a.recordTimeMs).toBe(RECORDS_START_MS);
  });

  it("leaves out an item timed before the records' start in every list, the epoch included, and says nothing of it", async () => {
    const iso = new Date(RECORDS_START_MS - 1).toISOString();
    const sec = RECORDS_START_MS / 1000 - 1;
    client.settlements[0] = [{ items: [settlement('OLD', iso), settlement('EPOCH', '1970-01-01T00:00:00Z'), settlement('NEW')], cursor: '' }];
    client.deposits = [{ items: [{ id: 'd-old', created_ts: sec }, { id: 'd-new', created_ts: 1_780_000_000 }], cursor: '' }];
    client.withdrawals = [{ items: [{ id: 'w-old', created_ts: sec }, { id: 'w-new', created_ts: 1_780_000_000 }], cursor: '' }];
    client.credits = [{ items: [{ credit_id: 'c-old', created_time: iso }, { credit_id: 'c-new', created_time: '2026-02-01T00:00:00Z' }], cursor: '' }];
    client.subTransfers = [{ items: [{ transfer_id: 's-old', created_ts: sec }, { transfer_id: 's-new', created_ts: 1_780_000_000 }], cursor: '' }];
    client.intTransfers = [{ items: [{ transfer_id: 'i-old', created_ts: sec }, { transfer_id: 'i-new', created_ts: 1_780_000_000 }], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => `${a.kind}:${a.key}`)).toEqual([
      'settlement:0|NEW|2026-03-01T12:00:00Z',
      'deposit:d-new',
      'withdrawal:w-new',
      'credit:c-new',
      'subaccount-transfer:s-new',
      'internal-transfer:i-new',
    ]);
    expect(lines).toEqual(['ledger: account records read (6 new, 0 changed)']);
  });

  it("keeps an item with no record time, which can't be placed either side of the records' start", async () => {
    client.deposits = [
      { items: [{ id: 'no-time' }, { id: 'bad-time', created_ts: -5 }, { id: 'zero-int', created_ts: 0 }, { id: 'old', created_ts: RECORDS_START_MS / 1000 - 1 }], cursor: '' },
    ];
    client.subTransfers = [{ items: [{ transfer_id: 'zero-int', created_ts: 0 }], cursor: '' }];
    client.credits = [{ items: [{ credit_id: 'go-zero', created_time: '0001-01-01T00:00:00Z' }], cursor: '' }];
    await make().runNow();
    // created_ts 0 is Go's zero value for an int, so no time, not 1970
    expect(ledger.added.map((a) => `${a.kind}:${a.key}`)).toEqual(['deposit:no-time', 'deposit:bad-time', 'deposit:zero-int', 'credit:go-zero', 'subaccount-transfer:zero-int']);
    expect(ledger.added.every((a) => !('recordTimeMs' in a))).toBe(true);
  });

  it('turns a credit into a record', async () => {
    const item = { credit_id: 'cr-1', amount: 5, created_time: '2026-02-01T00:00:00Z', note: MARK };
    client.credits = [{ items: [item], cursor: '' }];
    await make().runNow();
    expect(ledger.added).toEqual([
      { kind: 'credit', key: 'cr-1', recordTimeMs: Date.parse('2026-02-01T00:00:00Z'), receivedAtMs: clock, raw: JSON.stringify(item) },
    ]);
  });

  it('turns a subaccount transfer and an internal transfer into records, with created_ts in seconds', async () => {
    const sub = { transfer_id: 'st-1', from_subaccount: 0, to_subaccount: 1, created_ts: 1_780_000_111, note: MARK };
    const int = { transfer_id: 'it-1', status: 'pending', created_ts: 1_780_000_222, note: MARK };
    client.subTransfers = [{ items: [sub], cursor: '' }];
    client.intTransfers = [{ items: [int], cursor: '' }];
    await make().runNow();
    expect(ledger.added).toEqual([
      { kind: 'subaccount-transfer', key: 'st-1', recordTimeMs: 1_780_000_111_000, receivedAtMs: clock, raw: JSON.stringify(sub) },
      { kind: 'internal-transfer', key: 'it-1', recordTimeMs: 1_780_000_222_000, receivedAtMs: clock, raw: JSON.stringify(int) },
    ]);
  });

  it('leaves a transfer record time out when created_ts is not a safe non-negative integer', async () => {
    const bad = [
      { transfer_id: 'a', created_ts: -5 },
      { transfer_id: 'b', created_ts: 1.5 },
      { transfer_id: 'c', created_ts: '1700000000' },
      { transfer_id: 'd' },
    ];
    client.subTransfers = [{ items: bad, cursor: '' }];
    client.intTransfers = [{ items: bad, cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => `${a.kind}:${a.key}`)).toEqual([
      'subaccount-transfer:a',
      'subaccount-transfer:b',
      'subaccount-transfer:c',
      'subaccount-transfer:d',
      'internal-transfer:a',
      'internal-transfer:b',
      'internal-transfer:c',
      'internal-transfer:d',
    ]);
    expect(ledger.added.every((a) => !('recordTimeMs' in a))).toBe(true);
  });

  it('writes records one at a time, in order', async () => {
    client.deposits = [{ items: [{ id: 'd1' }, { id: 'd2' }], cursor: '' }];
    let running = 0;
    let most = 0;
    ledger.addRecord.mockImplementation(async (input) => {
      running++;
      most = Math.max(most, running);
      await Promise.resolve();
      ledger.added.push(input);
      running--;
      return 'added';
    });
    await make().runNow();
    expect(most).toBe(1);
    expect(ledger.added.map((a) => a.key)).toEqual(['d1', 'd2']);
  });
});

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('AccountRecords items without their usual identity', () => {
  it('keeps them as received under a hash of their JSON, with the same kind and subaccount, and says so once per list', async () => {
    ledger.subaccounts = [0, 1];
    const noTicker = { ticker: 'T', note: MARK };
    const noTime = { settled_time: 'x' };
    const emptyTicker = { ticker: '', settled_time: 'x' };
    const numTicker = { ticker: 5, settled_time: 'x' };
    const other = { nothing: true };
    client.settlements[0] = [{ items: [noTicker, settlement('OK'), noTime, emptyTicker], cursor: 'p1' }, { items: [numTicker], cursor: '' }];
    client.settlements[1] = [{ items: [other], cursor: '' }];
    client.deposits = [{ items: [{ id: '' }, { id: 7 }, { id: 'good' }], cursor: '' }];
    client.credits = [{ items: [{ amount: 1, note: MARK }], cursor: '' }];
    await make().runNow();
    const keys = ledger.added.map((a) => a.key);
    expect(keys).toContain('0|OK|2026-03-01T12:00:00Z');
    expect(keys).toContain('good');
    expect(keys).toContain(`hash:${sha(JSON.stringify(noTicker))}`);
    expect(keys).toContain(`hash:${sha(JSON.stringify(numTicker))}`);
    expect(keys).toContain(`hash:${sha(JSON.stringify({ id: 7 }))}`);
    expect(ledger.added).toHaveLength(10);
    const forOther = ledger.added.find((a) => a.key === `hash:${sha(JSON.stringify(other))}`)!;
    expect(forOther).toMatchObject({ kind: 'settlement', subaccount: 1, raw: JSON.stringify(other), receivedAtMs: clock });
    const forCredit = ledger.added.find((a) => a.kind === 'credit')!;
    expect(forCredit.key).toBe(`hash:${sha(JSON.stringify({ amount: 1, note: MARK }))}`);
    expect('subaccount' in forCredit).toBe(false);
    expect(lines).toEqual([
      'ledger: 5 settlements items had no usual identity; kept under a hash of their text',
      'ledger: 2 deposits items had no usual identity; kept under a hash of their text',
      'ledger: 1 credits items had no usual identity; kept under a hash of their text',
      'ledger: account records read (10 new, 0 changed)',
    ]);
  });

  it('keeps transfer items without a transfer_id under a hash too, and says so once per list', async () => {
    client.subTransfers = [{ items: [{ note: MARK }, { transfer_id: '' }, { transfer_id: 9 }, { transfer_id: 'ok' }], cursor: '' }];
    client.intTransfers = [{ items: [{ id: 'wrong-field' }, { transfer_id: 'ok2' }], cursor: '' }];
    await make().runNow();
    expect(ledger.added.filter((a) => !a.key.startsWith('hash:')).map((a) => a.key)).toEqual(['ok', 'ok2']);
    expect(ledger.added.filter((a) => a.key.startsWith('hash:')).map((a) => a.kind)).toEqual([
      'subaccount-transfer',
      'subaccount-transfer',
      'subaccount-transfer',
      'internal-transfer',
    ]);
    expect(lines).toEqual([
      'ledger: 3 subaccount transfers items had no usual identity; kept under a hash of their text',
      'ledger: 1 internal transfers items had no usual identity; kept under a hash of their text',
      'ledger: account records read (6 new, 0 changed)',
    ]);
  });

  it('keeps the record time of an item that has one even without its identity', async () => {
    client.deposits = [{ items: [{ created_ts: 1_780_000_000, note: MARK }], cursor: '' }];
    await make().runNow();
    expect(ledger.added[0]!.recordTimeMs).toBe(1_780_000_000_000);
    expect(ledger.added[0]!.key.startsWith('hash:')).toBe(true);
  });

  it('does not count an item the store refuses as one kept under a hash', async () => {
    client.deposits = [{ items: [{ note: MARK }], cursor: '' }];
    ledger.failAt = { n: 1, error: new Error('a record could not be read') };
    await make().runNow();
    expect(lines).toEqual(['ledger: 1 deposits items could not be read']);
  });
});

describe('AccountRecords unreadable items', () => {
  it('counts an item that cannot be turned into JSON, and goes on', async () => {
    const circular: Record<string, unknown> = { id: 'loop' };
    circular.self = circular;
    client.deposits = [{ items: [circular, { id: 'fine' }], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['fine']);
    expect(lines).toContain('ledger: 1 deposits items could not be read');
  });

  it('counts an item the store refuses as unreadable, and the list goes on (that item, the ones before it and the ones after it)', async () => {
    client.deposits = [{ items: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }], cursor: 'p1' }, { items: [{ id: 'd4' }], cursor: '' }];
    client.withdrawals = [{ items: [{ id: 'w1' }], cursor: '' }];
    ledger.failAt = { n: 2, error: new Error('a record could not be read') };
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['d1', 'd2', 'd3', 'd4', 'w1']);
    expect(lines).toEqual(['ledger: 1 deposits items could not be read', 'ledger: account records read (4 new, 0 changed)']);
  });

  it('treats any other store rejection as a failed write of the list', async () => {
    client.deposits = [{ items: [{ id: 'd1' }, { id: 'd2' }], cursor: '' }];
    ledger.failAt = { n: 1, error: new Error('a record could not be read: row 4') };
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['d1']);
    expect(lines).toEqual(['ledger: could not read deposits from Kalshi; trying again next hour']);
  });
});

describe('AccountRecords subaccounts', () => {
  it('reads settlements for the fills subaccounts and the account subaccounts together, ascending, 0 always', async () => {
    ledger.subaccounts = [5, 2];
    client.accountSubaccounts = [1, 2, 3];
    await make().runNow();
    expect(client.calls.filter((c) => c.startsWith('settlements:'))).toEqual(['settlements:0', 'settlements:1', 'settlements:2', 'settlements:3', 'settlements:5']);
    expect(client.subaccountNumbers).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it('reads a subaccount the fills never named', async () => {
    ledger.subaccounts = [];
    client.accountSubaccounts = [0, 4];
    client.settlements[4] = [{ items: [settlement('T4')], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['4|T4|2026-03-01T12:00:00Z']);
  });

  it("falls back to the fills' subaccounts, and says so once per round, when the account's list fails", async () => {
    ledger.subaccounts = [0, 2];
    client.accountSubaccounts = new Error(`HTTP 500 ${MARK}`);
    const r = make();
    await r.runNow();
    expect(client.calls.filter((c) => c.startsWith('settlements:'))).toEqual(['settlements:0', 'settlements:2']);
    expect(lines).toEqual(['ledger: could not list the subaccounts; reading those the fills name']);
    lines.length = 0;
    await r.runNow();
    expect(lines).toEqual(['ledger: could not list the subaccounts; reading those the fills name']);
  });
});

describe('AccountRecords write order and collection', () => {
  it('writes newest-first pages oldest first by record time, untimed items after the timed ones in their order', async () => {
    client.deposits = [
      { items: [{ id: 'd5', created_ts: 1_780_000_500 }, { id: 'u1' }, { id: 'd4', created_ts: 1_780_000_400 }], cursor: 'p1' },
      { items: [{ id: 'u2' }, { id: 'd2', created_ts: 1_780_000_200 }, { id: 'd1', created_ts: 1_780_000_100 }], cursor: '' },
    ];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['d1', 'd2', 'd4', 'd5', 'u1', 'u2']);
  });

  it('writes settlements oldest first within a subaccount', async () => {
    client.settlements[0] = [
      { items: [settlement('C', '2026-03-03T00:00:00Z'), settlement('B', '2026-03-02T00:00:00Z')], cursor: 'p1' },
      { items: [settlement('A', '2026-03-01T00:00:00Z')], cursor: '' },
    ];
    await make().runNow();
    expect(ledger.added.map((a) => a.key.split('|')[1])).toEqual(['A', 'B', 'C']);
  });

  it('writes nothing of a list when a later page fails to be fetched', async () => {
    client.deposits = [{ items: [{ id: 'd1', created_ts: 1_780_000_100 }], cursor: 'p1' }, new Error('network')];
    client.withdrawals = [{ items: [{ id: 'w1' }], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['w1']);
    expect(lines).toEqual(['ledger: could not read deposits from Kalshi; trying again next hour', 'ledger: account records read (1 new, 0 changed)']);
  });

  it('writes nothing of a subaccount whose later settlements page fails, and the next subaccount goes on', async () => {
    ledger.subaccounts = [0, 1];
    client.settlements[0] = [{ items: [settlement('A')], cursor: 'p1' }, new Error('network')];
    client.settlements[1] = [{ items: [settlement('B')], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['1|B|2026-03-01T12:00:00Z']);
    expect(lines.filter((l) => l.includes('could not read settlements'))).toHaveLength(1);
  });

  it('counts nothing as unreadable from a list whose collection failed', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    client.deposits = [{ items: [circular], cursor: 'p1' }, new Error('network')];
    await make().runNow();
    expect(lines).toEqual(['ledger: could not read deposits from Kalshi; trying again next hour']);
  });

  it('leaves a record time below 0 off the record (Go\'s zero time), and keeps the record', async () => {
    client.credits = [
      {
        items: [
          { credit_id: 'zero', created_time: '0001-01-01T00:00:00Z' },
          { credit_id: 'ok', created_time: '2026-02-01T00:00:00Z' },
        ],
        cursor: '',
      },
    ];
    client.settlements[0] = [{ items: [settlement('Z', '0001-01-01T00:00:00Z')], cursor: '' }];
    await make().runNow();
    const zeroCredit = ledger.added.find((a) => a.key === 'zero')!;
    expect('recordTimeMs' in zeroCredit).toBe(false);
    const zeroSettlement = ledger.added.find((a) => a.key.includes('|Z|'))!;
    expect('recordTimeMs' in zeroSettlement).toBe(false);
    expect(ledger.added.map((a) => a.key)).toEqual(['0|Z|0001-01-01T00:00:00Z', 'ok', 'zero']);
    expect(lines).toEqual(['ledger: account records read (3 new, 0 changed)']);
  });
});

describe('AccountRecords failures', () => {
  it('a client failure ends that list with a line, and the other lists still run', async () => {
    client.deposits = [new Error(`HTTP 500 ${MARK}`)];
    client.withdrawals = [{ items: [{ id: 'w1' }], cursor: '' }];
    client.credits = [{ items: [{ credit_id: 'c1' }], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['w1', 'c1']);
    expect(lines).toEqual(['ledger: could not read deposits from Kalshi; trying again next hour', 'ledger: account records read (2 new, 0 changed)']);
  });

  it('each list has its own failure line', async () => {
    client.settlements[0] = [new Error('x')];
    client.deposits = [new Error('x')];
    client.withdrawals = [new Error('x')];
    client.credits = [new Error('x')];
    client.subTransfers = [new Error('x')];
    client.intTransfers = [new Error('x')];
    await make().runNow();
    expect(lines).toEqual([
      'ledger: could not read settlements from Kalshi; trying again next hour',
      'ledger: could not read deposits from Kalshi; trying again next hour',
      'ledger: could not read withdrawals from Kalshi; trying again next hour',
      'ledger: could not read credits from Kalshi; trying again next hour',
      'ledger: could not read subaccount transfers from Kalshi; trying again next hour',
      'ledger: could not read internal transfers from Kalshi; trying again next hour',
    ]);
  });

  it('a failing subaccount transfer list does not stop the internal list, and the reverse', async () => {
    client.subTransfers = [new Error(`HTTP 500 ${MARK}`)];
    client.intTransfers = [{ items: [{ transfer_id: 'i1' }], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['i1']);
    expect(lines).toEqual(['ledger: could not read subaccount transfers from Kalshi; trying again next hour', 'ledger: account records read (1 new, 0 changed)']);
    lines.length = 0;
    ledger.added.length = 0;
    client.subTransfers = [{ items: [{ transfer_id: 's1' }], cursor: '' }];
    client.intTransfers = [new Error('x')];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['s1']);
    expect(lines).toEqual(['ledger: could not read internal transfers from Kalshi; trying again next hour', 'ledger: account records read (1 new, 0 changed)']);
  });

  it('a failed subaccount does not stop the next one, and settlements say it once', async () => {
    ledger.subaccounts = [0, 1, 2];
    client.settlements[0] = [new Error('x')];
    client.settlements[1] = [new Error('x')];
    client.settlements[2] = [{ items: [settlement('T2')], cursor: '' }];
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['2|T2|2026-03-01T12:00:00Z']);
    expect(lines.filter((l) => l.includes('settlements'))).toEqual(['ledger: could not read settlements from Kalshi; trying again next hour']);
  });

  it('a failure on a later page writes nothing of that list', async () => {
    client.deposits = [{ items: [{ id: 'd1' }], cursor: 'p1' }, new Error('network')];
    await make().runNow();
    expect(ledger.added).toEqual([]);
    expect(lines).toEqual(['ledger: could not read deposits from Kalshi; trying again next hour']);
  });

  it('a failed write ends that list with the same line, and the other lists still run', async () => {
    client.deposits = [{ items: [{ id: 'd1' }, { id: 'd2' }], cursor: '' }];
    client.withdrawals = [{ items: [{ id: 'w1' }], cursor: '' }];
    ledger.failAt = { n: 1, error: new Error('disk full') };
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['d1', 'w1']);
    expect(lines).toEqual(['ledger: could not read deposits from Kalshi; trying again next hour', 'ledger: account records read (1 new, 0 changed)']);
  });

  it('"the ledger is not ready" from a write ends the whole round quietly', async () => {
    client.deposits = [{ items: [{ id: 'd1' }, { id: 'd2' }], cursor: '' }];
    ledger.failAt = { n: 2, error: new Error(NOT_READY) };
    await make().runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['d1', 'd2']);
    expect(client.calls).not.toContain('withdrawals');
    expect(client.calls).not.toContain('credits');
    expect(lines).toEqual(['ledger: account records read (1 new, 0 changed)']);
  });

  it('"the ledger is not ready" with nothing written says nothing at all', async () => {
    ledger.fillSubaccounts.mockRejectedValue(new Error(NOT_READY));
    await make().runNow();
    expect(client.calls).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('a failed fills subaccount list is said once, skips settlements, and the other lists still run', async () => {
    ledger.fillSubaccounts.mockRejectedValue(new Error(`disk ${MARK}`));
    client.deposits = [{ items: [{ id: 'd1' }], cursor: '' }];
    await make().runNow();
    expect(client.subaccountNumbers).not.toHaveBeenCalled();
    expect(client.calls.filter((c) => c.startsWith('settlements:'))).toEqual([]);
    expect(client.calls).toContain('internal transfers');
    expect(ledger.added.map((a) => a.key)).toEqual(['d1']);
    expect(lines).toEqual(['ledger: could not read settlements from Kalshi; trying again next hour', 'ledger: account records read (1 new, 0 changed)']);
  });

  it('"the ledger is not ready" while a settlement is read ends the whole round quietly', async () => {
    client.settlements[0] = [new Error(NOT_READY)];
    await make().runNow();
    expect(client.calls).toEqual(['settlements:0']);
    expect(lines).toEqual([]);
  });

  it("says a failed write's unreadable and hashed counts too, after the failure line", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    client.deposits = [{ items: [circular, { note: MARK }, { id: 'd2' }], cursor: '' }];
    ledger.failAt = { n: 2, error: new Error('disk full') };
    await make().runNow();
    expect(lines).toEqual([
      'ledger: could not read deposits from Kalshi; trying again next hour',
      'ledger: 1 deposits items had no usual identity; kept under a hash of their text',
      'ledger: 1 deposits items could not be read',
      'ledger: account records read (1 new, 0 changed)',
    ]);
  });

  it('a later round runs again after a failed one', async () => {
    client.deposits = [new Error('x')];
    const r = make();
    await r.runNow();
    client.deposits = [{ items: [{ id: 'd1' }], cursor: '' }];
    await r.runNow();
    expect(ledger.added.map((a) => a.key)).toEqual(['d1']);
  });
});

describe('AccountRecords lines', () => {
  it('counts new and changed records in the summary line', async () => {
    client.deposits = [{ items: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }, { id: 'd4' }], cursor: '' }];
    ledger.results = ['added', 'changed', 'repeat', 'changed'];
    await make().runNow();
    expect(lines).toEqual(['ledger: account records read (1 new, 2 changed)']);
  });

  it('says a changed settlement keeps both versions, once per round', async () => {
    client.settlements[0] = [{ items: [settlement('A'), settlement('B', '2026-03-02T00:00:00Z')], cursor: '' }];
    ledger.results = ['changed', 'changed'];
    const r = make();
    await r.runNow();
    expect(lines).toEqual(['ledger: a settlement record changed; both versions are kept', 'ledger: account records read (0 new, 2 changed)']);
    lines.length = 0;
    ledger.results = ['changed', 'repeat'];
    await r.runNow();
    expect(lines.filter((l) => l.includes('both versions are kept'))).toHaveLength(1);
  });

  it('says nothing about a changed deposit beyond the summary', async () => {
    client.deposits = [{ items: [{ id: 'd1' }], cursor: '' }];
    ledger.results = ['changed'];
    await make().runNow();
    expect(lines).toEqual(['ledger: account records read (0 new, 1 changed)']);
  });

  it('says nothing about a changed transfer (its status moves on) beyond the summary', async () => {
    client.subTransfers = [{ items: [{ transfer_id: 's1' }], cursor: '' }];
    client.intTransfers = [{ items: [{ transfer_id: 'i1', status: 'complete' }], cursor: '' }];
    ledger.results = ['changed', 'changed'];
    await make().runNow();
    expect(lines).toEqual(['ledger: account records read (0 new, 2 changed)']);
  });

  it('says nothing when every record is a repeat', async () => {
    client.deposits = [{ items: [{ id: 'd1' }], cursor: '' }];
    ledger.results = ['repeat'];
    await make().runNow();
    expect(lines).toEqual([]);
  });

  it('never puts record text, an ID, a ticker or an error message in a line', async () => {
    ledger.subaccounts = [0, 1];
    client.settlements[0] = [{ items: [settlement(`TICK-${MARK}`), { note: MARK }], cursor: '' }];
    client.settlements[1] = [new Error(`HTTP 500 ${MARK}`)];
    client.deposits = [{ items: [{ id: `dep-${MARK}`, note: MARK }, { note: MARK }], cursor: 'p1' }, { items: [], cursor: '' }];
    client.withdrawals = [new Error(`network ${MARK}`)];
    client.credits = [{ items: [{ credit_id: `cr-${MARK}`, note: MARK }, { note: MARK }], cursor: '' }];
    client.subTransfers = [{ items: [{ transfer_id: `st-${MARK}`, note: MARK }, { note: MARK }], cursor: 'p1' }, { items: [], cursor: '' }];
    client.intTransfers = [new Error(`HTTP 500 ${MARK}`)];
    ledger.results = ['changed', 'changed', 'added'];
    await make({ maxPages: 1 }).runNow();
    expect(lines.length).toBeGreaterThan(3);
    for (const l of lines) {
      expect(l).not.toContain(MARK);
      expect(l).not.toContain('TICK');
      expect(l).not.toContain('dep-');
      expect(l).not.toContain('cr-');
      expect(l).not.toContain('st-');
      expect(l).toMatch(/^ledger: /);
    }
  });
});
