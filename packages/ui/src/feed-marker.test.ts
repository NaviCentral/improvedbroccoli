import { describe, expect, it } from 'vitest';
import type { CoreState, FeedState } from '@improvedbroccoli/protocol';
import { feedMarker, isFeedState } from './feed-marker';

const detail = 'whatever the core said';

describe('feedMarker with a ready core', () => {
  const cases: [FeedState, string, string, string | undefined][] = [
    ['live', 'LIVE', 'live', undefined],
    ['connecting', 'CONNECTING', 'wait', undefined],
    ['reconnecting', 'RECONNECTING', 'wait', undefined],
    ['no-key', 'NO LIVE FEED', 'neutral', 'no read key'],
    ['auth-failed', 'FEED REFUSED', 'bad', 'refused by Kalshi'],
    ['stopped', 'NO LIVE FEED', 'warn', 'feed stopped'],
  ];
  it.each(cases)('%s shows %s (%s)', (state, text, tone, reason) => {
    const m = feedMarker({ state, detail }, 'ready');
    expect(m.text).toBe(text);
    expect(m.tone).toBe(tone);
    expect(m.reason).toBe(reason);
  });

  it('tells the owner what to do when the key is refused, and only then', () => {
    expect(feedMarker({ state: 'auth-failed', detail }, 'ready').hint).toBe("check the PC's clock");
    for (const [state] of cases) {
      if (state !== 'auth-failed') expect(feedMarker({ state, detail }, 'ready').hint).toBeUndefined();
    }
  });

  it('shows a stopped feed under a ready core in the amber warning tone, not grey', () => {
    expect(feedMarker({ state: 'stopped', detail }, 'ready')).toMatchObject({ text: 'NO LIVE FEED', tone: 'warn' });
  });

  it('covers every state the protocol has', () => {
    // The record's type fails to compile when the protocol gains or loses a state.
    const all: Record<FeedState, true> = { 'no-key': true, connecting: true, live: true, reconnecting: true, 'auth-failed': true, stopped: true };
    expect(cases.map((c) => c[0]).sort()).toEqual(Object.keys(all).sort());
  });

  it('is NO LIVE FEED when the channel has not sent a feed message', () => {
    expect(feedMarker(null, 'ready')).toEqual({ text: 'NO LIVE FEED', tone: 'neutral', reason: 'no word from the core' });
  });

  it('answers a state it does not know with NO LIVE FEED, never LIVE', () => {
    for (const state of ['', 'LIVE', 'online', 'live ']) {
      const m = feedMarker({ state, detail }, 'ready');
      expect(m.text).toBe('NO LIVE FEED');
      expect(m.tone).toBe('neutral');
    }
  });
});

describe('feedMarker by the core state', () => {
  const live = { state: 'live', detail };

  it('waits for the core while it starts, restarts, or has not answered, whatever the feed last said', () => {
    for (const core of ['starting', 'restarting', null, undefined] as (CoreState | null | undefined)[]) {
      expect(feedMarker(live, core)).toEqual({ text: 'WAITING FOR THE CORE', tone: 'wait' });
      expect(feedMarker(null, core)).toEqual({ text: 'WAITING FOR THE CORE', tone: 'wait' });
    }
  });

  it('is NO LIVE FEED once the core gave up or is stopping, even after a LIVE message', () => {
    expect(feedMarker(live, 'gave-up')).toMatchObject({ text: 'NO LIVE FEED', tone: 'neutral' });
    expect(feedMarker(live, 'stopping')).toMatchObject({ text: 'NO LIVE FEED', tone: 'neutral' });
  });

  it('is NO LIVE FEED for a core state it does not know', () => {
    expect(feedMarker(live, 'weird' as CoreState)).toMatchObject({ text: 'NO LIVE FEED', tone: 'neutral' });
  });

  it('shows LIVE only for a ready core with a live feed message', () => {
    expect(feedMarker(live, 'ready').text).toBe('LIVE');
  });
});

describe('feedMarker detail (the tooltip)', () => {
  it("carries the core's own words for a ready core's current feed message", () => {
    for (const state of ['live', 'connecting', 'reconnecting', 'no-key', 'auth-failed', 'stopped', 'unheard-of']) {
      expect(feedMarker({ state, detail: 'the words' }, 'ready').detail).toBe('the words');
    }
  });

  it('carries none when there is no feed message, or the core is not ready, whatever the feed last said', () => {
    expect(feedMarker(null, 'ready').detail).toBeUndefined();
    const cores: (CoreState | null | undefined)[] = ['starting', 'restarting', 'gave-up', 'stopping', null, undefined, 'weird' as CoreState];
    for (const core of cores) {
      expect(feedMarker({ state: 'live', detail: 'stale words' }, core).detail).toBeUndefined();
      expect(feedMarker({ state: 'auth-failed', detail: 'stale words' }, core).detail).toBeUndefined();
    }
  });
});

describe('isFeedState', () => {
  it('accepts the protocol states and nothing else', () => {
    expect(isFeedState('live')).toBe(true);
    expect(isFeedState('no-key')).toBe(true);
    expect(isFeedState('nope')).toBe(false);
    expect(isFeedState(1)).toBe(false);
    expect(isFeedState(null)).toBe(false);
  });
});
