import { generateKeyPairSync, verify } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import type { PerpBalance, PerpSubaccountBalance } from '../kalshi/margin-account';
import type { OrderFetch } from '../kalshi/orders';
import type { TradingKey } from '../trading-keys';
import { createPerpsSubaccountTransfer, MAX_SUBACCOUNT_MICRO, type PerpsSubaccountTransferOptions } from './subaccount-transfer';

const pair = generateKeyPairSync('ed25519');
const KEY: TradingKey = { signer: loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: '11111111-2222-3333-4444-5555555555aa' };
const BASE = 'https://api.elections.kalshi.com/trade-api/v2';
const ID_1 = '9f0e7c1a-6b1d-4c53-8d0a-0123456789ab';
const ID_2 = '9f0e7c1a-6b1d-4c53-8d0a-0123456789ac';
const SUB = 7;

type Reply = { status: number; body?: unknown; text?: string; unreadable?: true } | 'no-answer' | 'redirect' | 'hang';

const sub = (subaccount: number, accountEquity: number): PerpSubaccountBalance => ({
  subaccount,
  subaccountType: 'cross',
  positionValue: 0,
  accountEquity,
  maintenanceMargin: 0,
  initialMargin: 0,
  restingOrdersMargin: 0,
  availableBalance: 0,
});
const balanceWith = (equity: number): PerpBalance => ({ subaccounts: [sub(0, 500_000_000), sub(SUB, equity)], settledFunds: null });

function setup(replies: Reply[], over: Partial<PerpsSubaccountTransferOptions> = {}) {
  const seen: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const lines: string[] = [];
  const asked = { key: 0, balance: 0 };
  const ids = [ID_1, ID_2];
  const fetch: OrderFetch = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    const r = replies.shift() ?? { status: 500 };
    if (r === 'no-answer') throw new TypeError('fetch failed');
    if (r === 'redirect') throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
    if (r === 'hang') return new Promise<never>(() => {});
    return {
      status: r.status,
      text: async () => {
        if (r.unreadable) throw new Error('body lost');
        return r.text ?? JSON.stringify(r.body ?? {});
      },
    };
  };
  const t = createPerpsSubaccountTransfer({
    environment: 'production',
    synthetic: false,
    baseUrl: BASE,
    fetch,
    moneyKey: () => (asked.key++, KEY),
    transferAllowed: () => true,
    readBalance: async () => (asked.balance++, balanceWith(40_000_000)),
    subaccount: () => SUB,
    newTransferId: () => ids.shift() ?? ID_2,
    now: () => 1_900_000_000_123,
    log: (l) => lines.push(l),
    ...over,
  });
  return { t, seen, lines, asked };
}

const sentBody = (s: { body?: string }): unknown => JSON.parse(s.body!);

