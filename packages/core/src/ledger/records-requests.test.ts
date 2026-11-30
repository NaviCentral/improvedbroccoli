import type { CoreToUi } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { RecordsBackfill } from './backfill';
import { answerRecordsRequest, createRecordsReads, isRecordsRequest, type RecordsLedger, type RecordsReads, type RecordsRequest } from './records-requests';

// The Records section's requests (Kenning's decisions 65 to 67): the channel's answers and the core's reads. Synthetic data only.

const NOW = 1_800_000_000_000;
const figures = { year: 2026 };
const state = { status: 'running' };

const answer = async (m: RecordsRequest, reads: Partial<RecordsReads> | undefined, signal = new AbortController().signal): Promise<CoreToUi[]> => {
  const out: CoreToUi[] = [];
  await answerRecordsRequest(m, reads as RecordsReads | undefined, (msg) => out.push(msg), signal);
  return out;
};

describe('the records requests answered', () => {
  const acts: string[] = [];
  const backfill = { start: () => acts.push('start'), cancel: () => acts.push('cancel'), state: () => state } as unknown as RecordsBackfill;
  const reads: Partial<RecordsReads> = {
    ledgerExport: () => Promise.resolve([{ n: 1 }]) as never,
    backfill: () => backfill,
    year: (y) => (acts.push(`year ${y}`), Promise.resolve(figures)) as never,
    interest: (y, a) => (acts.push(`interest ${y} ${a}`), Promise.resolve(figures)) as never,
    check: (y, csv) => (acts.push(`check ${y} ${csv}`), Promise.resolve({ ok: false, reason: 'r' })) as never,
    form8949: (y) => (acts.push(`8949 ${y}`), Promise.resolve({ year: y })) as never,
  };

  it('tells the six requests apart from the others', () => {
    expect([{ type: 'ledger-export', id: 1 }, { type: 'records-backfill', id: 2, action: 'status' }, { type: 'records-year', id: 3, year: null }, { type: 'records-interest', id: 4, year: 2026, amount: null }, { type: 'records-check', id: 5, year: 2026, csv: '' }, { type: 'records-8949', id: 6, year: 2026 }, { type: 'fills', id: 7, ticker: 'KXE-1', fromTs: 0 }].map((m) => isRecordsRequest(m as never))).toEqual([true, true, true, true, true, true, false]);
  });

  it('answers each request with its result, and the backfill with its state for start, status and cancel', async () => {
    const ms: RecordsRequest[] = [{ type: 'ledger-export', id: 1 }, { type: 'records-backfill', id: 2, action: 'start' }, { type: 'records-backfill', id: 3, action: 'status' }, { type: 'records-backfill', id: 4, action: 'cancel' }, { type: 'records-year', id: 5, year: null }, { type: 'records-interest', id: 6, year: 2026, amount: '12.34' }, { type: 'records-check', id: 7, year: 2026, csv: 'a,b' }, { type: 'records-8949', id: 8, year: 2026 }];
    const out: CoreToUi[] = [];
    for (const m of ms) out.push(...(await answer(m, reads)));
    expect(out).toEqual([{ type: 'ledger-export-result', id: 1, rows: [{ n: 1 }] }, ...[2, 3, 4].map((id) => ({ type: 'records-backfill-state', id, state })), ...[5, 6].map((id) => ({ type: 'records-year-result', id, figures })), { type: 'records-check-result', id: 7, outcome: { ok: false, reason: 'r' } }, { type: 'records-8949-result', id: 8, file: { year: 2026 } }]);
    expect(acts).toEqual(['start', 'cancel', 'year null', 'interest 2026 12.34', 'check 2026 a,b', '8949 2026']);
  });

  it('says so, in fixed words, when nothing is wired or the read is not ready', async () => {
    const notReady: Partial<RecordsReads> = { ledgerExport: () => undefined, backfill: () => undefined, year: () => undefined, interest: () => undefined, check: () => undefined, form8949: () => undefined };
    const ms: RecordsRequest[] = [{ type: 'ledger-export', id: 1 }, { type: 'records-backfill', id: 2, action: 'start' }, { type: 'records-year', id: 3, year: 2026 }, { type: 'records-interest', id: 4, year: 2026, amount: null }, { type: 'records-check', id: 5, year: 2026, csv: '' }, { type: 'records-8949', id: 6, year: 2026 }];
    const want = ms.map((m) => ({ type: 'error', id: m.id, message: m.type === 'records-backfill' ? 'the records backfill is not available' : 'the ledger is not available' }));
    for (const r of [undefined, notReady]) {
      const out: CoreToUi[] = [];
      for (const m of ms) out.push(...(await answer(m, r)));
      expect(out).toEqual(want);
    }
  });

  it('gives a cancelled ask no answer, and the interest is still handed to the ledger', async () => {
    const abort = new AbortController();
    const asked: string[] = [];
    const slow: Partial<RecordsReads> = { interest: () => (asked.push('interest'), Promise.resolve(figures)) as never, year: () => Promise.resolve(figures) as never };
    abort.abort();
    expect(await answer({ type: 'records-interest', id: 1, year: 2026, amount: '1' }, slow, abort.signal)).toEqual([]);
    expect(await answer({ type: 'records-year', id: 2, year: 2026 }, slow, abort.signal)).toEqual([]);
    expect(asked).toEqual(['interest']);
  });
});

