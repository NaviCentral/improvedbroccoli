import type { TicketIntent } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { Timers } from '../data-port';
import { RequestClient, type SendPort } from '../request-client';
import {
  createTicketClient,
  TICKET_CLOSE_TIMEOUT_MS,
  TICKET_ORDER_TIMEOUT_MS,
  TICKET_PREVIEW_TIMEOUT_MS,
  TICKET_STATE_RETRY_MS,
  TICKET_STATE_SILENCE_MS,
  type TicketStateEvent,
} from './ticket-client';

class FakePort implements SendPort {
  sent: { type: string; id: number; [k: string]: unknown }[] = [];
  postMessage(m: unknown): void {
    this.sent.push(m as FakePort['sent'][number]);
  }
}

class FakeTimers implements Timers {
  pending = new Map<number, { fn: () => void; ms: number }>();
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const h = this.next++;
    this.pending.set(h, { fn, ms });
    return h;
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

const INTENT: TicketIntent = { ticker: 'KXA-1', side: 'yes', action: 'buy', price: 2500, count: 100 };
const STATE = { position: 100, orders: [], others: 0, elsewhere: [], offered: 0 };

/** The core's error words and the fixed code each one is told as; any other words are 'not-sent'. */
const ERROR_WORDS: [string, string][] = [
  ['the ticket is not available', 'not-available'],
  ['too many previews at once', 'busy-previews'],
  ['too many ticket requests at once; try again shortly', 'busy-orders'],
  ['invalid request', 'invalid'],
  ['something else entirely', 'not-sent'],
  ['', 'not-sent'],
];

/** Odd bodies of a reply of the right type: absent, not an object, no kind, a kind that is not a string. */
const ODD_BODIES: unknown[] = [undefined, null, 'placed', 7, {}, { kind: 3 }, { kind: null }];

describe('timeouts', () => {
  it('keep their literal lower bounds, so shrinking one fails here', () => {
    expect(TICKET_ORDER_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(TICKET_CLOSE_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000);
    expect(TICKET_CLOSE_TIMEOUT_MS).toBeGreaterThanOrEqual(TICKET_ORDER_TIMEOUT_MS);
    expect(TICKET_PREVIEW_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(TICKET_STATE_SILENCE_MS).toBeGreaterThanOrEqual(10_000);
    expect(TICKET_STATE_SILENCE_MS).toBeGreaterThan(TICKET_STATE_RETRY_MS);
  });
});

function setup(attached = true) {
  const timers = new FakeTimers();
  const rc = new RequestClient(timers);
  const port = new FakePort();
  if (attached) rc.attach(port);
  const tc = createTicketClient(rc, timers);
  return { timers, rc, port, tc };
}

describe('preview', () => {
  it('sends the intent as given, waits for the preview timeout and returns the preview', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.preview(INTENT);
    expect(port.sent).toStrictEqual([{ type: 'ticket-preview', id: 1, intent: INTENT }]);
    expect(timers.delays()).toEqual([TICKET_PREVIEW_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-preview-result', id: 1, preview: { kind: 'unavailable', reason: 'no-live-book' } });
    await expect(p).resolves.toEqual({ kind: 'unavailable', reason: 'no-live-book' });
  });

  it('says no-answer on a timeout, a reset, an unexpected reply and no port; the core error is told in its words', async () => {
    const a = setup();
    const pa = a.tc.preview(INTENT);
    a.timers.fire(TICKET_PREVIEW_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'unavailable', reason: 'no-answer' });

    const b = setup();
    const pb = b.tc.preview(INTENT);
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'unavailable', reason: 'no-answer' });

    const c = setup();
    const pc = c.tc.preview(INTENT);
    c.rc.receive({ type: 'settings', id: 1 });
    await expect(pc).resolves.toEqual({ kind: 'unavailable', reason: 'no-answer' });

    await expect(setup(false).tc.preview(INTENT)).resolves.toEqual({ kind: 'unavailable', reason: 'no-answer' });

    const d = setup();
    const pd = d.tc.preview(INTENT);
    d.rc.receive({ type: 'error', id: 1, message: 'the ticket is not available' });
    await expect(pd).resolves.toEqual({ kind: 'unavailable', reason: 'not-available' });
  });

  it("tells each of the core's error words as its fixed code", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.preview(INTENT);
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p).resolves.toEqual({ kind: 'unavailable', reason: code });
    }
  });

  it('says no-answer on a reply of the right type with no body, or a body with no string kind', async () => {
    for (const body of ODD_BODIES) {
      const s = setup();
      const p = s.tc.preview(INTENT);
      s.rc.receive({ type: 'ticket-preview-result', id: 1, preview: body });
      await expect(p).resolves.toEqual({ kind: 'unavailable', reason: 'no-answer' });
    }
  });
});

