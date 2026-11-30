/**
 * The window's client for the minimal ticket's data-channel requests (KaDesk's decision 47; docs/desktop.md, "The ticket's requests").
 *
 * Every call here never rejects: each failure is mapped to the result type's own answer. The rule for an order request is that no
 * answer is never a failure: a timeout, a lost connection or an odd reply means the order may have gone, so place, take, a move and Close say
 * `unknown`, cancel says `not-confirmed`, and a put-back says to check the orders list. Only the core's own error reply (which it
 * sends before anything reached the gateway: not available yet, too many requests, an invalid request) and a request that was never
 * sent (no port) say `not-sent`.
 *
 * No logging: tickers, prices and keys never leave the page's state. Timers are an argument, so it runs in Node tests.
 */
import type { CoreToUi, TicketAmendResult, TicketCancelResult, TicketCloseResult, TicketIntent, TicketPlaceResult, TicketPreview, TicketPutBackResult, TicketTakeResult, UiToCore } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import { RequestFailed, type TicketStateEvent } from '../request-client';

export type { TicketStateEvent };

/** A place, a move or a cancel may take long (a confirmation box, the gateway's waits): its answer is waited for this long. */
export const TICKET_ORDER_TIMEOUT_MS = 120_000;
/** A Close or a put-back takes the longest (the Close's waits, then the put-back's orders one by one): its answer is waited for this long. */
export const TICKET_CLOSE_TIMEOUT_MS = 300_000;
export const TICKET_PREVIEW_TIMEOUT_MS = 30_000;
/** A refused or lost state subscription is asked again after this long. */
export const TICKET_STATE_RETRY_MS = 5000;
/** A state subscription that hears nothing for this long (three of the core's 5 s polls) is told `unavailable` ('silent') and asked again on a new id. */
export const TICKET_STATE_SILENCE_MS = 15_000;

/** The part of the page's RequestClient the ticket uses (so a stand-in can test it). */
export interface TicketRequestClient {
  request<K extends CoreToUi['type']>(
    draft: UiToCore extends infer M ? (M extends { id: number } ? Omit<M, 'id'> : never) : never,
    expect: K,
    timeoutMs?: number,
  ): Promise<Extract<CoreToUi, { type: K }>>;
  ticketState(ticker: string, listener: (e: TicketStateEvent) => void): () => void;
}

export interface TicketClient {
  /** Never rejects: no answer (or an odd body) → { kind: 'unavailable', reason: 'no-answer' }; the core's error → { kind: 'unavailable', reason: <its code, or 'not-sent'> }. `take` asks for the take's preview (`take: true` goes on the request; the take's slippage limit, its cost and fee priced at that limit). */
  preview(intent: TicketIntent, take?: boolean): Promise<TicketPreview>;
  /**
   * Never rejects. A timeout or a lost connection → { kind: 'unknown' } (it may have gone); the core's error reply (sent before anything reached the gateway: not available, too many, invalid) → { kind: 'refused', reason: <its code, or 'not-sent'> }. A reply with an odd body is no answer: `unknown`.
   * `postOnly` is the ticket's toggle (fluffyfiesta's decision 15, cut 4), always sent explicitly: `false` only when told exactly `false`, anything else `true`.
   */
  place(intent: TicketIntent, postOnly: boolean): Promise<TicketPlaceResult>;
  /** The take order (Kenning's decision 46), sent on the owner's one press of Take (fluffyfiesta's decision 15, cut 1); the panel's controller keeps a second press from sending while one is in flight or held. Never rejects: a timeout or reset, or an odd reply → { kind: 'unknown' } (it may have gone and is never resent); an error reply → { kind: 'refused', reason: <its code, or 'not-sent'> }. Waits TICKET_ORDER_TIMEOUT_MS. */
  take(intent: TicketIntent): Promise<TicketTakeResult>;
  /** Never rejects: a timeout or reset → { kind: 'not-confirmed' }; an error reply → { kind: 'not-sent', reason: <its code, or 'not-sent'> }. */
  cancel(orderKey: string): Promise<TicketCancelResult>;
  /**
   * Moves one of improvedbroccoli's own resting orders by its key (fluffyfiesta's decisions 29 point 1 and 30): `price` is the order's new YES price ($0.0001 units), as
   * `TicketOrder` shows every order, and `count` what should rest after the move (0.01-contract units); no side and no post-only go with it. Never
   * rejects, as `place`: a timeout or a reset, an odd reply, or a result whose kind isn't one of the four → { kind: 'unknown' } (it may have gone);
   * the core's error reply → { kind: 'refused', reason: <its code, or 'not-sent'> }. Waits TICKET_ORDER_TIMEOUT_MS.
   */
  amend(orderKey: string, price: number, count: number): Promise<TicketAmendResult>;
  /** The Close, sent on the owner's one press of Close (fluffyfiesta's decision 15, cut 1); the panel's controller keeps a second press from sending while one is in flight or held. Never rejects: a timeout or reset → { kind: 'unknown', putBack: 0 }; an error reply → { kind: 'refused', reason: <its code, or 'not-sent'> }. Waits TICKET_CLOSE_TIMEOUT_MS. */
  close(ticker: string): Promise<TicketCloseResult>;
  /** Never rejects: a timeout or reset → { kind: 'refused', reason: 'no-answer' } (some orders may have gone: `putBackText` says to check the orders list); an error reply → { kind: 'refused', reason: <its code, or 'not-sent'> }. Waits TICKET_CLOSE_TIMEOUT_MS. */
  putBack(ticker: string): Promise<TicketPutBackResult>;
  /** The market's state; a refused subscription (not available yet) is asked again every TICKET_STATE_RETRY_MS; a lost connection tells `reset` and is asked again on the next port; a subscription that is silent for TICKET_STATE_SILENCE_MS is told `unavailable` ('silent') and asked again on a new id. Returns the way to stop. */
  state(ticker: string, listener: (e: TicketStateEvent) => void): () => void;
}

