import { describe, expect, it } from 'vitest';
import { BASIC_WRITE_TOKENS_PER_SECOND, createPriorityWriter, type PriorityWriter, type WritePriority } from './priority-writer';

/** A fake clock and fake timers, injected into the writer. `advance` runs the timers that fall due, in order, letting promises settle between. */
function harness(tokensPerSecond = 100) {
  let t = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const h = {
    now: () => t,
    set: (ms: number) => {
      t = ms;
    },
    timers: () => timers.size,
    /** When each waiting timer falls due, soonest first. */
    due: () => [...timers.values()].map((x) => x.at).sort((a, b) => a - b),
    /** How many of the next setTimer calls throw. */
    failTimers: 0,
    /** While true, clearTimer throws. */
    breakClear: false,
    async advance(ms: number): Promise<void> {
      const end = t + ms;
      for (;;) {
        await settle();
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = end;
      await settle();
    },
    writer: undefined as unknown as PriorityWriter,
  };
  h.writer = createPriorityWriter({
    tokensPerSecond,
    now: () => t,
    setTimer: (fn, ms) => {
      if (h.failTimers > 0) {
        h.failTimers--;
        throw new Error('no timer');
      }
      const id = nextId++;
      timers.set(id, { at: t + ms, fn });
      return id;
    },
    clearTimer: (id) => {
      if (h.breakClear) throw new Error('cannot clear');
      timers.delete(id as number);
    },
  });
  return h;
}

/** Runs a task that records its start, and resolves with its label. */
function job(started: string[], label: string): () => Promise<string> {
  return async () => {
    started.push(label);
    return label;
  };
}

describe('createPriorityWriter: tokens', () => {
  it('has the Basic tier rate as a constant', () => {
    expect(BASIC_WRITE_TOKENS_PER_SECOND).toBe(100);
  });

  it('capacity is one second of the rate', () => {
    expect(harness(100).writer.capacity()).toBe(100);
    expect(harness(40).writer.capacity()).toBe(40);
  });

  it('refuses a rate that is not positive', () => {
    expect(() => createPriorityWriter({ tokensPerSecond: 0 })).toThrow(RangeError);
    expect(() => createPriorityWriter({ tokensPerSecond: -5 })).toThrow(RangeError);
    expect(() => createPriorityWriter({ tokensPerSecond: NaN })).toThrow(RangeError);
    expect(() => createPriorityWriter({ tokensPerSecond: Infinity })).toThrow(RangeError);
  });

  it('runs a task at once when tokens are available, and resolves with its value', async () => {
    const h = harness();
    const started: string[] = [];
    const p = h.writer.run('order', 10, job(started, 'a'));
    expect(started).toEqual(['a']); // started in the call itself
    await expect(p).resolves.toBe('a');
    expect(h.timers()).toBe(0);
  });

  it('a full bucket lets 10 orders of 10 through at once, and the 11th waits 100 ms', async () => {
    const h = harness();
    const started: string[] = [];
    for (let i = 0; i < 11; i++) void h.writer.run('order', 10, job(started, String(i)));
    await h.advance(0);
    expect(started).toHaveLength(10);
    await h.advance(99);
    expect(started).toHaveLength(10);
    await h.advance(1);
    expect(started).toHaveLength(11);
  });

  it('takes the cost when the task starts, and refills continuously', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 60, job(started, 'a'));
    void h.writer.run('order', 60, job(started, 'b')); // 40 left: 20 more tokens, 200 ms
    await h.advance(0);
    expect(started).toEqual(['a']);
    await h.advance(199);
    expect(started).toEqual(['a']);
    await h.advance(1);
    expect(started).toEqual(['a', 'b']);
  });

  it('never refills past the bucket', async () => {
    const h = harness();
    const started: string[] = [];
    await h.advance(60_000); // a long idle: still only 100 tokens
    for (let i = 0; i < 11; i++) void h.writer.run('order', 10, job(started, String(i)));
    await h.advance(0);
    expect(started).toHaveLength(10);
  });

  it('never exceeds its rate over a long run', async () => {
    const h = harness();
    let granted = 0;
    for (let i = 0; i < 200; i++) void h.writer.run('order', 10, async () => void granted++);
    await h.advance(5000);
    // 5 s at 100 tokens a second plus the 100-token bucket = 600 tokens = 60 orders.
    expect(granted).toBe(60);
  });

  it('a cost the size of the bucket is allowed, and one above it is refused at once', async () => {
    const h = harness();
    const started: string[] = [];
    await expect(h.writer.run('order', 101, job(started, 'x'))).rejects.toThrow('the write is larger than the budget');
    expect(started).toEqual([]);
    expect(h.timers()).toBe(0);
    await expect(h.writer.run('kill', 100.5, job(started, 'x'))).rejects.toThrow('the write is larger than the budget');
    await expect(h.writer.run('order', 100, job(started, 'y'))).resolves.toBe('y');
  });

  it('refuses a cost that is not a positive number', async () => {
    const h = harness();
    for (const cost of [0, -1, NaN, Infinity]) {
      await expect(h.writer.run('order', cost, async () => 1)).rejects.toThrow();
    }
    expect(h.timers()).toBe(0);
  });

  it('a write waits until its whole cost is there, even when the bucket is only a few tokens short', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 50, job(started, 'a'));
    await h.advance(460); // 46 tokens: 4 short
    void h.writer.run('order', 10, job(started, 'b')); // looks at the queue again
    await h.advance(0);
    expect(started).toEqual(['drain']);
    await h.advance(39);
    expect(started).toEqual(['drain']);
    await h.advance(1);
    expect(started).toEqual(['drain', 'a']);
  });

  it('every write the tokens can pay for starts in the same look at the queue', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    for (const label of ['a', 'b', 'c']) void h.writer.run('order', 10, job(started, label));
    h.set(1000); // a second passes with no timer firing: the bucket is full again
    void h.writer.run('kill', 10, job(started, 'kill'));
    expect(started).toEqual(['drain', 'kill', 'a', 'b', 'c']); // at once, not one by one on timers
  });

  it('tasks run side by side: a second starts before the first has finished', async () => {
    const h = harness();
    const order: string[] = [];
    let release!: () => void;
    const first = h.writer.run('order', 10, () => new Promise<void>((r) => (release = r)).then(() => void order.push('first done')));
    const second = h.writer.run('order', 10, async () => void order.push('second'));
    await second;
    expect(order).toEqual(['second']);
    release();
    await first;
    expect(order).toEqual(['second', 'first done']);
  });

  it('a clock that steps back gives no tokens, and is followed from where it is', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'a'));
    h.set(-5000);
    void h.writer.run('order', 10, job(started, 'b'));
    await h.advance(0);
    expect(started).toEqual(['a']);
    await h.advance(99);
    expect(started).toEqual(['a']);
    await h.advance(1); // 100 ms after the step back, not 5 s
    expect(started).toEqual(['a', 'b']);
  });
});

