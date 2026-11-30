/**
 * The ticket service's move (fluffyfiesta's decisions 26 point 2 and 29 point 1; plan step 5): the gateway is handed exactly the three fields, each of its four
 * answers is mapped field by field (a count that is absent or unreadable is null, never 0), and a throw, a rejection or an answer it doesn't know
 * is `unknown`, never `amended`. A gateway without a move refuses it `amend-off`, and a stopped service refuses it `stopped`. Every dependency is a fake.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AmendResult } from '../gateway/gateway';
import { createTicketService, type TicketServiceOptions } from './ticket-service';

const KEY = '11111111-2222-4333-8444-555555555555';

function serviceWith(amend: TicketServiceOptions['gateway']['amend'], logs: string[] = [], over: Partial<TicketServiceOptions> = {}) {
  return createTicketService({
    gateway: { place: () => Promise.resolve({ kind: 'refused', reason: 'stopped' }), cancel: () => Promise.resolve({ kind: 'canceled' }), ...(amend ? { amend } : {}) },
    oneClose: { close: () => Promise.resolve({ kind: 'flat', fractionLeft: false }), putBack: () => Promise.resolve({ kind: 'none' }), offered: () => 0 },
    market: () => Promise.reject(new Error('no market read')),
    feeOf: () => Promise.resolve(undefined),
    ledger: { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([]) },
    positions: () => Promise.resolve({ markets: [], events: [] }),
    account: () => 0,
    book: () => undefined,
    watchBook: () => () => {},
    onOrdersChanged: () => () => {},
    log: (line) => void logs.push(line),
    setTimer: () => 0,
    clearTimer: () => {},
    ...over,
  });
}

/** The service's answer to one move when the gateway answers `r` (or rejects with it, when it is an Error). */
const moveWith = (r: unknown) => serviceWith(() => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r as AmendResult))).amend(KEY, 3_500, 200);

describe('the move', () => {
  it('hands the gateway exactly the three fields it was given, once (the YES price, fluffyfiesta\'s decision 30)', async () => {
    const amend = vi.fn((_i: unknown): Promise<AmendResult> => Promise.resolve({ kind: 'amended', orderKey: KEY }));
    await serviceWith(amend).amend(KEY, 3_500, 200);
    expect(amend).toHaveBeenCalledTimes(1);
    expect(amend.mock.calls[0]![0]).toStrictEqual({ orderKey: KEY, price: 3_500, count: 200 });
  });

  it("maps an amended answer's counts when present, and to null when absent or unreadable (unknown, never 0)", async () => {
    expect(await moveWith({ kind: 'amended', orderKey: KEY, filledByAmend: 100, remainingCount: 0 })).toStrictEqual({ kind: 'amended', filled: 100, left: 0 });
    expect(await moveWith({ kind: 'amended', orderKey: KEY })).toStrictEqual({ kind: 'amended', filled: null, left: null });
    for (const bad of [-1, 1.5, Number.NaN, Infinity, 2 ** 53, '100', null]) {
      expect(await moveWith({ kind: 'amended', orderKey: KEY, filledByAmend: bad, remainingCount: bad })).toStrictEqual({ kind: 'amended', filled: null, left: null });
    }
  });

  it('maps a refusal, a not-amended and an unknown (with its code only when it is a plain word)', async () => {
    expect(await moveWith({ kind: 'refused', reason: 'amend-grows' })).toStrictEqual({ kind: 'refused', reason: 'amend-grows' });
    expect(await moveWith({ kind: 'not-amended', orderKey: KEY, code: 'invalid_order' })).toStrictEqual({ kind: 'not-amended', code: 'invalid_order' });
    expect(await moveWith({ kind: 'unknown', orderKey: KEY, code: 'timeout' })).toStrictEqual({ kind: 'unknown', code: 'timeout' });
    expect(await moveWith({ kind: 'unknown', orderKey: KEY })).toStrictEqual({ kind: 'unknown' });
    expect(await moveWith({ kind: 'unknown', orderKey: KEY, code: 'KXSECRET-1 failed' })).toStrictEqual({ kind: 'unknown' });
  });

  it('is unknown, never amended, on a throw, a rejection or an answer it does not know', async () => {
    const logs: string[] = [];
    const thrown = serviceWith(() => {
      throw new Error('KXSECRET-1');
    }, logs);
    expect(await thrown.amend(KEY, 4_000, 100)).toStrictEqual({ kind: 'unknown' });
    expect(await moveWith(new Error('KXSECRET-1'))).toStrictEqual({ kind: 'unknown' });
    for (const odd of [undefined, null, 'amended', {}, { kind: 'moved' }, { kind: 'refused' }, { kind: 'not-amended', orderKey: KEY }]) {
      expect(await moveWith(odd)).toStrictEqual({ kind: 'unknown' });
    }
    expect(logs).toEqual(['ticket: amend outcome unknown']);
  });

  it("watches the order's book (its market from the store) for the move's length, and refuses book-not-watched when the watch can't be taken", async () => {
    const watching: string[] = [];
    const ledger = { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([{ orderKey: KEY, ticker: 'KXTEST-1' }] as never) };
    const seen: string[][] = [];
    const amend = vi.fn((_i: unknown): Promise<AmendResult> => (seen.push([...watching]), seen.length === 1 ? Promise.resolve({ kind: 'amended', orderKey: KEY }) : Promise.reject(new Error('KXTEST-1'))));
    const svc = serviceWith(amend, [], { ledger, watchBook: (t) => (watching.push(t), () => void watching.pop()) });
    expect(await svc.amend(KEY, 4_000, 100)).toStrictEqual({ kind: 'amended', filled: null, left: null });
    // A rejection releases the watch too.
    expect(await svc.amend(KEY, 4_100, 100)).toStrictEqual({ kind: 'unknown' });
    expect(seen).toEqual([['KXTEST-1'], ['KXTEST-1']]);
    expect(watching).toEqual([]);
    const noWatch = serviceWith(amend, [], { ledger, watchBook: () => { throw new Error('KXTEST-1'); } });
    expect(await noWatch.amend(KEY, 4_000, 100)).toStrictEqual({ kind: 'refused', reason: 'book-not-watched' });
    expect(amend).toHaveBeenCalledTimes(2);
  });

  it('refuses a move amend-off when the gateway has none, and stopped after stop, sending nothing', async () => {
    expect(await serviceWith(undefined).amend(KEY, 4_000, 100)).toStrictEqual({ kind: 'refused', reason: 'amend-off' });
    const amend = vi.fn((_i: unknown): Promise<AmendResult> => Promise.resolve({ kind: 'amended', orderKey: KEY }));
    const svc = serviceWith(amend);
    svc.stop();
    expect(await svc.amend(KEY, 4_000, 100)).toStrictEqual({ kind: 'refused', reason: 'stopped' });
    expect(amend).not.toHaveBeenCalled();
  });
});
