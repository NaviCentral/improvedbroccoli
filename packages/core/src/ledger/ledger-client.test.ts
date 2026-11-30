/**
 * The core's client of the ledger worker, run against a fake worker (an EventEmitter with postMessage and terminate spies), and
 * once against a real worker thread running a tiny inline script.
 */
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerClient } from './ledger-client';
import type { LedgerRequest, LedgerWorkerLike } from './types';

class FakeWorker extends EventEmitter implements LedgerWorkerLike {
  sent: LedgerRequest[] = [];
  postMessage = vi.fn((m: LedgerRequest) => void this.sent.push(m));
  terminate = vi.fn(() => Promise.resolve(0));
  reply(m: unknown): void {
    this.emit('message', m);
  }
  get calls(): Array<Extract<LedgerRequest, { type: 'call' }>> {
    return this.sent.filter((m): m is Extract<LedgerRequest, { type: 'call' }> => m.type === 'call');
  }
}

async function started(opts?: { startTimeoutMs?: number; callTimeoutMs?: number; backupTimeoutMs?: number }): Promise<{ worker: FakeWorker; client: LedgerClient }> {
  const worker = new FakeWorker();
  const pending = LedgerClient.start(() => worker, opts);
  worker.reply({ type: 'ready', schemaVersion: 4 });
  return { worker, client: await pending };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LedgerClient.start', () => {
  it('resolves at ready, with the schema version, alive', async () => {
    const { client } = await started();
    expect(client.schemaVersion).toBe(4);
    expect(client.alive).toBe(true);
  });

  it('rejects with the fixed reason at failed, and stops the worker', async () => {
    const worker = new FakeWorker();
    const pending = LedgerClient.start(() => worker);
    worker.reply({ type: 'failed', reason: 'the ledger file is newer than this improvedbroccoli' });
    await expect(pending).rejects.toThrow('the ledger file is newer than this improvedbroccoli');
    expect(worker.terminate).toHaveBeenCalled();
  });

  it.each(['exit', 'error'])('rejects with "the ledger worker stopped" at %s before ready', async (event) => {
    const worker = new FakeWorker();
    const pending = LedgerClient.start(() => worker);
    worker.emit(event, event === 'exit' ? 1 : new Error('C:\\secret\\path'));
    await expect(pending).rejects.toThrow(/^the ledger worker stopped$/);
  });

  it('rejects when spawning throws', async () => {
    await expect(
      LedgerClient.start(() => {
        throw new Error('no thread');
      }),
    ).rejects.toThrow(/^the ledger worker stopped$/);
  });

  it('rejects at the deadline and terminates the worker', async () => {
    const worker = new FakeWorker();
    const pending = LedgerClient.start(() => worker, { startTimeoutMs: 500 });
    const assertion = expect(pending).rejects.toThrow(/^the ledger did not start in time$/);
    await vi.advanceTimersByTimeAsync(499);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('uses 15 seconds to start by default', async () => {
    const worker = new FakeWorker();
    const pending = LedgerClient.start(() => worker);
    const assertion = expect(pending).rejects.toThrow('the ledger did not start in time');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('ignores unknown and malformed messages before ready, and a ready after the start has settled', async () => {
    const worker = new FakeWorker();
    const pending = LedgerClient.start(() => worker);
    for (const m of [undefined, null, 'ready', { type: 'ready' }, { type: 'ready', schemaVersion: '1' }, { type: 'failed' }, { type: 'other' }, { type: 'other', schemaVersion: 1 }, { schemaVersion: 1 }, { type: 'closed', schemaVersion: 1 }]) worker.reply(m);
    worker.reply({ type: 'ready', schemaVersion: 2 });
    const client = await pending;
    worker.reply({ type: 'ready', schemaVersion: 9 });
    expect(client.schemaVersion).toBe(2);
    // An exit after ready is no longer the start's concern.
    worker.emit('exit', 0);
    expect(client.alive).toBe(false);
  });
});

describe('LedgerClient.call', () => {
  it('sends increasing ids and resolves each with its value, whatever the order of the answers', async () => {
    const { worker, client } = await started();
    const a = client.call('fillCount');
    const b = client.call('getFill', 't1');
    expect(worker.calls).toEqual([
      { type: 'call', id: 1, method: 'fillCount', args: [] },
      { type: 'call', id: 2, method: 'getFill', args: ['t1'] },
    ]);
    worker.reply({ type: 'result', id: 2, ok: true, value: undefined });
    worker.reply({ type: 'result', id: 1, ok: true, value: 12 });
    await expect(a).resolves.toBe(12);
    await expect(b).resolves.toBeUndefined();
  });

  it('rejects with the error text of an answer that is not ok', async () => {
    const { worker, client } = await started();
    const p = client.call('quickCheck');
    worker.reply({ type: 'result', id: 1, ok: false, error: 'the ledger could not write' });
    await expect(p).rejects.toThrow(/^the ledger could not write$/);
    expect(client.alive).toBe(true);
  });

  it('ignores answers that are unknown, malformed or repeated', async () => {
    const { worker, client } = await started();
    const p = client.call('fillCount');
    for (const m of [undefined, null, 4, {}, { type: 'result' }, { type: 'result', id: 77, ok: true, value: 1 }, { type: 'result', id: 1 }, { type: 'result', id: 1, ok: false }, { type: 'other', id: 1 }]) {
      worker.reply(m);
    }
    worker.reply({ type: 'result', id: 1, ok: true, value: 3 });
    worker.reply({ type: 'result', id: 1, ok: true, value: 4 });
    await expect(p).resolves.toBe(3);
  });

  it('rejects every pending and later call as unavailable once the worker exits', async () => {
    const { worker, client } = await started();
    const a = client.call('fillCount');
    const b = client.call('conflictCount');
    worker.emit('exit', 1);
    await expect(a).rejects.toThrow(/^the ledger is unavailable$/);
    await expect(b).rejects.toThrow(/^the ledger is unavailable$/);
    await expect(client.call('quickCheck')).rejects.toThrow(/^the ledger is unavailable$/);
    expect(client.alive).toBe(false);
    expect(worker.calls).toHaveLength(2);
  });

  it('does the same when the worker errors', async () => {
    const { worker, client } = await started();
    const a = client.call('fillCount');
    worker.emit('error', new Error('x'));
    await expect(a).rejects.toThrow(/^the ledger is unavailable$/);
    expect(client.alive).toBe(false);
  });

  it('terminates the worker when a call is not answered in time, and fails the rest as unavailable', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const slow = client.call('quickCheck');
    const other = client.call('fillCount');
    const slowAssertion = expect(slow).rejects.toThrow(/^the ledger did not answer$/);
    const otherAssertion = expect(other).rejects.toThrow(/^the ledger is unavailable$/);
    await vi.advanceTimersByTimeAsync(1000);
    await slowAssertion;
    await otherAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(client.alive).toBe(false);
    await expect(client.call('fillCount')).rejects.toThrow(/^the ledger is unavailable$/);
  });

  it('gives a call 10 seconds by default, no less and no more', async () => {
    const { worker, client } = await started();
    const p = client.call('fillCount');
    const assertion = expect(p).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(client.alive).toBe(false);
  });

  it('gives a call its own deadline, no less', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const p = client.call('fillCount');
    const assertion = expect(p).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(999);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('does not time out a call that was answered', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const p = client.call('fillCount');
    worker.reply({ type: 'result', id: 1, ok: true, value: 1 });
    await expect(p).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
  });

  it('rejects a call that cannot be sent, and stays usable', async () => {
    const { worker, client } = await started();
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error('DataCloneError: secret');
    });
    await expect(client.call('fillCount')).rejects.toThrow(/^the ledger could not be asked$/);
    expect(client.alive).toBe(true);
    const p = client.call('fillCount');
    worker.reply({ type: 'result', id: 2, ok: true, value: 5 });
    await expect(p).resolves.toBe(5);
  });

  it('lets go of a call that cannot be sent: its deadline passes without stopping the worker', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error('DataCloneError: secret');
    });
    await expect(client.call('fillCount')).rejects.toThrow(/^the ledger could not be asked$/);
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
  });
});

