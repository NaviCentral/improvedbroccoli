/**
 * The perp chart's points (docs/plan.md, "The chart, read-only, in detail", step 4). Pure, so it is tested in Node.
 *
 * The same grid rules as the event chart (`chart/bar-grid.ts`, docs/screen.md "The chart's lessons"):
 *
 * - **Lesson 1:** times are whole seconds and strictly ascend; bars in one slot are one point (the earlier open, the later close, both
 *   ranges, volumes added; the same bar twice takes the larger volume).
 * - **Lesson 2:** a slot with no bar, or a bar with no trades (`price: null`), has no candle: a whitespace point, so time stays
 *   proportional. The daily grid is 00:00 UTC of each New York date (`slotTime`), 24 hours apart whatever the clock change.
 * - **Lesson 3, for perps:** a price is a whole, positive number of micro-dollars; anything else is no price, never a candle or a
 *   line at $0.
 * - **The values are the underlying's price** (`perp-price.ts`), so the chart reads as the asset does; the crosshair line gives the
 *   price per contract too (`crosshairText`).
 * - **The bid and the ask** are each bar's closing bid and ask, an empty side absent; `chart/quote-lines.ts` turns them into the lines'
 *   points, carried across a quiet slot and with a gap for an absent side. A bar with nothing else to show (no trade, no volume, both
 *   sides empty) is marked `bar`, as `chart/bar-grid.ts` marks one, so the lines stop at it instead of carrying over it.
 * - **History on scroll** is `chart/chart-history.ts` (its window, its one-at-a-time and its retries). A perp's open is not known, and
 *   Kalshi serves no candles for a closed stretch (a night, a weekend), so an empty reply is a quiet stretch held as blank slots, and
 *   history ends only once empty replies in a row cover `QUIET_HISTORY_END_SEC` (`answeredPerpHistory`). `mergePerpBars` is its merge
 *   for perp bars, and the merge of the latest candles.
 * - **The latest candles** (`latestWindow`) reach back to what is held, at most the first read's 400 bars; a longer hide reads afresh
 *   (`chart-history.ts`'s `reloadWindow`). They reach now, as the first read does, so the candle in progress comes with them: Kalshi
 *   serves it, its trades so far, to a read whose end reaches past its period's end (docs/kalshi-facts.md), and the core's read does
 *   (`perp-bars.ts`'s `perpCandleRange`). It is read every 5 s while the tab is shown, every 30 s while a hidden tab's detector is on.
 * - **Closed, for the detectors** (`closedAsOf`): a bar ended by the time the read that brought it was asked, less a grace for the
 *   clocks' difference and late trades, however late the answer comes.
 * - **What is put in the series again** (`redrawFrom`): the tail, the slots of the latest candles' window, or everything when the
 *   market's numbers changed.
 *
 * The points have the event chart's shape (`ChartPoint`), so `quote-lines.ts`, `tailFrom` and the fit's rules apply as they are.
 */
import { MAX_PERP_PREMIUM_SEC, type ChartInterval, type IndicatorAlertOn, type PerpBar, type PerpFunding, type PerpPremium } from '@improvedbroccoli/protocol';
import { barSlot, contractsOf, join, MAX_POINTS, nextSlot, slotTime, type ChartPoint } from '../chart/bar-grid';
import { lookback, tailFrom } from '../chart/candle-model';
import { answeredHistory, reloadWindow, type CandleWindow, type HistoryState } from '../chart/chart-history';
import { underlyingPrice, type PerpPriceSpec } from './perp-price';

/** The latest candles, the candle in progress among them, are read again this often while the tab is shown. */
export const CANDLES_POLL_MS = 5_000;
/** And this often while the tab is hidden and one of its detectors is on (169a): its hits wait for their bar's close anyway. */
export const CANDLES_HIDDEN_POLL_MS = 30_000;
/** The latest candles' read covers this many bars back from now (the bar in progress, the one just closed, and room for a late one). */
export const LATEST_BARS = 3;
/**
 * How long after a bar's end a read must have been asked for the detectors to judge the bar closed (171a: a hit is never taken back). The
 * PC's clock and Kalshi's differ a little, and a trade at the end may land late, so a read asked just after the end can bring the bar as it
 * stood before it (whether Kalshi's perp candles change after their end is unverified). It costs at most one more read.
 */
export const CLOSE_GRACE_SEC = 3;

/** The time the detectors judge the held bars closed by: when the read that brought the newest of them was asked, less the grace. */
export const closedAsOf = (askedSec: number): number => askedSec - CLOSE_GRACE_SEC;

type Candle = NonNullable<ChartPoint['candle']>;

