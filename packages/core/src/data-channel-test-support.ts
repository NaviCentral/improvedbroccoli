import type { CoreToUi } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, expect } from 'vitest';
import { CandleService } from './candle-service';
import { CatalogSync } from './catalog-sync';
import { DataChannel, type DataChannelServices } from './data-channel';
import { SyntheticKalshi } from './kalshi/synthetic';
import { MarketDataStore } from './storage/store';
import { asyncApi } from './storage/testing';
import { useTempDir } from './test-support/temp-dir';

// Shared set-up for the data channel's tests (data-channel-*.test.ts). Not a test file itself, and nothing in the app imports it.

export const DAY = 86400;
export const NOW = Date.UTC(2026, 10, 6, 15, 30) / 1000;
export const T0 = Math.floor(NOW / DAY) * DAY;
/** The services' `catalogFilling` for a test that doesn't care: the catalog is complete. */
export const NOT_FILLING = async (): Promise<boolean> => false;

// The state of the current test. Importers read these through the live bindings; a test that swaps the services calls setServices.
export let dir: string;
export let store: MarketDataStore;
export let sent: CoreToUi[];
export let dropped: string[];
export let failures: string[];
export let kalshi: SyntheticKalshi;
export let services: DataChannelServices | undefined;

export function setServices(next: DataChannelServices | undefined): void {
  services = next;
}

/** Replaces some of the services' store calls for the rest of the test (the others stay the real ones). */
export function withStore(over: Partial<DataChannelServices['store']>): void {
  services = { ...services!, store: { ...services!.store, ...over } };
}

/** A promise the test settles itself: a fake call waits on `wait`, and the test lets it finish with `open()`. */
export function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

export const channel = () =>
  new DataChannel({
    send: (m) => sent.push(m),
    services: () => services,
    onDrop: (r) => dropped.push(r),
    onFailure: (f) => failures.push(f),
  });

/** Waits until the channel has nothing in flight (without a fixed sleep). */
export async function idle(c: DataChannel): Promise<void> {
  const deadline = Date.now() + 5000;
  while (c.inFlight > 0 && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  expect(c.inFlight).toBe(0);
}

/** Waits until a reply for this id has been sent. */
export async function reply(id: number): Promise<CoreToUi> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = sent.find((m) => 'id' in m && m.id === id);
    if (found) return found;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`no reply for ${id}`);
}

/** Opens a store in a temp folder, loads the synthetic catalog and starts empty lists of what was sent, dropped and failed, before each test; closes and removes it after. Call it once at the top of each data channel test file. */
export function useChannelFixture(): void {
  const tmp = useTempDir('improvedbroccoli-chan-'); // registered first, so its removal runs after the store is closed below
  beforeEach(async () => {
    dir = tmp.dir;
    store = await MarketDataStore.open(dir, 'production');
    kalshi = new SyntheticKalshi({ now: () => NOW });
    const api = asyncApi(store);
    services = { store: api, candles: new CandleService({ client: kalshi, store: api, now: () => NOW }), catalogFilling: NOT_FILLING };
    sent = [];
    dropped = [];
    failures = [];
    await new CatalogSync({ client: kalshi, store: api, now: () => NOW }).run();
  });
  afterEach(() => {
    store.close();
  });
}