describe('place', () => {
  it('sends the intent exactly, waits for the order timeout and returns the result', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.place(INTENT, true);
    expect(port.sent).toStrictEqual([{ type: 'ticket-place', id: 1, intent: INTENT, postOnly: true }]);
    expect(timers.delays()).toEqual([TICKET_ORDER_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-place-result', id: 1, result: { kind: 'not-placed', code: 'daily-cap' } });
    await expect(p).resolves.toEqual({ kind: 'not-placed', code: 'daily-cap' });
  });

  it('sends the post-only toggle explicitly, true or false, and anything but false as true (fluffyfiesta\'s decision 15, cut 4)', async () => {
    const on = setup();
    void on.tc.place(INTENT, true);
    expect(on.port.sent).toStrictEqual([{ type: 'ticket-place', id: 1, intent: INTENT, postOnly: true }]);
    const off = setup();
    void off.tc.place(INTENT, false);
    expect(off.port.sent).toStrictEqual([{ type: 'ticket-place', id: 1, intent: INTENT, postOnly: false }]);
    // Never absent and never anything but a boolean on the wire: an odd value from a caller goes as post-only.
    for (const odd of [undefined, null, 0, '', 'false', {}] as unknown[]) {
      const s = setup();
      void s.tc.place(INTENT, odd as boolean);
      expect(s.port.sent, String(odd)).toStrictEqual([{ type: 'ticket-place', id: 1, intent: INTENT, postOnly: true }]);
    }
  });

  it('says unknown, never a failure, on a timeout, a reset and an unexpected reply', async () => {
    const a = setup();
    const pa = a.tc.place(INTENT, true);
    a.timers.fire(TICKET_ORDER_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'unknown' });

    const b = setup();
    const pb = b.tc.place(INTENT, true);
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'unknown' });

    const c = setup();
    const pc = c.tc.place(INTENT, false);
    c.rc.attach(new FakePort()); // the port replaced: the order may have gone on the old one
    await expect(pc).resolves.toEqual({ kind: 'unknown' });

    const d = setup();
    const pd = d.tc.place(INTENT, false);
    d.rc.receive({ type: 'settings', id: 1 });
    await expect(pd).resolves.toEqual({ kind: 'unknown' });
  });

  it("says refused (not-sent) on the core's error reply, and when nothing could be sent", async () => {
    const a = setup();
    const pa = a.tc.place(INTENT, true);
    a.rc.receive({ type: 'error', id: 1, message: 'the ticket is not available' });
    await expect(pa).resolves.toEqual({ kind: 'refused', reason: 'not-available' });
    await expect(setup(false).tc.place(INTENT, true)).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
  });

  it("tells each of the core's error words as its fixed code", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.place(INTENT, true);
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p).resolves.toEqual({ kind: 'refused', reason: code });
    }
  });

  it('says unknown on a reply of the right type with no body, or a body with no string kind', async () => {
    for (const body of ODD_BODIES) {
      const s = setup();
      const p = s.tc.place(INTENT, true);
      s.rc.receive({ type: 'ticket-place-result', id: 1, result: body });
      await expect(p).resolves.toEqual({ kind: 'unknown' });
    }
  });
});