function candleOf(bar: PerpBar, spec: PerpPriceSpec): Candle | undefined {
  const p = bar.price;
  if (!p) return undefined;
  const o = underlyingPrice(p.open, spec);
  const h = underlyingPrice(p.high, spec);
  const l = underlyingPrice(p.low, spec);
  const c = underlyingPrice(p.close, spec);
  if (o === null || h === null || l === null || c === null) return undefined;
  return { open: o, high: Math.max(o, h, l, c), low: Math.min(o, h, l, c), close: c };
}

function pointOf(bar: PerpBar, slot: number, spec: PerpPriceSpec): ChartPoint {
  const volume = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume / 100 : 0;
  const candle = candleOf(bar, spec);
  const bid = underlyingPrice(bar.bid?.close, spec);
  const ask = underlyingPrice(bar.ask?.close, spec);
  const openInterest = contractsOf(bar.openInterest);
  const nothing = !candle && volume === 0 && bid === null && ask === null;
  return { time: slot, ...(candle ? { candle } : {}), volume, ...(bid === null ? {} : { bid }), ...(ask === null ? {} : { ask }), ...(openInterest === undefined ? {} : { openInterest }), ...(nothing ? { bar: true as const } : {}) };
}

/**
 * The bars on the interval's grid for [fromTs, toTs) (Unix seconds): one point per slot from the slot holding `fromTs` to the slot
 * holding the last second before `toTs`, strictly ascending, at most `MAX_POINTS` (the newest kept). Bars outside are left out.
 */
export function toPerpPoints(bars: readonly PerpBar[], interval: ChartInterval, spec: PerpPriceSpec, fromTs: number, toTs: number): ChartPoint[] {
  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs <= fromTs) return [];
  const slots: number[] = [];
  const last = slotTime(toTs - 1, interval);
  for (let s = slotTime(fromTs, interval); s <= last; s = nextSlot(s, interval)) {
    slots.push(s);
    if (slots.length > MAX_POINTS) slots.shift();
  }
  const bySlot = new Map<number, { point: ChartPoint; time: number }>();
  const valid = bars.filter((b) => Number.isFinite(b.startMs)).sort((a, b) => a.startMs - b.startMs);
  for (const bar of valid) {
    const time = Math.floor(bar.startMs / 1000);
    const slot = barSlot(time, interval);
    const point = pointOf(bar, slot, spec);
    const held = bySlot.get(slot);
    bySlot.set(slot, { point: held ? join(held.point, point, held.time === time) : point, time });
  }
  return slots.map((time) => bySlot.get(time)?.point ?? { time, volume: 0 });
}

/**
 * `incoming` (a read of `w`, Unix seconds) merged into `held`: held bars that start inside `[w.fromTs, w.toTs)` give way to it, the rest
 * are kept, and two bars starting in the same second are one, the incoming one winning. Ascending by start; neither input is changed.
 */
export function mergePerpBars(held: readonly PerpBar[], incoming: readonly PerpBar[], w: CandleWindow): PerpBar[] {
  const bySecond = new Map<number, PerpBar>();
  const put = (b: PerpBar) => {
    if (Number.isFinite(b.startMs)) bySecond.set(Math.floor(b.startMs / 1000), b);
  };
  for (const b of held) {
    const t = b.startMs / 1000;
    if (!(t >= w.fromTs && t < w.toTs)) put(b);
  }
  for (const b of incoming) put(b);
  return [...bySecond.values()].sort((a, b) => a.startMs - b.startMs);
}

/** Empty history replies in a row that cover this long (Unix seconds) end history: longer than a weekend and a holiday together. */
export const QUIET_HISTORY_END_SEC = 5 * 86_400;

/**
 * The reply to the history window `w` (`chart-history.ts`'s `answeredHistory`, which reads only the bars' times), with `quietSec`, how
 * long the empty replies just before it covered. A reply with bars is merged and starts the count again. An empty one is a quiet or
 * closed stretch (Kalshi serves no candles while a perp is closed): it is held as blank slots and the next window goes on before it,
 * until the empty replies in a row cover `QUIET_HISTORY_END_SEC`, which ends history (a perp's open is not known). A reply to a window
 * that is not the one pending changes nothing.
 */
export function answeredPerpHistory(state: HistoryState, w: CandleWindow, bars: readonly PerpBar[], quietSec: number): { state: HistoryState; merge: boolean; quietSec: number } {
  const p = state.pending;
  if (!p || p.fromTs !== w.fromTs || p.toTs !== w.toTs) return { state, merge: false, quietSec };
  const r = answeredHistory(state, w, bars.map((b) => ({ time: b.startMs / 1000 })), null);
  if (r.merge) return { ...r, quietSec: 0 };
  const quiet = quietSec + (w.toTs - w.fromTs);
  return quiet < QUIET_HISTORY_END_SEC ? { state: { ...r.state, done: false }, merge: true, quietSec: quiet } : { ...r, quietSec: quiet };
}

