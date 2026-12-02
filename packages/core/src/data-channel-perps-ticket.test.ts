import type { CoreToUi, PerpsSubaccountView, PerpsTicketIntent, PerpsTransferResult } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { DataChannel, MAX_TICKET_ORDERS, type DataChannelOptions } from './data-channel';
import { gate, idle } from './data-channel-test-support';
import type { PerpPosition } from './kalshi/margin-account';
import type { PerpsCloseResult } from './perps/closer';
import type { PerpsSide, PerpsSidePlaceResult } from './perps/side';
import type { TicketService } from './ticket/ticket-service';

// The small perps ticket's requests and the perps alert push on the data channel (decision 46, 99a and 100a: takes only until step 6).
// No storage and no event ticket service: the perps requests need neither. Synthetic data only.

const BTC = 'KXBTCPERP';
const ETH = 'KXETHPERP';
/** An event market: a sound ticker, but no perps market. */
const EVENT_TICKER = 'KXTEST-26NOV17-T1';
// IDs with digits in them: a line or an answer holding one fails the no-ID check.
const ORDER_KEY = '123e4567-e89b-42d3-a456-426614174000';
const ORDER_ID = 'ORDER-7f3a9c11';
const SECRET = 'ZZSECRET ORDER-7f3a9c11';

/** 3 contracts long at $6.0420, the stop-loss at $5.90. */
const INTENT: PerpsTicketIntent = { ticker: BTC, side: 'bid', count: 300, price: 6_042_000, stopLossPrice: 5_900_000 };

type Side = Pick<PerpsSide, 'place' | 'close' | 'positionsIn'>;

const position = (o: Partial<PerpPosition> = {}): PerpPosition => ({
  subaccount: 5,
  subaccountType: 'cross',
  ticker: BTC,
  position: 300,
  entryPrice: 6_042_000,
  unrealizedPnl: 0,
  marginUsed: 1_000_000,
  fees: 30_000,
  roe: null,
  isPortfolio: false,
  ...o,
});

/** A perps side that records each call and answers as the test says. */
function fakeSide() {
  return {
    place: vi.fn(async (_intent: unknown): Promise<PerpsSidePlaceResult> => ({ kind: 'placed', orderKey: ORDER_KEY, orderId: ORDER_ID, filled: 300, resting: 0 })),
    close: vi.fn(async (_ticker: unknown): Promise<PerpsCloseResult> => ({ kind: 'closed' })),
    positionsIn: vi.fn(async (_ticker: string): Promise<PerpPosition[]> => [position()]),
  };
}

function make(over: Partial<DataChannelOptions> = {}, side: Side | null = fakeSide()) {
  const sent: CoreToUi[] = [];
  const dropped: string[] = [];
  const failures: string[] = [];
  const c = new DataChannel({
    send: (m) => sent.push(m),
    services: () => undefined,
    ...(side ? { perpsSide: side } : {}),
    onDrop: (r) => dropped.push(r),
    onFailure: (f) => failures.push(f),
    ...over,
  });
  return { c, sent, dropped, failures };
}

const take = (id: number, intent: PerpsTicketIntent = INTENT) => ({ type: 'ticket-perps-take', id, intent });
const close = (id: number, ticker = BTC) => ({ type: 'ticket-perps-close', id, ticker });
const positions = (id: number, ticker = BTC) => ({ type: 'ticket-perps-position', id, ticker });

