/**
 * The minimal ticket's panel (KaDesk's decision 47, docs/order-entry.md "What the ticket and its summary show"): the form, the summary the core
 * worked out, Send, the market's position and improvedbroccoli's orders in it with Cancel, the put-back offer, and Close.
 *
 * The window shows only what the core computed: every figure and every result text comes from `ticket-model`. The panel keeps no money
 * arithmetic of its own. A take and a Close are one action each (fluffyfiesta's decision 15, cut 1): one press of Close calls the client's `close`, and one
 * press of Take (Kenning's decision 46) calls the client's `take`, while the take preview for that exact intent (the best opposite price) is
 * fresh and ok, with the take's figures shown under the button before the press. The controller's own in-flight guard keeps a double press
 * from sending twice, and after an unknown outcome a hold keeps a new press from sending until a state shows another position or a few
 * seconds pass (an unknown outcome is never resent blind). The take has no keyboard key (docs/screen.md rule 11) and is off while the tab is
 * hidden. Nothing here logs.
 *
 * What a place, a Close or a put-back has in flight (and what it said, and the holds after an unknown outcome) lives in a `TicketController`
 * above the panel that is keyed by the market: switching markets and back shows it again, so a request in flight is never forgotten.
 *
 * The post-only toggle (fluffyfiesta's decision 15, cut 4) lives in the same controller, one per tab: off in each new tab and at each start, kept across a
 * market switch inside the tab, and never saved (not in the workspace save, not in local storage, so a tab reopened with Ctrl+Shift+T starts
 * off). What it means for the summary and Send is `summaryView`'s; the panel only holds it and draws the checkbox just before Send.
 *
 * One panel is one tab's ticket (docs/screen.md rule 5): it takes the tab's id, hears only fills addressed to that tab, reports what the
 * tab has at stake, and, while its tab is hidden, asks the core for nothing (no state subscription, no previews, no 1 s ticks: the core
 * polls each ticket subscription every 5 s and can't know a tab is hidden). The typed form stays, and the panel asks again when shown.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import type { AccountOrder, LiveBook, TicketAmendResult, TicketCancelResult, TicketIntent, TicketPlaceResult, TicketPreview, TicketState, TicketTakeResult } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import { bookView } from '../book-state';
import { realLevels } from '../order-book-model';
import { quoteIsOld, type LiveMarketState } from '../live-market-state';
import { reportRefusal } from '../alerts/alerts-store';
import { reportStake } from '../shell/tab-registry';
import { SideWords, StatusWord, toneClass } from '../theme/semantic';
import type { TicketClient, TicketStateEvent } from './ticket-client';
import { peekTicketFill, requestTicketFill, subscribeTicketFill, takeTicketFill, ticketFillNow } from './ticket-fill';
import { oneClickArmed } from './one-click';
import {
  INITIAL_FORM,
  cancelText,
  closeText,
  countOf,
  fillUpdate,
  followUpdate,
  intentOf,
  type IntentCheck,
  placeText,
  putBackText,
  reasonText,
  stateView,
  summaryView,
  takeIntentOf,
  takeText,
  takeView,
  withFill,
  withFollowedPrice,
  type StateView,
  type SummaryView,
  type TakeView,
  type TicketForm,
} from './ticket-model';
import { ordersAsResting } from './ticket-orders-shown';

/** A preview is asked for this long after the last edit of the intent. */
export const PREVIEW_DEBOUNCE_MS = 300;
/** While the panel shows a good intent, its preview is asked again this often. */
export const PREVIEW_REFRESH_MS = 2000;
/** A preview asked for longer ago than this counts as being worked out again: Send waits for a fresh one. */
export const PREVIEW_MAX_AGE_MS = 6000;
/** After a Close whose outcome is unknown, no new Close or put-back for this long unless a state shows the position changed. */
export const CLOSE_HOLD_MS = 10_000;
/** After a take whose outcome is unknown, no new take for that market for this long unless a state shows the position changed. */
export const TAKE_HOLD_MS = 10_000;

const REAL_TIMERS: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** A best price from the live quote as the ticket's price: a whole number of $0.0001 from 1 to 9999, otherwise none (an empty side, or Kalshi's $0 and $1 placeholders). */
export function bestPrice(units: number | null | undefined): number | null {
  return typeof units === 'number' && Number.isInteger(units) && units >= 1 && units <= 9999 ? units : null;
}

/**
 * The best YES bid and ask the price follows: the core's order book when it is sound (synced, reliable, not crossed), its real levels
 * only (the $0 and $1 placeholders dropped), else the live quote's. A sound book with an empty side gives none for that side.
 */
export function followedBest(book: LiveBook | null, quoteBid: number | null, quoteAsk: number | null): { yesBid: number | null; yesAsk: number | null } {
  if (book !== null) {
    const real = realLevels(book);
    if (bookView(real) === 'ok') return { yesBid: bestPrice(real.bids[0]?.price), yesAsk: bestPrice(real.asks[0]?.price) };
  }
  return { yesBid: quoteBid, yesAsk: quoteAsk };
}

/**
 * The best YES bid and ask the ticker box hands the ticket, worked out whole from the box's market state, the feed's liveness and the
 * clock (the box only calls this, so its wiring is tested here): nothing while the feed is not live; else the core's book when it is
 * sound (`followedBest`), however long since the market last changed; else the quote, only while it is fresh (real data has come and its
 * update time is under a minute old). Not the box's `stale` as a whole: a quiet market's quote is "old" after a minute with no change
 * while its book is still right (the checkpoint of 2026-11-20). The quote carries no book state of its own, so its age is all there is to go by.
 */
export function ticketBest(
  state: Pick<LiveMarketState, 'book' | 'quote' | 'received'>,
  feedLive: boolean,
  nowMs: number,
): { yesBid: number | null; yesAsk: number | null } {
  if (!feedLive) return { yesBid: null, yesAsk: null };
  const quoteFresh = state.received && !quoteIsOld(state.quote?.ts, nowMs);
  return followedBest(state.book, quoteFresh ? bestPrice(state.quote?.yesBid) : null, quoteFresh ? bestPrice(state.quote?.yesAsk) : null);
}

const sameIntent = (a: TicketIntent, b: TicketIntent): boolean => a.ticker === b.ticker && a.side === b.side && a.action === b.action && a.price === b.price && a.count === b.count;

/** The text an intent is told apart by (the same fields in a fixed order). */
export const intentKey = (i: TicketIntent): string => JSON.stringify([i.ticker, i.side, i.action, i.price, i.count]);

/** A preview with the intent it was asked for and when it was asked: the summary uses it only for that very intent, and only while it is fresh. */
export interface Previewed {
  intent: TicketIntent;
  preview: TicketPreview;
  /** When the request was sent (the clock's milliseconds). */
  at: number;
}

/** The preview if it is still fresh (asked for no longer ago than `PREVIEW_MAX_AGE_MS`), else none: an old preview counts as being worked out. */
export function freshPreview(previewed: Previewed | undefined, now: number): Previewed | undefined {
  return previewed !== undefined && now - previewed.at <= PREVIEW_MAX_AGE_MS ? previewed : undefined;
}

/**
 * Asks the core for previews: one `PREVIEW_DEBOUNCE_MS` after the last change of the intent, then every `PREVIEW_REFRESH_MS` while the intent is good.
 * One request is in flight at a time: a newer intent waits for it, then goes. Each result is handed over with the intent it was asked for.
 */
export class PreviewLoop {
  private intent: TicketIntent | null = null;
  private inFlight = false;
  private queued = false;
  private stopped = false;
  private timer: unknown = undefined;
  private hasTimer = false;

