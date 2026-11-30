/**
 * The gateway's order group per exchange index (Kenning's decision 39): a resting order carries the group of its market's own exchange index, which the
 * market must say; an index with no saved group, or a market that doesn't say its index, is refused `no-order-group` before anything is
 * committed or sent. The group is looked at again before the commit and before the send, for the same index. An immediate close carries no
 * group and is not judged by index. The status check's shard rules are in gateway-state.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, type GatewayOptions, type GatewayRefusal } from './gateway';

const NOW = 1_800_000_000_000;
const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

/** A resting order: buy YES at 49 cents (a bid), below the ask of 51, with no position. */
const RESTING = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 4900, count: 100 } as const;
/** An immediate close of 1 contract: sell YES at 49 cents against the 49 bid, closing a position of 2. */
const CLOSE = { ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 4900, count: 100, close: true } as const;

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

type Groups = Record<number, string | undefined>;

function setup(marketExtra: Record<string, unknown>, position = 0, groupOverrides: Partial<GatewayOptions['groups']> = {}) {
  const commits: OrderCommitInput[] = [];
  const creates: OrderRequest[] = [];
  const logs: string[] = [];
  /** The saved group of each exchange index: indexes 0, 2 and 3 have one, index 1 (Kalshi's combos) none. */
  const groups: Groups = { 0: 'G0', 2: 'G2', 3: 'G3' };
  const asked: number[] = [];
  const hooks = { afterCommit: (): void => undefined, duringFee: (): void => undefined };
  const placed: CreateOutcome = { kind: 'placed', orderId: 'ORD1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      getOrders: () => Promise.resolve({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      getHistoricalOrders: () => Promise.resolve({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      historicalCutoff: () => Promise.resolve({ kind: 'ok', ordersUpdatedMs: 0 }),
      create: (request, opts) => {
        // the way the real order client does, right before signing: a withdrawn create is refused locally and nothing is sent
        hooks.afterCommit();
        if (opts?.mayStillSend?.() === false) return Promise.resolve({ kind: 'refused', status: 0, code: 'withdrawn' as never });
        creates.push(request);
        return Promise.resolve(placed);
      },
      cancel: () => Promise.resolve({ kind: 'unknown' }),
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: {
      orderGroupId: (index) => {
        asked.push(index);
        return groups[index];
      },
      onOrderRefused: () => undefined,
      isTripped: () => false,
      ...groupOverrides,
    },
    ledger: {
      isReady: () => true,
      commitOrder: (input): Promise<OrderCommitResult> => {
        commits.push(input);
        return Promise.resolve('committed');
      },
      dayCost: () => Promise.resolve(0),
      latestLocalDate: () => Promise.resolve(undefined),
      getOrder: () => Promise.resolve(undefined),
      openOrders: () => Promise.resolve([]),
    },
    steps: { record: () => undefined, holds: () => false },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4900, bestAsk: 5100 }),
    market: (ticker) =>
      Promise.resolve({ ticker, eventTicker: 'KXTEST', status: 'active', priceRanges: [{ start: 0, end: 10000, step: 100 }], ...marketExtra } as unknown as Market),
    feeOf: () => {
      hooks.duringFee();
      return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
    },
    portfolio: {
      positions: () => Promise.resolve({ markets: position === 0 ? [] : [{ ticker: 'KXTEST-1', position }], events: [] }) as never,
      userDataTimestamp: () => Promise.resolve(NOW + 200_000),
    },
    account: () => 0,
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => void logs.push(line),
    now: () => NOW,
    localDate: () => '2026-11-18',
    newOrderKey: () => 'key-1',
    lookupTimers: { setTimer: () => undefined, clearTimer: () => undefined },
  };
  return { gateway: createGateway(options), commits, creates, logs, groups, asked, hooks, options };
}

async function expectRefused(s: ReturnType<typeof setup>, reason: GatewayRefusal, intent: unknown = RESTING): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.commits).toEqual([]);
  expect(s.creates).toEqual([]);
}