describe('ticket-perps-take', () => {
  it('maps the intent to a take with its stop-loss as a bracket with no take-profit, exactly', async () => {
    const side = fakeSide();
    const { c } = make({}, side);
    c.handle(take(1));
    c.handle(take(2, { ticker: ETH, side: 'ask', count: 1, price: 2_500_000, stopLossPrice: 2_600_000 }));
    await idle(c);
    expect(side.place.mock.calls).toStrictEqual([
      [{ ticker: BTC, side: 'bid', count: 300, price: 6_042_000, take: true, stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } }],
      [{ ticker: ETH, side: 'ask', count: 1, price: 2_500_000, take: true, stop: { kind: 'bracket', stopLossPrice: 2_600_000, takeProfitPrice: null } }],
    ]);
  });

  it.each<[string, PerpsSidePlaceResult, unknown]>([
    ['refused, with the reason word', { kind: 'refused', reason: 'takes-only' }, { kind: 'refused', reason: 'takes-only' }],
    ["refused, with the gateway's word", { kind: 'refused', reason: 'settling' }, { kind: 'refused', reason: 'settling' }],
    ['placed, with what filled and rests, never the order key or ID', { kind: 'placed', orderKey: ORDER_KEY, orderId: ORDER_ID, filled: 200, resting: 100 }, { kind: 'placed', filled: 200, resting: 100 }],
    ["not placed, with Kalshi's code, never the order key", { kind: 'not-placed', orderKey: ORDER_KEY, code: 'insufficient_balance' }, { kind: 'not-placed', code: 'insufficient_balance' }],
    ['unknown, never the order key', { kind: 'unknown', orderKey: ORDER_KEY }, { kind: 'unknown' }],
  ])("answers the side's result %s", async (_name, result, told) => {
    const side = fakeSide();
    side.place.mockResolvedValueOnce(result);
    const { c, sent } = make({}, side);
    c.handle(take(5));
    await idle(c);
    expect(sent).toStrictEqual([{ type: 'ticket-perps-take-result', id: 5, result: told }]);
  });

  it('answers a take that threw or rejected with unknown, never refused, and logs only the error class', async () => {
    const side = fakeSide();
    side.place
      .mockImplementationOnce(() => {
        throw new Error(SECRET);
      })
      .mockRejectedValueOnce(new TypeError(SECRET));
    const { c, sent, failures } = make({}, side);
    c.handle(take(1));
    c.handle(take(2));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 1, result: { kind: 'unknown' } },
      { type: 'ticket-perps-take-result', id: 2, result: { kind: 'unknown' } },
    ]);
    expect(failures).toStrictEqual(['ticket-perps-take: Error', 'ticket-perps-take: TypeError']);
  });

  it('still answers unknown when the failure logger throws too', async () => {
    const side = fakeSide();
    side.place.mockRejectedValueOnce(new Error(SECRET));
    side.close.mockRejectedValueOnce(new Error(SECRET));
    const { c, sent } = make({
      onFailure: () => {
        throw new Error('logger failed');
      },
    }, side);
    c.handle(take(1));
    c.handle(close(2));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 1, result: { kind: 'unknown' } },
      { type: 'ticket-perps-close-result', id: 2, result: { kind: 'unknown' } },
    ]);
  });
});

describe('ticket-perps-close', () => {
  it.each<[string, PerpsCloseResult, unknown]>([
    ['closed', { kind: 'closed' }, { kind: 'closed' }],
    ['refused, with the reason word', { kind: 'refused', reason: 'simulated' }, { kind: 'refused', reason: 'simulated' }],
    ['refused as stopped', { kind: 'refused', reason: 'stopped' }, { kind: 'refused', reason: 'stopped' }],
    ['stopped', { kind: 'stopped' }, { kind: 'stopped' }],
  ])("goes to the side with the ticker and answers its result %s", async (_name, result, told) => {
    const side = fakeSide();
    side.close.mockResolvedValueOnce(result);
    const { c, sent } = make({}, side);
    c.handle(close(3, ETH));
    await idle(c);
    expect(side.close.mock.calls).toStrictEqual([[ETH]]);
    expect(sent).toStrictEqual([{ type: 'ticket-perps-close-result', id: 3, result: told }]);
  });

  it('answers a Close that threw or rejected with unknown, and logs only the error class', async () => {
    const side = fakeSide();
    side.close
      .mockImplementationOnce(() => {
        throw new Error(SECRET);
      })
      .mockRejectedValueOnce(new RangeError(SECRET));
    const { c, sent, failures } = make({}, side);
    c.handle(close(1));
    c.handle(close(2));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-close-result', id: 1, result: { kind: 'unknown' } },
      { type: 'ticket-perps-close-result', id: 2, result: { kind: 'unknown' } },
    ]);
    expect(failures).toStrictEqual(['ticket-perps-close: Error', 'ticket-perps-close: RangeError']);
  });
});