describe('LedgerClient.call deadlines (the front call only)', () => {
  const ok = (id: number, value: unknown = 1) => ({ type: 'result', id, ok: true, value });

  it("keeps the front call's deadline when another call is queued later", async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    const aAssertion = expect(a).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(600);
    const b = client.call('conflictCount');
    const bAssertion = expect(b).rejects.toThrow(/^the ledger is unavailable$/);
    await vi.advanceTimersByTimeAsync(399); // 999 ms after the front call was sent
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); // 1000 ms: the front's own time, not restarted by the second call
    await aAssertion;
    await bAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('leaves no deadline running for the calls of a worker that is gone', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    const b = client.call('conflictCount');
    const aAssertion = expect(a).rejects.toThrow(/^the ledger is unavailable$/);
    const bAssertion = expect(b).rejects.toThrow(/^the ledger is unavailable$/);
    worker.emit('exit', 1);
    await aAssertion;
    await bAssertion;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("counts a queued call's full limit from the answer to the one before it", async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    const b = client.call('conflictCount');
    const bAssertion = expect(b).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(900);
    worker.reply(ok(1, 7));
    await expect(a).resolves.toBe(7);
    await vi.advanceTimersByTimeAsync(999); // 1899 ms in all
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
    await vi.advanceTimersByTimeAsync(1); // 1900 ms
    await bAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(client.alive).toBe(false);
  });

  it("starts the next call's time at an error answer just the same", async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    const b = client.call('conflictCount');
    const aAssertion = expect(a).rejects.toThrow(/^the ledger could not write$/);
    const bAssertion = expect(b).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(900);
    worker.reply({ type: 'result', id: 1, ok: false, error: 'the ledger could not write' });
    await aAssertion;
    await vi.advanceTimersByTimeAsync(999);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await bAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('gives backUpDaily the backup limit, no less and no more', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000, backupTimeoutMs: 5000 });
    const p = client.call('backUpDaily', 1_800_000_000_000);
    const assertion = expect(p).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(4999);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('gives backUpDaily 120 000 ms by default, no less and no more', async () => {
    const { worker, client } = await started();
    const p = client.call('backUpDaily', 1_800_000_000_000);
    const assertion = expect(p).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("gives a call behind backUpDaily the ordinary limit from the backup's answer", async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000, backupTimeoutMs: 5000 });
    const backup = client.call('backUpDaily', 1_800_000_000_000);
    const next = client.call('fillCount');
    const nextAssertion = expect(next).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(4000);
    worker.reply(ok(1, 'made'));
    await expect(backup).resolves.toBe('made');
    await vi.advanceTimersByTimeAsync(999); // 4999 ms in all
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); // 5000 ms
    await nextAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('never times out a queued call while the front call is within its limit', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000, backupTimeoutMs: 5000 });
    const backup = client.call('backUpDaily', 1_800_000_000_000);
    const queued = client.call('fillCount');
    const backupAssertion = expect(backup).rejects.toThrow(/^the ledger did not answer$/);
    const queuedAssertion = expect(queued).rejects.toThrow(/^the ledger is unavailable$/);
    await vi.advanceTimersByTimeAsync(4999);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await backupAssertion;
    await queuedAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("leaves the in-flight call's deadline as it was when a later call cannot be sent", async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    const aAssertion = expect(a).rejects.toThrow(/^the ledger did not answer$/);
    await vi.advanceTimersByTimeAsync(400);
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error('DataCloneError: secret');
    });
    await expect(client.call('conflictCount')).rejects.toThrow(/^the ledger could not be asked$/);
    await vi.advanceTimersByTimeAsync(599); // 999 ms in all: not moved earlier
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); // 1000 ms: not moved later either
    await aAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('starts no deadline for a call that cannot be sent, even after the call in flight is answered', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error('DataCloneError: secret');
    });
    await expect(client.call('conflictCount')).rejects.toThrow(/^the ledger could not be asked$/);
    worker.reply(ok(1, 3));
    await expect(a).resolves.toBe(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
  });

  it('settles nothing, and starts no other deadline, for a reply that is neither ok nor an error with a text', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    const b = client.call('conflictCount');
    let settled = false;
    void a.then(
      () => (settled = true),
      () => (settled = true),
    );
    void b.then(
      () => (settled = true),
      () => (settled = true),
    );
    const aAssertion = expect(a).rejects.toThrow(/^the ledger did not answer$/);
    const bAssertion = expect(b).rejects.toThrow(/^the ledger is unavailable$/);
    await vi.advanceTimersByTimeAsync(500);
    for (const id of [1, 2]) {
      for (const m of [{ type: 'result', id }, { type: 'result', id, ok: false }, { type: 'result', id, ok: false, error: 5 }, { type: 'result', id, ok: 'yes', value: 1 }, { type: 'result', id, ok: 1, error: 'x' }]) {
        worker.reply(m);
      }
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(499); // 999 ms: a's own deadline, unmoved
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await aAssertion;
    await bAssertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('starts no deadline once a malformed reply is followed by the real answer and nothing else is waiting', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const a = client.call('fillCount');
    worker.reply({ type: 'result', id: 1, ok: false }); // settles nothing
    worker.reply(ok(1, 2));
    await expect(a).resolves.toBe(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.alive).toBe(true);
  });

  it('rejects every queued call as unavailable and terminates the worker once when the front call times out', async () => {
    const { worker, client } = await started({ callTimeoutMs: 1000 });
    const exits = vi.fn();
    client.onExit(exits);
    const front = client.call('fillCount');
    const q1 = client.call('conflictCount');
    const q2 = client.call('quickCheck');
    const frontAssertion = expect(front).rejects.toThrow(/^the ledger did not answer$/);
    const q1Assertion = expect(q1).rejects.toThrow(/^the ledger is unavailable$/);
    const q2Assertion = expect(q2).rejects.toThrow(/^the ledger is unavailable$/);
    await vi.advanceTimersByTimeAsync(1000);
    await frontAssertion;
    await q1Assertion;
    await q2Assertion;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(client.alive).toBe(false);
    worker.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(exits).toHaveBeenCalledTimes(1);
  });
});