/** Whether the request certainly never reached the core: the core's own error reply, or no port to send on. Anything else may have gone. */
function notSent(err: unknown): boolean {
  return err instanceof RequestFailed && (err.reason === 'refused' || err.reason === 'no-port');
}

/** The core's error words, each mapped to a fixed code the window matches on; any other words are `not-sent`. */
const ERROR_CODES: Record<string, string> = {
  'the ticket is not available': 'not-available',
  'too many previews at once': 'busy-previews',
  'too many ticket requests at once; try again shortly': 'busy-orders',
  'invalid request': 'invalid',
};

/** The code of a request that was not sent: the core's error words mapped, or `not-sent` (the words are not known, or there was no port). */
function notSentCode(err: unknown): string {
  return err instanceof RequestFailed && err.reason === 'refused' ? (ERROR_CODES[err.message] ?? 'not-sent') : 'not-sent';
}

/** Whether a reply's body is an object with a string `kind`; anything else is no answer. */
function hasKind(body: unknown): boolean {
  return typeof body === 'object' && body !== null && typeof (body as { kind?: unknown }).kind === 'string';
}

/** The four kinds a move's result can have; a result of any other kind is no answer. */
const AMEND_KINDS: ReadonlySet<string> = new Set<TicketAmendResult['kind']>(['amended', 'refused', 'not-amended', 'unknown']);

/** Whether a move's result is an object whose kind is one of the four; anything else is no answer. */
function isAmendResult(body: unknown): body is TicketAmendResult {
  return hasKind(body) && AMEND_KINDS.has((body as { kind: string }).kind);
}

