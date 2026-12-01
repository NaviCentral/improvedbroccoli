/**
 * The error-rate alarm (GUARDED: one of the order gateway's stops; step 9c-iii, KaDesk's decision 21 point 4, KaDesk's decision 43 point 2; docs/order-entry.md,
 * "Kalshi's errors and the clock").
 *
 * It counts the order requests that reached Kalshi and failed: a create, an amend (a move, fluffyfiesta's decision 29 point 1) or a cancel Kalshi answered with an
 * error (a post-only cross included), or whose outcome is unknown. A call refused before anything was sent (status 0: no key, withdrawn, synthetic) is no request and doesn't
 * count, and neither does a cancel answered "not found" (the order had ended, which is what a cancel wants). While `ALARM_FAILURES` fall within
 * the last `ALARM_WINDOW_MS`, the alarm is on: the gateway refuses new orders (`error-alarm`), without latching, and cancels and immediate closes
 * still go (decision 47; decision 45's 90a for a perps close). It goes off
 * by itself as the failures age out.
 *
 * Its clock should never step back (the gateway gives it `performance.now`): a PC clock set forward would otherwise age the failures out early.
 * A clock that gives something other than a finite number counts as on (as one that throws does, in the gateway), and such a time is never kept.
 * It keeps only the latest `ALARM_FAILURES` times, so it stays small whatever the rate. It lives in memory: a new core starts with none held.
 * One alarm serves both gateways (decision 44's 82a; decision 46): the core makes it (`createSharedErrorAlarm`) and hands it to the
 * event gateway (`alarm`), the perps gateway and the perps closes, so 5 failures in either market stop new orders in both. The shared
 * alarm says its own on and off lines, once each: the on line from whichever note turns it on, the off line from whichever look first
 * finds it off (a gateway given it says none of its own). A gateway given none makes its own.
 */
import type { AmendOutcome, CancelOutcome, CreateOutcome } from '../kalshi/orders';

/** KaDesk's decision 21 point 4: 5 failed order requests within 60 s. */
export const ALARM_FAILURES = 5;
export const ALARM_WINDOW_MS = 60_000;

/** Whether a create's outcome is a failed request: Kalshi answered with an error, or the outcome is unknown. */
export function createFailed(outcome: CreateOutcome): boolean {
  if (outcome.kind === 'unknown') return true;
  return outcome.kind === 'refused' && outcome.status !== 0;
}

/** Whether an amend's outcome is a failed request (fluffyfiesta's decision 29 point 1): Kalshi answered with an error, or the outcome is unknown. A withdrawn amend (status 0) is none. */
export function amendFailed(outcome: AmendOutcome): boolean {
  if (outcome.kind === 'unknown') return true;
  return outcome.kind === 'refused' && outcome.status !== 0;
}

/** Whether a cancel's outcome is a failed request: Kalshi answered with an error, or the outcome is unknown ("not found" isn't one). */
export function cancelFailed(outcome: CancelOutcome): boolean {
  if (outcome.kind === 'unknown') return true;
  return outcome.kind === 'refused' && outcome.status !== 0;
}

export class ErrorAlarm {
  /** The latest failures' times, oldest first, at most `ALARM_FAILURES`. */
  private readonly times: number[] = [];

  constructor(private readonly now: () => number) {}

  /** One failed order request, now. */
  note(): void {
    const t = this.now();
    if (!Number.isFinite(t)) return;
    this.times.push(t);
    if (this.times.length > ALARM_FAILURES) this.times.shift();
  }

  /**
   * Whether the alarm is on now: `ALARM_FAILURES` failures, the oldest of them less than `ALARM_WINDOW_MS` ago. The clock is read first, whatever
   * is held, so a clock that throws always throws here (the gateway counts that as on), and one that isn't a finite number is on.
   */
  on(): boolean {
    const now = this.now();
    if (!Number.isFinite(now)) return true;
    const oldest = this.times[0];
    return this.times.length >= ALARM_FAILURES && oldest !== undefined && now - oldest < ALARM_WINDOW_MS;
  }
}

export const SHARED_ON_LINE = 'error alarm: on: 5 order requests failed within 60 s, in either market; new orders are refused in both until the rate falls';
export const SHARED_OFF_LINE = 'error alarm: off';

/** The alarm both gateways share. Never throws: a clock that throws is no note, and counts as on at a look; a log that throws harms nothing. */
export interface SharedErrorAlarm {
  note(): void;
  on(): boolean;
}

/** One `ErrorAlarm` for both gateways, saying `SHARED_ON_LINE` as a note turns it on and `SHARED_OFF_LINE` as a look first finds it off. */
export function createSharedErrorAlarm(o: { now: () => number; log: (line: string) => void }): SharedErrorAlarm {
  const alarm = new ErrorAlarm(o.now);
  let wasOn = false;
  const say = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written harms nothing
    }
  };
  return {
    note() {
      try {
        // judged from the alarm itself, before and after, so a turn on after the failures aged out unseen is said too
        const before = alarm.on();
        alarm.note();
        if (!before && alarm.on()) {
          wasOn = true;
          say(SHARED_ON_LINE);
        }
      } catch {
        // a clock that throws: the next look counts as on
      }
    },
    on() {
      let on: boolean;
      try {
        on = alarm.on();
      } catch {
        return true;
      }
      if (wasOn && !on) {
        wasOn = false;
        say(SHARED_OFF_LINE);
      }
      return on;
    },
  };
}
