import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerService, type LedgerClientLike, type LedgerServiceOptions } from './ledger-service';
import type { AddFillResult, AuditInput, LedgerFillInput, LedgerRecordInput, LedgerWorkerLike, OrderCommitInput, OrderStepInput } from './types';

// The ledger service against a fake client and fake timers: everything here is synthetic.

interface PendingCall {
  input: LedgerFillInput;
  resolve: (r: AddFillResult) => void;
  reject: (e: Error) => void;
}

class FakeClient implements LedgerClientLike {
  alive = true;
  calls: PendingCall[] = [];
  sent: string[] = []; // the synthetic trade IDs, in the order sent
  closed = 0;
  private exitListeners: Array<() => void> = [];
  /** The calls other than addFill (step 6b's record calls), unanswered until a test answers them. */
  others: Array<{ method: string; args: unknown[]; resolve: (r: unknown) => void; reject: (e: unknown) => void }> = [];
  call = vi.fn((method: string, ...args: unknown[]) => {
    if (method !== 'addFill') {
      return new Promise<unknown>((resolve, reject) => this.others.push({ method, args, resolve, reject }));
    }
    const input = args[0] as LedgerFillInput;
    this.sent.push(input.fill.tradeId);
    return new Promise<AddFillResult>((resolve, reject) => this.calls.push({ input, resolve, reject }));
  }) as unknown as LedgerClientLike['call'];
  onExit(listener: () => void): void {
    this.exitListeners.push(listener);
  }
  close: LedgerClientLike['close'] = vi.fn(async () => {
    this.closed++;
  });
  exit(): void {
    this.alive = false;
    for (const l of this.exitListeners) l();
  }
  /** Answers the oldest unanswered call. */
  answer(r: AddFillResult = 'added'): void {
    this.calls.shift()!.resolve(r);
  }
  fail(message: string): void {
    this.calls.shift()!.reject(new Error(message));
  }
  /** Rejects the oldest unanswered call with any value (a non-Error, even `undefined`). */
  failWith(reason: unknown): void {
    this.calls.shift()!.reject(reason as Error);
  }
}

const fillOf = (id: string): LedgerFillInput =>
  ({
    source: 'feed',
    receivedAtMs: 1,
    fill: { tradeId: id, ticker: 'SYNTH-TICKER', price: 5000, count: 100 },
    raw: 'synthetic raw text',
  }) as unknown as LedgerFillInput;

const spawn = (() => {
  throw new Error('the fake start never spawns');
}) as unknown as () => LedgerWorkerLike;

/** Lets promise callbacks run (and timers up to `ms` fire). */
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

let lines: string[];
let clock: number;
let starts: Array<FakeClient | Error>;
let startCalls: number;
let svc: LedgerService;

function make(extra: Partial<LedgerServiceOptions> = {}): LedgerService {
  svc = new LedgerService({
    environment: 'production',
    file: 'synthetic.db',
    spawn,
    log: (l) => lines.push(l),
    now: () => clock,
    startClient: async () => {
      startCalls++;
      const next = starts.shift();
      if (next === undefined) throw new Error('the ledger worker stopped');
      if (next instanceof Error) throw next;
      return next;
    },
    ...extra,
  });
  return svc;
}

beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  clock = 1_000_000;
  starts = [];
  startCalls = 0;
});

afterEach(async () => {
  const p = svc?.stop(0);
  await vi.advanceTimersByTimeAsync(10);
  await p;
  vi.useRealTimers();
});

describe('LedgerService: writing', () => {
  it('writes fills in order, one at a time', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    svc.record(fillOf('c'));
    await settle();
    expect(c.sent).toEqual(['a']);
    expect(svc.pending()).toBe(3);
    c.answer();
    await settle();
    expect(c.sent).toEqual(['a', 'b']);
    expect(svc.pending()).toBe(2);
    c.answer();
    await settle();
    c.answer();
    await settle();
    expect(c.sent).toEqual(['a', 'b', 'c']);
    expect(svc.pending()).toBe(0);
  });

  it('queues fills recorded before the ledger is up and sends them once it is', async () => {
    const c = new FakeClient();
    starts.push(new Error('the ledger did not start in time'), c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    expect(c.sent).toEqual([]);
    expect(svc.pending()).toBe(1);
    await settle(1000);
    expect(c.sent).toEqual(['a']);
  });

  it('counts added, repeat, extra and conflict, and logs the conflict line only', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    svc.record(fillOf('c'));
    svc.record(fillOf('d'));
    await settle();
    c.answer('added');
    await settle();
    c.answer('repeat');
    await settle();
    c.answer('extra');
    await settle();
    expect(lines).toEqual(['ledger: ready', 'ledger: a fill recorded']);
    expect(svc.pending()).toBe(1);
    c.answer('conflict');
    await settle();
    expect(svc.stats()).toEqual({ added: 1, repeats: 1, conflicts: 1, extras: 1, rejected: 0, restarts: 0 });
    expect(svc.pending()).toBe(0);
    expect(lines.filter((l) => l.startsWith('ledger: a fill differs'))).toEqual([
      'ledger: a fill differs from the one already recorded; both are kept',
    ]);
  });

  it('copies a fill when it is recorded, so a later change to the original does not change the queued one', async () => {
    const c = new FakeClient();
    starts.push(c);
    make();
    const original = fillOf('a');
    svc.record(original);
    (original.fill as unknown as { tradeId: string }).tradeId = 'changed';
    svc.begin();
    await settle();
    expect(c.sent).toEqual(['a']);
    expect(c.calls[0]!.input).not.toBe(original);
  });

  it.each(['a fill could not be read', 'the ledger was asked something it does not do', 'the ledger could not be asked'])(
    'drops a fill refused for the permanent reason "%s" with its line and goes on with the rest',
    async (phrase) => {
      const c = new FakeClient();
      starts.push(c);
      make().begin();
      svc.record(fillOf('a'));
      svc.record(fillOf('b'));
      await settle();
      c.fail(phrase);
      await settle();
      expect(lines).toContain('ledger: a fill could not be recorded');
      expect(svc.stats()).toMatchObject({ rejected: 1, restarts: 0 });
      expect(svc.pending()).toBe(1);
      expect(c.sent).toEqual(['a', 'b']);
      expect(startCalls).toBe(1);
    },
  );

  it('keeps a fill whose write failed for a passing reason, restarts the worker and sends it again', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    c1.fail('the ledger could not write');
    await settle();
    expect(lines).toContain('ledger: a fill could not be written yet; trying again');
    expect(lines).not.toContain('ledger: a fill could not be recorded');
    expect(svc.stats()).toMatchObject({ rejected: 0, restarts: 1 });
    expect(svc.pending()).toBe(2);
    expect(c1.closed).toBe(1);
    await settle(1000);
    expect(startCalls).toBe(2);
    expect(c2.sent).toEqual(['a']);
    c2.answer('repeat');
    await settle();
    c2.answer('added');
    await settle();
    expect(c2.sent).toEqual(['a', 'b']);
    expect(svc.pending()).toBe(0);
    expect(svc.stats()).toMatchObject({ repeats: 1, added: 1, rejected: 0 });
  });

  it.each([
    ['an unknown message', new Error('SQLITE_FULL: C:\\secret\\ledger.db')],
    ['a non-Error string', 'plain text'],
    ['undefined', undefined],
    ['null', null],
  ])('keeps the head and restarts the worker when a call is rejected with %s', async (_name, reason) => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.failWith(reason);
    await settle();
    expect(svc.stats()).toMatchObject({ rejected: 0, restarts: 1 });
    expect(svc.pending()).toBe(1);
    expect(lines).toContain('ledger: a fill could not be written yet; trying again');
    expect(lines.join()).not.toContain('secret');
    await settle(1000);
    expect(c2.sent).toEqual(['a']);
  });

  it('says "a fill could not be written yet" at most once a minute', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    const c3 = new FakeClient();
    const c4 = new FakeClient();
    starts.push(c1, c2, c3, c4);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    const said = () => lines.filter((l) => l === 'ledger: a fill could not be written yet; trying again').length;
    c1.fail('the ledger could not write');
    await settle(1000);
    c2.fail('the ledger could not write');
    await settle(2000);
    expect(said()).toBe(1);
    clock += 60_000;
    c3.fail('the ledger could not write');
    await settle(4000);
    expect(said()).toBe(2);
    expect(c4.sent).toEqual(['a']);
  });

  it('does not say "could not be written yet" when the worker is simply gone', async () => {
    const c1 = new FakeClient();
    starts.push(c1, new FakeClient());
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger is unavailable');
    await settle();
    expect(lines.some((l) => l.includes('written yet'))).toBe(false);
  });

  it('does not say "could not be written yet" when the worker is silent either', async () => {
    const c1 = new FakeClient();
    starts.push(c1, new FakeClient());
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger did not answer');
    await settle();
    expect(lines.some((l) => l.includes('written yet'))).toBe(false);
    expect(svc.stats().rejected).toBe(0);
  });

  it('logs "ledger: a fill recorded" once for each fill written for the first time, and not for a repeat, a conflict or a refusal', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    for (const id of ['a', 'b', 'c', 'd', 'e']) svc.record(fillOf(id));
    await settle();
    const recorded = () => lines.filter((l) => l === 'ledger: a fill recorded').length;
    expect(recorded()).toBe(0);
    c.answer('added');
    await settle();
    expect(recorded()).toBe(1);
    expect(svc.pending()).toBe(4);
    c.answer('repeat');
    await settle();
    expect(recorded()).toBe(1);
    expect(svc.pending()).toBe(3);
    c.answer('conflict');
    await settle();
    expect(recorded()).toBe(1);
    expect(svc.pending()).toBe(2);
    c.fail('a fill could not be read');
    await settle();
    expect(recorded()).toBe(1);
    expect(svc.pending()).toBe(1);
    c.answer('added');
    await settle();
    expect(recorded()).toBe(2);
    expect(svc.pending()).toBe(0);
    expect(lines).toEqual([
      'ledger: ready',
      'ledger: a fill recorded',
      'ledger: a fill differs from the one already recorded; both are kept',
      'ledger: a fill could not be recorded',
      'ledger: a fill recorded',
    ]);
  });

  it('never writes a fill, ticker, price, count or text into the log', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('trade-secret-id'));
    await settle();
    c.answer('conflict');
    svc.record(fillOf('trade-secret-id'));
    await settle();
    c.fail('a fill could not be read');
    await settle();
    const all = lines.join('\n');
    for (const s of ['trade-secret-id', 'SYNTH-TICKER', '5000', 'synthetic raw text']) expect(all).not.toContain(s);
  });
});