export function createTicketClient(client: TicketRequestClient, timers: Timers): TicketClient {
  return {
    async preview(intent, take) {
      try {
        const draft = take === true ? ({ type: 'ticket-preview', intent, take: true } as const) : ({ type: 'ticket-preview', intent } as const);
        const reply = await client.request(draft, 'ticket-preview-result', TICKET_PREVIEW_TIMEOUT_MS);
        // An odd body (no object, no string kind) is no answer.
        return hasKind(reply.preview) ? reply.preview : { kind: 'unavailable', reason: 'no-answer' };
      } catch (err) {
        // A preview sends nothing, so only the core's own error carries a code; anything else is no answer.
        return { kind: 'unavailable', reason: err instanceof RequestFailed && err.reason === 'refused' ? notSentCode(err) : 'no-answer' };
      }
    },

    async place(intent, postOnly) {
      try {
        const reply = await client.request({ type: 'ticket-place', intent, postOnly: postOnly !== false }, 'ticket-place-result', TICKET_ORDER_TIMEOUT_MS);
        return hasKind(reply.result) ? reply.result : { kind: 'unknown' };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown' };
      }
    },

    async take(intent) {
      try {
        const reply = await client.request({ type: 'ticket-take', intent }, 'ticket-take-result', TICKET_ORDER_TIMEOUT_MS);
        return hasKind(reply.result) ? reply.result : { kind: 'unknown' };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown' };
      }
    },

    async cancel(orderKey) {
      try {
        const reply = await client.request({ type: 'ticket-cancel', orderKey }, 'ticket-cancel-result', TICKET_ORDER_TIMEOUT_MS);
        return hasKind(reply.result) ? reply.result : { kind: 'not-confirmed' };
      } catch (err) {
        return notSent(err) ? { kind: 'not-sent', reason: notSentCode(err) } : { kind: 'not-confirmed' };
      }
    },

    async amend(orderKey, price, count) {
      try {
        const reply = await client.request({ type: 'ticket-amend', orderKey, price, count }, 'ticket-amend-result', TICKET_ORDER_TIMEOUT_MS);
        return isAmendResult(reply.result) ? reply.result : { kind: 'unknown' };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown' };
      }
    },

    async close(ticker) {
      try {
        const reply = await client.request({ type: 'ticket-close', ticker }, 'ticket-close-result', TICKET_CLOSE_TIMEOUT_MS);
        return hasKind(reply.result) ? reply.result : { kind: 'unknown', putBack: 0 };
      } catch (err) {
        return notSent(err) ? { kind: 'refused', reason: notSentCode(err) } : { kind: 'unknown', putBack: 0 };
      }
    },

    async putBack(ticker) {
      try {
        const reply = await client.request({ type: 'ticket-put-back', ticker }, 'ticket-put-back-result', TICKET_CLOSE_TIMEOUT_MS);
        return hasKind(reply.result) ? reply.result : { kind: 'refused', reason: 'no-answer' };
      } catch (err) {
        return { kind: 'refused', reason: notSent(err) ? notSentCode(err) : 'no-answer' };
      }
    },

    state(ticker, listener) {
      let stopped = false;
      let stopCurrent: (() => void) | null = null;
      let retry: unknown = null;
      let silence: unknown = null;

      const clearRetry = (): void => {
        if (retry === null) return;
        timers.clearTimeout(retry);
        retry = null;
      };

      const clearSilence = (): void => {
        if (silence === null) return;
        timers.clearTimeout(silence);
        silence = null;
      };

      const tell = (e: TicketStateEvent): void => {
        try {
          listener(e);
        } catch {
          // The listener's own failure: nothing to do here.
        }
      };

      // The watchdog: a subscription that hears nothing (a push or a refusal) for TICKET_STATE_SILENCE_MS is told `unavailable`
      // ('silent') and asked again on a new id. A reset clears it (the port is gone; the next port's subscription is not watched
      // until its first push), a refusal hands over to the timed retry.
      const armSilence = (): void => {
        clearSilence();
        silence = timers.setTimeout(() => {
          silence = null;
          if (stopped) return;
          clearRetry();
          stopCurrent?.();
          tell({ kind: 'unavailable', message: 'silent' });
          if (!stopped) start();
        }, TICKET_STATE_SILENCE_MS);
      };

      const start = (): void => {
        stopCurrent = client.ticketState(ticker, (e) => {
          if (stopped) return;
          if (e.kind === 'state') {
            armSilence();
          } else if (e.kind === 'unavailable') {
            // The core holds no subscription for it now: ask again after a while, on a new one.
            clearSilence();
            if (retry === null) {
              retry = timers.setTimeout(() => {
                retry = null;
                if (stopped) return;
                stopCurrent?.();
                start();
              }, TICKET_STATE_RETRY_MS);
            }
          } else if (e.kind === 'reset') {
            // The port is gone: the subscription is sent again on the next port, so no timed retry on top of it.
            clearRetry();
            clearSilence();
          }
          tell(e);
        });
        // A new subscription is watched from the start: if nothing at all comes back, it is asked again.
        if (!stopped) armSilence();
      };

      start();
      return () => {
        if (stopped) return;
        stopped = true;
        clearRetry();
        clearSilence();
        stopCurrent?.();
      };
    },
  };
}
