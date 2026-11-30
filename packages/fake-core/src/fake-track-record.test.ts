import { describe, expect, it } from 'vitest';
import { MAX_TRACK_SNAPSHOTS, type CoreToUi, type UiToCore } from '@improvedbroccoli/protocol';
import { FakeCore } from './fake-core';
import { TRACK_RECORD_UNAVAILABLE, TRACK_SETTLE_MARGIN_SEC, TRACK_STORAGE_DOWN, trackOutcome, trackSnapshot, trackSnapshotMarket } from './fake-track-record';

const SERIES = 'KXFAKESER';
const E1 = `${SERIES}-26DEC01`;
const E2 = `${SERIES}-26DEC02`;
const T0 = 1_800_000_000;

function made() {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => T0 * 1000, setTimer: () => 0, clearTimer: () => undefined });
  return { core, sent };
}

function req(over: Partial<Extract<UiToCore, { type: 'track-record' }>> = {}): UiToCore {
  return { type: 'track-record', id: 1, seriesTicker: SERIES, ...over };
}

type Result = Extract<CoreToUi, { type: 'track-record-result' }>;
const result = (m: CoreToUi | undefined): Result => {
  if (m?.type !== 'track-record-result') throw new Error(`not a track-record-result: ${JSON.stringify(m)}`);
  return m;
};
const keys = (r: Result): string[] => r.snapshots.map((s) => `${s.eventTicker}@${s.horizonSec}`);

describe('the builders', () => {
  it('trackSnapshot fills an observed snapshot of the format, and a spec overrides each field', () => {
    const s = trackSnapshot({ eventTicker: E1 });
    expect(s).toEqual({
      v: 1,
      eventTicker: E1,
      seriesTicker: SERIES,
      horizonSec: 3600,
      closeTs: 1_700_000_000,
      takenTs: 1_700_000_000 - 3600,
      requestedAtMs: (1_700_000_000 - 3600) * 1000,
      observed: true,
      notObservedReason: null,
      proof: { kind: 'proven' },
      method: 'power',
      markets: [
        { ticker: `${E1}-A`, strikeLo: null, strikeHi: 50, yesBid: 3800, yesAsk: 4200, probability: 0.4 },
        { ticker: `${E1}-B`, strikeLo: 50, strikeHi: null, yesBid: 5800, yesAsk: 6200, probability: 0.6 },
      ],
      distribution: [
        { lo: null, hi: 50, p: 0.4 },
        { lo: 50, hi: null, p: 0.6 },
      ],
    });
    const o = trackSnapshot({
      eventTicker: 'E9',
      seriesTicker: 'S9',
      horizonSec: 60,
      closeTs: 100,
      takenTs: 41,
      requestedAtMs: 40_500,
      proof: { kind: 'not-proven', reason: 'gap' },
      method: 'quotes',
      markets: [{ ticker: 'M', probability: null }],
      distribution: null,
    });
    expect(o).toMatchObject({ eventTicker: 'E9', seriesTicker: 'S9', horizonSec: 60, closeTs: 100, takenTs: 41, requestedAtMs: 40_500, proof: { kind: 'not-proven', reason: 'gap' }, method: 'quotes', distribution: null });
    expect(o.markets).toEqual([trackSnapshotMarket({ ticker: 'M', probability: null })]);
  });

  it('trackSnapshot not observed holds nothing but why', () => {
    expect(trackSnapshot({ eventTicker: E1, observed: false })).toEqual({
      v: 1,
      eventTicker: E1,
      seriesTicker: SERIES,
      horizonSec: 3600,
      closeTs: 1_700_000_000,
      takenTs: 1_700_000_000 - 3600,
      requestedAtMs: null,
      observed: false,
      notObservedReason: 'closed',
      proof: null,
      method: null,
      markets: [],
      distribution: null,
    });
    expect(trackSnapshot({ eventTicker: E1, observed: false, notObservedReason: 'read-failed' }).notObservedReason).toBe('read-failed');
  });

  it('trackSnapshotMarket and trackOutcome fill every field, and a spec overrides each', () => {
    expect(trackSnapshotMarket({ ticker: 'M' })).toEqual({ ticker: 'M', strikeLo: null, strikeHi: null, yesBid: 4700, yesAsk: 5100, probability: 0.5 });
    expect(trackSnapshotMarket({ ticker: 'M', strikeLo: 1, strikeHi: 2, yesBid: null, yesAsk: null, probability: 0.1 })).toEqual({ ticker: 'M', strikeLo: 1, strikeHi: 2, yesBid: null, yesAsk: null, probability: 0.1 });
    expect(trackOutcome({ eventTicker: E1 })).toEqual({
      eventTicker: E1,
      settledValue: 60,
      markets: [
        { ticker: `${E1}-A`, result: 'no' },
        { ticker: `${E1}-B`, result: 'yes' },
      ],
    });
    expect(trackOutcome({ eventTicker: E1, settledValue: null, markets: [{ ticker: 'M' }, { ticker: 'N', result: 'yes' }] })).toEqual({
      eventTicker: E1,
      settledValue: null,
      markets: [
        { ticker: 'M', result: null },
        { ticker: 'N', result: 'yes' },
      ],
    });
  });
});