describe('the send', () => {
  it('moves in from the primary to the app subaccount, in cents, with a fresh UUID, signed with the money key over the full path', async () => {
    const s = setup([{ status: 200, body: {} }]);
    expect(await s.t.move('in', 500)).toEqual({ kind: 'moved' });
    expect(s.seen).toHaveLength(1);
    const req = s.seen[0]!;
    expect([req.method, new URL(req.url).pathname]).toEqual(['POST', '/trade-api/v2/portfolio/margin/subaccounts/transfer']);
    expect(sentBody(req)).toEqual({ client_transfer_id: ID_1, from_subaccount: 0, to_subaccount: SUB, amount_cents: 500 });
    expect(req.headers['KALSHI-ACCESS-KEY']).toBe(KEY.keyId);
    expect(req.headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1900000000123');
    expect(req.headers['Content-Type']).toBe('application/json');
    const signed = Buffer.from('1900000000123POST/trade-api/v2/portfolio/margin/subaccounts/transfer');
    expect(verify(null, signed, pair.publicKey, Buffer.from(req.headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);
  });

  it('moves out from the app subaccount to the primary, with no balance read', async () => {
    const s = setup([{ status: 200, body: {} }]);
    expect(await s.t.move('out', 10_000)).toEqual({ kind: 'moved' });
    expect(sentBody(s.seen[0]!)).toEqual({ client_transfer_id: ID_1, from_subaccount: SUB, to_subaccount: 0, amount_cents: 10_000 });
    expect(s.asked.balance).toBe(0);
  });

  it('gives each move a new client transfer ID and never resends one', async () => {
    const s = setup([{ status: 200, body: {} }, 'no-answer']);
    expect(await s.t.move('out', 100)).toEqual({ kind: 'moved' });
    expect(await s.t.move('out', 100)).toEqual({ kind: 'unknown' });
    expect(s.seen.map((r) => (sentBody(r) as { client_transfer_id: string }).client_transfer_id)).toEqual([ID_1, ID_2]);
    expect(s.seen).toHaveLength(2);
  });

  it('runs moves one at a time, in order', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const fetch: OrderFetch = async (_url, init) => {
      const body = JSON.parse(init.body!) as { amount_cents: number };
      order.push(`start ${body.amount_cents}`);
      if (body.amount_cents === 1) await gate;
      order.push(`end ${body.amount_cents}`);
      return { status: 200, text: async () => '{}' };
    };
    const s = setup([], { fetch });
    const a = s.t.move('out', 1);
    const b = s.t.move('out', 2);
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['start 1']);
    release();
    expect(await a).toEqual({ kind: 'moved' });
    expect(await b).toEqual({ kind: 'moved' });
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('refuses a new ID that is not a UUID, or a maker that throws, as not-sent', async () => {
    for (const newTransferId of [() => 'not a uuid', () => { throw new Error('no'); }]) {
      const s = setup([], { newTransferId });
      expect(await s.t.move('out', 100)).toEqual({ kind: 'refused', reason: 'not-sent' });
      expect(s.seen).toHaveLength(0);
    }
  });

  it('refuses a clock that is not a number as not-sent', async () => {
    const s = setup([], { now: () => Number.NaN });
    expect(await s.t.move('out', 100)).toEqual({ kind: 'refused', reason: 'not-sent' });
    expect(s.seen).toHaveLength(0);
  });

  it('throws at creation on a bad production address, as every sender does', () => {
    expect(() => setup([], { baseUrl: 'https://example.com/trade-api/v2' })).toThrow();
  });
});

describe('refused locally, nothing sent', () => {
  it('a synthetic run or another environment than production is synthetic, the key not asked for', async () => {
    const cases: Partial<PerpsSubaccountTransferOptions>[] = [{ synthetic: true }, { environment: 'demo' as unknown as 'production' }];
    for (const over of cases) {
      const s = setup([], over);
      expect(await s.t.move('in', 100)).toEqual({ kind: 'refused', reason: 'synthetic' });
      expect([s.seen.length, s.asked.key, s.asked.balance]).toEqual([0, 0, 0]);
    }
  });

  it('no app subaccount is no-subaccount', async () => {
    for (const value of [undefined, 0, 64, 1.5, -1, Number.NaN, '7']) {
      const s = setup([], { subaccount: () => value as number | undefined });
      expect(await s.t.move('in', 100)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
      expect([s.seen.length, s.asked.balance]).toEqual([0, 0]);
    }
    const thrown = setup([], { subaccount: () => { throw new Error('x'); } });
    expect(await thrown.t.move('out', 100)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    for (const ok of [1, 63]) expect(await setup([{ status: 200 }], { subaccount: () => ok }).t.move('out', 100)).toEqual({ kind: 'moved' });
  });

  it('no money key, or transfers not allowed exactly true, is no-money-key', async () => {
    const cases: Partial<PerpsSubaccountTransferOptions>[] = [
      { moneyKey: () => undefined },
      { moneyKey: () => { throw new Error('x'); } },
      { transferAllowed: () => false },
      { transferAllowed: () => 'true' as unknown as boolean },
      { transferAllowed: () => { throw new Error('x'); } },
    ];
    for (const over of cases) {
      const s = setup([], over);
      expect(await s.t.move('in', 100)).toEqual({ kind: 'refused', reason: 'no-money-key' });
      expect([s.seen.length, s.asked.balance]).toEqual([0, 0]);
    }
  });

  it('a key taken away while the move waited is no-money-key, nothing sent', async () => {
    let allowed = true;
    const s = setup([], { transferAllowed: () => allowed, readBalance: async () => ((allowed = false), balanceWith(0)) });
    expect(await s.t.move('in', 100)).toEqual({ kind: 'refused', reason: 'no-money-key' });
    expect(s.seen).toHaveLength(0);
  });

  it('an amount that is not a safe integer from 1 to 10,000 cents, or a bad direction, is bad-request', async () => {
    for (const amount of [0, -1, 10_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      const s = setup([]);
      expect(await s.t.move('out', amount as number)).toEqual({ kind: 'refused', reason: 'bad-request' });
      expect(s.seen).toHaveLength(0);
    }
    const s = setup([]);
    expect(await s.t.move('sideways' as 'in', 100)).toEqual({ kind: 'refused', reason: 'bad-request' });
    for (const amount of [1, 10_000]) expect(await setup([{ status: 200 }]).t.move('out', amount)).toEqual({ kind: 'moved' });
  });
});

describe('a move in checks the cap', () => {
  it('lets a move that leaves the subaccount at exactly $100 through, and refuses a cent more as over-cap', async () => {
    const at = setup([{ status: 200 }], { readBalance: async () => balanceWith(MAX_SUBACCOUNT_MICRO - 500 * 10_000) });
    expect(await at.t.move('in', 500)).toEqual({ kind: 'moved' });
    const over = setup([], { readBalance: async () => balanceWith(MAX_SUBACCOUNT_MICRO - 500 * 10_000 + 1) });
    expect(await over.t.move('in', 500)).toEqual({ kind: 'refused', reason: 'over-cap' });
    expect(over.seen).toHaveLength(0);
  });

  it('reads the balance fresh for every move in', async () => {
    const s = setup([{ status: 200 }, { status: 200 }]);
    await s.t.move('in', 100);
    await s.t.move('in', 100);
    expect(s.asked.balance).toBe(2);
  });

  it('a move out needs no cap, even with the subaccount over $100', async () => {
    const s = setup([{ status: 200 }], { readBalance: async () => balanceWith(MAX_SUBACCOUNT_MICRO * 5) });
    expect(await s.t.move('out', 100)).toEqual({ kind: 'moved' });
  });

  it('a subaccount the list leaves out counts as holding nothing: a new one, not listed until funded, takes a first move of up to $100', async () => {
    const empty = async (): Promise<PerpBalance> => ({ subaccounts: [sub(0, 1)], settledFunds: null });
    const s = setup([{ status: 200, text: '{}' }], { readBalance: empty });
    expect(await s.t.move('in', 10_000)).toEqual({ kind: 'moved' });
    expect(s.seen).toHaveLength(1);
  });

  it('a read that fails, hangs or cannot be read, or a subaccount listed twice, is balance-unreadable', async () => {
    const reads: (() => Promise<PerpBalance>)[] = [
      async () => { throw new Error('read failed'); },
      () => { throw new Error('sync throw'); },
      () => new Promise<PerpBalance>(() => {}),
      async () => ({ subaccounts: [sub(SUB, 1), sub(SUB, 1)], settledFunds: null }),
      async () => ({ subaccounts: [{ ...sub(SUB, 0), accountEquity: 1.5 }], settledFunds: null }),
      async () => ({ subaccounts: [{ ...sub(SUB, 0), accountEquity: Number.NaN }], settledFunds: null }),
      async () => null as unknown as PerpBalance,
      async () => ({ subaccounts: 'x' }) as unknown as PerpBalance,
    ];
    for (const readBalance of reads) {
      const s = setup([], { readBalance, timeoutMs: 20 });
      expect(await s.t.move('in', 100)).toEqual({ kind: 'refused', reason: 'balance-unreadable' });
      expect(s.seen).toHaveLength(0);
    }
  });

  it('a subaccount showing a position, or margin held for one, refuses a move in as position-open: its equity may carry a loss', async () => {
    const shown: Partial<PerpSubaccountBalance>[] = [{ positionValue: -30_000_000 }, { positionValue: 5 }, { initialMargin: 1 }, { maintenanceMargin: 1 }];
    for (const over of shown) {
      // $100 in and a position at -$30: the equity reads $70, so a $30 move in would pass the cap on its own.
      const readBalance = async (): Promise<PerpBalance> => ({ subaccounts: [sub(0, 500_000_000), { ...sub(SUB, 70_000_000), ...over }], settledFunds: null });
      const s = setup([{ status: 200 }], { readBalance });
      expect(await s.t.move('in', 3000)).toEqual({ kind: 'refused', reason: 'position-open' });
      expect(s.seen).toHaveLength(0);
    }
  });

  it('a negative equity refuses a move in as balance-unreadable; an equity of 0 takes one', async () => {
    const negative = setup([{ status: 200 }], { readBalance: async () => balanceWith(-1) });
    expect(await negative.t.move('in', 100)).toEqual({ kind: 'refused', reason: 'balance-unreadable' });
    expect(negative.seen).toHaveLength(0);
    expect(await setup([{ status: 200 }], { readBalance: async () => balanceWith(0) }).t.move('in', 100)).toEqual({ kind: 'moved' });
  });

  it('a move out goes with a position open or a negative equity', async () => {
    const entries = [{ ...sub(SUB, 70_000_000), positionValue: -30_000_000, initialMargin: 1, maintenanceMargin: 1 }, sub(SUB, -1)];
    for (const entry of entries) {
      const s = setup([{ status: 200 }], { readBalance: async () => ({ subaccounts: [entry], settledFunds: null }) });
      expect(await s.t.move('out', 100)).toEqual({ kind: 'moved' });
    }
  });
});

describe('the floor: a read that lags cannot let two moves in past the cap', () => {
  const zero = async (): Promise<PerpBalance> => balanceWith(0);
  const unlisted = async (): Promise<PerpBalance> => ({ subaccounts: [sub(0, 500_000_000)], settledFunds: null });
  const DENIED: Reply = { status: 403, body: { error: { code: 'permission_denied' } } };

  it('two quick $100 moves in against a read that keeps showing 0: the second is over-cap', async () => {
    const s = setup([{ status: 200 }, { status: 200 }], { readBalance: zero });
    expect(await Promise.all([s.t.move('in', 10_000), s.t.move('in', 10_000)])).toEqual([{ kind: 'moved' }, { kind: 'refused', reason: 'over-cap' }]);
    expect(s.seen).toHaveLength(1);
  });

  it('two quick $100 moves in against a subaccount still unlisted: the second is balance-unreadable, the first made or unknown', async () => {
    for (const first of [{ status: 200 }, 'no-answer'] as Reply[]) {
      const s = setup([first, { status: 200 }], { readBalance: unlisted });
      const [, second] = await Promise.all([s.t.move('in', 10_000), s.t.move('in', 10_000)]);
      expect(second).toEqual({ kind: 'refused', reason: 'balance-unreadable' });
      expect(s.seen).toHaveLength(1);
    }
  });

  it('counts up to the cap: $60 then $40 goes, a cent more does not', async () => {
    const s = setup([{ status: 200 }, { status: 200 }, { status: 200 }], { readBalance: zero });
    expect(await Promise.all([s.t.move('in', 6000), s.t.move('in', 4000), s.t.move('in', 1)])).toEqual([{ kind: 'moved' }, { kind: 'moved' }, { kind: 'refused', reason: 'over-cap' }]);
  });

  it('raises the floor from the balance the cap was checked against, not the lagging read alone', async () => {
    // $50, then $30 twice against a read that still shows 0: the floor is $80 after the second, so the third is refused.
    const s = setup([{ status: 200 }, { status: 200 }, { status: 200 }], { readBalance: zero });
    expect(await s.t.move('in', 5000)).toEqual({ kind: 'moved' });
    expect(await s.t.move('in', 3000)).toEqual({ kind: 'moved' });
    expect(await s.t.move('in', 3000)).toEqual({ kind: 'refused', reason: 'over-cap' });
  });

  it('an unknown move in raises the floor as a made one does', async () => {
    const s = setup(['no-answer', { status: 200 }], { readBalance: zero });
    expect(await s.t.move('in', 10_000)).toEqual({ kind: 'unknown' });
    expect(await s.t.move('in', 1)).toEqual({ kind: 'refused', reason: 'over-cap' });
    expect(s.seen).toHaveLength(1);
  });

  it('a move in that Kalshi refuses leaves the floor, and an unlisted subaccount still counts as empty', async () => {
    for (const readBalance of [zero, unlisted]) {
      const s = setup([{ status: 400, body: { error: { code: 'insufficient_balance' } } }, { status: 200 }], { readBalance });
      expect(await s.t.move('in', 10_000)).toEqual({ kind: 'refused', reason: 'insufficient_balance' });
      expect(await s.t.move('in', 10_000)).toEqual({ kind: 'moved' });
    }
  });

  it('a move out made lowers the floor by its amount', async () => {
    const s = setup([{ status: 200 }, { status: 200 }, { status: 200 }], { readBalance: zero });
    expect(await s.t.move('in', 10_000)).toEqual({ kind: 'moved' });
    expect(await s.t.move('out', 4000)).toEqual({ kind: 'moved' });
    expect(await s.t.move('in', 4000)).toEqual({ kind: 'moved' });
    expect(await s.t.move('in', 1)).toEqual({ kind: 'refused', reason: 'over-cap' });
  });

  it('a move out whose outcome is unknown, or that Kalshi refuses, leaves the floor', async () => {
    for (const out of ['no-answer', DENIED] as Reply[]) {
      const s = setup([{ status: 200 }, out, { status: 200 }], { readBalance: zero });
      expect(await s.t.move('in', 10_000)).toEqual({ kind: 'moved' });
      expect((await s.t.move('out', 4000)).kind).not.toBe('moved');
      expect(await s.t.move('in', 4000)).toEqual({ kind: 'refused', reason: 'over-cap' });
    }
  });
});

describe('answers', () => {
  it('a 200 with a JSON object is moved; another 2xx or an unreadable 200 is unknown', async () => {
    expect(await setup([{ status: 200, text: '{}' }]).t.move('out', 100)).toEqual({ kind: 'moved' });
    for (const r of [{ status: 201 }, { status: 204, text: '' }, { status: 200, text: 'not json' }, { status: 200, text: '' }, { status: 200, unreadable: true as const }]) {
      expect(await setup([r]).t.move('out', 100)).toEqual({ kind: 'unknown' });
    }
  });

  it('a 403 permission_denied is permission-denied, a word for a settlement or funding run and a key scope alike', async () => {
    const body = { error: { code: 'permission_denied', message: 'forbidden', details: 'margin withdrawals are temporarily disabled during settlement and funding' } };
    expect(await setup([{ status: 403, body }]).t.move('out', 100)).toEqual({ kind: 'refused', reason: 'permission-denied' });
    expect(await setup([{ status: 403, body: { code: 'permission_denied' } }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'permission-denied' });
  });

  it("another refusal carries Kalshi's code when it is a plain word, else other", async () => {
    expect(await setup([{ status: 400, body: { error: { code: 'insufficient_balance' } } }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'insufficient_balance' });
    expect(await setup([{ status: 403, body: { error: { code: 'insufficient_scope' } } }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'insufficient_scope' });
    expect(await setup([{ status: 404, body: { error: { code: 'not_found' } } }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'not_found' });
    for (const code of ['bad code', 'x:y', 'abc123', 42, undefined]) {
      expect(await setup([{ status: 400, body: { error: { code } } }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'other' });
    }
    expect(await setup([{ status: 400, text: 'not json' }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'other' });
    expect(await setup([{ status: 401, body: { error: { code: 'whatever' } } }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'unauthorized' });
    expect(await setup([{ status: 429 }]).t.move('in', 100)).toEqual({ kind: 'refused', reason: 'too_many_requests' });
  });

  it('a timeout, no answer, a redirect, a 5xx, a 408, a 409, an unlisted 4xx, an unreadable refusal or an unknown-outcome code is unknown, never resent', async () => {
    const replies: Reply[] = [
      'hang',
      'no-answer',
      'redirect',
      { status: 500 },
      { status: 503 },
      { status: 408 },
      { status: 409, body: { error: { code: 'conflict' } } },
      { status: 422, body: { error: { code: 'invalid' } } },
      { status: 400, unreadable: true },
      { status: 400, body: { error: { code: 'deadline_exceeded' } } },
      { status: 302 },
    ];
    for (const r of replies) {
      const s = setup([r], { timeoutMs: 20 });
      expect(await s.t.move('out', 100)).toEqual({ kind: 'unknown' });
      expect(s.seen).toHaveLength(1);
    }
  });
});

describe('lines', () => {
  it('are fixed phrases with codes at most: never an amount, an ID, a subaccount or a balance', async () => {
    const s = setup([{ status: 200 }, { status: 403, body: { error: { code: 'permission_denied' } } }, 'no-answer'], { readBalance: async () => balanceWith(12_345_678) });
    await s.t.move('in', 4321);
    await s.t.move('out', 4321);
    await s.t.move('out', 4321);
    await setup([], { readBalance: async () => balanceWith(MAX_SUBACCOUNT_MICRO) }).t.move('in', 4321);
    expect(s.lines).toEqual([
      'perps transfer: a move was made',
      'perps transfer: a move was refused (permission-denied)',
      'perps transfer: no answer; outcome unknown',
    ]);
    const text = s.lines.join('\n');
    for (const secret of ['4321', '43.21', ID_1, ID_2, KEY.keyId, '12345678', '12.34', String(SUB)]) expect(text).not.toContain(secret);
  });

  it('a log that throws loses the line and changes nothing', async () => {
    const s = setup([{ status: 200 }], { log: () => { throw new Error('x'); } });
    expect(await s.t.move('out', 100)).toEqual({ kind: 'moved' });
  });
});
