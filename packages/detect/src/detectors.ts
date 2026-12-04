/**
 * The detectors the chart offers (decision 55; docs/plan.md, "The detection phase, in detail", steps 3 to 8), in the Detections section's
 * order, family by family: step 3's candlestick patterns, step 4's swing structure, step 5's support and resistance, step 6's
 * trendlines and channels, step 7's divergences, then step 8's squeezes and range breakouts.
 */
import { BREAKOUT_DETECTORS } from './breakouts';
import { CANDLESTICK_DETECTORS } from './candlesticks';
import type { DetectorDef } from './detector';
import { DIVERGENCE_DETECTORS } from './divergences';
import { LEVEL_DETECTORS } from './levels';
import { SWING_DETECTORS } from './swings';
import { TRENDLINE_DETECTORS } from './trendlines';

export const DETECTORS: readonly DetectorDef[] = [...CANDLESTICK_DETECTORS, ...SWING_DETECTORS, ...LEVEL_DETECTORS, ...TRENDLINE_DETECTORS, ...DIVERGENCE_DETECTORS, ...BREAKOUT_DETECTORS];

/** The detector of that kind, or undefined for a kind this version doesn't have. */
export const detectorDef = (kind: string): DetectorDef | undefined => DETECTORS.find((d) => d.kind === kind);
