import { describe, expect, it } from 'vitest';
import {
  CENTICENT_MICRO,
  DAY_MAX_MICRO,
  FLOOR_ENV,
  FLOOR_MICRO,
  floorOf,
  FUNDED_SHARDS,
  LOG_FLOOR_IGNORED,
  LOG_FLOOR_LOWERED,
  LOG_WAIT_IGNORED,
  LOG_WAIT_SHORTENED,
  LOOKUP_EVERY_MS,
  LOOKUP_WINDOW_MS,
  MOVE_MAX_CENTICENTS,
  MOVE_MAX_MICRO,
  ORDER_WAIT_MS,
  POLL_FAST_FOR_MS,
  POLL_FAST_MS,
  POLL_SLOW_MS,
  SETTLE_MS,
  TOP_UP_MIN_MICRO,
  WAIT_ENV,
  isFundedShard,
  moveAllowed,
  readFundingLimits,
  roundUpToCenticent,
  splitShortfall,
  toCenticents,
} from './limits';

const D = 1_000_000; // one dollar in micro-dollars

describe('the funding constants', () => {
  it('are the decided numbers, in micro-dollars and milliseconds', () => {
    expect(FUNDED_SHARDS).toEqual([0, 2, 3]);
    expect(FLOOR_MICRO).toEqual({ 0: 0, 2: 10 * D, 3: 10 * D });
    expect(MOVE_MAX_MICRO).toBe(25 * D);
    expect(DAY_MAX_MICRO).toBe(100 * D);
    expect(ORDER_WAIT_MS).toBe(6_000);
    expect(TOP_UP_MIN_MICRO).toBe(1 * D);
    expect(CENTICENT_MICRO).toBe(100);
    expect([POLL_FAST_MS, POLL_FAST_FOR_MS, POLL_SLOW_MS]).toEqual([300, 3000, 1000]);
    expect([LOOKUP_EVERY_MS, LOOKUP_WINDOW_MS]).toEqual([2000, 60_000]);
    expect(SETTLE_MS).toBe(15_000);
    expect(MOVE_MAX_CENTICENTS).toBe(250_000);
    expect(MOVE_MAX_CENTICENTS * CENTICENT_MICRO).toBe(MOVE_MAX_MICRO);
  });

  it('are frozen: nothing can change a limit at run time', () => {
    expect(Object.isFrozen(FUNDED_SHARDS)).toBe(true);
    expect(Object.isFrozen(FLOOR_MICRO)).toBe(true);
    expect(() => (FUNDED_SHARDS as number[]).push(1)).toThrow();
    expect(() => ((FLOOR_MICRO as Record<number, number>)[2] = 99)).toThrow();
    expect(FUNDED_SHARDS).toEqual([0, 2, 3]);
    expect(FLOOR_MICRO[2]).toBe(10 * D);
  });

  it('allow a move only between two different funded shards (never shard 1)', () => {
    for (const s of [0, 2, 3]) expect(isFundedShard(s)).toBe(true);
    for (const s of [1, 4, -1, 2.5, '2', undefined]) expect(isFundedShard(s)).toBe(false);
    for (const [a, b] of [[0, 2], [2, 0], [0, 3], [3, 0], [2, 3], [3, 2]]) expect(moveAllowed(a, b)).toBe(true);
    for (const [a, b] of [[0, 0], [2, 2], [1, 2], [2, 1], [0, 1], [3, 4], [undefined, 2]]) expect(moveAllowed(a, b)).toBe(false);
  });
});

describe('the floors while the caps are lifted (Kenning\'s decision 61)', () => {
  it('are none while the caps are lifted, and the limits\' own otherwise: absent, false, a throw or anything but true', () => {
    const base = readFundingLimits({});
    expect(floorOf({ ...base, capsLifted: () => true }, 2)).toBe(0);
    expect(floorOf({ ...base, capsLifted: () => true }, 3)).toBe(0);
    expect(floorOf({ ...base, capsLifted: () => false }, 2)).toBe(10 * D);
    expect(floorOf(base, 3)).toBe(10 * D);
    expect(floorOf({ ...base, capsLifted: () => { throw new Error('x'); } }, 2)).toBe(10 * D);
    expect(floorOf({ ...base, capsLifted: () => 'yes' as unknown as boolean }, 2)).toBe(10 * D);
    expect(floorOf(base, 0)).toBe(0);
  });
});

