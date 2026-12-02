import { describe, expect, it, vi } from 'vitest';
import { createOrderGroupCalls, type GroupCaller } from './order-group-calls';

type Answer = 'done' | 'not-found' | 'no-key' | 'failed';
const GROUP_ID = 'grp-7f3a9c-secret-id';
const INDEX = 2;

function setup(
  impl: GroupCaller['orderGroupCall'] = async () => 'done',
  indexOf: (id: string) => number | undefined = () => INDEX,
  marginImpl: GroupCaller['marginGroupCall'] = async () => 'done',
  marginGroup?: () => string | undefined,
) {
  const orderGroupCall = vi.fn(impl);
  const marginGroupCall = vi.fn(marginImpl);
  const lines: string[] = [];
  let caller: GroupCaller | undefined = { orderGroupCall, marginGroupCall };
  const calls = createOrderGroupCalls({ caller: () => caller, indexOf, ...(marginGroup === undefined ? {} : { marginGroup }), log: (l) => lines.push(l) });
  return {
    calls,
    orderGroupCall,
    marginGroupCall,
    lines,
    setCaller: (c: GroupCaller | undefined) => {
      caller = c;
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe.each(['trigger', 'reset'] as const)("the margin group's %s (decision 52's 142a)", (action) => {
  const MARGIN = 'mg-5c1e-secret-id';

  it('goes to the margin call with the action, the id and the signal: no exchange index is looked up', async () => {
    const indexOf = vi.fn((): number | undefined => undefined);
    const s = setup(async () => 'done', indexOf, async () => 'done', () => MARGIN);
    const ctl = new AbortController();
    expect(await s.calls[action](MARGIN, ctl.signal)).toBe('confirmed');
    expect(s.marginGroupCall).toHaveBeenCalledWith(action, MARGIN, ctl.signal);
    expect(s.orderGroupCall).not.toHaveBeenCalled();
    expect(indexOf).not.toHaveBeenCalled();
  });

  it('an event group beside it still goes to the event call, with its index', async () => {
    const s = setup(async () => 'done', () => INDEX, async () => 'done', () => MARGIN);
    const ctl = new AbortController();
    expect(await s.calls[action](GROUP_ID, ctl.signal)).toBe('confirmed');
    expect(s.orderGroupCall).toHaveBeenCalledWith(action, GROUP_ID, INDEX, ctl.signal);
    expect(s.marginGroupCall).not.toHaveBeenCalled();
  });

  it("answers as an event group's: done and not-found confirm; no-key, failed, a throw and a rejection retry", async () => {
    for (const [answer, want] of [['done', 'confirmed'], ['not-found', 'confirmed'], ['no-key', 'retry'], ['failed', 'retry']] as const) {
      const s = setup(async () => 'done', () => undefined, async () => answer, () => MARGIN);
      expect(await s.calls[action](MARGIN, new AbortController().signal)).toBe(want);
    }
    const rejects = setup(async () => 'done', () => undefined, async () => Promise.reject(new Error(MARGIN)), () => MARGIN);
    expect(await rejects.calls[action](MARGIN, new AbortController().signal)).toBe('retry');
    const s = setup(async () => 'done', () => undefined, async () => 'not-found', () => MARGIN);
    await s.calls[action](MARGIN, new AbortController().signal);
    expect(s.lines).toEqual([`margin group ${action}: Kalshi no longer has the group; counted as confirmed`]);
    for (const l of s.lines) expect(l).not.toContain(MARGIN);
  });

  it('a margin getter that throws counts as none: the ID is an event group, and with no index it retries', async () => {
    const s = setup(async () => 'done', () => undefined, async () => 'done', () => {
      throw new Error('getter');
    });
    expect(await s.calls[action](MARGIN, new AbortController().signal)).toBe('retry');
    expect(s.marginGroupCall).not.toHaveBeenCalled();
  });
});

describe.each(['trigger', 'reset'] as const)('order group %s', (action) => {
  const pick = (c: ReturnType<typeof setup>['calls']) => c[action];

  it('passes the action, the id, the saved exchange index and the signal to the key service', async () => {
    const s = setup();
    const ctl = new AbortController();
    await pick(s.calls)(GROUP_ID, ctl.signal);
    expect(s.orderGroupCall).toHaveBeenCalledTimes(1);
    expect(s.orderGroupCall).toHaveBeenCalledWith(action, GROUP_ID, INDEX, ctl.signal);
  });

  it('looks the index up for the group asked about, at each call (Kenning\'s decision 39)', async () => {
    const indexes: Record<string, number> = { a: 0, b: 3 };
    const s = setup(undefined, (id) => indexes[id]);
    const sig = new AbortController().signal;
    expect(await pick(s.calls)('a', sig)).toBe('confirmed');
    expect(await pick(s.calls)('b', sig)).toBe('confirmed');
    indexes.a = 2;
    expect(await pick(s.calls)('a', sig)).toBe('confirmed');
    expect(s.orderGroupCall.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      ['a', 0],
      ['b', 3],
      ['a', 2],
    ]);
  });

  it.each([
    ['undefined', () => undefined],
    ['negative', () => -1],
    ['fractional', () => 1.5],
    ['above 1000', () => 1001],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['a string', () => '2' as unknown as number],
  ])('an index that is %s is retry with no call, and its line is written once', async (_name, indexOf) => {
    const s = setup(undefined, indexOf);
    const line = `order group ${action}: the group's exchange index is not known`;
    for (let i = 0; i < 3; i++) expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(s.orderGroupCall).not.toHaveBeenCalled();
    expect(s.lines).toEqual([line]);
    expect(s.lines[0]).not.toContain(GROUP_ID);
  });

  it('the edges 0 and 1000 are valid indexes', async () => {
    for (const index of [0, 1000]) {
      const s = setup(undefined, () => index);
      expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
      expect(s.orderGroupCall).toHaveBeenCalledWith(action, GROUP_ID, index, expect.anything());
    }
  });

  it('an index lookup that throws is retry with no call, never rejects, and does not log the error text', async () => {
    const s = setup(undefined, () => {
      throw new Error(`lookup failed for ${GROUP_ID}`);
    });
    const settled = await pick(s.calls)(GROUP_ID, new AbortController().signal).then(
      (r) => ({ r }),
      (e: unknown) => ({ rejected: e }),
    );
    expect(settled).toEqual({ r: 'retry' });
    expect(s.orderGroupCall).not.toHaveBeenCalled();
    expect(s.lines).toEqual([`order group ${action}: the group's exchange index is not known`]);
  });

  it('with no index and no keys, the index is judged first: only the index line is written and no call is made', async () => {
    const s = setup(undefined, () => undefined);
    s.setCaller(undefined);
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(s.orderGroupCall).not.toHaveBeenCalled();
    expect(s.lines).toEqual([`order group ${action}: the group's exchange index is not known`]);
    expect(s.lines.some((l) => l.includes('keys are not available'))).toBe(false);
  });

  it('the no-index line is logged again after a call is made', async () => {
    let index: number | undefined;
    const s = setup(undefined, () => index);
    const line = `order group ${action}: the group's exchange index is not known`;
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    index = 0;
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
    index = undefined;
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(s.orderGroupCall).toHaveBeenCalledTimes(1);
    expect(s.lines).toEqual([line, line]);
  });

  it("'not-found' on the saved index still confirms", async () => {
    const s = setup(async () => 'not-found', () => 3);
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
    expect(s.orderGroupCall).toHaveBeenCalledWith(action, GROUP_ID, 3, expect.anything());
  });

  it("'done' is confirmed", async () => {
    const s = setup(async () => 'done');
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
    expect(s.lines).toEqual([]);
  });

  it("'not-found' is confirmed and logged", async () => {
    const s = setup(async () => 'not-found');
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
    expect(s.lines).toEqual([`order group ${action}: Kalshi no longer has the group; counted as confirmed`]);
  });

  it.each(['no-key', 'failed', 'surprise'])("'%s' is retry", async (answer) => {
    const s = setup(async () => answer as Answer);
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
  });

  it('a rejection is retry', async () => {
    const s = setup(() => Promise.reject(new Error('boom')));
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
  });

  it('a synchronous throw is retry', async () => {
    const s = setup(() => {
      throw new Error('boom');
    });
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
  });

  it('a non-promise answer is handled', async () => {
    const s = setup((() => 'done') as unknown as GroupCaller['orderGroupCall']);
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
  });

  it('an aborted signal is retry with no call', async () => {
    const s = setup();
    const ctl = new AbortController();
    ctl.abort();
    expect(await pick(s.calls)(GROUP_ID, ctl.signal)).toBe('retry');
    expect(s.orderGroupCall).not.toHaveBeenCalled();
    expect(s.lines).toEqual([]);
  });

  it('an abort while the call is pending is retry at once, and the later settle is ignored', async () => {
    const d = deferred<Answer>();
    const s = setup(() => d.promise);
    const ctl = new AbortController();
    const result = pick(s.calls)(GROUP_ID, ctl.signal);
    let got: string | undefined;
    void result.then((r) => {
      got = r;
    });
    await tick();
    expect(got).toBeUndefined();
    ctl.abort();
    expect(await result).toBe('retry');
    d.resolve('not-found');
    await tick();
    expect(got).toBe('retry');
    // the late 'not-found' wrote no line
    expect(s.lines).toEqual([]);
  });

  it('an abort while pending ignores a later rejection', async () => {
    const d = deferred<Answer>();
    const s = setup(() => d.promise);
    const ctl = new AbortController();
    const result = pick(s.calls)(GROUP_ID, ctl.signal);
    ctl.abort();
    expect(await result).toBe('retry');
    d.reject(new Error('late'));
    await tick();
  });

  it('removes the abort listener once settled, and an abort after the settle has no effect', async () => {
    const d = deferred<Answer>();
    const s = setup(() => d.promise);
    const ctl = new AbortController();
    const add = vi.spyOn(ctl.signal, 'addEventListener');
    const remove = vi.spyOn(ctl.signal, 'removeEventListener');
    const result = pick(s.calls)(GROUP_ID, ctl.signal);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[0]).toBe('abort');
    d.resolve('done');
    expect(await result).toBe('confirmed');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0]?.[0]).toBe('abort');
    expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
    ctl.abort();
    expect(await result).toBe('confirmed');
  });

  it('removes the abort listener after a rejection and after a synchronous throw', async () => {
    for (const impl of [
      () => Promise.reject(new Error('x')),
      () => {
        throw new Error('x');
      },
    ] as GroupCaller['orderGroupCall'][]) {
      const s = setup(impl);
      const ctl = new AbortController();
      const remove = vi.spyOn(ctl.signal, 'removeEventListener');
      expect(await pick(s.calls)(GROUP_ID, ctl.signal)).toBe('retry');
      expect(remove).toHaveBeenCalledTimes(1);
    }
  });

  it('an abort while pending removes the listener once, whatever settles later', async () => {
    for (const late of ['reject', 'done', 'failed'] as const) {
      const d = deferred<Answer>();
      const s = setup(() => d.promise);
      const ctl = new AbortController();
      const remove = vi.spyOn(ctl.signal, 'removeEventListener');
      const result = pick(s.calls)(GROUP_ID, ctl.signal);
      ctl.abort();
      expect(await result).toBe('retry');
      expect(remove).toHaveBeenCalledTimes(1);
      if (late === 'reject') d.reject(new Error('late'));
      else d.resolve(late);
      await tick();
      expect(remove).toHaveBeenCalledTimes(1);
    }
  });

  it('no abort listener is removed when none was added', async () => {
    const s = setup();
    const aborted = new AbortController();
    aborted.abort();
    const removeAborted = vi.spyOn(aborted.signal, 'removeEventListener');
    expect(await pick(s.calls)(GROUP_ID, aborted.signal)).toBe('retry');
    expect(removeAborted).not.toHaveBeenCalled();

    s.setCaller(undefined);
    const live = new AbortController();
    const removeLive = vi.spyOn(live.signal, 'removeEventListener');
    expect(await pick(s.calls)(GROUP_ID, live.signal)).toBe('retry');
    expect(removeLive).not.toHaveBeenCalled();
  });

  it('a removal of the listener that throws is swallowed', async () => {
    const hung = Symbol('hung');
    for (const answer of ['done', 'not-found', 'failed'] as Answer[]) {
      const s = setup(async () => answer);
      const ctl = new AbortController();
      Object.defineProperty(ctl.signal, 'removeEventListener', {
        configurable: true,
        value: () => {
          throw new Error('cannot remove');
        },
      });
      const got = await Promise.race([
        pick(s.calls)(GROUP_ID, ctl.signal),
        new Promise<symbol>((r) => setTimeout(() => r(hung), 100)),
      ]);
      expect(got).toBe(answer === 'failed' ? 'retry' : 'confirmed');
    }
  });

  it('a synchronous throw from the call is retry and its error text is not logged', async () => {
    const s = setup(() => {
      throw new Error(`failed for ${GROUP_ID}`);
    });
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(s.orderGroupCall).toHaveBeenCalledTimes(1);
    expect(s.lines).toEqual([]);
  });

  it('a signal that throws while the call is set up is retry and never rejects', async () => {
    const boom = (): never => {
      throw new Error(`signal broke for ${GROUP_ID}`);
    };
    const signals: AbortSignal[] = [
      // the aborted getter throws
      {
        get aborted(): boolean {
          return boom();
        },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as AbortSignal,
      // adding the listener throws
      {
        aborted: false,
        addEventListener: boom,
        removeEventListener: () => undefined,
      } as unknown as AbortSignal,
    ];
    for (const signal of signals) {
      const s = setup();
      const settled = await pick(s.calls)(GROUP_ID, signal).then(
        (r) => ({ r }),
        (e: unknown) => ({ rejected: e }),
      );
      expect(settled).toEqual({ r: 'retry' });
      expect(s.orderGroupCall).not.toHaveBeenCalled();
      expect(s.lines).toEqual([]);
    }
  });

  it('a getter that returns undefined is retry, and its line is written once until a call is made', async () => {
    const s = setup();
    s.setCaller(undefined);
    const line = `order group ${action}: the keys are not available yet`;
    for (let i = 0; i < 3; i++) {
      expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    }
    expect(s.orderGroupCall).not.toHaveBeenCalled();
    expect(s.lines).toEqual([line]);
    // the key service appears: a call is made, and a later outage is logged again
    s.setCaller({ orderGroupCall: s.orderGroupCall, marginGroupCall: s.marginGroupCall });
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('confirmed');
    s.setCaller(undefined);
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(await pick(s.calls)(GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(s.lines).toEqual([line, line]);
  });

  it('a getter that throws is retry, logged once', async () => {
    const lines: string[] = [];
    const calls = createOrderGroupCalls({
      caller: () => {
        throw new Error('key service failed to start');
      },
      indexOf: () => INDEX,
      log: (l) => lines.push(l),
    });
    expect(await calls[action](GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(await calls[action](GROUP_ID, new AbortController().signal)).toBe('retry');
    expect(lines).toEqual([`order group ${action}: the keys are not available yet`]);
  });

  it('an aborted signal does not write the unavailable line', async () => {
    const s = setup();
    s.setCaller(undefined);
    const ctl = new AbortController();
    ctl.abort();
    expect(await pick(s.calls)(GROUP_ID, ctl.signal)).toBe('retry');
    expect(s.lines).toEqual([]);
  });

  it('a logger that throws harms nothing', async () => {
    const orderGroupCall = vi.fn(async (): Promise<Answer> => 'not-found');
    let caller: GroupCaller | undefined = { orderGroupCall, marginGroupCall: async () => 'failed' };
    const calls = createOrderGroupCalls({
      caller: () => caller,
      indexOf: () => INDEX,
      log: () => {
        throw new Error('disk full');
      },
    });
    expect(await calls[action](GROUP_ID, new AbortController().signal)).toBe('confirmed');
    caller = undefined;
    expect(await calls[action](GROUP_ID, new AbortController().signal)).toBe('retry');
  });

  it('no log line carries the group id', async () => {
    const lines: string[] = [];
    let caller: GroupCaller | undefined;
    let answer: Answer = 'not-found';
    const calls = createOrderGroupCalls({
      caller: () => caller,
      indexOf: () => INDEX,
      log: (l) => lines.push(l),
    });
    await calls[action](GROUP_ID, new AbortController().signal); // unavailable
    caller = { orderGroupCall: async () => answer, marginGroupCall: async () => answer };
    await calls[action](GROUP_ID, new AbortController().signal); // not-found
    for (answer of ['done', 'no-key', 'failed'] as Answer[]) await calls[action](GROUP_ID, new AbortController().signal);
    caller = {
      marginGroupCall: async () => 'failed',
      orderGroupCall: async () => {
        throw new Error(`failed for ${GROUP_ID}`);
      },
    };
    await calls[action](GROUP_ID, new AbortController().signal);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const l of lines) expect(l).not.toContain(GROUP_ID);
  });
});

describe('trigger and reset are independent', () => {
  it('each passes its own action', async () => {
    const s = setup();
    const sig = new AbortController().signal;
    await s.calls.trigger('a', sig);
    await s.calls.reset('b', sig);
    expect(s.orderGroupCall.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['trigger', 'a'],
      ['reset', 'b'],
    ]);
  });

  it('the unavailable line is kept per action', async () => {
    const s = setup();
    s.setCaller(undefined);
    const sig = new AbortController().signal;
    await s.calls.trigger('a', sig);
    await s.calls.reset('a', sig);
    await s.calls.trigger('a', sig);
    await s.calls.reset('a', sig);
    expect(s.lines).toEqual([
      'order group trigger: the keys are not available yet',
      'order group reset: the keys are not available yet',
    ]);
  });
});