  constructor(
    private readonly client: Pick<TicketClient, 'preview'>,
    private readonly timers: Timers,
    private readonly onResult: (result: Previewed) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** The intent the panel shows now: null for one that can't be sent (no preview is asked for it). */
  setIntent(intent: TicketIntent | null): void {
    if (this.stopped) return;
    if (intent !== null && this.intent !== null && sameIntent(intent, this.intent)) return;
    if (intent === null && this.intent === null) return;
    this.intent = intent;
    this.clearTimer();
    if (intent !== null) this.arm(PREVIEW_DEBOUNCE_MS);
  }

  stop(): void {
    this.stopped = true;
    this.intent = null;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.hasTimer) this.timers.clearTimeout(this.timer);
    this.hasTimer = false;
    this.timer = undefined;
  }

  private arm(ms: number): void {
    this.hasTimer = true;
    this.timer = this.timers.setTimeout(() => {
      this.hasTimer = false;
      this.timer = undefined;
      this.run();
    }, ms);
  }

  private run(): void {
    if (this.stopped || this.intent === null) return;
    if (this.inFlight) {
      this.queued = true;
      return;
    }
    this.inFlight = true;
    const asked = this.intent;
    const at = this.now();
    void this.client.preview(asked).then(
      (preview) => this.done({ intent: asked, preview, at }),
      () => this.done({ intent: asked, preview: { kind: 'unavailable', reason: 'no-answer' }, at }),
    );
  }

  private done(result: Previewed): void {
    this.inFlight = false;
    if (this.stopped) return;
    this.onResult(result);
    if (this.queued) {
      this.queued = false;
      this.run();
    } else if (this.intent !== null && !this.hasTimer) {
      this.arm(PREVIEW_REFRESH_MS);
    }
  }
}

/** The take's previews: the same client's preview, always asked with the take flag (the take's slippage limit, its cost and fee priced at that limit). */
export function takePreviewer(client: Pick<TicketClient, 'preview'>): Pick<TicketClient, 'preview'> {
  return { preview: (intent) => client.preview(intent, true) };
}

/** The market's state as the panel holds it: the last one heard, and whether the core's state is available now (an `unavailable` or `reset` greys the last one). */
export interface HeldState {
  state: TicketState | undefined;
  available: boolean;
}

// ---- What is in flight, per market ---------------------------------------------------------------------------------------

/** What a market's place, Close and put-back have in flight and said. */
export interface Flight {
  sending: boolean;
  placeNote: string;
  /**
   * The intents (their keys) whose place may have gone: Send is off for each of them until a state is heard (the orders list then shows
   * what happened). A change of intent does not release one: going back to a held intent finds Send still off.
   */
  placeHolds: readonly string[];
  closing: boolean;
  closeNote: string;
  /** The position the close note was written against: a state showing another position clears the note. */
  closeNoteAt: number | null;
  /** A Close may or may not have gone: no new Close or put-back until a state shows another position, or `CLOSE_HOLD_MS` has passed. */
  closeHold: { position: number | null } | null;
  putBackNote: string;
  putBackBusy: boolean;
  /** A take is in flight. */
  taking: boolean;
  /** What the last take said (kept until the next take is sent, or a state shows another position). */
  takeNote: string;
  /** The position the take note was written against: a state showing another position clears the note. */
  takeNoteAt: number | null;
  /** A take may or may not have gone: no new take until a state shows another position, or `TAKE_HOLD_MS` has passed. A take is never resent. */
  takeHold: { position: number | null } | null;
  /** The order keys of this market with a Cancel in flight (the ticket's Cancel and the chart's cross share them: one cancel per key at a time). */
  cancelling: readonly string[];
  /** What the last cancel in this market said. */
  cancelNote: string;
  /** The order keys of this market with a move in flight (one move per key at a time). */
  moving: readonly string[];
  /** What the last move in this market said. */
  moveNote: string;
}

export const EMPTY_FLIGHT: Flight = {
  sending: false,
  placeNote: '',
  placeHolds: [],
  closing: false,
  closeNote: '',
  closeNoteAt: null,
  closeHold: null,
  putBackNote: '',
  putBackBusy: false,
  taking: false,
  takeNote: '',
  takeNoteAt: null,
  takeHold: null,
  cancelling: [],
  cancelNote: '',
  moving: [],
  moveNote: '',
};

/** Send is allowed only when the summary allows it (a good intent, a fresh ok preview), none is sending, and this very intent is not held after an unknown place. */
export function sendAllowed(summaryCanSend: boolean, flight: Pick<Flight, 'sending' | 'placeHolds'>, key: string): boolean {
  return summaryCanSend && !flight.sending && !flight.placeHolds.includes(key);
}

/** Close is offered for a closable position while the state is available, none is closing, and no unknown Close holds it. */
export function closeOffered(canClose: boolean, available: boolean, closing: boolean, held: boolean): boolean {
  return canClose && available && !closing && !held;
}

/** Put back is offered while orders are offered, the state is available, and no put-back or Close is in flight or held. */
export function putBackOffered(offered: number, available: boolean, putBackBusy: boolean, closing: boolean, held: boolean): boolean {
  return offered > 0 && available && !putBackBusy && !closing && !held;
}

/**
 * Take is offered while the take summary allows it, the tab is showing (a hidden tab's ticket places nothing), the market's state is known (as the Close's:
 * the hold is judged against the position), none is in flight, and no unknown take holds it. There is no keyboard key for it (docs/screen.md rule 11): only the button.
 */
export function takeOffered(canTake: boolean, active: boolean, taking: boolean, held: boolean, stateKnown: boolean): boolean {
  return canTake && active && stateKnown && !taking && !held;
}

const placeFailed = { kind: 'unknown' } as const;
const cancelFailed: TicketCancelResult = { kind: 'not-confirmed' };
const amendFailed: TicketAmendResult = { kind: 'unknown' };

/** A move's note, in the place note's style: moved, not moved with the reason, or of unknown outcome (the orders list then shows where the order rests). */
export function moveText(r: TicketAmendResult): string {
  switch (r.kind) {
    case 'amended':
      return 'Moved.';
    case 'refused':
      return `Not moved: ${reasonText(r.reason)}.`;
    case 'not-amended':
      return `Not moved: ${reasonText(r.code)}.`;
    default:
      return "The move's outcome is unknown: check the orders list.";
  }
}

/** What an armed chart click came to: sent (a clean preview, placed by `send`), filled (nothing sent, the ticket filled to show why) or held (nothing sent). */
export type OneClickResult = 'sent' | 'filled' | 'held';

/** What the controller asks of the core. */
export type TicketControllerClient = Pick<TicketClient, 'place' | 'take' | 'close' | 'putBack' | 'preview' | 'cancel' | 'amend'>;
const takeFailed = { kind: 'unknown' } as const;

/** The words an alert carries for a place result that was not a plain success, or null for a placed one (a refused, not-placed or unknown place is raised). */
export function refusalText(r: TicketPlaceResult): string | null {
  return r.kind === 'refused' || r.kind === 'not-placed' || r.kind === 'unknown' ? placeText(r) : null;
}

/** A take whose outcome is unknown: it may have gone (a lost answer), or it was placed and how much filled cannot be read. Either holds Take. */
const takeUnknown = (r: TicketTakeResult): boolean => r.kind === 'unknown' || r.kind === 'unreadable';

/** The words an alert carries for a take result that was not a fill (refused, not placed, or of unknown outcome), or null otherwise. */
export function takeRefusalText(r: TicketTakeResult): string | null {
  return r.kind === 'refused' || r.kind === 'not-placed' || takeUnknown(r) ? takeText(r) : null;
}

