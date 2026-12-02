import { describe, expect, it } from 'vitest';
import type { KeyStatus, KeysApi } from '@improvedbroccoli/protocol';
import { followKeyStatus } from './follow-key-status';

function status(fingerprint: string): KeyStatus {
  return {
    environment: 'production',
    capability: 'read-only',
    readFingerprint: fingerprint,
    tradingFingerprint: null,
    attestation: { level: 'unknown', expiresAt: null, checkedAt: null },
    problem: null,
    synthetic: false,
    syntheticKeyId: null,
    makesTradingKey: true,
  };
}

interface Fake {
  keys: KeysApi;
  emit(s: KeyStatus): void;
  listeners: number;
  statusCalls: number;
}

/** A fake `keys` whose `status()` answers when the test says so. */
function fake(opts: { onChange?: 'throw' | 'ok'; statusImpl?: () => Promise<KeyStatus | null> } = {}): Fake {
  const listeners = new Set<(s: KeyStatus) => void>();
  const f: Fake = {
    emit: (s) => listeners.forEach((l) => l(s)),
    get listeners() {
      return listeners.size;
    },
    statusCalls: 0,
    keys: {
      status: () => {
        f.statusCalls += 1;
        return opts.statusImpl ? opts.statusImpl() : Promise.resolve(status('read'));
      },
      bootstrap: () => Promise.reject(new Error('unused')),
      remove: () => Promise.reject(new Error('unused')),
      makePerpsSubaccount: () => Promise.reject(new Error('unused')),
      openAttestationPage: () => Promise.resolve(),
      onChange: (l) => {
        if (opts.onChange === 'throw') throw new Error('no subscribe');
        listeners.add(l);
        return () => listeners.delete(l);
      },
      onProgress: () => () => undefined,
    },
  };
  return f;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('followKeyStatus', () => {
  it('applies the status read at start', async () => {
    const f = fake();
    const seen: string[] = [];
    followKeyStatus(f.keys, (s) => seen.push(s.readFingerprint ?? ''));
    await tick();
    expect(seen).toEqual(['read']);
  });

  it('applies every change', async () => {
    const f = fake();
    const seen: string[] = [];
    followKeyStatus(f.keys, (s) => seen.push(s.readFingerprint ?? ''));
    await tick();
    f.emit(status('aaaa'));
    f.emit(status('bbbb'));
    expect(seen).toEqual(['read', 'aaaa', 'bbbb']);
  });

  it('a change that arrives before the read answers wins', async () => {
    let answer: (s: KeyStatus | null) => void = () => undefined;
    const f = fake({ statusImpl: () => new Promise((r) => (answer = r)) });
    const seen: string[] = [];
    followKeyStatus(f.keys, (s) => seen.push(s.readFingerprint ?? ''));
    await tick();
    f.emit(status('newer'));
    answer(status('older'));
    await tick();
    expect(seen).toEqual(['newer']);
  });

  it('stays unknown when the read is rejected, or throws', async () => {
    const seen: KeyStatus[] = [];
    followKeyStatus(fake({ statusImpl: () => Promise.reject(new Error('no')) }).keys, (s) => seen.push(s));
    followKeyStatus(
      fake({
        statusImpl: () => {
          throw new Error('no function');
        },
      }).keys,
      (s) => seen.push(s),
    );
    await tick();
    expect(seen).toEqual([]);
  });

  it('stays unknown on a null answer', async () => {
    const seen: KeyStatus[] = [];
    followKeyStatus(fake({ statusImpl: () => Promise.resolve(null) }).keys, (s) => seen.push(s));
    await tick();
    expect(seen).toEqual([]);
  });

  it('does not accept the read when subscribing throws, and does not even ask', async () => {
    const f = fake({ onChange: 'throw' });
    const seen: KeyStatus[] = [];
    followKeyStatus(f.keys, (s) => seen.push(s));
    await tick();
    expect(seen).toEqual([]);
    expect(f.statusCalls).toBe(0);
  });

  it('a recheck reads again and applies the answer', async () => {
    let n = 0;
    const f = fake({ statusImpl: () => Promise.resolve(n++ === 0 ? null : status('second')) });
    const seen: string[] = [];
    const follower = followKeyStatus(f.keys, (s) => seen.push(s.readFingerprint ?? ''));
    await tick();
    expect(seen).toEqual([]);
    await follower.recheck();
    expect(seen).toEqual(['second']);
  });

  it('a recheck drops its answer when a change arrived meanwhile', async () => {
    const answers: Array<(s: KeyStatus | null) => void> = [];
    const f = fake({ statusImpl: () => new Promise((r) => answers.push(r)) });
    const seen: string[] = [];
    const follower = followKeyStatus(f.keys, (s) => seen.push(s.readFingerprint ?? ''));
    answers[0]?.(null);
    await tick();
    const again = follower.recheck();
    f.emit(status('pushed'));
    answers[1]?.(status('stale'));
    await again;
    expect(seen).toEqual(['pushed']);
  });

  it('a recheck subscribes again after a failed subscribe', async () => {
    let fail = true;
    const listeners: Array<(s: KeyStatus) => void> = [];
    const keys: KeysApi = {
      ...fake().keys,
      onChange: (l) => {
        if (fail) throw new Error('no subscribe');
        listeners.push(l);
        return () => undefined;
      },
      status: () => Promise.resolve(status('read')),
    };
    const seen: string[] = [];
    const follower = followKeyStatus(keys, (s) => seen.push(s.readFingerprint ?? ''));
    await tick();
    expect(seen).toEqual([]);
    fail = false;
    await follower.recheck();
    expect(seen).toEqual(['read']);
    listeners[0]?.(status('later'));
    expect(seen).toEqual(['read', 'later']);
  });

  it('a recheck after stop does not subscribe', async () => {
    let fail = true;
    let subscribes = 0;
    const keys: KeysApi = {
      ...fake().keys,
      onChange: () => {
        subscribes += 1;
        if (fail) throw new Error('no subscribe');
        return () => undefined;
      },
    };
    const follower = followKeyStatus(keys, () => undefined);
    await tick();
    expect(subscribes).toBe(1);
    follower.stop();
    fail = false;
    await follower.recheck();
    expect(subscribes).toBe(1);
  });

  it('stop unsubscribes and drops a read still on its way', async () => {
    let answer: (s: KeyStatus | null) => void = () => undefined;
    const f = fake({ statusImpl: () => new Promise((r) => (answer = r)) });
    const seen: string[] = [];
    const follower = followKeyStatus(f.keys, (s) => seen.push(s.readFingerprint ?? ''));
    await tick();
    expect(f.listeners).toBe(1);
    follower.stop();
    expect(f.listeners).toBe(0);
    answer(status('late'));
    await tick();
    f.emit(status('after'));
    expect(seen).toEqual([]);
  });
});