/**
 * The latest candles' window up to now (whole seconds): the last `LATEST_BARS` bars held read again (Kalshi may serve one late), reaching
 * back to what is held (`held`) when the tab was hidden for longer. Null when that is further back than the first read's lookback
 * (`reloadWindow`, what is held counting up to those last bars): the bars between would be missing and look quiet, so the chart drops
 * what it holds and reads afresh, as a first read.
 */
export function latestWindow(interval: ChartInterval, nowSec: number, held: CandleWindow): CandleWindow | null {
  const w = lookback(interval, nowSec);
  const fromTs = Math.min(w.toTs, Math.floor(held.toTs)) - LATEST_BARS * interval * 60;
  return reloadWindow({ fromTs: held.fromTs, toTs: fromTs }, w).restart ? null : { fromTs, toTs: w.toTs };
}

/** What changed since the series was last put in: the latest candles read from `fromTs`, every price (`'all'`), or the newest points. */
export type Redraw = { fromTs: number } | 'all' | 'tail';

/**
 * Where `next` goes into the series from (`update` calls from that index on, older points updated in place, those before it kept), or
 * null to set all of it again:
 * - **`'tail'`:** from the old last point, when the points before it kept their times (`tailFrom`).
 * - **The latest candles from `fromTs`:** from the slot holding `fromTs` when it is earlier, so a bar that Kalshi served late, in a slot
 *   before the last, is drawn; null when the window starts before the first point.
 * - **`'all'`:** the market's numbers changed (a corporate action changing the contract size or multiplier moves every price).
 */
export function redrawFrom(prev: readonly ChartPoint[], next: readonly ChartPoint[], interval: ChartInterval, redraw: Redraw): number | null {
  if (redraw === 'all') return null;
  const tail = tailFrom(prev, next, 'yes', 'yes');
  if (tail === null || redraw === 'tail') return tail;
  const slot = slotTime(redraw.fromTs, interval);
  if (slot < next[0]!.time) return null;
  let from = tail;
  while (from > 0 && next[from - 1]!.time >= slot) from--;
  return from;
}

// ---- The funding rate (decision 58; the parity phase's slice 2, step 5) -------------------------------------------------------------

/** The fundings held for a perp: the span read (Unix seconds; both 0 when none) and the fundings in it, oldest first. */
export interface FundingsHeld {
  fromTs: number;
  toTs: number;
  list: readonly PerpFunding[];
}

export const NO_FUNDINGS: FundingsHeld = { fromTs: 0, toTs: 0, list: [] };

/** How often the chart looks whether to read fundings: the latest every FUNDING_FRESH_SEC, older ones when the bars reach back past them. */
export const FUNDING_POLL_MS = 15_000;
/** The latest fundings are read again after this long (Kalshi pays every 8 hours: a new one shows within 5 minutes). */
export const FUNDING_FRESH_SEC = 300;
/** The most one read may span, in seconds (`MAX_PERP_FUNDING_DAYS`). */
const MAX_FUNDING_SPAN_SEC = 400 * 86_400;

/**
 * The fundings read next for bars that reach back to `barsFromTs`, at `nowSec`, given those held: none held, the bars' span (at most
 * the most one read may span, its newest part); the bars reaching back past those held, the span between; those held older than
 * FUNDING_FRESH_SEC, the latest, from an hour before their end (a funding written late is read again); else none.
 */
export function fundingWindow(held: FundingsHeld, barsFromTs: number, nowSec: number): { fromTs: number; toTs: number } | null {
  const now = Math.floor(nowSec);
  if (held.toTs === 0) return { fromTs: Math.max(Math.floor(barsFromTs), now - MAX_FUNDING_SPAN_SEC), toTs: now };
  if (barsFromTs < held.fromTs) return { fromTs: Math.max(Math.floor(barsFromTs), held.fromTs - MAX_FUNDING_SPAN_SEC), toTs: held.fromTs };
  if (now - held.toTs >= FUNDING_FRESH_SEC) return { fromTs: held.toTs - 3600, toTs: now };
  return null;
}

/** The fundings held with a read of `w` merged in: the span grown to hold it, a funding read again replacing the one held, oldest first. */
export function mergedFundings(held: FundingsHeld, w: { fromTs: number; toTs: number }, read: readonly PerpFunding[]): FundingsHeld {
  const byTime = new Map<number, PerpFunding>();
  for (const f of held.list) byTime.set(f.timeMs, f);
  for (const f of read) byTime.set(f.timeMs, f);
  return { fromTs: held.toTs === 0 ? w.fromTs : Math.min(held.fromTs, w.fromTs), toTs: Math.max(held.toTs, w.toTs), list: [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs) };
}

