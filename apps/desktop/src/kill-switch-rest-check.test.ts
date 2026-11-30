import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createRestCheck } from './kill-switch-rest-check';

type Sent = { type: 'rest-check'; id: number; groups: string[] };

const L_NOT_READY = 're-arm check: the core is not ready';
const L_ABORTED_EARLY = 're-arm check: given up before it was asked';
const L_TIMEOUT = 're-arm check: the core did not answer in time';
const L_SEND = 're-arm check: the core could not be asked';
const L_DROPPED = 're-arm check: an answer came for no check that is waiting; dropped';
const L_UNREADABLE = 're-arm check: an answer that could not be read counts as not checked';
const L_GONE = 're-arm check: the core is gone; the check was not made';
const L_HANDLE = 're-arm check: an answer could not be handled';

/** Lets the awaits inside a check settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(
  o: {
    ready?: boolean | 'throws';
    send?: (m: Sent) => void;
    log?: (line: string) => void;
  } = {},
) {
  const logs: string[] = [];
  const sent: Sent[] = [];
  const send = vi.fn((m: Sent) => {
    sent.push(m);
    o.send?.(m);
  });
  const coreReady = vi.fn(() => {
    if (o.ready === 'throws') throw new Error('no core');
    return o.ready ?? true;
  });
  const rc = createRestCheck({
    send,
    coreReady,
    log: (line) => {
      logs.push(line);
      o.log?.(line);
    },
  });
  const answer = (id: unknown, outcome: unknown): void => rc.onCoreMessage({ type: 'rest-check-result', id, outcome });
  return { rc, send, sent, coreReady, logs, answer };
}

/** Tracks whether a promise has settled, without awaiting it. */
function track<T>(p: Promise<T>): { value: () => T | undefined; settled: () => boolean } {
  let v: T | undefined;
  let s = false;
  void p.then((x) => {
    v = x;
    s = true;
  });
  return { value: () => v, settled: () => s };
}

