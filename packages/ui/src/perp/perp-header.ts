/**
 * The perp tab's header (docs/plan.md, "The chart, read-only, in detail", step 4): the marks, the index, funding, the leverage estimates,
 * the schedule and the status, each as text with a dash for what is absent. Pure: the clock and the time zone setting are parameters.
 *
 * - **Prices** are the underlying's with the price per contract beside it (`perp-price.ts`).
 * - **Funding:** the estimate's rate as a percent, worked from its exact decimal text (the point moved two places) and rounded to 4
 *   decimal places, half away from zero, its trailing zeros dropped ("0.01047951545675%" read as "0.0105%"), and
 *   the time to the next funding ("in 3h 12m"). The sign is shown as Kalshi gives it (which side pays is unverified, kalshi-facts.md).
 * - **Leverage** as "6.27×" (two decimals, for reading only), and by notional ("$1K 6.27×").
 * - **The schedule:** null is around the clock; open says when it closes, closed says until when.
 * - **The status** in the search's words (`statusLabel`: open, paused, settled), so the header and the search's row say the same.
 * - **The market read's note** (`perpMarketNote`), and whether it said there is no such perp.
 *
 * The bid and the ask are the book's (`perp-book-model.ts`), not the header's.
 */
import type { PerpFundingView, PerpView } from '@improvedbroccoli/protocol';
import type { PerpMarketReply } from '../data';
import { span } from '../event-tab/event-header';
import { statusLabel } from '../market-search';
import { MINUS } from '../theme/numbers';
import { zoneOf, type TimeZoneSetting } from '../time-format';
import { DASH, formatContract, formatContracts, formatUnderlying, type PerpPriceSpec } from './perp-price';

/** The market and its funding estimate are read again this often while the tab is shown. */
export const MARKET_POLL_MS = 5_000;

/** A price as the underlying's and per contract. */
export interface PriceText {
  underlying: string;
  perContract: string;
}

export interface PerpHeaderModel {
  title: string;
  ticker: string;
  status: string;
  last: PriceText;
  settlementMark: PriceText;
  liquidationMark: PriceText;
  index: PriceText;
  fundingRate: string;
  nextFunding: string;
  leverage: string;
  leverageByNotional: { notional: string; leverage: string }[];
  schedule: string;
  volume24h: string;
  openInterest: string;
}

/** The decimal places a percent is rounded to. */
const PERCENT_DECIMALS = 4;

/**
 * An exact decimal ratio as a percent, rounded to 4 decimal places half away from zero in exact decimal arithmetic, trailing zeros
 * dropped ("0.000125" is "0.0125%", "0.0001047951545675" is "0.0105%"); a negative one keeps its sign unless it rounds to 0. A dash
 * for text that is not a plain decimal.
 */
export function percentOf(text: string | null | undefined): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text?.trim() ?? '');
  if (!m) return DASH;
  // The size as a whole number of 0.0001%: the ratio's point moved 2 + 4 places, rounded up when the first digit dropped is 5 or more
  // (half away from zero, as the sign is put back after).
  const frac = m[3] ?? '';
  const shift = 2 + PERCENT_DECIMALS;
  const units = BigInt(`${m[2]}${frac.slice(0, shift).padEnd(shift, '0')}`) + ((frac[shift] ?? '0') >= '5' ? 1n : 0n);
  const scale = 10n ** BigInt(PERCENT_DECIMALS);
  const places = (units % scale).toString().padStart(PERCENT_DECIMALS, '0').replace(/0+$/, '');
  const body = `${units / scale}${places ? `.${places}` : ''}`;
  return `${m[1] && units > 0n ? MINUS : ''}${body}%`;
}

/** Leverage text as "6.27×"; a dash for none. */
export function leverageText(text: string | null | undefined): string {
  const v = Number(text);
  return text != null && text.trim() !== '' && Number.isFinite(v) && v > 0 ? `${+v.toFixed(2)}×` : DASH;
}

/** Notional dollars as "$1K", "$10K", "$1M"; other amounts in full. */
function notionalText(dollars: number): string {
  if (dollars >= 1_000_000 && dollars % 1_000_000 === 0) return `$${dollars / 1_000_000}M`;
  if (dollars >= 1_000 && dollars % 1_000 === 0) return `$${dollars / 1_000}K`;
  return `$${dollars.toLocaleString('en-US')}`;
}

/** "Mon 9:30 AM" in the setting's zone, or "under a minute" style counts within a day ("in 2h 5m"). */
function whenText(ms: number, nowMs: number, zone: TimeZoneSetting): string {
  const left = (ms - nowMs) / 1000;
  if (left <= 0) return 'now';
  if (left < 86_400) return `in ${span(left)}`;
  return new Date(ms).toLocaleString('en-US', { timeZone: zoneOf(zone), weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function scheduleText(schedule: PerpView['schedule'], nowMs: number, zone: TimeZoneSetting): string {
  if (schedule === null) return 'trades around the clock';
  if (schedule.isOpen) return schedule.nextCloseMs === null ? 'open' : `open, closes ${whenText(schedule.nextCloseMs, nowMs, zone)}`;
  if (schedule.nextOpenMs === null) return 'closed';
  const when = whenText(schedule.nextOpenMs, nowMs, zone);
  return when.startsWith('in ') || when === 'now' ? `closed, opens ${when}` : `closed until ${when}`;
}

const priceText = (price: number | null | undefined, spec: PerpPriceSpec | null): PriceText => ({ underlying: formatUnderlying(price, spec), perContract: formatContract(price, spec) });

/**
 * What the market read (`reply`, undefined until the first) says for the tab: `missing` once it said there is no such perp (the chart and
 * the book say so, and the book is no longer read), and the header's note for that or a failed read (`failed`), or null.
 */
export function perpMarketNote(reply: PerpMarketReply | undefined, failed: boolean): { missing: boolean; note: string | null } {
  if (reply && !reply.market) return { missing: true, note: 'no such perp' };
  if (failed) return { missing: false, note: reply ? "couldn't read the perp; showing the last read" : "couldn't read the perp" };
  return { missing: false, note: null };
}

/** The header for a market (null while not read) and its funding estimate (null when it can't be read). */
export function perpHeader(market: PerpView | null, funding: PerpFundingView | null, spec: PerpPriceSpec | null, nowMs: number, zone: TimeZoneSetting): PerpHeaderModel {
  const m = market;
  const nextLeft = funding ? (funding.nextFundingTimeMs - nowMs) / 1000 : null;
  return {
    title: m?.title || m?.ticker || '',
    ticker: m?.ticker ?? '',
    status: m && m.status ? statusLabel(m.status) : DASH,
    last: priceText(m?.lastPrice, spec),
    settlementMark: priceText(m?.settlementMark?.price, spec),
    liquidationMark: priceText(m?.liquidationMark?.price, spec),
    index: priceText(m?.referencePrice?.price, spec),
    fundingRate: percentOf(funding?.rate),
    nextFunding: nextLeft === null || !Number.isFinite(nextLeft) ? DASH : nextLeft <= 0 ? 'now' : `in ${span(nextLeft)}`,
    leverage: leverageText(m?.leverageEstimate),
    leverageByNotional: (m?.leverageEstimates ?? []).map((e) => ({ notional: notionalText(e.notionalDollars), leverage: leverageText(e.leverage) })),
    schedule: m ? scheduleText(m.schedule, nowMs, zone) : DASH,
    volume24h: formatContracts(m?.volume24h),
    openInterest: formatContracts(m?.openInterest),
  };
}