describe('ticket-perps-position', () => {
  it("reads the market's positions and answers each as its position and subaccount type only", async () => {
    const side = fakeSide();
    side.positionsIn.mockResolvedValueOnce([position(), position({ subaccount: 64, subaccountType: 'isolated', position: -100 })]).mockResolvedValueOnce([]);
    const { c, sent } = make({}, side);
    c.handle(positions(1, BTC));
    await idle(c);
    c.handle(positions(2, ETH));
    await idle(c);
    expect(side.positionsIn.mock.calls).toStrictEqual([[BTC], [ETH]]);
    expect(sent).toStrictEqual([
      {
        type: 'ticket-perps-position-result',
        id: 1,
        positions: [
          { position: 300, subaccountType: 'cross' },
          { position: -100, subaccountType: 'isolated' },
        ],
        error: null,
      },
      { type: 'ticket-perps-position-result', id: 2, positions: [], error: null },
    ]);
  });

  it('answers a read that failed or threw with no positions and a fixed error word, with one line', async () => {
    const side = fakeSide();
    side.positionsIn
      .mockRejectedValueOnce(new Error(SECRET))
      .mockImplementationOnce(() => {
        throw new TypeError(SECRET);
      });
    const { c, sent, failures } = make({}, side);
    c.handle(positions(1));
    await idle(c);
    c.handle(positions(2));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-position-result', id: 1, positions: null, error: 'read-failed' },
      { type: 'ticket-perps-position-result', id: 2, positions: null, error: 'read-failed' },
    ]);
    expect(failures).toStrictEqual(['ticket-perps-position: Error', 'ticket-perps-position: TypeError']);
  });
});

describe('the perps requests refused before the side', () => {
  it('with no perps side: a take and a Close refused unavailable, a position read that error, nothing in flight', async () => {
    const { c, sent, failures } = make({}, null);
    c.handle(take(1));
    c.handle(close(2));
    c.handle(positions(3));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 1, result: { kind: 'refused', reason: 'unavailable' } },
      { type: 'ticket-perps-close-result', id: 2, result: { kind: 'refused', reason: 'unavailable' } },
      { type: 'ticket-perps-position-result', id: 3, positions: null, error: 'unavailable' },
    ]);
    expect(failures).toStrictEqual([]);
  });

  it('a ticker that is no perps market: refused not-a-perps-market, and the side is never asked', async () => {
    const side = fakeSide();
    const { c, sent } = make({}, side);
    c.handle(take(1, { ...INTENT, ticker: EVENT_TICKER }));
    c.handle(close(2, EVENT_TICKER));
    c.handle(positions(3, EVENT_TICKER));
    await idle(c);
    expect(side.place).not.toHaveBeenCalled();
    expect(side.close).not.toHaveBeenCalled();
    expect(side.positionsIn).not.toHaveBeenCalled();
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 1, result: { kind: 'refused', reason: 'not-a-perps-market' } },
      { type: 'ticket-perps-close-result', id: 2, result: { kind: 'refused', reason: 'not-a-perps-market' } },
      { type: 'ticket-perps-position-result', id: 3, positions: null, error: 'not-a-perps-market' },
    ]);
  });
});

