/**
 * How the order book shows prices and sizes. Prices arrive in $0.0001 units and are shown as percentages, like the chart
 * header; sizes arrive in 0.01-contract units and are shown as contracts.
 */

/** A price in $0.0001 units as a percentage: 4100 is "41%", 4125 is "41.25%". */
export function priceText(units: number | null): string {
  return units === null ? '–' : `${+(units / 100).toFixed(2)}%`;
}

/** A price on an axis, in percentage points, with only the decimals it needs. */
export function axisPriceText(percent: number): string {
  return `${+percent.toFixed(2)}%`;
}

/** A size in 0.01-contract units as contracts, with thousands separators: 12345678 is "123,456.78". */
export function sizeText(qty: number): string {
  return (qty / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/**
 * A size of resting depth (a book level, a best bid's or ask's size) in 0.01-contract units, as whole contracts rounded down, what can
 * surely be taken, with thousands separators: 3370 is "33", 1411748 is "14,117"; under one contract is "<1", and from 100,000 on it is in
 * thousands, rounded down: "123k" (Kenning's decision 53, item 7).
 * A position or an order keeps `sizeText`, which is exact.
 */
export function depthText(qty: number): string {
  const whole = Math.floor(qty / 100);
  if (whole >= 100_000) return `${Math.floor(whole / 1000).toLocaleString('en-US')}k`; // six figures and up, so a narrow size column never clips (review, 2026-11-24)
  return whole === 0 && qty > 0 ? '<1' : whole.toLocaleString('en-US');
}

/** A size for a crowded axis: 1,500 is "1.5k", 2,300,000 is "2.3M". */
export function shortSizeText(qty: number): string {
  const contracts = qty / 100;
  const one = (v: number): number => +v.toFixed(1);
  // A value that rounds up to the next unit is written in it: 999.96 is "1k", 999,999 is "1M" (never "1000" or "1000k").
  if (contracts >= 1_000_000 || one(contracts / 1_000) >= 1_000) return `${one(contracts / 1_000_000)}M`;
  if (contracts >= 1_000 || +contracts.toFixed(contracts < 10 ? 2 : 0) >= 1_000) return `${one(contracts / 1_000)}k`;
  return `${+contracts.toFixed(contracts < 10 ? 2 : 0)}`;
}

/**
 * The label of a side of the book: "Asks · 359" (the contracts on that side, as shown), or "Asks · none" for an empty side. `qty` is in
 * 0.01-contract units; null means the side has no orders.
 */
export function sideLabelText(side: 'Asks' | 'Bids', qty: number | null): string {
  return qty === null || qty <= 0 ? `${side} · none` : `${side} · ${shortSizeText(qty)}`;
}

/** A spread in $0.0001 units as percentage points: 150 is "1.5 pts". */
export function spreadText(units: number): string {
  return `${+(units / 100).toFixed(2)} pt${units === 100 ? '' : 's'}`;
}