describe('LedgerService: the worker going away', () => {
  it('on "the ledger is unavailable" keeps the head, restarts after the wait and sends the head again, in order', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    c1.fail('the ledger is unavailable');
    await settle();
    expect(lines).toContain('ledger: the ledger stopped; restarting');
    expect(svc.stats().restarts).toBe(1);
    expect(svc.isReady()).toBe(false);
    expect(svc.pending()).toBe(2);
    expect(startCalls).toBe(1);
    await settle(999);
    expect(startCalls).toBe(1);
    await settle(1);
    expect(startCalls).toBe(2);
    expect(c2.sent).toEqual(['a']);
    expect(lines).toContain('ledger: ready again');
    c2.answer('repeat');
    await settle();
    c2.answer('added');
    await settle();
    expect(c2.sent).toEqual(['a', 'b']);
    expect(svc.stats()).toMatchObject({ repeats: 1, added: 1, restarts: 1, rejected: 0 });
    expect(svc.pending()).toBe(0);
    expect(c1.closed).toBe(1);
    expect(lines).not.toContain('ledger: a fill could not be written yet; trying again');
  });

  it('on "the ledger did not answer" restarts too, closing the silent worker', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger did not answer');
    await settle(1000);
    expect(c1.closed).toBe(1);
    expect(c2.sent).toEqual(['a']);
    expect(svc.stats().restarts).toBe(1);
  });

  it('on the client\'s exit restarts, and a call still in flight that settles late is ignored', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    const stale = c1.calls[0]!;
    c1.exit();
    await settle();
    expect(lines.filter((l) => l === 'ledger: the ledger stopped; restarting')).toHaveLength(1);
    stale.reject(new Error('the ledger is unavailable'));
    await settle();
    expect(svc.stats().restarts).toBe(1);
    await settle(1000);
    expect(c2.sent).toEqual(['a']);
    c2.answer();
    await settle();
    c2.answer();
    await settle();
    expect(c2.sent).toEqual(['a', 'b']);
    expect(svc.pending()).toBe(0);
  });

  it('counts one restart when both the rejected call and the exit report the same worker', async () => {
    const c1 = new FakeClient();
    starts.push(c1, new FakeClient());
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger is unavailable');
    c1.exit();
    await settle();
    expect(svc.stats().restarts).toBe(1);
  });

  it('an exit with nothing queued restarts the ledger as well', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    await settle();
    c1.exit();
    await settle(1000);
    expect(startCalls).toBe(2);
    expect(svc.isReady()).toBe(true);
    svc.record(fillOf('a'));
    await settle();
    expect(c2.sent).toEqual(['a']);
  });

  it('backs off while restarts keep failing and starts over after a write succeeds', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    const c3 = new FakeClient();
    starts.push(c1, new Error('the ledger worker stopped'), new Error('the ledger worker stopped'), c2, c3);
    make({ restartMaxMs: 3000 }).begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger is unavailable');
    await settle(); // restart 1 s later
    await settle(1000);
    expect(startCalls).toBe(2); // failed; next after 2 s
    await settle(1999);
    expect(startCalls).toBe(2);
    await settle(1);
    expect(startCalls).toBe(3); // failed; next after 3 s (the cap)
    await settle(2999);
    expect(startCalls).toBe(3);
    await settle(1);
    expect(startCalls).toBe(4);
    expect(c2.sent).toEqual(['a']);
    c2.answer();
    await settle();
    c2.exit(); // the wait is back to 1 s
    await settle(999);
    expect(startCalls).toBe(4);
    await settle(1);
    expect(startCalls).toBe(5);
  });

  it('keeps the order of a long queue across a crash and loses none', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    for (const id of ['a', 'b', 'c', 'd']) svc.record(fillOf(id));
    await settle();
    c1.answer();
    await settle();
    c1.exit(); // 'b' was in flight
    await settle(1000);
    svc.record(fillOf('e'));
    for (let i = 0; i < 4; i++) {
      c2.answer();
      await settle();
    }
    expect(c2.sent).toEqual(['b', 'c', 'd', 'e']);
    expect(svc.pending()).toBe(0);
  });

  it('survives a client whose call throws at once', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    c1.call = vi.fn(() => {
      throw new Error('the ledger is unavailable');
    }) as unknown as LedgerClientLike['call'];
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    await settle(1000);
    expect(c2.sent).toEqual(['a']);
  });
});

