import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShutdownCoordinator } from './shutdown';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

/** A core that confirms its shutdown when the test says so (or never). */
function harness(opts: { graceMs?: number; sessionGraceMs?: number } = {}) {
  let confirm!: () => void;
  let fail!: (e: Error) => void;
  let asked = 0;
  let exits = 0;
  const reasons: string[] = [];
  let tells = 0;
  let tellThrows = false;
  const coordinator = new ShutdownCoordinator({
    ...opts,
    askCore: (reason) => {
      asked += 1;
      reasons.push(reason);
      return new Promise<void>((resolve, reject) => {
        confirm = resolve;
        fail = reject;
      });
    },
    tellCoreSessionEnd: () => {
      tells += 1;
      if (tellThrows) throw new Error('send failed');
    },
    exit: () => {
      exits += 1;
    },
  });
  return {
    coordinator,
    confirm: () => confirm(),
    fail: (e: Error) => fail(e),
    asked: () => asked,
    exits: () => exits,
    reasons: () => reasons,
    tells: () => tells,
    tellThrows: () => void (tellThrows = true),
  };
}

describe('a user quit', () => {
  it('asks the core once, and exits when the core confirms', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    expect(h.coordinator.state).toBe('shutting-down');
    expect(h.asked()).toBe(1);
    expect(h.exits()).toBe(0);
    h.confirm();
    await done;
    expect(h.exits()).toBe(1);
    expect(h.coordinator.state).toBe('done');
  });

  it('exits after the grace period if the core never answers', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    await vi.advanceTimersByTimeAsync(6999);
    expect(h.exits()).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    await done;
    expect(h.exits()).toBe(1);
  });

  it('exits at once if asking the core fails (it is already gone)', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    h.fail(new Error('core is gone'));
    await done;
    expect(h.exits()).toBe(1);
  });

  it('exits at once if asking the core throws synchronously', async () => {
    let exits = 0;
    const c = new ShutdownCoordinator({
      askCore: () => {
        throw new Error('no core');
      },
      exit: () => void (exits += 1),
    });
    await c.request('user');
    expect(exits).toBe(1);
  });

  it('does nothing more if quit is asked for again while waiting: same promise, one question, one exit', async () => {
    const h = harness();
    const first = h.coordinator.request('user');
    const second = h.coordinator.request('user');
    expect(second).toBe(first);
    expect(h.asked()).toBe(1);
    h.confirm();
    await first;
    await h.coordinator.request('user'); // and again after it has finished
    expect(h.exits()).toBe(1);
    expect(h.asked()).toBe(1);
  });
});

describe('a session end (log off, restart, shutdown)', () => {
  it('while the app is running: starts a short shutdown, and exits after 1.5 s at most', async () => {
    const h = harness();
    const done = h.coordinator.request('session-end');
    expect(h.asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(1499);
    expect(h.exits()).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    await done;
    expect(h.exits()).toBe(1);
  });

  it('while the app is running: exits as soon as the core confirms, if that is sooner', async () => {
    const h = harness();
    const done = h.coordinator.request('session-end');
    await vi.advanceTimersByTimeAsync(200);
    h.confirm();
    await done;
    expect(h.exits()).toBe(1);
  });

  it('part-way through a quit that has not finished: shortens the wait to 1.5 s', async () => {
    const h = harness();
    const done = h.coordinator.request('user'); // would wait 7 s
    await vi.advanceTimersByTimeAsync(1000); // the quit has been waiting for 1 s: 6 s remain
    const same = h.coordinator.request('session-end');
    expect(same).toBe(done);
    expect(h.asked()).toBe(1); // the core is not asked a second time
    await vi.advanceTimersByTimeAsync(1499);
    expect(h.exits()).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    await done;
    expect(h.exits()).toBe(1); // at 2.5 s, not 7 s
  });

  it('late in a quit: never extends what is left of the wait', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    await vi.advanceTimersByTimeAsync(6500); // 0.5 s remain, less than the 1.5 s session grace
    h.coordinator.request('session-end');
    await vi.advanceTimersByTimeAsync(501);
    await done;
    expect(h.exits()).toBe(1); // at about 7 s, not 8 s
  });

  it('after the quit has already finished: nothing happens', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    h.confirm();
    await done;
    await h.coordinator.request('session-end');
    expect(h.exits()).toBe(1);
    expect(h.asked()).toBe(1);
  });

  it('exits exactly once even if the confirmation, the timer and a second session end all arrive together', async () => {
    const h = harness({ graceMs: 100, sessionGraceMs: 100 });
    const done = h.coordinator.request('session-end');
    h.confirm();
    h.coordinator.request('session-end');
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(h.exits()).toBe(1);
  });

  it('still lets the process go if the exit itself throws', async () => {
    const c = new ShutdownCoordinator({
      askCore: () => Promise.resolve(),
      exit: () => {
        throw new Error('exit failed');
      },
    });
    const done = c.request('user');
    await vi.advanceTimersByTimeAsync(10);
    await expect(done).resolves.toBeUndefined();
    expect(c.state).toBe('done');
  });
});

describe('the reason the core is told', () => {
  it('a user quit asks the core with reason user, and tells it of nothing more', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    expect(h.reasons()).toEqual(['user']);
    h.coordinator.request('user');
    h.confirm();
    await done;
    expect(h.reasons()).toEqual(['user']);
    expect(h.tells()).toBe(0);
  });

  it('a session end on a running app asks the core with reason session-end, and sends no second message', async () => {
    const h = harness();
    const done = h.coordinator.request('session-end');
    expect(h.reasons()).toEqual(['session-end']);
    h.coordinator.request('session-end');
    expect(h.tells()).toBe(0);
    h.confirm();
    await done;
  });

  it('a session end during a user quit sends the core a second session-end message, once', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.tells()).toBe(0);
    h.coordinator.request('session-end');
    expect(h.tells()).toBe(1);
    h.coordinator.request('session-end');
    expect(h.tells()).toBe(1);
    expect(h.asked()).toBe(1);
    expect(h.reasons()).toEqual(['user']);
    h.confirm();
    await done;
  });

  it('the second message is sent even when the wait is already shorter than the session grace', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    await vi.advanceTimersByTimeAsync(6900);
    h.coordinator.request('session-end');
    expect(h.tells()).toBe(1);
    await vi.advanceTimersByTimeAsync(101);
    await done;
    expect(h.exits()).toBe(1);
  });

  it('a failing second message changes nothing: the wait is still shortened and the process exits once', async () => {
    const h = harness();
    h.tellThrows();
    const done = h.coordinator.request('user');
    h.coordinator.request('session-end');
    expect(h.tells()).toBe(1);
    await vi.advanceTimersByTimeAsync(1501);
    await done;
    expect(h.exits()).toBe(1);
  });

  it('no second message once the shutdown has finished', async () => {
    const h = harness();
    const done = h.coordinator.request('user');
    h.confirm();
    await done;
    await h.coordinator.request('session-end');
    expect(h.tells()).toBe(0);
  });
});

describe('started', () => {
  it('is false until a shutdown has begun, so the app knows not to start new work or restart the core', () => {
    const h = harness();
    expect(h.coordinator.started).toBe(false);
    void h.coordinator.request('user');
    expect(h.coordinator.started).toBe(true);
  });
});
