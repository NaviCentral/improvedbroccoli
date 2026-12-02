/**
 * The window's client for the Account tab's perps subaccount section (decision 50, 118a), as the small perps ticket's
 * (perp/perps-ticket-client.ts).
 *
 * Every call never rejects. A move with no answer is never a failure: a timeout, a lost connection or an odd reply means it may have gone, so
 * it says `unknown` (never resent). Only the core's own error reply (nothing was sent) and no port say `refused`, with a fixed code.
 *
 * No logging: amounts and balances never leave the page's state.
 */
import type { PerpsTransferResult } from '@improvedbroccoli/protocol';
import { RequestFailed } from '../request-client';
import { TICKET_ORDER_TIMEOUT_MS, type TicketRequestClient } from '../ticket/ticket-client';
import type { PerpsMoveDirection, PerpsSubaccountRead } from './perps-subaccount-model';

/** A move's answer is waited for this long (as an order's). */
export const PERPS_TRANSFER_TIMEOUT_MS = TICKET_ORDER_TIMEOUT_MS;

export interface PerpsSubaccountClient {
  /** Never rejects: a timeout, a reset or an odd reply → { kind: 'unknown' }; the core's error reply or no port → { kind: 'refused', reason }. */
  transfer(direction: PerpsMoveDirection, amountCents: number): Promise<PerpsTransferResult>;
  /** Never rejects: any failure → { view: null, error: <a fixed word> }; the core's own error word is passed on. */
  read(): Promise<PerpsSubaccountRead>;
}

function notSent(err: unknown): boolean {
  return err instanceof RequestFailed && (err.reason === 'refused' || err.reason === 'no-port');
}

/** The core's error words, each mapped to a fixed code; any other error reply is `core-error`, and no port is `no-connection`. */
const ERROR_CODES: Record<string, string> = {
  'the ticket is not available': 'not-available',
  'too many ticket requests at once; try again shortly': 'busy-orders',
  'invalid request': 'invalid',
};

function notSentCode(err: unknown): string {
  return err instanceof RequestFailed && err.reason === 'refused' ? (ERROR_CODES[err.message] ?? 'core-error') : 'no-connection';
}

function isResult(body: unknown): body is PerpsTransferResult {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as { kind?: unknown; reason?: unknown };
  if (b.kind === 'moved' || b.kind === 'unknown') return true;
  return b.kind === 'refused' && typeof b.reason === 'string';
}

function isView(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  const numOrNull = (x: unknown) => x === null || (typeof x === 'number' && Number.isSafeInteger(x));
  return numOrNull(o.subaccount) && numOrNull(o.balance) && numOrNull(o.primaryBalance) && typeof o.cap === 'number' && Number.isSafeInteger(o.cap);
}

export function createPerpsSubaccountClient(client: Pick<TicketRequestClient, 'request'>): PerpsSubaccountClient {
  return {
    async transfer(direction, amountCents) {
      try {
        const reply = await client.request({ type: 'ticket-perps-transfer', direction, amountCents }, 'ticket-perps-transfer-result', PERPS_TRANSFER_TIMEOUT_MS);
        return isResult(reply.result) ? reply.result : { kind: 'unknown' };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown' };
      }
    },

    async read() {
      try {
        const reply = await client.request({ type: 'perps-subaccount-read' }, 'perps-subaccount-read-result');
        if (isView(reply.view)) return { view: reply.view, error: null };
        return { view: null, error: typeof reply.error === 'string' ? reply.error : 'no-answer' };
      } catch (err) {
        return { view: null, error: notSent(err) ? notSentCode(err) : 'no-answer' };
      }
    },
  };
}