describe('LedgerService: starting', () => {
  it('logs ready, then ready again after a restart', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    const c3 = new FakeClient();
    starts.push(c1, c2, c3);
    make().begin();
    await settle();
    expect(lines).toEqual(['ledger: ready']);
    c1.exit();
    await settle(1000);
    c2.exit();
    await settle(1000);
    expect(lines.filter((l) => l === 'ledger: ready')).toHaveLength(1);
    expect(lines.filter((l) => l === 'ledger: ready again')).toHaveLength(2);
  });

  it('treats a client already dead at its start as a failed start, with no ready line, and tries again', async () => {
    const dead = new FakeClient();
    dead.alive = false;
    const c = new FakeClient();
    starts.push(dead, c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    expect(lines).toEqual(['ledger: could not start (the ledger worker stopped); trying again']);
    expect(svc.isReady()).toBe(false);
    expect(dead.closed).toBe(1);
    expect(dead.sent).toEqual([]);
    await settle(1000);
    expect(startCalls).toBe(2);
    expect(lines).toContain('ledger: ready');
    expect(lines.filter((l) => l.startsWith('ledger: ready'))).toEqual(['ledger: ready']);
    expect(c.sent).toEqual(['a']);
  });

  it('logs ready only after the first start that succeeds, never "ready again" for it', async () => {
    const c = new FakeClient();
    starts.push(new Error('the ledger file could not be opened'), c);
    make().begin();
    await settle(1000);
    expect(lines).toEqual(['ledger: could not start (the ledger file could not be opened); trying again', 'ledger: ready']);
  });

  it('retries a failed start with a doubling wait up to the cap, for ever', async () => {
    make({ restartBaseMs: 1000, restartMaxMs: 8000 }).begin();
    await settle();
    expect(startCalls).toBe(1);
    const waits = [1000, 2000, 4000, 8000, 8000, 8000];
    for (const w of waits) {
      const before = startCalls;
      await settle(w - 1);
      expect(startCalls).toBe(before);
      await settle(1);
      expect(startCalls).toBe(before + 1);
    }
    expect(svc.isReady()).toBe(false);
  });

  it('logs a failed start at most once a minute, with a fixed reason', async () => {
    starts.push(
      new Error('the ledger file is newer than this improvedbroccoli'),
      new Error('the ledger file is newer than this improvedbroccoli'),
      new Error('the ledger file is newer than this improvedbroccoli'),
    );
    make().begin();
    await settle();
    expect(lines).toEqual(['ledger: could not start (the ledger file is newer than this improvedbroccoli); trying again']);
    clock += 1000;
    await settle(1000);
    clock += 2000;
    await settle(2000);
    expect(startCalls).toBe(3);
    expect(lines).toHaveLength(1);
    clock += 60_000;
    starts.push(new Error('the ledger worker stopped'));
    await settle(4000);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('ledger: could not start (the ledger worker stopped); trying again');
  });

  it('replaces a reason that is not one of the fixed phrases', async () => {
    starts.push(new Error('ENOENT: C:\\secret\\place\\ledger.db'));
    make().begin();
    await settle();
    expect(lines).toEqual(['ledger: could not start (the ledger could not be started); trying again']);
    expect(lines.join()).not.toContain('secret');
  });

  it('treats a start that throws at once, or rejects with a non-error, as a failed start', async () => {
    make({
      startClient: () => {
        startCalls++;
        if (startCalls === 1) throw new Error('boom: C:\\secret');
        return Promise.reject('plain text');
      },
    }).begin();
    await settle();
    await settle(1000);
    expect(startCalls).toBe(2);
    expect(lines.every((l) => l.includes('the ledger could not be started'))).toBe(true);
    expect(svc.isReady()).toBe(false);
  });

  it('begin twice starts one client', async () => {
    starts.push(new FakeClient());
    make().begin();
    svc.begin();
    await settle();
    expect(startCalls).toBe(1);
  });

  it('isReady follows the client, and pending counts the one in flight', async () => {
    const c = new FakeClient();
    starts.push(c);
    make();
    expect(svc.isReady()).toBe(false);
    svc.begin();
    expect(svc.isReady()).toBe(false);
    await settle();
    expect(svc.isReady()).toBe(true);
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    expect(svc.pending()).toBe(2);
    c.alive = false;
    expect(svc.isReady()).toBe(false);
    c.alive = true;
    expect(svc.isReady()).toBe(true);
  });
});

describe('LedgerService: stop', () => {
  it('waits for the queue to drain, then closes the client', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    let done = false;
    const p = svc.stop(3000).then(() => (done = true));
    await settle();
    expect(svc.isReady()).toBe(false);
    expect(done).toBe(false);
    c.answer();
    await settle();
    expect(done).toBe(false);
    c.answer();
    await settle();
    await p;
    expect(done).toBe(true);
    expect(c.closed).toBe(1);
    expect(lines.some((l) => l.includes('not yet written'))).toBe(false);
  });

  it('gives up at the bound and logs how many fills are left', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    svc.record(fillOf('c'));
    await settle();
    c.answer();
    await settle();
    const p = svc.stop(1500); // the drain waits 500 ms, the close has the last 1000 ms
    await settle(499);
    expect(c.closed).toBe(0);
    await settle(1);
    await p;
    expect(c.closed).toBe(1);
    expect(lines.at(-1)).toBe('ledger: 2 fills not yet written at shutdown');
    // a late answer after the close changes nothing
    c.answer();
    await settle();
    expect(svc.pending()).toBe(2);
    expect(svc.stats().added).toBe(1);
  });

  it('stops with an empty queue at once', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    await svc.stop();
    expect(c.closed).toBe(1);
    expect(lines).toEqual(['ledger: ready']);
  });

  it('ignores fills recorded after stop', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.stop();
    svc.record(fillOf('late'));
    await p;
    expect(svc.pending()).toBe(0);
    expect(c.sent).toEqual([]);
    expect(svc.stats().rejected).toBe(0);
    svc.record(fillOf('later'));
    expect(svc.pending()).toBe(0);
  });

  it('is idempotent: a second call returns the same promise', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p1 = svc.stop();
    const p2 = svc.stop(1);
    expect(p2).toBe(p1);
    await p1;
    await svc.stop();
    expect(c.closed).toBe(1);
  });

  it('while the worker is restarting, still waits for the restart if it comes within the bound, and the head is written', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger is unavailable');
    await settle();
    const p = svc.stop(3000);
    await settle(1000); // the restart fires
    expect(c2.sent).toEqual(['a']);
    c2.answer();
    await settle();
    await p;
    expect(c2.closed).toBe(1);
    expect(svc.stats().added).toBe(1);
    expect(lines.some((l) => l.includes('not yet written'))).toBe(false);
  });

  it('while the worker is restarting, past the bound stops the restart timer and starts nothing more', async () => {
    const c1 = new FakeClient();
    starts.push(c1, new FakeClient());
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger is unavailable');
    await settle();
    const p = svc.stop(1500);
    await settle(500);
    await p;
    expect(lines.at(-1)).toBe('ledger: 1 fills not yet written at shutdown');
    await settle(120_000);
    expect(startCalls).toBe(1);
  });

  it('finishes within the bound in total: the drain gets all but the last second, and a close that never ends is cut off', async () => {
    const c = new FakeClient();
    let linesWhenClosed = -1;
    c.close = vi.fn(() => {
      linesWhenClosed = lines.length;
      return new Promise<void>(() => undefined);
    }) as unknown as LedgerClientLike['close'];
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    let done = false;
    const p = svc.stop(3000).then(() => (done = true));
    await settle(1999);
    expect(c.close).not.toHaveBeenCalled();
    expect(lines.some((l) => l.includes('not yet written'))).toBe(false);
    await settle(1); // the drain ends at 2000 ms
    expect(lines.at(-1)).toBe('ledger: 1 fills not yet written at shutdown');
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(linesWhenClosed).toBe(lines.length); // the line was said before the close began
    await settle(999);
    expect(done).toBe(false);
    await settle(1); // the close is cut off at 3000 ms
    await p;
    expect(done).toBe(true);
  });

  it('says the fills left even when the close is cut short, and a small bound gives the close all of it', async () => {
    const c = new FakeClient();
    c.close = vi.fn(() => new Promise<void>(() => undefined)) as unknown as LedgerClientLike['close'];
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    let done = false;
    const p = svc.stop(800).then(() => (done = true)); // no drain, the close has 800 ms
    await settle(799);
    expect(done).toBe(false);
    expect(lines.at(-1)).toBe('ledger: 1 fills not yet written at shutdown');
    await settle(1);
    await p;
    expect(done).toBe(true);
  });

  it('closes a client whose start finishes after the stop', async () => {
    const c = new FakeClient();
    let release!: (c: FakeClient) => void;
    make({
      startClient: () => {
        startCalls++;
        return new Promise<LedgerClientLike>((r) => (release = r as (c: FakeClient) => void));
      },
    }).begin();
    await settle();
    await svc.stop(0);
    release(c);
    await settle();
    expect(c.closed).toBe(1);
    expect(svc.isReady()).toBe(false);
    expect(lines).toEqual([]);
  });

  it('does not log a restart when the exit comes from its own close', async () => {
    const c = new FakeClient();
    c.close = vi.fn(async () => {
      c.exit();
    });
    starts.push(c);
    make().begin();
    await settle();
    await svc.stop();
    expect(lines).toEqual(['ledger: ready']);
    expect(svc.stats().restarts).toBe(0);
  });

  it('keeps going when the log, the client\'s close or a start callback throws', async () => {
    const c = new FakeClient();
    c.close = vi.fn(() => {
      throw new Error('close threw');
    }) as unknown as LedgerClientLike['close'];
    starts.push(c);
    make({
      log: () => {
        throw new Error('log threw');
      },
    }).begin();
    svc.record(fillOf('a'));
    await settle();
    c.answer('conflict');
    await settle();
    expect(svc.stats().conflicts).toBe(1);
    await expect(svc.stop()).resolves.toBeUndefined();
  });
});

