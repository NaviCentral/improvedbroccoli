import { describe, expect, it, vi } from 'vitest';
import type { AccountClient, AccountStateEvent } from '../account/account-client';
import { createSharedAccountClient } from './shared-account';

function fakeBase() {
  const subs: { fn: (e: AccountStateEvent) => void; stopped: boolean }[] = [];
  const base: AccountClient = {
    state(fn) {
      const sub = { fn, stopped: false };
      subs.push(sub);
      return () => {
        sub.stopped = true;
      };
    },
    cancel: vi.fn(async () => ({ kind: 'not-confirmed' }) as never),
  };
  return { base, subs };
}
const unavailable: AccountStateEvent = { kind: 'unavailable', message: 'x' };

describe('the shared account client', () => {
  it('fans one core subscription out to every listener', () => {
    const { base, subs } = fakeBase();
    const shared = createSharedAccountClient(base);
    const a = vi.fn();
    const b = vi.fn();
    shared.state(a);
    shared.state(b);
    expect(subs).toHaveLength(1);
    subs[0]!.fn(unavailable);
    expect(a).toHaveBeenCalledWith(unavailable);
    expect(b).toHaveBeenCalledWith(unavailable);
  });

  it('tells a late listener the latest state at once, and not one that a reset cleared', () => {
    const { base, subs } = fakeBase();
    const shared = createSharedAccountClient(base);
    shared.state(() => {});
    subs[0]!.fn(unavailable);
    const late = vi.fn();
    shared.state(late);
    expect(late).toHaveBeenCalledWith(unavailable);
    subs[0]!.fn({ kind: 'reset' });
    const later = vi.fn();
    shared.state(later);
    expect(later).not.toHaveBeenCalled();
  });

  it('ends the core subscription when the last listener stops, and starts a new one after', () => {
    const { base, subs } = fakeBase();
    const shared = createSharedAccountClient(base);
    const stopA = shared.state(() => {});
    const stopB = shared.state(() => {});
    stopA();
    stopA();
    expect(subs[0]!.stopped).toBe(false);
    stopB();
    expect(subs[0]!.stopped).toBe(true);
    shared.state(() => {});
    expect(subs).toHaveLength(2);
  });

  it('keeps hearing when one listener throws, and cancels as the original does', async () => {
    const { base, subs } = fakeBase();
    const shared = createSharedAccountClient(base);
    const b = vi.fn();
    shared.state(() => {
      throw new Error('x');
    });
    shared.state(b);
    subs[0]!.fn(unavailable);
    expect(b).toHaveBeenCalled();
    await shared.cancel('k');
    expect(base.cancel).toHaveBeenCalledWith('k');
  });
});
