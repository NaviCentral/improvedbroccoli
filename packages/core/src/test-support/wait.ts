/** Waiting helpers for tests (test-only). */
import { vi } from 'vitest';

/**
 * Polls `cond` (sync or async) with a setImmediate yield between tries (a short setTimeout is rounded up to ~15.6 ms
 * on Windows), until it is true or `ms` have passed overall, then throws "timed out waiting for <what>".
 */
export async function until(cond: () => boolean | Promise<boolean>, what = 'the condition', ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Retries `check` (sync or async) until it stops throwing, with a setImmediate yield between tries, for up to `ms`; rethrows its last
 * error. For waiting on `expect(...)` assertions; a stand-in for `vi.waitFor`, whose 50 ms polling interval is paid in full.
 */
export async function eventually(check: () => unknown, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await check();
      return;
    } catch (e) {
      if (Date.now() >= deadline) throw e;
      await new Promise<void>((r) => setImmediate(r));
    }
  }
}

/** One macrotask turn: everything already queued (promise callbacks, immediates) has run when it resolves. Real timers only. */
export const settle = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 0));

/** For files on fake timers: runs what is due now and the promise callbacks it starts, without moving the clock. */
export const flushFake = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};