describe('cancel', () => {
  it('sends the key, waits for the order timeout and returns the result', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.cancel('0b0d1f3e-0000-4000-8000-000000000001');
    expect(port.sent).toStrictEqual([{ type: 'ticket-cancel', id: 1, orderKey: '0b0d1f3e-0000-4000-8000-000000000001' }]);
    expect(timers.delays()).toEqual([TICKET_ORDER_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-cancel-result', id: 1, result: { kind: 'canceled' } });
    await expect(p).resolves.toEqual({ kind: 'canceled' });
  });

  it('says not-confirmed on a timeout and a reset, and not-sent on the core error and no port', async () => {
    const a = setup();
    const pa = a.tc.cancel('k');
    a.timers.fire(TICKET_ORDER_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'not-confirmed' });

    const b = setup();
    const pb = b.tc.cancel('k');
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'not-confirmed' });

    const c = setup();
    const pc = c.tc.cancel('k');
    c.rc.receive({ type: 'error', id: 1, message: 'invalid request' });
    await expect(pc).resolves.toEqual({ kind: 'not-sent', reason: 'invalid' });
    await expect(setup(false).tc.cancel('k')).resolves.toEqual({ kind: 'not-sent', reason: 'not-sent' });
  });

  it('says not-confirmed on an unexpected reply', async () => {
    const s = setup();
    const p = s.tc.cancel('k');
    s.rc.receive({ type: 'settings', id: 1 });
    await expect(p).resolves.toEqual({ kind: 'not-confirmed' });
  });

  it("tells each of the core's error words as its fixed code", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.cancel('k');
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p).resolves.toEqual({ kind: 'not-sent', reason: code });
    }
  });

  it('says not-confirmed on a reply of the right type with no body, or a body with no string kind', async () => {
    for (const body of ODD_BODIES) {
      const s = setup();
      const p = s.tc.cancel('k');
      s.rc.receive({ type: 'ticket-cancel-result', id: 1, result: body });
      await expect(p).resolves.toEqual({ kind: 'not-confirmed' });
    }
  });
});

describe('amend (a move, fluffyfiesta\'s decisions 29 point 1 and 30)', () => {
  const KEY = '0b0d1f3e-0000-4000-8000-000000000001';

  it('sends the key, the new YES price and the count to rest, nothing else, and waits for the order timeout', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.amend(KEY, 4100, 200);
    // No side and no post-only: the validator refuses either (fluffyfiesta's decision 30).
    expect(port.sent).toStrictEqual([{ type: 'ticket-amend', id: 1, orderKey: KEY, price: 4100, count: 200 }]);
    expect(timers.delays()).toEqual([TICKET_ORDER_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-amend-result', id: 1, result: { kind: 'amended', filled: 0, left: 200 } });
    await expect(p).resolves.toEqual({ kind: 'amended', filled: 0, left: 200 });
  });

  it('passes each of the four results through as given', async () => {
    const results: unknown[] = [
      { kind: 'amended', filled: 0, left: 200 },
      { kind: 'amended', filled: null, left: null },
      { kind: 'refused', reason: 'would-cross' },
      { kind: 'not-amended', code: 'invalid_order' },
      { kind: 'unknown' },
      { kind: 'unknown', code: 'insufficient_balance' },
    ];
    for (const result of results) {
      const s = setup();
      const p = s.tc.amend(KEY, 4100, 100);
      s.rc.receive({ type: 'ticket-amend-result', id: 1, result });
      await expect(p, JSON.stringify(result)).resolves.toStrictEqual(result);
    }
  });

  it('says unknown, never a failure, on a timeout, a reset, a replaced port and an unexpected reply (the move may have gone)', async () => {
    const a = setup();
    const pa = a.tc.amend(KEY, 4100, 100);
    a.timers.fire(TICKET_ORDER_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'unknown' });

    const b = setup();
    const pb = b.tc.amend(KEY, 4100, 100);
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'unknown' });

    const c = setup();
    const pc = c.tc.amend(KEY, 4100, 100);
    c.rc.attach(new FakePort());
    await expect(pc).resolves.toEqual({ kind: 'unknown' });

    const d = setup();
    const pd = d.tc.amend(KEY, 4100, 100);
    d.rc.receive({ type: 'settings', id: 1 });
    await expect(pd).resolves.toEqual({ kind: 'unknown' });
  });

  it("says refused on the core's error reply, with its code, and refused (not-sent) when nothing could be sent", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.amend(KEY, 4100, 100);
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p, words).resolves.toEqual({ kind: 'refused', reason: code });
    }
    await expect(setup(false).tc.amend(KEY, 4100, 100)).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
  });

  it('says unknown on a reply of the right type with no body, a body with no string kind, or a kind that is not one of the four', async () => {
    const odd: unknown[] = [...ODD_BODIES, { kind: 'placed' }, { kind: 'canceled' }, { kind: 'not-confirmed' }, { kind: 'AMENDED' }, { kind: '' }];
    for (const body of odd) {
      const s = setup();
      const p = s.tc.amend(KEY, 4100, 100);
      s.rc.receive({ type: 'ticket-amend-result', id: 1, result: body });
      await expect(p, JSON.stringify(body)).resolves.toEqual({ kind: 'unknown' });
    }
  });
});

