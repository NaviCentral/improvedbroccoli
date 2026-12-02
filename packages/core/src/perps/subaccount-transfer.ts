/**
 * Cash moves between the perps primary (subaccount 0) and the app's numbered perps subaccount (decision 50, the owner's 118a; Kalshi's
 * `POST /portfolio/margin/subaccounts/transfer`, read 2026-12-01). Guarded: this is the only code that sends a perps cash move. It runs
 * only at the owner's command, an amount typed in the Account tab, never on its own; and a move in is capped so the subaccount's balance
 * stays at or under decision 30's $100. It follows the event side's transfer client (funding/transfer-client.ts), which has moved cash in
 * production, and shares none of its code.
 *
 * - **Refused locally, nothing sent** (the key not asked for): a synthetic run or another environment than production (`synthetic`); a
 *   direction that isn't `in` or `out`, or an amount that isn't a safe integer of cents from 1 to `MAX_MOVE_CENTS` (`bad-request`); no
 *   app subaccount, `subaccount()` not an integer from 1 to 63 (`no-subaccount`); no money key, or `transferAllowed()` not exactly `true`
 *   (`no-money-key`), asked when the move is asked for and again in its turn, right before signing. A clock, a signer or an ID maker that
 *   throws or gives something unusable is `not-sent`. The subaccount is read once, when the move is asked for, and kept.
 * - **A move in checks the cap first,** in its turn, with a fresh balance read (`readBalance`, within the timeout). A read that fails,
 *   times out or isn't readable, or that lists the subaccount twice, is `balance-unreadable`. While the subaccount's entry shows a
 *   position (`positionValue` not 0, or `initialMargin` or `maintenanceMargin` above it) the move is `position-open`: its equity may
 *   carry unrealized P&L, so a loss would let cash in past the cap. A negative `accountEquity` is `balance-unreadable`, since the cap's
 *   arithmetic can't trust it. Then the balance (Kalshi's `account_equity`), or the floor when that is larger, plus the amount must
 *   stay at or under `MAX_SUBACCOUNT_MICRO`, else `over-cap`. A move out needs no cap and reads nothing.
 * - **The floor** is the largest balance this process can vouch for, since a read may lag a move: after a move in ends `moved` or
 *   `unknown` it becomes the balance its cap was checked against plus its amount; after a move out ends `moved` it drops by the amount,
 *   not below 0. An `unknown` move out leaves it, since it may not have gone. It lives as long as the process.
 * - **A subaccount the list leaves out** counts as holding nothing while no move in has ended `moved` or `unknown` in this process: a new
 *   one may not be listed until it is funded, so the owner's first move in would otherwise never go (unverified either way in Kalshi's
 *   docs). After one has, it is `balance-unreadable`. The gateway also refuses every entry while the subaccount holds more than the cap
 *   (`over-margin-balance`).
 * - **Its own serial queue:** one move in flight at a time, in order, so a move in reads the balance only after the one before it ended
 *   (Kalshi's reads may still lag its writes).
 * - **The send:** `in` is `from_subaccount: 0, to_subaccount: n`, `out` the reverse, `amount_cents` in cents, and a new UUID
 *   `client_transfer_id` per move. Signed with the money key (`write::transfer`) and the core's signing clock, `redirect: 'error'`, a
 *   15 s timeout twice over (the fetch's signal and a timer of this module's own). A move is sent once and never resent.
 * - **Answers:** a `200` whose body is a JSON object is `moved` (Kalshi completes it at once). A refusal status (400, 401, 403, 404, 429)
 *   with a readable body and no unknown-outcome code is `refused`: a `403` `permission_denied` is `permission-denied` (Kalshi stops
 *   margin withdrawals from shortly before each settlement or funding run until it is processed, and a key's scope can refuse the same
 *   way); a 401 `unauthorized`, a 429
 *   `too_many_requests`; another, Kalshi's code when it is a plain word, else `other`. Anything else (a timeout, no answer, a refused
 *   redirect, a 5xx, a 408, a 409, another 2xx or 4xx, a body that can't be read, an unknown-outcome code) is `unknown`: there is no lookup,
 *   the owner reads the balance, and the move is never sent again.
 * - **Nothing throws** from `move`: every call resolves. A bad address throws at creation, as every sender's does.
 * - **Logging** is fixed phrases (prefix `perps transfer: `) with codes at most: never an amount, an ID, a subaccount or a balance.
 */