/**
 * What a tab holds at stake because of an order whose outcome is unknown: a place, a take, a Close or a move in flight (closing the tab during the wait would drop
 * the result), or one that may have gone (their holds end with a state or, for a take or a Close, 10 s).
 */
export function unknownStake(flights: Iterable<Flight>): string | null {
  for (const f of flights) {
    if (f.sending || f.taking || f.closing || f.moving.length > 0 || f.placeHolds.length > 0 || f.closeHold !== null || f.takeHold !== null) return 'an order whose outcome is unknown';
  }
  return null;
}

/**
 * What a tab's ticket form holds at stake: a typed ticket, one the owner has changed from the fresh form (a typed price or count, another
 * side or action, or a fill from the ladder or the grid) and has not sent as it stands. After a Send the form stays, so `sent` (the intent's
 * key, or none) keeps that very order from counting again.
 */
export function typedStake(form: TicketForm, key: string, sent: string | undefined): string | null {
  const changed = form.priceEdited || form.countText !== INITIAL_FORM.countText || form.side !== INITIAL_FORM.side || form.action !== INITIAL_FORM.action;
  return changed && !(key !== '' && key === sent) ? 'a typed ticket' : null;
}

/**
 * The place, Close and put-back requests of every market, with what each has in flight, said, and holds after an unknown outcome. It
 * lives above the panel that is keyed by the market, so a result arriving after a switch is kept and shown when the market is back.
 * A take and a Close are one action each (fluffyfiesta's decision 15, cut 1): `take` and `close` call the client once per press. Each marks itself in flight
 * before the client is called, so a second press before the answer sends nothing, and an unknown outcome holds the next press until a state
 * shows another position or the hold's time passes (a take or a Close of unknown outcome is never resent blind).
 */
export class TicketController {
  private flights: ReadonlyMap<string, Flight> = new Map();
  private readonly positions = new Map<string, number | null>();
  private readonly holdTimers = new Map<string, unknown>();
  private readonly takeTimers = new Map<string, unknown>();
  private readonly listeners = new Set<() => void>();
  /** The order keys with a Cancel in flight, whichever market's (the ticket's Cancel and the chart's cross). */
  private readonly cancellingKeys = new Set<string>();
  /** The order keys with a move in flight. */
  private readonly movingKeys = new Set<string>();
  /** The last state heard per market, as the Close's offer reads it, and whether it is still heard (false after an `unavailable`, a `reset` or the panel's stop). */
  private readonly heard = new Map<string, { position: number | null; canClose: boolean; available: boolean }>();
  /** The tab's post-only toggle: off until the owner turns it on, in memory only. */
  private postOnlyOn = false;
  /** The count typed in each market's ticket, as the panel last reported it (`countOf`), null when it doesn't parse or the panel has gone. */
  private readonly counts = new Map<string, number | null>();

