/** The timeframes (no imports: `period.ts` needs these at load time, and the package's index imports `period.ts`). */
/** The timeframes Kalshi serves itself (1 minute, 1 hour, 1 day). */
export type NativePeriod = 1 | 60 | 1440;
export const NATIVE_PERIODS: readonly NativePeriod[] = [1, 60, 1440];
/** Timeframes improvedbroccoli builds from the native bars: 5, 15 and 30 minutes from 1-minute bars; 2, 4, 6 and 12 hours from 1-hour bars. */
export type DerivedPeriod = 5 | 15 | 30 | 120 | 240 | 360 | 720;
export const DERIVED_PERIODS: readonly DerivedPeriod[] = [5, 15, 30, 120, 240, 360, 720];
/** Every timeframe a chart can show, in minutes. */
export type Period = NativePeriod | DerivedPeriod;
export const PERIODS: readonly Period[] = [1, 5, 15, 30, 60, 120, 240, 360, 720, 1440];