describe('close', () => {
  it('sends the ticker alone, with no press field, waits for the close timeout and returns the result', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.close('KXA-1');
    expect(port.sent).toStrictEqual([{ type: 'ticket-close', id: 1, ticker: 'KXA-1' }]);
    expect(timers.delays()).toEqual([TICKET_CLOSE_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-close-result', id: 1, result: { kind: 'blocked' } });
    await expect(p).resolves.toEqual({ kind: 'blocked' });
  });

  it('says unknown on a timeout and a reset, and refused (not-sent) on the core error and no port', async () => {
    const a = setup();
    const pa = a.tc.close('KXA-1');
    a.timers.fire(TICKET_CLOSE_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'unknown', putBack: 0 });

    const b = setup();
    const pb = b.tc.close('KXA-1');
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'unknown', putBack: 0 });

    const c = setup();
    const pc = c.tc.close('KXA-1');
    c.rc.receive({ type: 'error', id: 1, message: 'too many requests' });
    await expect(pc).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
    await expect(setup(false).tc.close('KXA-1')).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
  });

  it('says unknown on an unexpected reply', async () => {
    const s = setup();
    const p = s.tc.close('KXA-1');
    s.rc.receive({ type: 'settings', id: 1 });
    await expect(p).resolves.toEqual({ kind: 'unknown', putBack: 0 });
  });

  it("tells each of the core's error words as its fixed code", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.close('KXA-1');
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p).resolves.toEqual({ kind: 'refused', reason: code });
    }
  });

  it('says unknown on a reply of the right type with no body, or a body with no string kind', async () => {
    for (const body of ODD_BODIES) {
      const s = setup();
      const p = s.tc.close('KXA-1');
      s.rc.receive({ type: 'ticket-close-result', id: 1, result: body });
      await expect(p).resolves.toEqual({ kind: 'unknown', putBack: 0 });
    }
  });
});

describe('preview with the take flag', () => {
  it('sends take: true only when asked for the take, and no flag otherwise', async () => {
    const { tc, rc, port } = setup();
    const p = tc.preview(INTENT, true);
    expect(port.sent).toStrictEqual([{ type: 'ticket-preview', id: 1, intent: INTENT, take: true }]);
    rc.receive({ type: 'ticket-preview-result', id: 1, preview: { kind: 'unavailable', reason: 'no-live-book' } });
    await expect(p).resolves.toEqual({ kind: 'unavailable', reason: 'no-live-book' });
    const q = tc.preview(INTENT, false);
    void tc.preview(INTENT);
    expect(port.sent.slice(1)).toStrictEqual([
      { type: 'ticket-preview', id: 2, intent: INTENT },
      { type: 'ticket-preview', id: 3, intent: INTENT },
    ]);
    rc.receive({ type: 'ticket-preview-result', id: 2, preview: { kind: 'unavailable', reason: 'failed' } });
    await q;
  });
});