  constructor(
    private readonly client: TicketControllerClient,
    private readonly timers: Timers,
    private readonly now: () => number = Date.now,
    /** Told of every place result (the tab's alerts hear a refused, not-placed or unknown one). Its own failure is not the order's. */
    private readonly onPlaceResult: (r: TicketPlaceResult) => void = () => {},
    /** Told of every take result, with the take it was for (the tab's alerts hear a refused, not-placed or unknown one). Its own failure is not the order's. */
    private readonly onTakeResult: (r: TicketTakeResult, intent: TicketIntent) => void = () => {},
    /** The tab this controller is for, now: an armed click that sends nothing fills this tab's ticket (no tab, no fill). */
    private readonly tabId: () => string = () => '',
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The whole set, a new object after every change (for `useSyncExternalStore`). */
  snapshot = (): ReadonlyMap<string, Flight> => this.flights;

  get(ticker: string): Flight {
    return this.flights.get(ticker) ?? EMPTY_FLIGHT;
  }

  /** The tab's post-only toggle now (for `useSyncExternalStore`): one value for every market of the tab. */
  postOnly = (): boolean => this.postOnlyOn;

  /**
   * The owner turned the post-only toggle on or off. Only an explicit `false` turns it off. It changes no hold: a hold is for an intent's five
   * fields (`intentKey`), so flipping the toggle never lets an order of unknown outcome be sent again.
   */
  setPostOnly(on: boolean): void {
    const next = on !== false;
    if (next === this.postOnlyOn) return;
    this.postOnlyOn = next;
    for (const l of [...this.listeners]) l();
  }

  /**
   * The count typed in the market's ticket, as `countOf` reads it (0.01 contracts), or null when it doesn't parse or no ticket has reported (an armed
   * click then refuses `bad-count`). Read at the click: it tells no listener.
   */
  countFor(ticker: string): number | null {
    return this.counts.get(ticker) ?? null;
  }

  /** The panel's report of its market's count (`reportCount`). Fails closed: anything but a positive safe integer is kept as null. */
  setCount(ticker: string, count: number | null): void {
    this.counts.set(ticker, typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : null);
  }

  /** Stops the Close and take holds' timers (the state is kept). */
  dispose(): void {
    for (const t of this.holdTimers.values()) this.timers.clearTimeout(t);
    this.holdTimers.clear();
    for (const t of this.takeTimers.values()) this.timers.clearTimeout(t);
    this.takeTimers.clear();
  }

  private update(ticker: string, patch: Partial<Flight>): void {
    const next = new Map(this.flights);
    next.set(ticker, { ...this.get(ticker), ...patch });
    this.flights = next;
    for (const l of [...this.listeners]) l();
  }

  private clearHoldTimer(ticker: string): void {
    const t = this.holdTimers.get(ticker);
    if (t === undefined) return;
    this.timers.clearTimeout(t);
    this.holdTimers.delete(ticker);
  }

  private clearTakeTimer(ticker: string): void {
    const t = this.takeTimers.get(ticker);
    if (t === undefined) return;
    this.timers.clearTimeout(t);
    this.takeTimers.delete(ticker);
  }

  /**
   * Sends the place if the guard allows it (see `sendAllowed`), with the tab's post-only toggle as it is now: true when it was sent. An unknown
   * outcome holds Send for that intent, whatever the toggle. `summaryCanSend` is `summaryView`'s for the same toggle (`postOnly()`).
   */
  send(ticker: string, intent: TicketIntent, summaryCanSend: boolean): boolean {
    const key = intentKey(intent);
    if (!sendAllowed(summaryCanSend, this.get(ticker), key)) return false;
    const postOnly = this.postOnlyOn;
    this.update(ticker, { sending: true, placeNote: '' });
    void this.client.place(intent, postOnly).then(
      (r) => this.placed(ticker, key, r, postOnly),
      () => this.placed(ticker, key, placeFailed, postOnly),
    );
    return true;
  }

  private placed(ticker: string, key: string, r: TicketPlaceResult, postOnly: boolean): void {
    const held = this.get(ticker).placeHolds;
    this.update(ticker, { sending: false, placeNote: placeText(r, postOnly), ...(r.kind === 'unknown' && !held.includes(key) ? { placeHolds: [...held, key] } : {}) });
    try {
      this.onPlaceResult(r);
    } catch {
      // The report's own failure changes nothing about the order: the note above already says what happened.
    }
  }

  /** The intent changed inside a panel: its place note is old. The holds stay: they are for the intents they were for, and end only with a state. */
  intentChanged(ticker: string): void {
    if (this.get(ticker).placeNote !== '') this.update(ticker, { placeNote: '' });
  }

  /**
   * A state was heard: the orders list now shows what happened to a place, and a position that changed releases the Close hold and clears its note.
   * `canClose` is that state's `stateView(state).canClose`, kept with the position for the chart's Close (`closeFromChart`).
   */
  stateHeard(ticker: string, position: number | null, canClose: boolean = false): void {
    this.positions.set(ticker, position);
    this.heard.set(ticker, { position, canClose: canClose === true, available: true });
    const f = this.get(ticker);
    const known = position !== null && Number.isSafeInteger(position);
    const patch: Partial<Flight> = {};
    if (f.placeHolds.length > 0) patch.placeHolds = [];
    if (known && f.closeHold !== null && f.closeHold.position !== position) {
      patch.closeHold = null;
      this.clearHoldTimer(ticker);
    }
    // A take hold written against an unknown position (null) waits for its timer: no state can show that the position changed from it.
    if (known && f.takeHold !== null && f.takeHold.position !== null && f.takeHold.position !== position) {
      patch.takeHold = null;
      this.clearTakeTimer(ticker);
    }
    if (known && f.takeNoteAt !== null && f.takeNoteAt !== position) {
      patch.takeNote = '';
      patch.takeNoteAt = null;
    }
    if (known && f.closeNoteAt !== null && f.closeNoteAt !== position) {
      patch.closeNote = '';
      patch.closeNoteAt = null;
    }
    if (Object.keys(patch).length > 0) this.update(ticker, patch);
  }

  /** The market's state is no longer heard (an `unavailable` or a `reset`, the tab hidden, or the panel stopped): the chart's Close is not offered until the next state. */
  stateLost(ticker: string): void {
    const h = this.heard.get(ticker);
    if (h !== undefined && h.available) this.heard.set(ticker, { ...h, available: false });
  }

  /**
   * The chart's Close: the existing `close`, only while the last state heard offered the Close by the ticket button's rule (`closeOffered`), against the
   * position last heard. False, sending nothing, otherwise (no state heard, the state not heard now, a closing or held Close, a position that can't close).
   */
  closeFromChart(ticker: string): boolean {
    const h = this.heard.get(ticker);
    if (h === undefined || !h.available) return false;
    const f = this.get(ticker);
    return this.close(ticker, closeOffered(h.canClose, h.available, f.closing, f.closeHold !== null), h.position);
  }

  /**
   * An armed click on the chart (fluffyfiesta's decision 29 point 2): checked first by a preview of this very intent, sent by `send` only when the check is clean (an ok
   * and fresh preview, the summary allowing Send with `postOnly`, a preview that says it would not trade at once, and the tab's toggle still `postOnly`).
   * Held, sending nothing, while a place for the market is in flight or this intent is held after an unknown outcome. One-click is read again after the
   * preview: disarmed by then (a stop, or the owner's press), the click sends nothing and fills the ticket, as an unarmed click does. Anything else sends
   * nothing and fills the tab's ticket with the click (side and price) so the ticket shows why. Never rejects: a preview that rejects is unclean.
   */
  async oneClickPlace(ticker: string, intent: TicketIntent, postOnly: boolean): Promise<OneClickResult> {
    let key: string;
    try {
      key = intentKey(intent);
      if (!sendAllowed(true, this.get(ticker), key)) return 'held';
    } catch {
      return 'held';
    }
    let canSend = false;
    try {
      const at = this.now();
      let preview: TicketPreview;
      try {
        preview = await this.client.preview(intent);
      } catch {
        preview = { kind: 'unavailable', reason: 'no-answer' };
      }
      const fresh = freshPreview({ intent, preview, at }, this.now());
      canSend =
        fresh !== undefined &&
        preview.kind === 'ok' &&
        preview.wouldCross === false &&
        summaryView({ ok: true, intent }, fresh, postOnly).canSend &&
        this.postOnlyOn === postOnly;
    } catch {
      canSend = false;
    }
    // What changed while the preview was asked: a disarm (a stop, or the owner's press) stops the send and fills the ticket, as an unarmed click does.
    if (canSend && oneClickArmed()) {
      // And a place now in flight, or a hold for this intent, holds the click (as before it).
      if (!sendAllowed(true, this.get(ticker), key)) return 'held';
      return this.send(ticker, intent, true) ? 'sent' : 'held';
    }
    try {
      requestTicketFill({ ticker, side: intent.side, price: intent.price }, this.tabId());
    } catch {
      // A listener's failure changes nothing: nothing was sent.
    }
    return 'filled';
  }

  /**
   * Cancels one of improvedbroccoli's orders: the ticket's Cancel and the chart's cross, armed or not. One cancel per order key at a time: a second while one is
   * in flight sends nothing (false). The market's cancel note says what the last one came to.
   */
  cancel(ticker: string, orderKey: string): boolean {
    if (this.cancellingKeys.has(orderKey)) return false;
    this.cancellingKeys.add(orderKey);
    this.update(ticker, { cancelling: [...this.get(ticker).cancelling, orderKey], cancelNote: '' });
    const done = (r: TicketCancelResult): void => {
      this.cancellingKeys.delete(orderKey);
      this.update(ticker, { cancelling: this.get(ticker).cancelling.filter((k) => k !== orderKey), cancelNote: cancelText(r) });
    };
    void this.client.cancel(orderKey).then(done, () => done(cancelFailed));
    return true;
  }

  /**
   * Moves one of improvedbroccoli's resting orders by Kalshi's amend (fluffyfiesta's decisions 29 point 1 and 30): `price` the order's new YES price, `count` what should rest.
   * One move per order key at a time, and none while that order's cancel is in flight: a second sends nothing (false). The market's move note says what
   * the last one came to; the core holds an order whose move is of unknown outcome from moving again.
   */
  amend(ticker: string, orderKey: string, price: number, count: number): boolean {
    if (this.movingKeys.has(orderKey) || this.cancellingKeys.has(orderKey)) return false;
    this.movingKeys.add(orderKey);
    this.update(ticker, { moving: [...this.get(ticker).moving, orderKey], moveNote: '' });
    const done = (r: TicketAmendResult): void => {
      this.movingKeys.delete(orderKey);
      this.update(ticker, { moving: this.get(ticker).moving.filter((k) => k !== orderKey), moveNote: moveText(r) });
    };
    void this.client.amend(orderKey, price, count).then(done, () => done(amendFailed));
    return true;
  }

  /**
   * The Close button, the owner's one press of Close: the one call to the client's `close`, only while Close is offered (`offered`) for a known
   * position, and none is closing or held. True when it was sent. It is marked closing before the client is called, so a second press before
   * the answer sends nothing. An unknown outcome holds the Close and the put-back until a state shows another position than `position`, or
   * `CLOSE_HOLD_MS`.
   */
  close(ticker: string, offered: boolean, position: number | null): boolean {
    const f = this.get(ticker);
    if (!offered || position === null || f.closing || f.closeHold !== null) return false;
    const at = position;
    this.update(ticker, { closing: true, closeNote: '', closeNoteAt: null });
    void this.client.close(ticker).then(
      (r) => this.closed(ticker, at, r),
      () => this.closed(ticker, at, { kind: 'unknown', putBack: 0 }),
    );
    return true;
  }

  private closed(ticker: string, at: number | null, r: Parameters<typeof closeText>[0]): void {
    const patch: Partial<Flight> = { closing: false, closeNote: closeText(r), closeNoteAt: this.positions.has(ticker) ? (this.positions.get(ticker) ?? at) : at };
    if (r.kind === 'unknown') {
      patch.closeHold = { position: at };
      this.clearHoldTimer(ticker);
      this.holdTimers.set(
        ticker,
        this.timers.setTimeout(() => {
          this.holdTimers.delete(ticker);
          if (this.get(ticker).closeHold !== null) this.update(ticker, { closeHold: null });
        }, CLOSE_HOLD_MS),
      );
    }
    this.update(ticker, patch);
  }

  /**
   * The Take button, the owner's one press of Take: the one call to the client's `take` with this very intent, only while Take is offered
   * (`offered`: a fresh ok take preview for this intent, looked at again at the click) and none is in flight or held. True when it was sent.
   * It is marked taking before the client is called, so a second press before the answer sends nothing. An unknown outcome holds Take for the
   * market until a state shows another position than at the take, or `TAKE_HOLD_MS`: a press during the hold sends nothing (a take is never resent blind).
   * The fill's words state as the bound the limit the core sent (the result's `limit`), and `limit` here, the take's slippage limit from the preview the
   * press was offered on (`TakeView.limit`), only when the result's can't be read.
   */
  take(ticker: string, intent: TicketIntent, offered: boolean, limit: number | null): boolean {
    const f = this.get(ticker);
    if (!offered || f.taking || f.takeHold !== null) return false;
    const at = this.positions.get(ticker) ?? null;
    this.update(ticker, { taking: true, takeNote: '', takeNoteAt: null });
    void this.client.take(intent).then(
      (r) => this.taken(ticker, at, intent, limit, r),
      () => this.taken(ticker, at, intent, limit, takeFailed),
    );
    return true;
  }

  private taken(ticker: string, at: number | null, intent: TicketIntent, limit: number | null, r: TicketTakeResult): void {
    const patch: Partial<Flight> = { taking: false, takeNote: takeText(r, limit), takeNoteAt: this.positions.has(ticker) ? (this.positions.get(ticker) ?? at) : at };
    if (takeUnknown(r)) {
      patch.takeHold = { position: at };
      this.clearTakeTimer(ticker);
      this.takeTimers.set(
        ticker,
        this.timers.setTimeout(() => {
          this.takeTimers.delete(ticker);
          if (this.get(ticker).takeHold !== null) this.update(ticker, { takeHold: null });
        }, TAKE_HOLD_MS),
      );
    }
    this.update(ticker, patch);
    try {
      this.onTakeResult(r, intent);
    } catch {
      // The report's own failure changes nothing about the order: the note above already says what happened.
    }
  }

  /** The put-back, if offered (see `putBackOffered`) and none is in flight. */
  putBack(ticker: string, offered: boolean): boolean {
    const f = this.get(ticker);
    if (!offered || f.putBackBusy || f.closing || f.closeHold !== null) return false;
    this.update(ticker, { putBackBusy: true, putBackNote: '' });
    const done = (r: Parameters<typeof putBackText>[0]): void => this.update(ticker, { putBackBusy: false, putBackNote: putBackText(r) });
    void this.client.putBack(ticker).then(done, () => done({ kind: 'refused', reason: 'no-answer' }));
    return true;
  }
}

// ---- The view ---------------------------------------------------------------------------------------------------------

const small: CSSProperties = { fontSize: 12, opacity: 0.7 };
const heading: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-heading)' };
const buttonStyle: CSSProperties = { padding: '4px 12px', fontSize: 14 };
const chip = (pressed: boolean, side?: 'yes' | 'no'): CSSProperties => ({
  font: 'inherit',
  fontSize: 13,
  padding: '3px 12px',
  borderRadius: 4,
  border: 'none',
  cursor: 'pointer',
  // A side in its colour, in a lighter tint when pressed so it keeps 4.5:1 on the slate (review, 2026-11-25).
  color:
    side === 'yes'
      ? `var(--improvedbroccoli-yes-text${pressed ? '-pressed' : ''})`
      : side === 'no'
        ? `var(--improvedbroccoli-no-text${pressed ? '-pressed' : ''})`
        : pressed
          ? '#ffffff'
          : '#b0b0b0',
  background: pressed ? '#3a4a63' : 'transparent',
});

