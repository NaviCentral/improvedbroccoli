/**
 * The Track record panel: how well a series' own forecasts did.
 * For the series of the event in view it shows, at one horizon before the close: the implied range of each settled event against the
 * value it settled at, the PIT histogram, the width ratio, reliability by price decile, and the Brier and log scores, each with how
 * many events it rests on. The snapshots are taken by the core for the series that are followed (the toggle in the header); the
 * outcomes are read from Kalshi when the panel opens. The maths is `track-record-model.ts`, the drawing
 * `TrackRecordFigures.tsx`.
 *
 * It has its own market search and shows the series of the event that search opened. The record is read when the panel opens, when
 * its series changes and on the Refresh button, and not otherwise: it changes only as snapshots are taken, which is slow, and the
 * read costs Kalshi calls for the outcomes. An answer for a series no longer in view is dropped (`landed`), and one read within the last
 * five minutes is kept for when the series comes back (`track-record-cache.ts`). A read the core refuses because its track record isn't
 * ready yet (right after a restart) is asked again by itself while the series is shown; other refusals wait for Refresh.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Select, type SelectOption } from './controls';
import { liveClient } from './channel';
import text from './controls/text.module.css';
import toolbar from './controls/toolbar.module.css';
import { getMarket, isCancelled, onCoreReset, trackRecord as readTrackRecord, type TrackRecordReply } from './data';
import { chooseMarket, type GridSource } from './event-grid-model';
import { FollowToggle } from './FollowToggle';
import { emptyHeld, heldFor, landed, type Held } from './ladder-model';
import { MarketPicker } from './MarketPicker';
import { createTrackRecordCache } from './track-record-cache';
import { eventsText, horizonLabel, isTrackRecordNotReady, noReadableText, noSettledText, readFailedLine, readStarted, sentence, seriesInView, trackRecordState, unsettledText, type TrackRecordState } from './track-record-labels';
import { defaultHorizon, horizonsOf, trackRecord, type TrackRecordView } from './track-record-model';
import { PitFigure, RangeFigure, ReliabilityFigure, ScoresFigure, WidthFigure } from './TrackRecordFigures';
import { EVENT_RETRY_MS, useEventLive } from './use-event-live';
import { isFollowed } from './followed-store';
import { useFollowed } from './followed';
import s from './TrackRecordPanel.module.css';

/** The core's words for a refused event read, then that improvedbroccoli asks again (`useEventLive` asks again every 5 seconds). */
const refusalLine = (message: string): string => `${sentence(message)} improvedbroccoli is trying again.`;

/**
 * The record of `series`, read when it comes into view and again on `refresh()`; a read for a series no longer in view is dropped.
 * The answer for each series is kept for a few minutes while the panel is open (`track-record-cache.ts` holds the rules), so going back
 * to a series read a moment ago shows it at once, without asking Kalshi again; Refresh always asks. A read that starts clears the
 * failure held for its series, so the panel says it is reading instead of keeping the old failure beside a greyed Refresh. A replaced core clears the held answer and the kept
 * ones and reads again, here and not through the event view going undefined: the new core may hold other rows.
 */
