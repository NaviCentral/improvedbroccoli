import { describe, expect, it } from 'vitest';
import type { KeyStatus, KeysApi, KeysOutcome } from '@improvedbroccoli/protocol';
import { runKeyAction, type KeyActionHooks } from './run-key-action';

const STATUS: KeyStatus = {
  environment: 'production',
  capability: 'trading',
  readFingerprint: 'ab12',
  tradingFingerprint: 'cd34',
  attestation: { level: 'ok', expiresAt: null, checkedAt: null },
  problem: null,
  synthetic: false,
  syntheticKeyId: null,
  makesTradingKey: true,
};

/** Hooks that record what the panel would do, in order. */
function recorder(overrides: Partial<KeyActionHooks> = {}) {
  const log: string[] = [];
  const hooks: KeyActionHooks = {
    begin: () => log.push('begin'),
    onStatus: (s) => log.push(`status:${s.readFingerprint}`),
    onSucceeded: () => log.push('succeeded'),
    setResult: (r) => log.push(`result:${r.failed ? 'FAILED' : 'ok'}:${r.text}`),
    end: () => log.push('end'),
    ...overrides,
  };
  return { log, hooks };
}

/** A fake `keys` with only the two actions the panel runs. */
function fakeKeys(impl: { bootstrap?: KeysApi['bootstrap']; remove?: KeysApi['remove'] }): Pick<KeysApi, 'bootstrap' | 'remove'> {
  return {
    bootstrap: impl.bootstrap ?? (() => Promise.resolve({ ok: true, status: STATUS })),
    remove: impl.remove ?? (() => Promise.resolve({ ok: true, status: STATUS })),
  };
}

describe('runKeyAction', () => {
  it('goes busy, applies the new status, and settles on a success', async () => {
    const { log, hooks } = recorder();
    const keys = fakeKeys({});
    await runKeyAction(() => keys.bootstrap('id'), 'Keys set up.', hooks);
    expect(log).toEqual(['begin', 'status:ab12', 'succeeded', 'result:ok:Keys set up.', 'end']);
  });

  it('shows a refusal as a failure and does not touch the status', async () => {
    const { log, hooks } = recorder();
    const keys = fakeKeys({ remove: () => Promise.resolve({ ok: false, message: 'improvedbroccoli is closing' }) });
    await runKeyAction(() => keys.remove(), 'Keys removed.', hooks);
    expect(log).toEqual(['begin', 'result:FAILED:improvedbroccoli is closing', 'end']);
  });

  it('settles when the action throws synchronously (a missing bridge function)', async () => {
    const { log, hooks } = recorder();
    const keys = fakeKeys({
      bootstrap: () => {
        throw new TypeError('keys.bootstrap is not a function');
      },
    });
    await runKeyAction(() => keys.bootstrap('id'), 'Keys set up.', hooks);
    expect(log).toEqual(['begin', 'result:FAILED:Main did not answer.', 'end']);
  });

  it('settles when the action rejects', async () => {
    const { log, hooks } = recorder();
    const keys = fakeKeys({ bootstrap: () => Promise.reject(new Error('ipc closed')) });
    await runKeyAction(() => keys.bootstrap('id'), 'Keys set up.', hooks);
    expect(log).toEqual(['begin', 'result:FAILED:Main did not answer.', 'end']);
  });

  it('settles when the answer is missing', async () => {
    const { log, hooks } = recorder();
    await runKeyAction(() => Promise.resolve(null as unknown as KeysOutcome), 'Keys set up.', hooks);
    expect(log).toEqual(['begin', 'result:FAILED:Main did not accept the request.', 'end']);
  });

  it('settles when the success handler throws', async () => {
    const { log, hooks } = recorder({
      onStatus: () => {
        throw new Error('render failed');
      },
    });
    await runKeyAction(() => Promise.resolve({ ok: true, status: STATUS }), 'Keys set up.', hooks);
    expect(log).toEqual(['begin', 'result:FAILED:Main did not answer.', 'end']);
  });

  it('never rejects, even when every hook throws', async () => {
    const boom = () => {
      throw new Error('boom');
    };
    const hooks: KeyActionHooks = { begin: boom, onStatus: boom, onSucceeded: boom, setResult: boom, end: boom };
    await expect(runKeyAction(() => Promise.reject(new Error('x')), 'ok', hooks)).resolves.toBeUndefined();
  });

  it('passes the removal wording and the old keys left through', async () => {
    const { log, hooks } = recorder();
    await runKeyAction(() => Promise.resolve({ ok: true, status: STATUS, oldKeysLeft: 1 }), 'Keys set up.', hooks);
    expect(log[3]).toBe("result:ok:Keys set up. 1 old improvedbroccoli key is still on Kalshi: delete it on Kalshi's API keys page.");
  });
});