function Toggle<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; text: string }[]; onChange: (v: T) => void }) {
  return (
    <span role="group" aria-label={label} style={{ display: 'inline-flex', gap: 2 }}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} style={chip(value === o.value, o.value === 'yes' ? 'yes' : o.value === 'no' ? 'no' : undefined)} onClick={() => onChange(o.value)}>
          {o.text}
        </button>
      ))}
    </span>
  );
}

/** The owner's colour scheme (2026-11-25), display only: a summary line, with the words YES and NO in their side colours and, in the line that says what an opening order could win or lose, the profit in the gain colour and the loss in the loss colour. Any other text is shown as it is. */
function SummaryText({ text }: { text: string }) {
  const m = /^(.*profit if right )(\$[\d,]+(?:\.\d+)?)(, most you can lose )(\$[\d,]+(?:\.\d+)?)(.*)$/s.exec(text);
  if (m === null) return <SideWords text={text} />;
  return (
    <>
      <SideWords text={m[1] ?? ''} />
      <span className={toneClass('gain')}>{m[2]}</span>
      <SideWords text={m[3] ?? ''} />
      <span className={toneClass('loss')}>{m[4]}</span>
      <SideWords text={m[5] ?? ''} />
    </>
  );
}

/** An order's text ("Buy YES 1 @ 25¢ · resting"): the sides in their colours and the state word, after the last " · ", in its status colour. */
function OrderText({ text }: { text: string }) {
  const at = text.lastIndexOf(' · ');
  if (at < 0) return <SideWords text={text} />;
  return (
    <>
      <SideWords text={text.slice(0, at + 3)} />
      <StatusWord word={text.slice(at + 3)} />
    </>
  );
}

function Note({ text }: { text: string }): ReactNode {
  return text ? (
    <div role="status" aria-live="polite" style={{ fontSize: 14, color: 'var(--improvedbroccoli-warning)' }}>
      {text}
    </div>
  ) : null;
}

export interface TicketActions {
  onSide(side: 'yes' | 'no'): void;
  onAction(action: 'buy' | 'sell'): void;
  onPrice(text: string): void;
  onCount(text: string): void;
  /** The post-only checkbox: the toggle's new value. */
  onPostOnly(on: boolean): void;
  onSend(): void;
  /** The Take button: one press sends the take. */
  onTake(): void;
  onCancel(orderKey: string): void;
  onPutBack(): void;
  /** The Close button: one press sends the Close. */
  onClose(): void;
}

export interface TicketViewProps {
  form: TicketForm;
  /** The tab's post-only toggle (the controller's): the checkbox just before Send shows it. */
  postOnly: boolean;
  summary: SummaryView;
  market: StateView;
  /** The market's state is available now (false greys the last state and its buttons). */
  available: boolean;
  sending: boolean;
  placeNote: string;
  /** A place whose outcome is unknown holds Send for the same intent until a state is heard. */
  placeHeld: boolean;
  cancelNote: string;
  /** What the last move of an order in this market said (the chart's drag). */
  moveNote?: string;
  /** Order keys with a Cancel in flight. */
  cancelling: ReadonlySet<string>;
  putBackNote: string;
  putBackBusy: boolean;
  /** The Close's own result text (the model's `closeNote` says why Close is not offered). */
  closeNote: string;
  closing: boolean;
  /** A Close may or may not have gone: no new Close or put-back until the state shows another position. */
  closeHeld: boolean;
  /** The take's button and summary (the model's `takeView`). */
  take: TakeView;
  /** Take is offered now (`takeOffered`): the summary allows it, the tab is showing, none is in flight or held. */
  takeEnabled: boolean;
  taking: boolean;
  /** A take whose outcome is unknown holds Take for this market until the state shows another position. */
  takeHeld: boolean;
  /** The take's own result text. */
  takeNote: string;
  actions: TicketActions;
}

