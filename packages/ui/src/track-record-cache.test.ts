import { describe, expect, it } from 'vitest';
import type { TrackRecordReply } from './data';
import { createTrackRecordCache, TRACK_RECORD_KEEP_MS } from './track-record-cache';

const reply = (seriesTicker: string, outcomesRead: TrackRecordReply['outcomesRead'] = 'read', snapshots = 1): TrackRecordReply => ({
  seriesTicker,
  snapshots: Array.from({ length: snapshots }, (_, i) => ({ eventTicker: `${seriesTicker}-${i}` }) as TrackRecordReply['snapshots'][number]),
  truncated: false,
  outcomes: [],
  outcomesRead,
  skipped: 0,
});

describe('the answers the panel keeps for each series', () => {
  it('keeps a read and a partial answer, per series', () => {
    const c = createTrackRecordCache();
    const a = reply('KXA');
    const b = reply('KXB', 'partial');
    c.put('KXA', a);
    c.put('KXB', b);
    expect(c.get('KXA')).toBe(a);
    expect(c.get('KXB')).toBe(b);
    expect(c.get('KXC')).toBeUndefined();
    expect(c.get(undefined)).toBeUndefined();
  });

  it('never keeps an answer whose outcomes could not be read', () => {
    const c = createTrackRecordCache();
    c.put('KXA', reply('KXA', 'failed'));
    expect(c.get('KXA')).toBeUndefined();
  });

  it('never keeps an answer with no snapshots, so a series followed since is read again', () => {
    const c = createTrackRecordCache();
    c.put('KXA', reply('KXA', 'read', 0));
    expect(c.get('KXA')).toBeUndefined();
  });

  it('an empty answer drops the fuller one kept before it', () => {
    const c = createTrackRecordCache();
    c.put('KXA', reply('KXA'));
    c.put('KXA', reply('KXA', 'read', 0));
    expect(c.get('KXA')).toBeUndefined();
  });

  it('is bypassed by a refresh, which leaves what is kept until its own answer comes', () => {
    const c = createTrackRecordCache();
    const a = reply('KXA');
    c.put('KXA', a);
    expect(c.get('KXA', true)).toBeUndefined();
    expect(c.get('KXA')).toBe(a);
  });

  it('replaces the kept answer with a newer good one', () => {
    const c = createTrackRecordCache();
    c.put('KXA', reply('KXA', 'partial'));
    const newer = reply('KXA');
    c.put('KXA', newer);
    expect(c.get('KXA')).toBe(newer);
  });

  it('drops the older answer when a refresh comes back failed, so coming back does not show it', () => {
    const c = createTrackRecordCache();
    c.put('KXA', reply('KXA'));
    c.put('KXA', reply('KXA', 'failed'));
    expect(c.get('KXA')).toBeUndefined();
  });

  it('drops the older answer when a refresh is refused, and only that series', () => {
    const c = createTrackRecordCache();
    const b = reply('KXB');
    c.put('KXA', reply('KXA'));
    c.put('KXB', b);
    c.drop('KXA');
    expect(c.get('KXA')).toBeUndefined();
    expect(c.get('KXB')).toBe(b);
  });

  it('is emptied by a core reset', () => {
    const c = createTrackRecordCache();
    c.put('KXA', reply('KXA'));
    c.put('KXB', reply('KXB'));
    c.clear();
    expect(c.get('KXA')).toBeUndefined();
    expect(c.get('KXB')).toBeUndefined();
  });

  it('uses an answer for five minutes after it was read, and not after', () => {
    let t = 1_000_000;
    const c = createTrackRecordCache(() => t);
    const a = reply('KXA');
    c.put('KXA', a);
    t += TRACK_RECORD_KEEP_MS;
    expect(c.get('KXA')).toBe(a);
    t += 1;
    expect(c.get('KXA')).toBeUndefined();
  });

  it('counts the age from each answer\'s own read, so a newer answer starts its five minutes again', () => {
    let t = 0;
    const c = createTrackRecordCache(() => t);
    c.put('KXA', reply('KXA'));
    t = TRACK_RECORD_KEEP_MS - 1000;
    c.put('KXB', reply('KXB'));
    const newer = reply('KXA');
    c.put('KXA', newer);
    t = TRACK_RECORD_KEEP_MS + 5000;
    expect(c.get('KXA')).toBe(newer);
    expect(c.get('KXB')).toBeDefined();
    t = 2 * TRACK_RECORD_KEEP_MS;
    expect(c.get('KXA')).toBeUndefined();
  });
});