describe('the lower-only settings', () => {
  const read = (env: Record<string, string | undefined>) => {
    const lines: string[] = [];
    return { limits: readFundingLimits(env, (l) => lines.push(l)), lines };
  };

  it('without settings, are the constants and say nothing', () => {
    const { limits, lines } = read({});
    expect(limits).toEqual({ floorMicro: { 0: 0, 2: 10 * D, 3: 10 * D }, orderWaitMs: ORDER_WAIT_MS });
    expect(lines).toEqual([]);
  });

  it('a lower floor applies to shards 2 and 3 and never raises shard 0', () => {
    expect(read({ [FLOOR_ENV]: '0' }).limits.floorMicro).toEqual({ 0: 0, 2: 0, 3: 0 });
    expect(read({ [FLOOR_ENV]: '5000000' }).limits.floorMicro).toEqual({ 0: 0, 2: 5 * D, 3: 5 * D });
    expect(read({ [FLOOR_ENV]: '10000000' }).limits.floorMicro).toEqual({ 0: 0, 2: 10 * D, 3: 10 * D });
  });

  it('a shorter wait applies, from 1 ms up to the constant', () => {
    expect(read({ [WAIT_ENV]: '1' }).limits.orderWaitMs).toBe(1);
    expect(read({ [WAIT_ENV]: '2500' }).limits.orderWaitMs).toBe(2500);
    expect(read({ [WAIT_ENV]: '6000' }).limits.orderWaitMs).toBe(6000);
    expect(read({ [WAIT_ENV]: String(ORDER_WAIT_MS) }).limits.orderWaitMs).toBe(ORDER_WAIT_MS);
  });

  it('a larger floor is ignored, with the fixed phrase', () => {
    const { limits, lines } = read({ [FLOOR_ENV]: '10000001' });
    expect(limits.floorMicro).toEqual({ 0: 0, 2: 10 * D, 3: 10 * D });
    expect(lines).toEqual([LOG_FLOOR_IGNORED]);
  });

  it('a longer or zero wait is ignored, with the fixed phrase', () => {
    for (const v of [String(ORDER_WAIT_MS + 1), '10000', '0', '99999999']) {
      const { limits, lines } = read({ [WAIT_ENV]: v });
      expect(limits.orderWaitMs).toBe(ORDER_WAIT_MS);
      expect(lines).toEqual([LOG_WAIT_IGNORED]);
    }
  });

  it('a value that is not a plain whole number is ignored: non-numeric, negative, fractional, signed, padded, exponent, empty', () => {
    for (const v of ['abc', '-1', '5.5', '+5', ' 5', '5 ', '1e6', '', '0x10', 'NaN', 'Infinity', '9'.repeat(30), '007', '00', '05000000']) {
      const f = read({ [FLOOR_ENV]: v });
      expect(f.limits.floorMicro).toEqual({ 0: 0, 2: 10 * D, 3: 10 * D });
      expect(f.lines).toEqual([LOG_FLOOR_IGNORED]);
      const w = read({ [WAIT_ENV]: v });
      expect(w.limits.orderWaitMs).toBe(ORDER_WAIT_MS);
      expect(w.lines).toEqual([LOG_WAIT_IGNORED]);
    }
  });

  it('the phrases carry no value', () => {
    for (const phrase of [LOG_FLOOR_IGNORED, LOG_WAIT_IGNORED, LOG_FLOOR_LOWERED, LOG_WAIT_SHORTENED]) expect(phrase).not.toMatch(/\d/);
  });

  it('a lowered floor or a shortened wait that is applied is logged with a fixed phrase', () => {
    expect(read({ [FLOOR_ENV]: '5000000' }).lines).toEqual([LOG_FLOOR_LOWERED]);
    expect(read({ [FLOOR_ENV]: '0' }).lines).toEqual([LOG_FLOOR_LOWERED]);
    expect(read({ [WAIT_ENV]: '2500' }).lines).toEqual([LOG_WAIT_SHORTENED]);
    expect(read({ [FLOOR_ENV]: '0', [WAIT_ENV]: '1' }).lines).toEqual([LOG_FLOOR_LOWERED, LOG_WAIT_SHORTENED]);
    expect(LOG_FLOOR_LOWERED).toBe('funding: a lowered floor is in force');
    expect(LOG_WAIT_SHORTENED).toBe('funding: a shortened order wait is in force');
  });

  it('a value equal to the constant lowers nothing and logs nothing', () => {
    expect(read({ [FLOOR_ENV]: '10000000' }).lines).toEqual([]);
    expect(read({ [WAIT_ENV]: String(ORDER_WAIT_MS) }).lines).toEqual([]);
  });

  it('one setting being ignored does not stop the other', () => {
    const { limits, lines } = read({ [FLOOR_ENV]: 'x', [WAIT_ENV]: '500' });
    expect(limits.orderWaitMs).toBe(500);
    expect(lines).toEqual([LOG_FLOOR_IGNORED, LOG_WAIT_SHORTENED]);
  });
});

