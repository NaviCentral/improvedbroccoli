import { describe, expect, it } from 'vitest';
import type { TrackRecordReply } from './data';
import { eventShortLabel, eventsText, horizonLabel, isTrackRecordNotReady, noReadableText, noSettledText, readFailedLine, readStarted, scoreText, sentence, seriesInView, shareText, trackRecordState, unsettledText } from './track-record-labels';

describe('the series the panel keeps across an event change', () => {
  const view = (state: 'reading' | 'ready' | 'failed' | 'not-found', seriesTicker: string | null) => ({ state, seriesTicker });

  it('holds the series while the new event is of it and has not been read yet', () => {
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', undefined)).toBe('KXHIGHNY');
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', view('reading', null))).toBe('KXHIGHNY');
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', view('failed', null))).toBe('KXHIGHNY');
  });

  it('lets go of it for an event that is not of the series, or when nothing is held', () => {
    expect(seriesInView('KXHIGHNY', 'KXHIGHCHI-26NOV12', undefined)).toBeUndefined();
    expect(seriesInView('KXHIGH', 'KXHIGHNY-26NOV12', undefined)).toBeUndefined();
    expect(seriesInView(undefined, 'KXHIGHNY-26NOV12', undefined)).toBeUndefined();
  });

  it('takes the series the view names over the held one, also for an event whose ticker looks like the held series', () => {
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', view('ready', 'KXOTHER'))).toBe('KXOTHER');
    expect(seriesInView(undefined, 'KXHIGHNY-26NOV12', view('ready', 'KXHIGHNY'))).toBe('KXHIGHNY');
  });

  it('lets go of the series when the new event could not be subscribed to, so the panel can say so', () => {
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', undefined, 'the core could not read the event')).toBeUndefined();
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', undefined, '')).toBe('KXHIGHNY');
  });

  it('drops the series for an event Kalshi does not have, and for no event', () => {
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', view('not-found', null))).toBeUndefined();
    expect(seriesInView('KXHIGHNY', 'KXHIGHNY-26NOV12', view('not-found', 'KXHIGHNY'))).toBeUndefined();
    expect(seriesInView('KXHIGHNY', undefined, undefined)).toBeUndefined();
  });
});

describe('a horizon as the owner reads it', () => {
  it('uses the largest unit that holds it exactly', () => {
    expect(horizonLabel(86400)).toBe('1 day');
    expect(horizonLabel(3 * 86400)).toBe('3 days');
    expect(horizonLabel(7200)).toBe('2 h');
    expect(horizonLabel(300)).toBe('5 min');
    expect(horizonLabel(30)).toBe('30 s');
    expect(horizonLabel(5400)).toBe('90 min');
    expect(horizonLabel(90)).toBe('90 s');
  });

  it('says nothing for a value that is not a time', () => {
    expect(horizonLabel(Number.NaN)).toBe('–');
    expect(horizonLabel(-5)).toBe('–');
  });
});

describe('the figures texts', () => {
  it('takes the series off an event ticker, and keeps a ticker that is not of the series whole', () => {
    expect(eventShortLabel('KXHIGHNY-26NOV11', 'KXHIGHNY')).toBe('26NOV11');
    expect(eventShortLabel('OTHER-26NOV11', 'KXHIGHNY')).toBe('OTHER-26NOV11');
    expect(eventShortLabel('KXHIGHNY-', 'KXHIGHNY')).toBe('KXHIGHNY-');
  });

  it('writes a missing score as a dash and a present one to three decimals', () => {
    expect(scoreText(null)).toBe('–');
    expect(scoreText(0.12345)).toBe('0.123');
    expect(shareText(null)).toBe('–');
    expect(shareText(0.256)).toBe('26%');
  });

  it('counts events in the singular and the plural', () => {
    expect(eventsText(1)).toBe('1 event');
    expect(eventsText(0)).toBe('0 events');
    expect(eventsText(300)).toBe('300 events');
  });
});

