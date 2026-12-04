/**
 * A tab's detectors on its chart (decision 55; docs/plan.md, "The detection phase, in detail", steps 3 and 5), pure: the switches the tab
 * keeps, the closed bars the detectors read, the hits new since the last bar, the marks drawn, and the lines the shown detectors draw.
 *
 * - **Switches** (the workspace's `WorkspaceDetector`): `on` (automatic: a hit is announced when its bar closes, 169a), `interrupt` (the
 *   announcement interrupts, 173a) and `shown` (manual: every hit in the chart's bars is marked). A detector with none set isn't kept.
 * - **Closed bars only** (171a): the chart's points with a candle whose period has ended; an event chart's forming bar is left out.
 * - **New hits** (`detectionStep`): those known at a bar closed after the last one the chart had read, and closed within a period of the
 *   read, so bars read after a gap (a sleep, a lost connection, a chart's bars read afresh) are history, not a burst of announcements.
 *   The first read of a chart (a new market, interval or view) is history too: its hits are marked when shown, never announced. A
 *   change of switches announces nothing, and judges the bars closed as of the last read, not as of now.
 * - **Marks:** every hit of a shown detector; of one only on, the hits announced. Bullish below the bar pointing up, bearish above it
 *   pointing down, neutral above it as a dot, each with its pattern's label.
 * - **Lines:** those of each shown detector that draws any (support and resistance, step 5), over the closed bars; none of a detector
 *   only on, whose announced hits are its marks.
 */
import { DETECTORS, detectorDef, type Bar, type DetectorDef, type DetectorLine, type Hit } from '@improvedbroccoli/detect';
import type { ChartInterval, WorkspaceDetector } from '@improvedbroccoli/protocol';
import { slotEnd, type ChartPoint } from './bar-grid';
import { barsOf } from './indicator-model';

export type SwitchName = 'on' | 'interrupt' | 'shown';
export type Switches = Record<SwitchName, boolean>;

const NONE: Switches = { on: false, interrupt: false, shown: false };

/** A detector's switches on the tab, all off for one it hasn't set. */
export function switchesOf(list: readonly WorkspaceDetector[], kind: string): Switches {
  const d = list.find((x) => x.kind === kind);
  return d ? { on: d.on === true, interrupt: d.interrupt === true, shown: d.shown === true } : NONE;
}

/** The list with one switch set or cleared: an entry keeps its place, a new one goes last, and one left with none set goes. */
export function setSwitch(list: readonly WorkspaceDetector[], kind: string, name: SwitchName, value: boolean): readonly WorkspaceDetector[] {
  const now = { ...switchesOf(list, kind), [name]: value };
  const entry: WorkspaceDetector = { kind, ...(now.on ? { on: true } : {}), ...(now.interrupt ? { interrupt: true } : {}), ...(now.shown ? { shown: true } : {}) };
  const any = now.on || now.interrupt || now.shown;
  const i = list.findIndex((x) => x.kind === kind);
  if (i < 0) return any ? [...list, entry] : list;
  return any ? list.map((x, j) => (j === i ? entry : x)) : list.filter((_, j) => j !== i);
}

/** The catalog's detectors the tab runs: those on or shown, in the catalog's order. */
export function runningDetectors(list: readonly WorkspaceDetector[]): DetectorDef[] {
  return DETECTORS.filter((d) => {
    const s = switchesOf(list, d.kind);
    return s.on || s.shown;
  });
}

/** Whether the tab has a detector on, so its bars must keep coming while it is hidden (169a). */
export const watching = (list: readonly WorkspaceDetector[]): boolean => list.some((d) => d.on === true && detectorDef(d.kind) !== undefined);

/**
 * The closed bars among the chart's points: those with a candle whose period ended by `nowSec` (`slotEnd`: a daily point's time is its
 * date at 00:00 UTC, hours before its New York day ends). The points ascend, so only the newest few can be open.
 */
export function closedBars(points: readonly ChartPoint[], interval: ChartInterval, nowSec: number): Bar[] {
  const bars = barsOf(points);
  let n = bars.length;
  while (n > 0 && slotEnd(bars[n - 1]!.time, interval) > nowSec) n--;
  return n === bars.length ? bars : bars.slice(0, n);
}

/** A hit and the detector that found it. */
export interface ChartHit extends Hit {
  kind: string;
}

/**
 * What tells one hit from another on a chart: its detector, its pattern, its first bar and its bar (a falling channel and a rising one
 * can break the same way at one bar).
 */
export const hitKey = (h: Pick<ChartHit, 'kind' | 'pattern' | 'from' | 'time'>): string => `${h.kind}|${h.pattern.name}|${h.from}|${h.time}`;