describe('LedgerService: record calls (step 6b)', () => {
  const recordOf = (): LedgerRecordInput =>
    ({ kind: 'deposit', timeMs: 5, amountCents: 1234, key: 'synthetic-key', subaccount: 0 }) as unknown as LedgerRecordInput;

  const orderOf = (): OrderCommitInput => ({
    orderKey: '11111111-2222-4333-8444-555555555555',
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker: 'KXTEST-1',
    eventTicker: 'KXTEST',
    bookSide: 'bid',
    yesPrice: 4200,
    count: 300,
    immediateClose: false,
    maxCost: 1_260_000,
    maxFee: 20_000,
    localDate: '2026-11-18',
    atMs: 1_700_000_000_000,
  });
  const stepOf = (): OrderStepInput => ({ orderKey: '11111111-2222-4333-8444-555555555555', kind: 'accepted', atMs: 1_700_000_001_000, orderId: 'ord-1' });

  const NOT_READY = 'the ledger is not ready';
  type Call = (s: LedgerService) => Promise<unknown>;
  const calls: Array<[string, Call]> = [
    ['addRecord', (s) => s.addRecord(recordOf())],
    ['latestRecordTimeMs', (s) => s.latestRecordTimeMs('deposit', 2)],
    ['fillSubaccounts', (s) => s.fillSubaccounts()],
    ['getRecordVersions', (s) => s.getRecordVersions('deposit', 'k')],
    ['fillsSince', (s) => s.fillsSince(5)],
    ['marketFills', (s) => s.marketFills('KXTEST', 5, 10, 0)],
    ['exportSource', (s) => s.exportSource()],
    ['backfillTickers', (s) => s.backfillTickers()],
    ['getFill', (s) => s.getFill('t1')],
    ['earliestHeldMs', (s) => s.earliestHeldMs()],
    ['fillMarkMs', (s) => s.fillMarkMs()],
    ['setFillMarkMs', (s) => s.setFillMarkMs(1_700_000_000_000)],
    ['backUpDaily', (s) => s.backUpDaily(1_700_000_000_000)],
    ['commitOrder', (s) => s.commitOrder(orderOf())],
    ['addOrderStep', (s) => s.addOrderStep(stepOf())],
    ['dayCost', (s) => s.dayCost('2026-11-18', 3)],
    ['latestLocalDate', (s) => s.latestLocalDate()],
    ['openOrders', (s) => s.openOrders()],
    ['endedOrdersSince', (s) => s.endedOrdersSince(1_700_000_000_000, 100)],
    ['getOrder', (s) => s.getOrder('k1')],
    ['orderSteps', (s) => s.orderSteps('k1')],
    ['orderKeyFor', (s) => s.orderKeyFor('o1')],
    ['addAudit', (s) => s.addAudit({ atMs: 1, source: 'main', kind: 'lock', outcome: 'locked' })],
    ['auditRows', (s) => s.auditRows()],
    ['auditCount', (s) => s.auditCount()],
  ];

  it('addRecord passes a copy of its input and resolves with the answer', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const input = recordOf();
    const p = svc.addRecord(input);
    await settle();
    expect(c.others).toHaveLength(1);
    expect(c.others[0]!.method).toBe('addRecord');
    expect(c.others[0]!.args).toHaveLength(1);
    expect(c.others[0]!.args[0]).toEqual(input);
    expect(c.others[0]!.args[0]).not.toBe(input);
    c.others[0]!.resolve('changed');
    await expect(p).resolves.toBe('changed');
  });

  it('addRecord sends a copy: a later change to the input does not reach the call', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const input = recordOf();
    void svc.addRecord(input).catch(() => undefined);
    (input as unknown as { key: string }).key = 'changed';
    expect((c.others[0]!.args[0] as unknown as { key: string }).key).toBe('synthetic-key');
  });

  it('latestRecordTimeMs passes the kind and the subaccount when given, and resolves with the answer', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.latestRecordTimeMs('settlement', 3);
    expect(c.others[0]!.method).toBe('latestRecordTimeMs');
    expect(c.others[0]!.args).toEqual(['settlement', 3]);
    c.others[0]!.resolve(777);
    await expect(p).resolves.toBe(777);
  });

  it('latestRecordTimeMs passes the kind alone when no subaccount is given, and can resolve with undefined', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.latestRecordTimeMs('credit');
    expect(c.others[0]!.method).toBe('latestRecordTimeMs');
    expect(c.others[0]!.args).toEqual(['credit']);
    expect(c.others[0]!.args).toHaveLength(1);
    c.others[0]!.resolve(undefined);
    await expect(p).resolves.toBeUndefined();
  });

  it('latestRecordTimeMs passes subaccount 0 (it is given)', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    void svc.latestRecordTimeMs('deposit', 0);
    expect(c.others[0]!.args).toEqual(['deposit', 0]);
  });

  it('fillSubaccounts passes no arguments and resolves with the answer', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.fillSubaccounts();
    expect(c.others[0]!.method).toBe('fillSubaccounts');
    expect(c.others[0]!.args).toEqual([]);
    c.others[0]!.resolve([0, 2]);
    await expect(p).resolves.toEqual([0, 2]);
  });

  it('getRecordVersions passes the kind and the key and resolves with the answer', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.getRecordVersions('year-end', '2026|0|KXTEST');
    expect(c.others[0]!.method).toBe('getRecordVersions');
    expect(c.others[0]!.args).toEqual(['year-end', '2026|0|KXTEST']);
    const versions = [{ kind: 'year-end', key: '2026|0|KXTEST', environment: 'production', receivedAtMs: 1, raw: '{}' }];
    c.others[0]!.resolve(versions);
    await expect(p).resolves.toEqual(versions);
  });

  it('fillsSince passes the time and resolves with the answer', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.fillsSince(1234);
    expect(c.others[0]!.method).toBe('fillsSince');
    expect(c.others[0]!.args).toEqual([1234]);
    const briefs = [{ tradeId: 't', ticker: 'KXTEST', subaccount: 0, tsMs: 2000 }];
    c.others[0]!.resolve(briefs);
    await expect(p).resolves.toEqual(briefs);
  });

  it('marketFills passes the ticker, the time and the limit and resolves with the answer', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.marketFills('KXTEST', 1234, 2000, 7);
    expect(c.others[0]!.method).toBe('marketFills');
    expect(c.others[0]!.args).toEqual(['KXTEST', 1234, 2000, 7]);
    c.others[0]!.resolve([]);
    await expect(p).resolves.toEqual([]);
  });

  it('getFill passes the trade ID alone and resolves with the answer, undefined included', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.getFill('trade-9');
    const q = svc.getFill('nobody');
    expect(c.others[0]!.method).toBe('getFill');
    expect(c.others[0]!.args).toEqual(['trade-9']);
    expect(c.others[1]!.args).toEqual(['nobody']);
    const stored = { fill: { tradeId: 'trade-9' }, source: 'rest', environment: 'production', receivedAtMs: 1, raw: '{}' };
    c.others[0]!.resolve(stored);
    c.others[1]!.resolve(undefined);
    await expect(p).resolves.toEqual(stored);
    await expect(q).resolves.toBeUndefined();
  });

  it('getFill passes the client\'s error as it is, and leaves the fill queue alone', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.getFill('t');
    c.others[0]!.reject(new Error('a fill could not be read'));
    await expect(p).rejects.toThrow('a fill could not be read');
    expect(svc.pending()).toBe(0);
    expect(svc.stats().rejected).toBe(0);
  });

  it('earliestHeldMs passes no arguments and resolves with the answer, undefined included', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.earliestHeldMs();
    const q = svc.earliestHeldMs();
    expect(c.others[0]!.method).toBe('earliestHeldMs');
    expect(c.others[0]!.args).toEqual([]);
    c.others[0]!.resolve(1_700_000_000_000);
    c.others[1]!.resolve(undefined);
    await expect(p).resolves.toBe(1_700_000_000_000);
    await expect(q).resolves.toBeUndefined();
  });

  it('earliestHeldMs passes the client\'s error as it is, and leaves the fill queue alone', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.earliestHeldMs();
    c.others[0]!.reject(new Error('the ledger did not answer'));
    await expect(p).rejects.toThrow('the ledger did not answer');
    expect(svc.pending()).toBe(0);
    expect(svc.stats().rejected).toBe(0);
  });

  it('fillMarkMs passes no arguments and resolves with the answer, undefined included', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.fillMarkMs();
    const q = svc.fillMarkMs();
    expect(c.others[0]!.method).toBe('fillMarkMs');
    expect(c.others[0]!.args).toEqual([]);
    c.others[0]!.resolve(1_700_000_000_000);
    c.others[1]!.resolve(undefined);
    await expect(p).resolves.toBe(1_700_000_000_000);
    await expect(q).resolves.toBeUndefined();
  });

  it('setFillMarkMs passes the time alone and resolves when the ledger answers', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.setFillMarkMs(1_700_000_005_000);
    expect(c.others[0]!.method).toBe('setFillMarkMs');
    expect(c.others[0]!.args).toEqual([1_700_000_005_000]);
    c.others[0]!.resolve(undefined);
    await expect(p).resolves.toBeUndefined();
  });

  it('fillMarkMs and setFillMarkMs pass the client\'s error as it is, and leave the fill queue alone', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p1 = svc.fillMarkMs();
    const p2 = svc.setFillMarkMs(5);
    c.others[0]!.reject(new Error('the ledger did not answer'));
    c.others[1]!.reject(new Error('a request could not be read'));
    await expect(p1).rejects.toThrow('the ledger did not answer');
    await expect(p2).rejects.toThrow('a request could not be read');
    expect(svc.pending()).toBe(0);
    expect(svc.stats().rejected).toBe(0);
  });

  it('getRecordVersions and fillsSince pass the client\'s error as it is, and leave the fill queue alone', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p1 = svc.getRecordVersions('credit', 'k');
    const p2 = svc.fillsSince(1);
    c.others[0]!.reject(new Error('a request could not be read'));
    c.others[1]!.reject(new Error('the ledger did not answer'));
    await expect(p1).rejects.toThrow('a request could not be read');
    await expect(p2).rejects.toThrow('the ledger did not answer');
    expect(svc.pending()).toBe(0);
    expect(svc.stats().rejected).toBe(0);
  });

  it.each(calls)('%s rejects "the ledger is not ready" before begin', async (_n, run) => {
    make();
    await expect(run(svc)).rejects.toThrow(NOT_READY);
  });

  it.each(calls)('%s rejects "the ledger is not ready" while the client starts', async (_n, run) => {
    make({ startClient: () => new Promise<LedgerClientLike>(() => undefined) }).begin();
    await settle();
    await expect(run(svc)).rejects.toThrow(NOT_READY);
  });

  it.each(calls)('%s rejects "the ledger is not ready" after stop', async (_n, run) => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    await svc.stop();
    await expect(run(svc)).rejects.toThrow(NOT_READY);
    expect(c.others).toEqual([]);
  });

  it.each(calls)('%s rejects "the ledger is not ready" while the client is dead, and calls nothing', async (_n, run) => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    c.alive = false;
    await expect(run(svc)).rejects.toThrow(NOT_READY);
    expect(c.others).toEqual([]);
  });

  it.each(calls)('%s rejects "the ledger is not ready" while the worker is restarting', async (_n, run) => {
    const c1 = new FakeClient();
    starts.push(c1, new FakeClient());
    make().begin();
    await settle();
    c1.exit();
    await settle();
    await expect(run(svc)).rejects.toThrow(NOT_READY);
    expect(c1.others).toEqual([]);
  });

  it.each(calls)('%s passes the client\'s error through unchanged', async (_n, run) => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = run(svc);
    const err = new Error('the ledger could not write');
    c.others[0]!.reject(err);
    await expect(p).rejects.toBe(err);
  });

  it.each(calls)('%s rejects when the client\'s call throws at once', async (_n, run) => {
    const c = new FakeClient();
    c.call = vi.fn(() => {
      throw new Error('the ledger is unavailable');
    }) as unknown as LedgerClientLike['call'];
    starts.push(c);
    make().begin();
    await settle();
    await expect(run(svc)).rejects.toThrow('the ledger is unavailable');
  });

  it.each(calls)('%s leaves the fill queue, its counters and the restart logic alone, even when it fails', async (_n, run) => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    const before = svc.stats();
    expect(c1.sent).toEqual(['a']);
    const ok = run(svc);
    const bad = run(svc);
    await settle();
    expect(c1.sent).toEqual(['a']);
    expect(svc.pending()).toBe(2);
    c1.others[0]!.resolve(undefined);
    c1.others[1]!.reject(new Error('the ledger is unavailable')); // a worker-gone message must not restart the worker from here
    await ok;
    await expect(bad).rejects.toThrow('the ledger is unavailable');
    await settle(10_000);
    expect(svc.stats()).toEqual(before);
    expect(svc.pending()).toBe(2);
    expect(c1.sent).toEqual(['a']);
    expect(startCalls).toBe(1);
    expect(c1.closed).toBe(0);
    expect(svc.isReady()).toBe(true);
    c1.answer();
    await settle();
    expect(c1.sent).toEqual(['a', 'b']);
    c1.answer();
    await settle();
    expect(svc.pending()).toBe(0);
    expect(svc.stats()).toMatchObject({ added: 2, restarts: 0, rejected: 0 });
    expect(lines).toEqual(['ledger: ready', 'ledger: a fill recorded', 'ledger: a fill recorded']);
  });

  it.each(calls)('%s refuses with an Error whose message is exactly "the ledger is not ready"', async (_n, run) => {
    make();
    let caught: unknown;
    await run(svc).catch((e: unknown) => {
      caught = e;
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(NOT_READY);
  });

  it.each(calls)('%s is refused while the service is stopping, with the client still up and a fill in flight, and calls nothing', async (_n, run) => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    const stopped = svc.stop(3000);
    await settle();
    expect(c.alive).toBe(true);
    expect(c.closed).toBe(0);
    await expect(run(svc)).rejects.toThrow(NOT_READY);
    expect(c.others).toEqual([]);
    c.answer();
    await settle();
    await stopped;
  });

  it.each(calls)('%s never takes the place of the fill in flight: a fill recorded after it is still sent', async (_n, run) => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    void run(svc).catch(() => undefined);
    svc.record(fillOf('a'));
    await settle();
    expect(c.sent).toEqual(['a']);
    c.answer();
    await settle();
    expect(svc.pending()).toBe(0);
  });
});

