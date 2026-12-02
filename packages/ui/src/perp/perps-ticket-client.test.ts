import { describe, expect, it, vi } from 'vitest';
import type { PerpsTicketIntent } from '@improvedbroccoli/protocol';
import { RequestFailed } from '../request-client';
import { PERPS_CLOSE_TIMEOUT_MS, PERPS_TAKE_TIMEOUT_MS, createPerpsTicketClient } from './perps-ticket-client';

const intent: PerpsTicketIntent = { ticker: 'T', side: 'bid', count: 1, price: 2, stopLossPrice: 1 };

function clientAnswering(answer: (draft: unknown) => unknown) {
  const request = vi.fn(async (draft: unknown) => {
    const a = answer(draft);
    if (a instanceof Error) throw a;
    return a;
  });
  return { request, client: createPerpsTicketClient({ request } as never) };
}

describe('createPerpsTicketClient', () => {
  it('sends a take with its intent, waits 120 s, and hands back the result', async () => {
    const { request, client } = clientAnswering(() => ({ type: 'ticket-perps-take-result', id: 1, result: { kind: 'placed', filled: 1, resting: 0 } }));
    await expect(client.take(intent)).resolves.toEqual({ kind: 'placed', filled: 1, resting: 0 });
    expect(request).toHaveBeenCalledWith({ type: 'ticket-perps-take', intent }, 'ticket-perps-take-result', PERPS_TAKE_TIMEOUT_MS);
    expect(PERPS_TAKE_TIMEOUT_MS).toBe(120_000);
  });
  it('says unknown on a timeout, a reset or an odd reply, and refused only when it never went', async () => {
    expect(await clientAnswering(() => new RequestFailed('timeout', 'x')).client.take(intent)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => new RequestFailed('reset', 'x')).client.take(intent)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => ({ result: { kind: 'odd' } })).client.take(intent)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => new RequestFailed('refused', 'invalid request')).client.take(intent)).toEqual({ kind: 'refused', reason: 'invalid' });
    expect(await clientAnswering(() => new RequestFailed('no-port', 'x')).client.take(intent)).toEqual({ kind: 'refused', reason: 'no-connection' });
  });
  it('sends a Close for the ticker, waits 300 s, and maps its failures as a take', async () => {
    const { request, client } = clientAnswering(() => ({ result: { kind: 'closed' } }));
    await expect(client.close('T')).resolves.toEqual({ kind: 'closed' });
    expect(request).toHaveBeenCalledWith({ type: 'ticket-perps-close', ticker: 'T' }, 'ticket-perps-close-result', PERPS_CLOSE_TIMEOUT_MS);
    expect(PERPS_CLOSE_TIMEOUT_MS).toBe(300_000);
    expect(await clientAnswering(() => new RequestFailed('timeout', 'x')).client.close('T')).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => new RequestFailed('refused', 'words')).client.close('T')).toEqual({ kind: 'refused', reason: 'core-error' });
    expect(await clientAnswering(() => new RequestFailed('no-port', 'x')).client.close('T')).toEqual({ kind: 'refused', reason: 'no-connection' });
  });
  it('reads the positions, or says why not', async () => {
    const positions = [{ position: 100, subaccountType: 'isolated' }];
    const ok = clientAnswering(() => ({ positions, error: null }));
    await expect(ok.client.positions('T')).resolves.toEqual({ positions, error: null });
    expect(ok.request).toHaveBeenCalledWith({ type: 'ticket-perps-position', ticker: 'T' }, 'ticket-perps-position-result');
    expect(await clientAnswering(() => ({ positions: null, error: 'unreadable' })).client.positions('T')).toEqual({ positions: null, error: 'unreadable' });
    expect(await clientAnswering(() => ({ positions: null, error: 'busy' })).client.positions('T')).toEqual({ positions: null, error: 'busy' });
    expect(await clientAnswering(() => new RequestFailed('timeout', 'x')).client.positions('T')).toEqual({ positions: null, error: 'no-answer' });
    expect(await clientAnswering(() => new RequestFailed('no-port', 'x')).client.positions('T')).toEqual({ positions: null, error: 'no-connection' });
  });
});
