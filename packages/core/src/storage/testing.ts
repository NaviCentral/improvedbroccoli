/**
 * Test helper: the synchronous store wrapped in the same async shape the core
 * sees through `StorageClient`, without a worker thread. Not used by the app.
 */
import { STORE_METHODS, type AsyncApi, type StoreApi } from './rpc';
import type { MarketDataStore } from './store';

export function asyncApi(store: MarketDataStore): AsyncApi<StoreApi> {
  const api: Record<string, unknown> = {};
  for (const name of STORE_METHODS) {
    api[name] = async (...args: unknown[]) => (store[name] as (...a: unknown[]) => unknown).apply(store, args);
  }
  return api as AsyncApi<StoreApi>;
}