/** What the panel shows, from what the panel holds: no state, no timers, so it renders on its own. */
export function TicketView(p: TicketViewProps) {
  const a = p.actions;
  const { form, summary, market } = p;
  const greyed = !p.available;
  const closeEnabled = closeOffered(market.canClose, p.available, p.closing, p.closeHeld);
  const putBackEnabled = putBackOffered(market.offered, p.available, p.putBackBusy, p.closing, p.closeHeld);
  const sendEnabled = summary.canSend && !p.sending && !p.placeHeld;
  return (
    <section aria-label="Order ticket" data-testid="ticket" style={{ display: 'grid', gap: 8 }}>
      <div style={heading}>Order ticket</div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <div style={{ display: 'grid', gap: 2 }}>
          <span aria-hidden="true" style={heading}>Side</span>
          <Toggle label="Side" value={form.side} options={[{ value: 'yes', text: 'YES' }, { value: 'no', text: 'NO' }]} onChange={a.onSide} />
        </div>
        <div style={{ display: 'grid', gap: 2 }}>
          <span aria-hidden="true" style={heading}>Action</span>
          <Toggle label="Action" value={form.action} options={[{ value: 'buy', text: 'Buy' }, { value: 'sell', text: 'Sell' }]} onChange={a.onAction} />
        </div>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <label style={{ display: 'grid', gap: 2, fontSize: 12 }}>
          <span style={heading}>Price (cents)</span>
          <input aria-label="Price in cents" inputMode="decimal" autoComplete="off" spellCheck={false} value={form.priceText} onChange={(e) => a.onPrice(e.target.value)} style={{ width: 90, padding: '4px 6px', fontSize: 14 }} />
        </label>
        <label style={{ display: 'grid', gap: 2, fontSize: 12 }}>
          <span style={heading}>Contracts</span>
          <input aria-label="Contracts" inputMode="numeric" autoComplete="off" spellCheck={false} value={form.countText} onChange={(e) => a.onCount(e.target.value)} style={{ width: 90, padding: '4px 6px', fontSize: 14 }} />
        </label>
      </div>

      <div aria-label="Order summary" role="group" data-testid="ticket-summary" style={{ display: 'grid', gap: 2, fontSize: 14, fontVariantNumeric: 'tabular-nums' }}>
        {summary.lines.map((line, i) => (
          <div key={i}>
            <SummaryText text={line} />
          </div>
        ))}
        {summary.warnings.map((w, i) => (
          <div key={`w${i}`} role="alert" style={{ color: 'var(--improvedbroccoli-warning)' }}>
            {w}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {/* Just before Send, so the keyboard goes side, price, contracts, Post-only, Send (fluffyfiesta's decision 15, cut 4). */}
        <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 14 }}>
          <input type="checkbox" checked={p.postOnly} onChange={(e) => a.onPostOnly(e.target.checked)} />
          Post-only
        </label>
        <button type="button" disabled={!sendEnabled} onClick={a.onSend} style={{ ...buttonStyle, fontWeight: 700 }}>
          {p.sending ? 'Sending…' : 'Send'}
        </button>
        <button type="button" disabled={!p.takeEnabled} onClick={a.onTake} style={buttonStyle}>
          {p.taking ? 'Taking…' : p.takeEnabled ? <SideWords text={p.take.label} /> : p.take.label}
        </button>
      </div>
      {p.takeEnabled ? (
        // One press of Take sends: what the take costs is shown before it, under the button.
        <div role="group" aria-label="The take" data-testid="take-summary" style={{ ...small, display: 'grid', gap: 2, fontVariantNumeric: 'tabular-nums' }}>
          {p.take.lines.map((line, i) => (
            <div key={i}>
              <SummaryText text={line} />
            </div>
          ))}
        </div>
      ) : (
        p.take.warnings.map((w, i) => (
          <div key={`t${i}`} data-testid="take-warning" style={{ ...small, color: 'var(--improvedbroccoli-warning)', opacity: 1 }}>
            {w}
          </div>
        ))
      )}
      <Note text={p.takeNote} />
      {p.takeHeld ? <Note text="Take is held until the position changes or a few seconds pass: the last take may have gone." /> : null}
      <Note text={p.placeNote} />
      {p.placeHeld ? <Note text="Send is held until the orders list shows what happened to the last order." /> : null}

      <div role="group" aria-label="Market position and orders" data-testid="ticket-state" style={{ display: 'grid', gap: 4, opacity: greyed ? 0.45 : 1 }}>
        <div style={heading}>This market</div>
        {greyed ? (
          <div role="status" style={{ fontSize: 14, color: 'var(--improvedbroccoli-warning)', opacity: 1 }}>
            the market&apos;s state is not available
          </div>
        ) : null}
        <div style={{ fontSize: 14 }}>Position: <SideWords text={market.position} /></div>
        {!market.ordersKnown ? (
          <div style={small}>Orders: not known yet</div>
        ) : market.orders.length > 0 ? (
          <ul aria-label="improvedbroccoli's orders in this market" style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 2 }}>
            {market.orders.map((o) => (
              <li key={o.key} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14 }}>
                <span>
                  <OrderText text={o.text} />
                </span>
                <button type="button" aria-label={`Cancel: ${o.text}`} disabled={greyed || p.cancelling.has(o.key)} onClick={() => a.onCancel(o.key)} style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12 }}>
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div style={small}>None of improvedbroccoli's orders rest in this market.</div>
        )}
        {market.elsewhere.length > 0 || market.elsewhereMore ? (
          <>
            {market.elsewhere.length > 0 ? (
              <>
                <div style={{ fontSize: 14 }}>Orders placed elsewhere (cancel them on Kalshi’s site):</div>
                <ul aria-label="Orders placed elsewhere in this market" style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 2 }}>
                  {market.elsewhere.map((text, i) => (
                    <li key={i} style={{ fontSize: 14 }}>
                      <OrderText text={text} />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {market.elsewhereMore ? <div style={{ fontSize: 14 }}>{market.elsewhereMore}</div> : null}
          </>
        ) : null}
      </div>
      <Note text={p.cancelNote} />
      <Note text={p.moveNote ?? ''} />

      {market.offered > 0 ? (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14 }}>
          <span>{market.offered === 1 ? '1 cancelled closing order can be put back' : `${market.offered} cancelled closing orders can be put back`}</span>
          <button type="button" disabled={!putBackEnabled} onClick={a.onPutBack} style={buttonStyle}>
            Put back
          </button>
        </div>
      ) : null}
      <Note text={p.putBackNote} />

      <div role="group" aria-label="Close the position" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" disabled={!closeEnabled} onClick={a.onClose} style={buttonStyle}>
          {p.closing ? 'Closing…' : 'Close the whole position'}
        </button>
      </div>
      <Note text={market.closeNote ?? ''} />
      <Note text={p.closeNote} />
    </section>
  );
}

// ---- The panel --------------------------------------------------------------------------------------------------------

export interface TicketPanelProps {
  client: TicketClient;
  /** The tab's controller, when the tab owns it (`useTicketController`) to share it with the chart; otherwise the panel builds its own. */
  controller?: TicketController;
  /** The tab this ticket belongs to: fills and what is reported at stake are this tab's and no other's. */
  tabId: string;
  ticker: string;
  /**
   * The best YES bid and ask the price follows, $0.0001 units, null for none: exactly what `ticketBest` gives (the core's sound book, else
   * a fresh quote, and none while the feed is not live). The panel takes no feed flag of its own: whether to follow is decided once, there.
   */
  yesBid: number | null;
  yesAsk: number | null;
  /** The tab is showing. While false the panel asks the core for nothing (no state subscription, no previews, no 1 s ticks); the typed form stays. */
  active: boolean;
  /**
   * The account view's orders (any market's), when the tab has them: the ticket's own orders are listed where Kalshi lists them resting
   * (`ordersAsResting`), so a moved order shows at its new price and count. Without them, the ticket's state as it is.
   */
  accountOrders?: readonly AccountOrder[] | null;
}