describe('a core that is not ready', () => {
  it('is unchecked with its line and nothing sent', async () => {
    const t = setup({ ready: false });
    const out = await t.rc.check(['g1'], new AbortController().signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_NOT_READY]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('a coreReady that throws is the same', async () => {
    const t = setup({ ready: 'throws' });
    const out = await t.rc.check(['g1'], new AbortController().signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_NOT_READY]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('a coreReady that returns something other than true is not ready', async () => {
    const t = setup();
    t.coreReady.mockReturnValue('yes' as unknown as boolean);
    const out = await t.rc.check(['g1'], new AbortController().signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_NOT_READY]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('does not use up an ID', async () => {
    const t = setup({ ready: false });
    await t.rc.check(['g1'], new AbortController().signal);
    t.coreReady.mockReturnValue(true);
    void t.rc.check(['g1'], new AbortController().signal);
    expect(t.sent.map((m) => m.id)).toEqual([1]);
  });
});

describe('a signal already aborted', () => {
  it('is unchecked with its line, nothing sent, and coreReady not asked', async () => {
    const t = setup();
    const ac = new AbortController();
    ac.abort();
    const out = await t.rc.check(['g1'], ac.signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_ABORTED_EARLY]);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.coreReady).not.toHaveBeenCalled();
  });

  it('is the same when the core is not ready (the abort line comes first)', async () => {
    const t = setup({ ready: false });
    const ac = new AbortController();
    ac.abort();
    const out = await t.rc.check([], ac.signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_ABORTED_EARLY]);
    expect(t.coreReady).not.toHaveBeenCalled();
  });
});

describe('the send', () => {
  it('is rest-check with the ID and the groups', () => {
    const t = setup();
    void t.rc.check(['g1', 'g2'], new AbortController().signal);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send).toHaveBeenCalledWith({ type: 'rest-check', id: 1, groups: ['g1', 'g2'] });
    expect(t.logs).toEqual([]);
  });

  it('sends the groups as a copy', () => {
    const t = setup();
    const groups = ['g1', 'g2'];
    void t.rc.check(groups, new AbortController().signal);
    const msg = t.sent[0]!;
    expect(msg.groups).not.toBe(groups);
    groups.push('g3');
    groups[0] = 'changed';
    expect(msg.groups).toEqual(['g1', 'g2']);
  });

  it('sends an empty group list as an empty list', () => {
    const t = setup();
    void t.rc.check([], new AbortController().signal);
    expect(t.sent).toEqual([{ type: 'rest-check', id: 1, groups: [] }]);
  });

  it('IDs start at 1 and count up across checks', async () => {
    const t = setup();
    const a = t.rc.check(['a'], new AbortController().signal);
    t.answer(1, 'none');
    await a;
    const b = t.rc.check(['b'], new AbortController().signal);
    t.answer(2, 'none');
    await b;
    void t.rc.check(['c'], new AbortController().signal);
    expect(t.sent.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('IDs keep counting after a check was given up', async () => {
    const t = setup();
    const ac = new AbortController();
    const a = t.rc.check(['a'], ac.signal);
    ac.abort();
    await a;
    void t.rc.check(['b'], new AbortController().signal);
    expect(t.sent.map((m) => m.id)).toEqual([1, 2]);
  });
});

describe('the answers', () => {
  it('none is given as none', async () => {
    const t = setup();
    const p = t.rc.check(['g'], new AbortController().signal);
    t.answer(1, 'none');
    expect(await p).toBe('none');
    expect(t.logs).toEqual([]);
  });

  it('rests is given as rests', async () => {
    const t = setup();
    const p = t.rc.check(['g'], new AbortController().signal);
    t.answer(1, 'rests');
    expect(await p).toBe('rests');
    expect(t.logs).toEqual([]);
  });

  it('unchecked is given as unchecked, with no "could not be read" line', async () => {
    const t = setup();
    const p = t.rc.check(['g'], new AbortController().signal);
    t.answer(1, 'unchecked');
    expect(await p).toBe('unchecked');
    expect(t.logs).toEqual([]);
  });

  it.each([
    ['a number', 5],
    ['zero', 0],
    ['undefined', undefined],
    ['null', null],
    ['NONE', 'NONE'],
    ['Rests', 'Rests'],
    ['an empty string', ''],
    ['an object', { outcome: 'none' }],
    ['an array', ['none']],
    ['true', true],
  ])('an answer that is %s is unchecked, with the could-not-be-read line', async (_name, outcome) => {
    const t = setup();
    const p = t.rc.check(['g'], new AbortController().signal);
    t.answer(1, outcome);
    expect(await p).toBe('unchecked');
    expect(t.logs).toEqual([L_UNREADABLE]);
  });

  it('an answer settles once: a second answer for the same ID is dropped', async () => {
    const t = setup();
    const p = t.rc.check(['g'], new AbortController().signal);
    t.answer(1, 'none');
    expect(await p).toBe('none');
    t.answer(1, 'rests');
    expect(t.logs).toEqual([L_DROPPED]);
  });

  it('a later abort after the answer changes nothing and logs nothing', async () => {
    const t = setup();
    const ac = new AbortController();
    const p = t.rc.check(['g'], ac.signal);
    t.answer(1, 'rests');
    expect(await p).toBe('rests');
    ac.abort();
    await settle();
    expect(t.logs).toEqual([]);
  });
});

describe('an answer that is not waited for', () => {
  it('for an ID never sent is dropped with its line', () => {
    const t = setup();
    t.answer(7, 'none');
    expect(t.logs).toEqual([L_DROPPED]);
  });

  it('for an ID never sent leaves a waiting check waiting', async () => {
    const t = setup();
    const p = track(t.rc.check(['g'], new AbortController().signal));
    t.answer(2, 'none');
    t.answer(0, 'none');
    await settle();
    expect(p.settled()).toBe(false);
    expect(t.logs).toEqual([L_DROPPED, L_DROPPED]);
    t.answer(1, 'rests');
    await settle();
    expect(p.value()).toBe('rests');
  });

  it('with a string ID is dropped, even when it reads as a pending number', async () => {
    const t = setup();
    const p = track(t.rc.check(['g'], new AbortController().signal));
    t.answer('1', 'none');
    await settle();
    expect(p.settled()).toBe(false);
    expect(t.logs).toEqual([L_DROPPED]);
  });

  it('with no ID is dropped', async () => {
    const t = setup();
    const p = track(t.rc.check(['g'], new AbortController().signal));
    t.rc.onCoreMessage({ type: 'rest-check-result', outcome: 'none' } as unknown as Parameters<typeof t.rc.onCoreMessage>[0]);
    t.answer(undefined, 'none');
    t.answer(null, 'none');
    t.answer(Number.NaN, 'none');
    await settle();
    expect(p.settled()).toBe(false);
    expect(t.logs).toEqual([L_DROPPED, L_DROPPED, L_DROPPED, L_DROPPED]);
  });

  it('does not log the could-not-be-read line for an unwaited answer with a bad outcome', () => {
    const t = setup();
    t.answer(9, 'garbage');
    expect(t.logs).toEqual([L_DROPPED]);
  });
});

describe('the signal aborted after the send', () => {
  it('is unchecked with the did-not-answer line', async () => {
    const t = setup();
    const ac = new AbortController();
    const p = t.rc.check(['g'], ac.signal);
    expect(t.send).toHaveBeenCalledTimes(1);
    ac.abort();
    expect(await p).toBe('unchecked');
    expect(t.logs).toEqual([L_TIMEOUT]);
  });

  it('a later answer for that ID is dropped', async () => {
    const t = setup();
    const ac = new AbortController();
    const p = t.rc.check(['g'], ac.signal);
    ac.abort();
    expect(await p).toBe('unchecked');
    t.answer(1, 'none');
    expect(t.logs).toEqual([L_TIMEOUT, L_DROPPED]);
  });

  it('settles once: a second abort event or onCoreGone adds nothing', async () => {
    const t = setup();
    const ac = new AbortController();
    const p = t.rc.check(['g'], ac.signal);
    ac.abort();
    await p;
    t.rc.onCoreGone();
    expect(t.logs).toEqual([L_TIMEOUT]);
  });

  it('aborting one check leaves another waiting', async () => {
    const t = setup();
    const ac1 = new AbortController();
    const a = t.rc.check(['a'], ac1.signal);
    const b = track(t.rc.check(['b'], new AbortController().signal));
    ac1.abort();
    expect(await a).toBe('unchecked');
    await settle();
    expect(b.settled()).toBe(false);
    t.answer(2, 'rests');
    await settle();
    expect(b.value()).toBe('rests');
    expect(t.logs).toEqual([L_TIMEOUT]);
  });
});

describe('a send that throws', () => {
  it('is unchecked with the could-not-be-asked line', async () => {
    const t = setup({
      send: () => {
        throw new Error('pipe closed');
      },
    });
    const out = await t.rc.check(['g'], new AbortController().signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_SEND]);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('leaves the ID no longer waiting', async () => {
    const t = setup({
      send: () => {
        throw new Error('pipe closed');
      },
    });
    await t.rc.check(['g'], new AbortController().signal);
    t.answer(1, 'none');
    expect(t.logs).toEqual([L_SEND, L_DROPPED]);
    t.rc.onCoreGone();
    expect(t.logs).toEqual([L_SEND, L_DROPPED]);
  });

  it('a later abort of that signal adds nothing', async () => {
    const t = setup({
      send: () => {
        throw new Error('pipe closed');
      },
    });
    const ac = new AbortController();
    await t.rc.check(['g'], ac.signal);
    ac.abort();
    expect(t.logs).toEqual([L_SEND]);
  });

  it('the next check gets the next ID', async () => {
    let fail = true;
    const t = setup({
      send: () => {
        if (fail) throw new Error('pipe closed');
      },
    });
    await t.rc.check(['g'], new AbortController().signal);
    fail = false;
    const p = t.rc.check(['g'], new AbortController().signal);
    expect(t.sent.map((m) => m.id)).toEqual([1, 2]);
    t.answer(2, 'none');
    expect(await p).toBe('none');
  });
});

describe('onCoreGone', () => {
  it('settles every waiting check as unchecked, with one line', async () => {
    const t = setup();
    const a = t.rc.check(['a'], new AbortController().signal);
    const b = t.rc.check(['b'], new AbortController().signal);
    const c = t.rc.check(['c'], new AbortController().signal);
    t.rc.onCoreGone();
    expect(await Promise.all([a, b, c])).toEqual(['unchecked', 'unchecked', 'unchecked']);
    expect(t.logs).toEqual([L_GONE]);
  });

  it('with none waiting, logs nothing', () => {
    const t = setup();
    t.rc.onCoreGone();
    expect(t.logs).toEqual([]);
  });

  it('after every check was answered, logs nothing', async () => {
    const t = setup();
    const p = t.rc.check(['a'], new AbortController().signal);
    t.answer(1, 'none');
    await p;
    t.rc.onCoreGone();
    expect(t.logs).toEqual([]);
  });

  it('a later answer for a settled ID is dropped', async () => {
    const t = setup();
    const p = t.rc.check(['a'], new AbortController().signal);
    t.rc.onCoreGone();
    expect(await p).toBe('unchecked');
    t.answer(1, 'rests');
    expect(t.logs).toEqual([L_GONE, L_DROPPED]);
  });

  it('a second call right after logs nothing more', async () => {
    const t = setup();
    const p = t.rc.check(['a'], new AbortController().signal);
    t.rc.onCoreGone();
    t.rc.onCoreGone();
    await p;
    expect(t.logs).toEqual([L_GONE]);
  });

  it('a check made after the core is gone, and ready again, is asked afresh with a new ID', async () => {
    const t = setup();
    const a = t.rc.check(['a'], new AbortController().signal);
    t.rc.onCoreGone();
    await a;
    const b = t.rc.check(['b'], new AbortController().signal);
    expect(t.sent.map((m) => m.id)).toEqual([1, 2]);
    t.answer(1, 'none');
    t.answer(2, 'rests');
    expect(await b).toBe('rests');
    expect(t.logs).toEqual([L_GONE, L_DROPPED]);
  });
});

describe('several checks at once', () => {
  it('are answered each by its own ID, in any order', async () => {
    const t = setup();
    const a = t.rc.check(['a'], new AbortController().signal);
    const b = t.rc.check(['b'], new AbortController().signal);
    const c = t.rc.check(['c'], new AbortController().signal);
    expect(t.sent).toEqual([
      { type: 'rest-check', id: 1, groups: ['a'] },
      { type: 'rest-check', id: 2, groups: ['b'] },
      { type: 'rest-check', id: 3, groups: ['c'] },
    ]);
    t.answer(3, 'rests');
    t.answer(1, 'none');
    t.answer(2, 'unchecked');
    expect(await Promise.all([a, b, c])).toEqual(['none', 'unchecked', 'rests']);
    expect(t.logs).toEqual([]);
  });

  it('answering one leaves the others waiting', async () => {
    const t = setup();
    const a = track(t.rc.check(['a'], new AbortController().signal));
    const b = track(t.rc.check(['b'], new AbortController().signal));
    t.answer(2, 'none');
    await settle();
    expect(a.settled()).toBe(false);
    expect(b.value()).toBe('none');
  });
});

describe('robustness', () => {
  it('a throwing logger harms nothing: not-ready, aborted, send failure, timeout, drops and gone', async () => {
    const log = vi.fn(() => {
      throw new Error('log broke');
    });
    const t = setup({ log });

    const notReadyCore = setup({ ready: false, log });
    expect(await notReadyCore.rc.check(['g'], new AbortController().signal)).toBe('unchecked');

    const early = new AbortController();
    early.abort();
    expect(await t.rc.check(['g'], early.signal)).toBe('unchecked');

    const ac = new AbortController();
    const timed = t.rc.check(['g'], ac.signal);
    ac.abort();
    expect(await timed).toBe('unchecked');

    expect(() => t.answer(99, 'none')).not.toThrow();

    const answered = t.rc.check(['g'], new AbortController().signal);
    expect(() => t.answer(2, 'garbage')).not.toThrow();
    expect(await answered).toBe('unchecked');

    const good = t.rc.check(['g'], new AbortController().signal);
    t.answer(3, 'rests');
    expect(await good).toBe('rests');

    const gone = t.rc.check(['g'], new AbortController().signal);
    expect(() => t.rc.onCoreGone()).not.toThrow();
    expect(await gone).toBe('unchecked');

    const failing = setup({
      log,
      send: () => {
        throw new Error('x');
      },
    });
    expect(await failing.rc.check(['g'], new AbortController().signal)).toBe('unchecked');
    expect(log).toHaveBeenCalled();
  });

  it('check never rejects: groups that throw while copied', async () => {
    const t = setup();
    const bad = {
      [Symbol.iterator]() {
        throw new Error('not iterable');
      },
    } as unknown as readonly string[];
    const out = await t.rc.check(bad, new AbortController().signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_SEND]);
    expect(t.send).not.toHaveBeenCalled();
    t.answer(1, 'none');
    expect(t.logs).toEqual([L_SEND, L_DROPPED]);
  });

  it('check never rejects: a signal whose addEventListener throws', async () => {
    const t = setup();
    const signal = {
      aborted: false,
      addEventListener: () => {
        throw new Error('no listeners');
      },
    } as unknown as AbortSignal;
    const out = await t.rc.check(['g'], signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_SEND]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('check never rejects: a signal whose aborted getter throws', async () => {
    const t = setup();
    const signal = {
      get aborted(): boolean {
        throw new Error('no state');
      },
      addEventListener: () => undefined,
    } as unknown as AbortSignal;
    const out = await t.rc.check(['g'], signal);
    expect(out).toBe('unchecked');
    expect(t.logs).toEqual([L_SEND]);
  });

  it('onCoreMessage does not throw for a message whose id getter throws, and logs its line', () => {
    const t = setup();
    const msg = {
      type: 'rest-check-result',
      get id(): unknown {
        throw new Error('id getter');
      },
      outcome: 'none',
    } as { type: 'rest-check-result'; id: unknown; outcome: unknown };
    expect(() => t.rc.onCoreMessage(msg)).not.toThrow();
    expect(t.logs).toEqual([L_HANDLE]);
  });

  it('onCoreMessage does not throw for a message whose outcome getter throws, and the check stays waiting', async () => {
    const t = setup();
    const p = track(t.rc.check(['g'], new AbortController().signal));
    const msg = {
      type: 'rest-check-result',
      id: 1,
      get outcome(): unknown {
        throw new Error('outcome getter');
      },
    } as { type: 'rest-check-result'; id: unknown; outcome: unknown };
    expect(() => t.rc.onCoreMessage(msg)).not.toThrow();
    await settle();
    expect(t.logs).toEqual([L_HANDLE]);
    expect(p.settled()).toBe(false);
    t.answer(1, 'none');
    await settle();
    expect(p.value()).toBe('none');
  });

  it('onCoreMessage does not throw for null, undefined or a non-object message', () => {
    const t = setup();
    const call = (m: unknown): void => t.rc.onCoreMessage(m as Parameters<typeof t.rc.onCoreMessage>[0]);
    expect(() => call(null)).not.toThrow();
    expect(() => call(undefined)).not.toThrow();
    expect(() => call(5)).not.toThrow();
    expect(t.logs).toEqual([L_HANDLE, L_HANDLE, L_DROPPED]);
  });

  it('onCoreMessage does not throw when the logger throws as well as the message', () => {
    const t = setup({
      log: () => {
        throw new Error('log broke');
      },
    });
    const msg = {
      type: 'rest-check-result',
      get id(): unknown {
        throw new Error('id getter');
      },
      outcome: 'none',
    } as { type: 'rest-check-result'; id: unknown; outcome: unknown };
    expect(() => t.rc.onCoreMessage(msg)).not.toThrow();
  });
});

/** Source text without its comments (as order-group-reports.test.ts does), for the pins that read main.ts. */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/[ \t]+$/gm, '');
}

/** Every run of whitespace as one space, so a reflow by the formatter does not matter. */
const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

describe('answers and aborts that come during the send', () => {
  it('an answer given during the send itself is taken: the check waits for its ID before it sends', async () => {
    let s: ReturnType<typeof setup> | undefined;
    s = setup({ send: (m) => s?.answer(m.id, 'rests') });
    const out = track(s.rc.check(['g1'], new AbortController().signal));
    await settle();
    expect(out.settled()).toBe(true);
    expect(out.value()).toBe('rests');
    expect(s.logs).toEqual([]);
  });

  it('a signal aborted during the send itself ends the check: it listens before it sends', async () => {
    const c = new AbortController();
    const s = setup({ send: () => c.abort() });
    const out = track(s.rc.check(['g1'], c.signal));
    await settle();
    expect(out.settled()).toBe(true);
    expect(out.value()).toBe('unchecked');
    expect(s.logs).toEqual([L_TIMEOUT]);
  });
});

describe('a check that ends before it has an ID', () => {
  it('leaves the check waiting under ID 1 alone', async () => {
    let ready = true;
    const logs: string[] = [];
    const sent: Sent[] = [];
    const rc = createRestCheck({ send: (m) => sent.push(m), coreReady: () => ready, log: (line) => logs.push(line) });
    const first = track(rc.check(['g1'], new AbortController().signal));
    expect(sent.map((m) => m.id)).toEqual([1]);
    ready = false;
    expect(await rc.check(['g1'], new AbortController().signal)).toBe('unchecked'); // ends with no ID of its own
    rc.onCoreMessage({ type: 'rest-check-result', id: 1, outcome: 'none' });
    await settle();
    expect(first.value()).toBe('none');
    expect(logs).toEqual([L_NOT_READY]);
  });
});

describe('main.ts wiring of the re-arm check', () => {
  const stripped = stripComments(readFileSync(new URL('./main.ts', import.meta.url), 'utf8'));
  const flat = squash(stripped);

  it('restCheck is declared, undefined until built', () => {
    expect(flat.match(/let restCheck: RestCheck \| undefined;/g)).toHaveLength(1);
  });

  it("the supervisor's onExit tells the check first, before the shutdown wait and the key service", () => {
    expect(flat.match(/restCheck\?\.onCoreGone\(\);/g)).toHaveLength(1);
    expect(flat.match(/onExit: \(_code, next\) => \{/g)).toHaveLength(1);
    const at = flat.indexOf('onExit: (_code, next) => {');
    expect(at).toBeGreaterThan(-1);
    const body = flat.slice(at + 'onExit: (_code, next) => {'.length).trimStart();
    expect(body.startsWith('restCheck?.onCoreGone(); coreShutdownDone?.(); keyService?.onCoreGone();')).toBe(true);
  });

  it("handleCoreMessage hands the core's rest-check-result to the check, then breaks", () => {
    const handler = stripped.match(/function handleCoreMessage\([\s\S]*?\n {2}\}\n/)?.[0] ?? '';
    expect(handler).not.toBe('');
    expect(flat.match(/restCheck\?\.onCoreMessage\(msg\);/g)).toHaveLength(1);
    expect(squash(handler)).toContain("case 'rest-check-result': restCheck?.onCoreMessage(msg); break;");
  });

  it('the check is built once, with the send, the readiness test and main log lines, and kept before the kill switch is built', () => {
    expect(stripped.match(/createRestCheck\(\{/g)).toHaveLength(1);
    expect(stripped.match(/createKillSwitch\(\{/g)).toHaveLength(1);
    const rests = stripped.indexOf('createRestCheck({');
    const ks = stripped.indexOf('createKillSwitch({');
    expect(rests).toBeGreaterThan(-1);
    expect(ks).toBeGreaterThan(rests);
    const block = squash(stripped.slice(rests, stripped.indexOf('});', rests)));
    expect(block).toContain('send: (m) => supervisor.send(m),');
    expect(block).toContain("coreReady: () => coreState.state === 'ready' && supervisor.current !== undefined,");
    expect(block).toContain('log: (line) => console.log(`[main] ${line}`),');
    expect(squash(stripped.slice(Math.max(0, rests - 20), rests))).toMatch(/const rests =$/);
    const assigned = stripped.indexOf('restCheck = rests;');
    expect(assigned).toBeGreaterThan(rests);
    expect(assigned).toBeLessThan(ks);
    expect(stripped.match(/restCheck = rests;/g)).toHaveLength(1);
  });

  it('the kill switch checks through the check, and a quit that began during it is not re-armed', () => {
    const ks = stripped.indexOf('createKillSwitch({');
    const end = stripped.indexOf('killSwitch = built;', ks);
    expect(ks).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(ks);
    const options = squash(stripped.slice(ks, end));
    const head = 'checkNothingRests: async (groups, signal) => {';
    expect(options.split(head)).toHaveLength(2);
    const at = options.indexOf(head);
    expect(at).toBeGreaterThan(-1);
    expect(options.slice(at)).toContain(
      head +
        ' const answer = await rests.check(groups, signal);' +
        ' if (quitBegun()) {' +
        " console.log('[main] re-arm check: a quit began during the check; not re-armed');" +
        " return 'unchecked';" +
        ' }' +
        ' return answer;' +
        ' },',
    );
    expect(options).not.toContain('(groups, signal) => rests.check(groups, signal)');
    expect(options.match(/checkNothingRests:/g)).toHaveLength(1);
  });
});
