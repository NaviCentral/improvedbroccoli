/**
 * The perps gateway, part 5d-2: the closes (GUARDED: the money path; the perps phase's step 5d; decisions 33, 37, 41, 44, 45 and 49;
 * docs/perps-gateway.md, "5d-2: the closes"). It closes the app's own position in a market: at once when the entry part asks (a stop
 * Kalshi refused or one never confirmed: decision 33), or at the owner's Close. Like the entry part it does no I/O of its own: step 5e
 * wires it.
 *
 * - **The app's subaccount** (decision 49): the app's perps trade on cross margin in a numbered subaccount of its own, 1 to 63
 *   (`subaccount`, asked at each try). The app's own position is the market's position there; one in any other subaccount (the primary
 *   account's, a hand-placed one) is never closed by an ordinary close (decision 45). Each close order names the subaccount it closes
 *   in: an order that names none reaches the primary account (decision 32's check). With no subaccount of the app's, a close that needs
 *   it can't go: it ends at once, like a run that can't trade, refused (`no-subaccount`) with a line.
 * - **A position of the app's outside its subaccount** (decision 49 and the owner's 120a, which replace decision 38's isolated margin):
 *   the entry part asks a close at once (`outside-subaccount`; an ask that joins a running close counts from its next try), and the
 *   page's alert has already sounded. That close is in the subaccount the feed named on the app's fills in the market
 *   (`ownSubaccount`, kept for the rest of the close once it names one, since its answer may change meanwhile) when that is 0 (the
 *   primary account) to 63 and not the app's own, and then in the app's own subaccount too, as a
 *   failed stop's close takes the app's whole position (decision 49); its positions are read from every subaccount's in the market
 *   (`positionsInMarket`), and it goes even with no subaccount of the app's. Outside, it takes at most what the app's own fills put
 *   there (the owner's 130a: the entry part's `outsideNet`, asked once a close at its first sight of that subaccount), and only when
 *   that is on the position's side: a hand position or another app's netted with it there is never closed (decisions 5 and 45). A read
 *   showing it on the other side may lag (87a): while the entry part knows of a position and `LAG_MAX_MS` hasn't passed, the close waits
 *   it out; after, the close ends. A named subaccount an order can't name (64 or more) is told in a line, and that close, like one with
 *   none named or the app's own named, is in the app's subaccount alone.
 * - **One close per market at a time:** a second ask while one runs joins it. While it runs, `closing(ticker)` is true and the entry part
 *   refuses new entries there (decision 45).
 * - **First, the entries' resting part** (decision 37): the entry part cancels the app's resting entries in the market and reads them
 *   back (`cancelEntries`), within `CANCEL_WAIT_MS`; a cancel that fails doesn't hold the close back.
 * - **Each try** reads the market and the positions fresh (each within `READ_DEADLINE_MS`): the app's own position, the market's
 *   position in the subaccount it closes in. **A read lags** (by a few seconds: the entry part's 87a; the owner's 93a): while the
 *   entry part knows of a position there now (`knownPosition`: the current one, which the close's own fills move, reported to it with
 *   `noteCloseOrder` and `noteCloseFill`) and `LAG_MAX_MS` hasn't passed since the close began, the close isn't done whatever the read shows: a read showing none is waited out (`LAG_GAP_MS` apart; it doesn't count as a try, the owner's
 *   94a), and one showing a position the close's fills already cover is closed for what the app knows is left. Then one order, for the
 *   first position its own fills don't cover yet (several are closed in turn): reduce-only, immediate-or-cancel, not post-only, `maker` self-trade prevention (decision 44), no margin group
 *   (decision 45), the `subaccount` it closes in (decision 49), at `closeLimitPrice` (up to 1% through the best opposite price,
 *   decision 37), for the position's
 *   size but never more than what the app's own closes haven't filled yet (Kalshi's reads lag its writes; never-flip's second guard is
 *   reduce-only itself). The order client's last look: a stop of the closer, the environment and a key held for cancels only (decision
 *   41: nothing else stops a close, decision 45). A refusal Kalshi gave, or an unknown outcome, counts toward the shared error alarm.
 * - **What doesn't fill** (decision 37): it is tried again on a fresh book, `QUICK_GAP_MS` apart, up to `QUICK_TRIES` tries; after the
 *   third that leaves the position open (a try waiting out a lagging read isn't one, 94a), the page's alert sounds once (`alert('close-not-filling')`), and the close goes on trying every
 *   `SLOW_GAP_MS` while the position stands. A try whose reads fail, or with no book to price against, counts as a try that didn't fill.
 *   A close's own fills that add up to the size it set out to close end it.
 * - **What stops it:** `stop()`; a simulated run or a non-production environment (nothing can trade, so it ends at once with a line);
 *   no subaccount of the app's, for a close that needs it.
 *   A key held for cancels only doesn't end it: the try counts as unfilled and the next one looks again (the keys may change).
 * - **After a close that ends flat** (decision 51's 136a): `FLAT_STOP_READ_MS` later, one read of the market's stops in the app's
 *   subaccount and one line (a stop still set, none left, unread, or a position the entry part knows of). Read only; it holds up nothing,
 *   and none is made or armed after `stop()`.
 * - **Lines** are fixed phrases with counts only. Nothing here throws, and `close` never rejects.
 */
