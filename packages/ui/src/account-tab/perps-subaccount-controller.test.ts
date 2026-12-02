import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PerpsSubaccountView, PerpsTransferResult } from '@improvedbroccoli/protocol';
import type { PerpsSubaccountClient } from './perps-subaccount-client';
import { CORE_CATCH_UP_MS, createPerpsSubaccountController } from './perps-subaccount-controller';
import type { PerpsSubaccountRead, PerpsSubaccountState } from './perps-subaccount-model';

// The section's behaviour, apart from React. Every request answers only when the test says.

const view = (balance: number): PerpsSubaccountView => ({ subaccount: 2, balance, primaryBalance: 250_000_000, cap: 100_000_000 });
const read = (balance: number): PerpsSubaccountRead => ({ view: view(balance), error: null });
const noSubaccount: PerpsSubaccountRead = { view: { subaccount: null, balance: null, primaryBalance: 250_000_000, cap: 100_000_000 }, error: null };

interface Pending<T> {
  answer(v: T): Promise<void>;
}

function rig() {
  const reads: Pending<PerpsSubaccountRead>[] = [];
  const moves: Pending<PerpsTransferResult>[] = [];
  const pending = <T,>(list: Pending<T>[]): Promise<T> =>
    new Promise<T>((resolve) => {
      list.push({
        answer: async (v) => {
          resolve(v);
          await vi.advanceTimersByTimeAsync(0);
        },
      });
    });
  const client: PerpsSubaccountClient = {
    read: vi.fn(() => pending(reads)),
    transfer: vi.fn(() => pending(moves)),
  };
  let state: PerpsSubaccountState | null = null;
  const c = createPerpsSubaccountController(client, (s) => {
    state = s;
  });
  return { c, client, reads, moves, state: () => state as PerpsSubaccountState | null };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the perps subaccount controller', () => {
  it('reads on refresh, one read at a time, and never by itself', async () => {
    const r = rig();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.client.read).not.toHaveBeenCalled();
    r.c.refresh();
    r.c.refresh();
    expect(r.client.read).toHaveBeenCalledTimes(1);
    expect(r.state()?.reading).toBe(true);
    await r.reads[0]!.answer(read(40_000_000));
    expect(r.state()).toMatchObject({ reading: false, read: read(40_000_000) });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(r.client.read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends one move for a double press, in cents, then shows its result, clears the amount and reads again', async () => {
    const r = rig();
    r.c.refresh();
    await r.reads[0]!.answer(read(40_000_000));
    r.c.setAmount('25.50');
    r.c.move('in');
    r.c.move('in');
    r.c.move('out');
    expect(r.client.transfer).toHaveBeenCalledTimes(1);
    expect(r.client.transfer).toHaveBeenCalledWith('in', 2550);
    expect(r.state()?.moving).toBe('in');
    r.c.refresh();
    expect(r.client.read).toHaveBeenCalledTimes(1);
    await r.moves[0]!.answer({ kind: 'moved' });
    expect(r.state()).toMatchObject({ moving: null, amountText: '', result: { text: 'Moved $25.50 from the perps primary into the subaccount.', failed: false } });
    expect(r.client.read).toHaveBeenCalledTimes(2);
  });

  it('keeps the amount after a move that is unknown, says to check the balances, and reads again', async () => {
    const r = rig();
    r.c.refresh();
    await r.reads[0]!.answer(read(40_000_000));
    r.c.setAmount('5');
    r.c.move('out');
    expect(r.client.transfer).toHaveBeenCalledWith('out', 500);
    await r.moves[0]!.answer({ kind: 'unknown' });
    expect(r.state()?.amountText).toBe('5');
    expect(r.state()?.result?.text).toMatch(/Check the balances \(Refresh\) before moving again/);
    expect(r.client.read).toHaveBeenCalledTimes(2);
  });

  it('sends nothing for an amount the model refuses, over the cap, before a read, or while a read is out', async () => {
    const r = rig();
    r.c.setAmount('5');
    r.c.move('in'); // no balance read yet
    expect(r.client.transfer).not.toHaveBeenCalled();
    r.c.refresh();
    r.c.move('out'); // a read is out
    expect(r.client.transfer).not.toHaveBeenCalled();
    await r.reads[0]!.answer(read(99_000_000));
    r.c.setAmount('1.01');
    r.c.move('in'); // over the cap: $1.00 left
    r.c.setAmount('0');
    r.c.move('out');
    r.c.setAmount('1.234');
    r.c.move('out');
    r.c.setAmount('100.01');
    r.c.move('out');
    expect(r.client.transfer).not.toHaveBeenCalled();
    r.c.setAmount('1');
    r.c.move('in');
    expect(r.client.transfer).toHaveBeenCalledWith('in', 100);
  });

  it("reads once more a second later when the key status has the number but the core's read says none, and then waits for Refresh", async () => {
    const r = rig();
    r.c.refresh();
    r.c.setKeySubaccount(2); // main told the page while the read was out
    expect(r.state()?.keySubaccount).toBe(2);
    await r.reads[0]!.answer(noSubaccount);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CORE_CATCH_UP_MS - 1);
    expect(r.client.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.client.read).toHaveBeenCalledTimes(2);
    await r.reads[1]!.answer(noSubaccount);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(r.client.read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    // A read with the number, or none in the key status, sets nothing to come.
    const s = rig();
    s.c.setKeySubaccount(2);
    s.c.refresh();
    await s.reads[0]!.answer(read(1));
    const t = rig();
    t.c.refresh();
    await t.reads[0]!.answer(noSubaccount);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops the read still to come after dispose', async () => {
    const r = rig();
    r.c.setKeySubaccount(2);
    r.c.refresh();
    await r.reads[0]!.answer(noSubaccount);
    expect(vi.getTimerCount()).toBe(1);
    r.c.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops every answer after dispose', async () => {
    const r = rig();
    r.c.refresh();
    const before = r.state();
    r.c.dispose();
    await r.reads[0]!.answer(read(1));
    expect(r.state()).toBe(before);
    r.c.refresh();
    expect(r.client.read).toHaveBeenCalledTimes(1);
  });
});
