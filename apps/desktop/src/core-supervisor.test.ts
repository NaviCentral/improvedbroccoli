import type { CoreToMain } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreSupervisor, type ChildLike } from './core-supervisor';
import { RestartPolicy } from './restart-policy';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

class FakeChild implements ChildLike {
  sent: unknown[] = [];
  killed = 0;
  private messageListeners: ((m: CoreToMain) => void)[] = [];
  private exitListeners: ((code: number | null) => void)[] = [];
  postMessage(m: unknown) {
    this.sent.push(m);
  }
  kill() {
    this.killed += 1;
    return true;
  }
  on(event: 'message' | 'exit', listener: never) {
    if (event === 'message') this.messageListeners.push(listener);
    else this.exitListeners.push(listener);
  }
  emit(m: CoreToMain) {
    this.messageListeners.forEach((l) => l(m));
  }
  exit(code: number | null = 1) {
    this.exitListeners.forEach((l) => l(code));
  }
}

function harness(opts: { maxRestarts?: number } = {}) {
  const children: FakeChild[] = [];
  const messages: CoreToMain[] = [];
  const exits: { action: string }[] = [];
  let gaveUp = 0;
  const sup = new CoreSupervisor({
    fork: () => {
      const c = new FakeChild();
      children.push(c);
      return c;
    },
    policy: new RestartPolicy({ maxRestarts: opts.maxRestarts }),
    onMessage: (m) => messages.push(m),
    onExit: (_code, next) => exits.push(next),
    onGaveUp: () => void (gaveUp += 1),
  });
  return { sup, children, messages, exits, gaveUp: () => gaveUp };
}

describe('starting and restarting', () => {
  it('starts one core and forwards its messages, but not its pongs', () => {
    const h = harness();
    h.sup.start();
    h.sup.start(); // a second start does nothing
    expect(h.children).toHaveLength(1);
    h.children[0]!.emit({ type: 'ready', pid: 1 });
    h.children[0]!.emit({ type: 'pong', id: 1 });
    expect(h.messages).toEqual([{ type: 'ready', pid: 1 }]);
  });

  it('restarts a core that crashes, after the first delay, and only once it has exited', async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.exit(3);
    expect(h.exits).toEqual([{ action: 'restart', delayMs: 1000 }]);
    expect(h.children).toHaveLength(1); // not yet: the delay comes first
    expect(h.sup.current).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(2);
    expect(h.sup.restarts).toBe(1);
  });

  it('never has two cores at once, however the exit is reported', async () => {
    const h = harness();
    h.sup.start();
    const first = h.children[0]!;
    first.exit();
    first.exit(); // a second exit report for the same child
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.children).toHaveLength(2);
  });

  it('backs off with growing delays, then gives up after three restarts in 60 s, and says so', async () => {
    const h = harness();
    h.sup.start();
    for (let i = 0; i < 3; i++) {
      h.children[i]!.exit();
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(h.exits.map((e) => (e as { delayMs?: number }).delayMs)).toEqual([1000, 2000, 4000]);
    expect(h.children).toHaveLength(4);
    h.children[3]!.exit(); // the fourth crash inside the window
    expect(h.exits.at(-1)).toEqual({ action: 'give-up' });
    expect(h.gaveUp()).toBe(1);
    expect(h.sup.hasGivenUp).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children).toHaveLength(4); // no further start
  });

  it('forgets old crashes: one long after the others starts a fresh count', async () => {
    const h = harness();
    h.sup.start();
    for (let i = 0; i < 3; i++) {
      h.children[i]!.exit();
      await vi.advanceTimersByTimeAsync(5000);
    }
    await vi.advanceTimersByTimeAsync(120_000);
    h.children[3]!.exit();
    expect(h.sup.hasGivenUp).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(5);
  });

  it('ignores messages from a core that has been replaced', async () => {
    const h = harness();
    h.sup.start();
    const first = h.children[0]!;
    first.exit();
    await vi.advanceTimersByTimeAsync(1000);
    first.emit({ type: 'ready', pid: 99 });
    expect(h.messages).toEqual([]);
  });
});

