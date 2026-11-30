import { describe, expect, it } from 'vitest';
import { RecordingPins } from './recording-pins';

function setup(max?: number) {
  const watched: string[] = [];
  const released: string[] = [];
  const pins = new RecordingPins({
    max,
    watch: (t) => {
      watched.push(t);
      return () => released.push(t);
    },
  });
  return { pins, watched, released };
}

describe('recording pins', () => {
  it('watches each flagged market once, and keeps the watch of one that stays flagged', () => {
    const { pins, watched, released } = setup();
    pins.apply(['KXA-1', 'KXB-1']);
    pins.apply(['KXA-1', 'KXB-1']);
    pins.apply(['KXB-1', 'KXA-1']);
    expect(watched).toEqual(['KXA-1', 'KXB-1']);
    expect(released).toEqual([]);
    expect(pins.tickers.sort()).toEqual(['KXA-1', 'KXB-1']);
  });

  it('lets go of a market that is no longer flagged, and watches a new one', () => {
    const { pins, watched, released } = setup();
    pins.apply(['KXA-1', 'KXB-1']);
    pins.apply(['KXB-1', 'KXC-1']);
    expect(released).toEqual(['KXA-1']);
    expect(watched).toEqual(['KXA-1', 'KXB-1', 'KXC-1']);
    expect(pins.tickers.sort()).toEqual(['KXB-1', 'KXC-1']);
  });

  it('holds at most `max`, the first ones asked for', () => {
    const { pins, watched } = setup(2);
    pins.apply(['KXA-1', 'KXB-1', 'KXC-1', 'KXD-1']);
    expect(watched).toEqual(['KXA-1', 'KXB-1']);
    expect(pins.limit).toBe(2);
    pins.apply(['KXC-1', 'KXA-1', 'KXB-1']); // KXC-1 is first now: it is the one held with KXA-1
    expect(pins.tickers.sort()).toEqual(['KXA-1', 'KXC-1']);
  });

  it('lets go of everything at the end, and a second end does nothing', () => {
    const { pins, released } = setup();
    pins.apply(['KXA-1', 'KXB-1']);
    pins.releaseAll();
    pins.releaseAll();
    expect(released.sort()).toEqual(['KXA-1', 'KXB-1']);
    expect(pins.tickers).toEqual([]);
  });

  it('has a default limit of 25', () => {
    const { pins, watched } = setup();
    pins.apply(Array.from({ length: 40 }, (_, i) => `KX-${i}`));
    expect(watched).toHaveLength(25);
  });
});