/** The points with each one's funding rate, in percent: the last funding's at or before its time (a bar's open); none before the first held, or for a rate not a number. */
export function withFunding(points: ChartPoint[], fundings: readonly PerpFunding[]): ChartPoint[] {
  if (fundings.length === 0) return points;
  let j = -1;
  return points.map((p) => {
    while (j + 1 < fundings.length && fundings[j + 1]!.timeMs / 1000 <= p.time) j++;
    const rate = j < 0 ? Number.NaN : Number(fundings[j]!.rate) * 100;
    return Number.isFinite(rate) ? { ...p, funding: rate } : p;
  });
}

// ---- The premium index (decision 58, 184a; the parity phase's slice 2, step 6) ------------------------------------------------------

/** The premium index's minutes held for a perp: up to when they were read (Unix seconds; 0 when none), oldest first. */
export interface PremiumHeld {
  toTs: number;
  list: readonly PerpPremium[];
}

export const NO_PREMIUM: PremiumHeld = { toTs: 0, list: [] };

/** The intervals the premium index is drawn on (184a): Kalshi serves it an hour a read, so 6 hours cover a 1m or a 5m chart's latest bars. */
export const PREMIUM_INTERVALS: readonly ChartInterval[] = [1, 5];
/** How far back it is held, and how often the latest is read. */
export const PREMIUM_HOURS = 6;
export const PREMIUM_POLL_MS = 30_000;

/**
 * The premium index's reads next at `nowSec`: none held, or the read from the minute before what is held ends (its last minute read
 * again, complete) longer than one read may span (`MAX_PERP_PREMIUM_SEC`, an hour), the last PREMIUM_HOURS in hours, oldest first;
 * else that read, to now.
 */
export function premiumWindows(held: PremiumHeld, nowSec: number): { fromTs: number; toTs: number }[] {
  const now = Math.floor(nowSec);
  const from = Math.floor(held.toTs / 60) * 60 - 60;
  if (held.toTs === 0 || now - from > MAX_PERP_PREMIUM_SEC) return Array.from({ length: PREMIUM_HOURS }, (_, i) => ({ fromTs: now - (PREMIUM_HOURS - i) * 3600, toTs: now - (PREMIUM_HOURS - i - 1) * 3600 }));
  return now > held.toTs ? [{ fromTs: from, toTs: now }] : [];
}

/**
 * Whether the chart reads a perp's own series (decision 58): the fundings while the tab has the Funding Rate indicator or the
 * instrument has an alert on it that can still fire (`alerts`, whatever the tab shows: an alert is the instrument's); the premium
 * index's minutes while the tab has the Premium Index on 1m or 5m, or such an alert is at one of those.
 */
export function perpOwnReads(indicators: readonly { kind: string }[], interval: ChartInterval, alerts: readonly Pick<IndicatorAlertOn, 'kind' | 'interval'>[]): { funding: boolean; premium: boolean } {
  return {
    funding: indicators.some((i) => i.kind === 'funding') || alerts.some((a) => a.kind === 'funding'),
    premium: (indicators.some((i) => i.kind === 'premium') && PREMIUM_INTERVALS.includes(interval)) || alerts.some((a) => a.kind === 'premium' && PREMIUM_INTERVALS.includes(a.interval)),
  };
}

/** The minutes held with reads up to `toTs` merged in: a minute read again replacing the one held, oldest first, those older than PREMIUM_HOURS let go. */
export function mergedPremium(held: PremiumHeld, toTs: number, read: readonly PerpPremium[]): PremiumHeld {
  const byTime = new Map<number, PerpPremium>();
  for (const m of [...held.list, ...read]) byTime.set(m.timeMs, m);
  const from = (toTs - PREMIUM_HOURS * 3600) * 1000;
  return { toTs: Math.max(held.toTs, toTs), list: [...byTime.values()].filter((m) => m.timeMs >= from).sort((a, b) => a.timeMs - b.timeMs) };
}

/** The points with each bar's premium index, in percent: the last minute's held within its slot ([time, time + interval)); none where none is, or on another interval than 1m and 5m. */
export function withPremium(points: ChartPoint[], minutes: readonly PerpPremium[], interval: ChartInterval): ChartPoint[] {
  if (minutes.length === 0 || !PREMIUM_INTERVALS.includes(interval)) return points;
  let j = 0;
  return points.map((p) => {
    const end = (p.time + interval * 60) * 1000;
    let last: PerpPremium | null = null;
    while (j < minutes.length && minutes[j]!.timeMs < end) {
      if (minutes[j]!.timeMs >= p.time * 1000) last = minutes[j]!;
      j++;
    }
    const v = last === null ? Number.NaN : Number(last.value) * 100;
    return Number.isFinite(v) ? { ...p, premium: v } : p;
  });
}

