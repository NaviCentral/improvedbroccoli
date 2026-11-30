/** The owner's fills read: the store's market read (filter, order, limit, account) and the marker mapping. Synthetic data only. */
import { MAX_OWNER_FILLS } from '@improvedbroccoli/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import { useTempDir } from '../test-support/temp-dir';
import { LedgerStore } from './ledger-store';
import { ownerFillsOf, readOwnerFills } from './owner-fills';
import type { LedgerFillInput, LedgerRecordInput } from './types';

const tmp = useTempDir('improvedbroccoli-owner-fills-');
const opened: LedgerStore[] = [];
const open = (): LedgerStore => {
  const s = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
  opened.push(s);
  return s;
};
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

const fillOf = (tradeId: string, tsMs: number, over: Partial<PrivateFill> = {}): PrivateFill => ({
  tradeId,
  orderId: 'order-1',
  ticker: 'KXTEST-1',
  isTaker: true,
  outcomeSide: 'yes',
  yesPrice: 4000,
  count: 100,
  fee: 70,
  tsMs,
  ...over,
});
const input = (f: PrivateFill): LedgerFillInput => ({ source: 'feed', receivedAtMs: 1_800_000_000_900, fill: f, raw: '{"type":"fill"}' });

describe("the ledger store's marketFills", () => {
  it('reads one market only, from the time on (the time included), oldest first and then by trade ID', () => {
    const s = open();
    for (const f of [fillOf('z', 500), fillOf('b', 700), fillOf('a', 700), fillOf('early', 99), fillOf('other', 600, { ticker: 'KXOTHER-1' })]) s.addFill(input(f));
    expect(s.marketFills('KXTEST-1', 100, 10, 0).map((f) => f.tradeId)).toEqual(['z', 'a', 'b']);
    expect(s.marketFills('KXTEST-1', 99, 10, 0).map((f) => f.tradeId)).toEqual(['early', 'z', 'a', 'b']);
    expect(s.marketFills('KXOTHER-1', 0, 10, 0).map((f) => f.tradeId)).toEqual(['other']);
    expect(s.marketFills('KXNONE-1', 0, 10, 0)).toEqual([]);
  });

  it('stops at the limit, keeping the newest, and still answers oldest first', () => {
    const s = open();
    for (let i = 0; i < 5; i++) s.addFill(input(fillOf(`t${i}`, 1000 + i)));
    expect(s.marketFills('KXTEST-1', 0, 3, 0).map((f) => f.tradeId)).toEqual(['t2', 't3', 't4']);
    s.addFill(input(fillOf('t9', 1004))); // a tie in time: the later trade ID is the newer
    expect(s.marketFills('KXTEST-1', 0, 2, 0).map((f) => f.tradeId)).toEqual(['t4', 't9']);
  });

  it("reads one account only: a fill's own subaccount, else the primary account (0)", () => {
    const s = open();
    for (const f of [fillOf('none', 1000), fillOf('zero', 1001, { subaccount: 0 }), fillOf('three', 1002, { subaccount: 3 }), fillOf('three-b', 1003, { subaccount: 3 })]) s.addFill(input(f));
    expect(s.marketFills('KXTEST-1', 0, 10, 0).map((f) => f.tradeId)).toEqual(['none', 'zero']);
    expect(s.marketFills('KXTEST-1', 0, 10, 3).map((f) => f.tradeId)).toEqual(['three', 'three-b']);
    expect(s.marketFills('KXTEST-1', 0, 10, 4)).toEqual([]);
  });

  it('is a read: nothing is written, and a fill whose conflicting copy is kept comes back once', () => {
    const s = open();
    s.addFill(input(fillOf('a', 1000)));
    s.addFill(input(fillOf('a', 1000, { fee: 99 }))); // the same trade with another fee: kept beside it in fill_conflicts
    const before = [s.fillCount(), s.conflictCount()];
    expect(before).toEqual([1, 1]);
    expect(s.marketFills('KXTEST-1', 0, 10, 0).map((f) => [f.tradeId, f.fee])).toEqual([['a', 70]]);
    expect([s.fillCount(), s.conflictCount()]).toEqual(before);
  });

  it('refuses a bad argument and changes nothing', () => {
    const s = open();
    s.addFill(input(fillOf('a', 1000)));
    for (const args of [['', 0, 5, 0], ['K', 1.5, 5, 0], ['K', 0, 0, 0], ['K', 0, 10_001, 0], ['K', 0, 1.5, 0], [5, 0, 5, 0], ['K', 0, 5, -1], ['K', 0, 5, 64], ['K', 0, 5, 1.5]] as Array<[string, number, number, number]>) {
      expect(() => s.marketFills(...args)).toThrow('a request could not be read');
    }
    expect(s.fillCount()).toBe(1);
  });
});