describe('the gateway: one order group per exchange index (check 9, Kenning\'s decision 39)', () => {
  for (const [index, group] of [
    [0, 'G0'],
    [2, 'G2'],
    [3, 'G3'],
  ] as const) {
    it(`a resting order on a market of index ${String(index)} goes, carrying that index's own group (${group})`, async () => {
      const s = setup({ exchangeIndex: index, exchangeIndexGiven: true });
      expect(await s.gateway.place(RESTING)).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
      expect(s.commits).toHaveLength(1);
      expect(s.creates).toHaveLength(1);
      expect(s.creates[0]?.orderGroupId).toBe(group);
      // the group was asked for only by the market's own index: the pick, the look before the commit and the look before the send
      expect(s.asked).toEqual([index, index, index]);
    });
  }

  it('an index with no saved group (index 1, Kalshi\'s combos) is refused no-order-group: nothing committed, nothing sent', async () => {
    await expectRefused(setup({ exchangeIndex: 1, exchangeIndexGiven: true }), 'no-order-group');
  });

  it('an index whose group is not a usable string is refused no-order-group, as is a keeper that throws', async () => {
    for (const answer of [undefined, '', 5 as never]) {
      const s = setup({ exchangeIndex: 2, exchangeIndexGiven: true });
      s.groups[2] = answer;
      await expectRefused(s, 'no-order-group');
    }
    const throwing = setup({ exchangeIndex: 2, exchangeIndexGiven: true }, 0, {
      orderGroupId: () => {
        throw new Error('keepers down');
      },
    });
    await expectRefused(throwing, 'no-order-group');
  });

  it('a market that does not say its index is refused no-order-group, and nothing is committed or sent', async () => {
    for (const extra of [{}, { exchangeIndex: 0 }, { exchangeIndex: 0, exchangeIndexGiven: false }, { exchangeIndex: 0, exchangeIndexGiven: 'true' }]) {
      const s = setup(extra);
      await expectRefused(s, 'no-order-group');
      expect(s.asked).toEqual([]);
    }
  });

  it('a market whose index is not a valid one (negative, fractional, past 1000, not a number) is refused no-order-group without asking the keepers', async () => {
    for (const index of [-1, 2.5, 1001, Number.NaN, '2']) {
      const s = setup({ exchangeIndex: index, exchangeIndexGiven: true });
      await expectRefused(s, 'no-order-group');
      expect(s.asked).toEqual([]);
    }
  });

  it('is after the market is known to be active, and before the price grid', async () => {
    await expectRefused(setup({ exchangeIndex: 1, exchangeIndexGiven: true, status: 'closed' }), 'market-not-active');
    await expectRefused(setup({ exchangeIndex: 1, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 1000 }] }), 'no-order-group');
  });
});

describe('the gateway: hasGroup, the early look (check 4, Kenning\'s decision 39)', () => {
  it('hasGroup false refuses a resting order no-order-group early: the market is not read and the keepers are not asked', async () => {
    let marketReads = 0;
    const s = setup({ exchangeIndex: 0, exchangeIndexGiven: true }, 0, { hasGroup: () => false });
    const read = s.options.market;
    s.options.market = (t) => {
      marketReads += 1;
      return read(t);
    };
    const g = createGateway(s.options);
    expect(await g.place(RESTING)).toEqual({ kind: 'refused', reason: 'no-order-group' });
    expect(marketReads).toBe(0);
    expect(s.asked).toEqual([]);
    expect(s.commits).toEqual([]);
    expect(s.creates).toEqual([]);
  });

  it('hasGroup that throws, or answers anything but a plain true, refuses no-order-group early', async () => {
    const throwing = setup({ exchangeIndex: 0, exchangeIndexGiven: true }, 0, {
      hasGroup: () => {
        throw new Error('keepers down');
      },
    });
    await expectRefused(throwing, 'no-order-group');
    expect(throwing.asked).toEqual([]);
    for (const answer of [undefined, null, 1, 'true'] as unknown[]) {
      const s = setup({ exchangeIndex: 0, exchangeIndexGiven: true }, 0, { hasGroup: () => answer as boolean });
      await expectRefused(s, 'no-order-group');
      expect(s.asked).toEqual([]);
    }
  });

  it('hasGroup true leaves the pick to decide: an index with a group goes, one without is refused', async () => {
    const goes = setup({ exchangeIndex: 3, exchangeIndexGiven: true }, 0, { hasGroup: () => true });
    expect(await goes.gateway.place(RESTING)).toMatchObject({ kind: 'placed' });
    expect(goes.creates[0]?.orderGroupId).toBe('G3');
    await expectRefused(setup({ exchangeIndex: 1, exchangeIndexGiven: true }, 0, { hasGroup: () => true }), 'no-order-group');
  });

  it('an immediate close is not refused for hasGroup false', async () => {
    const s = setup({ exchangeIndex: 0, exchangeIndexGiven: true }, 200, { hasGroup: () => false });
    expect(await s.gateway.place(CLOSE)).toMatchObject({ kind: 'placed' });
  });
});

