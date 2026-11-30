import type { EventLiveView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { eventView, market } from '../test-support/event-view';
import { classifyEvent, stickyClass } from './classify';
import { tabEventState } from './use-tab-event';

describe('the class of an event', () => {
  it('gives a proven temperature bracket the ladder', () => {
    const markets = [market('T-B1', { strikeLo: null, strikeHi: 58 }), market('T-B2', { strikeLo: 58, strikeHi: 60 }), market('T-B3', { strikeLo: 60, strikeHi: null })];
    expect(classifyEvent(eventView({ markets, coverage: { kind: 'proven' }, probability: { kind: 'fair', method: 'power' } }))).toBe('ladder');
  });

  it('gives a BTC threshold event the ladder, proven or not', () => {
    const markets = [market('B-T1', { strikeLo: 90_000 }), market('B-T2', { strikeLo: 95_000 })];
    expect(classifyEvent(eventView({ markets, mutuallyExclusive: false, probability: { kind: 'reference' } }))).toBe('ladder');
    expect(classifyEvent(eventView({ markets, mutuallyExclusive: false }))).toBe('ladder');
  });

  it('gives named outcomes the grid', () => {
    expect(classifyEvent(eventView())).toBe('grid');
    expect(classifyEvent(eventView({ markets: [market('A', { strikeLo: 1 }), market('B')] }))).toBe('grid');
  });

  it('falls back to the ladder when most markets, not all, carry a strike end', () => {
    const three = [market('A', { strikeLo: 1 }), market('B', { strikeHi: 5 }), market('C')];
    expect(classifyEvent(eventView({ markets: three }))).toBe('ladder');
    const four = [market('A', { strikeLo: 1 }), market('B', { strikeHi: 5 }), market('C'), market('D')];
    expect(classifyEvent(eventView({ markets: four }))).toBe('grid');
  });

  it('keeps the previous class through an unknown one', () => {
    expect(stickyClass('ladder', 'unknown')).toBe('ladder');
    expect(stickyClass('ladder', 'grid')).toBe('grid');
    expect(stickyClass('unknown', 'single')).toBe('single');
    expect(stickyClass('unknown', 'unknown')).toBe('unknown');
  });

  it('gives one market a single row, and an event not ready or without markets no class yet', () => {
    expect(classifyEvent(eventView({ markets: [market('A', { strikeLo: 1 })] }))).toBe('single');
    expect(classifyEvent(undefined)).toBe('unknown');
    for (const state of ['reading', 'failed', 'not-found'] as const) expect(classifyEvent(eventView({ state }))).toBe('unknown');
    expect(classifyEvent(eventView({ markets: [] }))).toBe('unknown');
  });
});

describe('the tab event state', () => {
  it('is idle without an event, reading until ready, failed on a refusal or a lost event, live when ready', () => {
    const live = (state: EventLiveView['state'], error = '') => ({ view: eventView({ state }), error });
    expect(tabEventState(null, live('ready'))).toBe('idle');
    expect(tabEventState('KXEV-1', { view: undefined, error: '' })).toBe('reading');
    expect(tabEventState('KXEV-1', live('reading'))).toBe('reading');
    expect(tabEventState('KXEV-1', { view: undefined, error: 'no' })).toBe('failed');
    expect(tabEventState('KXEV-1', live('failed'))).toBe('failed');
    expect(tabEventState('KXEV-1', live('not-found'))).toBe('failed');
    expect(tabEventState('KXEV-1', live('ready'))).toBe('live');
  });
});