describe('pings', () => {
  it('sends a ping every 2 s, and a pong resets the count', async () => {
    const h = harness();
    h.sup.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.children[0]!.sent).toEqual([{ type: 'ping', id: 1 }]);
    for (let i = 0; i < 10; i++) {
      h.children[0]!.emit({ type: 'pong', id: i + 1 }); // each ping is answered
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(h.children[0]!.killed).toBe(0);
  });

  it('kills a core that stops answering, and its exit restarts it exactly once', async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.emit({ type: 'ready', pid: 1 });
    await vi.advanceTimersByTimeAsync(2000 * 4 + 10); // three unanswered pings, then the fourth tick kills it
    expect(h.children[0]!.killed).toBe(1);
    expect(h.children).toHaveLength(1); // killing does not itself start another
    h.children[0]!.exit(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(2); // and not a third
  });

  it('does not ping while no core is running (between a crash and its restart)', async () => {
    const h = harness();
    h.sup.start();
    const first = h.children[0]!;
    first.exit();
    await vi.advanceTimersByTimeAsync(500);
    expect(first.sent).toEqual([]);
  });
});

describe('a callback that throws', () => {
  function throwing(which: 'onMessage' | 'onExit' | 'onGaveUp') {
    const children: FakeChild[] = [];
    const lines: string[] = [];
    let gaveUp = 0;
    const sup = new CoreSupervisor({
      fork: () => {
        const c = new FakeChild();
        children.push(c);
        return c;
      },
      policy: new RestartPolicy(),
      onMessage: () => {
        if (which === 'onMessage') throw new Error('secret detail');
      },
      onExit: () => {
        if (which === 'onExit') throw new Error('secret detail');
      },
      onGaveUp: () => {
        gaveUp += 1;
        if (which === 'onGaveUp') throw new Error('secret detail');
      },
      log: (l) => lines.push(l),
    });
    return { sup, children, lines, gaveUp: () => gaveUp };
  }

  it('does not stop a restart when onExit throws', async () => {
    const h = throwing('onExit');
    h.sup.start();
    expect(() => h.children[0]!.exit(1)).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(2);
    expect(h.lines).toContain("the core's onExit handler failed");
    expect(h.lines.some((l) => l.includes('secret detail'))).toBe(false);
  });

  it('still gives up, with no restart, when onGaveUp throws', async () => {
    const h = throwing('onGaveUp');
    h.sup.start();
    for (let i = 0; i < 3; i++) {
      h.children[i]!.exit();
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(() => h.children[3]!.exit()).not.toThrow();
    expect(h.sup.hasGivenUp).toBe(true);
    expect(h.gaveUp()).toBe(1);
    expect(h.lines).toContain("the core's onGaveUp handler failed");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children).toHaveLength(4);
  });

  it('does not stop the next message from counting when onMessage throws', async () => {
    const h = throwing('onMessage');
    h.sup.start();
    expect(() => h.children[0]!.emit({ type: 'ready', pid: 1 })).not.toThrow();
    expect(h.lines).toContain("the core's onMessage handler failed");
    // The throwing `ready` still counted: the short limit applies, so the core is killed at the 4th tick.
    await vi.advanceTimersByTimeAsync(6010);
    h.children[0]!.emit({ type: 'pong', id: 3 }); // a pong after that resets the count
    await vi.advanceTimersByTimeAsync(2000 * 3);
    expect(h.children[0]!.killed).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.children[0]!.killed).toBe(1);
  });
});

describe('a core that cannot be started', () => {
  it('counts a throwing fork as a crash: restarts after a delay, and gives up after repeated failures', async () => {
    let forks = 0;
    const exits: { action: string }[] = [];
    let gaveUp = 0;
    const sup = new CoreSupervisor({
      fork: () => {
        forks += 1;
        throw new Error('core.cjs is locked');
      },
      policy: new RestartPolicy(),
      onMessage: () => undefined,
      onExit: (_c, next) => exits.push(next),
      onGaveUp: () => void (gaveUp += 1),
    });
    expect(() => sup.start()).not.toThrow(); // not an uncaught error in the caller
    await vi.advanceTimersByTimeAsync(20_000);
    expect(forks).toBe(4); // the first try and three restarts
    expect(exits.map((e) => e.action)).toEqual(['restart', 'restart', 'restart', 'give-up']);
    expect(gaveUp).toBe(1);
    expect(sup.hasGivenUp).toBe(true);
  });

  it('recovers when a later start works', async () => {
    const children: FakeChild[] = [];
    let attempts = 0;
    const sup = new CoreSupervisor({
      fork: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('locked');
        const c = new FakeChild();
        children.push(c);
        return c;
      },
      policy: new RestartPolicy(),
      onMessage: () => undefined,
      onGaveUp: () => undefined,
    });
    sup.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(children).toHaveLength(1);
    expect(sup.current).toBe(children[0]);
  });

  it('does not restart a failed start once stopped', async () => {
    let forks = 0;
    const sup = new CoreSupervisor({
      fork: () => {
        forks += 1;
        throw new Error('locked');
      },
      policy: new RestartPolicy(),
      onMessage: () => undefined,
      onGaveUp: () => undefined,
    });
    sup.start();
    sup.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forks).toBe(1);
  });
});