describe("the ledger store's exportSource (Kenning's decision 66)", () => {
  it('reads every fill of every subaccount oldest first (then by trade ID), each with its subaccount resolved, a conflicting copy once, and writes nothing', () => {
    const s = open();
    for (const f of [fillOf('z', 500), fillOf('b', 700, { subaccount: 3 }), fillOf('a', 700, { subaccount: 0 }), fillOf('x', 900, { ticker: 'KXOTHER-1' })]) s.addFill(input(f));
    s.addFill(input(fillOf('z', 500, { fee: 99 }))); // a conflicting copy: kept beside it, not read as a fill
    s.addFill(input(fillOf('x', 900, { ticker: 'KXOTHER-1', subaccount: 2 }))); // an extra that adds the subaccount the first copy lacked
    const before = [s.fillCount(), s.conflictCount()];
    const { fills, records } = s.exportSource();
    expect(fills.map((f) => [f.tradeId, f.subaccount, f.fee])).toEqual([['z', 0, 70], ['a', 0, 70], ['b', 3, 70], ['x', 2, 70]]);
    expect(records).toEqual([]);
    expect([s.fillCount(), s.conflictCount()]).toEqual(before);
  });

  it('reads the latest version of every record, of any kind, with its kind, key, own time and item as received', () => {
    const s = open();
    const rec = (kind: 'deposit' | 'settlement', key: string, raw: string, receivedAtMs: number, recordTimeMs?: number): LedgerRecordInput => ({ kind, key, receivedAtMs, raw, ...(recordTimeMs === undefined ? {} : { recordTimeMs }) });
    s.addRecord(rec('deposit', 'd1', '{"v":1}', 1000, 50));
    s.addRecord(rec('deposit', 'd1', '{"v":2}', 2000, 50)); // a later version of the same record
    s.addRecord(rec('settlement', '0|KXTEST-1|t', '{"s":1}', 1500));
    expect(s.exportSource().records).toEqual([
      { kind: 'deposit', key: 'd1', tsMs: 50, subaccount: null, json: '{"v":2}' },
      { kind: 'settlement', key: '0|KXTEST-1|t', tsMs: null, subaccount: null, json: '{"s":1}' },
    ]);
  });

  it("reads a record's subaccount", () => {
    const s = open();
    s.addRecord({ kind: 'settlement', key: '3|KXTEST-1|t', receivedAtMs: 1000, raw: '{"s":1}', subaccount: 3 });
    expect(s.exportSource().records).toEqual([{ kind: 'settlement', key: '3|KXTEST-1|t', tsMs: null, subaccount: 3, json: '{"s":1}' }]);
  });

  it("resolves a fill's action from a kept copy that adds it, and leaves a fill without any action without one", () => {
    const s = open();
    s.addFill({ source: 'rest', receivedAtMs: 1000, fill: fillOf('a', 500), raw: '{"rest":1}' }); // REST: no action
    s.addFill(input(fillOf('a', 500, { action: 'sell' }))); // the feed's copy adds the action: kept beside it
    s.addFill(input(fillOf('own', 600, { action: 'buy' })));
    s.addFill({ source: 'rest', receivedAtMs: 1000, fill: fillOf('none', 700), raw: '{"rest":1}' });
    const byId = new Map(s.exportSource().fills.map((f) => [f.tradeId, f.action]));
    expect(byId.get('a')).toBe('sell');
    expect(byId.get('own')).toBe('buy');
    expect(byId.get('none')).toBeUndefined();
  });
});

