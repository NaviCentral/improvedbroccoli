import { describe, expect, it } from 'vitest';
import { AUDIT_QUEUE_MAX, createAuditWriter } from './audit-writer';
import type { AuditAddResult, AuditInput } from './types';

// The audit writer against a fake ledger and a fake timer: everything here is synthetic.

const row = (n: number): AuditInput => ({ atMs: 1_700_000_000_000 + n, source: 'core', kind: 'lock', outcome: 'locked' });

interface Pending {
  input: AuditInput;
  resolve: () => void;
  reject: (e: unknown) => void;
}

function setup(opts: { ready?: boolean } = {}) {
  const pending: Pending[] = [];
  const sent: number[] = [];
  const lines: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  let ready = opts.ready ?? true;
  let clock = 0;
  const ledger = {
    isReady: () => ready,
    addAudit: (input: AuditInput) => {
      sent.push(input.atMs - 1_700_000_000_000);
      return new Promise<AuditAddResult>((resolve, reject) => pending.push({ input, resolve: () => resolve('added'), reject }));
    },
  };
  const writer = createAuditWriter({
    ledger,
    log: (l) => lines.push(l),
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  /** Fires the newest timer that is still live. */
  const fire = async () => {
    const t = [...timers].reverse().find((x) => !x.cleared)!;
    t.cleared = true;
    t.fn();
    await flush();
  };
  return {
    writer,
    pending,
    sent,
    lines,
    timers,
    flush,
    fire,
    setReady: (v: boolean) => (ready = v),
    advance: (ms: number) => (clock += ms),
    answer: async () => {
      pending.shift()!.resolve();
      await flush();
    },
    fail: async (e: unknown) => {
      pending.shift()!.reject(e);
      await flush();
    },
  };
}

describe('createAuditWriter', () => {
  it('writes the rows in the order they came, one at a time', async () => {
    const t = setup();
    t.writer.add(row(1));
    t.writer.add(row(2));
    t.writer.add(row(3));
    await t.flush();
    expect(t.sent).toEqual([1]);
    expect(t.writer.pending()).toBe(3);
    await t.answer();
    expect(t.sent).toEqual([1, 2]);
    await t.answer();
    expect(t.sent).toEqual([1, 2, 3]);
    expect(t.writer.pending()).toBe(1);
    await t.answer();
    expect(t.writer.pending()).toBe(0);
    expect(t.lines).toEqual([]);
  });

  it('hands the ledger a copy: a later change to the row does not reach the queue', async () => {
    const t = setup({ ready: false });
    const r = row(1);
    t.writer.add(r);
    r.outcome = 'changed';
    t.setReady(true);
    await t.fire();
    expect(t.pending[0]!.input.outcome).toBe('locked');
  });

  it('a ledger that is not ready is not asked; the row waits 1 s, then tries again, the rows behind it waiting', async () => {
    const t = setup({ ready: false });
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.flush();
    expect(t.sent).toEqual([]);
    expect(t.timers.map((x) => x.ms)).toEqual([1000]);
    t.setReady(true);
    await t.fire();
    expect(t.sent).toEqual([1]);
    await t.answer();
    expect(t.sent).toEqual([1, 2]);
    expect(t.lines).toEqual([]);
  });

  it('a failed write is tried again after a growing wait, 1 s doubling to 30 s, and the wait starts again after a success', async () => {
    const t = setup();
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.flush();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await t.fail(new Error('the ledger could not write'));
      waits.push(t.timers[t.timers.length - 1]!.ms);
      await t.fire();
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
    expect(t.sent).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
    await t.answer(); // row 1 written
    expect(t.sent[t.sent.length - 1]).toBe(2);
    await t.fail(new Error('the ledger is not ready'));
    expect(t.timers[t.timers.length - 1]!.ms).toBe(1000);
    expect(t.lines).toEqual([]);
  });

  it('a rejection that is not an Error, or a throw from addAudit, is a passing failure', async () => {
    const t = setup();
    t.writer.add(row(1));
    await t.flush();
    await t.fail('an audit row could not be read');
    expect(t.writer.pending()).toBe(1);
    expect(t.timers).toHaveLength(1);
    const throwing = createAuditWriter({
      ledger: {
        isReady: () => true,
        addAudit: () => {
          throw new Error('the ledger could not write');
        },
      },
      log: () => undefined,
      setTimer: (fn, ms) => ({ fn, ms }),
      clearTimer: () => undefined,
    });
    throwing.add(row(1));
    await t.flush();
    expect(throwing.pending()).toBe(1);
  });

  it.each(['an audit row could not be read', 'the ledger was asked something it does not do', 'the ledger could not be asked', 'the ledger could not post its answer'])(
    'a row refused for good ("%s") is dropped with a line, and the next row goes on',
    async (message) => {
      const t = setup();
      t.writer.add(row(1));
      t.writer.add(row(2));
      await t.flush();
      await t.fail(new Error(message));
      expect(t.lines).toEqual(['ledger: an audit row could not be recorded']);
      expect(t.timers).toHaveLength(0);
      expect(t.sent).toEqual([1, 2]);
      expect(t.writer.pending()).toBe(1);
      await t.answer();
      expect(t.writer.pending()).toBe(0);
    },
  );

  it('a message that merely contains a permanent one is a passing failure', async () => {
    const t = setup();
    t.writer.add(row(1));
    await t.flush();
    await t.fail(new Error('an audit row could not be read: C:\\data\\ledger.db'));
    expect(t.lines).toEqual([]);
    expect(t.writer.pending()).toBe(1);
    expect(t.timers).toHaveLength(1);
  });

  it('says the dropped-row line at most once a minute', async () => {
    const t = setup();
    for (let i = 1; i <= 3; i++) t.writer.add(row(i));
    await t.flush();
    await t.fail(new Error('an audit row could not be read'));
    await t.fail(new Error('an audit row could not be read'));
    expect(t.lines).toHaveLength(1);
    t.advance(60_000);
    await t.fail(new Error('an audit row could not be read'));
    expect(t.lines).toHaveLength(2);
  });

  it('past the cap the newest are dropped with a line (once a minute), and the rows held are kept in order', async () => {
    const t = setup({ ready: false });
    for (let i = 0; i < AUDIT_QUEUE_MAX + 5; i++) t.writer.add(row(i));
    expect(t.writer.pending()).toBe(AUDIT_QUEUE_MAX);
    expect(t.lines).toEqual(['ledger: audit rows are piling up; the newest are dropped']);
    t.setReady(true);
    await t.fire();
    expect(t.sent).toEqual([0]);
    await t.answer();
    expect(t.sent).toEqual([0, 1]);
    expect(t.writer.pending()).toBe(AUDIT_QUEUE_MAX - 1);
    t.writer.add(row(1)); // room again for one
    expect(t.writer.pending()).toBe(AUDIT_QUEUE_MAX);
    t.advance(60_000);
    t.writer.add(row(2)); // full again: dropped, and the line once more after a minute
    expect(t.writer.pending()).toBe(AUDIT_QUEUE_MAX);
    expect(t.lines).toHaveLength(2);
  });

  it('stop ends the writes: the timer is cleared, what is queued stays unwritten and counted, and an answer or a new row changes nothing', async () => {
    const t = setup();
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.flush();
    await t.fail(new Error('the ledger could not write'));
    const timer = t.timers[0]!;
    t.writer.stop();
    expect(timer.cleared).toBe(true);
    expect(t.writer.pending()).toBe(2);
    timer.fn();
    await t.flush();
    t.writer.add(row(3));
    await t.flush();
    expect(t.sent).toEqual([1]);
    expect(t.writer.pending()).toBe(2);
  });

  it('stop while a write is in flight: its answer is ignored and nothing more is sent', async () => {
    const t = setup();
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.flush();
    t.writer.stop();
    await t.answer();
    expect(t.sent).toEqual([1]);
    expect(t.timers).toHaveLength(0);
    expect(t.writer.pending()).toBe(2);
    t.writer.stop();
  });

  it('never throws: not from add, from a ledger whose isReady throws, from a log that throws or from a clock that throws', async () => {
    const writer = createAuditWriter({
      ledger: {
        isReady: () => {
          throw new Error('x');
        },
        addAudit: () => Promise.resolve('added'),
      },
      log: () => {
        throw new Error('x');
      },
      now: () => {
        throw new Error('x');
      },
      setTimer: () => {
        throw new Error('x');
      },
    });
    expect(() => writer.add(row(1))).not.toThrow();
    expect(() => writer.stop()).not.toThrow();
    expect(writer.pending()).toBe(1);
  });

  it('a timer that cannot be set leaves the writer free to try again at the next add (not ready, then a failed write)', async () => {
    let ready = false;
    let setCalls = 0;
    const sent: number[] = [];
    const writer = createAuditWriter({
      ledger: {
        isReady: () => ready,
        addAudit: (input) => {
          sent.push(input.atMs - 1_700_000_000_000);
          return new Promise<AuditAddResult>(() => undefined);
        },
      },
      log: () => undefined,
      setTimer: () => {
        setCalls++;
        throw new Error('no timer');
      },
      clearTimer: () => undefined,
    });
    writer.add(row(1));
    expect(setCalls).toBe(1);
    expect(sent).toEqual([]);
    ready = true;
    writer.add(row(2)); // the wait was not left set: the head is tried at once
    expect(sent).toEqual([1]);

    // the same after a failed write whose retry timer cannot be set
    let calls = 0;
    const sent2: number[] = [];
    const writer2 = createAuditWriter({
      ledger: {
        isReady: () => true,
        addAudit: (input) => {
          sent2.push(input.atMs - 1_700_000_000_000);
          return ++calls === 1 ? Promise.reject(new Error('the ledger could not write')) : new Promise<AuditAddResult>(() => undefined);
        },
      },
      log: () => undefined,
      setTimer: () => {
        throw new Error('no timer');
      },
      clearTimer: () => undefined,
    });
    writer2.add(row(1));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(sent2).toEqual([1]);
    expect(writer2.pending()).toBe(1);
    writer2.add(row(2));
    expect(sent2).toEqual([1, 1]);
  });

  it('a row added while a retry wait is set is not sent until the timer fires', async () => {
    const t = setup({ ready: false });
    t.writer.add(row(1));
    await t.flush();
    expect(t.timers).toHaveLength(1);
    t.setReady(true);
    t.writer.add(row(2));
    await t.flush();
    expect(t.sent).toEqual([]);
    expect(t.writer.pending()).toBe(2);
    await t.fire();
    expect(t.sent).toEqual([1]);
  });

  it('a row refused for good does not start the wait over: the next failed write waits on from where it was', async () => {
    const t = setup();
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.flush();
    await t.fail(new Error('the ledger could not write'));
    expect(t.timers[t.timers.length - 1]!.ms).toBe(1000);
    await t.fire();
    await t.fail(new Error('the ledger could not write'));
    expect(t.timers[t.timers.length - 1]!.ms).toBe(2000);
    await t.fire();
    await t.fail(new Error('an audit row could not be read')); // row 1 dropped; row 2 goes at once
    expect(t.sent).toEqual([1, 1, 1, 2]);
    await t.fail(new Error('the ledger could not write'));
    expect(t.timers[t.timers.length - 1]!.ms).toBe(4000);
  });

  it('the queue holds 10,000 rows: the 10,001st is dropped with a line', () => {
    expect(AUDIT_QUEUE_MAX).toBe(10_000);
    const t = setup({ ready: false });
    for (let i = 0; i < 10_000; i++) t.writer.add(row(i));
    expect(t.writer.pending()).toBe(10_000);
    expect(t.lines).toEqual([]);
    t.writer.add(row(10_000));
    expect(t.writer.pending()).toBe(10_000);
    expect(t.lines).toEqual(['ledger: audit rows are piling up; the newest are dropped']);
  });

  it('a throw at once from addAudit sets the retry wait, and the timer sends the row again', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    let calls = 0;
    const writer = createAuditWriter({
      ledger: {
        isReady: () => true,
        addAudit: () => {
          if (++calls === 1) throw new Error('the ledger could not write');
          return new Promise<AuditAddResult>(() => undefined);
        },
      },
      log: () => undefined,
      setTimer: (fn, ms) => {
        const h = { fn, ms };
        timers.push(h);
        return h;
      },
      clearTimer: () => undefined,
    });
    writer.add(row(1));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(calls).toBe(1);
    expect(timers.map((x) => x.ms)).toEqual([1000]);
    expect(writer.pending()).toBe(1);
    timers[0]!.fn();
    expect(calls).toBe(2);
  });

  it('an isReady that throws is taken as not ready: the ledger is not asked, the wait is set, and the timer tries again', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    let broken = true;
    let asked = 0;
    const writer = createAuditWriter({
      ledger: {
        isReady: () => {
          if (broken) throw new Error('x');
          return true;
        },
        addAudit: () => {
          asked++;
          return new Promise<AuditAddResult>(() => undefined);
        },
      },
      log: () => undefined,
      setTimer: (fn, ms) => {
        const h = { fn, ms };
        timers.push(h);
        return h;
      },
      clearTimer: () => undefined,
    });
    writer.add(row(1));
    expect(asked).toBe(0);
    expect(timers.map((x) => x.ms)).toEqual([1000]);
    expect(writer.pending()).toBe(1);
    broken = false;
    timers[0]!.fn();
    expect(asked).toBe(1);
  });

  it('lines carry fixed phrases only, never a row\'s content', async () => {
    const t = setup();
    t.writer.add({ ...row(1), orderKey: 'secret-key', ticker: 'KXSECRET-1', code: 'secret_code' });
    await t.flush();
    await t.fail(new Error('an audit row could not be read'));
    expect(JSON.stringify(t.lines)).not.toMatch(/secret|KXSECRET/);
  });
});