function useTrackRecordRead(series: string | undefined): { value: TrackRecordReply | undefined; error: string; reading: boolean; refresh: () => void } {
  const [held, setHeld] = useState<Held<TrackRecordReply>>(() => emptyHeld<TrackRecordReply>(series));
  // The series being read now, so a flag left over from the series before is never taken for this one's.
  const [readingKey, setReadingKey] = useState<string | undefined>(undefined);
  // Counts every refresh and every core reset: each makes the read run again, and neither is served from what is kept.
  const [nonce, setNonce] = useState(0);
  const [cache] = useState(createTrackRecordCache);
  const readNonce = useRef(nonce);
  // Counts the resets. A read in flight when the core is replaced is rejected with a plain error (the connection was reset), which is
  // not a failed read of the series; its answer is dropped by comparing this count.
  const resets = useRef(0);
  useEffect(
    () =>
      onCoreReset(() => {
        resets.current++;
        cache.clear();
        setHeld((prev) => emptyHeld<TrackRecordReply>(prev.key));
        setNonce((n) => n + 1);
      }),
    [cache],
  );
  useEffect(() => {
    // A refresh (or a reset) is the one thing that reads a series that is already kept.
    const refreshed = nonce !== readNonce.current;
    readNonce.current = nonce;
    const kept = cache.get(series, refreshed);
    // Another series starts clean (the held answer is also kept out of view by the key check below, for the render before this runs).
    setHeld((prev) => (prev.key === series ? prev : kept ? { key: series, value: kept, error: '' } : emptyHeld<TrackRecordReply>(series)));
    if (series === undefined || kept) {
      setReadingKey(undefined);
      return;
    }
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const epoch = resets.current;
    setReadingKey(series);
    setHeld((prev) => readStarted(prev, series));
    const pending = readTrackRecord(series);
    pending.promise.then(
      (value) => {
        if (!live || epoch !== resets.current) return;
        setReadingKey(undefined);
        cache.put(series, value);
        setHeld((prev) => landed(prev, series, series, { value }));
      },
      (err: unknown) => {
        // A cancelled read is this effect's own cleanup (`live` is false by then); a core replacement is a plain error, told apart by the reset count.
        if (!live || isCancelled(err) || epoch !== resets.current) return;
        setReadingKey(undefined);
        // A refused read drops what was kept, so coming back later reads again instead of showing the older record without its failure.
        cache.drop(series);
        const message = err instanceof Error ? err.message : 'the read failed';
        setHeld((prev) => landed(prev, series, series, { error: message }));
        // The core's track record isn't ready yet (it starts with its `init`): ask again alone, for as long as this series is shown.
        // Every other refusal waits for Refresh. The effect's cleanup ends the wait when the series changes or Refresh is pressed.
        if (isTrackRecordNotReady(message)) retry = setTimeout(() => setNonce((n) => n + 1), EVENT_RETRY_MS);
      },
    );
    return () => {
      live = false;
      if (retry !== undefined) clearTimeout(retry);
      pending.cancel();
    };
  }, [series, nonce, cache]);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  // What is shown is worked out here, not after the effect has run: the answer held for another series is never shown, and one kept
  // for this series is shown on the first render of a switch back to it.
  const shown = series === undefined ? { value: undefined, error: '' } : heldFor(held, series);
  const kept = series !== undefined && shown.value === undefined && shown.error === '' ? cache.get(series) : undefined;
  return { value: shown.value ?? kept, error: shown.error, reading: series !== undefined && readingKey === series, refresh };
}

/** The counts under the figures: every snapshot of the series, and what of them each figure used. */
function Counts({ view, total, events, skipped, outcomesRead }: { view: TrackRecordView; total: number; events: number; skipped: number; outcomesRead: TrackRecordReply['outcomesRead'] }) {
  const c = view.counts;
  const missed = c.notObserved.closed + c.notObserved.readFailed + c.notObserved.unknown;
  return (
    <section data-testid="track-record-counts" data-total={c.total} data-settled={c.settled} aria-label="Counts" className={s.figure}>
      <div className={s.figureHead}>
        <span className={s.figureTitle}>What the figures rest on</span>
        <span className={s.count}>
          {total} snapshots of the series, {c.total} at {horizonLabel(view.horizonSec)}
        </span>
      </div>
      <ul className={s.countList}>
        <li>
          {c.total} at this horizon: {c.observed} observed, {missed} not observed
          {missed > 0 && ` (${c.notObserved.closed} while improvedbroccoli was closed, ${c.notObserved.readFailed} read failed${c.notObserved.unknown > 0 ? `, ${c.notObserved.unknown} unknown` : ''})`}.
        </li>
        <li>
          Of the observed, {c.settled} {c.settled === 1 ? 'is' : 'are'} of a settled event and {c.observedUnsettled} {unsettledText(outcomesRead)}; {c.withDistribution} of the settled had a distribution.
        </li>
        <li>
          Used: range {eventsText(view.events.length)}, PIT {eventsText(c.entered.pit)}, width ratio {eventsText(c.entered.widthRatio)}, reliability {eventsText(c.entered.reliabilityEvents)} ({c.entered.reliabilityMarkets} markets), Brier {eventsText(c.entered.brier)}, log {eventsText(c.entered.log)}.
        </li>
        {skipped > 0 && (
          // Stored rows that couldn't be read are left out of the record, which can make a horizon or an event vanish.
          <li data-testid="track-record-count-skipped">
            {skipped} stored {skipped === 1 ? 'snapshot' : 'snapshots'} couldn’t be read and {skipped === 1 ? 'is' : 'are'} left out.
          </li>
        )}
        {c.duplicates > 0 && (
          // An event whose close moved has a snapshot for each close; only the latest one is scored.
          <li data-testid="track-record-count-duplicates">
            {c.duplicates} repeated {c.duplicates === 1 ? 'snapshot' : 'snapshots'} of an event whose close moved, not scored.
          </li>
        )}
        {view.pit.unlocated > 0 && (
          // The PIT and the log score need the results to single out one bin.
          <li data-testid="track-record-count-unlocated">
            {eventsText(view.pit.unlocated)} with a distribution left out of the PIT and the log score: the results didn't single out one bin.
          </li>
        )}
        <li className={s.muted}>The series has {eventsText(events)} in the record at all horizons.</li>
      </ul>
    </section>
  );
}