/**
 * One tab's ticket, under the book of the market the tab has selected. A new market starts a fresh form (or the one a click on the
 * ladder or the event grid left for it in this tab, `ticket-fill.ts`), but what a place, a Close or a put-back has in flight, said, and
 * holds is kept above it (the controller), so switching away and back loses none of it. The tab's alerts hear a place that was refused,
 * not placed or of unknown outcome, and the tab's stake lists an unknown outcome while one is held.
 */
/**
 * A tab's controller, built once per client: the tab's alerts hear a refused, not-placed or unknown place or take, an armed click that sends nothing fills
 * this tab's ticket, and its timers stop when the controller goes. The event tab owns one and hands it to the ticket and the chart.
 */
export function useTicketController(client: TicketControllerClient, tabId: string): TicketController {
  const tab = useRef(tabId);
  tab.current = tabId;
  const controller = useMemo(
    () =>
      new TicketController(
        client,
        REAL_TIMERS,
        Date.now,
        (r) => {
          const text = refusalText(r);
          if (text !== null) reportRefusal(tab.current, text);
        },
        (r) => {
          const text = takeRefusalText(r);
          if (text !== null) reportRefusal(tab.current, text);
        },
        () => tab.current,
      ),
    [client],
  );
  useEffect(() => () => controller.dispose(), [controller]);
  return controller;
}

export function TicketPanel(props: TicketPanelProps) {
  // Built always (a hook can't be skipped), used only when the tab gives none.
  const own = useTicketController(props.client, props.tabId);
  const controller = props.controller ?? own;
  const flights = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  const postOnly = useSyncExternalStore(controller.subscribe, controller.postOnly, controller.postOnly);
  const unknown = unknownStake(flights.values());
  useEffect(() => {
    reportStake(props.tabId, 'unknown', unknown);
    return () => reportStake(props.tabId, 'unknown', null);
  }, [props.tabId, unknown]);
  return <Panel key={props.ticker} {...props} controller={controller} flight={flights.get(props.ticker) ?? EMPTY_FLIGHT} postOnly={postOnly} />;
}

// ---- A fill from the ladder or the event grid (ticket-fill.ts) ------------------------------------------------------------

/**
 * The form a panel starts with for `ticker` in tab `tabId`: a pending fill for that market addressed to that tab, else the fresh form. It
 * only READS the fill (a state initializer must be pure: a render that is retried or thrown away after it ran would otherwise have lost
 * the fill); the mount effect (`listenForFills`) takes it, and applying it again as a form update changes nothing.
 */
export function initialFormFor(tabId: string, ticker: string, nowMs: number): TicketForm {
  const fill = peekTicketFill(tabId, ticker, nowMs);
  return fill === null ? INITIAL_FORM : withFill(INITIAL_FORM, fill);
}

/**
 * While tab `tabId`'s panel is open for `ticker`: a fill addressed to that tab for that market is taken and handed to `apply` as a form
 * update (side, Buy and the price, edited; the count kept), the one pending now included (it may have come between the panel's first
 * render and this call). A fill for another market of the tab is left for that market's panel, or expires; another tab's fill is never
 * heard. Returns the unsubscribe.
 */
export function listenForFills(tabId: string, ticker: string, apply: (update: (latest: TicketForm) => TicketForm) => void, now: () => number = ticketFillNow): () => void {
  const take = (): void => {
    const fill = takeTicketFill(tabId, ticker, now());
    if (fill !== null) apply(fillUpdate(fill));
  };
  const off = subscribeTicketFill(tabId, take);
  take();
  return off;
}

// ---- What a hidden tab's ticket asks of the core ---------------------------------------------------------------------------

/** The market's state for a showing tab; nothing at all (no subscription, so no 5 s polls) for a hidden one. Returns the way to stop. */
export function watchState(client: Pick<TicketClient, 'state'>, ticker: string, active: boolean, listener: (e: TicketStateEvent) => void): () => void {
  return active ? client.state(ticker, listener) : () => {};
}

/** The intent a preview is asked for: none while the tab is hidden, whatever the form says. */
export function previewIntent(active: boolean, check: IntentCheck): TicketIntent | null {
  return active && check.ok ? check.intent : null;
}

/**
 * The market as the ticket shows it: the state's view with improvedbroccoli's own orders where they rest (`ordersAsResting`: a moved order at the
 * account view's price and count, its key unchanged, so Cancel still cancels that order). No state yet is the view of no state.
 */
export function marketView(state: TicketState | undefined, accountOrders: readonly AccountOrder[] | null | undefined): StateView {
  if (typeof state !== 'object' || state === null) return stateView(state);
  return stateView({ ...state, orders: ordersAsResting(state.orders, accountOrders) });
}

/**
 * While the panel is open for `ticker`: the count typed in its ticket (`countOf`, null for one that doesn't parse) is reported to the controller,
 * and the returned stop reports null for that market (the panel gone or switched away), so an armed click there finds no count and refuses.
 */
export function reportCount(controller: Pick<TicketController, 'setCount'>, ticker: string, countText: string): () => void {
  controller.setCount(ticker, countOf(countText));
  return () => controller.setCount(ticker, null);
}

/** How often the panel re-renders to look at a preview's age: never while the tab is hidden. */
export const TICK_MS = 1000;
export function tickInterval(active: boolean): number | null {
  return active ? TICK_MS : null;
}

/** Re-renders every `everyMs`, so a preview's age is looked at again without waiting for a push; null for never (a hidden tab). */
function useTick(everyMs: number | null): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (everyMs === null) return undefined;
    const id = setInterval(() => setTick((n) => n + 1), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
}

