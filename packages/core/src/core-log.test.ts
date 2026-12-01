// The core's log line (core-log.ts): a diagnostic to main, the core's own console only when main can't be told.
import { describe, expect, it, vi } from 'vitest';
import { createCoreLog } from './core-log';

describe("the core's log line", () => {
  it('posts a diagnostic to main and prints nothing itself', () => {
    const postMessage = vi.fn();
    const fallback = vi.fn();
    createCoreLog({ postMessage }, fallback)('init: production');
    expect(postMessage).toHaveBeenCalledWith({ type: 'diagnostic', detail: 'init: production' });
    expect(fallback).not.toHaveBeenCalled();
  });

  it('falls back to the console, with the same text as before, when the post throws or there is no port', () => {
    const fallback = vi.fn();
    createCoreLog({ postMessage: () => { throw new Error('closed'); } }, fallback)('init: production');
    createCoreLog(undefined, fallback)('kill switch: stopping; cancelling the resting orders');
    expect(fallback.mock.calls).toEqual([['[core] init: production'], ['[core] kill switch: stopping; cancelling the resting orders']]);
  });
});
