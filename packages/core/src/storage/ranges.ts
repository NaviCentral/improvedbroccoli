/**
 * Inclusive integer ranges, for tracking which stretches of a market's candles
 * have already been fetched from Kalshi. Pure functions, no storage.
 *
 * Candle windows are in Kalshi's END-stamp domain, and Kalshi includes both
 * ends of a window (`start_ts <= end_period_ts <= end_ts`, checked live), so
 * the ranges are inclusive on both sides too.
 */

export interface Range {
  /** First second covered. */
  lo: number;
  /** Last second covered. */
  hi: number;
}

function check(r: Range): void {
  if (!Number.isInteger(r.lo) || !Number.isInteger(r.hi) || r.lo > r.hi) {
    throw new RangeError(`invalid range: ${r.lo}..${r.hi}`);
  }
}

/** Adds `add` to a list of ranges, joining any that overlap or touch. Returns a new sorted list. */
export function mergeRange(ranges: readonly Range[], add: Range): Range[] {
  check(add);
  const out: Range[] = [];
  let cur = { ...add };
  for (const r of [...ranges].sort((a, b) => a.lo - b.lo)) {
    if (r.hi + 1 < cur.lo) out.push(r); // entirely before
    else if (r.lo > cur.hi + 1) {
      out.push(cur); // entirely after: `cur` is finished
      cur = { ...r };
    } else {
      cur = { lo: Math.min(cur.lo, r.lo), hi: Math.max(cur.hi, r.hi) };
    }
  }
  out.push(cur);
  return out;
}

/** The parts of `want` that `covered` does not cover. */
export function gaps(covered: readonly Range[], want: Range): Range[] {
  check(want);
  const out: Range[] = [];
  let next = want.lo;
  for (const r of [...covered].sort((a, b) => a.lo - b.lo)) {
    if (r.hi < next) continue;
    if (r.lo > want.hi) break;
    if (r.lo > next) out.push({ lo: next, hi: r.lo - 1 });
    next = Math.max(next, r.hi + 1);
    if (next > want.hi) return out;
  }
  if (next <= want.hi) out.push({ lo: next, hi: want.hi });
  return out;
}

/** Splits a range into pieces no wider than `maxSpan` seconds (hi - lo). */
export function chunk(range: Range, maxSpan: number): Range[] {
  check(range);
  if (!(maxSpan >= 0) || !Number.isInteger(maxSpan)) throw new RangeError('maxSpan must be a non-negative integer');
  const out: Range[] = [];
  for (let lo = range.lo; lo <= range.hi; lo += maxSpan + 1) {
    out.push({ lo, hi: Math.min(range.hi, lo + maxSpan) });
  }
  return out;
}
