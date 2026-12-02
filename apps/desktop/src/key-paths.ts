/**
 * Where the keys live and what the native confirmations say. Pure (no Electron import), so both are tested: a mix-up of
 * the synthetic and real folders would put the simulated keys under the real keys' name, or the other way round.
 */
import path from 'node:path';
import type { FetchLike, KalshiHttp } from '@improvedbroccoli/kalshi-keys';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import type { Environment } from '@improvedbroccoli/protocol';
import type { KeyConfirm } from './key-service';

/**
 * Keys are held per environment (docs/stopping.md, "Keys are production's"): `<userData>/keys/<environment>`, or (synthetic
 * mode) the same inside `<userData>/data-synthetic`, which the keys' factory empties at each start (`emptySyntheticKeys`).
 */
export function keysFolder(userData: string, environment: Environment, synthetic: boolean): string {
  return synthetic ? path.join(userData, 'data-synthetic', 'keys', environment) : path.join(userData, 'keys', environment);
}

/**
 * Whether a key setup may make the trading key in this environment (KaDesk's decisions 20 and 51 point 5, 2026-11-17; Kenning's decision 38): production yes. Anything
 * else, an unexpected environment included (a value from outside the type system), is no. In production the orders are live (decision 41): there is no switch, in the keys or elsewhere.
 */
export function mayMakeTradingKey(environment: Environment): boolean {
  return environment === 'production';
}

/** The confirmations name the environment (in capitals), so the box never shows a calmer word than PRODUCTION. */
export function confirmationText(what: KeyConfirm): { message: string; detail: string; buttons: [string, string] } {
  const env = what.environment.toUpperCase();
  if (what.kind === 'remove') {
    return {
      message: `Remove improvedbroccoli's ${env} keys from this computer?`,
      detail: "This deletes the saved keys here. It does not delete them on Kalshi: do that on Kalshi's API keys page too.",
      buttons: ['Cancel', 'Remove'],
    };
  }
  if (what.kind === 'perps-subaccount') {
    return {
      message: `Make improvedbroccoli's ${env} perps subaccount on Kalshi?`,
      detail:
        "Kalshi makes one perps subaccount for improvedbroccoli's perps trades. Its number can't be reused, even if it is never used. " +
        (what.deletesSetupKey
          ? 'The one-off full-access key is deleted on Kalshi afterwards. '
          : "The one-off full-access key is kept: delete it on Kalshi's API keys page afterwards. ") +
        'Cancel stops here, with nothing sent to Kalshi.',
      buttons: ['Cancel', 'Make the subaccount'],
    };
  }
  return {
    message: `Delete the ${what.count} old improvedbroccoli ${env} key${what.count === 1 ? '' : 's'} on Kalshi?`,
    detail: 'The new keys are already saved and checked. The old ones will stop working and cannot be restored.',
    buttons: ['Cancel', 'Delete old keys'],
  };
}

/**
 * Checks that `folder` is exactly the synthetic keys folder of this environment: `<userData>/data-synthetic/keys/<environment>`,
 * worked out here on its own (from the relative path, not from `keysFolder`), so it still holds if `keysFolder` is edited later. The real
 * keys folder, any folder outside `data-synthetic`, another environment name's folder and a parent of the folder are all refused
 * (it throws), because the folder it passes is the one that gets emptied. Returns the folder.
 */
export function checkSyntheticKeysFolder(folder: string, userData: string, environment: Environment): string {
  const relative = path.relative(path.join(userData, 'data-synthetic'), folder);
  if (relative !== path.join('keys', environment)) {
    throw new Error('the synthetic keys folder is not inside the synthetic data folder');
  }
  return folder;
}

/** The synthetic keys folder of an environment, the one `emptySyntheticKeys` empties (checked by `checkSyntheticKeysFolder`). */
export function syntheticKeysFolder(userData: string, environment: Environment): string {
  return checkSyntheticKeysFolder(keysFolder(userData, environment, true), userData, environment);
}

function baseUrlFor(environment: Environment): string {
  if (environment !== 'production') throw new Error('the Kalshi calls need the production environment');
  return KALSHI_BASE_URLS[environment];
}

/** Everything the key handling takes from the run's environment, derived in one place (`keyWiring`). */
export interface KeyWiring {
  environment: Environment;
  /** Where this run's keys are stored. */
  keysFolder: string;
  /** The synthetic keys folder to empty before anything reads the keys: set only in synthetic mode, otherwise null (nothing is emptied). */
  emptyFolder: string | null;
  /** The Kalshi address of the key setup's calls: this environment's own. */
  baseUrl: string;
  /** Whether a key setup in this run makes the trading key (KaDesk's decision 20): yes in production (`mayMakeTradingKey`); the service takes it from here. */
  makesTradingKey: boolean;
  /**
   * Whether a key setup in this run deletes the full-access key it was given, on Kalshi, as its last step (decision 29): yes against Kalshi; no
   * against the simulated Kalshi, whose throwaway key a later setup in the same run needs. The service takes it from here.
   */
  deletesSetupKey: boolean;
}

/**
 * The one derivation: the environment, its keys folder, the synthetic folder to empty (synthetic mode only), its Kalshi address and
 * whether a setup makes the trading key (KaDesk's decision 20), all from the one environment, so no part can name the other's folder or address.
 * It throws for an environment that is not production. The desktop's key service is wired from `makesTradingKey` alone.
 */
export function keyWiring(
  userData: string,
  environment: Environment,
  synthetic: boolean,
): KeyWiring {
  const baseUrl = baseUrlFor(environment);
  return {
    environment,
    keysFolder: keysFolder(userData, environment, synthetic),
    emptyFolder: synthetic ? syntheticKeysFolder(userData, environment) : null,
    baseUrl,
    makesTradingKey: mayMakeTradingKey(environment),
    deletesSetupKey: !synthetic,
  };
}

