/**
 * The start's check for a perps position left without a stop (GUARDED: the money path; decision 51's 140a, decision 52;
 * docs/perps-gateway.md, "6-2a"). A quit while the gateway sets a position's stop (during any of its waits) leaves the position with
 * neither a stop nor a close, and the app keeps no intended stop price across a restart: so at the start, in its own rounds (decision
 * 52's 153a: as soon as the trading key is held, whatever the start-up's cancels are waiting on), each open perps position in the app's
 * subaccount must have a stop Kalshi holds, and one with none is closed at once, as a refused stop is (`stop-unconfirmed`, through the
 * closes' part). A press's end runs the same rule for an open position the gateway holds no stop for (154a; `label`).
 *
 * - **What it reads:** the app's subaccount's positions (`positions`), then, for each open one in a perps market (`PERPS_MARKETS`, a
 *   position not 0), the market's cross triggers in that subaccount (`triggers`).
 * - **A stop** is what the gateway counts before an add: a trigger `active` that is a trailing stop or has a stop-loss (a take-profit
 *   alone, or one `pending_on_entry` on an order that hasn't filled, doesn't protect the open position). A read with none and every
 *   trigger read is a bare position: its close is asked for, with a line. One with a trigger it couldn't read (`skipped > 0`) and no stop
 *   proves nothing.
 * - **The answer** is true when every read was whole: each open position has a stop or its close was asked for. A read that fails,
 *   rejects or proves nothing answers false, and the start-up's next round runs the check again (a close asked twice joins the first).
 *   With no subaccount it answers false.
 * - **The rounds** (`createBarePositionsRounds`): the check, again `ROUND_GAP_FIRST_MS` later, the gap doubling to `ROUND_GAP_MAX_MS`,
 *   until it answers true (`done()`), or `stop()`.
 * - **Lines** are fixed phrases with counts only, starting with `label` ('perps start-up' unless given): never a market, a price or a
 *   count.
 */
import type { PerpPosition } from '../kalshi/margin-account';
import type { ExitTriggersRead } from '../kalshi/orders-margin';
import { PERPS_MARKETS } from './limits';
import { ROUND_GAP_FIRST_MS, ROUND_GAP_MAX_MS } from './start-up';

export interface BarePositionsOptions {
  /** The app's subaccount's perps positions, read fresh (`PerpsAllReads.positions`). */
  positions: () => Promise<readonly PerpPosition[]>;
  /** The market's cross triggers in the subaccount (`getCrossExitTriggers`). */
  triggers: (ticker: string, q: { subaccount: number }) => Promise<ExitTriggersRead>;
  /** The app's perps subaccount (1 to 63), else none. */
  subaccount: () => number | undefined;
  /** Asks the closes' part for a close at once of the market's position (`stop-unconfirmed`). */
  closeAtOnce: (ticker: string) => void;
  /** What each line starts with: 'perps start-up' unless given. */
  label?: string;
  /** Whether the rounds this check runs in are still going: looked at after each read and before each close (left out: always). */
  live?: () => boolean;
  log: (line: string) => void;
}

const isSubaccount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 63;

export async function checkBarePositions(o: BarePositionsOptions): Promise<boolean> {
  const label = o.label ?? 'perps start-up';
  const log = (line: string): void => {
    try {
      o.log(`${label}: ${line}`);
    } catch {
      // a line that can't be written harms nothing
    }
  };
  const live = (): boolean => o.live === undefined || o.live();
  const subaccount = o.subaccount();
  if (!isSubaccount(subaccount)) return false;
  let positions: readonly PerpPosition[];
  try {
    positions = await o.positions();
    if (!live()) return false;
  } catch {
    log("the positions could not be read for their stops; the next round reads them again");
    return false;
  }
  const open = positions.filter(
    (p) => p.subaccount === subaccount && PERPS_MARKETS.includes(p.ticker) && Number.isSafeInteger(p.position) && p.position !== 0,
  );
  let whole = true;
  for (const ticker of new Set(open.map((p) => p.ticker))) {
    let read: ExitTriggersRead;
    try {
      read = await o.triggers(ticker, { subaccount });
    } catch {
      read = { kind: 'failed', code: 'unreadable' };
    }
    if (!live()) return false;
    if (read.kind !== 'ok') {
      log("a position's stops could not be read; the next round reads them again");
      whole = false;
      continue;
    }
    if (read.triggers.some((t) => t.status === 'active' && (t.kind === 'trailing' || t.stopLossPrice !== undefined))) continue;
    if (read.skipped > 0) {
      log("a position's stops had one that could not be read; the next round reads them again");
      whole = false;
      continue;
    }
    log('a position has no stop on Kalshi; it is closed at once');
    try {
      o.closeAtOnce(ticker);
    } catch {
      log('the close at once could not be asked for; the next round asks again');
      whole = false;
    }
  }
  if (whole && open.length > 0) log('every open position has its stop, or is being closed');
  return whole;
}

export interface BarePositionsRounds {
  /** Begins the rounds, once (later calls do nothing). */
  run(): void;
  /** Whether a round answered true. */
  done(): boolean;
  /** Ends them: no read, close, timer or line after this. */
  stop(): void;
}

/**
 * The check in rounds (decision 52's 153a): again after a round that answers false, `ROUND_GAP_FIRST_MS` doubling to `ROUND_GAP_MAX_MS`.
 * `check` is given whether the rounds are still going, for its own looks after each await.
 */
export function createBarePositionsRounds(
  check: (live: () => boolean) => Promise<boolean>,
  o: { setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void },
): BarePositionsRounds {
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  let ran = false;
  let finished = false;
  let stopped = false;
  let timer: unknown;
  let hasTimer = false;
  let gap = ROUND_GAP_FIRST_MS;
  const go = (): void => {
    hasTimer = false;
    if (stopped || finished) return;
    void (async (): Promise<boolean> => {
      try {
        return (await check(() => !stopped)) === true;
      } catch {
        return false;
      }
    })().then((whole) => {
      if (stopped) return;
      if (whole) {
        finished = true;
        return;
      }
      const wait = gap;
      gap = Math.min(gap * 2, ROUND_GAP_MAX_MS);
      try {
        timer = setTimer(go, wait);
        hasTimer = true;
      } catch {
        // without a timer the rounds end here, not done
      }
    });
  };
  return {
    run() {
      if (ran || stopped) return;
      ran = true;
      go();
    },
    done: () => finished,
    stop() {
      stopped = true;
      if (!hasTimer) return;
      hasTimer = false;
      try {
        clearTimer(timer);
      } catch {
        // the timer's round finds the rounds stopped and does nothing
      }
    },
  };
}