const STATE_TEXT: Record<Exclude<TrackRecordState, 'ready' | 'no-snapshots' | 'none-readable' | 'no-settled' | 'read-failed' | 'event-failed'>, string> = {
  'no-event': 'Search for a market above to see its series’ track record.',
  'reading-event': 'Reading the event…',
  'event-not-found': 'Event not found: Kalshi has no such event.',
  reading: 'Reading the track record…',
  'outcomes-failed': 'No settled events can be shown: Kalshi’s outcomes couldn’t be read. Try Refresh.',
};

export function TrackRecordPanel() {
  const [own, setOwn] = useState<GridSource>({ event: undefined, selected: undefined });
  const eventTicker = own.event;
  const { view, error: eventError } = useEventLive(eventTicker, false);
  const followedList = useFollowed();
  // The series comes from the event's read; an event Kalshi no longer has has none (its old read must not name a series). The live
  // view starts clean on every event change, so the last series is held across a change to another event of it (the record stays
  // and is not read again), and let go of when the view names another series or the new event's subscription failed. A core reset
  // needs nothing here: the record's read clears and reads again by itself (`useTrackRecordRead`).
  const [heldSeries, setHeldSeries] = useState<string | undefined>(undefined);
  const series = seriesInView(heldSeries, eventTicker, view, eventError);
  useEffect(() => setHeldSeries(series), [series]);

  // A market picked in the search box opens its event, as in the ladder; only the event matters here.
  const [pickNote, setPickNote] = useState('');
  const [pickerKey, setPickerKey] = useState(0);
  const lookup = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => lookup.current?.(), []);
  const pick = (ticker: string) => {
    lookup.current?.();
    setPickNote('Opening its event…');
    const pending = getMarket(ticker, false);
    lookup.current = pending.cancel;
    pending.promise.then(
      ({ market }) => {
        lookup.current = undefined;
        setPickerKey((k) => k + 1);
        if (!market.eventTicker) {
          setPickNote('improvedbroccoli has no event for this market.');
          return;
        }
        setPickNote('');
        setOwn(chooseMarket(market.eventTicker, market.ticker));
      },
      (err: unknown) => {
        if (isCancelled(err)) return;
        lookup.current = undefined;
        setPickNote(err instanceof Error ? err.message : 'could not open the event');
      },
    );
  };

  const record = useTrackRecordRead(series);
  const snapshots = record.value?.snapshots;
  const outcomes = record.value?.outcomes;
  const horizons = useMemo(() => (snapshots ? horizonsOf(snapshots) : []), [snapshots]);
  const fallback = useMemo(() => (snapshots && outcomes ? defaultHorizon(snapshots, outcomes) : null), [snapshots, outcomes]);
  // The owner's pick stands while the series has that horizon; another series (or a record without it) goes back to the default.
  const [picked, setPicked] = useState<{ series: string; horizon: number } | undefined>(undefined);
  const horizon = picked && picked.series === series && horizons.includes(picked.horizon) ? picked.horizon : (fallback ?? horizons[horizons.length - 1] ?? null);
  const view2 = useMemo(() => (snapshots && outcomes && horizon !== null ? trackRecord(snapshots, outcomes, horizon) : undefined), [snapshots, outcomes, horizon]);

  const state = trackRecordState({
    event: eventTicker,
    eventError,
    viewState: view?.state,
    series,
    record: record.value,
    readError: record.error,
    settledEvents: view2?.events.length ?? 0,
  });
  // The counts also say why a record with snapshots has no figures yet (all not observed, or not settled).
  const counted = state === 'ready' || state === 'no-settled' || state === 'outcomes-failed';
  const horizonOptions = useMemo<SelectOption<string>[]>(() => (horizons.length > 0 ? horizons.map((h) => ({ value: String(h), label: horizonLabel(h) })) : [{ value: '', label: '–' }]), [horizons]);

  return (
    <div className={s.panel} data-testid="track-record" data-series={series}>
      <div className={toolbar.toolbar}>
        <MarketPicker key={pickerKey} client={liveClient} onPick={pick} />
        {series && (
          <>
            <span className={toolbar.divider} />
            <span data-testid="track-record-series" className={`${s.series} ${text.strong}`}>
              {series}
            </span>
            <FollowToggle seriesTicker={series} />
          </>
        )}
        {series && horizons.length > 0 && (
          <>
            <span className={toolbar.divider} />
            <span className={text.secondary}>Horizon</span>
            <Select
              testId="track-record-horizon"
              ariaLabel="Horizon: how long before the close"
              title="How long before the close the snapshots are taken from"
              small
              value={horizon === null ? '' : String(horizon)}
              options={horizonOptions}
              onChange={(v) => setPicked({ series: series, horizon: Number(v) })}
            />
          </>
        )}
        {series && (
          <>
            <Button small data-testid="track-record-refresh" disabled={record.reading} title="Read the record and the outcomes again" onClick={record.refresh}>
              Refresh
            </Button>
            {record.reading && record.value !== undefined && <span className={toolbar.note}>Reading…</span>}
          </>
        )}
        {pickNote && <span className={toolbar.note}>{pickNote}</span>}
      </div>
      <div className={s.scroll}>
        <div data-testid="track-record-state" data-state={state} className={state === 'ready' ? s.stateReady : s.state}>
          {state === 'event-failed' && <span className={text.warning}>{eventError ? refusalLine(eventError) : 'Couldn’t read the event from Kalshi; improvedbroccoli is trying again.'}</span>}
          {state === 'read-failed' && (
            <span className={text.warning} title={record.error}>
              {readFailedLine(record.error)}
            </span>
          )}
          {state === 'no-snapshots' && (
            <span className={s.empty}>
              {isFollowed(followedList, series)
                ? 'No snapshots yet: improvedbroccoli takes its first snapshot at the series’ next horizon '
                : 'No snapshots yet: follow this series to start its record '}
              <FollowToggle seriesTicker={series} testId="follow-toggle-empty" showNotice={false} />
            </span>
          )}
          {state === 'none-readable' && <span className={text.warning}>{noReadableText(record.value?.skipped ?? 0)}</span>}
          {state === 'no-settled' && <span className={text.secondary}>{view2 ? noSettledText(view2.counts, record.value?.outcomesRead ?? 'read') : 'No settled events yet at this horizon.'}</span>}
          {state !== 'ready' && state !== 'no-snapshots' && state !== 'none-readable' && state !== 'no-settled' && state !== 'read-failed' && state !== 'event-failed' && <span className={text.secondary}>{STATE_TEXT[state]}</span>}
          {state === 'ready' && view2 && `${eventsText(view2.events.length)} settled at ${horizonLabel(view2.horizonSec)}`}
        </div>
        {record.error && record.value !== undefined && (
          <div data-testid="track-record-note-refresh-failed" className={`${s.note} ${text.warning}`}>
            Couldn’t refresh the record ({record.error}); what is shown is from the last read.
          </div>
        )}
        {record.value?.truncated && (
          <div data-testid="track-record-note-truncated" className={`${s.note} ${text.warning}`}>
            The series has more snapshots than improvedbroccoli reads at once, so the oldest are left out and the figures cover only the newest {record.value.snapshots.length}.
          </div>
        )}
        {record.value?.outcomesRead === 'partial' && (
          <div data-testid="track-record-note-outcomes-partial" className={`${s.note} ${text.warning}`}>
            Some of Kalshi’s settled outcomes couldn’t be read, so older outcomes may be missing from the figures. Try Refresh.
          </div>
        )}
        {state === 'ready' && view2 && series && (
          <div className={s.figures}>
            <RangeFigure view={view2} seriesTicker={series} />
            <div className={s.pair}>
              <PitFigure view={view2} />
              <ReliabilityFigure reliability={view2.reliability} />
            </div>
            <div className={s.pair}>
              <WidthFigure view={view2} />
              <ScoresFigure view={view2} />
            </div>
          </div>
        )}
        {counted && view2 && <Counts view={view2} total={record.value?.snapshots.length ?? 0} events={new Set(record.value?.snapshots.map((x) => x.eventTicker)).size} skipped={record.value?.skipped ?? 0} outcomesRead={record.value?.outcomesRead ?? 'read'} />}
      </div>
    </div>
  );
}