function Panel({ client, tabId, ticker, yesBid, yesAsk, active, accountOrders, controller, flight, postOnly }: TicketPanelProps & { controller: TicketController; flight: Flight; postOnly: boolean }) {
  // A fresh form for each market, or the fill a click on the ladder or the grid left for this market; a later fill for it replaces the
  // side and the price. A fill only fills the form: Send is the same guarded Send, after a fresh preview of that very intent. Nothing absorbs
  // clicks after a fill (fluffyfiesta's decision 15, cut 5; fluffyfiesta's decision 29 point 2).
  const [form, setForm] = useState<TicketForm>(() => initialFormFor(tabId, ticker, ticketFillNow()));
  useEffect(() => listenForFills(tabId, ticker, setForm), [tabId, ticker]);
  // The count an armed click on the chart places: reported while the panel is open for this market, and null for it once the panel goes
  // (the panel is keyed by the market, so a switch reports null for the market left).
  useEffect(() => reportCount(controller, ticker, form.countText), [controller, ticker, form.countText]);
  const bid = bestPrice(yesBid);
  const ask = bestPrice(yesAsk);
  // The price follows the book until edited; no price to follow (a feed that is not live, an empty side) leaves it where it was.
  const shown = useMemo(() => withFollowedPrice(form, bid, ask), [form, bid, ask]);
  useEffect(() => {
    // followUpdate is a functional update, applied to the latest form: a keystroke queued between the render that saw the book move and this
    // effect has set `priceEdited`, so the follow leaves it alone (withFollowedPrice gives back the same form when nothing changes, so no loop).
    if (shown.priceText !== form.priceText) setForm(followUpdate(bid, ask));
  });
  const check = useMemo(() => intentOf(ticker, shown), [ticker, shown]);
  const key = check.ok ? intentKey(check.intent) : '';

  // The preview, kept with the intent it was for and when it was asked.
  useTick(tickInterval(active));
  const [previewed, setPreviewed] = useState<Previewed | undefined>(undefined);
  const loop = useRef<PreviewLoop | null>(null);
  const current = useRef<TicketIntent | null>(null);
  current.current = check.ok ? check.intent : null;
  useEffect(() => {
    const l = new PreviewLoop(client, REAL_TIMERS, (r) => {
      // A result for an intent that is no longer the one on the ticket is dropped, so it can't come back when that intent is typed again.
      const now = current.current;
      if (now !== null && sameIntent(now, r.intent)) setPreviewed(r);
    });
    loop.current = l;
    return () => {
      l.stop();
      loop.current = null;
    };
  }, [client]);
  const lastKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (lastKey.current !== undefined && lastKey.current !== key) {
      // A new intent: the old preview and the place note are old (a place hold stays for its own intent).
      setPreviewed(undefined);
      controller.intentChanged(ticker);
    }
    lastKey.current = key;
    // A hidden tab asks for no preview; shown again, the intent is asked for again (after the usual wait).
    loop.current?.setIntent(previewIntent(active, check));
    // `check` is a function of `key`: the loop is told only when the intent or the tab's showing changes.
  }, [client, key, active]);
  const summary = summaryView(check, freshPreview(previewed, Date.now()), postOnly);

  // The take: its own intent (the best opposite price, never the price field's), its own preview (its slippage limit), asked for while the tab shows.
  const takeCheck = useMemo(() => takeIntentOf(ticker, shown, bid, ask), [ticker, shown, bid, ask]);
  const takeKey = takeCheck.ok ? intentKey(takeCheck.intent) : '';
  const [takePreviewed, setTakePreviewed] = useState<Previewed | undefined>(undefined);
  const takeLoop = useRef<PreviewLoop | null>(null);
  const currentTake = useRef<TicketIntent | null>(null);
  currentTake.current = takeCheck.ok ? takeCheck.intent : null;
  useEffect(() => {
    const l = new PreviewLoop(takePreviewer(client), REAL_TIMERS, (r) => {
      const now = currentTake.current;
      if (now !== null && sameIntent(now, r.intent)) setTakePreviewed(r);
    });
    takeLoop.current = l;
    return () => {
      l.stop();
      takeLoop.current = null;
    };
  }, [client]);
  const lastTakeKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    // A new take intent (the book moved, or the side, action or count changed): the old preview is old, and the loop asks for the new one.
    if (lastTakeKey.current !== undefined && lastTakeKey.current !== takeKey) setTakePreviewed(undefined);
    lastTakeKey.current = takeKey;
    takeLoop.current?.setIntent(previewIntent(active, takeCheck));
  }, [client, takeKey, active]);
  const take = takeView(takeCheck, freshPreview(takePreviewed, Date.now()));
  // The market's state, started for this market and stopped when it changes or the panel goes.
  const [held, setHeld] = useState<HeldState>({ state: undefined, available: true });
  const takeStateKnown = held.available && held.state !== undefined;
  const takeEnabled = takeOffered(take.canTake, active, flight.taking, flight.takeHold !== null, takeStateKnown);
  useEffect(() => {
    // A hidden tab has no subscription, so what was last heard is old: greyed (and Close not offered) until the first state after it is shown.
    if (!active) {
      setHeld((h) => (h.available ? { ...h, available: false } : h));
      controller.stateLost(ticker);
    }
    const stop = watchState(client, ticker, active, (e) => {
      if (e.kind === 'state') {
        setHeld({ state: e.state, available: true });
        controller.stateHeard(ticker, e.state.position, stateView(e.state).canClose);
      } else {
        setHeld((h) => ({ ...h, available: false }));
        controller.stateLost(ticker);
      }
    });
    return () => {
      stop();
      // No longer heard: the chart's Close waits for the next state.
      controller.stateLost(ticker);
    };
  }, [client, ticker, controller, active]);
  // The ticket's own orders where they rest: a moved order at its new price and count (Cancel still uses its key).
  const market = useMemo(() => marketView(held.state, accountOrders), [held.state, accountOrders]);

  // What the form holds at stake: a typed ticket not sent as it stands (reported to the tab, and taken back when the panel goes).
  const [sent, setSent] = useState<string | undefined>(undefined);
  const typed = typedStake(shown, key, sent);
  useEffect(() => {
    reportStake(tabId, 'ticket', typed);
    return () => reportStake(tabId, 'ticket', null);
  }, [tabId, typed]);

  const cancelling = useMemo<ReadonlySet<string>>(() => new Set(flight.cancelling), [flight.cancelling]);
  const closeHeld = flight.closeHold !== null;

  const actions: TicketActions = {
    onSide: (side) => setForm({ ...shown, side, priceText: '', priceEdited: false }),
    onAction: (action) => setForm({ ...shown, action, priceText: '', priceEdited: false }),
    onPrice: (priceText) => setForm({ ...shown, priceText, priceEdited: true }),
    onCount: (countText) => setForm({ ...shown, countText }),
    onPostOnly: (on) => controller.setPostOnly(on),
    onSend: () => {
      if (!check.ok) return;
      // Looked at again at the click: the preview may have aged since the last paint, and the toggle is the one `send` sends with.
      const canSend = summaryView(check, freshPreview(previewed, Date.now()), controller.postOnly()).canSend;
      if (controller.send(ticker, check.intent, canSend)) {
        setForm({ ...shown, priceEdited: true }); // after a Send the price stops following
        setSent(key); // and the order just sent is no longer a typed ticket
      }
    },
    onTake: () => {
      if (!takeCheck.ok) return;
      // One press sends, against the take as it stands now: the take preview is looked at again at the click (it may have aged since the last paint).
      const now = takeView(takeCheck, freshPreview(takePreviewed, Date.now()));
      controller.take(ticker, takeCheck.intent, takeOffered(now.canTake, active, flight.taking, flight.takeHold !== null, takeStateKnown), now.limit);
    },
    onCancel: (orderKey) => {
      // The controller's, so the chart's cross and this button share one cancel per order key.
      controller.cancel(ticker, orderKey);
    },
    onPutBack: () => {
      controller.putBack(ticker, putBackOffered(market.offered, held.available, flight.putBackBusy, flight.closing, closeHeld));
    },
    onClose: () => {
      // One press sends, against the position now shown (its hold, after an unknown outcome, is written against it).
      controller.close(ticker, closeOffered(market.canClose, held.available, flight.closing, closeHeld) && held.state !== undefined, held.state?.position ?? null);
    },
  };

  return (
    <TicketView
      form={shown}
      postOnly={postOnly}
      summary={summary}
      market={market}
      available={held.available}
      sending={flight.sending}
      placeNote={flight.placeNote}
      placeHeld={flight.placeHolds.includes(key)}
      cancelNote={flight.cancelNote}
      moveNote={flight.moveNote}
      cancelling={cancelling}
      putBackNote={flight.putBackNote}
      putBackBusy={flight.putBackBusy}
      closeNote={flight.closeNote}
      closing={flight.closing}
      closeHeld={closeHeld}
      take={take}
      takeEnabled={takeEnabled}
      taking={flight.taking}
      takeHeld={flight.takeHold !== null}
      takeNote={flight.takeNote}
      actions={actions}
    />
  );
}