describe('createPriorityWriter: priority', () => {
  it('goes by priority (kill, cancel, order), first come first served within one', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain')); // empties the bucket
    const queue: Array<[WritePriority, string]> = [
      ['order', 'order1'],
      ['cancel', 'cancel1'],
      ['order', 'order2'],
      ['kill', 'kill1'],
      ['cancel', 'cancel2'],
      ['kill', 'kill2'],
    ];
    for (const [p, label] of queue) void h.writer.run(p, 10, job(started, label));
    await h.advance(1000);
    expect(started).toEqual(['drain', 'kill1', 'kill2', 'cancel1', 'cancel2', 'order1', 'order2']);
  });

  it('a kill that arrives later still goes before waiting orders', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 10, job(started, 'order'));
    await h.advance(50);
    void h.writer.run('kill', 10, job(started, 'kill'));
    await h.advance(1000);
    expect(started).toEqual(['drain', 'kill', 'order']);
  });

  it('within one priority the order of arrival rules, not the cost', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 50, job(started, 'big'));
    void h.writer.run('order', 10, job(started, 'small'));
    await h.advance(1000);
    expect(started).toEqual(['drain', 'big', 'small']);
  });

  it('a new head is waited for on a new timer: a kill that arrives behind a dear order starts when its own tokens are there', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 50, job(started, 'order')); // timer for 500 ms
    void h.writer.run('kill', 10, job(started, 'kill')); // the head now: 100 ms
    expect(h.timers()).toBe(1);
    expect(h.due()).toEqual([100]);
    await h.advance(99);
    expect(started).toEqual(['drain']);
    await h.advance(1);
    expect(started).toEqual(['drain', 'kill']);
    await h.advance(499);
    expect(started).toEqual(['drain', 'kill']);
    await h.advance(1); // 50 tokens from t=100: t=600
    expect(started).toEqual(['drain', 'kill', 'order']);
  });

  it('a look at the queue does not let a cheaper write pass a head that cannot pay yet', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 10, job(started, 'cheap'));
    void h.writer.run('kill', 50, job(started, 'dear'));
    await h.advance(300); // 30 tokens: the cheap one could pay, the kill at the head cannot
    void h.writer.run('order', 10, job(started, 'later')); // looks at the queue
    await h.advance(0);
    expect(started).toEqual(['drain']);
    await h.advance(200);
    expect(started).toEqual(['drain', 'dear']);
    await h.advance(200);
    expect(started).toEqual(['drain', 'dear', 'cheap', 'later']);
  });

  it('the head of the queue waits for its tokens even when a cheaper write behind it could go', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 10, job(started, 'cheap'));
    void h.writer.run('kill', 50, job(started, 'dear'));
    await h.advance(499); // 49.9 tokens: the cheap one could go, the kill may not be passed
    expect(started).toEqual(['drain']);
    await h.advance(1);
    expect(started).toEqual(['drain', 'dear']);
    await h.advance(100);
    expect(started).toEqual(['drain', 'dear', 'cheap']);
  });
});

