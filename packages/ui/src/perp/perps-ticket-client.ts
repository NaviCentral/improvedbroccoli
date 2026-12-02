/**
 * The window's client for the small perps ticket's requests (decision 46), as the event ticket's (ticket/ticket-client.ts).
 *
 * Every call never rejects: each failure is mapped to the result type's own answer. No answer to an order is never a failure: a timeout, a
 * lost connection or an odd reply means the order may have gone, so a take and a Close say `unknown`. Only the core's own error reply (sent
 * before anything reached the gateway) and a request that was never sent (no port) say `refused`, with a fixed code: the core's known error
 * words map to their own codes, any other error reply is `core-error`, and no port is `no-connection`.
 *
 * No logging: tickers, prices and counts never leave the page's state.
 */
import type { PerpsTicketCloseResult, PerpsTicketIntent, PerpsTicketPosition, PerpsTicketTakeResult } from '@improvedbroccoli/protocol';
import { RequestFailed } from '../request-client';
import { TICKET_CLOSE_TIMEOUT_MS, TICKET_ORDER_TIMEOUT_MS, type TicketRequestClient } from '../ticket/ticket-client';

/** A take's answer is waited for this long (as the event ticket's orders). */
export const PERPS_TAKE_TIMEOUT_MS = TICKET_ORDER_TIMEOUT_MS;
/** A Close's answer is waited for this long (the closer's waits). */
export const PERPS_CLOSE_TIMEOUT_MS = TICKET_CLOSE_TIMEOUT_MS;

export interface PerpsTicketClient {
  /** Never rejects: a timeout, a reset or an odd reply → { kind: 'unknown' } (it may have gone, and is never resent); the core's error reply or no port → { kind: 'refused', reason: <its code, 'core-error' or 'no-connection'> }. */
  take(intent: PerpsTicketIntent): Promise<PerpsTicketTakeResult>;
  /** Never rejects, as `take`. */
  close(ticker: string): Promise<PerpsTicketCloseResult>;
  /** The market's positions, every subaccount's. Never rejects: any failure → { positions: null, error: <a fixed word> }; the core's own
   * error word (`busy` while another read of the positions runs) is passed on. */
  positions(ticker: string): Promise<{ positions: PerpsTicketPosition[] | null; error: string | null }>;
}

/** Whether the request certainly never reached the core: the core's own error reply, or no port to send on. */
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

const TAKE_KINDS: ReadonlySet<string> = new Set<PerpsTicketTakeResult['kind']>(['refused', 'placed', 'not-placed', 'unknown']);
const CLOSE_KINDS: ReadonlySet<string> = new Set<PerpsTicketCloseResult['kind']>(['closed', 'refused', 'stopped', 'unknown']);

function kindIn(body: unknown, kinds: ReadonlySet<string>): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const kind = (body as { kind?: unknown }).kind;
  return typeof kind === 'string' && kinds.has(kind);
}

export function createPerpsTicketClient(client: Pick<TicketRequestClient, 'request'>): PerpsTicketClient {
  return {
    async take(intent) {
      try {
        const reply = await client.request({ type: 'ticket-perps-take', intent }, 'ticket-perps-take-result', PERPS_TAKE_TIMEOUT_MS);
        return kindIn(reply.result, TAKE_KINDS) ? reply.result : { kind: 'unknown' };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown' };
      }
    },

    async close(ticker) {
      try {
        const reply = await client.request({ type: 'ticket-perps-close', ticker }, 'ticket-perps-close-result', PERPS_CLOSE_TIMEOUT_MS);
        return kindIn(reply.result, CLOSE_KINDS) ? reply.result : { kind: 'unknown' };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown' };
      }
    },

    async positions(ticker) {
      try {
        const reply = await client.request({ type: 'ticket-perps-position', ticker }, 'ticket-perps-position-result');
        if (Array.isArray(reply.positions)) return { positions: reply.positions, error: null };
        return { positions: null, error: typeof reply.error === 'string' ? reply.error : 'no-answer' };
      } catch (err) {
        return { positions: null, error: notSent(err) ? notSentCode(err) : 'no-answer' };
      }
    },
  };
}