describe('LedgerService: the daily backup (step 6c)', () => {
  const NOW = 1_700_000_123_456;
  const NOT_READY = 'the ledger is not ready';

  it.each(['made', 'not-due'] as const)('backUpDaily sends exactly its time with the method name and resolves with "%s"', async (answer) => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.backUpDaily(NOW);
    expect(c.call).toHaveBeenCalledTimes(1);
    expect(c.call).toHaveBeenCalledWith('backUpDaily', NOW);
    expect(c.others).toHaveLength(1);
    expect(c.others[0]!.method).toBe('backUpDaily');
    expect(c.others[0]!.args).toEqual([NOW]);
    expect(c.others[0]!.args).toHaveLength(1);
    c.others[0]!.resolve(answer);
    await expect(p).resolves.toBe(answer);
  });

  it('backUpDaily passes a time of 0 as it is', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    void svc.backUpDaily(0).catch(() => undefined);
    expect(c.others[0]!.args).toEqual([0]);
  });

  it('backUpDaily is refused before begin, after stop and with a dead client, without calling the client', async () => {
    make();
    await expect(svc.backUpDaily(NOW)).rejects.toThrow(NOT_READY);

    const c = new FakeClient();
    starts.push(c);
    svc.begin();
    await settle();
    c.alive = false;
    await expect(svc.backUpDaily(NOW)).rejects.toThrow(NOT_READY);
    expect(c.call).not.toHaveBeenCalled();
    c.alive = true;
    await svc.stop();
    await expect(svc.backUpDaily(NOW)).rejects.toThrow(NOT_READY);
    expect(c.call).not.toHaveBeenCalled();
  });

  it.each(['the ledger file could not be backed up', 'the ledger could not write', 'the ledger is unavailable', 'the ledger did not answer', 'a request could not be read'])(
    'backUpDaily passes the client\'s rejection "%s" through as it is, the same error',
    async (message) => {
      const c = new FakeClient();
      starts.push(c);
      make().begin();
      await settle();
      const p = svc.backUpDaily(NOW);
      const err = new Error(message);
      c.others[0]!.reject(err);
      await expect(p).rejects.toBe(err);
    },
  );

  it.each(['the ledger could not write', 'the ledger is unavailable'])(
    'a backup rejected with "%s" leaves the counters, the queue and the restart logic alone',
    async (message) => {
      const c = new FakeClient();
      starts.push(c, new FakeClient());
      make().begin();
      svc.record(fillOf('a'));
      await settle();
      const before = svc.stats();
      const p = svc.backUpDaily(NOW);
      c.others[0]!.reject(new Error(message));
      await expect(p).rejects.toThrow(message);
      await settle(10_000);
      expect(svc.stats()).toEqual(before);
      expect(svc.pending()).toBe(1);
      expect(startCalls).toBe(1);
      expect(c.closed).toBe(0);
      expect(svc.isReady()).toBe(true);
      expect(lines).toEqual(['ledger: ready']);
      expect(c.sent).toEqual(['a']);
    },
  );

  it('a backup answered "made" or "not-due" changes no counter and sends nothing from the queue', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    const before = svc.stats();
    const p = svc.backUpDaily(NOW);
    c.others[0]!.resolve('made');
    await expect(p).resolves.toBe('made');
    await settle();
    expect(svc.stats()).toEqual(before);
    expect(svc.pending()).toBe(2);
    expect(c.sent).toEqual(['a']);
  });

  it('fills recorded while a backup is outstanding are still sent, in order, and the backup answers when it does', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    svc.record(fillOf('a'));
    const p = svc.backUpDaily(NOW);
    svc.record(fillOf('b'));
    svc.record(fillOf('c'));
    await settle();
    expect(c.sent).toEqual(['a']);
    c.answer();
    await settle();
    expect(c.sent).toEqual(['a', 'b']);
    let backedUp = false;
    void p.then(() => (backedUp = true));
    await settle();
    expect(backedUp).toBe(false); // the service does not answer for the client
    c.answer();
    await settle();
    expect(c.sent).toEqual(['a', 'b', 'c']);
    c.others[0]!.resolve('made');
    await expect(p).resolves.toBe('made');
    c.answer();
    await settle();
    expect(svc.pending()).toBe(0);
    expect(svc.stats()).toMatchObject({ added: 3, restarts: 0, rejected: 0 });
  });
});