import { randomUUID } from 'node:crypto';
import type { PerpPosition } from '../kalshi/margin-account';
import type { MarginCreateOutcome, MarginOrderClient, MarginOrderRequest } from '../kalshi/orders-margin';
import type { CloseWhy } from './gateway';
import { closeLimitPrice, type PerpMarketView } from './limits';

export const READ_DEADLINE_MS = 5_000;
/** How long the close waits for the entries' resting part to be cancelled and read back first. */
export const CANCEL_WAIT_MS = 5_000;
/** The tries on a fresh book before the alert (decision 37: up to 3), and how far apart. */
export const QUICK_TRIES = 3;
export const QUICK_GAP_MS = 500;
/** How often a close that isn't filling is tried again after the alert (decision 45). */
export const SLOW_GAP_MS = 5_000;
/** How long reads showing no position may lag the position the entry part knows of before the close believes them (the entry part's 87a). */
export const LAG_MAX_MS = 30_000;
/** How far apart the reads are while a lagging read is waited out. */
export const LAG_GAP_MS = 1_000;
/** How long after a close ends flat the market's stops are read (decision 51's 136a): reads lag writes. */
export const FLAT_STOP_READ_MS = 3_000;

/** Why a close is asked for: the entry part's reasons (decisions 33 and 38), or the owner's Close. */
export type CloseReason = CloseWhy | 'owner';

/** The subaccounts an order can name: the primary account, 0, and the numbered ones, 1 to 63; the app's is a numbered one (decision 49). */
const PRIMARY_SUBACCOUNT = 0;
const FIRST_SUBACCOUNT = 1;
const LAST_SUBACCOUNT = 63;

export type PerpsCloseResult =
  /** The app's own position in the market is flat (or there was none). */
  | { kind: 'closed' }
  /**
   * Nothing can trade in this run (a simulated run, or another environment than production), the closer was stopped, or the app has
   * no perps subaccount (decision 49).
   */
  | { kind: 'refused'; reason: 'simulated' | 'stopped' | 'no-subaccount' }
  /** The closer stopped before the position was flat. */
  | { kind: 'stopped' };

export type PerpCloseMarketView = Pick<PerpMarketView, 'ticker' | 'tickSize' | 'bestBid' | 'bestAsk'>;

export interface PerpsCloserReads {
  market(ticker: string): Promise<PerpCloseMarketView>;
  positions(): Promise<PerpPosition[]>;
}

