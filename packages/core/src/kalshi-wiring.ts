/**
 * Where the core's live feed connects for this run: Kalshi's own WebSocket address for the environment, or, in a simulated run, the
 * simulated Kalshi on this PC (`SyntheticKalshiWs`, joined to the REST fake so both tell one story).
 *
 * The core gives the feed `feedUrl` (read at every connection attempt) and registers the read key's public half with `registerKey`
 * when a key arrives, so the simulated Kalshi can check the signature the way Kalshi does. The addresses themselves are in
 * `@improvedbroccoli/kalshi-sign`'s `hosts.ts` (docs/market-data.md), and the feed checks every address it is given by `addressVerdict`.
 *
 * If the simulated feed cannot start, `createKalshiFeedSide` rejects with a fixed message and the caller gives the feed no key: the
 * feed's address is never replaced by a real one. Logs are fixed phrases: never an address with its port, a key ID or a key.
 */
import { createPublicKey, type KeyObject } from 'node:crypto';
import { KALSHI_FEED_URLS, type KalshiEnvironment } from '@improvedbroccoli/kalshi-sign';
import { SyntheticKalshi } from './kalshi/synthetic';
import { SyntheticKalshiWs } from './live/synthetic-ws';

/** The simulated Kalshi's autoplay step: how often its random walk moves, in milliseconds. */
const AUTOPLAY_MS = 400;

/** What a rejected `createKalshiFeedSide` says; the cause (which could carry an address) is not passed on. */
export const SIMULATED_FEED_FAILED = 'the simulated live feed could not start';

/** What `feedUrl` says after `stop`: the port may be another process's by then, so a feed that outlives the fake gets no address. */
export const FEED_SIDE_STOPPED = 'the simulated live feed has been stopped';

/** What a rejected `createKalshiFeedSide` says for an environment that is not exactly `'production'`, or a `synthetic` that is not a boolean. */
export const BAD_ENVIRONMENT = 'the environment must be production';
export const BAD_SYNTHETIC = 'synthetic must be true or false';

/** How long `stop` waits for the simulated Kalshi to close before it gives up and returns: a stop never holds the core's quit. */
const STOP_BOUND_MS = 1500;

export interface KalshiFeedSide {
  /** The feed's address for this run, read at every connection attempt. After `stop` a simulated run's throws (`FEED_SIDE_STOPPED`). */
  feedUrl: () => string;
  /**
   * Registers a key's public half with the simulated Kalshi (both fakes); does nothing against the real Kalshi. A private key is
   * accepted and only its public half is kept: the public half is derived once, and both fakes hold that same object. `scopes` and
   * `name` go to the REST fake's key list; without them it keeps its defaults.
   */
  registerKey(keyId: string, publicKey: KeyObject, opts?: { scopes?: string[]; name?: string }): void;
  /** The simulated Kalshi's REST fake, for later steps; undefined against the real Kalshi. */
  fake?: SyntheticKalshi;
  /** Stops what this started, waiting at most about a second and a half. Safe to call again, and never rejects. */
  stop(): Promise<void>;
}

export async function createKalshiFeedSide(o: {
  environment: KalshiEnvironment;
  synthetic: boolean;
  log: (line: string) => void;
}): Promise<KalshiFeedSide> {
  // Checked at run time, as the client and the feed check theirs: a value from outside the types must not pick an address by accident.
  if (o.environment !== 'production') throw new Error(BAD_ENVIRONMENT);
  if (typeof o.synthetic !== 'boolean') throw new Error(BAD_SYNTHETIC);
  if (!o.synthetic) {
    const url = KALSHI_FEED_URLS[o.environment];
    o.log('live feed: Kalshi address');
    return { feedUrl: () => url, registerKey: () => undefined, stop: () => Promise.resolve() };
  }

  const fake = new SyntheticKalshi({ environment: o.environment });
  const ws = new SyntheticKalshiWs({ rest: fake });
  let url: string;
  try {
    url = (await ws.start()).url;
    ws.startAutoplay(AUTOPLAY_MS);
  } catch {
    await ws.stop().catch(() => undefined); // leaves no server or timer behind
    o.log('live feed: the simulated Kalshi could not start');
    throw new Error(SIMULATED_FEED_FAILED);
  }
  o.log('live feed: simulated Kalshi on this PC');

  let stopped = false;
  let stopping: Promise<void> | undefined;
  return {
    feedUrl: () => {
      if (stopped) throw new Error(FEED_SIDE_STOPPED);
      return url;
    },
    registerKey: (keyId, publicKey, opts) => {
      // `createPublicKey` takes a private key object (and gives its public half) but refuses a public one, which is already what is wanted.
      const pub = publicKey.type === 'private' ? createPublicKey(publicKey) : publicKey;
      ws.addKey(keyId, pub);
      fake.addKey(keyId, pub, { scopes: opts?.scopes, name: opts?.name });
    },
    fake,
    stop: () =>
      (stopping ??= (async () => {
        stopped = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_BOUND_MS)));
        await Promise.race([ws.stop().catch(() => undefined), bound]);
        clearTimeout(timer);
      })()),
  };
}
