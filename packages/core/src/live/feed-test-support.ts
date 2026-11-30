import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { afterEach, beforeEach } from 'vitest';
import { LiveFeed, type FeedOptions, type FeedState } from './feed';
import { until } from '../test-support/wait';
import type { ServerMessage } from './messages';
import { SyntheticKalshiWs } from './synthetic-ws';

// Shared set-up for the feed's tests (feed-*.test.ts). Not a test file itself, and nothing in the app imports it.

export const KEY_ID = '11111111-2222-3333-4444-555555555551';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export { until };

// The synthetic server of the current test and its address. Importers read these through the live bindings.
export let server: SyntheticKalshiWs;
export let url: string;
let feed: LiveFeed | undefined;
export const pair = generateKeyPairSync('ed25519');
export const signer = () => ({ signer: loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: KEY_ID });

/** Starts a synthetic server before each test and stops the feed and the server after it. Call it once at the top of each feed test file. */
export function useFeedServer(): void {
  beforeEach(async () => {
    server = new SyntheticKalshiWs({ pingIntervalMs: 40 });
    server.addKey(KEY_ID, pair.publicKey);
    url = (await server.start()).url;
  });
  afterEach(async () => {
    feed?.stop();
    feed = undefined;
    await server.stop();
  });
}

/** A feed with fast timings, recording what it reports. */
export function make(extra: Partial<FeedOptions> = {}) {
  const states: FeedState[] = [];
  const data: ServerMessage[] = [];
  const bookChanges: string[] = [];
  const sessions: boolean[] = [];
  let missedTrades = 0;
  const logs: string[] = [];
  let missedCalls = 0;
  const f = new LiveFeed({
    environment: 'production', // the fake listens on 127.0.0.1 with ws:, which the address rule accepts
    url,
    graceMs: 60,
    backoffBaseMs: 20,
    backoffMaxMs: 80,
    jitter: 0,
    pingTimeoutMs: 400,
    watchdogMs: 30,
    resyncMinIntervalMs: 40,
    snapshotWaitMs: 120,
    rateLimitWaitMs: 150,
    commandTimeoutMs: 400,
    missedTradesCooldownMs: 30,
    disagreeMs: 80,
    maxSnapshotFailures: 2,
    logEveryMs: 1000,
    onState: (s) => states.push(s),
    onData: (m) => data.push(m),
    onBook: (t) => bookChanges.push(t),
    onSession: ({ first }) => sessions.push(first),
    onMissedTrades: () => {
      missedTrades += 1;
      missedCalls += 1;
    },
    log: (l) => logs.push(l),
    ...extra,
  });
  feed = f;
  return { f, states, data, bookChanges, sessions, logs, missedTrades: () => missedTrades, missedCalls: () => missedCalls };
}

export const lv = (price: number, qty: number): [number, number] => [price, qty];

export async function bookWatched(extra: Partial<FeedOptions> = {}, tickers: string[] = ['M1']) {
  const ctx = make(extra);
  ctx.f.setKey(signer());
  for (const t of tickers) server.setBook(t, [lv(4000, 100), lv(4200, 50)], [lv(4600, 70), lv(4500, 30)]);
  for (const t of tickers) ctx.f.watch(t, { book: true });
  await until(() => tickers.every((t) => ctx.f.bookOf(t)?.synced === true), 'the snapshots');
  return ctx;
}
export const gap = (ticker = 'M1', price = 4300) => {
  server.skipSeq('orderbook_delta');
  server.pushDelta(ticker, 'yes', price, 10);
};
