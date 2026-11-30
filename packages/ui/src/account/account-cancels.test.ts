import type { TicketCancelResult } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { accountModel, NOT_READABLE } from './account-model';
import { CANCEL_ASKED, cancelAllowed, createAccountCancels, listedOrders, NO_CANCELS, type ListedOrder } from './account-cancels';

const T1 = 'KXTEST-26NOV21-B1';
const T2 = 'KXOTHER-26DEC01-T5.5';
const NOT_CONFIRMED = 'Kalshi did not confirm the cancel: the order may still rest. Look at the orders list.';

const o1: ListedOrder = { key: 'k1', market: T1, state: 'resting' };
const o2: ListedOrder = { key: 'k2', market: T2, state: 'resting' };

function setup() {
  const sent: string[] = [];
  const pending = new Map<string, { resolve: (r: TicketCancelResult) => void; reject: (e: unknown) => void }>();
  const c = createAccountCancels((key) => {
    sent.push(key);
    return new Promise<TicketCancelResult>((resolve, reject) => pending.set(key, { resolve, reject }));
  });
  const snaps: ReturnType<typeof c.snapshot>[] = [];
  c.subscribe((s) => snaps.push(s));
  const result = async (key: string, r: TicketCancelResult): Promise<void> => {
    pending.get(key)?.resolve(r);
    await Promise.resolve();
    await Promise.resolve();
  };
  const reject = async (key: string): Promise<void> => {
    pending.get(key)?.reject(new Error('boom'));
    await Promise.resolve();
    await Promise.resolve();
  };
  return { c, sent, snaps, result, reject };
}

describe('cancelAllowed', () => {
  it('refuses an order in flight, held, or cancel-asked, and allows another', () => {
    const k = { key: 'k', state: 'resting' };
    expect(cancelAllowed(NO_CANCELS, k)).toBe(true);
    expect(cancelAllowed({ cancelling: new Set(['k']), held: new Set() }, k)).toBe(false);
    expect(cancelAllowed({ cancelling: new Set(), held: new Set(['k']) }, k)).toBe(false);
    expect(cancelAllowed(NO_CANCELS, { key: 'k', state: CANCEL_ASKED })).toBe(false);
    expect(cancelAllowed({ cancelling: new Set(['x']), held: new Set(['y']) }, k)).toBe(true);
  });
});

describe('listedOrders', () => {
  const view = (orders: unknown) => accountModel({ account: 0, orders, elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1, funding: null } as never);
  it('is null before a view and for an unreadable list, and the rows otherwise (an empty list included)', () => {
    expect(listedOrders(accountModel(undefined))).toBeNull();
    expect(view(null).orders.note).toBe(NOT_READABLE);
    expect(listedOrders(view(null))).toBeNull();
    expect(listedOrders(view([]))).toEqual([]);
    const rows = listedOrders(view([{ orderKey: 'k1', ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 200, state: 'resting' }]));
    expect(rows).toEqual([expect.objectContaining({ key: 'k1', market: T1, state: 'resting' })]);
  });
});

