import { expect, it } from 'vitest';
import { syntheticEvent, syntheticMarket } from '../kalshi/fixtures';
import { parseEventWithMarkets } from '../kalshi/parse';
import type { LadderClient } from './ladder-reads';
import { seriesEvents } from './series-events';

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
// A market is [letter, 24-hour volume, open time, close time].
const ev = (t: string, ms: [string, number, number | null, number | null][]) =>
  parseEventWithMarkets({ event: syntheticEvent({ event_ticker: t, title: '' }), markets: ms.map(([k, v, o, c]) => syntheticMarket({ ticker: `${t}-${k}`, event_ticker: t, volume_24h_fp: `${v}.00`, open_time: o && iso(o), close_time: c && iso(c) })) });

it('merges the two reads, orders the rows, picks the busiest market and says when a read is full', async () => {
  const lists = { unopened: [ev('E-U2', [['A', 1, 900, 950]]), ev('E-B', [['A', 1, 100, 400]]), ev('E-U1', [['A', 1, 800, null]])], open: [ev('E-B', [['Z', 5, 100, 400], ['Y', 5, 90, 300]]), ev('E-N', [['A', 1, null, null]]), ev('E-A', [['A', 1, 50, 200]])] };
  const client = { eventsWithMarkets: async (q: { status: 'unopened' | 'open' }) => ({ events: lists[q.status], skipped: q.status === 'open' ? 97 : 0 }) } as unknown as LadderClient;
  const read = await seriesEvents(client, undefined, 'E', new AbortController().signal);
  expect(read.events.map((e) => [e.eventTicker, e.status])).toEqual([['E-A', 'open'], ['E-B', 'open'], ['E-N', 'open'], ['E-U1', 'upcoming'], ['E-U2', 'upcoming']]);
  expect(read.events[1]).toMatchObject({ title: '', markets: 2, busiestTicker: 'E-B-Y', openTs: 90, closeTs: 300 });
  expect(read).toMatchObject({ truncated: true, skipped: 97 }); // 3 events and 97 skipped fill the open read's limit of 100
});

it("counts only whole events as skipped: every event's unreadable markets come back out, and a read never counts below 0", async () => {
  const sk = (t: string, skipped: number) => ({ ...ev(t, [['A', 1, 10, 20]]), skipped });
  // Unopened: 2 and 1 unreadable markets in two events and 1 unreadable event, 4 in all. Open: 3 unreadable markets the total lacks.
  const lists = { unopened: { events: [sk('E-1', 2), sk('E-2', 1)], skipped: 4 }, open: { events: [sk('E-3', 3)], skipped: 0 } };
  const client = { eventsWithMarkets: async (q: { status: 'unopened' | 'open' }) => lists[q.status] } as unknown as LadderClient;
  expect(await seriesEvents(client, undefined, 'E', new AbortController().signal)).toMatchObject({ skipped: 1, truncated: false });
});
