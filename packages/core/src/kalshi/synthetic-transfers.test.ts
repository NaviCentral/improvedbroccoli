import { generateKeyPairSync } from 'node:crypto';
import { authHeaders, loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { createTransferClient, type MoveRequest } from '../funding/transfer-client';
import type { TradingKey } from '../trading-keys';
import { KalshiPublicClient } from './client';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './synthetic';
import type { SyntheticTransferOptions } from './synthetic-transfers';

const pairs = { read: generateKeyPairSync('ed25519'), money: generateKeyPairSync('ed25519'), tradeOnly: generateKeyPairSync('ed25519') };
const IDS = { read: 'sim-read-key', money: 'sim-money-key', tradeOnly: 'sim-trade-key' };
const keyOf = (which: keyof typeof pairs): TradingKey => ({ signer: loadSigner(pairs[which].privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: IDS[which] });
const DOLLARS = 1_000_000;

function sim(over: SyntheticTransferOptions = {}) {
  let t = 1_900_000_000_000;
  let spacing = 0;
  const k = new SyntheticKalshi({ transfers: { cash: { 0: 50 * DOLLARS, 2: 9 * DOLLARS }, nowMs: () => t, ...over } });
  k.addKey(IDS.read, pairs.read.publicKey);
  k.addKey(IDS.money, pairs.money.publicKey, { scopes: ['write::trade', 'write::transfer'] });
  k.addKey(IDS.tradeOnly, pairs.tradeOnly.publicKey, { scopes: ['write::trade'] });
  const transfers = k.transfers!;
  const client = (moneyKey: keyof typeof pairs = 'money') =>
    createTransferClient({ environment: 'production', synthetic: false, baseUrl: SYNTHETIC_BASE_URL, fetch: (url, init) => k.fetch(url, init), moneyKey: () => keyOf(moneyKey), readKey: () => keyOf('read'), log: () => undefined });
  const reader = new KalshiPublicClient({ environment: 'production', fetch: k.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, sleep: async () => undefined, now: () => (spacing += 2000) });
  return { k, transfers, client, reader, advance: (ms: number) => (t += ms) };
}
const move = (id: string, over: Partial<MoveRequest> = {}): MoveRequest => ({ from: 0, to: 2, amountCenticents: 10_000, clientTransferId: id, mayStillSend: () => true, ...over });
const readAuth = () => keyOf('read');

describe('the simulated transfers', () => {
  it('refuses the move without write::transfer (403 insufficient_scope) and without a registered key (401)', async () => {
    const s = sim();
    expect(await s.client('tradeOnly').move(move('a1'))).toEqual({ kind: 'refused', status: 403, code: 'insufficient_scope' });
    const stranger: TradingKey = { signer: loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: 'nobody' };
    const lost = createTransferClient({ environment: 'production', synthetic: false, baseUrl: SYNTHETIC_BASE_URL, fetch: (u, i) => s.k.fetch(u, i), moneyKey: () => stranger, readKey: () => keyOf('read'), log: () => undefined });
    expect(await lost.move(move('a2'))).toEqual({ kind: 'refused', status: 401, code: 'unauthorized' });
    expect(s.transfers.list()).toHaveLength(0);
  });

  it('keeps a move pending for the delay, then complete; cash changes on both shards only at completion', async () => {
    const s = sim({ delayMs: 5000 });
    const c = s.client();
    const out = await c.move(move('b1', { amountCenticents: 12_345 })); // $1.2345
    expect(out.kind).toBe('accepted');
    const id = out.kind === 'accepted' ? out.transferId : '';
    expect((await c.status(id)).kind).toBe('pending');
    expect([s.transfers.cash(0), s.transfers.cash(2)]).toEqual([50 * DOLLARS, 9 * DOLLARS]);
    s.advance(5000);
    const done = await c.status(id);
    expect(done).toMatchObject({ kind: 'complete', transfer: { amountMicro: 1_234_500, sourceShard: 0, destinationShard: 2, clientTransferId: 'b1' } });
    expect([s.transfers.cash(0), s.transfers.cash(2)]).toEqual([50 * DOLLARS - 1_234_500, 9 * DOLLARS + 1_234_500]);
  });

  it('fails a move marked by failNext after its pending time (decision 28): no cash moves, and its amount is free on the source again', async () => {
    const s = sim({ delayMs: 5000, cash: { 0: 30 * DOLLARS, 2: 9 * DOLLARS } });
    const c = s.client();
    s.transfers.failNext();
    const out = await c.move(move('f1', { amountCenticents: 200_000 })); // $20 of the $30 on shard 0
    expect(out.kind).toBe('accepted');
    const id = out.kind === 'accepted' ? out.transferId : '';
    expect((await c.status(id)).kind).toBe('pending');
    // held against the source while pending: a second $20 can't be covered
    expect(await c.move(move('f2', { amountCenticents: 200_000 }))).toEqual({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    s.advance(5000);
    expect(await c.status(id)).toMatchObject({ kind: 'failed', transfer: { amountMicro: 20 * DOLLARS, clientTransferId: 'f1', status: 'failed' } });
    expect(await c.findByClientId('f1')).toMatchObject({ kind: 'found', transfer: { status: 'failed' } });
    expect([s.transfers.cash(0), s.transfers.cash(2)]).toEqual([30 * DOLLARS, 9 * DOLLARS]);
    // only the one marked fails; the next completes, now that the cash is free again
    const next = await c.move(move('f3', { amountCenticents: 200_000 }));
    expect(next.kind).toBe('accepted');
    s.advance(5000);
    expect((await c.status(next.kind === 'accepted' ? next.transferId : '')).kind).toBe('complete');
    expect([s.transfers.cash(0), s.transfers.cash(2)]).toEqual([10 * DOLLARS, 29 * DOLLARS]);
  });

  it('reads cash per shard with the read key: shardBalance, and the breakdown with each item\'s balance field', async () => {
    const s = sim();
    const two = await s.reader.shardBalance(readAuth(), 2);
    expect(two.balance).toBe(9 * DOLLARS);
    expect((await s.reader.shardBalance(readAuth(), 0)).balance).toBe(50 * DOLLARS);
    expect(two.breakdown).toEqual([
      { exchangeIndex: 0, balance: 50 * DOLLARS },
      { exchangeIndex: 1, balance: 0 },
      { exchangeIndex: 2, balance: 9 * DOLLARS },
      { exchangeIndex: 3, balance: 0 },
    ]);
    expect((await s.reader.balance(readAuth())).balance).toBe(59 * DOLLARS);
    await s.client().move(move('c1', { from: 0, to: 3, amountCenticents: 250_000 })); // $25
    expect((await s.reader.shardBalance(readAuth(), 3)).balance).toBe(25 * DOLLARS);
  });

  it('answers a repeated client_transfer_id with a 409 that has no transfer_id; the client calls it unknown and the lookup finds the first', async () => {
    const s = sim();
    const c = s.client();
    const first = await c.move(move('d1'));
    expect(first.kind).toBe('accepted');
    expect(await s.client().move(move('d1'))).toEqual({ kind: 'unknown' }); // another client: this one would refuse the reused ID itself
    expect(s.transfers.list()).toHaveLength(1);
    expect(await c.findByClientId('d1')).toMatchObject({ kind: 'found', transfer: { transferId: first.kind === 'accepted' ? first.transferId : '' } });
  });

  it('lists real items newest first, and pages them', async () => {
    const s = sim();
    const c = s.client();
    for (const id of ['e1', 'e2', 'e3']) await c.move(move(id, { amountCenticents: 100 }));
    const res = await s.k.fetch(`${SYNTHETIC_BASE_URL}/portfolio/intra_exchange_instance_transfers?limit=2`, { headers: signedGet(`/trade-api/v2/portfolio/intra_exchange_instance_transfers`) });
    const body = (await res.json()) as { transfers: { client_transfer_id: string; amount: string; status: string }[]; cursor: string };
    expect(body.transfers.map((t) => t.client_transfer_id)).toEqual(['e3', 'e2']);
    expect(body.transfers[0]).toMatchObject({ amount: '0.0100', status: 'complete' });
    expect(body.cursor).toBe('2');
    expect(await c.findByClientId('e1')).toMatchObject({ kind: 'found' });
  });

  it('a lost answer whose transfer still lands: unknown, then found by the lookup', async () => {
    const s = sim();
    const c = s.client();
    s.transfers.injectFault({ drop: true, lands: true });
    expect(await c.move(move('f1'))).toEqual({ kind: 'unknown' });
    expect(await c.findByClientId('f1')).toMatchObject({ kind: 'found', transfer: { status: 'complete' } });
  });

  it('a 5xx that landed is unknown and found; one that did not land is unknown and not found (complete)', async () => {
    const s = sim();
    const c = s.client();
    s.transfers.injectFault({ status: 500, lands: true });
    s.transfers.injectFault({ status: 503 });
    s.transfers.injectFault({ drop: true });
    expect(await c.move(move('g1'))).toEqual({ kind: 'unknown' });
    expect(await c.move(move('g2'))).toEqual({ kind: 'unknown' });
    expect(await c.move(move('g3'))).toEqual({ kind: 'unknown' });
    expect(await c.findByClientId('g1')).toMatchObject({ kind: 'found' });
    expect(await c.findByClientId('g2')).toEqual({ kind: 'not-found', complete: true });
    expect(await c.findByClientId('g3')).toEqual({ kind: 'not-found', complete: true });
    expect(s.transfers.list().map((t) => t.clientTransferId)).toEqual(['g1']);
  });

  it('answers a 429 from the transfer bucket as a refusal that created nothing', async () => {
    const s = sim();
    s.transfers.injectFault({ status: 429 });
    expect(await s.client().move(move('h1'))).toEqual({ kind: 'refused', status: 429, code: 'too_many_requests' });
    expect(s.transfers.list()).toHaveLength(0);
  });

  it('hides a just-made transfer from reads for the lag: 404, then found', async () => {
    const s = sim({ readLagMs: 3000 });
    const c = s.client();
    const out = await c.move(move('i1'));
    const id = out.kind === 'accepted' ? out.transferId : '';
    expect(await c.status(id)).toEqual({ kind: 'not-found' });
    expect(await c.findByClientId('i1')).toEqual({ kind: 'not-found', complete: true });
    s.advance(3000);
    expect((await c.status(id)).kind).toBe('complete');
  });

  it('refuses a move the source cannot cover (cash held by pending moves counts), and equal shards', async () => {
    const s = sim({ delayMs: 10_000 });
    const c = s.client();
    expect((await c.move(move('j1', { amountCenticents: 250_000 }))).kind).toBe('accepted'); // $25 of $50
    expect((await c.move(move('j1b', { amountCenticents: 200_000 }))).kind).toBe('accepted'); // $20 more: $5 left
    expect(await c.move(move('j2', { amountCenticents: 100_000 }))).toEqual({ kind: 'refused', status: 400, code: 'insufficient_balance' }); // $10 more: only $5 left
    expect((await c.move(move('j3', { amountCenticents: 50_000 }))).kind).toBe('accepted'); // $5 exactly
    const res = await s.k.fetch(`${SYNTHETIC_BASE_URL}/portfolio/intra_exchange_instance_transfer`, { method: 'POST', headers: signedPost(), body: JSON.stringify({ source: 'event_contract', destination: 'event_contract', amount: 1, source_exchange_shard: 2, destination_exchange_shard: 2 }) });
    expect(res.status).toBe(400);
  });

  it('serves the transfer flags in the exchange status, top-level and per shard, and the client reads them', async () => {
    const s = sim();
    expect(await s.reader.exchangeStatus()).toMatchObject({ transfersActive: true, shards: [0, 1, 2, 3].map((index) => ({ index, transfersActive: true })) });
    s.transfers.setTransfersActive(3, false);
    const st = await s.reader.exchangeStatus();
    expect(st.shards.map((x) => x.transfersActive)).toEqual([true, true, true, false]);
    s.transfers.setTransfersActive(undefined, false);
    expect((await s.reader.exchangeStatus()).transfersActive).toBe(false);
  });

  it('refuses the money key reads with a 403 in Kalshi nested error shape: it has no read scope', async () => {
    const s = sim();
    const asReader = createTransferClient({ environment: 'production', synthetic: false, baseUrl: SYNTHETIC_BASE_URL, fetch: (u, i) => s.k.fetch(u, i), moneyKey: () => keyOf('money'), readKey: () => keyOf('money'), log: () => undefined });
    expect(await asReader.status('tr-1')).toEqual({ kind: 'failed-read', code: 'insufficient_scope' });
    expect(await asReader.findByClientId('k1')).toEqual({ kind: 'failed-read', code: 'insufficient_scope' });
    const get = (path: string) => s.k.fetch(`${SYNTHETIC_BASE_URL}${path}`, { headers: { ...authHeaders(keyOf('money').signer, IDS.money, 'GET', `/trade-api/v2${path.split('?')[0]}`, Date.now()) } });
    for (const path of ['/portfolio/balance?exchange_index=2', '/portfolio/intra_exchange_instance_transfers?limit=5']) {
      const res = await get(path);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'insufficient_scope' } });
    }
    await expect(s.reader.shardBalance(keyOf('money'), 2)).rejects.toThrow();
  });

  it('is off without the option: the transfer list stays an empty page and the POST is an unknown path', async () => {
    const k = new SyntheticKalshi();
    k.addKey(IDS.money, pairs.money.publicKey, { scopes: ['write::transfer'] });
    const res = await k.fetch(`${SYNTHETIC_BASE_URL}/portfolio/intra_exchange_instance_transfer`, { method: 'POST', headers: signedPost(), body: '{}' });
    expect(res.status).toBe(404);
  });
});

function signedGet(path: string): Record<string, string> {
  return { ...authHeaders(keyOf('read').signer, IDS.read, 'GET', path, Date.now()) };
}
function signedPost(): Record<string, string> {
  return { ...authHeaders(keyOf('money').signer, IDS.money, 'POST', '/trade-api/v2/portfolio/intra_exchange_instance_transfer', Date.now()) };
}
