import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PerpsTicketCloseResult, PerpsTicketTakeResult } from '@improvedbroccoli/protocol';
import type { PerpsTicketClient } from './perps-ticket-client';
import { PERPS_POSITION_POLL_MS, createPerpsTicketController, type PerpsTicketState } from './perps-ticket-controller';
import type { PerpsPositionsRead } from './perps-ticket-model';

// The container's behaviour, apart from React: the controller `PerpsTicket` drives holds the requests and the timer (the tests run in Node
// with no DOM). Every request answers only when the test says.

const form = { side: 'long' as const, quantityText: '0.01', priceText: '100', stopText: '90' };
const one = (n: number): PerpsPositionsRead => ({ positions: [{ position: n, subaccountType: 'isolated' }], error: null });

interface Pending<T> {
  ticker: string;
  answer(v: T): Promise<void>;
}

function rig() {
  const reads: Pending<PerpsPositionsRead>[] = [];
  const takes: Pending<PerpsTicketTakeResult>[] = [];
  const closes: Pending<PerpsTicketCloseResult>[] = [];
  const pending = <T,>(list: Pending<T>[], ticker: string): Promise<T> =>
    new Promise<T>((resolve) => {
      list.push({
        ticker,
        answer: async (v) => {
          resolve(v);
          await vi.advanceTimersByTimeAsync(0);
        },
      });
    });
  const client: PerpsTicketClient = {
    positions: vi.fn((t: string) => pending(reads, t)),
    take: vi.fn((i) => pending(takes, i.ticker)),
    close: vi.fn((t: string) => pending(closes, t)),
  };
  let state: PerpsTicketState | null = null;
  const c = createPerpsTicketController(client, (s) => {
    state = s;
  });
  return { c, client, reads, takes, closes, state: () => state as PerpsTicketState | null };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the perps ticket controller', () => {
  it('sends one take for a double press of Take, and reads the positions after it', async () => {
    const r = rig();
    r.c.setMarket('T');
    r.c.take(form);
    r.c.take(form);
    expect(r.client.take).toHaveBeenCalledTimes(1);
    expect(r.state()?.busy).toBe('take');
    r.c.close();
    expect(r.client.close).not.toHaveBeenCalled();
    await r.takes[0]!.answer({ kind: 'placed', filled: 1, resting: 0 });
    expect(r.state()?.busy).toBeNull();
    expect(r.state()?.result).toBe('Placed: 0.01 filled, 0 resting');
    expect(r.client.positions).toHaveBeenCalledTimes(1);
  });

  it('reads only while shown, every 5 s, and stops on hide and on dispose', async () => {
    const r = rig();
    r.c.setMarket('T');
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS * 3);
    expect(r.client.positions).not.toHaveBeenCalled();
    r.c.setShown(true);
    expect(r.client.positions).toHaveBeenCalledTimes(1);
    await r.reads[0]!.answer(one(1));
    expect(r.state()?.positions).toEqual(one(1));
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS);
    expect(r.client.positions).toHaveBeenCalledTimes(2);
    await r.reads[1]!.answer(one(2));
    r.c.setShown(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS * 3);
    expect(r.client.positions).toHaveBeenCalledTimes(2);
    r.c.setShown(true);
    expect(r.client.positions).toHaveBeenCalledTimes(3);
    r.c.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await r.reads[2]!.answer(one(3));
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS * 3);
    expect(r.client.positions).toHaveBeenCalledTimes(3);
    expect(r.state()?.positions).toEqual(one(2));
  });

  it('sends no second read while a slow one is out, and applies its answer when it comes', async () => {
    const r = rig();
    r.c.setMarket('T');
    r.c.setShown(true);
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS * 4);
    expect(r.client.positions).toHaveBeenCalledTimes(1);
    await r.reads[0]!.answer(one(5));
    expect(r.state()?.positions).toEqual(one(5));
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS);
    expect(r.client.positions).toHaveBeenCalledTimes(2);
  });

  it("shows the core's busy answer as the read's error", async () => {
    const r = rig();
    r.c.setMarket('T');
    r.c.setShown(true);
    await r.reads[0]!.answer({ positions: null, error: 'busy' });
    expect(r.state()?.positions).toEqual({ positions: null, error: 'busy' });
  });

  it('drops a read overtaken by a Close, and reads again as soon as it answers', async () => {
    const r = rig();
    r.c.setMarket('T');
    r.c.setShown(true);
    await r.reads[0]!.answer(one(1));
    await vi.advanceTimersByTimeAsync(PERPS_POSITION_POLL_MS);
    expect(r.client.positions).toHaveBeenCalledTimes(2); // out, and slow
    r.c.close();
    await r.closes[0]!.answer({ kind: 'closed' });
    expect(r.state()?.result).toBe("Closed: improvedbroccoli's position is flat");
    expect(r.client.positions).toHaveBeenCalledTimes(2); // still one at a time
    await r.reads[1]!.answer(one(1)); // from before the Close: dropped
    expect(r.state()?.positions).toEqual(one(1));
    expect(r.client.positions).toHaveBeenCalledTimes(3);
    await r.reads[2]!.answer({ positions: [], error: null });
    expect(r.state()?.positions).toEqual({ positions: [], error: null });
  });

  it('starts a new market empty, drops the old market\'s answer and reads the new one', async () => {
    const r = rig();
    r.c.setMarket('A');
    r.c.setShown(true);
    r.c.setMarket('B');
    expect(r.state()).toEqual({ busy: null, result: '', positions: null });
    expect(r.client.positions).toHaveBeenCalledTimes(1);
    await r.reads[0]!.answer(one(1));
    expect(r.state()?.positions).toBeNull();
    expect(r.reads[1]?.ticker).toBe('B');
    await r.reads[1]!.answer(one(2));
    expect(r.state()?.positions).toEqual(one(2));
  });
});
