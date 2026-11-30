/**
 * The perps account check (the perps phase's step 2; decision 32): each time the read key arrives or changes, the core reads whether
 * margin is on for the account, its perps API tier and the fee rates of decision 30's markets, and logs fixed phrases. The read-only
 * production check reads those lines. Nothing read here is kept or given to anything else, and no balance or position is read.
 *
 * - **One run at a time.** A key change while a run is in flight runs it again once it ends. The older run reads no more (no further
 *   request is signed with a key that is no longer held) and its results are dropped unsaid, so a line never speaks for such a key.
 * - **Lines** are fixed phrases with Kalshi's tier word (letters, spaces, `_` and `-` only, else "unnamed") and the two buckets' whole numbers: never a key,
 *   a fee rate, a balance or Kalshi's own message. A read that fails says so in one line, with no detail.
 * - Never throws; a log that throws is ignored.
 */
import type { ReadAuth } from '../kalshi/client';
import type { MarginAccount } from '../kalshi/margin-account';

/** Decision 30's markets: the only perps the gateway will take. */
export const PERPS_MARKETS: readonly string[] = ['KXBTCPERP', 'KXETHPERP'];

export const LINE_MARGIN_ON = 'perps: margin is on for the account';
export const LINE_MARGIN_OFF = 'perps: margin is off for the account';
export const LINE_MARGIN_UNREAD = 'perps: whether margin is on could not be read';
export const LINE_TIER_UNREAD = 'perps: the perps API tier could not be read';
export const LINE_FEES_UNREAD = 'perps: the fee rates could not be read';
/** Kalshi's buckets refill in tokens, not requests: most reads cost 10 tokens, a margin balance read 5 (or 50 with the available balance). */
export const lineTier = (tier: string, read: number, write: number): string => `perps: the perps API tier is ${tier} (${read} read and ${write} write tokens a second)`;
export const lineFeesRead = (markets: readonly string[]): string => `perps: fee rates are read for ${markets.join(' and ')}`;
export const lineFeeMissing = (market: string): string => `perps: no fee rate for ${market}`;

export interface PerpsAccountCheckDeps {
  account: Pick<MarginAccount, 'enabled' | 'perpsLimits' | 'feeRates'>;
  /** The read key now, or undefined; asked at each run. */
  auth(): ReadAuth | undefined;
  log(line: string): void;
  /** Default `PERPS_MARKETS`. */
  markets?: readonly string[];
}

export interface PerpsAccountCheck {
  /** The read key arrived, changed or went: a run, when there is a key. */
  keysChanged(): void;
  stop(): void;
}

const TIER_WORD = /^[A-Za-z][A-Za-z_ -]{0,29}$/;

export function createPerpsAccountCheck(deps: PerpsAccountCheckDeps): PerpsAccountCheck {
  const markets = deps.markets ?? PERPS_MARKETS;
  let generation = 0;
  let running = false;
  let again = false;
  let stopped = false;

  const say = (line: string): void => {
    try {
      deps.log(line);
    } catch {
      // a line that can't be written is lost
    }
  };

  const keyNow = (): ReadAuth | undefined => {
    try {
      return deps.auth();
    } catch {
      return undefined;
    }
  };

  /** One run: the three reads, then their lines, said only if no key change came meanwhile. */
  const runOnce = async (auth: ReadAuth, gen: number): Promise<void> => {
    const lines: string[] = [];
    const current = (): boolean => !stopped && gen === generation;
    try {
      lines.push((await deps.account.enabled(auth)) ? LINE_MARGIN_ON : LINE_MARGIN_OFF);
    } catch {
      lines.push(LINE_MARGIN_UNREAD);
    }
    if (!current()) return;
    try {
      const limits = await deps.account.perpsLimits(auth);
      const tier = TIER_WORD.test(limits.usageTier) ? limits.usageTier : 'unnamed';
      lines.push(lineTier(tier, limits.read.refillRate, limits.write.refillRate));
    } catch {
      lines.push(LINE_TIER_UNREAD);
    }
    if (!current()) return;
    try {
      const rates = await deps.account.feeRates(auth);
      const missing = markets.filter((m) => !rates.maker.has(m) || !rates.taker.has(m));
      if (missing.length === 0) lines.push(lineFeesRead(markets));
      else for (const m of missing) lines.push(lineFeeMissing(m));
    } catch {
      lines.push(LINE_FEES_UNREAD);
    }
    // The keys changed meanwhile: the next run speaks for the key held now.
    if (!current()) return;
    for (const l of lines) say(l);
  };

  const run = (): void => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async () => {
      try {
        do {
          again = false;
          const auth = keyNow();
          if (auth === undefined) break;
          await runOnce(auth, generation);
        } while (again && !stopped);
      } catch {
        // runOnce catches its reads; this keeps the loop from throwing if anything else does
      } finally {
        running = false;
      }
    })();
  };

  return {
    keysChanged() {
      generation += 1;
      run();
    },
    stop() {
      stopped = true;
    },
  };
}
