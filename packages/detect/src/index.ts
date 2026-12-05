/**
 * The indicator and detector math (decision 55, 169a): pure, with no React and no I/O, so the page draws what it returns and the core can run
 * the same later. Bars in (bar.ts), series out.
 */
export { ema, rma, sma, vwap } from './average';
export { macd, rsi } from './momentum';
export { atr, bollinger, stdev, trueRange } from './volatility';
export type { Bar, Series } from './bar';
export type { DetectorDef, DetectorLine, Direction, Hit, PatternSpec } from './detector';
export { DETECTORS, detectorDef } from './detectors';
export { BREAKOUT_RECORDING } from './recordings/breakouts';
export { CANDLESTICK_RECORDING } from './recordings/candlesticks';
export { BREAKOUT_DRILL, CANDLESTICK_DRILL, DIVERGENCE_DRILL, SWING_DRILL } from './recordings/drills';
export { DIVERGENCE_RECORDING } from './recordings/divergences';
export { LEVEL_RECORDING } from './recordings/levels';
export { TRENDLINE_RECORDING } from './recordings/trendlines';
export type { Recording } from './recordings/recording';
export { SWING_RECORDING } from './recordings/swings';
export { defaultParams, indicatorDef, INDICATORS, paramsOf, type IndicatorContext, type IndicatorDef, type IndicatorKind, type OutputSpec, type ParamSpec } from './catalog';
