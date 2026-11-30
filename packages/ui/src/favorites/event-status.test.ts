import { describe, expect, it, vi } from 'vitest';
import { eventStatusOf, lookEventStatus } from './event-status';

const hit = (eventTicker: string, status: string) => ({ eventTicker, status });

describe("an event's status from its markets in the catalog (Kenning's decision 58)", () => {
  it('is open when any market is open, else paused, else closed, else settled when all are; unknown with none', () => {
    expect(eventStatusOf([hit('E', 'closed'), hit('E', 'active')], 'E')).toBe('open');
    expect(eventStatusOf([hit('E', 'closed'), hit('E', 'inactive')], 'E')).toBe('paused');
    expect(eventStatusOf([hit('E', 'determined'), hit('E', 'finalized')], 'E')).toBe('closed');
    expect(eventStatusOf([hit('E', 'disputed'), hit('E', 'finalized')], 'E')).toBe('closed');
    expect(eventStatusOf([hit('E', 'finalized'), hit('E', 'settled')], 'E')).toBe('settled');
    expect(eventStatusOf([hit('OTHER', 'active')], 'E')).toBe('unknown');
    expect(eventStatusOf([hit('E', 'initialized')], 'E')).toBe('unknown');
  });

  it("asks the catalog's search by the event's ticker, and says nothing (null) when it can't answer", async () => {
    const request = vi.fn().mockResolvedValue({ hits: [{ ...hit('E-1', 'closed'), eventTitle: 'An event', closeTs: 5 }, { ...hit('E-10', 'active'), eventTitle: 'Another', closeTs: 9 }] });
    expect(await lookEventStatus({ request } as never, 'E-1')).toEqual({ status: 'closed', title: 'An event', closeTs: null });
    expect(request).toHaveBeenCalledWith({ type: 'search', text: 'E-1', limit: 100 }, 'search-result');
    // The close is the earliest among the markets still trading; none trading, none.
    const mixed = { hits: [{ ...hit('E', 'closed'), closeTs: 1 }, { ...hit('E', 'active'), closeTs: 300 }, { ...hit('E', 'inactive'), closeTs: 200 }, { ...hit('E', 'open'), closeTs: null }, { ...hit('X', 'active'), closeTs: 2 }] };
    expect(await lookEventStatus({ request: vi.fn().mockResolvedValue(mixed) } as never, 'E')).toEqual({ status: 'open', title: '', closeTs: 200 });
    expect(await lookEventStatus({ request: vi.fn().mockRejectedValue(new Error('storage is not running')) } as never, 'E-1')).toBeNull();
    expect(await lookEventStatus({ request: vi.fn().mockResolvedValue({ hits: [], filling: true }) } as never, 'E-1')).toBeNull();
  });
});