describe('the perps requests on the channel', () => {
  it('go to the perps side, never the event ticket service, and need neither it nor the storage', async () => {
    const asked: string[] = [];
    const ticket = new Proxy({}, { get: (_t, key) => () => void asked.push(String(key)) }) as unknown as TicketService;
    const side = fakeSide();
    const { c, sent } = make({ ticket }, side);
    c.handle(take(1));
    c.handle(close(2));
    c.handle(positions(3));
    await idle(c);
    expect(asked).toStrictEqual([]);
    expect(sent.map((m) => m.type)).toStrictEqual(['ticket-perps-take-result', 'ticket-perps-close-result', 'ticket-perps-position-result']);
  });

  it('never drop an answer for a cancel from the page: a take or a Close that went is told whatever it asked meanwhile', async () => {
    const side = fakeSide();
    const g = gate();
    side.place.mockImplementationOnce(async () => (await g.wait, { kind: 'unknown', orderKey: ORDER_KEY }));
    side.close.mockImplementationOnce(async () => (await g.wait, { kind: 'stopped' }));
    side.positionsIn.mockImplementationOnce(async () => (await g.wait, []));
    const { c, sent } = make({}, side);
    c.handle(take(1));
    c.handle(close(2));
    c.handle(positions(3));
    for (const id of [1, 2, 3]) c.handle({ type: 'cancel', id });
    g.open();
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 1, result: { kind: 'unknown' } },
      { type: 'ticket-perps-close-result', id: 2, result: { kind: 'stopped' } },
      { type: 'ticket-perps-position-result', id: 3, positions: [], error: null },
    ]);
  });

  it("a take and a Close count toward the ticket's order pool: the next in flight is answered an error and never reaches the side", async () => {
    const side = fakeSide();
    const g = gate();
    side.place.mockImplementation(async () => (await g.wait, { kind: 'refused', reason: 'settling' }));
    const { c, sent } = make({}, side);
    side.close.mockImplementation(async () => (await g.wait, { kind: 'closed' }));
    for (let id = 1; id < MAX_TICKET_ORDERS; id++) c.handle(take(id));
    c.handle(close(100));
    expect(c.inFlight).toBe(MAX_TICKET_ORDERS);
    c.handle(take(998));
    c.handle(close(999));
    expect(sent).toStrictEqual([
      { type: 'error', id: 998, message: 'too many ticket requests at once; try again shortly' },
      { type: 'error', id: 999, message: 'too many ticket requests at once; try again shortly' },
    ]);
    expect(side.place).toHaveBeenCalledTimes(MAX_TICKET_ORDERS - 1);
    expect(side.close).toHaveBeenCalledTimes(1);
    g.open();
    await idle(c);
  });

  it('read the side at each request: one handed over after the channel was built is used from then on', async () => {
    const side = fakeSide();
    let current: Side | undefined;
    const sent: CoreToUi[] = [];
    const c = new DataChannel({
      send: (m) => sent.push(m),
      services: () => undefined,
      get perpsSide() {
        return current;
      },
    });
    c.handle(take(1));
    await idle(c);
    current = side;
    c.handle(take(2));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 1, result: { kind: 'refused', reason: 'unavailable' } },
      { type: 'ticket-perps-take-result', id: 2, result: { kind: 'placed', filled: 300, resting: 0 } },
    ]);
  });

  it('send nothing for an answer that comes after the channel closed', async () => {
    const side = fakeSide();
    const g = gate();
    side.place.mockImplementationOnce(async () => (await g.wait, { kind: 'unknown', orderKey: ORDER_KEY }));
    const { c, sent } = make({}, side);
    c.handle(take(1));
    c.close();
    g.open();
    await new Promise((r) => setImmediate(r));
    expect(side.place).toHaveBeenCalledTimes(1);
    expect(sent).toStrictEqual([]);
  });

  it('never put an ID or a value in a line or an answer', async () => {
    const side = fakeSide();
    side.place.mockRejectedValueOnce(new Error(SECRET));
    side.close.mockRejectedValueOnce(new Error(SECRET));
    side.positionsIn.mockRejectedValueOnce(new Error(SECRET));
    const { c, sent, failures, dropped } = make({}, side);
    c.handle(take(1));
    c.handle(take(2));
    c.handle(close(3));
    c.handle(positions(4));
    await idle(c);
    expect(sent).toHaveLength(4);
    const all = JSON.stringify([sent, failures, dropped]);
    for (const secret of ['ZZSECRET', ORDER_ID, ORDER_KEY]) expect(all).not.toContain(secret);
  });
});