describe("the ledger store's backfillTickers (the records backfill)", () => {
  it('lists the markets fills name (every subaccount, once, ascending) and those with a settlement or market-result record, and writes nothing', () => {
    const s = open();
    for (const f of [
      fillOf('a', 100, { ticker: 'KXB-1', subaccount: 2 }),
      fillOf('b', 200, { ticker: 'KXA-1', subaccount: 0 }),
      fillOf('c', 300, { ticker: 'KXB-1', subaccount: 3 }),
      fillOf('d', 400, { ticker: 'KXC-1' }),
    ]) s.addFill(input(f));
    s.addFill(input(fillOf('b', 200, { ticker: 'KXZ-1', fee: 99 }))); // a conflicting copy naming another market: kept beside the fill, not scanned
    const rec = (kind: 'settlement' | 'market-result', key: string, raw: string, subaccount?: number): LedgerRecordInput => ({
      kind,
      key,
      receivedAtMs: 1000,
      raw,
      ...(subaccount === undefined ? {} : { subaccount }),
    });
    s.addRecord(rec('settlement', '2|KXB-1|t', '{"ticker":"KXB-1","market_result":"yes"}', 2));
    s.addRecord(rec('settlement', '0|KXB-1|t', '{"ticker":"KXB-1","market_result":"yes"}', 0)); // the same market again
    s.addRecord(rec('settlement', '0|KXNONE|t', '{"market_result":"yes"}', 0)); // no ticker: passed over
    s.addRecord({ kind: 'market-result', key: 'KXOLD-1', receivedAtMs: 1000, recordTimeMs: 5, raw: '{"ticker":"KXOLD-1","yes_payout":0}' });
    s.addRecord(rec('market-result', 'KXB-1', '{"ticker":"KXB-1","yes_payout":10000}')); // already settled too
    s.addRecord(rec('market-result', 'KXK-1', '{"ticker":"KXJ-1","yes_payout":0}')); // named by the ticker in its JSON, not its key
    s.addRecord(rec('market-result', 'KXNOTICKER', '{"yes_payout":0}')); // no ticker in its JSON: names no market
    s.addRecord({ kind: 'deposit', key: 'KXD-1', receivedAtMs: 1000, raw: '{"ticker":"KXD-1"}' }); // not a settlement
    const counts = [s.fillCount(), s.conflictCount(), s.recordCount()];
    expect(counts[1]).toBe(1);
    expect(s.backfillTickers()).toEqual({ held: ['KXA-1', 'KXB-1', 'KXC-1'], settled: ['KXB-1', 'KXJ-1', 'KXOLD-1'] });
    expect([s.fillCount(), s.conflictCount(), s.recordCount()]).toEqual(counts);
  });

  it('keeps a market-result with no subaccount and a record time, and reads it back', () => {
    const s = open();
    const raw = JSON.stringify({ ticker: 'KXOLD-1', status: 'finalized', result: 'yes', yes_payout: 10000, settled_ms: 5, endpoint: 'historical' });
    expect(s.addRecord({ kind: 'market-result', key: 'KXOLD-1', recordTimeMs: 5, receivedAtMs: 1000, raw })).toBe('added');
    expect(s.addRecord({ kind: 'market-result', key: 'KXOLD-1', recordTimeMs: 5, receivedAtMs: 2000, raw })).toBe('repeat');
    expect(s.getRecordVersions('market-result', 'KXOLD-1')).toEqual([
      { kind: 'market-result', key: 'KXOLD-1', environment: 'production', recordTimeMs: 5, receivedAtMs: 1000, raw },
    ]);
    expect(s.exportSource().records).toEqual([{ kind: 'market-result', key: 'KXOLD-1', tsMs: 5, subaccount: null, json: raw }]);
  });

  it('is empty on an empty ledger', () => {
    expect(open().backfillTickers()).toEqual({ held: [], settled: [] });
  });
});

describe('a fill as markers', () => {
  it('a YES bid with no position known is a buy of YES at the YES price; an ask is a buy of NO at 1 less', () => {
    expect(ownerFillsOf(fillOf('a', 1_800_000_123_999))).toEqual([{ ts: 1_800_000_123, side: 'yes', action: 'buy', price: 4000, count: 100 }]);
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'no' }))).toEqual([{ ts: 5, side: 'no', action: 'buy', price: 6000, count: 100 }]);
  });

  it('a fill that reduces the position is a sell of the side held', () => {
    // a YES ask against 300 YES held: sells YES at the YES price
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'no' }), 300)).toEqual([{ ts: 5, side: 'yes', action: 'sell', price: 4000, count: 100 }]);
    // a YES bid against 300 NO held: sells NO at 1 less the YES price
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'yes' }), -300)).toEqual([{ ts: 5, side: 'no', action: 'sell', price: 6000, count: 100 }]);
    // adding to a position is a buy
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'yes' }), 200)[0]?.action).toBe('buy');
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'no' }), -200)).toMatchObject([{ side: 'no', action: 'buy' }]);
  });

  it('a fill that crosses zero is a sell of the side held for the part that closes it, then a buy of the other side for the rest', () => {
    // 100 YES held, then a YES ask of 300 at 40 cents: sells 100 YES at 40, buys 200 NO at 60
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'no', count: 300 }), 100)).toEqual([
      { ts: 5, side: 'yes', action: 'sell', price: 4000, count: 100 },
      { ts: 5, side: 'no', action: 'buy', price: 6000, count: 200 },
    ]);
    // 100 NO held, then a YES bid of 300: sells 100 NO at 60, buys 200 YES at 40
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'yes', count: 300 }), -100)).toEqual([
      { ts: 5, side: 'no', action: 'sell', price: 6000, count: 100 },
      { ts: 5, side: 'yes', action: 'buy', price: 4000, count: 200 },
    ]);
  });

  it('a fill that closes to flat is one sell', () => {
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'no', count: 300 }), 300)).toEqual([{ ts: 5, side: 'yes', action: 'sell', price: 4000, count: 300 }]);
  });

  it('a price of $0 or $1 on the side, or no count, makes no marker', () => {
    expect(ownerFillsOf(fillOf('a', 5000, { yesPrice: 0 }))).toEqual([]);
    expect(ownerFillsOf(fillOf('a', 5000, { yesPrice: 10_000 }))).toEqual([]);
    expect(ownerFillsOf(fillOf('a', 5000, { outcomeSide: 'no', yesPrice: 10_000 }))).toEqual([]);
    expect(ownerFillsOf(fillOf('a', 5000, { count: 0 }))).toEqual([]);
  });
});

