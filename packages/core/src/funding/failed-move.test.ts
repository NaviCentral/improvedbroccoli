/**
 * A move Kalshi reports `failed` (decision 28), through the real parts: the transfer client against the simulated Kalshi, the watch and the
 * journal on disk. The unit tests of each part are in their own files; this one shows the parts agree: the move ends `failed`, counts
 * against its day (the owner's 14a), is no longer cash leaving its shard, moves no cash at Kalshi, and is told to the end's listeners, which
 * is what makes the floor look again (the owner's 15a; funding.test.ts shows the wiring).
 */
import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from '../kalshi/synthetic';
import { useTempDir } from '../test-support/temp-dir';
import type { TradingKey } from '../trading-keys';
import { FundingStore, type MoveEntry } from './funding-store';
import { createTransferClient } from './transfer-client';
import { LOG_FAILED, createMoveWatch } from './watch';

const tmp = useTempDir('improvedbroccoli-failed-move-');
const pairs = { read: generateKeyPairSync('ed25519'), money: generateKeyPairSync('ed25519') };
const keyOf = (which: keyof typeof pairs): TradingKey => ({
  signer: loadSigner(pairs[which].privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
  keyId: `sim-${which}`,
});
const D = 1_000_000;
const DATE = '2026-12-03';
const ID = 'f0f0f0f0-0000-4000-8000-000000000001';

function stack() {
  let wall = Date.UTC(2026, 11, 3, 17, 0, 0);
  let mono = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const k = new SyntheticKalshi({ transfers: { cash: { 0: 30 * D }, delayMs: 2000, nowMs: () => wall } });
  k.addKey('sim-read', pairs.read.publicKey);
  k.addKey('sim-money', pairs.money.publicKey, { scopes: ['write::trade', 'write::transfer'] });
  const logs: string[] = [];
  const client = createTransferClient({
    environment: 'production',
    synthetic: false,
    baseUrl: SYNTHETIC_BASE_URL,
    fetch: (u, i) => k.fetch(u, i),
    moneyKey: () => keyOf('money'),
    readKey: () => keyOf('read'),
    log: () => undefined,
  });
  const openStore = () => new FundingStore({ dir: tmp.dir, readRetryMs: 1, writeRetryPausesMs: [1], now: () => wall, localDate: () => DATE });
  const store = openStore();
  const ended: MoveEntry[] = [];
  const watch = createMoveWatch({
    client,
    store,
    now: () => wall,
    monoNow: () => mono,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: mono + ms, fn });
      return id;
    },
    clearTimer: (t) => void timers.delete(t as number),
    log: (l) => void logs.push(l),
  });
  watch.onEnded((e) => ended.push(e));
  /**
   * Real time for the journal's disk writes and the fake fetch to finish: until the watch has its next tick scheduled or has nothing left
   * to follow (a write slowed by a loaded machine must not end `advance` early, which would leave the move followed with no clock moving).
   */
  const settle = async () => {
    for (let i = 0; i < 300; i++) {
      await new Promise<void>((r) => setTimeout(r, 10));
      if (timers.size > 0 || watch.following() === 0) return;
    }
  };
  /** Runs the watch's timers due within `ms`, the simulated Kalshi's clock moving with them. */
  const advance = async (ms: number) => {
    const target = mono + ms;
    for (;;) {
      await settle();
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      timers.delete(due[0]);
      wall += due[1].at - mono;
      mono = due[1].at;
      due[1].fn();
    }
    wall += target - mono;
    mono = target;
    await settle();
  };
  const send = () => client.move({ from: 0, to: 2, amountCenticents: 200_000, clientTransferId: ID, mayStillSend: () => true }); // $20
  const append = () => store.append({ clientTransferId: ID, from: 0, to: 2, amountMicro: 20 * D, localDate: DATE, requestedAtMs: wall, why: 'floor' });
  return { k, client, store, openStore, watch, ended, logs, advance, send, append, wall: () => wall };
}

describe('a move Kalshi failed (decision 28), through the transfer client, the watch and the journal', () => {
  it('an accepted move read failed ends failed: counted against the day, no longer leaving its shard, no cash moved, and told once', async () => {
    const t = stack();
    await t.append();
    t.k.transfers!.failNext();
    const out = await t.send();
    expect(out.kind).toBe('accepted');
    await t.store.update(ID, { state: 'accepted', transferId: out.kind === 'accepted' ? out.transferId : '' });
    t.watch.follow(ID);
    const settled = t.watch.settled(ID);
    await t.advance(1000);
    expect((await t.store.get(ID))?.state).toBe('accepted');
    expect(await t.store.pendingOutMicro(0, t.wall())).toBe(20 * D);

    await t.advance(3000);
    expect(await settled).toBe('failed');
    expect(await t.store.get(ID)).toMatchObject({ state: 'failed', transferId: out.kind === 'accepted' ? out.transferId : '' });
    expect(await t.store.todayMovedMicro(DATE)).toBe(20 * D);
    expect(await t.store.pendingOutMicro(0, t.wall())).toBe(0);
    expect(await t.store.unresolved()).toEqual([]);
    expect([t.k.transfers!.cash(0), t.k.transfers!.cash(2)]).toEqual([30 * D, 0]);
    expect(t.ended.map((e) => e.state)).toEqual(['failed']);
    expect(t.logs.filter((l) => l === LOG_FAILED)).toHaveLength(1);
    expect(t.watch.following()).toBe(0);
    // A restart finds nothing to resolve, and the day still counts it.
    const again = t.openStore();
    expect(await again.unresolved()).toEqual([]);
    expect(await again.todayMovedMicro(DATE)).toBe(20 * D);
  });

  it('a move whose answer was lost is looked up, and ends failed once Kalshi fails it', async () => {
    const t = stack();
    await t.append();
    t.k.transfers!.failNext();
    t.k.transfers!.injectFault({ drop: true, lands: true });
    expect((await t.send()).kind).toBe('unknown');
    await t.store.update(ID, { state: 'unknown' });
    t.watch.follow(ID);
    const settled = t.watch.settled(ID);
    await t.advance(10_000);
    expect(await settled).toBe('failed');
    expect((await t.store.get(ID))?.state).toBe('failed');
    expect((await t.store.get(ID))?.transferId).toBeDefined();
    expect(await t.store.todayMovedMicro(DATE)).toBe(20 * D);
    expect([t.k.transfers!.cash(0), t.k.transfers!.cash(2)]).toEqual([30 * D, 0]);
    // Another lookup, of an ID Kalshi doesn't have, reads the failed transfer and still says the whole list was read.
    expect(await t.client.findByClientId('f0f0f0f0-0000-4000-8000-000000000099')).toEqual({ kind: 'not-found', complete: true });
  });
});