describe('track-record', () => {
  it('a series not set is answered as one with no stored snapshots', () => {
    const { core, sent } = made();
    core.receive(req({ id: 7 }));
    expect(sent).toEqual([{ type: 'track-record-result', id: 7, seriesTicker: SERIES, snapshots: [], truncated: false, outcomes: [], outcomesRead: 'read', skipped: 0 }]);
  });

  it('answers what was set, with the defaults: not truncated, nothing skipped, outcomes read', () => {
    const { core, sent } = made();
    const s = trackSnapshot({ eventTicker: E1 });
    const o = trackOutcome({ eventTicker: E1 });
    core.trackRecord.set(SERIES, { snapshots: [s], outcomes: [o] });
    core.receive(req());
    expect(sent).toEqual([{ type: 'track-record-result', id: 1, seriesTicker: SERIES, snapshots: [s], truncated: false, outcomes: [o], outcomesRead: 'read', skipped: 0 }]);
  });

  it('orders the snapshots as the store does: the latest close first, then the longest horizon, then the one set later', () => {
    const { core, sent } = made();
    core.trackRecord.set(SERIES, {
      snapshots: [
        trackSnapshot({ eventTicker: E1, closeTs: 1000, horizonSec: 60 }),
        trackSnapshot({ eventTicker: E2, closeTs: 2000, horizonSec: 60 }),
        trackSnapshot({ eventTicker: E1, closeTs: 1000, horizonSec: 3600 }),
        trackSnapshot({ eventTicker: E2, closeTs: 1000, horizonSec: 60 }),
      ],
      outcomes: [],
    });
    core.receive(req());
    expect(keys(result(sent[0]))).toEqual([`${E2}@60`, `${E1}@3600`, `${E2}@60`, `${E1}@60`]);
    expect(result(sent[0]).snapshots.map((s) => s.closeTs)).toEqual([2000, 1000, 1000, 1000]);
  });

  it('answers at most MAX_TRACK_SNAPSHOTS, the newest, marked truncated; truncated and skipped are what the test gave', () => {
    const { core, sent } = made();
    const many = Array.from({ length: MAX_TRACK_SNAPSHOTS + 2 }, (_, i) => trackSnapshot({ eventTicker: E1, closeTs: 10_000 + i }));
    core.trackRecord.set(SERIES, { snapshots: many, outcomes: [] });
    core.receive(req({ id: 1 }));
    const r = result(sent[0]);
    expect(r.snapshots).toHaveLength(MAX_TRACK_SNAPSHOTS);
    expect(r.snapshots[0]!.closeTs).toBe(10_000 + MAX_TRACK_SNAPSHOTS + 1);
    expect(r.snapshots.at(-1)!.closeTs).toBe(10_002);
    expect(r.truncated).toBe(true);
    core.trackRecord.set(SERIES, { snapshots: [trackSnapshot({ eventTicker: E1 })], outcomes: [], truncated: true, skipped: 3 });
    core.receive(req({ id: 2 }));
    expect(result(sent[1])).toMatchObject({ truncated: true, skipped: 3 });
  });

  it('answers an outcome only for an event the snapshots name, an hour after its latest close, in the snapshots order', () => {
    const { core, sent } = made();
    const settled = T0 - TRACK_SETTLE_MARGIN_SEC;
    core.trackRecord.set(SERIES, {
      snapshots: [
        trackSnapshot({ eventTicker: E1, closeTs: settled - 10 }),
        trackSnapshot({ eventTicker: E2, closeTs: settled }), // exactly an hour ago: asked about
        trackSnapshot({ eventTicker: 'KXFAKESER-LATE', closeTs: settled - 100 }),
        trackSnapshot({ eventTicker: 'KXFAKESER-LATE', closeTs: settled + 1 }), // its latest close is under an hour ago: not asked
      ],
      outcomes: [trackOutcome({ eventTicker: E1 }), trackOutcome({ eventTicker: 'KXFAKESER-LATE' }), trackOutcome({ eventTicker: 'KXFAKESER-ELSE' }), trackOutcome({ eventTicker: E2, settledValue: 10 }), trackOutcome({ eventTicker: E2, settledValue: 99 })],
    });
    core.receive(req());
    const r = result(sent[0]);
    expect(r.outcomes.map((o) => [o.eventTicker, o.settledValue])).toEqual([
      [E2, 10],
      [E1, 60],
    ]);
    expect(r.outcomesRead).toBe('read');
  });

  it('a failed outcomes read answers no outcome and still the snapshots; a partial one answers what was set', () => {
    const { core, sent } = made();
    const s = trackSnapshot({ eventTicker: E1 });
    core.trackRecord.set(SERIES, { snapshots: [s], outcomes: [trackOutcome({ eventTicker: E1 })], outcomesRead: 'failed' });
    core.receive(req({ id: 1 }));
    expect(result(sent[0])).toMatchObject({ snapshots: [s], outcomes: [], outcomesRead: 'failed' });
    core.trackRecord.set(SERIES, { snapshots: [s], outcomes: [trackOutcome({ eventTicker: E1 })], outcomesRead: 'partial' });
    core.receive(req({ id: 2 }));
    expect(result(sent[1])).toMatchObject({ outcomes: [trackOutcome({ eventTicker: E1 })], outcomesRead: 'partial' });
  });

  it('with no event that has had time to settle, the read is `read` whatever was set, as the real reader asks Kalshi nothing then', () => {
    const { core, sent } = made();
    const s = trackSnapshot({ eventTicker: E1, closeTs: T0 - TRACK_SETTLE_MARGIN_SEC + 1 });
    core.trackRecord.set(SERIES, { snapshots: [s], outcomes: [trackOutcome({ eventTicker: E1 })], outcomesRead: 'failed' });
    core.receive(req({ id: 1 }));
    expect(result(sent[0])).toMatchObject({ snapshots: [s], outcomes: [], outcomesRead: 'read' });
    core.trackRecord.set(SERIES, { snapshots: [s], outcomes: [], outcomesRead: 'partial' });
    core.receive(req({ id: 2 }));
    expect(result(sent[1])).toMatchObject({ outcomes: [], outcomesRead: 'read' });
    core.trackRecord.set(SERIES, { snapshots: [], outcomes: [], outcomesRead: 'failed' });
    core.receive(req({ id: 3 }));
    expect(result(sent[2])).toMatchObject({ snapshots: [], outcomesRead: 'read' });
  });

  it('a snapshot set again under a key already set (event, horizon, close) is left out, as the store ignores it: the first stands', () => {
    const { core, sent } = made();
    const first = trackSnapshot({ eventTicker: E1, closeTs: 1000 });
    const again = trackSnapshot({ eventTicker: E1, closeTs: 1000, method: 'quotes', distribution: null });
    const otherHorizon = trackSnapshot({ eventTicker: E1, closeTs: 1000, horizonSec: 60 });
    const otherClose = trackSnapshot({ eventTicker: E1, closeTs: 1001 });
    core.trackRecord.set(SERIES, { snapshots: [first, otherHorizon, again, otherClose], outcomes: [] });
    core.receive(req());
    expect(result(sent[0]).snapshots).toEqual([otherClose, first, otherHorizon]);
    expect(result(sent[0]).truncated).toBe(false);
  });

  it('set replaces, clear forgets, and series are kept apart', () => {
    const { core, sent } = made();
    core.trackRecord.set(SERIES, { snapshots: [trackSnapshot({ eventTicker: E1 })], outcomes: [] });
    core.trackRecord.set(SERIES, { snapshots: [trackSnapshot({ eventTicker: E2 })], outcomes: [] });
    core.trackRecord.set('KXOTHER', { snapshots: [trackSnapshot({ eventTicker: 'KXOTHER-1' })], outcomes: [] });
    core.receive(req({ id: 1 }));
    expect(keys(result(sent[0]))).toEqual([`${E2}@3600`]);
    core.trackRecord.clear(SERIES);
    core.receive(req({ id: 2 }));
    expect(result(sent[1])).toMatchObject({ snapshots: [], outcomes: [], outcomesRead: 'read', skipped: 0, truncated: false });
    core.receive(req({ id: 3, seriesTicker: 'KXOTHER' }));
    expect(keys(result(sent[2]))).toEqual(['KXOTHER-1@3600']);
  });

  it('keeps its own copy: changing what was set or what was answered changes nothing later', () => {
    const { core, sent } = made();
    const s = trackSnapshot({ eventTicker: E1 });
    core.trackRecord.set(SERIES, { snapshots: [s], outcomes: [] });
    s.eventTicker = 'CHANGED';
    core.receive(req({ id: 1 }));
    result(sent[0]).snapshots[0]!.horizonSec = 1;
    core.receive(req({ id: 2 }));
    expect(keys(result(sent[1]))).toEqual([`${E1}@3600`]);
  });

  it('failNext refuses the next request in the real form, with no code, then answers again', () => {
    const { core, sent } = made();
    core.trackRecord.failNext = TRACK_RECORD_UNAVAILABLE;
    core.receive(req({ id: 1 }));
    core.receive(req({ id: 2 }));
    expect(sent[0]).toEqual({ type: 'error', id: 1, message: 'the track record is not available' });
    expect(result(sent[1]).id).toBe(2);
    expect(core.trackRecord.failNext).toBeNull();
    core.trackRecord.failNext = TRACK_STORAGE_DOWN;
    core.receive(req({ id: 3 }));
    expect(sent[2]).toEqual({ type: 'error', id: 3, message: 'storage is not running' });
  });

  it('failNext is not spent by another kind of request', () => {
    const { core, sent } = made();
    core.trackRecord.failNext = 'the request failed';
    core.receive({ type: 'event-history', id: 1, seriesTicker: SERIES, eventTicker: 'KXANY-1', periodMinutes: 60, fromTs: 0, toTs: 3600 });
    expect(sent[0]?.type).toBe('event-history-result');
    core.receive(req({ id: 2 }));
    expect(sent[1]).toEqual({ type: 'error', id: 2, message: 'the request failed' });
  });

  it('drops a request whose id is a running subscription, as the real channel does', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'live-subscribe', id: 5, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
    sent.length = 0;
    core.receive(req({ id: 5 }));
    expect(sent).toEqual([]);
  });

  it('a cancel of an answered request sends nothing, and after stop nothing is answered', () => {
    const { core, sent } = made();
    core.receive(req({ id: 1 }));
    core.receive({ type: 'cancel', id: 1 });
    expect(sent).toHaveLength(1);
    core.stop();
    core.receive(req({ id: 2 }));
    expect(sent).toHaveLength(1);
  });
});