describe('createPriorityWriter: a 429', () => {
  it('empties the bucket and halves the rate', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled();
    void h.writer.run('order', 10, job(started, 'a'));
    await h.advance(0);
    expect(started).toEqual([]); // nothing saved up from before
    await h.advance(199);
    expect(started).toEqual([]); // 10 tokens at 50 a second: 200 ms
    await h.advance(1);
    expect(started).toEqual(['a']);
  });

  it('empties a bucket that has been idle for a while', async () => {
    const h = harness();
    const started: string[] = [];
    await h.advance(1000);
    h.writer.throttled();
    void h.writer.run('order', 10, job(started, 'a'));
    await h.advance(199);
    expect(started).toEqual([]);
    await h.advance(1);
    expect(started).toEqual(['a']);
  });

  it('halves again at each 429, to a floor of a tenth', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled(); // 50
    h.writer.throttled(); // 25
    void h.writer.run('order', 10, job(started, 'a'));
    await h.advance(399);
    expect(started).toEqual([]);
    await h.advance(1);
    expect(started).toEqual(['a']);
    for (let i = 0; i < 10; i++) h.writer.throttled(); // 10: the floor
    void h.writer.run('order', 10, job(started, 'b'));
    await h.advance(999);
    expect(started).toEqual(['a']);
    await h.advance(1);
    expect(started).toEqual(['a', 'b']);
  });

  it('re-times a write that is already waiting at the slower rate', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 50, job(started, 'a')); // waits 500 ms at 100 a second
    await h.advance(100); // 10 tokens in
    h.writer.throttled(); // 50 a second, bucket emptied: 1000 ms more
    await h.advance(999);
    expect(started).toEqual(['drain']);
    await h.advance(1);
    expect(started).toEqual(['drain', 'a']);
  });

  it('moves the timer of a waiting write out to the slower rate at once', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    void h.writer.run('order', 50, job(started, 'a'));
    expect(h.due()).toEqual([500]);
    await h.advance(100);
    h.writer.throttled(); // bucket emptied, 50 a second: 50 tokens take 1000 ms
    expect(h.timers()).toBe(1);
    expect(h.due()).toEqual([1100]);
    await h.advance(1000);
    expect(started).toEqual(['drain', 'a']);
  });

  it('refills at the slowed rate, so the tokens a write leaves behind are not more than the slower rate gave', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled(); // 50 a second, bucket empty
    void h.writer.run('order', 10, job(started, 'a'));
    await h.advance(200);
    expect(started).toEqual(['a']);
    void h.writer.run('order', 10, job(started, 'b')); // at the full rate 20 tokens would have come, and b would go at once
    await h.advance(0);
    expect(started).toEqual(['a']);
    await h.advance(199);
    expect(started).toEqual(['a']);
    await h.advance(1);
    expect(started).toEqual(['a', 'b']);
  });

  it('lets a write the size of the bucket through at the slower rate', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled(); // 50 a second
    void h.writer.run('order', 100, job(started, 'a'));
    await h.advance(1999);
    expect(started).toEqual([]);
    await h.advance(1);
    expect(started).toEqual(['a']);
  });

  it('the slowed bucket holds one second of the slower rate', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled(); // 50
    await h.advance(60_000);
    for (let i = 0; i < 6; i++) void h.writer.run('order', 10, job(started, String(i)));
    await h.advance(0);
    expect(started).toHaveLength(5); // 50 tokens, not 100
  });

  it('climbs back by 0.5% of the full rate for each succeeded() call', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled(); // 50 a second
    await h.advance(1000); // a full bucket of 50
    for (let i = 0; i < 50; i++) void h.writer.run('order', 1, job(started, String(i)));
    await h.advance(0);
    expect(started).toHaveLength(50); // the bucket is empty again
    for (let i = 0; i < 50; i++) h.writer.succeeded(); // 50 + 50 * 0.5 = 75 a second
    void h.writer.run('order', 75, job(started, 'a'));
    await h.advance(999);
    expect(started).toHaveLength(50);
    await h.advance(1); // 75 tokens at 75 a second: 1000 ms (at 50 it would be 1500)
    expect(started).toHaveLength(51);
  });

  it('a run that resolves does not raise the rate by itself, whatever it resolves with', async () => {
    const h = harness();
    let started = 0;
    h.writer.throttled(); // 50 a second
    await h.advance(1000);
    for (let i = 0; i < 50; i++) {
      void h.writer.run('order', 1, async () => {
        started++;
        return { status: i % 2 ? 200 : 429 }; // a wire answer, good or bad: the writer can't tell
      });
    }
    await h.advance(0);
    expect(started).toBe(50);
    void h.writer.run('order', 50, async () => void started++);
    await h.advance(999);
    expect(started).toBe(50);
    await h.advance(1); // 1000 ms at 50 a second (at 75 it would be 667)
    expect(started).toBe(51);
  });

  it('a task that throws does not raise the rate', async () => {
    const h = harness();
    let started = 0;
    h.writer.throttled(); // 50 a second
    await h.advance(1000);
    const failed: Array<Promise<unknown>> = [];
    for (let i = 0; i < 50; i++) {
      failed.push(
        h.writer
          .run('order', 1, async () => {
            started++;
            throw new Error('boom');
          })
          .catch(() => undefined),
      );
    }
    await h.advance(0);
    expect(started).toBe(50);
    void h.writer.run('order', 50, async () => void started++);
    await h.advance(999);
    expect(started).toBe(50);
    await h.advance(1); // 1000 ms at 50 a second (at 75 it would be 667)
    expect(started).toBe(51);
  });

  it('a task that throws at once, not as a rejection, does not raise the rate either', async () => {
    const h = harness();
    let started = 0;
    h.writer.throttled();
    await h.advance(1000);
    for (let i = 0; i < 50; i++) {
      void h.writer
        .run('order', 1, (() => {
          throw new Error('boom');
        }) as () => Promise<void>)
        .catch(() => undefined);
    }
    await h.advance(0);
    void h.writer.run('order', 50, async () => void started++);
    await h.advance(999);
    expect(started).toBe(0);
    await h.advance(1);
    expect(started).toBe(1);
  });

  it('climbs no higher than the full rate', async () => {
    const h = harness();
    const started: string[] = [];
    h.writer.throttled(); // 50 a second
    for (let i = 0; i < 300; i++) h.writer.succeeded(); // far more than the 100 that bring it back to 100
    await h.advance(120_000);
    void h.writer.run('order', 100, job(started, 'a')); // full bucket
    void h.writer.run('order', 100, job(started, 'b'));
    await h.advance(999);
    expect(started).toEqual(['a']);
    await h.advance(1); // 1000 ms, not less
    expect(started).toEqual(['a', 'b']);
  });

  it('a success at the full rate keeps it there, so a 429 after it halves exactly', async () => {
    const h = harness();
    const started: string[] = [];
    for (let i = 0; i < 10; i++) h.writer.succeeded();
    h.writer.throttled();
    void h.writer.run('order', 10, job(started, 'a'));
    await h.advance(199);
    expect(started).toEqual([]);
    await h.advance(1);
    expect(started).toEqual(['a']);
  });
});