describe('LedgerService: the committed orders (step 7a)', () => {
  const orderOf = (): OrderCommitInput => ({
    orderKey: '11111111-2222-4333-8444-555555555555',
    source: 'improvedbroccoli',
    subaccount: 2,
    ticker: 'KXTEST-1',
    eventTicker: 'KXTEST',
    bookSide: 'ask',
    yesPrice: 4200,
    count: 300,
    immediateClose: true,
    maxCost: 1_260_000,
    maxFee: 20_000,
    localDate: '2026-11-18',
    atMs: 1_700_000_000_000,
  });
  const stepOf = (): OrderStepInput => ({ orderKey: '11111111-2222-4333-8444-555555555555', kind: 'refused', atMs: 1_700_000_001_000, code: 'insufficient_balance' });
  const NOT_READY = 'the ledger is not ready';

  async function ready(): Promise<FakeClient> {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    return c;
  }

  it('commitOrder sends exactly its method and a copy of the input, and resolves with the answer', async () => {
    const c = await ready();
    const input = orderOf();
    const p = svc.commitOrder(input);
    expect(c.call).toHaveBeenCalledTimes(1);
    expect(c.others).toHaveLength(1);
    expect(c.others[0]!.method).toBe('commitOrder');
    expect(c.others[0]!.args).toHaveLength(1);
    expect(c.others[0]!.args[0]).toEqual(orderOf());
    expect(c.others[0]!.args[0]).not.toBe(input);
    c.others[0]!.resolve('repeat');
    await expect(p).resolves.toBe('repeat');
  });

  it('commitOrder sends a copy: a later change to the input does not reach the call', async () => {
    const c = await ready();
    const input = orderOf();
    void svc.commitOrder(input).catch(() => undefined);
    input.orderKey = 'changed';
    input.count = 1;
    expect(c.others[0]!.args[0]).toEqual(orderOf());
  });

  it('addOrderStep sends exactly its method and a copy of the input, and resolves with the answer', async () => {
    const c = await ready();
    const input = stepOf();
    const p = svc.addOrderStep(input);
    expect(c.call).toHaveBeenCalledTimes(1);
    expect(c.others).toHaveLength(1);
    expect(c.others[0]!.method).toBe('addOrderStep');
    expect(c.others[0]!.args).toHaveLength(1);
    expect(c.others[0]!.args[0]).toEqual(stepOf());
    expect(c.others[0]!.args[0]).not.toBe(input);
    c.others[0]!.resolve('not-committed');
    await expect(p).resolves.toBe('not-committed');
  });

  it('addOrderStep sends a copy: a later change to the input does not reach the call', async () => {
    const c = await ready();
    const input = stepOf();
    void svc.addOrderStep(input).catch(() => undefined);
    input.kind = 'executed';
    input.code = 'changed';
    expect(c.others[0]!.args[0]).toEqual(stepOf());
  });

  const auditOf = (): AuditInput => ({ atMs: 1_700_000_000_000, source: 'core', kind: 'cancel', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'canceled' });

  it('addAudit sends exactly its method and a copy of the input, and resolves with the answer', async () => {
    const c = await ready();
    const input = auditOf();
    const p = svc.addAudit(input);
    expect(c.others).toHaveLength(1);
    expect(c.others[0]!.method).toBe('addAudit');
    expect(c.others[0]!.args).toHaveLength(1);
    expect(c.others[0]!.args[0]).toEqual(auditOf());
    expect(c.others[0]!.args[0]).not.toBe(input);
    input.outcome = 'changed';
    expect(c.others[0]!.args[0]).toEqual(auditOf());
    c.others[0]!.resolve('added');
    await expect(p).resolves.toBe('added');
  });

  it('addAudit rejects a row that cannot be cloned with "the ledger could not be asked" and makes no call', async () => {
    const c = await ready();
    const bad = { ...auditOf(), detail: () => 1 } as unknown as AuditInput;
    await expect(svc.addAudit(bad)).rejects.toThrow(new Error('the ledger could not be asked'));
    expect(c.others).toHaveLength(0);
    expect(svc.pending()).toBe(0);
    const p = svc.addAudit(auditOf());
    expect(c.others).toHaveLength(1);
    c.others[0]!.resolve('added');
    await expect(p).resolves.toBe('added');
  });

  it('auditRows sends only the arguments given, and auditCount none, and both resolve with the answer as it is', async () => {
    const c = await ready();
    const all = svc.auditRows();
    const after = svc.auditRows(5);
    const page = svc.auditRows(5, 20);
    const n = svc.auditCount();
    // A limit without the after ID keeps its place: the store reads the first argument as the after ID.
    const limitOnly = svc.auditRows(undefined, 20);
    expect(c.others.map((o) => [o.method, o.args])).toEqual([
      ['auditRows', []],
      ['auditRows', [5]],
      ['auditRows', [5, 20]],
      ['auditCount', []],
      ['auditRows', [undefined, 20]],
    ]);
    const rows = [{ id: 1, ...auditOf(), receivedAtMs: 2 }];
    c.others[0]!.resolve(rows);
    c.others[1]!.resolve([]);
    c.others[2]!.resolve([]);
    c.others[3]!.resolve(0);
    c.others[4]!.resolve([]);
    await expect(limitOnly).resolves.toEqual([]);
    await expect(all).resolves.toBe(rows);
    await expect(after).resolves.toEqual([]);
    await expect(page).resolves.toEqual([]);
    await expect(n).resolves.toBe(0);
  });

  it.each(['an audit row could not be read', 'the ledger could not write', 'the ledger did not answer'])(
    'the audit calls pass the client\'s rejection "%s" through as the same error, and are refused when the service is not ready',
    async (message) => {
      const c = await ready();
      const e = new Error(message);
      const p = svc.addAudit(auditOf());
      c.others[0]!.reject(e);
      await expect(p).rejects.toBe(e);
      expect(svc.pending()).toBe(0);
      expect(svc.stats()).toMatchObject({ restarts: 0, rejected: 0 });
      c.alive = false;
      await expect(svc.addAudit(auditOf())).rejects.toThrow(NOT_READY);
      await expect(svc.auditRows()).rejects.toThrow(NOT_READY);
      await expect(svc.auditCount()).rejects.toThrow(NOT_READY);
      expect(c.others).toHaveLength(1);
    },
  );

  it.each(['committed', 'repeat'] as const)('commitOrder resolves with "%s" as it is', async (answer) => {
    const c = await ready();
    const p = svc.commitOrder(orderOf());
    c.others[0]!.resolve(answer);
    await expect(p).resolves.toBe(answer);
  });

  it.each(['added', 'repeat', 'not-committed'] as const)('addOrderStep resolves with "%s" as it is', async (answer) => {
    const c = await ready();
    const p = svc.addOrderStep(stepOf());
    c.others[0]!.resolve(answer);
    await expect(p).resolves.toBe(answer);
  });

  it('dayCost sends the local date and the subaccount, in that order, and resolves with the answer, a 0 included', async () => {
    const c = await ready();
    const p = svc.dayCost('2026-11-18', 3);
    const p0 = svc.dayCost('2026-11-19', 0);
    expect(c.others.map((o) => [o.method, o.args])).toEqual([
      ['dayCost', ['2026-11-18', 3]],
      ['dayCost', ['2026-11-19', 0]],
    ]);
    c.others[0]!.resolve(1_280_000);
    c.others[1]!.resolve(0);
    await expect(p).resolves.toBe(1_280_000);
    await expect(p0).resolves.toBe(0);
  });

  it('latestLocalDate sends no arguments and resolves with the date or undefined', async () => {
    const c = await ready();
    const p = svc.latestLocalDate();
    const none = svc.latestLocalDate();
    expect(c.others.map((o) => [o.method, o.args])).toEqual([
      ['latestLocalDate', []],
      ['latestLocalDate', []],
    ]);
    c.others[0]!.resolve('2026-11-18');
    c.others[1]!.resolve(undefined);
    await expect(p).resolves.toBe('2026-11-18');
    await expect(none).resolves.toBeUndefined();
  });

  it('openOrders sends no arguments and resolves with the answer as it is', async () => {
    const c = await ready();
    const p = svc.openOrders();
    expect(c.others[0]!.method).toBe('openOrders');
    expect(c.others[0]!.args).toEqual([]);
    const orders = [
      { orderKey: 'k1', state: 'committed' },
      { orderKey: 'k2', state: 'unknown' },
    ];
    c.others[0]!.resolve(orders);
    await expect(p).resolves.toBe(orders);
  });

  it('endedOrdersSince sends the time and the limit, in that order, and resolves with the answer as it is', async () => {
    const c = await ready();
    const p = svc.endedOrdersSince(1_700_000_000_000, 100);
    expect(c.others[0]!.method).toBe('endedOrdersSince');
    expect(c.others[0]!.args).toEqual([1_700_000_000_000, 100]);
    const ended = [{ order: { orderKey: 'k1', state: 'canceled' }, cancelAsked: true }];
    c.others[0]!.resolve(ended);
    await expect(p).resolves.toBe(ended);
  });

  it('getOrder sends the order key alone and resolves with the order or undefined', async () => {
    const c = await ready();
    const p = svc.getOrder('kalshi:abc');
    const none = svc.getOrder('missing');
    expect(c.others.map((o) => [o.method, o.args])).toEqual([
      ['getOrder', ['kalshi:abc']],
      ['getOrder', ['missing']],
    ]);
    const order = { orderKey: 'kalshi:abc', state: 'accepted' };
    c.others[0]!.resolve(order);
    c.others[1]!.resolve(undefined);
    await expect(p).resolves.toBe(order);
    await expect(none).resolves.toBeUndefined();
  });

  it('orderSteps sends the order key alone and resolves with the rows as they are', async () => {
    const c = await ready();
    const p = svc.orderSteps('k1');
    expect(c.others[0]!.method).toBe('orderSteps');
    expect(c.others[0]!.args).toEqual(['k1']);
    const rows = [
      { kind: 'committed', atMs: 1 },
      { kind: 'accepted', atMs: 2, orderId: 'o' },
    ];
    c.others[0]!.resolve(rows);
    await expect(p).resolves.toBe(rows);
  });

  it('orderKeyFor sends the order ID alone and resolves with the key or undefined', async () => {
    const c = await ready();
    const p = svc.orderKeyFor('o1');
    const none = svc.orderKeyFor('missing');
    expect(c.others.map((o) => [o.method, o.args])).toEqual([
      ['orderKeyFor', ['o1']],
      ['orderKeyFor', ['missing']],
    ]);
    c.others[0]!.resolve('k1');
    c.others[1]!.resolve(undefined);
    await expect(p).resolves.toBe('k1');
    await expect(none).resolves.toBeUndefined();
  });

  it.each(['an order could not be read', 'the order key is taken by another order', 'the ledger could not write', 'the ledger did not answer'])(
    'commitOrder and addOrderStep pass the client\'s rejection "%s" through as the same error',
    async (message) => {
      const c = await ready();
      const e1 = new Error(message);
      const e2 = new Error(message);
      const p1 = svc.commitOrder(orderOf());
      const p2 = svc.addOrderStep(stepOf());
      c.others[0]!.reject(e1);
      c.others[1]!.reject(e2);
      await expect(p1).rejects.toBe(e1);
      await expect(p2).rejects.toBe(e2);
      expect(svc.pending()).toBe(0);
      expect(svc.stats()).toMatchObject({ restarts: 0, rejected: 0 });
    },
  );

  it('the read calls pass the client\'s rejection through as the same error', async () => {
    const c = await ready();
    const errs = [
      new Error('an order could not be read'),
      new Error('the ledger could not write'),
      new Error('a request could not be read'),
      new Error('the ledger did not answer'),
      new Error('x'),
      new Error('the ledger could not write'),
    ];
    const ps = [svc.dayCost('2026-11-18', 3), svc.latestLocalDate(), svc.openOrders(), svc.getOrder('k'), svc.orderSteps('k'), svc.orderKeyFor('o')];
    errs.forEach((e, i) => c.others[i]!.reject(e));
    for (const [i, p] of ps.entries()) await expect(p).rejects.toBe(errs[i]);
  });

  it('a commit or a step is refused before begin, with a dead client and after stop, and never reaches the client', async () => {
    make();
    await expect(svc.commitOrder(orderOf())).rejects.toThrow(NOT_READY);
    await expect(svc.addOrderStep(stepOf())).rejects.toThrow(NOT_READY);
    const c = new FakeClient();
    starts.push(c);
    svc.begin();
    await settle();
    c.alive = false;
    await expect(svc.commitOrder(orderOf())).rejects.toThrow(NOT_READY);
    c.alive = true;
    await svc.stop();
    await expect(svc.addOrderStep(stepOf())).rejects.toThrow(NOT_READY);
    expect(c.call).not.toHaveBeenCalled();
  });

  it('the order calls leave the fill queue, the counters and the restart logic alone', async () => {
    const c = await ready();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    const before = svc.stats();
    const ps = [
      svc.commitOrder(orderOf()),
      svc.addOrderStep(stepOf()),
      svc.dayCost('2026-11-18', 3),
      svc.latestLocalDate(),
      svc.openOrders(),
      svc.getOrder('k'),
      svc.orderSteps('k'),
      svc.orderKeyFor('o'),
    ];
    await settle();
    expect(c.others).toHaveLength(8);
    expect(c.sent).toEqual(['a']);
    c.others.forEach((o) => o.resolve(undefined));
    await Promise.all(ps);
    await settle(10_000);
    expect(svc.stats()).toEqual(before);
    expect(svc.pending()).toBe(2);
    expect(startCalls).toBe(1);
    expect(c.closed).toBe(0);
    expect(c.sent).toEqual(['a']);
    c.answer();
    await settle();
    expect(c.sent).toEqual(['a', 'b']);
    c.answer();
    await settle();
    expect(svc.pending()).toBe(0);
    expect(svc.stats()).toMatchObject({ added: 2, restarts: 0, rejected: 0 });
    expect(lines).toEqual(['ledger: ready', 'ledger: a fill recorded', 'ledger: a fill recorded']);
  });
});

