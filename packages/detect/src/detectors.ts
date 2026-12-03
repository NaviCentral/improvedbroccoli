/**
 * The detectors the chart offers (decision 55; docs/plan.md, "The detection phase, in detail", steps 3 to 8), in the Detections section's
 * order, family by family. Step 3's are the candlestick patterns.
 */
import { CANDLESTICK_DETECTORS } from './candlesticks';
import type { DetectorDef } from './detector';

export const DETECTORS: readonly DetectorDef[] = [...CANDLESTICK_DETECTORS];

/** The detector of that kind, or undefined for a kind this version doesn't have. */
export const detectorDef = (kind: string): DetectorDef | undefined => DETECTORS.find((d) => d.kind === kind);