describe('the positions read: out of the order pool, one at a time per channel', () => {
  const busy = (id: number) => ({ type: 'ticket-perps-position-result', id, positions: null, error: 'busy' });
  const answered = (id: number) => ({ type: 'ticket-perps-position-result', id, positions: [{ position: 300, subaccountType: 'cross' }], error: null });

  it('with position reads held in flight, a take and a Close still reach the side and answer', async () => {
    const side = fakeSide();
    const hung = gate();
    side.positionsIn.mockImplementationOnce(async () => (await hung.wait, [position()]));
    const { c, sent } = make({}, side);
    // A hung read, and the page's polls during the hang: more than the order pool holds.
    for (let id = 1; id <= MAX_TICKET_ORDERS + 4; id++) c.handle(positions(id));
    c.handle(take(100));
    c.handle(close(101));
    await vi.waitFor(() => expect(sent.filter((m) => m.type !== 'ticket-perps-position-result')).toHaveLength(2));
    expect(side.place).toHaveBeenCalledTimes(1);
    expect(side.close.mock.calls).toStrictEqual([[BTC]]);
    expect(sent.filter((m) => m.type !== 'ticket-perps-position-result')).toStrictEqual([
      { type: 'ticket-perps-take-result', id: 100, result: { kind: 'placed', filled: 300, resting: 0 } },
      { type: 'ticket-perps-close-result', id: 101, result: { kind: 'closed' } },
    ]);
    expect(c.inFlight).toBe(1); // the hung read, still held
    hung.open();
    await idle(c);
  });

  it('a second read while one runs is answered busy at once, without reaching the side or holding a slot, and with no line', async () => {
    const side = fakeSide();
    const hung = gate();
    side.positionsIn.mockImplementationOnce(async () => (await hung.wait, [position()]));
    const { c, sent, failures } = make({}, side);
    c.handle(positions(1));
    c.handle(positions(2, ETH));
    c.handle({ type: 'cancel', id: 1 }); // a cancel from the page frees nothing: the read still holds Kalshi
    c.handle(positions(3));
    expect(sent).toStrictEqual([busy(2), busy(3)]);
    expect(side.positionsIn.mock.calls).toStrictEqual([[BTC]]);
    expect(c.inFlight).toBe(1);
    hung.open();
    await idle(c);
    expect(sent.at(-1)).toStrictEqual(answered(1));
    expect(failures).toStrictEqual([]);
  });

  it('the next read goes once the first ends, by an answer or by a failure', async () => {
    const side = fakeSide();
    const first = gate();
    const second = gate();
    side.positionsIn.mockImplementationOnce(async () => (await first.wait, [position()])).mockImplementationOnce(async () => {
      await second.wait;
      throw new Error(SECRET);
    });
    const { c, sent } = make({}, side);
    c.handle(positions(1));
    first.open();
    await idle(c);
    c.handle(positions(2));
    c.handle(positions(3));
    second.open();
    await idle(c);
    c.handle(positions(4));
    await idle(c);
    expect(side.positionsIn).toHaveBeenCalledTimes(3);
    expect(sent).toStrictEqual([answered(1), busy(3), { type: 'ticket-perps-position-result', id: 2, positions: null, error: 'read-failed' }, answered(4)]);
  });

  it('no longer counts toward the order pool: with the pool full of takes, a position read still answers', async () => {
    const side = fakeSide();
    const g = gate();
    side.place.mockImplementation(async () => (await g.wait, { kind: 'refused', reason: 'settling' }));
    const { c, sent } = make({}, side);
    for (let id = 1; id <= MAX_TICKET_ORDERS; id++) c.handle(take(id));
    expect(c.inFlight).toBe(MAX_TICKET_ORDERS);
    c.handle(positions(999));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent).toStrictEqual([answered(999)]);
    expect(side.positionsIn.mock.calls).toStrictEqual([[BTC]]);
    g.open();
    await idle(c);
  });
});

