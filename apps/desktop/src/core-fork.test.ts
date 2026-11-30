import { describe, expect, it } from 'vitest';
import type { MainToCore } from '@improvedbroccoli/protocol';
import { forkCore } from './core-fork';
import type { ChildLike } from './core-supervisor';

type Init = Extract<MainToCore, { type: 'init' }>;
// The tests only compare it by identity, so any object stands in for the real init message.
const init = { type: 'init' } as unknown as Init;

function fakeChild(calls: string[], opts: { postThrows?: boolean; killThrows?: boolean } = {}) {
  const messages: unknown[] = [];
  const child: ChildLike = {
    postMessage(message) {
      calls.push('post');
      if (opts.postThrows) throw new Error('post failed');
      messages.push(message);
    },
    kill() {
      calls.push('kill');
      if (opts.killThrows) throw new Error('kill failed');
      return true;
    },
    on() {
      return undefined;
    },
  };
  return { child, messages };
}

describe('forkCore', () => {
  it('spawns, then posts init, attaches and reports the start, in that order, and returns the child', () => {
    const calls: string[] = [];
    const { child } = fakeChild(calls);
    const result = forkCore({
      spawn: () => (calls.push('spawn'), child),
      init,
      attach: (c) => {
        expect(c).toBe(child);
        calls.push('attach');
      },
      started: () => calls.push('started'),
    });
    expect(result).toBe(child);
    expect(calls).toEqual(['spawn', 'post', 'attach', 'started']);
  });

  it('posts init as the first message the child sees', () => {
    const calls: string[] = [];
    const { child, messages } = fakeChild(calls);
    forkCore({ spawn: () => child, init, attach: () => undefined, started: () => undefined });
    expect(messages).toEqual([init]);
    expect(messages[0]).toBe(init);
  });

  it('kills the child and rethrows when init cannot be posted', () => {
    const calls: string[] = [];
    const { child } = fakeChild(calls, { postThrows: true });
    expect(() =>
      forkCore({ spawn: () => child, init, attach: () => calls.push('attach'), started: () => calls.push('started') }),
    ).toThrow('post failed');
    expect(calls).toEqual(['post', 'kill']);
  });

  it('kills the child and rethrows when attaching the port throws', () => {
    const calls: string[] = [];
    const { child } = fakeChild(calls);
    expect(() =>
      forkCore({
        spawn: () => child,
        init,
        attach: () => {
          calls.push('attach');
          throw new Error('attach failed');
        },
        started: () => calls.push('started'),
      }),
    ).toThrow('attach failed');
    expect(calls).toEqual(['post', 'attach', 'kill']);
  });

  it('kills the child and rethrows when reporting the start throws', () => {
    const calls: string[] = [];
    const { child } = fakeChild(calls);
    expect(() =>
      forkCore({
        spawn: () => child,
        init,
        attach: () => calls.push('attach'),
        started: () => {
          calls.push('started');
          throw new Error('started failed');
        },
      }),
    ).toThrow('started failed');
    expect(calls).toEqual(['post', 'attach', 'started', 'kill']);
  });

  it('rethrows the original error even when the kill throws too', () => {
    const calls: string[] = [];
    const { child } = fakeChild(calls, { killThrows: true });
    expect(() =>
      forkCore({
        spawn: () => child,
        init,
        attach: () => {
          throw new Error('attach failed');
        },
        started: () => calls.push('started'),
      }),
    ).toThrow('attach failed');
    expect(calls).toEqual(['post', 'kill']);
  });

  it('kills nothing when the spawn itself throws', () => {
    const calls: string[] = [];
    expect(() =>
      forkCore({
        spawn: () => {
          calls.push('spawn');
          throw new Error('spawn failed');
        },
        init,
        attach: () => calls.push('attach'),
        started: () => calls.push('started'),
      }),
    ).toThrow('spawn failed');
    expect(calls).toEqual(['spawn']);
  });
});