describe('the cancel controller', () => {
  it('sends nothing for an order that is not listed', () => {
    const { c, sent } = setup();
    expect(c.cancel('k1')).toBe(false);
    c.observe([o2]);
    expect(c.cancel('k1')).toBe(false);
    expect(sent).toEqual([]);
  });

  it('sends once for a double click, and shows the order as cancelling', () => {
    const { c, sent, snaps } = setup();
    c.observe([o1]);
    expect(c.cancel('k1')).toBe(true);
    expect(c.cancel('k1')).toBe(false);
    expect(sent).toEqual(['k1']);
    expect([...c.snapshot().cancelling]).toEqual(['k1']);
    expect(snaps).toHaveLength(1);
  });

  it('keeps separate notes for two orders in flight, each naming its market, on its own result', async () => {
    const { c, sent, result } = setup();
    c.observe([o1, o2]);
    c.cancel('k1');
    c.cancel('k2');
    expect(sent).toEqual(['k1', 'k2']);
    expect([...c.snapshot().cancelling].sort()).toEqual(['k1', 'k2']);
    await result('k2', { kind: 'not-confirmed' });
    expect([...c.snapshot().cancelling]).toEqual(['k1']);
    expect(c.snapshot().notes).toEqual([{ orderKey: 'k2', market: T2, text: `${T2}: ${NOT_CONFIRMED}`, failed: true }]);
    await result('k1', { kind: 'canceled' });
    expect([...c.snapshot().cancelling]).toEqual([]);
    expect(c.snapshot().notes).toEqual([
      { orderKey: 'k2', market: T2, text: `${T2}: ${NOT_CONFIRMED}`, failed: true },
      { orderKey: 'k1', market: T1, text: `${T1}: Cancelled.`, failed: false },
    ]);
  });

  it('words a not-sent result with its reason', async () => {
    const { c, result } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await result('k1', { kind: 'not-sent', reason: 'kill-switch' });
    const n = c.snapshot().notes[0];
    expect(n?.failed).toBe(true);
    expect(n?.text.startsWith(`${T1}: The cancel was not sent: `)).toBe(true);
  });

  it('reads a rejection as "not confirmed", as a failure', async () => {
    const { c, reject } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await reject('k1');
    expect(c.snapshot().notes).toEqual([{ orderKey: 'k1', market: T1, text: `${T1}: ${NOT_CONFIRMED}`, failed: true }]);
    expect(c.snapshot().cancelling.size).toBe(0);
  });

  it('reads a send that throws as "not confirmed" too', async () => {
    const c = createAccountCancels(() => {
      throw new Error('boom');
    });
    c.observe([o1]);
    expect(c.cancel('k1')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(c.snapshot().notes.map((n) => n.failed)).toEqual([true]);
    expect(c.snapshot().cancelling.size).toBe(0);
  });

  it('holds the order after a canceled result (Cancel stays disabled) while a view still lists it in the same state', async () => {
    const { c, result, sent } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await result('k1', { kind: 'canceled' });
    expect([...c.snapshot().held]).toEqual(['k1']);
    c.observe([o1]); // a newer view, the same state
    expect([...c.snapshot().held]).toEqual(['k1']);
    expect(c.cancel('k1')).toBe(false);
    expect(sent).toEqual(['k1']);
  });

  const FAILURES: [string, TicketCancelResult][] = [
    ['not-sent (store-failed)', { kind: 'not-sent', reason: 'store-failed' }],
    ['not-sent (kill-switch)', { kind: 'not-sent', reason: 'kill-switch' }],
    ['not-sent (stopped)', { kind: 'not-sent', reason: 'stopped' }],
    ['not-sent (too many requests)', { kind: 'not-sent', reason: 'too-many-requests' }],
    ['not-confirmed', { kind: 'not-confirmed' }],
  ];

  for (const [name, failure] of FAILURES) {
    it(`releases the hold after a ${name} failure at the first newer view, even in the same state, so Cancel is not off for good`, async () => {
      const { c, result, sent } = setup();
      c.observe([o1]);
      c.cancel('k1');
      await result('k1', failure);
      expect([...c.snapshot().held]).toEqual(['k1']);
      expect(c.cancel('k1')).toBe(false);
      c.observe([o1]); // the first newer view, the same state
      expect([...c.snapshot().held]).toEqual([]);
      expect(c.cancel('k1')).toBe(true);
      expect(sent).toEqual(['k1', 'k1']);
    });

    it(`releases the hold after a ${name} failure at dismiss`, async () => {
      const { c, result, snaps } = setup();
      c.observe([o1]);
      c.cancel('k1');
      await result('k1', failure);
      const n = snaps.length;
      c.dismiss('k1');
      expect(snaps.length).toBe(n + 1);
      expect([...c.snapshot().held]).toEqual([]);
      expect(c.snapshot().notes).toEqual([]);
      expect(c.cancel('k1')).toBe(true);
    });
  }

  it('a dismiss of a success note leaves the hold, which only a newer view ends', async () => {
    const { c, result } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await result('k1', { kind: 'canceled' });
    c.dismiss('k1');
    expect([...c.snapshot().held]).toEqual(['k1']);
    expect(c.cancel('k1')).toBe(false);
  });

  it('releases the hold when a newer view shows the order in another state, or no longer lists it', async () => {
    const a = setup();
    a.c.observe([o1]);
    a.c.cancel('k1');
    await a.result('k1', { kind: 'not-confirmed' });
    a.c.observe([{ ...o1, state: 'executed' }]);
    expect([...a.c.snapshot().held]).toEqual([]);

    const b = setup();
    b.c.observe([o1]);
    b.c.cancel('k1');
    await b.result('k1', { kind: 'not-confirmed' });
    b.c.observe([o2]);
    expect([...b.c.snapshot().held]).toEqual([]);
    expect(b.c.snapshot().notes).toHaveLength(1); // a failure's note stays after the row is gone
  });

  it('does not hold an order that was already gone at the result', async () => {
    const { c, result } = setup();
    c.observe([o1]);
    c.cancel('k1');
    c.observe([]);
    await result('k1', { kind: 'canceled' });
    expect(c.snapshot().held.size).toBe(0);
  });

  it('refuses a cancel for an order the core already asked Kalshi to cancel', () => {
    const { c, sent } = setup();
    c.observe([{ ...o1, state: CANCEL_ASKED }]);
    expect(c.cancel('k1')).toBe(false);
    expect(sent).toEqual([]);
  });

  it('keeps a failure’s note until dismissed, even after the row is gone', async () => {
    const { c, result } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await result('k1', { kind: 'not-confirmed' });
    c.observe([]);
    c.observe([o2]);
    expect(c.snapshot().notes.map((n) => n.orderKey)).toEqual(['k1']);
  });

  it('clears a success note when the row goes, and not before', async () => {
    const { c, result } = setup();
    c.observe([o1, o2]);
    c.cancel('k1');
    await result('k1', { kind: 'canceled' });
    c.observe([o1, o2]);
    expect(c.snapshot().notes).toHaveLength(1);
    c.observe([o2]);
    expect(c.snapshot().notes).toEqual([]);
  });

  it('dismiss takes one order’s note away and leaves the others, and says nothing when there is none', async () => {
    const { c, result, snaps } = setup();
    c.observe([o1, o2]);
    c.cancel('k1');
    c.cancel('k2');
    await result('k1', { kind: 'not-confirmed' });
    await result('k2', { kind: 'not-confirmed' });
    const n = snaps.length;
    c.dismiss('nope');
    expect(snaps).toHaveLength(n);
    c.dismiss('k1');
    expect(c.snapshot().notes.map((x) => x.orderKey)).toEqual(['k2']);
  });

  it('a new cancel for the same order replaces its old note', async () => {
    const { c, result } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await result('k1', { kind: 'not-confirmed' });
    c.observe([{ ...o1, state: 'partial' }]); // another state: the hold is off
    expect(c.cancel('k1')).toBe(true);
    expect(c.snapshot().notes).toEqual([]);
  });

  it('an unreadable orders list (null) changes nothing', async () => {
    const { c, result, snaps } = setup();
    c.observe([o1]);
    c.cancel('k1');
    await result('k1', { kind: 'not-confirmed' });
    const n = snaps.length;
    c.observe(null);
    expect(snaps).toHaveLength(n);
    expect([...c.snapshot().held]).toEqual(['k1']);
  });

  it('after dispose, later results, views and clicks are ignored, and nothing is told', async () => {
    const { c, result, snaps, sent } = setup();
    c.observe([o1, o2]);
    c.cancel('k1');
    const n = snaps.length;
    c.dispose();
    await result('k1', { kind: 'canceled' });
    c.observe([o1]);
    c.dismiss('k1');
    expect(c.cancel('k2')).toBe(false);
    expect(snaps).toHaveLength(n);
    expect(sent).toEqual(['k1']);
    expect(c.snapshot().notes).toEqual([]);
  });

  it('survives a subscriber that throws, and the unsubscribe stops its calls', () => {
    const c = createAccountCancels(() => new Promise<TicketCancelResult>(() => {}));
    c.subscribe(() => {
      throw new Error('boom');
    });
    const heard: number[] = [];
    const off = c.subscribe(() => heard.push(1));
    c.observe([o1]);
    expect(c.cancel('k1')).toBe(true);
    expect(heard).toHaveLength(1);
    off();
    c.dismiss('k1');
    c.observe([]);
    expect(heard).toHaveLength(1);
  });
});
