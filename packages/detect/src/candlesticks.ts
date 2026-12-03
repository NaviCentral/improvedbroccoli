/**
 * Candlestick patterns (decision 55; docs/plan.md, "The detection phase, in detail", step 3), by TradingView's built-in candlestick pattern
 * scripts' definitions: their Pine v6 sources of 2026-09-29 (Engulfing, Hammer, Hanging Man, Shooting Star, Inverted Hammer, Doji,
 * Dragonfly Doji, Gravestone Doji, Morning Star and Evening Star, versions 34 to 36), as TradingView's Pine editor loads them
 * (pine-facade.tradingview.com, read 2026-12-03 and checked against two copies on GitHub). improvedbroccoli's own code, to their rules:
 *
 * - a bar's body is between its open and close; its average body is the EMA of the bodies over 14 bars; a body is small below the average
 *   and long above it; the shadows run from the body to the high and the low, and a bar "has" one longer than 5% of its body;
 * - a doji's body is at most 5% of its range (a range over 0), and its shadows are "equal" when each is less than twice the other;
 * - the trend (TradingView's default, "SMA50"): down while the close is under the 50-bar simple average of the closes, up while over it,
 *   on the pattern's last bar; neither while the average has fewer than 50 bars (no pattern that needs one is found then);
 * - the labels are TradingView's: BE, H, HM, SS, IH, D, DD, GD, MS, ES.
 *
 * Unconfirmed from Pine's own reference (its pages didn't load for the research): that `ta.ema` starts from a simple average, as
 * improvedbroccoli's EMA does (the owner's choice, 2026-12-03), and that a comparison with a missing value is false in Pine (so nothing
 * is found while the averages warm up), which is the rule here.
 *
 * A candlestick pattern is known when its last bar closes: `knownAt` is that bar.
 */
import { ema, sma } from './average';
import type { Bar } from './bar';
import type { DetectorDef, Hit, PatternSpec } from './detector';

/** The average body's length, the shadow and doji percentages and how far a hammer's shadow outruns its body (TradingView's constants). */
const BODY_AVG_LENGTH = 14;
const SHADOW_PERCENT = 5;
const SHADOW_EQUALS_PERCENT = 100;
const DOJI_BODY_PERCENT = 5;
const FACTOR = 2;
const TREND_LENGTH = 50;

/** Each bar's measures, and the trend, as TradingView's scripts name them. */
interface Measures {
  bodyHi: number;
  bodyLo: number;
  body: number;
  small: boolean;
  long: boolean;
  upShadow: number;
  dnShadow: number;
  hasUpShadow: boolean;
  hasDnShadow: boolean;
  white: boolean;
  black: boolean;
  range: number;
  middle: number;
  dojiBody: boolean;
  doji: boolean;
  downTrend: boolean;
  upTrend: boolean;
}

/** The ratio test of "shadows equal": a division by a zero shadow is no value in Pine, so its comparison is false. */
const under = (num: number, den: number, limit: number): boolean => den !== 0 && (num / den) * 100 < limit;

function measure(bars: readonly Bar[]): Measures[] {
  const bodies = bars.map((b) => Math.abs(b.close - b.open));
  const avg = ema(bodies, BODY_AVG_LENGTH);
  const trend = sma(
    bars.map((b) => b.close),
    TREND_LENGTH,
  );
  return bars.map((b, i) => {
    const bodyHi = Math.max(b.open, b.close);
    const bodyLo = Math.min(b.open, b.close);
    const body = bodyHi - bodyLo;
    const a = avg[i] ?? null;
    const upShadow = b.high - bodyHi;
    const dnShadow = bodyLo - b.low;
    const range = b.high - b.low;
    const equals = upShadow === dnShadow || (under(Math.abs(upShadow - dnShadow), dnShadow, SHADOW_EQUALS_PERCENT) && under(Math.abs(dnShadow - upShadow), upShadow, SHADOW_EQUALS_PERCENT));
    const dojiBody = range > 0 && body <= (range * DOJI_BODY_PERCENT) / 100;
    const t = trend[i] ?? null;
    return {
      bodyHi,
      bodyLo,
      body,
      small: a !== null && body < a,
      long: a !== null && body > a,
      upShadow,
      dnShadow,
      hasUpShadow: upShadow > (SHADOW_PERCENT / 100) * body,
      hasDnShadow: dnShadow > (SHADOW_PERCENT / 100) * body,
      white: b.open < b.close,
      black: b.open > b.close,
      range,
      middle: body / 2 + bodyLo,
      dojiBody,
      doji: dojiBody && equals,
      downTrend: t !== null && b.close < t,
      upTrend: t !== null && b.close > t,
    };
  });
}

const BULLISH_ENGULFING: PatternSpec = { name: 'Bullish Engulfing', label: 'BE', direction: 'bullish' };
const BEARISH_ENGULFING: PatternSpec = { name: 'Bearish Engulfing', label: 'BE', direction: 'bearish' };
const HAMMER: PatternSpec = { name: 'Hammer', label: 'H', direction: 'bullish' };
const HANGING_MAN: PatternSpec = { name: 'Hanging Man', label: 'HM', direction: 'bearish' };
const SHOOTING_STAR: PatternSpec = { name: 'Shooting Star', label: 'SS', direction: 'bearish' };
const INVERTED_HAMMER: PatternSpec = { name: 'Inverted Hammer', label: 'IH', direction: 'bullish' };
const DOJI: PatternSpec = { name: 'Doji', label: 'D', direction: 'neutral' };
const DRAGONFLY_DOJI: PatternSpec = { name: 'Dragonfly Doji', label: 'DD', direction: 'bullish' };
const GRAVESTONE_DOJI: PatternSpec = { name: 'Gravestone Doji', label: 'GD', direction: 'bearish' };
const MORNING_STAR: PatternSpec = { name: 'Morning Star', label: 'MS', direction: 'bullish' };
const EVENING_STAR: PatternSpec = { name: 'Evening Star', label: 'ES', direction: 'bearish' };

