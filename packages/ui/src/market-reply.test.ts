import { describe, expect, it } from 'vitest';
import { failedForNoPort, isRateLimited, outcomeOfFailure, outcomeOfReply, worthAskingAgain } from './market-reply';
import { RequestFailed } from './request-client';

const reply = (market: Record<string, unknown>) => ({ type: 'market', id: 1, refreshed: false, market });

describe('outcomeOfReply', () => {
  it('takes the status of a good reply, and a yes or no result', () => {
    expect(outcomeOfReply(reply({ status: 'active', result: null, stale: false }))).toEqual({ kind: 'known', status: { status: 'active', result: null } });
    expect(outcomeOfReply(reply({ status: 'finalized', result: 'no', stale: false }))).toEqual({ kind: 'known', status: { status: 'finalized', result: 'no' } });
  });

  it('never reads anything but yes or no as a result', () => {
    expect(outcomeOfReply(reply({ status: 'finalized', result: '{"a":1}', stale: false }))).toEqual({ kind: 'known', status: { status: 'finalized', result: null } });
  });

  it('knows the market but not its status when the record is stale or has no status', () => {
    expect(outcomeOfReply(reply({ status: 'active', result: null, stale: true }))).toEqual({ kind: 'known', status: null });
    expect(outcomeOfReply(reply({ status: '', result: null, stale: false }))).toEqual({ kind: 'known', status: null });
  });

  it('says nothing for a reply that is not a market reply', () => {
    expect(outcomeOfReply(null)).toEqual({ kind: 'none' });
    expect(outcomeOfReply({ type: 'candles' })).toEqual({ kind: 'none' });
    expect(outcomeOfReply({ type: 'market', market: null })).toEqual({ kind: 'none' });
  });
});

describe('outcomeOfFailure', () => {
  it('reads the not-found refusal as an unknown market, by its code and not its words', () => {
    expect(outcomeOfFailure(new RequestFailed('refused', 'anything at all', 'not-found'))).toEqual({ kind: 'unknown' });
    expect(outcomeOfFailure(new RequestFailed('refused', 'Kalshi has no such market or candles'))).toEqual({ kind: 'none' });
  });

  it('says nothing for another refusal, a timeout, a reset, no port or a stray error', () => {
    expect(outcomeOfFailure(new RequestFailed('refused', 'Kalshi returned an error (500)'))).toEqual({ kind: 'none' });
    expect(outcomeOfFailure(new RequestFailed('timeout', 'x', 'not-found'))).toEqual({ kind: 'none' });
    expect(outcomeOfFailure(new RequestFailed('reset', 'x'))).toEqual({ kind: 'none' });
    expect(outcomeOfFailure(new RequestFailed('no-port', 'x'))).toEqual({ kind: 'none' });
    expect(outcomeOfFailure(Object.assign(new Error('x'), { code: 'not-found' }))).toEqual({ kind: 'none' });
  });

  it('tells a missing port from other failures', () => {
    expect(failedForNoPort(new RequestFailed('no-port', 'x'))).toBe(true);
    expect(failedForNoPort(new RequestFailed('timeout', 'x'))).toBe(false);
    expect(failedForNoPort('no-port')).toBe(false);
  });
});

describe('worthAskingAgain', () => {
  it('is true for a timeout and for a refusal that is not "no such market" (the catalog of the core may be starting)', () => {
    expect(worthAskingAgain(new RequestFailed('timeout', 'x'))).toBe(true);
    expect(worthAskingAgain(new RequestFailed('refused', 'storage is not running'))).toBe(true);
    expect(worthAskingAgain(new RequestFailed('refused', 'the request failed'))).toBe(true);
    expect(worthAskingAgain(new RequestFailed('refused', 'Kalshi returned an error (500)'))).toBe(true);
    expect(worthAskingAgain(new RequestFailed('refused', 'Kalshi returned an error (429)'))).toBe(true);
  });
  it("is false for Kalshi's own 4xx other than 429: asking again cannot change it", () => {
    expect(worthAskingAgain(new RequestFailed('refused', 'Kalshi returned an error (400)'))).toBe(false);
    expect(worthAskingAgain(new RequestFailed('refused', 'Kalshi returned an error (401)'))).toBe(false);
    expect(worthAskingAgain(new RequestFailed('refused', 'Kalshi returned an error (403)'))).toBe(false);
    expect(isRateLimited(new RequestFailed('refused', 'Kalshi returned an error (429)'))).toBe(true);
    expect(isRateLimited(new RequestFailed('refused', 'Kalshi returned an error (500)'))).toBe(false);
    expect(isRateLimited(new RequestFailed('timeout', 'Kalshi returned an error (429)'))).toBe(false);
  });
  it('is false for "no such market", a reset, a missing port, a reply of the wrong kind and anything that is not a failed request', () => {
    expect(worthAskingAgain(new RequestFailed('refused', 'x', 'not-found'))).toBe(false);
    expect(worthAskingAgain(new RequestFailed('reset', 'x'))).toBe(false);
    expect(worthAskingAgain(new RequestFailed('no-port', 'x'))).toBe(false);
    expect(worthAskingAgain(new RequestFailed('unexpected', 'x'))).toBe(false);
    expect(worthAskingAgain(new Error('timeout'))).toBe(false);
  });
});
