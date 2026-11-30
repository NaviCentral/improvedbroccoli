import type { TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { keyText, parseTrackSnapshot, snapshotKey, toRow } from './snapshot-format';

const observed = (): TrackSnapshot => ({
  v: 1,
  eventTicker: 'KXSYN-26JAN01',
  seriesTicker: 'KXSYN',
  horizonSec: 3600,
  closeTs: 1_800_000_000,
  takenTs: 1_799_996_400,
  requestedAtMs: 1_799_996_400_123,
  observed: true,
  notObservedReason: null,
  proof: { kind: 'proven' },
  method: 'power',
  markets: [
    { ticker: 'KXSYN-26JAN01-B50', strikeLo: 50, strikeHi: 60, yesBid: 4100, yesAsk: 4300, probability: 0.42 },
    { ticker: 'KXSYN-26JAN01-T60', strikeLo: 60, strikeHi: null, yesBid: null, yesAsk: 1200, probability: null },
  ],
  distribution: [
    { lo: null, hi: 50, p: 0.2 },
    { lo: 50, hi: 60, p: 0.5 },
    { lo: 60, hi: null, p: 0.3 },
  ],
});

const notObserved = (): TrackSnapshot => ({
  v: 1,
  eventTicker: 'KXSYN-26JAN01',
  seriesTicker: 'KXSYN',
  horizonSec: 60,
  closeTs: 1_800_000_000,
  takenTs: 1_800_000_100,
  requestedAtMs: null,
  observed: false,
  notObservedReason: 'closed',
  proof: null,
  method: null,
  markets: [],
  distribution: null,
});

/** A copy of a valid snapshot with some fields replaced (also with values the type would refuse). */
const edit = (base: TrackSnapshot, changes: Record<string, unknown>): unknown => ({ ...base, ...changes });
const withMarket = (changes: Record<string, unknown>): unknown => ({ ...observed(), markets: [{ ...observed().markets[0], ...changes }] });
const withBin = (changes: Record<string, unknown>): unknown => ({ ...observed(), distribution: [{ lo: 0, hi: 1, p: 0.5, ...changes }] });

describe('parseTrackSnapshot', () => {
  it('accepts an observed snapshot and a not-observed one, unchanged, also after a trip through JSON', () => {
    const unproven = { ...observed(), method: 'quotes', proof: { kind: 'not-proven', reason: 'gap' }, distribution: null };
    for (const s of [observed(), notObserved(), unproven]) {
      expect(parseTrackSnapshot(s)).toEqual(s);
      expect(parseTrackSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s);
    }
    expect(parseTrackSnapshot({ ...notObserved(), notObservedReason: 'read-failed' })?.notObservedReason).toBe('read-failed');
    expect(parseTrackSnapshot(edit(observed(), { method: 'reference' }))?.method).toBe('reference');
  });

  it('drops keys it does not know instead of carrying them on', () => {
    const parsed = parseTrackSnapshot({ ...observed(), extra: 1, markets: [{ ...observed().markets[0], more: 2 }] });
    expect(parsed).toEqual({ ...observed(), markets: [observed().markets[0]] });
    expect(JSON.stringify(parsed)).not.toContain('extra');
  });

  const bad: [string, unknown][] = [
    ['not an object', 'text'],
    ['null', null],
    ['an array', []],
    ['version 2', edit(observed(), { v: 2 })],
    ['no version', edit(observed(), { v: undefined })],
    ['an empty event', edit(observed(), { eventTicker: '' })],
    ['a numeric series', edit(observed(), { seriesTicker: 7 })],
    ['a fractional horizon', edit(observed(), { horizonSec: 59.5 })],
    ['a negative horizon', edit(observed(), { horizonSec: -1 })],
    ['a text close', edit(observed(), { closeTs: '1800000000' })],
    ['an infinite taken time', edit(observed(), { takenTs: Infinity })],
    ['NaN as the taken time', edit(observed(), { takenTs: NaN })],
    ['observed as text', edit(observed(), { observed: 'true' })],
    ['observed with a reason', edit(observed(), { notObservedReason: 'closed' })],
    ['observed without a request time', edit(observed(), { requestedAtMs: null })],
    ['observed with a fractional request time', edit(observed(), { requestedAtMs: 1.5 })],
    ['observed without a proof', edit(observed(), { proof: null })],
    ['observed without a method', edit(observed(), { method: null })],
    ['an unknown method', edit(observed(), { method: 'percentiles' })],
    ['an unknown proof kind', edit(observed(), { proof: { kind: 'maybe' } })],
    ['a not-proven proof without a reason', edit(observed(), { proof: { kind: 'not-proven' } })],
    ['not observed without a reason', edit(notObserved(), { notObservedReason: null })],
    ['not observed with an unknown reason', edit(notObserved(), { notObservedReason: 'sleeping' })],
    ['not observed with a request time', edit(notObserved(), { requestedAtMs: 5 })],
    ['not observed with a proof', edit(notObserved(), { proof: { kind: 'proven' } })],
    ['not observed with a method', edit(notObserved(), { method: 'quotes' })],
    ['not observed with no request time field', edit(notObserved(), { requestedAtMs: undefined })],
    ['not observed with no proof field', edit(notObserved(), { proof: undefined })],
    ['not observed with no method field', edit(notObserved(), { method: undefined })],
    ['a time beyond the safe integers', edit(observed(), { closeTs: 2 ** 60 })],
    ['a negative market probability', withMarket({ probability: -0.1 })],
    ['a proof that is null', edit(observed(), { proof: null })],
    ['a proof of a kind that is neither', edit(observed(), { proof: { kind: 'unknown' } })],
    ['markets that are not an array', edit(observed(), { markets: {} })],
    ['no markets field', edit(observed(), { markets: undefined })],
    ['a market that is not an object', edit(observed(), { markets: [3] })],
    ['a market that is null', edit(observed(), { markets: [null] })],
    ['a market without a ticker', withMarket({ ticker: '' })],
    ['an infinite strike', withMarket({ strikeLo: Infinity })],
    ['a missing strike (undefined, not null)', withMarket({ strikeHi: undefined })],
    ['a negative bid', withMarket({ yesBid: -1 })],
    ['an ask above a dollar', withMarket({ yesAsk: 10_001 })],
    ['a text bid', withMarket({ yesBid: '4100' })],
    ['a probability above 1', withMarket({ probability: 1.01 })],
    ['a NaN probability', withMarket({ probability: NaN })],
    ['a good market beside a bad one', { ...observed(), markets: [observed().markets[0], 5] }],
    ['a distribution that is not an array', edit(observed(), { distribution: {} })],
    ['no distribution field', edit(observed(), { distribution: undefined })],
    ['a bin that is not an object', edit(observed(), { distribution: [null] })],
    ['a bin probability above 1', withBin({ p: 1.2 })],
    ['a negative bin probability', withBin({ p: -0.1 })],
    ['a bin without a probability', withBin({ p: undefined })],
    ['a NaN bin edge', withBin({ lo: NaN })],
    ['a text bin edge', withBin({ hi: '5' })],
  ];
  it.each(bad)('refuses %s', (_name, value) => {
    expect(parseTrackSnapshot(value)).toBeNull();
  });
});

describe('the edges of the ranges', () => {
  it('accepts a time of 0, a price of $0 and of $1, and a probability of 0 and of 1', () => {
    expect(parseTrackSnapshot(edit(observed(), { horizonSec: 0, closeTs: 0, takenTs: 0, requestedAtMs: 0 }))).not.toBeNull();
    for (const changes of [{ yesBid: 0 }, { yesAsk: 0 }, { yesBid: 10_000 }, { yesAsk: 10_000 }, { probability: 0 }, { probability: 1 }]) {
      expect(parseTrackSnapshot(withMarket(changes))).not.toBeNull();
    }
    for (const p of [0, 1]) expect(parseTrackSnapshot(withBin({ p }))).not.toBeNull();
  });
});

describe('keys and rows', () => {
  it('a snapshot is keyed by event, horizon, close and the source quotes', () => {
    expect(snapshotKey(observed())).toEqual({ eventTicker: 'KXSYN-26JAN01', horizonSec: 3600, closeTs: 1_800_000_000, source: 'quotes' });
  });

  it('keyText tells keys apart, whatever the tickers contain, and matches for equal keys', () => {
    const a = snapshotKey(observed());
    expect(keyText(a)).toBe(keyText({ ...a }));
    const texts = [keyText(a), keyText({ ...a, horizonSec: 60 }), keyText({ ...a, closeTs: a.closeTs + 1 }), keyText({ ...a, eventTicker: 'KXSYN-26JAN02' })];
    expect(new Set(texts).size).toBe(4);
    // A separator inside a ticker must not make two different keys the same text.
    expect(keyText({ ...a, eventTicker: 'A|1', horizonSec: 2 })).not.toBe(keyText({ ...a, eventTicker: 'A', horizonSec: 12 }));
  });

  it("a row carries the key, the taken time and the snapshot's JSON, which reads back as the same snapshot", () => {
    const s = observed();
    const row = toRow(s);
    expect(row).toMatchObject({ eventTicker: s.eventTicker, horizonSec: s.horizonSec, closeTs: s.closeTs, source: 'quotes', takenTs: s.takenTs });
    expect(parseTrackSnapshot(JSON.parse(row.payload))).toEqual(s);
  });
});