describe('createPriorityWriter: errors and the timer', () => {
  it('passes a task\'s error through, and the queue goes on', async () => {
    const h = harness();
    const started: string[] = [];
    const boom = new Error('boom');
    const bad = h.writer.run('order', 10, async () => {
      throw boom;
    });
    const good = h.writer.run('order', 10, job(started, 'next'));
    await expect(bad).rejects.toBe(boom);
    await expect(good).resolves.toBe('next');
  });

  it('a task that throws at once is a rejection, and the queue goes on', async () => {
    const h = harness();
    const started: string[] = [];
    const boom = new Error('sync boom');
    const bad = h.writer.run('order', 100, (() => {
      throw boom;
    }) as () => Promise<void>);
    const next = h.writer.run('order', 10, job(started, 'next')); // waits for tokens: the failed one took its cost
    await expect(bad).rejects.toBe(boom);
    await h.advance(100);
    await expect(next).resolves.toBe('next');
  });

  it('a waiting task that throws at once, when its turn comes, is a rejection too', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    const boom = new Error('sync boom later');
    const bad = h.writer.run('order', 10, (() => {
      throw boom;
    }) as () => Promise<void>);
    const rejected = expect(bad).rejects.toBe(boom);
    const next = h.writer.run('order', 10, job(started, 'next'));
    await h.advance(100);
    await rejected;
    await h.advance(100);
    await expect(next).resolves.toBe('next');
  });

  it('a failed task still took its tokens', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer
      .run('order', 100, async () => {
        throw new Error('boom');
      })
      .catch(() => undefined);
    void h.writer.run('order', 10, job(started, 'a'));
    await h.advance(99);
    expect(started).toEqual([]);
    await h.advance(1);
    expect(started).toEqual(['a']);
  });

  it('holds at most one timer while writes wait, and none once the queue drains', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    for (let i = 0; i < 5; i++) void h.writer.run(i % 2 ? 'kill' : 'order', 10, job(started, String(i)));
    await h.advance(0);
    expect(h.timers()).toBe(1);
    await h.advance(150);
    expect(h.timers()).toBe(1);
    h.writer.throttled();
    expect(h.timers()).toBe(1);
    await h.advance(10_000);
    expect(started).toHaveLength(6);
    expect(h.timers()).toBe(0);
  });

  it('sets no timer when nothing waits', async () => {
    const h = harness();
    await h.writer.run('order', 10, async () => 1);
    h.writer.throttled();
    expect(h.timers()).toBe(0);
  });

  it('a timer that cannot be set fails the waiting writes instead of leaving them hanging', async () => {
    const w = createPriorityWriter({
      tokensPerSecond: 100,
      now: () => 0,
      setTimer: () => {
        throw new Error('no timer');
      },
    });
    await w.run('order', 100, async () => 1);
    await expect(w.run('order', 10, async () => 2)).rejects.toThrow('no timer');
  });

  it('after a timer could not be set the failed write is gone, and the writer goes on with the next', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    h.failTimers = 1;
    const a = h.writer.run('order', 10, job(started, 'a'));
    await expect(a).rejects.toThrow('no timer');
    expect(h.timers()).toBe(0);
    void h.writer.run('order', 10, job(started, 'b'));
    expect(h.timers()).toBe(1);
    await h.advance(1000);
    expect(started).toEqual(['drain', 'b']); // a never runs
  });

  it('a timer that cannot be cleared does not break a throttle or stop, and the waiting writes are still rejected', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'drain'));
    const a = h.writer.run('order', 10, job(started, 'a'));
    const ra = expect(a).rejects.toThrow('the writer is stopped');
    h.breakClear = true;
    expect(() => h.writer.throttled()).not.toThrow();
    const b = h.writer.run('kill', 10, job(started, 'b'));
    const rb = expect(b).rejects.toThrow('the writer is stopped');
    expect(() => h.writer.stop()).not.toThrow();
    await ra;
    await rb;
    expect(started).toEqual(['drain']);
  });

  it('works with the real clock and timers when none are injected', async () => {
    const w = createPriorityWriter({ tokensPerSecond: 1000 });
    await w.run('order', 1000, async () => 1);
    const t0 = Date.now();
    await w.run('order', 50, async () => 2); // 50 ms of tokens
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30);
  });
});