/** Every hit of the running detectors over the closed bars. */
export function detectAll(bars: readonly Bar[], list: readonly WorkspaceDetector[]): ChartHit[] {
  return runningDetectors(list).flatMap((d) => d.detect(bars).map((h) => ({ ...h, kind: d.kind })));
}

/** The lines of the shown detectors that draw any, over the closed bars, in the catalog's order. */
export function shownLines(bars: readonly Bar[], list: readonly WorkspaceDetector[]): DetectorLine[] {
  return DETECTORS.flatMap((d) => (d.lines && switchesOf(list, d.kind).shown ? d.lines(bars) : []));
}

/** The hits known at a bar after `after` (the last closed bar the chart had read); none when it had read none (its first read is history). */
export function freshHits(hits: readonly ChartHit[], after: number | null): ChartHit[] {
  return after === null ? [] : hits.filter((h) => h.knownAt > after);
}

/** What a chart's detection holds between its reads. */
export interface DetectionState {
  /** The market, interval and view the history belongs to. */
  key: string;
  /** The last closed bar read (null: none yet, so the next read is history). */
  after: number | null;
  /** The hits announced, by `hitKey`. */
  announced: ReadonlySet<string>;
  /** What the hits were last worked out from: the closed bars (the newest one's prices too) and the switches. */
  ran: string;
  hits: readonly ChartHit[];
  lines: readonly DetectorLine[];
}

export const NO_DETECTIONS: DetectionState = { key: '', after: null, announced: new Set(), ran: '', hits: [], lines: [] };

export interface DetectionInput {
  key: string;
  points: readonly ChartPoint[];
  interval: ChartInterval;
  detectors: readonly WorkspaceDetector[];
  /** When the points were read (Unix seconds): the bars ended by then are the closed ones. */
  readSec: number;
  /** A read of fresh points announces new hits; a change of switches doesn't. */
  announce: boolean;
}

/**
 * One step of a chart's detection: the hits and lines worked out again when the closed bars or the switches changed, and those to announce: known
 * at a bar closed after the last one read (`freshHits`), closed within a period of the read, of a detector on Auto, not announced before.
 */
export function detectionStep(s: DetectionState, i: DetectionInput): { state: DetectionState; fresh: ChartHit[] } {
  const base = i.key === s.key ? s : { ...NO_DETECTIONS, key: i.key };
  const bars = closedBars(i.points, i.interval, i.readSec);
  const last = bars[bars.length - 1];
  const ran = [bars.length, bars[0]?.time ?? '', last ? [last.time, last.open, last.high, last.low, last.close].join(',') : '', JSON.stringify(i.detectors)].join('|');
  if (ran === base.ran) return { state: base, fresh: [] };
  const hits = detectAll(bars, i.detectors);
  const period = i.interval * 60;
  const fresh = i.announce
    ? freshHits(hits, base.after).filter((h) => switchesOf(i.detectors, h.kind).on && !base.announced.has(hitKey(h)) && slotEnd(h.knownAt, i.interval) + period > i.readSec)
    : [];
  const after = last ? Math.max(base.after ?? -Infinity, last.time) : base.after;
  const announced = fresh.length > 0 ? new Set([...base.announced, ...fresh.map(hitKey)]) : base.announced;
  return { state: { key: base.key, after, announced, ran, hits, lines: shownLines(bars, i.detectors) }, fresh };
}

export interface HitMarker {
  time: number;
  /** The pattern's name, for the marks in words. */
  name: string;
  position: 'aboveBar' | 'belowBar';
  shape: 'arrowUp' | 'arrowDown' | 'circle';
  tone: 'up' | 'down' | 'neutral';
  text: string;
}

/** The marks for the hits: every one of a shown detector's, and of a detector only on, those announced (`announced`, by `hitKey`); by time. */
export function hitMarkers(hits: readonly ChartHit[], list: readonly WorkspaceDetector[], announced: ReadonlySet<string>): HitMarker[] {
  return hits
    .filter((h) => {
      const s = switchesOf(list, h.kind);
      return s.shown || (s.on && announced.has(hitKey(h)));
    })
    .sort((a, b) => a.time - b.time)
    .map((h) => {
      const dir = h.pattern.direction;
      return dir === 'bullish'
        ? { time: h.time, name: h.pattern.name, position: 'belowBar', shape: 'arrowUp', tone: 'up', text: h.pattern.label }
        : dir === 'bearish'
          ? { time: h.time, name: h.pattern.name, position: 'aboveBar', shape: 'arrowDown', tone: 'down', text: h.pattern.label }
          : { time: h.time, name: h.pattern.name, position: 'aboveBar', shape: 'circle', tone: 'neutral', text: h.pattern.label };
    });
}