describe('the perps alert push', () => {
  it('posts each alert to the page with no id', () => {
    const { c, sent } = make();
    c.perpsAlert('outside-subaccount');
    c.perpsAlert('close-not-filling');
    expect(sent).toStrictEqual([
      { type: 'perps-alert', what: 'outside-subaccount' },
      { type: 'perps-alert', what: 'close-not-filling' },
    ]);
  });

  it('posts nothing once the channel is closed', () => {
    const { c, sent } = make();
    c.close();
    c.perpsAlert('outside-subaccount');
    expect(sent).toStrictEqual([]);
  });

  it('never throws: a send that throws is one fixed line, and a logger that throws too changes nothing', () => {
    const failures: string[] = [];
    const c = new DataChannel({
      send: () => {
        throw new Error(SECRET);
      },
      services: () => undefined,
      onFailure: (f) => failures.push(f),
    });
    expect(() => c.perpsAlert('close-not-filling')).not.toThrow();
    expect(failures).toStrictEqual(['perps-alert: the push failed']);
    const quiet = new DataChannel({
      send: () => {
        throw new Error(SECRET);
      },
      services: () => undefined,
      onFailure: () => {
        throw new Error('logger failed');
      },
    });
    expect(() => quiet.perpsAlert('outside-subaccount')).not.toThrow();
  });
});

describe('ticket-perps-transfer (decision 50)', () => {
  const move = (id: number, direction: 'in' | 'out' = 'in', amountCents = 2_500) => ({ type: 'ticket-perps-transfer', id, direction, amountCents });
  const fakeTransfer = () => ({ move: vi.fn(async (_d: 'in' | 'out', _a: number): Promise<PerpsTransferResult> => ({ kind: 'moved' })) });

  it('hands the direction and the amount to the transfer, and answers its result as given', async () => {
    const transfer = fakeTransfer();
    transfer.move.mockResolvedValueOnce({ kind: 'moved' }).mockResolvedValueOnce({ kind: 'refused', reason: 'over-cap' }).mockResolvedValueOnce({ kind: 'unknown' });
    const { c, sent, failures } = make({ perpsTransfer: transfer }, null);
    c.handle(move(1));
    c.handle(move(2, 'in', 10_000));
    c.handle(move(3, 'out', 1));
    await idle(c);
    expect(transfer.move.mock.calls).toStrictEqual([
      ['in', 2_500],
      ['in', 10_000],
      ['out', 1],
    ]);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-transfer-result', id: 1, result: { kind: 'moved' } },
      { type: 'ticket-perps-transfer-result', id: 2, result: { kind: 'refused', reason: 'over-cap' } },
      { type: 'ticket-perps-transfer-result', id: 3, result: { kind: 'unknown' } },
    ]);
    expect(failures).toStrictEqual([]);
  });

  it('is refused unavailable with no transfer, and nothing is sent', async () => {
    const { c, sent } = make({}, fakeSide());
    c.handle(move(1));
    await idle(c);
    expect(sent).toStrictEqual([{ type: 'ticket-perps-transfer-result', id: 1, result: { kind: 'refused', reason: 'unavailable' } }]);
  });

  it('answers unknown when the transfer throws or rejects anyway, with a line that names only the error class', async () => {
    const transfer = fakeTransfer();
    transfer.move
      .mockImplementationOnce(() => {
        throw new Error(SECRET);
      })
      .mockRejectedValueOnce(new TypeError(SECRET));
    const { c, sent, failures } = make({ perpsTransfer: transfer }, null);
    c.handle(move(1));
    c.handle(move(2));
    await idle(c);
    expect(sent).toStrictEqual([
      { type: 'ticket-perps-transfer-result', id: 1, result: { kind: 'unknown' } },
      { type: 'ticket-perps-transfer-result', id: 2, result: { kind: 'unknown' } },
    ]);
    expect(failures).toHaveLength(2);
    expect(failures.every((f) => f.startsWith('ticket-perps-transfer: '))).toBe(true);
    expect(JSON.stringify(failures)).not.toContain('ZZSECRET');
  });

  it("never drops its answer for a cancel from the page: a move that went is told", async () => {
    const transfer = fakeTransfer();
    const g = gate();
    transfer.move.mockImplementationOnce(async () => (await g.wait, { kind: 'moved' }));
    const { c, sent } = make({ perpsTransfer: transfer }, null);
    c.handle(move(1));
    c.handle({ type: 'cancel', id: 1 });
    g.open();
    await idle(c);
    expect(sent).toStrictEqual([{ type: 'ticket-perps-transfer-result', id: 1, result: { kind: 'moved' } }]);
  });

  it("counts toward the ticket's order pool: the next in flight is answered an error and never reaches the transfer", async () => {
    const transfer = fakeTransfer();
    const g = gate();
    transfer.move.mockImplementation(async () => (await g.wait, { kind: 'moved' }));
    const { c, sent } = make({ perpsTransfer: transfer }, null);
    for (let id = 1; id <= MAX_TICKET_ORDERS; id++) c.handle(move(id));
    c.handle(move(999));
    expect(sent).toStrictEqual([{ type: 'error', id: 999, message: 'too many ticket requests at once; try again shortly' }]);
    expect(transfer.move).toHaveBeenCalledTimes(MAX_TICKET_ORDERS);
    g.open();
    await idle(c);
  });
});

