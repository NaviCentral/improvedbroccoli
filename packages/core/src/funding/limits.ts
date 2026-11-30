/**
 * The limits of the shard funding (the cash improvedbroccoli moves between exchange shards 0, 2 and 3 itself; docs/order-entry.md, "As built
 * (shard funding)"). Constants in micro-dollars ($0.000001) and milliseconds; changing one is the owner's decision, as with `DAILY_CAP`.
 * Two environment variables may LOWER a limit, never raise one (named use: the owner's or Claude's production check of the funding,
 * at the owner's word). A value that is not a plain whole number, or that would raise the limit, is ignored with a fixed phrase.
 *
 * `splitShortfall` is the pure part of the mover: it turns what an order or a floor is short by into the moves that cover it, every
 * move within the per-move cap, the whole within what is left of the day, or refuses all of it. It never plans part of a shortfall.
 */

/** Kalshi's transfer amount is in centicents ($0.0001): 100 micro-dollars. */
export const CENTICENT_MICRO = 100;

/** The exchange shards cash is moved between: both ends of a move are among these, and never the same (shard 1 is never used). */
export const FUNDED_SHARDS: readonly number[] = Object.freeze([0, 2, 3]);

/** What each funded shard keeps: $10 on shards 2 and 3, nothing on shard 0. A shard never gives cash below its floor. */
export const FLOOR_MICRO: Readonly<Record<number, number>> = Object.freeze({ 0: 0, 2: 10_000_000, 3: 10_000_000 });

/** The most one move may carry: $25. */
export const MOVE_MAX_MICRO = 25_000_000;
/** The same cap in Kalshi's unit, whole centicents (250,000). */
export const MOVE_MAX_CENTICENTS = MOVE_MAX_MICRO / CENTICENT_MICRO;
/** The most that may be moved in one day (the PC's local date): $100. */
export const DAY_MAX_MICRO = 100_000_000;

/** How long an order waits for its move(s) to be complete and visible: 6 s (the owner's decision after the production check of 2026-11-23: moves took 0.7 to 0.8 s, an order's whole wait about 4 s). */
export const ORDER_WAIT_MS = 6_000;
/**
 * A move's cash is treated as possibly not yet visible in Kalshi's balance for this long after the move is `complete`: 15 s (a
 * guess, to be measured by the production check). Until then it still counts as leaving the source and as not yet arrived.
 */
export const SETTLE_MS = 15_000;
/** A floor top-up fires only when a shard is at least this far under its floor: $1. */
export const TOP_UP_MIN_MICRO = 1_000_000;

/** Polling a move's status: every 300 ms for the first 3 s, then every second. */
export const POLL_FAST_MS = 300;
export const POLL_FAST_FOR_MS = 3_000;
export const POLL_SLOW_MS = 1_000;

/** Looking up a move of unknown outcome in Kalshi's list: every 2 s, for up to 60 s, then it is `lost` (and stays counted). */
export const LOOKUP_EVERY_MS = 2_000;
export const LOOKUP_WINDOW_MS = 60_000;
/** A move that stays pending this long is reported as stuck on the funding line. */
export const STUCK_NOTICE_MS = 30 * 60 * 1000;
/** How long the journal keeps its entries. */
export const JOURNAL_KEEP_MS = 14 * 24 * 60 * 60 * 1000;

export const FLOOR_ENV = 'IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO';
export const WAIT_ENV = 'IMPROVEDBROCCOLI_FUNDING_WAIT_MS';

/** The fixed phrases a refused setting, or a setting that lowered a limit, logs (never the value). */
export const LOG_FLOOR_IGNORED = 'funding: the floor setting was ignored (it can only lower the floor, as a whole number of micro-dollars)';
export const LOG_WAIT_IGNORED = 'funding: the wait setting was ignored (it can only shorten the wait, as a whole number of milliseconds)';
export const LOG_FLOOR_LOWERED = 'funding: a lowered floor is in force';
export const LOG_WAIT_SHORTENED = 'funding: a shortened order wait is in force';

/** The limits in force: the constants, as far as the environment lowered them. */
export interface FundingLimits {
  /** The floor of each funded shard. */
  floorMicro: Readonly<Record<number, number>>;
  orderWaitMs: number;
  /** Whether the caps are lifted now (Kenning's decision 55's lift): while they are, every floor is none (Kenning's decision 61). Absent, a throw or
   *  anything but exactly `true`: the floors hold, as the gateway keeps the caps. */
  capsLifted?: () => boolean;
}

/**
 * A shard's floor now (Kenning's decision 61, the owner's rule of 2026-11-25): none while the caps are lifted, so shards 2 and 3 give all their
 * available cash to an order on another shard and aren't topped up; the limits' own floor otherwise, and whenever the lift can't be
 * read.
 */
export function floorOf(limits: FundingLimits, shard: number): number {
  let lifted = false;
  try {
    lifted = (limits.capsLifted?.() as unknown) === true;
  } catch {
    lifted = false;
  }
  return lifted ? 0 : (limits.floorMicro[shard] ?? FLOOR_MICRO[shard] ?? 0);
}

/** The largest floor: what an environment value for the floor is held to. */
const FLOOR_CEILING_MICRO = Math.max(...Object.values(FLOOR_MICRO));
const WHOLE_NUMBER = /^(0|[1-9]\d*)$/;