describe('the gateway: the order\'s group is looked at again, for its own index (Kenning\'s decision 39)', () => {
  it('a group that changes during the reads before the commit refuses no-order-group: nothing committed or sent', async () => {
    const s = setup({ exchangeIndex: 2, exchangeIndexGiven: true });
    s.hooks.duringFee = () => {
      s.groups[2] = 'G2-replaced';
    };
    await expectRefused(s, 'no-order-group');
  });

  it('a group lost during those reads refuses no-order-group too', async () => {
    const s = setup({ exchangeIndex: 3, exchangeIndexGiven: true });
    s.hooks.duringFee = () => {
      s.groups[3] = undefined;
    };
    await expectRefused(s, 'no-order-group');
  });

  it('another index\'s group changing in the meantime does not matter', async () => {
    const s = setup({ exchangeIndex: 2, exchangeIndexGiven: true });
    s.hooks.duringFee = () => {
      s.groups[0] = 'G0-replaced';
      s.groups[3] = undefined;
    };
    expect(await s.gateway.place(RESTING)).toMatchObject({ kind: 'placed' });
    expect(s.creates[0]?.orderGroupId).toBe('G2');
  });

  it('a group that changes between the commit and the send withdraws the order: committed, refused locally, nothing sent', async () => {
    const s = setup({ exchangeIndex: 3, exchangeIndexGiven: true });
    s.hooks.afterCommit = () => {
      s.groups[3] = 'G3-replaced';
    };
    const r = await s.gateway.place(RESTING);
    expect(r).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
    expect(s.commits).toHaveLength(1);
    expect(s.creates).toEqual([]);
  });

  it('a group lost between the commit and the send withdraws the order too', async () => {
    const s = setup({ exchangeIndex: 2, exchangeIndexGiven: true });
    s.hooks.afterCommit = () => {
      s.groups[2] = undefined;
    };
    expect(await s.gateway.place(RESTING)).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
    expect(s.creates).toEqual([]);
  });

  it('another index\'s group changing between the commit and the send does not withdraw the order', async () => {
    const s = setup({ exchangeIndex: 2, exchangeIndexGiven: true });
    s.hooks.afterCommit = () => {
      s.groups[0] = 'G0-replaced';
      s.groups[3] = undefined;
    };
    expect(await s.gateway.place(RESTING)).toMatchObject({ kind: 'placed' });
    expect(s.creates[0]?.orderGroupId).toBe('G2');
  });
});

describe('the gateway: an immediate close is not judged by index (Kenning\'s decision 39)', () => {
  it('an immediate close on index 3 carries no group and asks the keepers for none', async () => {
    const s = setup({ exchangeIndex: 3, exchangeIndexGiven: true }, 200);
    expect(await s.gateway.place(CLOSE)).toMatchObject({ kind: 'placed' });
    expect(s.creates).toHaveLength(1);
    expect('orderGroupId' in (s.creates[0] ?? {})).toBe(false);
    expect(s.asked).toEqual([]);
  });

  it('an immediate close goes on an index that has no group (index 1), and when the market does not say its index', async () => {
    const one = setup({ exchangeIndex: 1, exchangeIndexGiven: true }, 200);
    expect(await one.gateway.place(CLOSE)).toMatchObject({ kind: 'placed' });
    const silent = setup({}, 200);
    expect(await silent.gateway.place(CLOSE)).toMatchObject({ kind: 'placed' });
  });
});
