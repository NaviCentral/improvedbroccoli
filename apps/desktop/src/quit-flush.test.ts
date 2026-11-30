import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForFlush } from './quit-flush';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('waiting for the page to save before a quit', () => {
  it('resolves as soon as the page answers, and stops listening', async () => {
    let answer: (() => void) | undefined;
    const stopped = vi.fn();
    const ask = vi.fn();
    const result = waitForFlush({ ask, onAnswer: (cb) => ((answer = cb), stopped), capMs: 1000 });
    expect(ask).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    answer!();
    expect(await result).toBe('answered');
    expect(stopped).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0); // the cap timer is gone
  });

  it('gives up after the cap when the page never answers', async () => {
    const result = waitForFlush({ ask: () => undefined, onAnswer: () => () => undefined, capMs: 1000 });
    let done = false;
    void result.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await result).toBe('timeout');
  });

  it('does not wait when the window is already gone (asking throws)', async () => {
    const stopped = vi.fn();
    const result = waitForFlush({
      ask: () => {
        throw new Error('Object has been destroyed');
      },
      onAnswer: () => stopped,
      capMs: 1000,
    });
    expect(await result).toBe('timeout');
    expect(stopped).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an answer that comes while asking is not lost', async () => {
    const result = waitForFlush({
      ask: () => undefined,
      onAnswer: (cb) => {
        queueMicrotask(cb);
        return () => undefined;
      },
      capMs: 1000,
    });
    expect(await result).toBe('answered');
  });

  it('a second answer, or an answer after the cap, changes nothing', async () => {
    let answer: (() => void) | undefined;
    const result = waitForFlush({ ask: () => undefined, onAnswer: (cb) => ((answer = cb), () => undefined), capMs: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(await result).toBe('timeout');
    answer!();
    answer!();
    expect(vi.getTimerCount()).toBe(0);
  });
});