describe('LedgerClient.onExit', () => {
  it('is called once when the worker exits or errors', async () => {
    const { worker, client } = await started();
    const l = vi.fn();
    client.onExit(l);
    worker.emit('error', new Error('x'));
    worker.emit('exit', 1);
    expect(l).toHaveBeenCalledTimes(1);
  });

  it('is called when a call timeout terminates the worker, once even if the exit follows', async () => {
    const { worker, client } = await started({ callTimeoutMs: 100 });
    const l = vi.fn();
    client.onExit(l);
    const p = client.call('fillCount').catch(() => undefined);
    await vi.advanceTimersByTimeAsync(100);
    await p;
    worker.emit('exit', 1);
    expect(l).toHaveBeenCalledTimes(1);
  });

  it('is not called for a close the client asked for', async () => {
    const { worker, client } = await started();
    const l = vi.fn();
    client.onExit(l);
    const closing = client.close();
    worker.reply({ type: 'closed' });
    await closing;
    worker.emit('exit', 0);
    expect(l).not.toHaveBeenCalled();
  });

  it('is called at once when the worker is already gone, and not when a close was asked for', async () => {
    const { worker, client } = await started();
    worker.emit('exit', 1);
    const l = vi.fn();
    client.onExit(l);
    expect(l).toHaveBeenCalledTimes(1);
    expect(() => client.onExit(() => { throw new Error('bad listener'); })).not.toThrow();

    const other = await started();
    const closing = other.client.close();
    other.worker.reply({ type: 'closed' });
    await closing;
    const m = vi.fn();
    other.client.onExit(m);
    expect(m).not.toHaveBeenCalled();
  });

  it('does not let one listener that throws stop the others', async () => {
    const { worker, client } = await started();
    const second = vi.fn();
    client.onExit(() => {
      throw new Error('bad listener');
    });
    client.onExit(second);
    worker.emit('exit', 1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('LedgerClient.close', () => {
  it('sends close, waits for closed, then terminates and is no longer alive', async () => {
    const { worker, client } = await started();
    const pending = client.call('fillCount');
    const pendingAssertion = expect(pending).rejects.toThrow(/^the ledger is unavailable$/);
    let done = false;
    const closing = client.close().then(() => (done = true));
    expect(worker.sent.at(-1)).toEqual({ type: 'close' });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.reply({ type: 'closed' });
    await closing;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(client.alive).toBe(false);
    await pendingAssertion;
    await expect(client.call('fillCount')).rejects.toThrow(/^the ledger is unavailable$/);
  });

  it('stops waiting when the worker exits', async () => {
    const { worker, client } = await started();
    const closing = client.close();
    worker.emit('exit', 0);
    await closing;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('stops waiting after the bound (3 seconds by default) and terminates', async () => {
    const { worker, client } = await started();
    const closing = client.close();
    await vi.advanceTimersByTimeAsync(2999);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('takes its own bound', async () => {
    const { worker, client } = await started();
    const closing = client.close(50);
    await vi.advanceTimersByTimeAsync(50);
    await closing;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: the same promise, one close message, one terminate', async () => {
    const { worker, client } = await started();
    const a = client.close();
    const b = client.close();
    expect(b).toBe(a);
    worker.reply({ type: 'closed' });
    await a;
    await client.close();
    expect(worker.sent.filter((m) => m.type === 'close')).toHaveLength(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('never rejects: not when posting throws, nor when terminate throws, nor after the worker already died', async () => {
    const first = await started();
    first.worker.postMessage.mockImplementation(() => {
      throw new Error('port closed');
    });
    first.worker.terminate.mockImplementation(() => {
      throw new Error('already gone');
    });
    await expect(first.client.close()).resolves.toBeUndefined();

    const second = await started();
    second.worker.terminate.mockImplementation(() => Promise.reject(new Error('nope')));
    second.worker.emit('exit', 1);
    await expect(second.client.close()).resolves.toBeUndefined();
    expect(second.worker.sent.filter((m) => m.type === 'close')).toHaveLength(0);
  });
});

describe('LedgerClient with a real worker thread', () => {
  it('starts, answers a call in order, and closes', async () => {
    vi.useRealTimers();
    const script = `
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', (m) => {
        if (m.type === 'call') parentPort.postMessage({ type: 'result', id: m.id, ok: true, value: m.args.length });
        if (m.type === 'close') { parentPort.postMessage({ type: 'closed' }); parentPort.close(); }
      });
      parentPort.postMessage({ type: 'ready', schemaVersion: 6 });
    `;
    const client = await LedgerClient.start(() => new Worker(script, { eval: true }) as unknown as LedgerWorkerLike, { startTimeoutMs: 20_000 });
    expect(client.schemaVersion).toBe(6);
    const results = await Promise.all([client.call('getFill', 'a'), client.call('fillCount')]);
    expect(results).toEqual([1, 0]);
    await client.close();
    expect(client.alive).toBe(false);
  }, 30_000);
});
