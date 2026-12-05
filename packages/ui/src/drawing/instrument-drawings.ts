/**
 * Each instrument's drawings and alerts, held once in the page (decision 60, 198a; the parity phase's slice 4, step 1) and shared by every
 * chart showing it, so an instrument open in two tabs is one set: read from the core once, when a first chart shows the instrument; a
 * change from any chart held at once, told to every chart showing it (the one that made it too), and saved once; let go when the last
 * chart stops showing it, so a later one reads afresh. A read that failed is tried again when another chart comes to the instrument (a
 * tab duplicated, or shown again), every chart showing it told how it went. A read's notice (a backup used) goes with the first change
 * kept, as the core's file is put back then.
 */
import type { Drawing, DrawingAlert } from '@improvedbroccoli/protocol';
import { getDrawings, isCancelled, saveDrawings, type Pending } from '../data';

export type DrawingsNotice = 'restored-from-backup' | 'started-empty';

/** What a chart is told of its instrument: being read, held (with the read's notice, until a change is kept), or not read (the reason). */
export type InstrumentState =
  | { kind: 'reading' }
  | { kind: 'held'; drawings: readonly Drawing[]; alerts: readonly DrawingAlert[]; notice?: DrawingsNotice }
  | { kind: 'failed'; reason: string };

export interface InstrumentDrawingsIo {
  read(ticker: string): Pending<{ drawings: readonly Drawing[]; alerts: readonly DrawingAlert[]; notice?: DrawingsNotice }>;
  save(ticker: string, drawings: readonly Drawing[], alerts: readonly DrawingAlert[]): Pending<void>;
}

export interface InstrumentDrawings {
  /**
   * Shows the instrument to `listener`: at once when it is held, else when its read lands (the first watcher's starting it, or a watcher
   * coming to an instrument whose read failed starting it again). Returns the letting go.
   */
  watch(ticker: string, listener: (s: InstrumentState) => void): () => void;
  /** Keeps the instrument's drawings and alerts as given, told to every chart showing it, then saved: the save's answer is the caller's. */
  keep(ticker: string, drawings: readonly Drawing[], alerts: readonly DrawingAlert[]): Pending<void>;
}

/** A reason in the corner's words: the failure's message after a colon, or nothing. */
const reasonOf = (err: unknown): string => (err instanceof Error && err.message !== '' ? `: ${err.message}` : '');

export function createInstrumentDrawings(io: InstrumentDrawingsIo): InstrumentDrawings {
  const entries = new Map<string, { state: InstrumentState; listeners: Set<(s: InstrumentState) => void>; read: Pending<unknown> | null }>();
  const tell = (e: { state: InstrumentState; listeners: Set<(s: InstrumentState) => void> }) => {
    for (const l of [...e.listeners]) l(e.state);
  };
  type Entry = { state: InstrumentState; listeners: Set<(s: InstrumentState) => void>; read: Pending<unknown> | null };
  /** The instrument read (again), its answer told to every chart showing it. */
  const start = (ticker: string, e: Entry) => {
    e.state = { kind: 'reading' };
    const read = io.read(ticker);
    e.read = read;
    read.promise.then(
      (r) => {
        e.read = null;
        if (entries.get(ticker) !== e) return;
        e.state = { kind: 'held', drawings: r.drawings, alerts: r.alerts, ...(r.notice ? { notice: r.notice } : {}) };
        tell(e);
      },
      (err: unknown) => {
        e.read = null;
        if (isCancelled(err) || entries.get(ticker) !== e) return;
        e.state = { kind: 'failed', reason: reasonOf(err) };
        tell(e);
      },
    );
  };
  return {
    watch(ticker, listener) {
      let e = entries.get(ticker);
      if (!e) {
        e = { state: { kind: 'reading' }, listeners: new Set(), read: null };
        entries.set(ticker, e);
        start(ticker, e);
      } else if (e.state.kind === 'failed') start(ticker, e);
      e.listeners.add(listener);
      if (e.state.kind !== 'reading') listener(e.state);
      return () => {
        e.listeners.delete(listener);
        if (e.listeners.size > 0 || entries.get(ticker) !== e) return;
        e.read?.cancel();
        entries.delete(ticker);
      };
    },
    keep(ticker, drawings, alerts) {
      const e = entries.get(ticker);
      if (e) {
        e.state = { kind: 'held', drawings, alerts };
        tell(e);
      }
      return io.save(ticker, drawings, alerts);
    },
  };
}

/** The page's: through the data client. */
export const instrumentDrawings = createInstrumentDrawings({ read: getDrawings, save: saveDrawings });
