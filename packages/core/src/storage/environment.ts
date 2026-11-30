/**
 * The environment a market-data file holds, and the meta key that records it (KaDesk's decision 16). In a module of its own so the
 * services that check it (the catalog sync, the candle service) don't load the store and SQLite with it.
 */

/** The Kalshi environment a market-data file holds. */
export type DataEnvironment = 'production';
/** The meta key that records a file's environment. It is written when the file is first opened, and never changed. */
export const META_ENVIRONMENT = 'environment';

/**
 * The error for a service whose Kalshi client is for another environment than the one its store records. `recorded` is
 * the store's record, which may be missing.
 */
export function environmentMismatch(service: string, client: string, recorded: string | null): Error {
  const holds = recorded === 'demo' || recorded === 'production' ? `${recorded} data` : 'no known environment';
  return new Error(`the ${service}'s Kalshi client is for ${client}, but its store holds ${holds}: each environment keeps its own data`);
}
