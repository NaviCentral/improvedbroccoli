import { describe, expect, it } from 'vitest';
import { scheduleFromLookup, type MarketLookup } from './schedule-lookup';

const market = { eventTicker: 'EV', status: 'active', openTs: 100, closeTs: 200, result: null };
const lookup = (refreshed: boolean): MarketLookup => async () => ({ context: { market }, refreshed });

describe('scheduleFromLookup', () => {
  it('answers nothing when a refresh was asked for and the cached record answered', async () => {
    expect(await scheduleFromLookup(lookup(false), 'M', { refresh: true })).toBeUndefined();
  });
  it('answers the times when a refresh was asked for and read', async () => {
    expect(await scheduleFromLookup(lookup(true), 'M', { refresh: true })).toEqual(market);
  });
  it('uses the cached record when no refresh was asked for', async () => {
    expect(await scheduleFromLookup(lookup(false), 'M', {})).toEqual(market);
    expect(await scheduleFromLookup(lookup(false), 'M', { refresh: false })).toEqual(market);
  });
});