/** The whole number in `text` ("0", "250"), or undefined: no sign, no fraction, no exponent, no padding or leading zero, nothing else. */
function wholeNumber(text: string): number | undefined {
  if (!WHOLE_NUMBER.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * The limits for an environment. `IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO` (0 up to the largest floor) sets every shard's floor to the lower of
 * its constant and the value; `IMPROVEDBROCCOLI_FUNDING_WAIT_MS` (1 up to the constant) shortens the order's wait. Anything else (larger,
 * non-numeric, negative, fractional, leading zeros, empty) is ignored and logged with a fixed phrase; a value that does lower a limit
 * is applied and logged with another. Never throws.
 */
export function readFundingLimits(env: Readonly<Record<string, string | undefined>> = process.env, log?: (line: string) => void): FundingLimits {
  let floorMicro: Record<number, number> = { ...FLOOR_MICRO };
  let orderWaitMs = ORDER_WAIT_MS;
  const rawFloor = env[FLOOR_ENV];
  if (rawFloor !== undefined) {
    const v = wholeNumber(rawFloor);
    if (v !== undefined && v <= FLOOR_CEILING_MICRO) {
      floorMicro = Object.fromEntries(Object.entries(FLOOR_MICRO).map(([shard, c]) => [shard, Math.min(c, v)]));
      if (v < FLOOR_CEILING_MICRO) log?.(LOG_FLOOR_LOWERED);
    } else {
      log?.(LOG_FLOOR_IGNORED);
    }
  }
  const rawWait = env[WAIT_ENV];
  if (rawWait !== undefined) {
    const v = wholeNumber(rawWait);
    if (v !== undefined && v >= 1 && v <= ORDER_WAIT_MS) {
      orderWaitMs = v;
      if (v < ORDER_WAIT_MS) log?.(LOG_WAIT_SHORTENED);
    } else log?.(LOG_WAIT_IGNORED);
  }
  return { floorMicro, orderWaitMs };
}

/** Whether `shard` is one of the funded shards. */
export const isFundedShard = (shard: unknown): shard is number => typeof shard === 'number' && FUNDED_SHARDS.includes(shard);

/** Whether a move from one shard to another is allowed: both funded, never the same. */
export const moveAllowed = (from: unknown, to: unknown): boolean => isFundedShard(from) && isFundedShard(to) && from !== to;

/** An amount rounded UP to a whole centicent; undefined for anything that is not a positive safe integer amount of micro-dollars. */
export function roundUpToCenticent(micro: number): number | undefined {
  if (!Number.isSafeInteger(micro) || micro <= 0) return undefined;
  const up = Math.ceil(micro / CENTICENT_MICRO) * CENTICENT_MICRO;
  return Number.isSafeInteger(up) ? up : undefined;
}

/** Micro-dollars as Kalshi's whole centicents; the amount must already be a whole number of them. */
export function toCenticents(micro: number): number {
  if (!Number.isSafeInteger(micro) || micro <= 0 || micro % CENTICENT_MICRO !== 0) throw new RangeError('not a whole centicent amount');
  return micro / CENTICENT_MICRO;
}

/** A shard that can give cash: `freeMicro` is what it can give now (its available cash less its floor and what its orders hold). */
export interface FundingSource {
  shard: number;
  freeMicro: number;
}

export interface PlannedMove {
  from: number;
  amountMicro: number;
}

export type SplitResult =
  | { ok: true; moves: PlannedMove[] }
  /**
   * `limit`: the whole shortfall does not fit in what is left of the day. `source`: the sources can't cover it. `invalid`: the shortfall
   * isn't a positive whole amount, a programming error that sends nothing.
   */
  | { ok: false; refusal: 'limit' | 'source' | 'invalid' };

/**
 * The moves that cover a shortfall, or a refusal; never a partial plan. The shortfall is rounded up to a whole centicent; if the
 * rounded total exceeds `dayLeftMicro` the refusal is `limit` (checked before the sources). Cash is taken from the source with the
 * most free cash first, until it has given what it may (its free cash, down to a whole centicent), then the next; each move is at most
 * `MOVE_MAX_MICRO`, so a $60 shortfall from one source is $25, $25, $10. A source that is not a funded shard, has no usable free
 * cash, or is listed twice (the smaller figure counts) is not used. Sources that cannot together cover the total give `source`.
 * Never throws.
 */
export function splitShortfall(shortfallMicro: number, sources: readonly FundingSource[], dayLeftMicro: number): SplitResult {
  const total = roundUpToCenticent(shortfallMicro);
  if (total === undefined) return { ok: false, refusal: 'invalid' };
  if (!Number.isFinite(dayLeftMicro) || total > dayLeftMicro) return { ok: false, refusal: 'limit' };
  const free = new Map<number, number>();
  for (const s of sources) {
    if (!isFundedShard(s.shard)) continue;
    const usable = Number.isFinite(s.freeMicro) && s.freeMicro > 0 ? Math.floor(s.freeMicro / CENTICENT_MICRO) * CENTICENT_MICRO : 0;
    free.set(s.shard, Math.min(usable, free.get(s.shard) ?? Number.POSITIVE_INFINITY));
  }
  const ordered = [...free.entries()].filter(([, cash]) => cash > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const moves: PlannedMove[] = [];
  let need = total;
  for (const [shard, cash] of ordered) {
    let give = Math.min(need, cash);
    need -= give;
    while (give > 0) {
      const amountMicro = Math.min(give, MOVE_MAX_MICRO);
      moves.push({ from: shard, amountMicro });
      give -= amountMicro;
    }
    if (need === 0) break;
  }
  if (need > 0) return { ok: false, refusal: 'source' };
  return { ok: true, moves };
}