import { randomUUID } from 'node:crypto';
import { addressVerdict, authHeaders, REST_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import { PERPS_TRANSFER_MAX_CENTS, type Environment, type PerpsTransferResult } from '@improvedbroccoli/protocol';
import type { PerpBalance } from '../kalshi/margin-account';
import type { OrderFetch } from '../kalshi/orders';
import type { TradingKey } from '../trading-keys';

export type { PerpsTransferResult };
export type PerpsTransferDirection = 'in' | 'out';

export const DEFAULT_TIMEOUT_MS = 15_000;
/** One move at most: $100 in cents, the cap itself (the protocol's `PERPS_TRANSFER_MAX_CENTS`). */
export const MAX_MOVE_CENTS = PERPS_TRANSFER_MAX_CENTS;
/** Decision 30's $100, in $0.000001 units: the subaccount's balance after a move in stays at or under it. */
export const MAX_SUBACCOUNT_MICRO = 100_000_000;
/** One cent in $0.000001 units. */
export const MICRO_PER_CENT = 10_000;
/** The numbered perps subaccounts (Kalshi's numbering: 0 the primary, 1 to 63 numbered). */
export const MIN_APP_SUBACCOUNT = 1;
export const MAX_APP_SUBACCOUNT = 63;
export const TRANSFER_ROUTE = '/portfolio/margin/subaccounts/transfer';

export interface PerpsSubaccountTransferOptions {
  environment: Environment;
  /** A synthetic run sends nothing: every move is refused `synthetic`. */
  synthetic: boolean;
  /** Checked as the other senders check theirs (`addressVerdict`) in a production run; a bad one throws here. Taken without a trailing slash. */
  baseUrl: string;
  fetch: OrderFetch;
  /** The money key (`write::trade` + `write::transfer`), asked when a move is asked for and again right before signing. Undefined or a throw is no key. */
  moneyKey: () => TradingKey | undefined;
  /** Whether the money key may move cash: anything but exactly `true` (a throw included) is `no-money-key`. */
  transferAllowed: () => boolean;
  /** A fresh read of the perps balance, every subaccount (a move in's cap). */
  readBalance: () => Promise<PerpBalance>;
  /** The app's perps subaccount, 1 to 63; anything else is none. */
  subaccount: () => number | undefined;
  /** A new `client_transfer_id` per move. Default `crypto.randomUUID`. */
  newTransferId?: () => string;
  /** The signature's clock, in milliseconds: Kalshi's time by the measured offset in a real run. Default `Date.now`. */
  now?: () => number;
  /** Per-request (and per-balance-read) timeout. Default 15 s. */
  timeoutMs?: number;
  log: (line: string) => void;
}

export interface PerpsSubaccountTransfer {
  /** Queues one move (one in flight at a time, in order) and answers when it ends. Never rejects. */
  move(direction: PerpsTransferDirection, amountCents: number): Promise<PerpsTransferResult>;
}

/** A UUID, as `client_transfer_id` takes. */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PLAIN_WORD = /^[A-Za-z][A-Za-z_]{0,60}$/;
/** Codes that say the exchange may still have processed the request, at any status (as the transfer client's). A 408 says the same. */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(['context_canceled', 'deadline_exceeded', 'context_deadline_exceeded', 'service_unavailable', 'internal_server_error']);
/** The statuses that say a request stopped before anything moved. A 409 is not one: it would say a transfer with that ID exists. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 429]);

type Wire = { kind: 'answer'; status: number; body: string | undefined } | { kind: 'no-answer' } | { kind: 'redirect' } | { kind: 'not-sent' };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isAppSubaccount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_APP_SUBACCOUNT && v <= MAX_APP_SUBACCOUNT;

function parseJson(text: string | undefined): unknown {
  if (text === undefined || text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The `error` object of an error body (or the body itself, for one without). */
function errorBody(body: string | undefined): Record<string, unknown> {
  const parsed = parseJson(body);
  return isRecord(parsed) && isRecord(parsed.error) ? parsed.error : isRecord(parsed) ? parsed : {};
}

/** Kalshi's code, lower-cased, when it is a plain word (letters and underscores). Never its message or details. */
function kalshiCode(body: string | undefined): string | undefined {
  const code = errorBody(body).code;
  return typeof code === 'string' && PLAIN_WORD.test(code) ? code.toLowerCase() : undefined;
}

function outcomeUnknown(status: number, body: string | undefined): boolean {
  if (status === 408) return true;
  const code = kalshiCode(body);
  return code !== undefined && UNKNOWN_OUTCOME_CODES.has(code);
}

/** As the other clients do: Node's fetch rejects a refused redirect with a message or cause that mentions it. */
function isRedirectRefusal(err: unknown): boolean {
  const text = (e: unknown): string => (e instanceof Error ? e.message : '');
  return /redirect/i.test(text(err)) || /redirect/i.test(text((err as { cause?: unknown } | null)?.cause));
}

export function createPerpsSubaccountTransfer(o: PerpsSubaccountTransferOptions): PerpsSubaccountTransfer {
  const live = o.environment === 'production' && o.synthetic === false;
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  let basePath = '';
  if (live) {
    const verdict = addressVerdict(baseUrl, o.environment, REST_SCHEMES);
    if (verdict === 'unreadable') throw new Error(`a ${o.environment} perps transfer client was given an address it cannot read`);
    if (verdict === 'other-environment') throw new Error(`a ${o.environment} perps transfer client can't use a demo address`);
    if (verdict !== 'taken') throw new Error(`a ${o.environment} perps transfer client takes only an https address on Kalshi's ${o.environment} domain, or an http one on this PC for a test's fake`);
    // The signed path is the full URL path: the base URL's own path, then the route.
    basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  }
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = o.now ?? Date.now;
  const newTransferId = o.newTransferId ?? randomUUID;
  let tail: Promise<unknown> = Promise.resolve();
  /** The largest balance this process can vouch for the subaccount holding, in $0.000001 units (the header). */
  let floor = 0;
  /** Whether a move in has ended `moved` or `unknown` in this process: from then on an unlisted subaccount is unreadable. */
  let movedIn = false;

  const log = (text: string): void => {
    try {
      o.log(`perps transfer: ${text}`);
    } catch {
      // a line that can't be written is lost
    }
  };
  const refused = (reason: string): PerpsTransferResult => {
    log(`a move was refused locally (${reason})`);
    return { kind: 'refused', reason };
  };
  const unknown = (why: string): PerpsTransferResult => {
    log(`${why}; outcome unknown`);
    return { kind: 'unknown' };
  };

  /** The money key, when it may move cash now; undefined otherwise (a throw included). */
  const keyNow = (): TradingKey | undefined => {
    try {
      if ((o.transferAllowed() as unknown) !== true) return undefined;
      const k = o.moneyKey();
      return k !== undefined && k !== null && typeof k.keyId === 'string' && k.keyId !== '' && typeof k.signer?.sign === 'function' ? k : undefined;
    } catch {
      return undefined;
    }
  };

  /** Ends within `timeoutMs` even when the promise never settles (its late end is dropped). */
  const withTimeout = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
      p.then(
        (v) => (clearTimeout(timer), resolve(v)),
        (e: unknown) => (clearTimeout(timer), reject(e)),
      );
    });

  /** The subaccount's balance in $0.000001 units and whether it shows a position, or null when it can't be told. */
  const balanceOf = async (subaccount: number): Promise<{ equity: number; position: boolean } | null> => {
    let balance: unknown;
    try {
      balance = await withTimeout(Promise.resolve().then(() => o.readBalance()));
    } catch {
      return null;
    }
    const list = isRecord(balance) ? balance.subaccounts : undefined;
    if (!Array.isArray(list)) return null;
    const mine = (list as unknown[]).filter((s) => isRecord(s) && s.subaccount === subaccount);
    // Not listed: a new subaccount may be left out until it is funded, but not once a move in may have gone (the header).
    if (mine.length === 0) return movedIn ? null : { equity: 0, position: false };
    if (mine.length !== 1) return null;
    const entry = mine[0] as Record<string, unknown>;
    const equity = entry.accountEquity;
    if (typeof equity !== 'number' || !Number.isSafeInteger(equity)) return null;
    // Flat only with a value of exactly 0 and no margin held (the read gives both margins at 0 or above).
    const position = entry.positionValue !== 0 || entry.initialMargin !== 0 || entry.maintenanceMargin !== 0;
    return { equity, position };
  };

  /** One signed POST. A clock or signer that throws is `not-sent`: nothing went. */
  const send = async (key: TradingKey, body: unknown): Promise<Wire> => {
    let init: Parameters<OrderFetch>[1];
    try {
      const ts = now();
      if (typeof ts !== 'number' || !Number.isFinite(ts)) throw new Error('the clock is not a number');
      const text = JSON.stringify(body);
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'improvedbroccoli',
        'Content-Type': 'application/json',
        ...authHeaders(key.signer, key.keyId, 'POST', `${basePath}${TRANSFER_ROUTE}`, ts),
      };
      init = { method: 'POST', headers, body: text, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' };
    } catch {
      return { kind: 'not-sent' };
    }
    try {
      return await withTimeout(
        (async (): Promise<Wire> => {
          const res = await o.fetch(`${baseUrl}${TRANSFER_ROUTE}`, init);
          const answer = await res.text().catch(() => undefined);
          return { kind: 'answer', status: res.status, body: answer };
        })(),
      );
    } catch (err) {
      return isRedirectRefusal(err) ? { kind: 'redirect' } : { kind: 'no-answer' };
    }
  };

  /** The move's turn in the queue: a move in's checks, the send, then the floor. Never throws. */
  const runMove = async (direction: PerpsTransferDirection, amountCents: number, subaccount: number): Promise<PerpsTransferResult> => {
    const amountMicro = amountCents * MICRO_PER_CENT;
    let before = 0;
    if (direction === 'in') {
      const read = await balanceOf(subaccount);
      if (read === null) return refused('balance-unreadable');
      if (read.position) return refused('position-open');
      if (read.equity < 0) return refused('balance-unreadable');
      // A read may lag a move this process made: the floor holds what it can vouch for.
      before = Math.max(read.equity, floor);
      if (before + amountMicro > MAX_SUBACCOUNT_MICRO) return refused('over-cap');
    }
    const result = await sendMove(direction, amountCents, subaccount);
    if (direction === 'in' && (result.kind === 'moved' || result.kind === 'unknown')) {
      // `before` is at least the floor, so this never lowers it.
      floor = before + amountMicro;
      movedIn = true;
    } else if (direction === 'out' && result.kind === 'moved') {
      floor = Math.max(0, floor - amountMicro);
    }
    return result;
  };

  /** The send and its answer. Never throws. */
  const sendMove = async (direction: PerpsTransferDirection, amountCents: number, subaccount: number): Promise<PerpsTransferResult> => {
    let id: unknown;
    try {
      id = newTransferId();
    } catch {
      return refused('not-sent');
    }
    if (typeof id !== 'string' || !UUID.test(id)) return refused('not-sent');
    // Asked again right before signing: a key taken away while the move waited or read sends nothing.
    const key = keyNow();
    if (key === undefined) return refused('no-money-key');
    const wire = await send(key, {
      client_transfer_id: id,
      from_subaccount: direction === 'in' ? 0 : subaccount,
      to_subaccount: direction === 'in' ? subaccount : 0,
      amount_cents: amountCents,
    });
    if (wire.kind === 'not-sent') return refused('not-sent');
    if (wire.kind === 'redirect') return unknown('a redirect was refused');
    if (wire.kind === 'no-answer') return unknown('no answer');
    const { status, body } = wire;
    if (status === 200) {
      if (isRecord(parseJson(body))) {
        log('a move was made');
        return { kind: 'moved' };
      }
      return unknown('an answer 200 that could not be read');
    }
    if (status >= 400 && status < 500 && body === undefined) return unknown('a refusal whose body could not be read');
    if (REFUSAL_STATUSES.has(status) && !outcomeUnknown(status, body)) {
      const code = kalshiCode(body);
      const reason =
        status === 401 ? 'unauthorized' : status === 429 ? 'too_many_requests' : status === 403 && code === 'permission_denied' ? 'permission-denied' : (code ?? 'other');
      log(`a move was refused (${reason})`);
      return { kind: 'refused', reason };
    }
    return unknown(`answer ${status >= 100 && status < 600 ? String(status) : 'odd'}`);
  };

  const move = (direction: PerpsTransferDirection, amountCents: number): Promise<PerpsTransferResult> => {
    try {
      // Checked before queueing: nothing is read or sent.
      if (!live) return Promise.resolve(refused('synthetic'));
      if ((direction !== 'in' && direction !== 'out') || typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > MAX_MOVE_CENTS) {
        return Promise.resolve(refused('bad-request'));
      }
      let subaccount: unknown;
      try {
        subaccount = o.subaccount();
      } catch {
        subaccount = undefined;
      }
      if (!isAppSubaccount(subaccount)) return Promise.resolve(refused('no-subaccount'));
      if (keyNow() === undefined) return Promise.resolve(refused('no-money-key'));
      const account = subaccount;
      const result = tail
        .then(() => runMove(direction, amountCents, account))
        .catch(() => unknown('a move ended unexpectedly'));
      tail = result;
      return result;
    } catch {
      return Promise.resolve(refused('not-sent'));
    }
  };

  return { move };
}
