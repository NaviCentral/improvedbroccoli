import type { AccountView, TicketCancelResult } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { Timers } from '../data-port';
import { RequestClient, type SendPort } from '../request-client';
import { ACCOUNT_STATE_RETRY_MS, ACCOUNT_STATE_SILENCE_MS, createAccountClient, type AccountStateEvent } from './account-client';

class FakePort implements SendPort {
  sent: { type: string; id: number; [k: string]: unknown }[] = [];
  postMessage(m: unknown): void {
    this.sent.push(m as FakePort['sent'][number]);
  }
}

class FakeTimers implements Timers {
  pending = new Map<number, { fn: () => void; ms: number; at: number }>();
  /** The fake clock, moved only by `advance`. */
  now = 0;
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const h = this.next++;
    this.pending.set(h, { fn, ms, at: this.now + ms });
    return h;
  }
  /** Moves the clock on by `ms`, firing each timer that falls due on the way, in order. */
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
  }
  clearTimeout(h: unknown): void {
    this.pending.delete(h as number);
  }
  /** Fires the pending timer with this delay (and removes it). */
  fire(ms: number): void {
    const entry = [...this.pending.entries()].find(([, t]) => t.ms === ms);
    if (!entry) throw new Error(`no timer of ${ms} ms`);
    this.pending.delete(entry[0]);
    entry[1].fn();
  }
  delays(): number[] {
    return [...this.pending.values()].map((t) => t.ms);
  }
}

const VIEW: AccountView = { account: 0, orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1, balance: null, funding: null, day: null };
const statePush = (id: number) => ({ type: 'account-state', id, state: VIEW });

function setup(attached = true) {
  const timers = new FakeTimers();
  const rc = new RequestClient(timers);
  const port = new FakePort();
  if (attached) rc.attach(port);
  const cancelled: string[] = [];
  const cancelResult: TicketCancelResult = { kind: 'not-confirmed' };
  const ac = createAccountClient(
    rc,
    {
      cancel: (orderKey) => {
        cancelled.push(orderKey);
        return Promise.resolve(cancelResult);
      },
    },
    timers,
  );
  return { timers, rc, port, ac, cancelled, cancelResult };
}

const listen = () => {
  const events: AccountStateEvent[] = [];
  return { events, fn: (e: AccountStateEvent) => events.push(e) };
};

describe('constants', () => {
  it('keep their lower bounds: the silence outlasts three of the core’s 10 s pushes and the retry', () => {
    expect(ACCOUNT_STATE_RETRY_MS).toBe(5000);
    expect(ACCOUNT_STATE_SILENCE_MS).toBeGreaterThanOrEqual(30_000);
    expect(ACCOUNT_STATE_SILENCE_MS).toBeGreaterThan(ACCOUNT_STATE_RETRY_MS);
  });
});

describe('cancel', () => {
  it("hands the order key to the ticket client's cancel and returns its result", async () => {
    const { ac, cancelled, cancelResult } = setup();
    await expect(ac.cancel('k-1')).resolves.toBe(cancelResult);
    expect(cancelled).toEqual(['k-1']);
  });
});