describe('perps-subaccount-read (decision 50)', () => {
  const ask = (id: number) => ({ type: 'perps-subaccount-read', id });
  const VIEW: PerpsSubaccountView = { subaccount: 5, balance: 40_000_000, primaryBalance: 250_000_000, cap: 100_000_000 };

  it('answers the view as read, fresh at each ask', async () => {
    const view = vi.fn(async (): Promise<PerpsSubaccountView> => VIEW);
    const { c, sent } = make({ perpsSubaccountView: view }, null);
    c.handle(ask(1));
    await idle(c);
    c.handle(ask(2));
    await idle(c);
    expect(view).toHaveBeenCalledTimes(2);
    expect(sent).toStrictEqual([
      { type: 'perps-subaccount-read-result', id: 1, view: VIEW, error: null },
      { type: 'perps-subaccount-read-result', id: 2, view: VIEW, error: null },
    ]);
  });

  it('answers unavailable with no view', async () => {
    const { c, sent } = make({}, fakeSide());
    c.handle(ask(1));
    await idle(c);
    expect(sent).toStrictEqual([{ type: 'perps-subaccount-read-result', id: 1, view: null, error: 'unavailable' }]);
  });

  it('answers read-failed when the read fails, with a line that names only the error class', async () => {
    const { c, sent, failures } = make({ perpsSubaccountView: async () => Promise.reject(new Error(SECRET)) }, null);
    c.handle(ask(1));
    await idle(c);
    expect(sent).toStrictEqual([{ type: 'perps-subaccount-read-result', id: 1, view: null, error: 'read-failed' }]);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.startsWith('perps-subaccount-read: ')).toBe(true);
    expect(JSON.stringify(failures)).not.toContain('ZZSECRET');
  });

  it('is cancellable as the other reads: a cancel ends it with no answer and frees its place', async () => {
    const g = gate();
    const { c, sent } = make({ perpsSubaccountView: async () => (await g.wait, VIEW) }, null);
    c.handle(ask(1));
    expect(c.inFlight).toBe(1);
    c.handle({ type: 'cancel', id: 1 });
    g.open();
    await idle(c);
    expect(sent).toStrictEqual([]);
    expect(c.inFlight).toBe(0);
  });

  it("is not in the ticket's order pool: a full order pool doesn't stop it", async () => {
    const g = gate();
    const transfer = { move: vi.fn(async (): Promise<PerpsTransferResult> => (await g.wait, { kind: 'moved' })) };
    const { c, sent } = make({ perpsTransfer: transfer, perpsSubaccountView: async () => VIEW }, null);
    for (let id = 1; id <= MAX_TICKET_ORDERS; id++) c.handle({ type: 'ticket-perps-transfer', id, direction: 'out', amountCents: 1 });
    c.handle(ask(100));
    await vi.waitFor(() => expect(sent).toStrictEqual([{ type: 'perps-subaccount-read-result', id: 100, view: VIEW, error: null }]));
    g.open();
    await idle(c);
  });
});