export interface PerpsCloserOptions {
  environment: unknown;
  synthetic: unknown;
  orders: Pick<MarginOrderClient, 'create' | 'getCrossExitTriggers'>;
  reads: PerpsCloserReads;
  /** Whether the trading key may place orders (not one held for cancels only); anything but a plain true can't send. */
  ordersKeyAllows: () => boolean;
  /** The error alarm both gateways share: a refusal Kalshi gave, or an unknown outcome, counts. */
  alarm: { note(): void };
  /** The entry part's: cancels the app's resting entries in the market and reads them back (decision 37). */
  cancelEntries: (ticker: string) => Promise<void>;
  /**
   * The app's perps subaccount (decision 49), asked at each try: a whole number from 1 to 63. Anything else (undefined, the primary
   * account's 0, a market's isolated one) is none, and only a close outside it can go.
   */
  subaccount: () => number | undefined;
  /**
   * The entry part's (the owner's 130a): what the app's own entry fills put in a subaccount outside its own in the market, signed, less
   * its close orders' fills there; 0 when none. A close outside takes at most this.
   */
  outsideNet: (ticker: string, subaccount: number) => number;
  /**
   * The entry part's: the subaccount the feed named on the app's own fills in the market (decision 45); undefined when none did. A close
   * for a position outside the app's subaccount is in it (decision 49).
   */
  ownSubaccount: (ticker: string) => number | undefined;
  /** Every subaccount's positions in the market, read fresh (`reads.positions` gives only the app's subaccount's): an outside close's. */
  positionsInMarket: (ticker: string) => Promise<PerpPosition[]>;
  /** The page's alert (decision 45). */
  alert: (what: 'close-not-filling') => void;
  /** The entry part's: the market's position as it knows it now, signed (its 87a); undefined when it knows none. */
  knownPosition?: (ticker: string) => number | undefined;
  /** The entry part's: a close order is about to be sent (its fills, from the feed or the answer, move the known position once, 93a). */
  noteCloseOrder?: (ticker: string, clientOrderId: string) => void;
  /** The entry part's: what a close order's answer says it filled. */
  noteCloseFill?: (clientOrderId: string, fillCount: number) => void;
  newOrderKey?: () => string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  log: (line: string) => void;
}

export interface PerpsCloser {
  /** A close at once (decisions 33 and 49), from the entry part. Never throws. */
  closeAtOnce(ticker: string, why: CloseWhy): void;
  /** The owner's Close. Resolves when the position is flat, the run can't trade, or the closer stopped. Never rejects. */
  close(ticker: string): Promise<PerpsCloseResult>;
  /** Whether a close runs in the market: the entry part refuses new entries there (decision 45). */
  closing(ticker: string): boolean;
  /** Ends every close: no read, order or timer after this. */
  stop(): void;
}

const TIMED_OUT: unique symbol = Symbol('timed out');

interface Run {
  /** Whether any ask for this close was for a position outside the app's subaccount (decision 49): it closes there. */
  outside: boolean;
  /** Whether the line for a named subaccount an order can't name has been written (once a close). */
  toldUnnamable: boolean;
  /**
   * The subaccount outside the app's that this close takes from, kept once named: the entry part's answer may change while the close
   * runs (a fill elsewhere, or its own close fill leaving the app's subaccount flat), and the app's position there must not be forgotten.
   */
  outsideAt: number | undefined;
  done: Promise<PerpsCloseResult>;
}

/**
 * Where a try closes: the subaccount outside the app's that the feed named on its fills (an outside close, decision 50's 120a), and the
 * app's own subaccount; either may be none.
 */
interface Places {
  outside: number | undefined;
  app: number | undefined;
}

/** A whole number from `lo` to `hi`. */
const isWholeIn = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi;

