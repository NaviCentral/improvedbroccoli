/**
 * A perp's prices as the perp tab shows them (docs/plan.md, "The chart, read-only, in detail", step 4). Pure, so it is tested in Node.
 *
 * - **Per contract** is the wire's price: micro-dollars ($0.000001), shown with the decimals of the tick (at least 2).
 * - **The underlying's price** is the contract's price / (`contractSize` × `underlyingMultiplier`), both in 0.000001 units
 *   (docs/kalshi-facts.md, "Perpetuals", "Units"): `price × 10^(6 + d) / (size × multiplier)` in units of 10^-d, worked out exactly in
 *   integers and rounded half away from zero only at the decimals shown. `d` is what the underlying's tick needs (at least 2, at most 6).
 * - **Counts** are 0.01-contract units, shown as whole contracts with up to two decimals.
 * - Anything absent or unusable shows as a dash.
 */
import type { PerpView } from '@improvedbroccoli/protocol';
import { MINUS } from '../theme/numbers';

export const DASH = '—';

/** What turns a contract's price into the underlying's, and the decimals each is shown with. */
export interface PerpPriceSpec {
  contractSize: number;
  underlyingMultiplier: number;
  contractDecimals: number;
  underlyingDecimals: number;
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

/** `num / den` rounded half away from zero (`den` > 0). */
function divRound(num: bigint, den: bigint): bigint {
  const neg = num < 0n;
  const q = (2n * (neg ? -num : num) + den) / (2n * den);
  return neg ? -q : q;
}

const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** The decimals a micro-dollar amount needs to be shown exactly (0 to 6). */
export function decimalsOf(micros: number): number {
  let d = 6;
  let m = Math.abs(micros);
  while (d > 0 && m % 10 === 0) {
    m /= 10;
    d -= 1;
  }
  return d;
}

/** The spec for a market, or null when its size or multiplier is not a positive whole number of 0.000001 units. */
export function perpPriceSpec(market: Pick<PerpView, 'contractSize' | 'underlyingMultiplier' | 'tickSize'>): PerpPriceSpec | null {
  const { contractSize: size, underlyingMultiplier: mult, tickSize: tick } = market;
  if (!isAmount(size) || size <= 0 || !isAmount(mult) || mult <= 0) return null;
  if (!isAmount(tick) || tick <= 0) return { contractSize: size, underlyingMultiplier: mult, contractDecimals: 4, underlyingDecimals: 2 };
  const num = BigInt(tick) * pow10(12);
  const den = BigInt(size) * BigInt(mult);
  const underlyingTick = num % den === 0n ? decimalsOf(Number((num / den) % 1_000_000n)) : 6;
  return { contractSize: size, underlyingMultiplier: mult, contractDecimals: Math.max(2, decimalsOf(tick)), underlyingDecimals: Math.max(2, underlyingTick) };
}

/** The underlying's price for a contract price (micro-dollars) in units of 10^-`decimals`, exactly rounded. */
export function underlyingUnits(price: number, spec: PerpPriceSpec, decimals: number): bigint {
  return divRound(BigInt(price) * pow10(6 + decimals), BigInt(spec.contractSize) * BigInt(spec.underlyingMultiplier));
}

/** The underlying's price as a number at the decimals shown, for the chart; null for no price (absent, $0 or less, or not whole). */
export function underlyingPrice(price: number | null | undefined, spec: PerpPriceSpec): number | null {
  if (!isAmount(price) || price <= 0) return null;
  const d = spec.underlyingDecimals;
  return Number(underlyingUnits(price, spec, d)) / 10 ** d;
}

/** Whole units of 10^-`decimals` as text: thousands grouped, the minus sign for a negative. */
function fixedText(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const digits = (neg ? -units : units).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const text = decimals > 0 ? `${whole}.${digits.slice(digits.length - decimals)}` : whole;
  return neg && units !== 0n ? MINUS + text : text;
}

/** A contract's price (micro-dollars) per contract, "$5.9643"; a dash for none. Negative amounts (a spread can't be) keep their sign. */
export function formatContract(price: number | null | undefined, spec: PerpPriceSpec | null): string {
  if (!isAmount(price)) return DASH;
  const d = spec?.contractDecimals ?? 4;
  return `$${fixedText(divRound(BigInt(price), pow10(6 - d)), d)}`;
}

/** A contract's price (micro-dollars) as the underlying's price, "59,643.00"; a dash for none or with no spec. */
export function formatUnderlying(price: number | null | undefined, spec: PerpPriceSpec | null): string {
  if (!isAmount(price) || spec === null) return DASH;
  return fixedText(underlyingUnits(price, spec, spec.underlyingDecimals), spec.underlyingDecimals);
}

/** A count in 0.01 contracts as contracts: "1,514", "1.5", "0.01"; a dash for none. */
export function formatContracts(units: number | null | undefined): string {
  if (!isAmount(units)) return DASH;
  const text = fixedText(BigInt(units), 2);
  return text.replace(/\.?0+$/, '');
}

/** A number already in display terms (a chart value) at `decimals`, thousands grouped. */
export function formatNumber(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return DASH;
  const text = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return value < 0 && Number(text.replace(/,/g, '')) !== 0 ? MINUS + text : text;
}

/**
 * The crosshair's line: the price under it as the underlying's and per contract ("59,640.00 · $5.9640 a contract"). The chart's values
 * are the underlying's, so per contract is the value × size × multiplier / 10^12.
 */
export function crosshairText(value: number | null, spec: PerpPriceSpec | null): string {
  if (value === null || spec === null || !Number.isFinite(value)) return '';
  const perContract = (value * spec.contractSize * spec.underlyingMultiplier) / 1e12;
  return `${formatNumber(value, spec.underlyingDecimals)} · $${formatNumber(perContract, spec.contractDecimals)} a contract`;
}