describe('state', () => {
  it('subscribes, passes the view on, and stop sends one unsubscribe and silences it', () => {
    const { ac, rc, port } = setup();
    const { events, fn } = listen();
    const stop = ac.state(fn);
    expect(port.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
    rc.receive(statePush(1));
    expect(events).toEqual([{ kind: 'state', state: VIEW }]);
    stop();
    stop();
    expect(port.sent.filter((m) => m.type === 'account-unsubscribe')).toStrictEqual([{ type: 'account-unsubscribe', id: 1 }]);
    rc.receive(statePush(1));
    expect(events).toHaveLength(1);
  });

  it('asks again after a refusal on a new subscription, and keeps asking while refused', () => {
    const { ac, rc, port, timers } = setup();
    const { events, fn } = listen();
    ac.state(fn);
    rc.receive({ type: 'error', id: 1, message: 'the account is not available' });
    expect(events).toEqual([{ kind: 'unavailable', message: 'the account is not available' }]);
    expect(timers.delays()).toEqual([ACCOUNT_STATE_RETRY_MS]);
    timers.fire(ACCOUNT_STATE_RETRY_MS);
    expect(port.sent.map((m) => [m.type, m.id])).toEqual([
      ['account-subscribe', 1],
      ['account-unsubscribe', 1],
      ['account-subscribe', 2],
    ]);
    rc.receive({ type: 'error', id: 2, message: 'the account is not available' });
    expect(timers.delays()).toEqual([ACCOUNT_STATE_RETRY_MS]);
    timers.fire(ACCOUNT_STATE_RETRY_MS);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'account-subscribe', id: 3 });
    rc.receive(statePush(3));
    expect(events.at(-1)).toEqual({ kind: 'state', state: VIEW });
    expect(timers.delays()).toEqual([ACCOUNT_STATE_SILENCE_MS]); // no retry left: only the watchdog
    rc.receive(statePush(1)); // the refused subscription's id is no longer wanted
    expect(events).toHaveLength(3);
  });

  it('watchdog: silence is told once as unavailable (silent), then a new id is subscribed, and the old one unsubscribed', () => {
    const { ac, rc, port, timers } = setup();
    const { events, fn } = listen();
    ac.state(fn);
    expect(timers.delays()).toEqual([ACCOUNT_STATE_SILENCE_MS]);
    rc.receive(statePush(1));
    timers.fire(ACCOUNT_STATE_SILENCE_MS);
    expect(events).toEqual([{ kind: 'state', state: VIEW }, { kind: 'unavailable', message: 'silent' }]);
    expect(port.sent.map((m) => [m.type, m.id])).toEqual([
      ['account-subscribe', 1],
      ['account-unsubscribe', 1],
      ['account-subscribe', 2],
    ]);
    expect(timers.delays()).toEqual([ACCOUNT_STATE_SILENCE_MS]); // the new subscription is watched too, and no retry is set on top
    rc.receive(statePush(1)); // the silent subscription's late push is dropped
    expect(events).toHaveLength(2);
    rc.receive(statePush(2));
    expect(events.at(-1)).toEqual({ kind: 'state', state: VIEW });
    expect(events.filter((e) => e.kind === 'unavailable')).toHaveLength(1);
  });

  it('watchdog: the core pushes at every 10 s read, which keeps it quiet for minutes, and 30 s with none trips it', () => {
    const { ac, rc, port, timers } = setup();
    const { events, fn } = listen();
    ac.state(fn);
    for (let i = 0; i < 30; i++) {
      timers.advance(10_000); // a read's push every 10 s: 5 minutes in all
      rc.receive(statePush(1));
    }
    expect(events.filter((e) => e.kind === 'unavailable')).toEqual([]);
    expect(port.sent.filter((m) => m.type === 'account-subscribe')).toHaveLength(1);
    timers.advance(ACCOUNT_STATE_SILENCE_MS - 1);
    expect(events.filter((e) => e.kind === 'unavailable')).toEqual([]);
    timers.advance(1);
    expect(events.at(-1)).toEqual({ kind: 'unavailable', message: 'silent' });
    expect(port.sent.at(-1)).toStrictEqual({ type: 'account-subscribe', id: 2 });
  });

  it('watchdog: a push every 25 s (a missed read or two) is still within it, 31 s is not', () => {
    const { ac, rc, timers } = setup();
    const { events, fn } = listen();
    ac.state(fn);
    timers.advance(25_000);
    rc.receive(statePush(1));
    timers.advance(25_000);
    expect(events.filter((e) => e.kind === 'unavailable')).toEqual([]);
    rc.receive(statePush(1));
    timers.advance(31_000);
    expect(events.filter((e) => e.kind === 'unavailable')).toHaveLength(1);
  });

  it('watchdog: a push re-arms it with a new timer', () => {
    const { ac, rc, timers } = setup();
    const { events, fn } = listen();
    ac.state(fn);
    const before = [...timers.pending.keys()];
    rc.receive(statePush(1));
    const after = [...timers.pending.keys()];
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before);
    expect(timers.delays()).toEqual([ACCOUNT_STATE_SILENCE_MS]);
    expect(events).toEqual([{ kind: 'state', state: VIEW }]);
  });

  it('watchdog: a refusal hands over to the timed retry (no silent on top), and a reset clears it', () => {
    const a = setup();
    a.ac.state(() => undefined);
    a.rc.receive({ type: 'error', id: 1, message: 'x' });
    expect(a.timers.delays()).toEqual([ACCOUNT_STATE_RETRY_MS]);

    const b = setup();
    const { events, fn } = listen();
    b.ac.state(fn);
    b.rc.detach();
    expect(b.timers.delays()).toEqual([]);
    expect(events).toEqual([{ kind: 'reset' }]);
  });

  it('watchdog: stop clears it, and a stopped watcher tells nothing', () => {
    const { ac, rc, port, timers } = setup();
    const { events, fn } = listen();
    const stop = ac.state(fn);
    rc.receive(statePush(1));
    stop();
    expect(timers.delays()).toEqual([]);
    expect(events).toHaveLength(1);
    expect(port.sent).toHaveLength(2); // the subscribe and one unsubscribe, no new subscription
  });

  it('watchdog: survives a listener that throws on the silent event, and still subscribes again', () => {
    const { ac, port, timers } = setup();
    ac.state(() => {
      throw new Error('boom');
    });
    timers.fire(ACCOUNT_STATE_SILENCE_MS);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'account-subscribe', id: 2 });
  });

  it('stop cancels a pending retry', () => {
    const { ac, rc, port, timers } = setup();
    const { fn } = listen();
    const stop = ac.state(fn);
    rc.receive({ type: 'error', id: 1, message: 'x' });
    stop();
    expect(timers.delays()).toEqual([]);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'account-unsubscribe', id: 1 });
    expect(port.sent).toHaveLength(2);
  });

  it('tells reset on a lost connection, subscribes again on the next port, and sets no timed retry for it', () => {
    const { ac, rc, timers } = setup();
    const { events, fn } = listen();
    ac.state(fn);
    rc.detach();
    expect(events).toEqual([{ kind: 'reset' }]);
    expect(timers.delays()).toEqual([]);
    const next = new FakePort();
    rc.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
    rc.receive(statePush(1));
    expect(events.at(-1)).toEqual({ kind: 'state', state: VIEW });
  });

  it('drops a pending retry when the port goes, and the next port subscribes once', () => {
    const { ac, rc, timers } = setup();
    const { fn } = listen();
    ac.state(fn);
    rc.receive({ type: 'error', id: 1, message: 'x' });
    rc.detach();
    expect(timers.delays()).toEqual([]);
    const next = new FakePort();
    rc.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
  });

  it('survives a listener that throws on a refusal, and still asks again', () => {
    const { ac, rc, port, timers } = setup();
    ac.state(() => {
      throw new Error('boom');
    });
    rc.receive({ type: 'error', id: 1, message: 'x' });
    timers.fire(ACCOUNT_STATE_RETRY_MS);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'account-subscribe', id: 2 });
  });
});