export function createPerpsCloser(o: PerpsCloserOptions): PerpsCloser {
  const newOrderKey = o.newOrderKey ?? ((): string => randomUUID());
  const now = o.now ?? Date.now;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written harms nothing
    }
  };

  let stopped = false;
  const runs = new Map<string, Run>();
  /** Timers armed (gaps and deadlines), so `stop()` can clear them, and the waits they end. */
  const timers = new Set<unknown>();
  const waits = new Set<() => void>();

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const wake = (): void => {
        waits.delete(wake);
        resolve();
      };
      waits.add(wake);
      try {
        const t = setTimer(() => {
          timers.delete(t);
          wake();
        }, ms);
        timers.add(t);
      } catch {
        wake();
      }
    });

  /** Resolves to the value, or TIMED_OUT after `ms` (or at `stop()`); a rejection or a throw rejects. */
  const within = <T>(fn: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise((resolve, reject) => {
      let done = false;
      const finish = (v: T | typeof TIMED_OUT): void => {
        if (done) return;
        done = true;
        waits.delete(cut);
        resolve(v);
      };
      const cut = (): void => finish(TIMED_OUT);
      waits.add(cut);
      let t: unknown;
      let hasT = false;
      const clearDeadline = (): void => {
        if (!hasT) return;
        hasT = false;
        timers.delete(t);
        try {
          clearTimer(t);
        } catch {
          // the read is done either way
        }
      };
      try {
        t = setTimer(() => {
          hasT = false;
          timers.delete(t);
          cut();
        }, ms);
        hasT = true;
        timers.add(t);
      } catch {
        // without a deadline the read still runs
      }
      let p: Promise<T>;
      try {
        p = fn();
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(
        (v) => {
          clearDeadline();
          finish(v);
        },
        (e) => {
          clearDeadline();
          if (done) return;
          done = true;
          waits.delete(cut);
          reject(e);
        },
      );
    });

  /** Whether nothing can trade in this run: a simulated run, or another environment than production (decision 41). */
  const cannotTrade = (): boolean => o.synthetic !== false || o.environment !== 'production';
  const keyAllows = (): boolean => {
    try {
      return o.ordersKeyAllows() === true;
    } catch {
      return false;
    }
  };

  /** The app's perps subaccount now (decision 49): a whole number from 1 to 63, else none. */
  const subaccountNow = (): number | undefined => {
    const n = o.subaccount();
    return isWholeIn(n, FIRST_SUBACCOUNT, LAST_SUBACCOUNT) ? n : undefined;
  };
  /** No subaccount of the app's for a close that needs it: it ends as a run that can't trade does (decision 49). */
  const noSubaccount = (): PerpsCloseResult => {
    log('perps closer: the app has no perps subaccount; the close ends');
    return { kind: 'refused', reason: 'no-subaccount' };
  };
  /**
   * Where a try closes (decision 49): an outside close in the subaccount the feed named on the app's fills, when an order can name it and
   * it isn't the app's own, and in the app's subaccount too (as a failed stop's close takes the app's whole position); every other close
   * in the app's subaccount alone. Undefined: nowhere.
   */
  const placesOf = (ticker: string, r: Run): Places | undefined => {
    const app = subaccountNow();
    let outside: number | undefined;
    if (r.outside) {
      if (r.outsideAt === undefined) {
        let named: number | undefined;
        try {
          named = o.ownSubaccount(ticker);
        } catch {
          named = undefined;
        }
        if (isWholeIn(named, PRIMARY_SUBACCOUNT, LAST_SUBACCOUNT) && named !== app) r.outsideAt = named;
        else if (named !== undefined && !isWholeIn(named, PRIMARY_SUBACCOUNT, LAST_SUBACCOUNT) && !r.toldUnnamable) {
          r.toldUnnamable = true;
          log("perps closer: the position outside the app's subaccount is in one an order can't name; it is closed in the app's own");
        }
      }
      if (r.outsideAt !== app) outside = r.outsideAt;
    }
    return app === undefined && outside === undefined ? undefined : { outside, app };
  };

  /** The app's own positions in the market (decisions 45 and 49), from a fresh read: the outside subaccount's first, then the app's. */
  const ownPositions = (positions: readonly PerpPosition[], ticker: string, places: Places): PerpPosition[] => {
    const open = positions.filter(
      (p) => p.ticker === ticker && (p.subaccount === places.outside || p.subaccount === places.app) && Number.isSafeInteger(p.position) && p.position !== 0,
    );
    return [...open.filter((p) => p.subaccount === places.outside), ...open.filter((p) => p.subaccount !== places.outside)];
  };

  const run = async (ticker: string, r: Run): Promise<PerpsCloseResult> => {
    // A stop() between the ask and this first step: nothing of the close runs.
    if (stopped) return { kind: 'stopped' };
    /** The close's start, for LAG_MAX_MS (a clock that throws counts as the PC's). */
    const clock = (): number => {
      try {
        return now();
      } catch {
        return Date.now();
      }
    };
    const startedMs = clock();
    if (cannotTrade()) {
      log('perps closer: nothing can trade in this run; the close ends');
      return { kind: 'refused', reason: 'simulated' };
    }
    if (placesOf(ticker, r) === undefined) return noSubaccount();
    log('perps closer: a close begins; cancelling the resting entries first');
    try {
      await within(() => o.cancelEntries(ticker), CANCEL_WAIT_MS);
    } catch {
      log("perps closer: the resting entries couldn't be cancelled first; the close goes on");
    }
    let tries = 0;
    let alerted = false;
    /** Per position (by subaccount): the size the close set out to close, and what its own orders have filled (Kalshi's reads lag its writes). */
    const progress = new Map<number, { target: number; filled: number; cap: number }>();
    const filledTotal = (): number => [...progress.values()].reduce((sum, x) => sum + x.filled, 0);
    /** What the app's own fills put in a subaccount outside its own (130a), asked once a close, at its first sight of that subaccount. */
    const nets = new Map<number, number>();
    /**
     * How much of a position the close may take (the owner's 130a; decisions 5 and 45): all of the app's own subaccount's; outside it,
     * what the app's own fills put there, when that is on the position's side, else nothing (the app's fills only reduced another's).
     */
    const capOf = (x: PerpPosition, places: Places): number => {
      if (x.subaccount !== places.outside) return Infinity;
      let net = nets.get(x.subaccount);
      if (net === undefined) {
        net = o.outsideNet(ticker, x.subaccount);
        nets.set(x.subaccount, net);
      }
      return (net > 0 && x.position > 0) || (net < 0 && x.position < 0) ? Math.abs(net) : 0;
    };
    /** The position the entry part knows of in the market, as a size; 0 when it knows none. */
    const knownSize = (): number => {
      try {
        const k = o.knownPosition?.(ticker);
        return typeof k === 'number' && Number.isSafeInteger(k) ? Math.abs(k) : 0;
      } catch {
        return 0;
      }
    };
    /** The last pass only waited out a lagging read: it isn't a try (94a), and the next read comes LAG_GAP_MS later. */
    let waited = false;
    let first = true;
    while (!stopped) {
      if (!first) await sleep(waited ? LAG_GAP_MS : tries < QUICK_TRIES ? QUICK_GAP_MS : SLOW_GAP_MS);
      first = false;
      if (stopped) break;
      waited = false;
      let filledNow = false;
      try {
        // The try's subaccounts: where its positions are found, and what its order names (the position's own).
        const places = placesOf(ticker, r);
        if (places === undefined) return noSubaccount();
        const [market, positions] = await Promise.all([
          within(() => o.reads.market(ticker), READ_DEADLINE_MS),
          within(() => (places.outside !== undefined ? o.positionsInMarket(ticker) : o.reads.positions()), READ_DEADLINE_MS),
        ]);
        if (stopped) break;
        if (market !== TIMED_OUT && positions !== TIMED_OUT && Array.isArray(positions)) {
          const shown = ownPositions(positions, ticker, places);
          // Only what the close may take (130a): an outside position on the other side than the app's fills there holds nothing of the app's.
          const mine = shown.filter((x) => capOf(x, places) > 0);
          // A read lags (87a): while the entry part knows of a position now (the close's own fills move it, 93a), and LAG_MAX_MS hasn't
          // passed, the close isn't done, whatever the read shows.
          const known = knownSize();
          const lagging = known > 0 && clock() - startedMs < LAG_MAX_MS;
          // The first position the close's own fills don't cover yet; else, while lagging, the first one shown with room left under its
          // cap, for what the app knows is left of it (a read showing the position before the close's own fills is capped by what the app
          // knows, and by what the app put there).
          let pos = mine.find((x) => {
            const g = progress.get(x.subaccount);
            return g === undefined || g.filled < g.target;
          });
          let left = 0;
          if (pos === undefined && lagging) {
            pos = mine.find((x) => {
              const g = progress.get(x.subaccount);
              return g === undefined || g.filled < g.cap;
            });
            left = known;
          }
          if (pos === undefined) {
            if (lagging) {
              waited = true;
              log(
                shown.length === 0
                  ? 'perps closer: the reads show no position yet; trying again'
                  : "perps closer: the reads show no more of the app's position yet; trying again",
              );
            } else {
              log(
                shown.length === 0
                  ? 'perps closer: the position is flat; the close ends'
                  : mine.length === 0
                    ? 'perps closer: nothing the app put outside its subaccount is left there; the close ends'
                    : "perps closer: the close's own fills cover the position; the close ends",
              );
              return { kind: 'closed' };
            }
          } else {
            const size = Math.abs(pos.position);
            let g = progress.get(pos.subaccount);
            if (g === undefined) {
              // Outside the app's subaccount (130a): at most what the app's own fills put there, fixed at the close's first sight of it.
              const cap = capOf(pos, places);
              g = { target: Math.min(size, cap), filled: 0, cap };
              progress.set(pos.subaccount, g);
            }
            if (left > 0) g.target = Math.min(g.cap, g.filled + Math.min(size, left));
            const count = Math.min(size, g.target - g.filled);
            const side = pos.position > 0 ? 'ask' : 'bid';
            const price = closeLimitPrice(side, market);
            if (price === null) {
              log('perps closer: no book to close against; trying again');
            } else if (!keyAllows()) {
              log('perps closer: the trading key is held for cancels only; trying again');
            } else {
              let clientOrderId: string;
              try {
                clientOrderId = newOrderKey();
              } catch {
                clientOrderId = '';
              }
              if (clientOrderId.length === 0) throw new Error('no order key');
              try {
                o.noteCloseOrder?.(ticker, clientOrderId);
              } catch {
                log("perps closer: the entry part couldn't be told of a close order");
              }
              const request: MarginOrderRequest = {
                ticker,
                side,
                price,
                count,
                timeInForce: 'immediate_or_cancel',
                postOnly: false,
                reduceOnly: true,
                selfTradePrevention: 'maker',
                cancelOrderOnPause: false,
                clientOrderId,
                subaccount: pos.subaccount,
              };
              let outcome: MarginCreateOutcome;
              try {
                outcome = await o.orders.create(request, {
                  mayStillSend: () => !stopped && !cannotTrade() && keyAllows(),
                });
              } catch {
                outcome = { kind: 'unknown' };
              }
              if (outcome.kind === 'placed') {
                const filled = Number.isSafeInteger(outcome.fillCount) && outcome.fillCount > 0 ? outcome.fillCount : 0;
                g.filled += filled;
                try {
                  o.noteCloseFill?.(clientOrderId, filled);
                } catch {
                  log("perps closer: the entry part couldn't be told of a close's fills");
                }
                log(
                  filled >= count
                    ? 'perps closer: a close filled whole'
                    : filled > 0
                      ? 'perps closer: a close filled in part'
                      : 'perps closer: a close filled nothing',
                );
                // The close's own fills cover every position it has seen: it ends (a position it hasn't seen is the next try's).
                if (
                  filled >= count &&
                  mine.every((x) => (progress.get(x.subaccount)?.filled ?? 0) >= (progress.get(x.subaccount)?.target ?? Infinity)) &&
                  !(knownSize() > 0 && clock() - startedMs < LAG_MAX_MS)
                ) {
                  log("perps closer: the close's own fills cover the position; the close ends");
                  return { kind: 'closed' };
                }
                filledNow = filled >= count;
              } else {
                if (outcome.kind === 'unknown' || outcome.status !== 0) {
                  try {
                    o.alarm.note();
                  } catch {
                    log('perps closer: the error alarm could not be told');
                  }
                }
                log(
                  outcome.kind === 'unknown'
                    ? 'perps closer: a close has an unknown outcome; the next try reads the position'
                    : `perps closer: a close was refused (${String(outcome.code)})`,
                );
              }
            }
          }
        } else {
          log('perps closer: the reads for a close failed; trying again');
        }
      } catch {
        log('perps closer: a try failed; trying again');
      }
      // A pass that only waited out a lagging read isn't a try (94a).
      if (!waited) tries++;
      if (!waited && !filledNow && tries >= QUICK_TRIES && !alerted && !stopped) {
        alerted = true;
        log("perps closer: a close isn't filling; the owner is alerted, and it goes on trying");
        try {
          o.alert('close-not-filling');
        } catch {
          log('perps closer: the alert could not be raised');
        }
      }
    }
    return { kind: 'stopped' };
  };

  /**
   * After a close that ended flat (decision 51's 136a): FLAT_STOP_READ_MS later, one read of the market's stops in the app's subaccount, and
   * one line, whether a stop is left on the flat position. Read only: whether Kalshi keeps a whole-position stop once its position is flat
   * is unverified, and a delete could race a new entry's stop. While the entry part knows of a position there (a new entry, or a hand
   * position netted with the app's fill), a stop on it says nothing, so the line says so instead.
   */
  const readStopsLeft = async (ticker: string): Promise<void> => {
    const subaccount = subaccountNow();
    if (subaccount === undefined || stopped) return;
    await sleep(FLAT_STOP_READ_MS);
    if (stopped) return;
    const read = await within(() => o.orders.getCrossExitTriggers(ticker, { subaccount }), READ_DEADLINE_MS);
    if (stopped) return;
    const known = o.knownPosition?.(ticker);
    if (typeof known === 'number' && known !== 0) {
      log('perps closer: the entry part knows of a position in the market; its stops are not read');
      return;
    }
    const left = read !== TIMED_OUT && read.kind === 'ok' && read.triggers.some((t) => t.status === 'active' || t.status === 'pending_on_entry');
    // A trigger that didn't parse, or one Kalshi calls `unknown`, may still be live: with none active, the read proves nothing.
    const unsure = read === TIMED_OUT || read.kind !== 'ok' || read.skipped > 0 || read.triggers.some((t) => t.status === 'unknown');
    log(
      left
        ? 'perps closer: a stop is still set on the flat position'
        : unsure
          ? 'perps closer: the stops on the flat position could not be read'
          : 'perps closer: no stop is left on the flat position',
    );
  };

  const ask = (ticker: string, why: CloseReason): Promise<PerpsCloseResult> => {
    if (stopped) return Promise.resolve({ kind: 'refused', reason: 'stopped' });
    const existing = runs.get(ticker);
    if (existing !== undefined) {
      if (why === 'outside-subaccount') existing.outside = true;
      return existing.done;
    }
    const r: Run = {
      outside: why === 'outside-subaccount',
      toldUnnamable: false,
      outsideAt: undefined,
      done: Promise.resolve({ kind: 'stopped' }),
    };
    // Told as closing before anything of it runs (its cancels first).
    runs.set(ticker, r);
    r.done = Promise.resolve()
      .then(() => run(ticker, r))
      .catch((): PerpsCloseResult => {
        log('perps closer: a close failed');
        return { kind: 'stopped' };
      })
      .finally(() => {
        if (runs.get(ticker) === r) runs.delete(ticker);
      });
    void r.done
      .then((result) => (result.kind === 'closed' ? readStopsLeft(ticker) : undefined))
      .catch(() => log('perps closer: the stops on the flat position could not be read'));
    return r.done;
  };

  return {
    closeAtOnce(ticker, why) {
      try {
        if (typeof ticker !== 'string' || ticker.length === 0) return;
        void ask(ticker, why);
      } catch {
        log('perps closer: a close at once could not be started');
      }
    },
    close(ticker) {
      if (typeof ticker !== 'string' || ticker.length === 0) return Promise.resolve({ kind: 'closed' });
      return ask(ticker, 'owner');
    },
    closing(ticker) {
      return runs.has(ticker);
    },
    stop() {
      stopped = true;
      for (const t of [...timers]) {
        try {
          clearTimer(t);
        } catch {
          // stale by `stopped`
        }
      }
      timers.clear();
      for (const wake of [...waits]) wake();
      waits.clear();
    },
  };
}
