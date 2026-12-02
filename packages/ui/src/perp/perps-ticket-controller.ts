/**
 * The small perps ticket's requests and timer, apart from React (decision 46), so the container's behaviour has its own tests: one take or
 * Close at a time, the positions read while the tab is shown, one read at a time.
 *
 * - A take and a Close: a press while either is in flight does nothing. The answer shows only if the market is still the one asked for, and a
 *   read of the positions follows it.
 * - The positions: read when the tab is shown, then every 5 s while it is. A tick while a read is in flight is skipped, so a slow core is
 *   never asked twice at once (it answers a second read `busy`). A read's answer is applied when it comes, unless it was overtaken: the market
 *   changed, or a take or a Close ended while it was out. Then it is dropped and a new read goes as soon as it answers.
 * - `dispose` stops the timer and drops every answer still to come.
 */
import type { PerpsTicketClient } from './perps-ticket-client';
import { perpsCloseText, perpsTakeText, toPerpsIntent, type PerpsForm, type PerpsPositionsRead } from './perps-ticket-model';

/** The positions are read again this often while the tab is shown. */
export const PERPS_POSITION_POLL_MS = 5000;

export interface PerpsTicketState {
  /** A take or a Close is in flight. */
  busy: 'take' | 'close' | null;
  /** The last result's line ('' for none yet). */
  result: string;
  /** The positions read: null before the first answer for this market. */
  positions: PerpsPositionsRead | null;
}

export const INITIAL_PERPS_TICKET_STATE: PerpsTicketState = { busy: null, result: '', positions: null };

export interface PerpsTicketController {
  /** A new market starts empty: no result, no positions; an answer for the old one is dropped. */
  setMarket(ticker: string): void;
  /** Shown: read now (unless a read is out) and every 5 s. Hidden: no reads. */
  setShown(shown: boolean): void;
  /** Sends the form's take, if it makes an intent and nothing is in flight. */
  take(form: PerpsForm): void;
  /** Sends a Close for the market, if nothing is in flight. */
  close(): void;
  dispose(): void;
}

export function createPerpsTicketController(client: PerpsTicketClient, onChange: (state: PerpsTicketState) => void): PerpsTicketController {
  let state: PerpsTicketState = INITIAL_PERPS_TICKET_STATE;
  let ticker = '';
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let readOut = false;
  /** The read that is out was overtaken: drop its answer and read again. */
  let overtaken = false;

  const set = (next: Partial<PerpsTicketState>): void => {
    if (disposed) return;
    state = { ...state, ...next };
    onChange(state);
  };

  const sendRead = (): void => {
    readOut = true;
    overtaken = false;
    const asked = ticker;
    void client.positions(asked).then((read) => {
      readOut = false;
      if (disposed) return;
      if (overtaken || asked !== ticker) {
        if (timer !== null) sendRead();
        return;
      }
      set({ positions: read });
    });
  };

  /** A timer tick, or the tab shown: one read at a time. */
  const tick = (): void => {
    if (!disposed && !readOut && ticker !== '') sendRead();
  };

  /** After a take or a Close: the positions now, overtaking any read still out. */
  const readFresh = (): void => {
    if (disposed) return;
    if (readOut) overtaken = true;
    else sendRead();
  };

  const stopTimer = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  return {
    setMarket(next) {
      if (next === ticker) return;
      ticker = next;
      if (readOut) overtaken = true;
      set({ result: '', positions: null });
      if (timer !== null) tick();
    },

    setShown(shown) {
      if (disposed) return;
      if (!shown) {
        stopTimer();
        return;
      }
      if (timer !== null) return;
      timer = setInterval(tick, PERPS_POSITION_POLL_MS);
      tick();
    },

    take(form) {
      const check = toPerpsIntent(ticker, form);
      if (disposed || !check.ok || state.busy !== null) return;
      set({ busy: 'take' });
      void client.take(check.intent).then((r) => {
        set({ busy: null });
        if (disposed || ticker !== check.intent.ticker) return;
        set({ result: perpsTakeText(r) });
        readFresh();
      });
    },

    close() {
      if (disposed || state.busy !== null || ticker === '') return;
      set({ busy: 'close' });
      const asked = ticker;
      void client.close(asked).then((r) => {
        set({ busy: null });
        if (disposed || ticker !== asked) return;
        set({ result: perpsCloseText(r) });
        readFresh();
      });
    },

    dispose() {
      stopTimer();
      disposed = true;
    },
  };
}