describe('the kill limits, on both sides', () => {
  it('a ready core is not killed after the 3rd missed tick, and is killed at the 4th', async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.emit({ type: 'ready', pid: 1 });
    await vi.advanceTimersByTimeAsync(6010); // ticks at 2, 4 and 6 s
    expect(h.children[0]!.killed).toBe(0);
    await vi.advanceTimersByTimeAsync(2000); // the 4th tick, at 8 s
    expect(h.children[0]!.killed).toBe(1);
  });

  it('a core that is not ready is not killed at the 15th tick, and is killed at the 16th', async () => {
    const h = harness();
    h.sup.start();
    await vi.advanceTimersByTimeAsync(30_010); // 15 ticks
    expect(h.children[0]!.killed).toBe(0);
    await vi.advanceTimersByTimeAsync(2000); // the 16th tick, at 32 s
    expect(h.children[0]!.killed).toBe(1);
  });
});

describe('a slow first start', () => {
  it('is given about 30 s before the first ready, not the 8 s of a running core', async () => {
    const h = harness();
    h.sup.start();
    await vi.advanceTimersByTimeAsync(2000 * 10); // ten unanswered pings: far past the limit for a running core
    expect(h.children[0]!.killed).toBe(0);
    await vi.advanceTimersByTimeAsync(2000 * 6); // past 15 missed pings
    expect(h.children[0]!.killed).toBe(1);
  });

  it('applies the short limit once the core has said ready', async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.emit({ type: 'ready', pid: 1 });
    await vi.advanceTimersByTimeAsync(2000 * 4 + 10);
    expect(h.children[0]!.killed).toBe(1);
  });

  it('starts the long limit afresh for each restarted core', async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.emit({ type: 'ready', pid: 1 });
    h.children[0]!.exit();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000 * 10);
    expect(h.children[1]!.killed).toBe(0); // the new core has not said ready: the long limit applies
  });

  it('says why a core was killed', async () => {
    const lines: string[] = [];
    const children: FakeChild[] = [];
    const sup = new CoreSupervisor({
      fork: () => {
        const c = new FakeChild();
        children.push(c);
        return c;
      },
      policy: new RestartPolicy(),
      onMessage: () => undefined,
      onGaveUp: () => undefined,
      log: (l) => lines.push(l),
      maxMissedPingsBeforeReady: 1,
    });
    sup.start();
    await vi.advanceTimersByTimeAsync(2000 * 3);
    expect(lines.some((l) => l.includes('it never said ready'))).toBe(true);
  });
});

describe('stopping (shutdown, or a session end)', () => {
  it('does not restart a core that dies during shutdown, and does not call it a crash', async () => {
    const h = harness();
    h.sup.start();
    h.sup.stop();
    h.children[0]!.exit(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.children).toHaveLength(1);
    expect(h.exits).toEqual([{ action: 'none' }]);
    expect(h.gaveUp()).toBe(0);
  });

  it('cancels a restart that was already waiting', async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.exit();
    h.sup.stop(); // the logoff arrives during the restart delay
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.children).toHaveLength(1);
  });

  it('stops pinging and so never kills a core that is busy shutting down', async () => {
    const h = harness();
    h.sup.start();
    h.sup.stop();
    await vi.advanceTimersByTimeAsync(60_000); // far more than three missed pings
    expect(h.children[0]!.killed).toBe(0);
    expect(h.children[0]!.sent).toEqual([]);
  });

  it('start() after stop() does nothing', () => {
    const h = harness();
    h.sup.stop();
    h.sup.start();
    expect(h.children).toHaveLength(0);
  });

  it('send() reaches the running core, and is a no-op with none', () => {
    const h = harness();
    h.sup.send({ type: 'shutdown' });
    h.sup.start();
    h.sup.send({ type: 'shutdown' });
    expect(h.children[0]!.sent).toEqual([{ type: 'shutdown' }]);
  });
});