describe('LedgerService: edges (mutation gaps)', () => {
  it('a late answer of a worker that went away is ignored once the new worker has the head in flight', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    svc.record(fillOf('b'));
    await settle();
    const stale = c1.calls[0]!;
    c1.exit();
    await settle(1000);
    expect(c2.sent).toEqual(['a']);
    stale.resolve('added'); // not the call in flight any more
    await settle();
    expect(svc.pending()).toBe(2);
    expect(svc.stats().added).toBe(0);
    expect(c2.sent).toEqual(['a']);
    c2.answer();
    await settle();
    expect(c2.sent).toEqual(['a', 'b']);
    expect(svc.pending()).toBe(1);
    expect(svc.stats().added).toBe(1);
  });

  it('the wait does not start over at a start with a fill waiting: a crash loop keeps backing off', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    const c3 = new FakeClient();
    starts.push(c1, c2, c3);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.fail('the ledger is unavailable'); // wait 1 s, the next is 2 s
    await settle(1000);
    expect(startCalls).toBe(2);
    expect(c2.sent).toEqual(['a']);
    c2.exit(); // dies with the fill still unanswered: the wait is 2 s
    await settle(1999);
    expect(startCalls).toBe(2);
    await settle(1);
    expect(startCalls).toBe(3);
  });

  it('the default cap on the wait is a minute', async () => {
    make().begin();
    await settle();
    expect(startCalls).toBe(1);
    for (const w of [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
      const before = startCalls;
      await settle(w - 1);
      expect(startCalls).toBe(before);
      await settle(1);
      expect(startCalls).toBe(before + 1);
    }
  });

  it.each([
    'the ledger was given no file or environment',
    'the ledger file belongs to the other environment',
    'the ledger file is newer than this improvedbroccoli',
    'the ledger file could not be opened',
    'the ledger worker stopped',
    'the ledger did not start in time',
  ])('puts the start failure reason "%s" in the log as it is', async (reason) => {
    starts.push(new Error(reason));
    make().begin();
    await settle();
    expect(lines).toEqual([`ledger: could not start (${reason}); trying again`]);
  });

  it('says a failed start again when the clock was set back', async () => {
    starts.push(new Error('the ledger worker stopped'), new Error('the ledger worker stopped'));
    make().begin();
    await settle();
    expect(lines).toHaveLength(1);
    clock -= 10_000;
    await settle(1000);
    expect(startCalls).toBe(2);
    expect(lines).toHaveLength(2);
  });

  it('says the write failure again when the clock was set back', async () => {
    const c1 = new FakeClient();
    const c2 = new FakeClient();
    starts.push(c1, c2, new FakeClient());
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    const said = () => lines.filter((l) => l === 'ledger: a fill could not be written yet; trying again').length;
    c1.fail('the ledger could not write');
    await settle(1000);
    expect(said()).toBe(1);
    clock -= 10_000;
    c2.fail('the ledger could not write');
    await settle();
    expect(said()).toBe(2);
  });

  it('a client whose onExit throws is a failed start, closed, and started again', async () => {
    const bad = new FakeClient();
    bad.onExit = () => {
      throw new Error('onExit threw');
    };
    const c = new FakeClient();
    starts.push(bad, c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    expect(lines).toEqual(['ledger: could not start (the ledger worker stopped); trying again']);
    expect(svc.isReady()).toBe(false);
    expect(bad.closed).toBe(1);
    expect(bad.sent).toEqual([]);
    await settle(1000);
    expect(c.sent).toEqual(['a']);
  });

  it('the restart still comes when the lost worker\'s close throws', async () => {
    const c1 = new FakeClient();
    c1.close = vi.fn(() => {
      throw new Error('close threw');
    }) as unknown as LedgerClientLike['close'];
    const c2 = new FakeClient();
    starts.push(c1, c2);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    c1.exit();
    await settle(1000);
    expect(c1.close).toHaveBeenCalledTimes(1);
    expect(startCalls).toBe(2);
    expect(c2.sent).toEqual(['a']);
  });

  it('isReady is false when the check of the client throws', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    await settle();
    expect(svc.isReady()).toBe(true);
    Object.defineProperty(c, 'alive', {
      configurable: true,
      get() {
        throw new Error('alive threw');
      },
    });
    expect(svc.isReady()).toBe(false);
  });

  it('begin while the stop is draining starts nothing', async () => {
    make();
    svc.record(fillOf('a')); // the queue is not empty, so the stop waits for the drain
    const p = svc.stop(3000);
    svc.begin();
    await settle();
    expect(startCalls).toBe(0);
    expect(lines).toEqual([]);
    await settle(2000);
    await p;
    expect(startCalls).toBe(0);
  });

  it('stop with no bound given waits two seconds for the drain, then closes within the last second', async () => {
    const c = new FakeClient();
    starts.push(c);
    make().begin();
    svc.record(fillOf('a'));
    await settle();
    let done = false;
    const p = svc.stop().then(() => (done = true));
    await settle(1999);
    expect(c.closed).toBe(0);
    expect(lines).toEqual(['ledger: ready']);
    await settle(1);
    expect(lines.at(-1)).toBe('ledger: 1 fills not yet written at shutdown');
    expect(c.closed).toBe(1);
    await p;
    expect(done).toBe(true);
  });

  it('a close that rejects is taken as done at once, not after the bound', async () => {
    const c = new FakeClient();
    c.close = vi.fn(() => Promise.reject(new Error('close failed'))) as unknown as LedgerClientLike['close'];
    starts.push(c);
    make().begin();
    await settle();
    let done = false;
    const p = svc.stop().then(() => (done = true));
    await settle(); // no timer advanced
    expect(done).toBe(true);
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a close that throws is taken as done at once, and leaves no timer behind', async () => {
    const c = new FakeClient();
    c.close = vi.fn(() => {
      throw new Error('close threw');
    }) as unknown as LedgerClientLike['close'];
    starts.push(c);
    make().begin();
    await settle();
    const p = svc.stop();
    await settle();
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });
});