describe('the records reads', () => {
  const stub = (over: Partial<RecordsLedger> & { ready?: boolean } = {}) => {
    const log: string[] = [];
    const { ready, ...rest } = over;
    const ledger = {
      isReady: () => ready ?? true,
      addRecord: (r: { kind: string }) => (log.push(`add ${r.kind}`), Promise.resolve({ ok: true })),
      exportSource: () => (log.push('read'), Promise.resolve({ fills: [], records: [] })),
      ...rest,
    } as unknown as RecordsLedger;
    return { ledger, log };
  };
  const reads = (ledger: RecordsLedger | undefined) => createRecordsReads({ ledger: () => ledger, backfill: () => undefined, now: () => NOW });

  it('gives undefined while the ledger is missing, not ready or cannot be exported', () => {
    for (const ledger of [undefined, stub({ ready: false }).ledger, stub({ exportSource: undefined }).ledger]) {
      const r = reads(ledger);
      expect([r.ledgerExport(), r.year(2026), r.interest(2026, '1'), r.check(2026, ''), r.form8949(2026)]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    }
  });

  it('reads the ledger and works each answer out', async () => {
    const { ledger, log } = stub();
    const r = reads(ledger);
    expect(await r.ledgerExport()).toEqual([]);
    expect(await r.year(2026)).toMatchObject({ year: 2026 });
    expect(await r.check(2026, '')).toHaveProperty('ok');
    expect(await r.form8949(2026)).toMatchObject({ year: 2026 });
    expect(log).toEqual(['read', 'read', 'read', 'read']);
  });

  it('adds the interest record before it reads, and not before the ledger is ready', async () => {
    const { ledger, log } = stub();
    expect(await reads(ledger).interest(2026, '12.34')).toMatchObject({ year: 2026 });
    expect(log).toEqual(['add interest', 'read']);
    const off = stub({ ready: false });
    expect(reads(off.ledger).interest(2026, '12.34')).toBeUndefined();
    expect(off.log).toEqual([]);
  });

  it('looks the ledger up at each ask', async () => {
    let held: RecordsLedger | undefined;
    const r = createRecordsReads({ ledger: () => held, backfill: () => undefined, now: () => NOW });
    expect(r.year(2026)).toBeUndefined();
    held = stub().ledger;
    expect(await r.year(2026)).toMatchObject({ year: 2026 });
  });

  it('hands out the backfill as the core holds it at each ask', () => {
    let held: RecordsBackfill | undefined;
    const r = createRecordsReads({ ledger: () => undefined, backfill: () => held });
    expect(r.backfill()).toBeUndefined();
    held = {} as RecordsBackfill;
    expect(r.backfill()).toBe(held);
  });
});