describe('centicents', () => {
  it('rounds up to a whole centicent and refuses what is not a positive whole amount', () => {
    expect(roundUpToCenticent(1)).toBe(100);
    expect(roundUpToCenticent(100)).toBe(100);
    expect(roundUpToCenticent(101)).toBe(200);
    expect(roundUpToCenticent(25 * D)).toBe(25 * D);
    for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) expect(roundUpToCenticent(bad)).toBeUndefined();
  });

  it('converts a whole-centicent amount, and throws on anything else', () => {
    expect(toCenticents(10_000)).toBe(100);
    expect(toCenticents(25 * D)).toBe(250_000);
    for (const bad of [0, -100, 150, 1.5, Number.NaN]) expect(() => toCenticents(bad)).toThrow();
  });
});

describe('splitting a shortfall into moves', () => {
  const day = 100 * D;
  const rich = [{ shard: 0, freeMicro: 500 * D }];

  it('exactly $25 is one move', () => {
    expect(splitShortfall(25 * D, rich, day)).toEqual({ ok: true, moves: [{ from: 0, amountMicro: 25 * D }] });
  });

  it('a shortfall under $25 is one move of that amount', () => {
    expect(splitShortfall(7 * D, rich, day)).toEqual({ ok: true, moves: [{ from: 0, amountMicro: 7 * D }] });
  });

  it('$25.0001 is two moves, none over $25', () => {
    expect(splitShortfall(25 * D + 100, rich, day)).toEqual({
      ok: true,
      moves: [{ from: 0, amountMicro: 25 * D }, { from: 0, amountMicro: 100 }],
    });
  });

  it('a $60 shortfall is three moves: $25, $25, $10', () => {
    expect(splitShortfall(60 * D, rich, day)).toEqual({
      ok: true,
      moves: [{ from: 0, amountMicro: 25 * D }, { from: 0, amountMicro: 25 * D }, { from: 0, amountMicro: 10 * D }],
    });
  });

  it('the whole $100 day is four moves; $100.0001 is refused (limit) before any move', () => {
    const r = splitShortfall(100 * D, rich, day);
    expect(r.ok && r.moves.map((m) => m.amountMicro)).toEqual([25 * D, 25 * D, 25 * D, 25 * D]);
    expect(splitShortfall(100 * D + 100, rich, day)).toEqual({ ok: false, refusal: 'limit' });
  });

  it('a shortfall over what is left of the day is refused (limit), never part-funded', () => {
    expect(splitShortfall(30 * D, rich, 29 * D)).toEqual({ ok: false, refusal: 'limit' });
    expect(splitShortfall(30 * D, rich, 30 * D).ok).toBe(true);
    expect(splitShortfall(1 * D, rich, 0)).toEqual({ ok: false, refusal: 'limit' });
    expect(splitShortfall(1 * D, rich, -5)).toEqual({ ok: false, refusal: 'limit' });
  });

  it('the day is judged on the rounded-up amount', () => {
    expect(splitShortfall(5 * D + 1, rich, 5 * D)).toEqual({ ok: false, refusal: 'limit' });
    expect(splitShortfall(5 * D + 1, rich, 5 * D + 100).ok).toBe(true);
  });

  it('an unreadable day (not a number) fails closed as limit', () => {
    expect(splitShortfall(1 * D, rich, Number.NaN)).toEqual({ ok: false, refusal: 'limit' });
  });

  it('every move is rounded up to a whole centicent', () => {
    expect(splitShortfall(1, [{ shard: 2, freeMicro: 50 * D }], day)).toEqual({ ok: true, moves: [{ from: 2, amountMicro: 100 }] });
    const r = splitShortfall(26 * D + 1, rich, day);
    expect(r).toEqual({ ok: true, moves: [{ from: 0, amountMicro: 25 * D }, { from: 0, amountMicro: 1 * D + 100 }] });
    if (r.ok) for (const m of r.moves) expect(m.amountMicro % CENTICENT_MICRO).toBe(0);
  });

  it('takes from the source with the most free cash first', () => {
    const r = splitShortfall(10 * D, [{ shard: 2, freeMicro: 15 * D }, { shard: 3, freeMicro: 40 * D }, { shard: 0, freeMicro: 20 * D }], day);
    expect(r).toEqual({ ok: true, moves: [{ from: 3, amountMicro: 10 * D }] });
  });

  it('uses several sources when one cannot cover it: most free first, each move within $25', () => {
    const r = splitShortfall(60 * D, [{ shard: 2, freeMicro: 10 * D }, { shard: 0, freeMicro: 30 * D }, { shard: 3, freeMicro: 25 * D }], day);
    expect(r).toEqual({
      ok: true,
      moves: [
        { from: 0, amountMicro: 25 * D },
        { from: 0, amountMicro: 5 * D },
        { from: 3, amountMicro: 25 * D },
        { from: 2, amountMicro: 5 * D },
      ],
    });
  });

  it('never takes more from a source than its free cash (down to a whole centicent)', () => {
    const r = splitShortfall(2 * D, [{ shard: 0, freeMicro: 1 * D + 150 }, { shard: 2, freeMicro: 1 * D }], day);
    expect(r).toEqual({ ok: true, moves: [{ from: 0, amountMicro: 1 * D + 100 }, { from: 2, amountMicro: 1 * D - 100 }] });
  });

  it('is refused (source) when the sources together cannot cover it, with no partial plan', () => {
    expect(splitShortfall(30 * D, [{ shard: 0, freeMicro: 10 * D }, { shard: 2, freeMicro: 10 * D }], day)).toEqual({ ok: false, refusal: 'source' });
    expect(splitShortfall(1 * D, [], day)).toEqual({ ok: false, refusal: 'source' });
    expect(splitShortfall(1 * D, [{ shard: 0, freeMicro: 0 }, { shard: 2, freeMicro: -5 }, { shard: 3, freeMicro: Number.NaN }], day)).toEqual({
      ok: false,
      refusal: 'source',
    });
  });

  it('the day is checked before the sources: both failing says limit', () => {
    expect(splitShortfall(200 * D, [{ shard: 0, freeMicro: 10 * D }], day)).toEqual({ ok: false, refusal: 'limit' });
  });

  it('never uses shard 1 or an unknown shard as a source', () => {
    expect(splitShortfall(1 * D, [{ shard: 1, freeMicro: 500 * D }, { shard: 4, freeMicro: 500 * D }], day)).toEqual({ ok: false, refusal: 'source' });
  });

  it('a source listed twice counts at its smaller figure', () => {
    expect(splitShortfall(5 * D, [{ shard: 0, freeMicro: 50 * D }, { shard: 0, freeMicro: 2 * D }], day)).toEqual({ ok: false, refusal: 'source' });
    expect(splitShortfall(5 * D, [{ shard: 0, freeMicro: 0 }, { shard: 0, freeMicro: 50 * D }], day)).toEqual({ ok: false, refusal: 'source' });
  });

  it('a shortfall that is zero, negative, fractional or not a number is invalid, and sends nothing', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(splitShortfall(bad, rich, day)).toEqual({ ok: false, refusal: 'invalid' });
    }
  });
});
