/**
 * improvedbroccoli's offset from Kalshi's clock (GUARDED: the clock offset; step 9c-i, KaDesk's decision 40 point 2; docs/order-entry.md, "Kalshi's errors and the
 * clock"). Measured from the `Date` header of Kalshi's REST answers, which every answer carries, in whole seconds (seen 2026-11-19):
 *  - each answer gives one sample: Kalshi's time, taken as the middle of the second the header names (+500 ms), less the PC's time at the middle
 *    of the request (when it was sent and when the answer came, averaged);
 *  - a header that is absent, or not in the HTTP date form (`Thu, 19 Nov 2026 18:21:25 GMT`), gives none, and so does a request that took
 *    longer than `MAX_ROUND_TRIP_MS` (its middle is too uncertain) or whose times run backwards;
 *  - a cached answer gives none (`measuring`): Kalshi's public reads may be cached for a few seconds (`Cache-Control: max-age`), and a cached
 *    answer keeps the `Date` of when it was made. One with an `Age` header above 0, or an `X-Cache` that says a hit, is passed over;
 *  - the offset is the median of the last `SAMPLES` samples, so one odd answer doesn't move it; none is known before the first sample.
 * The measure is to about a second (the header's resolution), well inside the gateway's 5 s limit. Requests are signed with `signNow` (step
 * 9c-i, second part): Kalshi's time by the offset, or the PC's before the first sample, in whole milliseconds (a sample, and a median of two, can
 * be fractional, and Kalshi's timestamp header is a whole number). `onMove` tells a listener (the core's message to main, which signs with it
 * too) when the offset is first measured, whenever it has moved by `REPORT_STEP_MS` since it was last told, and at least every `RETELL_MS` while
 * samples come, so a figure lost on the way is sent again. Never throws.
 */

/** The samples the median is taken over. */
export const SAMPLES = 7;
/** A request that took longer than this gives no sample. */
export const MAX_ROUND_TRIP_MS = 2_000;
/** The HTTP date form (RFC 9110's IMF-fixdate), the only one taken. */
const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
/** The offset is told to `onMove`'s listener again once it has moved this far from the last figure told. */
export const REPORT_STEP_MS = 250;
/** The offset is told again, moved or not, once this long has passed since it was last told (at the next sample). */
export const RETELL_MS = 60_000;
/** Half a second: Kalshi's time is taken as the middle of the second its `Date` header names. */
const HALF_SECOND = 500;

export class ClockOffset {
  private readonly samples: number[] = [];
  private listener: ((offsetMs: number) => void) | undefined;
  private told: number | undefined;
  private toldAt = 0;

  /** `pcNow`: the PC's clock (tests give their own). */
  constructor(private readonly pcNow: () => number = Date.now) {}

  /** One answer's `Date` header, with the PC's times when its request was sent and when the answer came. Never throws. */
  observe(date: string | null | undefined, sentAtMs: number, receivedAtMs: number): void {
    if (typeof date !== 'string' || !HTTP_DATE.test(date)) return;
    const kalshiMs = Date.parse(date);
    if (!Number.isFinite(kalshiMs)) return;
    if (!Number.isFinite(sentAtMs) || !Number.isFinite(receivedAtMs)) return;
    const roundTrip = receivedAtMs - sentAtMs;
    if (roundTrip < 0 || roundTrip > MAX_ROUND_TRIP_MS) return;
    this.samples.push(kalshiMs + HALF_SECOND - (sentAtMs + receivedAtMs) / 2);
    if (this.samples.length > SAMPLES) this.samples.shift();
    this.tell();
  }

  /** The listener told the offset when it is first measured and whenever it has moved by `REPORT_STEP_MS`; it starts again from nothing told. */
  onMove(listener: (offsetMs: number) => void): void {
    this.listener = listener;
    this.told = undefined;
    this.tell();
  }

  private tell(): void {
    const offset = this.offsetMs();
    if (offset === undefined || this.listener === undefined) return;
    if (this.told !== undefined && Math.abs(offset - this.told) < REPORT_STEP_MS && this.pcNow() - this.toldAt < RETELL_MS) return;
    this.told = offset;
    this.toldAt = this.pcNow();
    try {
      this.listener(offset);
    } catch {
      // a listener that throws harms nothing: it is told again when the offset next moves, or a minute on
    }
  }

  /** Kalshi's clock less the PC's, in milliseconds (positive: the PC is behind); undefined before the first sample. */
  offsetMs(): number | undefined {
    if (this.samples.length === 0) return undefined;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  }

  /** The time to sign a request with, in whole milliseconds: Kalshi's time by the offset, or the PC's before the first sample. */
  signNow(): number {
    return Math.round(this.kalshiNow() ?? this.pcNow());
  }

  /** Kalshi's time now, by the PC's clock and the offset; undefined before the first sample. */
  kalshiNow(): number | undefined {
    const offset = this.offsetMs();
    return offset === undefined ? undefined : this.pcNow() + offset;
  }
}

/** What `measuring` needs of an answer: its headers, read by name. */
interface WithHeaders {
  headers?: { get?(name: string): string | null } | null;
}

/**
 * A `fetch` that tells `clock` the `Date` header of every answer it gets (any status), with when the request was sent and the answer came.
 * The answer is passed on unchanged; a failure to read the header is ignored.
 */
export function measuring<A extends unknown[], R>(fetchFn: (...args: A) => Promise<R>, clock: ClockOffset, pcNow: () => number = Date.now): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const sentAtMs = pcNow();
    const res = await fetchFn(...args);
    try {
      // The answer's type may not declare its headers (the order client's names only what it reads); a real answer has them.
      const headers = (res as WithHeaders | null | undefined)?.headers;
      const age = headers?.get?.('age');
      const cache = headers?.get?.('x-cache');
      // A cached answer keeps the `Date` of when it was made: no sample.
      if ((typeof age === 'string' && age.trim() !== '' && age.trim() !== '0') || (typeof cache === 'string' && /hit/i.test(cache))) return res;
      clock.observe(headers?.get?.('date') ?? null, sentAtMs, pcNow());
    } catch {
      // an answer whose header can't be read gives no sample
    }
    return res;
  };
}