describe('readOwnerFills', () => {
  const reading = (fills: PrivateFill[]) => async (): Promise<PrivateFill[]> => fills;

  it('asks the read for seconds as ms with the limit, and skips fills that make no marker', async () => {
    const asked: unknown[][] = [];
    const out = await readOwnerFills(
      async (...args) => (asked.push(args), [fillOf('a', 2000), fillOf('b', 3000, { yesPrice: 0 }), fillOf('c', 4000)]),
      'KXTEST-1',
      2,
    );
    expect(asked).toEqual([['KXTEST-1', 2000, MAX_OWNER_FILLS]]);
    expect(out.map((f) => f.ts)).toEqual([2, 4]);
  });

  it("a REST fill without postPosition takes the position before it from the previous fill's", async () => {
    // 300 YES held after the first fill; the second, a YES ask with no postPosition, sells YES (not a buy of NO)
    const out = await readOwnerFills(reading([fillOf('a', 1000, { postPosition: 300 }), fillOf('b', 2000, { outcomeSide: 'no' })]), 'KXTEST-1', 0);
    expect(out.map((f) => [f.side, f.action, f.price])).toEqual([['yes', 'buy', 4000], ['yes', 'sell', 4000]]);
  });

  it("else from the next fill's: its postPosition less its own change", async () => {
    // the next fill (a YES ask of 100) leaves 200, so it started from 300 YES: the first, a YES ask with no postPosition, sells YES
    const out = await readOwnerFills(reading([fillOf('a', 1000, { outcomeSide: 'no' }), fillOf('b', 2000, { outcomeSide: 'no', postPosition: 200 })]), 'KXTEST-1', 0);
    expect(out.map((f) => [f.side, f.action])).toEqual([['yes', 'sell'], ['yes', 'sell']]);
  });

  it('a fill with no neighbour that knows the position is a buy; so is one beside a fill of another account', async () => {
    expect((await readOwnerFills(reading([fillOf('a', 1000, { outcomeSide: 'no' })]), 'KXTEST-1', 0)).map((f) => [f.side, f.action])).toEqual([['no', 'buy']]);
    const other = fillOf('a', 1000, { postPosition: 300, subaccount: 3 });
    expect((await readOwnerFills(reading([other, fillOf('b', 2000, { outcomeSide: 'no' })]), 'KXTEST-1', 0)).map((f) => f.action)).toEqual(['buy', 'buy']);
  });

  it('a fill that crosses zero comes out as two markers, and one that closes to flat as one', async () => {
    const crossing = await readOwnerFills(reading([fillOf('a', 1000, { postPosition: 100 }), fillOf('b', 2000, { outcomeSide: 'no', count: 300, postPosition: -200 })]), 'KXTEST-1', 0);
    expect(crossing.map((f) => [f.side, f.action, f.count])).toEqual([['yes', 'buy', 100], ['yes', 'sell', 100], ['no', 'buy', 200]]);
    const flat = await readOwnerFills(reading([fillOf('a', 1000, { postPosition: 100 }), fillOf('b', 2000, { outcomeSide: 'no', postPosition: 0 })]), 'KXTEST-1', 0);
    expect(flat.map((f) => [f.side, f.action, f.count])).toEqual([['yes', 'buy', 100], ['yes', 'sell', 100]]);
  });
});