/**
 * Empties the wiring's synthetic keys folder (best effort), so a simulated run starts with no keys. Nothing is removed when the wiring
 * has no such folder (a real run). The folder is checked again here, at the point of deletion, against `userData` and the wiring's
 * environment (`checkSyntheticKeysFolder`), so a hand-built wiring naming any other folder deletes nothing: the same fixed line is
 * logged and false is returned. A folder held by another program (a scan, an indexer) is not an error either: one fixed line is logged
 * and the run goes on with what is there. Returns whether the folder is gone (true too when there was nothing to empty).
 */
export function emptySyntheticKeys(
  wiring: KeyWiring,
  userData: string,
  remove: (folder: string, options: { recursive: true; force: true; maxRetries: number; retryDelay: number }) => void,
  log: (line: string) => void,
): boolean {
  if (wiring.emptyFolder === null) return true;
  try {
    const folder = checkSyntheticKeysFolder(wiring.emptyFolder, userData, wiring.environment);
    remove(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return true;
  } catch {
    log('could not empty the synthetic keys folder; going on with what is there');
    return false;
  }
}

/** The Kalshi calls of the key setup: the wiring's environment and address. `fetch` is whatever the run sends with. */
export function keyHttp(wiring: KeyWiring, fetch: FetchLike, signNow?: () => number): KalshiHttp {
  // `now` is the time each call is signed with: Kalshi's, by the core's measured offset (step 9c-i), when given.
  return { environment: wiring.environment, baseUrl: wiring.baseUrl, fetch, ...(signNow === undefined ? {} : { now: signNow }) };
}

/** What `guardedFetch` needs of the fetch it wraps: the response may say whether it was redirected, and its final address. */
export type GuardableFetch = (
  url: string,
  init: Parameters<FetchLike>[1],
) => Promise<Awaited<ReturnType<FetchLike>> & { redirected?: boolean; url?: string }>;

const sameAddress = (asked: string, answered: string): boolean => {
  try {
    return new URL(answered).href === new URL(asked).href;
  } catch {
    return false;
  }
};

/**
 * The two safety properties of the key setup's signed calls, and what this adapter does for each.
 *
 * The abort is enforced here: the call rejects as soon as `init.signal` aborts (also when it was aborted already, or aborts before the
 * underlying fetch is called, when nothing is sent).
 *
 * Redirect prevention is the network stack's own, not this adapter's: the adapter passes `redirect: 'error'` to the underlying fetch
 * whatever the caller asked (so a caller that forgot it is still covered), and the underlying fetch must refuse to follow a redirect, since
 * a redirect that was followed has already re-sent the signed headers before any answer comes back. Electron 45.2.3's `net.fetch` does
 * (probed 2026-11-17: "Attempted to redirect, but redirect policy was 'error'", the target never reached; it also honours an abort
 * signal). As a second line, an answer that reports a redirect (`redirected`, or a final address other than the one asked) is refused
 * afterwards; that cannot undo a send, it only keeps such an answer from being used. The error is free of any address. The signed call
 * turns every fetch rejection into its own "could not reach Kalshi", so the word "redirect" is not relied on to be read.
 */
export function guardedFetch(fetchImpl: GuardableFetch): FetchLike {
  return (url, init) => {
    const signal = init.signal;
    if (signal?.aborted) return Promise.reject(new Error('the request was aborted'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        reject(new Error('the request was aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      /** True for the first outcome only (the abort or the fetch's own), which then owns the promise. */
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        return true;
      };
      Promise.resolve()
        // Not called at all if an abort came in the gap before this point.
        .then(() => (settled ? undefined : fetchImpl(url, { ...init, redirect: 'error' })))
        .then(
          (response) => {
            if (!response || !settle()) return;
            if (response.redirected === true || (typeof response.url === 'string' && response.url !== '' && !sameAddress(url, response.url))) {
              reject(new Error('Kalshi answered with a redirect, which improvedbroccoli does not follow'));
              return;
            }
            resolve(response);
          },
          (error: unknown) => {
            if (settle()) reject(error);
          },
        );
    });
  };
}

/** The switch for trying a quit during a key setup by hand: the simulated Kalshi's answer to each POST is delayed by this many milliseconds. */
export const SYNTHETIC_KEYS_DELAY_VARIABLE = 'IMPROVEDBROCCOLI_SYNTHETIC_KEYS_DELAY_MS';

/** The longest delay honoured (ten minutes). */
export const MAX_SYNTHETIC_KEYS_DELAY_MS = 600_000;

/** The delay from the switch's text: 0 unless the run is synthetic and the text is a positive plain number (a larger one is capped). */
export function syntheticKeysDelayMs(raw: string | undefined, synthetic: boolean): number {
  if (!synthetic || raw === undefined) return 0;
  const text = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return 0;
  const ms = Number(text);
  return ms > 0 ? Math.min(ms, MAX_SYNTHETIC_KEYS_DELAY_MS) : 0;
}

/**
 * Delays each POST by `ms` before it is sent (other methods are not delayed); with no delay the fetch is returned as it is. A call
 * whose signal has aborted by the end of the sleep is rejected without being sent: it has already failed for its caller, and sending
 * it late would leave an unknown key on the fake.
 */
export function delayPosts(
  fetchImpl: FetchLike,
  ms: number,
  sleep: (ms: number) => Promise<void> = (n) => new Promise((resolve) => setTimeout(resolve, n)),
): FetchLike {
  if (!(ms > 0)) return fetchImpl;
  return async (url, init) => {
    if (init.method === 'POST') {
      await sleep(ms);
      if (init.signal?.aborted) throw new Error('the request was aborted');
    }
    return fetchImpl(url, init);
  };
}