describe('take', () => {
  it('sends the intent alone, with no press field, waits for the order timeout and returns the result', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.take(INTENT);
    expect(port.sent).toStrictEqual([{ type: 'ticket-take', id: 1, intent: INTENT }]);
    expect(timers.delays()).toEqual([TICKET_ORDER_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-take-result', id: 1, result: { kind: 'filled', filled: 100, left: 0 } });
    await expect(p).resolves.toEqual({ kind: 'filled', filled: 100, left: 0 });
  });

  it('says unknown, never a failure, on a timeout and a reset (the take may have gone)', async () => {
    const a = setup();
    const pa = a.tc.take(INTENT);
    a.timers.fire(TICKET_ORDER_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'unknown' });

    const b = setup();
    const pb = b.tc.take(INTENT);
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'unknown' });
  });

  it('says refused (not-sent) on the core error and when nothing could be sent', async () => {
    const c = setup();
    const pc = c.tc.take(INTENT);
    c.rc.receive({ type: 'error', id: 1, message: 'too many requests' });
    await expect(pc).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
    await expect(setup(false).tc.take(INTENT)).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
  });

  it('says unknown on an unexpected reply', async () => {
    const s = setup();
    const p = s.tc.take(INTENT);
    s.rc.receive({ type: 'settings', id: 1 });
    await expect(p).resolves.toEqual({ kind: 'unknown' });
  });

  it("tells each of the core's error words as its fixed code", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.take(INTENT);
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p).resolves.toEqual({ kind: 'refused', reason: code });
    }
  });

  it('says unknown on a reply of the right type with no body, or a body with no string kind', async () => {
    for (const body of ODD_BODIES) {
      const s = setup();
      const p = s.tc.take(INTENT);
      s.rc.receive({ type: 'ticket-take-result', id: 1, result: body });
      await expect(p).resolves.toEqual({ kind: 'unknown' });
    }
  });
});

describe('putBack', () => {
  it('sends the ticker, waits for the close timeout and returns the result', async () => {
    const { tc, rc, port, timers } = setup();
    const p = tc.putBack('KXA-1');
    expect(port.sent).toStrictEqual([{ type: 'ticket-put-back', id: 1, ticker: 'KXA-1' }]);
    expect(timers.delays()).toEqual([TICKET_CLOSE_TIMEOUT_MS]);
    rc.receive({ type: 'ticket-put-back-result', id: 1, result: { kind: 'none' } });
    await expect(p).resolves.toEqual({ kind: 'none' });
  });

  it('says no-answer on a timeout and a reset, and not-sent on the core error and no port', async () => {
    const a = setup();
    const pa = a.tc.putBack('KXA-1');
    a.timers.fire(TICKET_CLOSE_TIMEOUT_MS);
    await expect(pa).resolves.toEqual({ kind: 'refused', reason: 'no-answer' });

    const b = setup();
    const pb = b.tc.putBack('KXA-1');
    b.rc.detach();
    await expect(pb).resolves.toEqual({ kind: 'refused', reason: 'no-answer' });

    const c = setup();
    const pc = c.tc.putBack('KXA-1');
    c.rc.receive({ type: 'error', id: 1, message: 'invalid request' });
    await expect(pc).resolves.toEqual({ kind: 'refused', reason: 'invalid' });
    await expect(setup(false).tc.putBack('KXA-1')).resolves.toEqual({ kind: 'refused', reason: 'not-sent' });
  });

  it('says no-answer on an unexpected reply', async () => {
    const s = setup();
    const p = s.tc.putBack('KXA-1');
    s.rc.receive({ type: 'settings', id: 1 });
    await expect(p).resolves.toEqual({ kind: 'refused', reason: 'no-answer' });
  });

  it("tells each of the core's error words as its fixed code", async () => {
    for (const [words, code] of ERROR_WORDS) {
      const s = setup();
      const p = s.tc.putBack('KXA-1');
      s.rc.receive({ type: 'error', id: 1, message: words });
      await expect(p).resolves.toEqual({ kind: 'refused', reason: code });
    }
  });

  it('says no-answer on a reply of the right type with no body, or a body with no string kind', async () => {
    for (const body of ODD_BODIES) {
      const s = setup();
      const p = s.tc.putBack('KXA-1');
      s.rc.receive({ type: 'ticket-put-back-result', id: 1, result: body });
      await expect(p).resolves.toEqual({ kind: 'refused', reason: 'no-answer' });
    }
  });
});