/**
 * A detector over the bars' measures: `find` names the pattern at bar `i` (its last bar), if any, and how many bars it spans. Each bar is
 * judged on itself and the bars before it, so a hit is known at its own bar.
 */
function candleDetector(
  kind: string,
  name: string,
  patterns: readonly PatternSpec[],
  find: (m: readonly Measures[], bars: readonly Bar[], i: number) => readonly { pattern: PatternSpec; span: number }[],
): DetectorDef {
  return {
    kind,
    name,
    family: 'Candlestick patterns',
    patterns,
    detect(bars) {
      const m = measure(bars);
      const out: Hit[] = [];
      for (let i = 0; i < bars.length; i++) {
        for (const f of find(m, bars, i)) {
          if (i - f.span + 1 < 0) continue;
          out.push({ pattern: f.pattern, time: bars[i]!.time, from: bars[i - f.span + 1]!.time, knownAt: bars[i]!.time });
        }
      }
      return out;
    },
  };
}

const one = (pattern: PatternSpec, span: number) => [{ pattern, span }];

export const ENGULFING = candleDetector('engulfing', 'Engulfing', [BULLISH_ENGULFING, BEARISH_ENGULFING], (m, bars, i) => {
  if (i < 1) return [];
  const c = m[i]!;
  const p = m[i - 1]!;
  const b = bars[i]!;
  const q = bars[i - 1]!;
  if (c.downTrend && c.white && c.long && p.black && p.small && b.close >= q.open && b.open <= q.close && (b.close > q.open || b.open < q.close)) return one(BULLISH_ENGULFING, 2);
  if (c.upTrend && c.black && c.long && p.white && p.small && b.close <= q.open && b.open >= q.close && (b.close < q.open || b.open > q.close)) return one(BEARISH_ENGULFING, 2);
  return [];
});

/** The hammer's shape (a small body near the top, a lower shadow at least twice the body, no upper shadow): a hammer in a down trend, a hanging man in an up trend. */
export const HAMMERS = candleDetector('hammer', 'Hammer and Hanging Man', [HAMMER, HANGING_MAN], (m, bars, i) => {
  const c = m[i]!;
  const b = bars[i]!;
  const shape = c.small && c.body > 0 && c.bodyLo > (b.high + b.low) / 2 && c.dnShadow >= FACTOR * c.body && !c.hasUpShadow;
  if (!shape) return [];
  if (c.downTrend) return one(HAMMER, 1);
  if (c.upTrend) return one(HANGING_MAN, 1);
  return [];
});

/** The shooting star's shape (a small body near the bottom, an upper shadow at least twice the body, no lower shadow): a shooting star in an up trend, an inverted hammer in a down trend. */
export const SHOOTING_STARS = candleDetector('shootingStar', 'Shooting Star and Inverted Hammer', [SHOOTING_STAR, INVERTED_HAMMER], (m, bars, i) => {
  const c = m[i]!;
  const b = bars[i]!;
  const shape = c.small && c.body > 0 && c.bodyHi < (b.high + b.low) / 2 && c.upShadow >= FACTOR * c.body && !c.hasDnShadow;
  if (!shape) return [];
  if (c.upTrend) return one(SHOOTING_STAR, 1);
  if (c.downTrend) return one(INVERTED_HAMMER, 1);
  return [];
});

/** The doji family, with no trend: a dragonfly (no upper shadow beyond the body), a gravestone (no lower one), else a doji with its shadows equal. */
export const DOJIS = candleDetector('doji', 'Doji', [DOJI, DRAGONFLY_DOJI, GRAVESTONE_DOJI], (m, _bars, i) => {
  const c = m[i]!;
  const dragonfly = c.dojiBody && c.upShadow <= c.body;
  const gravestone = c.dojiBody && c.dnShadow <= c.body;
  if (dragonfly) return one(DRAGONFLY_DOJI, 1);
  if (gravestone) return one(GRAVESTONE_DOJI, 1);
  if (c.doji) return one(DOJI, 1);
  return [];
});

/** The stars: a long body, a small one gapping away from it, and a long one of the other colour back over the first's middle. */
export const STARS = candleDetector('stars', 'Morning and Evening Star', [MORNING_STAR, EVENING_STAR], (m, _bars, i) => {
  if (i < 2) return [];
  const a = m[i - 2]!;
  const s = m[i - 1]!;
  const c = m[i]!;
  if (!(a.long && s.small && c.long)) return [];
  if (c.downTrend && a.black && s.bodyHi < a.bodyLo && c.white && c.bodyHi >= a.middle && c.bodyHi < a.bodyHi && s.bodyHi < c.bodyLo) return one(MORNING_STAR, 3);
  if (c.upTrend && a.white && s.bodyLo > a.bodyHi && c.black && c.bodyLo <= a.middle && c.bodyLo > a.bodyLo && s.bodyLo > c.bodyHi) return one(EVENING_STAR, 3);
  return [];
});

export const CANDLESTICK_DETECTORS: readonly DetectorDef[] = [ENGULFING, HAMMERS, SHOOTING_STARS, DOJIS, STARS];