describe('createPriorityWriter: stop', () => {
  it('rejects every waiting task, leaves a running one alone, and leaves no timer', async () => {
    const h = harness();
    const started: string[] = [];
    let release!: () => void;
    const running = h.writer.run('order', 100, () => new Promise<string>((r) => (release = () => r('done'))));
    const a = h.writer.run('order', 10, job(started, 'a'));
    const b = h.writer.run('kill', 10, job(started, 'b'));
    const ra = expect(a).rejects.toThrow('the writer is stopped');
    const rb = expect(b).rejects.toThrow('the writer is stopped');
    expect(h.timers()).toBe(1);
    h.writer.stop();
    expect(h.timers()).toBe(0);
    await ra;
    await rb;
    release();
    await expect(running).resolves.toBe('done');
    await h.advance(10_000);
    expect(started).toEqual([]);
  });

  it('rejects every later run', async () => {
    const h = harness();
    h.writer.stop();
    await expect(h.writer.run('kill', 2, async () => 1)).rejects.toThrow('the writer is stopped');
    await expect(h.writer.run('order', 1000, async () => 1)).rejects.toThrow('the writer is stopped');
  });

  it('is safe to call twice, and throttled and succeeded after it do nothing', async () => {
    const h = harness();
    h.writer.stop();
    h.writer.stop();
    h.writer.throttled();
    h.writer.succeeded();
    expect(h.timers()).toBe(0);
    expect(h.writer.capacity()).toBe(100);
  });

  it('a task started by a write that was running does not wake a stopped writer', async () => {
    const h = harness();
    const started: string[] = [];
    void h.writer.run('order', 100, job(started, 'a'));
    void h.writer.run('order', 10, job(started, 'b')).catch(() => undefined);
    h.writer.stop();
    await h.advance(5000);
    expect(started).toEqual(['a']);
  });
});