describe('state', () => {
  const listen = () => {
    const events: TicketStateEvent[] = [];
    return { events, fn: (e: TicketStateEvent) => events.push(e) };
  };

  it('subscribes, passes the state on, and stop sends one unsubscribe and silences it', () => {
    const { tc, rc, port } = setup();
    const { events, fn } = listen();
    const stop = tc.state('KXA-1', fn);
    expect(port.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
    rc.receive({ type: 'ticket-state', id: 1, state: STATE });
    expect(events).toEqual([{ kind: 'state', state: STATE }]);
    stop();
    stop();
    expect(port.sent.filter((m) => m.type === 'ticket-unsubscribe')).toStrictEqual([{ type: 'ticket-unsubscribe', id: 1 }]);
    rc.receive({ type: 'ticket-state', id: 1, state: STATE });
    expect(events).toHaveLength(1);
  });

  it('asks again after a refusal on a new subscription, and keeps asking while refused', () => {
    const { tc, rc, port, timers } = setup();
    const { events, fn } = listen();
    tc.state('KXA-1', fn);
    rc.receive({ type: 'error', id: 1, message: 'the ticket is not available' });
    expect(events).toEqual([{ kind: 'unavailable', message: 'the ticket is not available' }]);
    expect(timers.delays()).toEqual([TICKET_STATE_RETRY_MS]);
    timers.fire(TICKET_STATE_RETRY_MS);
    expect(port.sent.map((m) => [m.type, m.id])).toEqual([
      ['ticket-subscribe', 1],
      ['ticket-unsubscribe', 1],
      ['ticket-subscribe', 2],
    ]);
    rc.receive({ type: 'error', id: 2, message: 'the ticket is not available' });
    expect(timers.delays()).toEqual([TICKET_STATE_RETRY_MS]);
    timers.fire(TICKET_STATE_RETRY_MS);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'ticket-subscribe', id: 3, ticker: 'KXA-1' });
    rc.receive({ type: 'ticket-state', id: 3, state: STATE });
    expect(events.at(-1)).toEqual({ kind: 'state', state: STATE });
    expect(timers.delays()).toEqual([TICKET_STATE_SILENCE_MS]); // no retry left: only the watchdog
    rc.receive({ type: 'ticket-state', id: 1, state: STATE }); // the refused subscription's id is no longer wanted
    expect(events).toHaveLength(3);
  });

  it('watchdog: silence is told once as unavailable (silent), then a new id is subscribed, and the old one unsubscribed', () => {
    const { tc, rc, port, timers } = setup();
    const { events, fn } = listen();
    tc.state('KXA-1', fn);
    expect(timers.delays()).toEqual([TICKET_STATE_SILENCE_MS]);
    rc.receive({ type: 'ticket-state', id: 1, state: STATE });
    timers.fire(TICKET_STATE_SILENCE_MS);
    expect(events).toEqual([{ kind: 'state', state: STATE }, { kind: 'unavailable', message: 'silent' }]);
    expect(port.sent.map((m) => [m.type, m.id])).toEqual([
      ['ticket-subscribe', 1],
      ['ticket-unsubscribe', 1],
      ['ticket-subscribe', 2],
    ]);
    expect(timers.delays()).toEqual([TICKET_STATE_SILENCE_MS]); // the new subscription is watched too, and no retry is set on top
    rc.receive({ type: 'ticket-state', id: 1, state: STATE }); // the silent subscription's late push is dropped
    expect(events).toHaveLength(2);
    rc.receive({ type: 'ticket-state', id: 2, state: STATE });
    expect(events.at(-1)).toEqual({ kind: 'state', state: STATE });
    expect(events.filter((e) => e.kind === 'unavailable')).toHaveLength(1);
  });

  it('watchdog: a push resets it, so it fires 15 s after the last push, not the first', () => {
    const { tc, rc, timers } = setup();
    const { events, fn } = listen();
    tc.state('KXA-1', fn);
    const before = [...timers.pending.keys()];
    rc.receive({ type: 'ticket-state', id: 1, state: STATE });
    const after = [...timers.pending.keys()];
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before); // the old timer was cleared and a new one set
    expect(timers.delays()).toEqual([TICKET_STATE_SILENCE_MS]);
    expect(events).toEqual([{ kind: 'state', state: STATE }]);
  });

  it('watchdog: a refusal hands over to the timed retry (no silent on top), and a reset clears it', () => {
    const a = setup();
    a.tc.state('KXA-1', () => undefined);
    a.rc.receive({ type: 'error', id: 1, message: 'x' });
    expect(a.timers.delays()).toEqual([TICKET_STATE_RETRY_MS]);

    const b = setup();
    const { events, fn } = listen();
    b.tc.state('KXA-1', fn);
    b.rc.detach();
    expect(b.timers.delays()).toEqual([]);
    expect(events).toEqual([{ kind: 'reset' }]);
  });

  it('watchdog: stop clears it, and a stopped watcher tells nothing', () => {
    const { tc, rc, port, timers } = setup();
    const { events, fn } = listen();
    const stop = tc.state('KXA-1', fn);
    rc.receive({ type: 'ticket-state', id: 1, state: STATE });
    stop();
    expect(timers.delays()).toEqual([]);
    expect(events).toHaveLength(1);
    expect(port.sent).toHaveLength(2); // the subscribe and one unsubscribe, no new subscription
  });

  it('watchdog: survives a listener that throws on the silent event, and still subscribes again', () => {
    const { tc, port, timers } = setup();
    tc.state('KXA-1', () => {
      throw new Error('boom');
    });
    timers.fire(TICKET_STATE_SILENCE_MS);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'ticket-subscribe', id: 2, ticker: 'KXA-1' });
  });

  it('stop cancels a pending retry', () => {
    const { tc, rc, port, timers } = setup();
    const { fn } = listen();
    const stop = tc.state('KXA-1', fn);
    rc.receive({ type: 'error', id: 1, message: 'x' });
    stop();
    expect(timers.delays()).toEqual([]);
    expect(port.sent.at(-1)).toStrictEqual({ type: 'ticket-unsubscribe', id: 1 });
    expect(port.sent).toHaveLength(2);
  });

  it('tells reset on a lost connection, subscribes again on the next port, and sets no timed retry for it', () => {
    const { tc, rc, timers } = setup();
    const { events, fn } = listen();
    tc.state('KXA-1', fn);
    rc.detach();
    expect(events).toEqual([{ kind: 'reset' }]);
    expect(timers.delays()).toEqual([]);
    const next = new FakePort();
    rc.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
    rc.receive({ type: 'ticket-state', id: 1, state: STATE });
    expect(events.at(-1)).toEqual({ kind: 'state', state: STATE });
  });

  it('drops a pending retry when the port goes, and the next port subscribes once', () => {
    const { tc, rc, timers } = setup();
    const { fn } = listen();
    tc.state('KXA-1', fn);
    rc.receive({ type: 'error', id: 1, message: 'x' });
    rc.detach();
    expect(timers.delays()).toEqual([]);
    const next = new FakePort();
    rc.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
  });

  it('survives a listener that throws', () => {
    const { tc, rc, timers } = setup();
    tc.state('KXA-1', () => {
      throw new Error('boom');
    });
    rc.receive({ type: 'error', id: 1, message: 'x' });
    expect(timers.delays()).toEqual([TICKET_STATE_RETRY_MS]);
  });

  it('with no port, subscribes when one arrives', () => {
    const { tc, rc } = setup(false);
    const { fn } = listen();
    tc.state('KXA-1', fn);
    const port = new FakePort();
    rc.attach(port);
    expect(port.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
  });
});
