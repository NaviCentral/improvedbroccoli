/**
 * The indicator and detector math (decision 55, 169a): pure, with no React and no I/O, so the page draws what it returns and the core can run
 * the same later. Bars in (bar.ts), series out.
 */
export { ema, rma, sma } from './average';
export { macd, rsi } from './momentum';
export { atr, bollinger, stdev, trueRange } from './volatility';
export type { Bar, Series } from './bar';
export { defaultParams, indicatorDef, INDICATORS, paramsOf, type IndicatorDef, type IndicatorKind, type OutputSpec, type ParamSpec } from './catalog';