describe('what the track record panel says instead of its figures', () => {
  const record = (over: Partial<TrackRecordReply> = {}): TrackRecordReply => ({
    seriesTicker: 'KXA',
    snapshots: [{ eventTicker: 'KXA-1' } as TrackRecordReply['snapshots'][number]],
    truncated: false,
    outcomes: [],
    outcomesRead: 'read',
    skipped: 0,
    ...over,
  });
  const base = { event: 'KXA-1', eventError: '', viewState: 'ready' as const, series: 'KXA' as string | undefined, record: record() as TrackRecordReply | undefined, readError: '', settledEvents: 3 };

  it('asks for an event while there is none, and waits for the event to say its series', () => {
    expect(trackRecordState({ ...base, event: undefined, series: undefined, record: undefined })).toBe('no-event');
    expect(trackRecordState({ ...base, series: undefined, record: undefined, viewState: undefined })).toBe('reading-event');
    expect(trackRecordState({ ...base, series: undefined, record: undefined, viewState: 'not-found' })).toBe('event-not-found');
    expect(trackRecordState({ ...base, series: undefined, record: undefined, viewState: 'failed' })).toBe('event-failed');
    expect(trackRecordState({ ...base, series: undefined, record: undefined, viewState: 'reading', eventError: 'no' })).toBe('event-failed');
  });

  it('reads the record, and says so when the read failed', () => {
    expect(trackRecordState({ ...base, record: undefined })).toBe('reading');
    expect(trackRecordState({ ...base, record: undefined, readError: 'boom' })).toBe('read-failed');
  });

  it('tells a series with no snapshots (follow it) from one whose events have not settled (wait)', () => {
    expect(trackRecordState({ ...base, record: record({ snapshots: [] }) })).toBe('no-snapshots');
    expect(trackRecordState({ ...base, settledEvents: 0 })).toBe('no-settled');
    expect(trackRecordState({ ...base, settledEvents: 3 })).toBe('ready');
  });

  it('says "none readable", not "no snapshots yet", when every stored row was unreadable', () => {
    expect(trackRecordState({ ...base, record: record({ snapshots: [], skipped: 4 }) })).toBe('none-readable');
    expect(trackRecordState({ ...base, record: record({ snapshots: [], skipped: 0 }) })).toBe('no-snapshots');
    expect(trackRecordState({ ...base, record: record({ skipped: 4 }) })).toBe('ready');
    expect(noReadableText(1)).toContain('1 stored snapshot ');
    expect(noReadableText(4)).toContain('4 stored snapshots ');
    expect(noReadableText(4)).toMatch(/^No readable snapshots/);
  });

  it('does not call events "not settled yet" after a partial outcomes read', () => {
    expect(unsettledText('read')).toBe('not settled yet');
    expect(unsettledText('partial')).toBe('not settled yet or not read');
    expect(unsettledText('failed')).toBe('with no outcome read');
  });

  it('says why no settled event shows from the counts and from what the outcomes read said', () => {
    expect(noSettledText({ observed: 0 }, 'read')).toBe('No snapshot was observed at this horizon, so there is no settled event to show.');
    expect(noSettledText({ observed: 0 }, 'partial')).toMatch(/^No snapshot was observed/);
    expect(noSettledText({ observed: 2 }, 'read')).toBe('No settled events yet at this horizon: its observed snapshots are of events not settled yet.');
    expect(noSettledText({ observed: 2 }, 'partial')).toBe('No settled events yet at this horizon: its observed snapshots are of events not settled yet or not read.');
    expect(noSettledText({ observed: 2 }, 'failed')).toContain('with no outcome read');
    expect(noSettledText({ observed: 2 }, 'partial')).not.toMatch(/events not settled yet\.$/);
  });

  it('ends the read-failed line with one full stop, whether or not the core\'s words end with one', () => {
    expect(readFailedLine('storage is not running')).toBe('Couldn’t read the track record: storage is not running. Try Refresh.');
    expect(readFailedLine('The core did not answer.')).toBe('Couldn’t read the track record: The core did not answer. Try Refresh.');
    expect(readFailedLine('Is it there?')).toBe('Couldn’t read the track record: Is it there? Try Refresh.');
    expect(sentence('no stop')).toBe('no stop.');
    expect(sentence('stop!')).toBe('stop!');
  });

  it('takes the held failure down when a read of that series starts, and leaves the rest as it was', () => {
    const held = { key: 'KXA', value: undefined, error: 'storage is not running' };
    expect(readStarted(held, 'KXA')).toEqual({ key: 'KXA', value: undefined, error: '' });
    const withAnswer = { key: 'KXA', value: record(), error: 'storage is not running' };
    expect(readStarted(withAnswer, 'KXA')).toEqual({ key: 'KXA', value: withAnswer.value, error: '' });
    expect(readStarted(held, 'KXB')).toBe(held);
    const clean = { key: 'KXA', value: undefined, error: '' };
    expect(readStarted(clean, 'KXA')).toBe(clean);
  });

  it('knows the not-ready refusal, which improvedbroccoli asks again by itself, from the others, which wait for Refresh', () => {
    expect(isTrackRecordNotReady('the track record is not available')).toBe(true);
    expect(isTrackRecordNotReady('storage is not running')).toBe(false);
    expect(isTrackRecordNotReady('')).toBe(false);
    expect(readFailedLine('the track record is not available')).toBe('Couldn’t read the track record: the track record is not available. improvedbroccoli is trying again.');
  });

  it('does not call events unsettled when Kalshi could not be asked', () => {
    expect(trackRecordState({ ...base, settledEvents: 0, record: record({ outcomesRead: 'failed' }) })).toBe('outcomes-failed');
  });
});
