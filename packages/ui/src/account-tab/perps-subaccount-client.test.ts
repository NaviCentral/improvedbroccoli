import { describe, expect, it, vi } from 'vitest';
import { RequestFailed } from '../request-client';
import { PERPS_TRANSFER_TIMEOUT_MS, createPerpsSubaccountClient } from './perps-subaccount-client';

function clientAnswering(answer: (draft: unknown) => unknown) {
  const request = vi.fn(async (draft: unknown) => {
    const a = answer(draft);
    if (a instanceof Error) throw a;
    return a;
  });
  return { request, client: createPerpsSubaccountClient({ request } as never) };
}

const VIEW = { subaccount: 2, balance: 40_000_000, primaryBalance: 250_000_000, cap: 100_000_000 };

describe('createPerpsSubaccountClient', () => {
  it('sends a move with its direction and cents, waits 120 s, and hands back the result', async () => {
    const { request, client } = clientAnswering(() => ({ type: 'ticket-perps-transfer-result', id: 1, result: { kind: 'moved' } }));
    await expect(client.transfer('in', 2550)).resolves.toEqual({ kind: 'moved' });
    expect(request).toHaveBeenCalledWith({ type: 'ticket-perps-transfer', direction: 'in', amountCents: 2550 }, 'ticket-perps-transfer-result', PERPS_TRANSFER_TIMEOUT_MS);
    expect(PERPS_TRANSFER_TIMEOUT_MS).toBe(120_000);
    expect(await clientAnswering(() => ({ result: { kind: 'refused', reason: 'over-cap' } })).client.transfer('out', 1)).toEqual({ kind: 'refused', reason: 'over-cap' });
  });

  it('says unknown on a timeout, a reset or an odd reply, and refused only when it never went', async () => {
    expect(await clientAnswering(() => new RequestFailed('timeout', 'x')).client.transfer('in', 1)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => new RequestFailed('reset', 'x')).client.transfer('in', 1)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => ({ result: { kind: 'odd' } })).client.transfer('in', 1)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => ({ result: { kind: 'refused' } })).client.transfer('in', 1)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => ({})).client.transfer('in', 1)).toEqual({ kind: 'unknown' });
    expect(await clientAnswering(() => new RequestFailed('refused', 'invalid request')).client.transfer('in', 1)).toEqual({ kind: 'refused', reason: 'invalid' });
    expect(await clientAnswering(() => new RequestFailed('refused', 'words')).client.transfer('in', 1)).toEqual({ kind: 'refused', reason: 'core-error' });
    expect(await clientAnswering(() => new RequestFailed('no-port', 'x')).client.transfer('in', 1)).toEqual({ kind: 'refused', reason: 'no-connection' });
  });

  it('reads the view, or says why not', async () => {
    const ok = clientAnswering(() => ({ view: VIEW, error: null }));
    await expect(ok.client.read()).resolves.toEqual({ view: VIEW, error: null });
    expect(ok.request).toHaveBeenCalledWith({ type: 'perps-subaccount-read' }, 'perps-subaccount-read-result');
    const none = { subaccount: null, balance: null, primaryBalance: 5, cap: 100_000_000 };
    expect(await clientAnswering(() => ({ view: none, error: null })).client.read()).toEqual({ view: none, error: null });
    expect(await clientAnswering(() => ({ view: null, error: 'unreadable' })).client.read()).toEqual({ view: null, error: 'unreadable' });
    expect(await clientAnswering(() => ({ view: { ...VIEW, balance: 1.5 }, error: null })).client.read()).toEqual({ view: null, error: 'no-answer' });
    expect(await clientAnswering(() => ({ view: { ...VIEW, cap: null }, error: null })).client.read()).toEqual({ view: null, error: 'no-answer' });
    expect(await clientAnswering(() => new RequestFailed('timeout', 'x')).client.read()).toEqual({ view: null, error: 'no-answer' });
    expect(await clientAnswering(() => new RequestFailed('no-port', 'x')).client.read()).toEqual({ view: null, error: 'no-connection' });
  });
});
