/**
 * The fake core's small perps ticket (decision 46's 99a and 100a: takes only until step 6): `ticket-perps-take`, `ticket-perps-close` and
 * `ticket-perps-position`, answered as the real core answers them (packages/core/src/data-channel.ts, `runPerpsTicket`), and the no-id
 * `perps-alert` push. Not money path, never shipped, synthetic data only. Units as the protocol's: counts in 0.01 contracts, prices in
 * $0.000001.
 *
 * - **The markets:** only the real core's two perps markets (`KXBTCPERP`, `KXETHPERP`; perps/limits.ts `PERPS_MARKETS`); any other ticker
 *   is refused `not-a-perps-market` before anything else, as the real core refuses it (a take or a Close `refused`, a positions read its error).
 * - **A take:** filled in full by default (`placed`, filled = count, resting 0), moving the fake's position in that market (+ for a bid, − for
 *   an ask); `nextTake` answers the next one instead (once), and the position moves only by what that answer says filled.
 * - **A close:** `closed`, the position flattened; `nextClose` answers the next one instead (once), and the position stays unless it says `closed`.
 * - **A positions read:** one position per market that isn't flat, on cross margin as the app's are (in its subaccount, decisions 49 and
 *   50), or none; `nextPositions` answers the next one instead (once).
 * - **The alert:** `alert(what)` pushes `perps-alert` to the page.
 */
import type { CoreToUi, PerpsAlertKind, PerpsTicketCloseResult, PerpsTicketIntent, PerpsTicketPosition, PerpsTicketTakeResult, UiToCore } from '@improvedbroccoli/protocol';

/** The real core's perps markets (packages/core/src/perps/limits.ts `PERPS_MARKETS`). */
export const FAKE_PERPS_MARKETS: readonly string[] = ['KXBTCPERP', 'KXETHPERP'];
/** The real core's words (data-channel.ts): a ticker that is no perps market, and a positions read that failed. */
export const NOT_A_PERPS_MARKET = 'not-a-perps-market';
export const PERPS_READ_FAILED = 'read-failed';
/** The subaccount type word the fake's positions carry: Kalshi's word for cross margin, which the app's positions are on (decisions 49 and 50). */
export const FAKE_PERPS_SUBACCOUNT = 'cross';

export interface FakePerpsTicketOptions {
  /** A reply or push to the page. */
  push(message: CoreToUi): void;
}

type PerpsTicketRequest = Extract<UiToCore, { type: 'ticket-perps-take' | 'ticket-perps-close' | 'ticket-perps-position' }>;

export class FakePerpsTicket {
  /** The next take's answer instead of a full fill (once). A `placed` one moves the position by its `filled`; any other leaves it. */
  nextTake: PerpsTicketTakeResult | null = null;
  /** The next Close's answer instead of `closed` (once). The position is flattened only by a `closed`. */
  nextClose: PerpsTicketCloseResult | null = null;
  /** The next positions read's answer instead of the fake's positions (once): the positions, or null with the error word. */
  nextPositions: { positions: PerpsTicketPosition[] | null; error: string | null } | null = null;
  /** Every take's intent, in order (refused ones too). */
  readonly takes: PerpsTicketIntent[] = [];

  private readonly o: FakePerpsTicketOptions;
  /** Signed 0.01-contract units per market; a flat market is absent. */
  private readonly held = new Map<string, number>();

  constructor(o: FakePerpsTicketOptions) {
    this.o = o;
  }

  /** The fake's position in a market (signed 0.01-contract units; 0 when flat). */
  position(ticker: string): number {
    return this.held.get(ticker) ?? 0;
  }

  /** Sets the fake's position in a market (0 flattens it), as if it had been taken before. */
  setPosition(ticker: string, position: number): void {
    if (position === 0) this.held.delete(ticker);
    else this.held.set(ticker, position);
  }

  /**
   * Pushes a `perps-alert` to the page (no id), as the real core does for a position of the app's outside its subaccount or a close that
   * isn't filling.
   */
  alert(what: PerpsAlertKind): void {
    this.o.push({ type: 'perps-alert', what });
  }

  /** The perps ticket's requests: answered, true. Anything else: false, nothing sent. */
  handle(m: UiToCore): boolean {
    if (m.type !== 'ticket-perps-take' && m.type !== 'ticket-perps-close' && m.type !== 'ticket-perps-position') return false;
    if (m.type === 'ticket-perps-take') this.takes.push(structuredClone(m.intent));
    const ticker = m.type === 'ticket-perps-take' ? m.intent.ticker : m.ticker;
    if (!FAKE_PERPS_MARKETS.includes(ticker)) {
      this.refuse(m, NOT_A_PERPS_MARKET);
      return true;
    }
    if (m.type === 'ticket-perps-take') {
      const scripted = this.nextTake;
      this.nextTake = null;
      const result: PerpsTicketTakeResult = scripted ?? { kind: 'placed', filled: m.intent.count, resting: 0 };
      if (result.kind === 'placed') this.setPosition(ticker, this.position(ticker) + (m.intent.side === 'bid' ? result.filled : -result.filled));
      this.o.push({ type: 'ticket-perps-take-result', id: m.id, result: structuredClone(result) });
      return true;
    }
    if (m.type === 'ticket-perps-close') {
      const scripted = this.nextClose;
      this.nextClose = null;
      const result: PerpsTicketCloseResult = scripted ?? { kind: 'closed' };
      if (result.kind === 'closed') this.held.delete(ticker);
      this.o.push({ type: 'ticket-perps-close-result', id: m.id, result: structuredClone(result) });
      return true;
    }
    const scripted = this.nextPositions;
    this.nextPositions = null;
    if (scripted) {
      this.o.push({ type: 'ticket-perps-position-result', id: m.id, positions: structuredClone(scripted.positions), error: scripted.error });
      return true;
    }
    const position = this.position(ticker);
    const positions: PerpsTicketPosition[] = position === 0 ? [] : [{ position, subaccountType: FAKE_PERPS_SUBACCOUNT }];
    this.o.push({ type: 'ticket-perps-position-result', id: m.id, positions, error: null });
    return true;
  }

  /** Refused before the side, as data-channel.ts `refusePerps`: a take or a Close `refused` with the word, a positions read its error. */
  private refuse(m: PerpsTicketRequest, word: string): void {
    if (m.type === 'ticket-perps-take') this.o.push({ type: 'ticket-perps-take-result', id: m.id, result: { kind: 'refused', reason: word } });
    else if (m.type === 'ticket-perps-close') this.o.push({ type: 'ticket-perps-close-result', id: m.id, result: { kind: 'refused', reason: word } });
    else this.o.push({ type: 'ticket-perps-position-result', id: m.id, positions: null, error: word });
  }
}
