/**
 * Kalshi's intra-account transfer calls (shard funding, Kenning's decision 42; Kalshi's docs read 2026-11-23): the move itself, a transfer's status and a
 * lookup by `client_transfer_id`. Guarded: this is the only code that sends a transfer. Nothing here decides whether cash may move (the mover
 * does: the limits, the stops, the journal); this client refuses what it can't or mustn't send and tells apart what Kalshi did from what it
 * may have done.
 *
 * - **Its own queue.** Moves go one at a time through a small serial queue of this module's own, apart from the order client's priority writer:
 *   a move never delays a kill-switch cancel, and a writer's 429 backoff never delays a move. Reads (`status`, `findByClientId`) don't wait in it.
 * - **The money key signs the move** (`write::trade` + `write::transfer`), taken from `moneyKey()` at send time, inside the queue's turn, right
 *   after `mayStillSend` is asked. The read key signs the reads (a trade-only key can't read). Signed with the core's signing clock (`now`: Kalshi's
 *   time by the measured offset), `redirect: 'error'`, a 15 s timeout, the address rule of every sender (`addressVerdict`).
 * - **A move is never resent.** `move` answers `accepted` (Kalshi gave a `transfer_id`), `refused` (Kalshi's answer, or a local refusal, proves
 *   nothing was created) or `unknown` (a timeout, no answer, a refused redirect, a 5xx, a 408, an unknown-outcome code, a 409, a body that can't
 *   be read, a 4xx whose body can't be read, any status not listed as a refusal): the caller looks the transfer up by its `client_transfer_id` (`findByClientId`) and never sends
 *   it again. A 409 is `unknown`, not a refusal: it says a transfer with that ID already exists (the 409's body carries no `transfer_id`).
 * - **Before anything is sent** a move is refused locally (`status` 0, nothing sent, the key not asked for): a source or destination that isn't
 *   0, 2 or 3 or that are equal, an amount that isn't a positive safe integer of centicents or is over `MOVE_MAX_CENTICENTS` (the per-move cap, the
 *   last guard if a caller's own check fails), an ID that isn't plain or was already sent by this process, a synthetic client. The fields are read
 *   once and kept (a caller changing its object afterwards changes nothing). At send time: `mayStillSend` that doesn't answer exactly `true`
 *   (false, anything else, a throw) is `withdrawn`; a missing money key is `no-money-key`; a clock that isn't a finite number, a clock or signer
 *   that throws, or a client stopped, is `not-sent`.
 * - **Units.** Out: centicents ($0.0001), a safe integer, as Kalshi's request takes. In: Kalshi's reads give `amount` as a dollar string, parsed
 *   exactly to micro-dollars ($0.000001, money.ts `parseMoney`); one that isn't exact, or is negative, makes the item unreadable, never zero.
 * - **Time.** Every request has its limit (15 s by default) twice over: the fetch's `signal` and a timer of this module's own (a fetch that ignores
 *   its signal still ends, as `unknown` for a move and a failed read for a read), so the queue always moves on.
 * - **Reads.** `status(transferId)`: one `GET .../{transfer_id}`. Kalshi's states are `pending`, `complete` and, from 2026-12-03, `failed`: refused
 *   after it was requested, its amount back on the source shard and never on the destination (decision 28; Kalshi's API reference, read
 *   2026-11-30). Any other state makes the item unreadable. A 404 is `not-found`,
 *   which for an ID Kalshi just returned is NOT "gone": the caller reads again (reads may lag). `findByClientId`: the transfer list (the list has
 *   no filters), up to 5 pages of 500, matched on `client_transfer_id`; only an empty cursor ends the list (an empty page with a cursor
 *   goes on); not seeing it proves nothing unless the whole list was read and every item parsed (`complete`). One attempt each: the caller polls.
 * - **Logging** is fixed phrases: the call, the outcome and, for a refusal, Kalshi's code when it is a plain lowercase word. Never an amount, a
 *   transfer ID, a client transfer ID, a shard, Kalshi's message or details, a key ID or a header.
 */
import { addressVerdict, authHeaders, REST_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import type { Environment } from '@improvedbroccoli/protocol';
import type { OrderFetch } from '../kalshi/orders';
import { Priority, type TokenBucket } from '../kalshi/rate-limiter';
import { parseMoney } from '../money';
import type { TradingKey } from '../trading-keys';
import { CENTICENT_MICRO, FUNDED_SHARDS, MOVE_MAX_CENTICENTS } from './limits';

/** The exchange shards a move may name: limits.ts's `FUNDED_SHARDS` (any of 0, 2 and 3; shard 1 is combos and never a source or destination). */
export const MOVABLE_SHARDS: readonly number[] = FUNDED_SHARDS;
/** One centicent ($0.0001) is this many micro-dollars ($0.000001): limits.ts's `CENTICENT_MICRO`. */
export const MICRO_PER_CENTICENT = CENTICENT_MICRO;
export const DEFAULT_TIMEOUT_MS = 15_000;
/** The transfer list is read this many pages of `LIST_PAGE_SIZE` at most for a lookup (its order is unverified). */
export const MAX_LIST_PAGES = 5;
export const LIST_PAGE_SIZE = 500;
/** Kalshi's transfer routes' default cost, for the read limiter (unverified). */
const READ_COST = 10;

/** Why a move was refused without any request. */
export type LocalMoveRefusal = 'bad-request' | 'synthetic' | 'withdrawn' | 'no-money-key' | 'not-sent';

export interface MoveRequest {
  /** The source shard: 0, 2 or 3. */
  from: number;
  /** The destination shard: 0, 2 or 3, and not `from`. */
  to: number;
  /** Centicents ($0.0001): a positive safe integer. */
  amountCenticents: number;
  /** A fresh ID of this move, kept by the caller before the request goes (the journal): 1 to 64 letters, digits, `_` and `-`, starting with a letter or digit (a UUID). */
  clientTransferId: string;
  /** Asked right before the request is signed and sent, after the queue wait. Anything but exactly `true` (false, a throw) withdraws the move: nothing is sent. */
  mayStillSend: () => boolean;
}

export type MoveOutcome =
  /** Kalshi answered 2xx with a `transfer_id`: the transfer exists and is processed asynchronously (read its status). */
  | { kind: 'accepted'; transferId: string }
  /**
   * Nothing was created. `status` 0 and a local code: nothing was sent. Otherwise Kalshi refused it: its status (400, 401, 403, 404 or 429) and its code
   * when that is a plain lowercase word (`insufficient_scope`, `invalid_parameters`), else 'other' ('unauthorized' for a 401, 'too_many_requests' for a 429).
   */
  | { kind: 'refused'; status: number; code: string }
  /** It may or may not have landed. Never resend: look it up by `clientTransferId`. */
  | { kind: 'unknown' };

/** A transfer as Kalshi's reads give it. */
export interface TransferRecord {
  transferId: string;
  /** Omitted by Kalshi when the transfer was made without one. */
  clientTransferId?: string;
  sourceShard: number;
  destinationShard: number;
  /** $0.000001 units (Kalshi's dollar string, parsed exactly). */
  amountMicro: number;
  /** `failed`: Kalshi refused it after it was requested; nothing reached the destination (decision 28). */
  status: 'pending' | 'complete' | 'failed';
  /** `created_ts`, Unix (its unit isn't stated; read as given), when Kalshi gives a safe integer. */
  createdTs?: number;
}

export type TransferStatusRead =
  | { kind: 'pending'; transfer: TransferRecord }
  | { kind: 'complete'; transfer: TransferRecord }
  /** Kalshi refused it after it was requested: its amount is back on the source shard, and it never reaches the destination (decision 28). */
  | { kind: 'failed'; transfer: TransferRecord }
  /** A 404. For an ID Kalshi just returned this is not "gone": read again (reads may lag), then treat it as unknown. */
  | { kind: 'not-found' }
  /** No usable answer: `code` is a fixed word or Kalshi's plain-word code ('no-answer', 'redirect', 'unreadable', 'no-read-key', 'synthetic', 'bad-request', 'too_many_requests', ...). */
  | { kind: 'failed-read'; code: string };

export type FindOutcome =
  | { kind: 'found'; transfer: TransferRecord }
  /** Not in a complete read at that time. `complete` is true only when the whole list was read and every item parsed: only then does it say there was no such transfer when it was read (a transfer made later, or one Kalshi's reads hadn't shown yet, is not excluded). */
  | { kind: 'not-found'; complete: boolean }
  | { kind: 'failed-read'; code: string };

export interface TransferClient {
  /** Queues one move (one in flight at a time, in order) and answers when it ends. Never rejects. */
  move(r: MoveRequest): Promise<MoveOutcome>;
  /** `GET /portfolio/intra_exchange_instance_transfers/{transfer_id}` with the read key. Never rejects. */
  status(transferId: string): Promise<TransferStatusRead>;
  /** Looks for a transfer by `client_transfer_id` in the transfer list (read key, up to `MAX_LIST_PAGES` pages). Never rejects. */
  findByClientId(clientTransferId: string): Promise<FindOutcome>;
  /** Withdraws every move still waiting in the queue (each answers `not-sent`, nothing sent) and refuses later ones; a move already sent runs to its end. */
  stop(): void;
}

export interface TransferClientOptions {
  environment: Environment;
  /** A synthetic run sends nothing: every call is refused or fails `synthetic`. */
  synthetic: boolean;
  /** Checked as the other senders check theirs (`addressVerdict`); a bad one throws here. Taken without a trailing slash. */
  baseUrl: string;
  fetch: OrderFetch;
  /** The money key (`write::trade` + `write::transfer`), asked at send time; undefined (or a throw) is no key. */
  moneyKey: () => TradingKey | undefined;
  /** The read key, asked at each read. */
  readKey: () => TradingKey | undefined;
  /** Optional: reads wait here (interactive) before each request. */
  readLimiter?: TokenBucket;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** The signature's clock, in milliseconds: Kalshi's time by the measured offset in a real run. Default `Date.now`. */
  now?: () => number;
  log: (line: string) => void;
}

const CLIENT_TRANSFER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A Kalshi-issued ID: 1 to 200 characters with no control character, never `.` or `..`. */
const KALSHI_ID = /^(?!\.{1,2}$)[^\p{Cc}]{1,200}$/u;
/** Codes (Kalshi's order_errors page) that say the exchange may still have processed the request, at any status. A 408 says the same. */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(['context_canceled', 'deadline_exceeded', 'context_deadline_exceeded', 'service_unavailable', 'internal_server_error']);
/** The statuses that say a request stopped before anything was created. A 409 is not one: it means the transfer exists. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 429]);

function checkAddress(baseUrl: string, environment: Environment): void {
  const verdict = addressVerdict(baseUrl, environment, REST_SCHEMES);
  if (verdict === 'taken') return;
  if (verdict === 'unreadable') throw new Error(`a ${environment} transfer client was given an address it cannot read`);
  if (verdict === 'other-environment') throw new Error(`a ${environment} transfer client can't use a demo address`);
  throw new Error(`a ${environment} transfer client takes only an https address on Kalshi's ${environment} domain, or an http one on this PC for a test's fake`);
}

/** As the other clients do: Node's fetch rejects a refused redirect with a message or cause that mentions it. */
function isRedirectRefusal(err: unknown): boolean {
  const text = (e: unknown): string => (e instanceof Error ? e.message : '');
  return /redirect/i.test(text(err)) || /redirect/i.test(text((err as { cause?: unknown } | null)?.cause));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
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

/** Kalshi's own error code when it is a plain lowercase word; `insufficient_scope:_write::trade_required` and its kind are read as `insufficient_scope`. Never its message. */
function kalshiCode(body: string | undefined): string | undefined {
  const code = errorBody(body).code;
  if (typeof code !== 'string') return undefined;
  if (/^insufficient_scope\b/.test(code)) return 'insufficient_scope';
  return /^[a-z][a-z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/** A 4xx or 5xx that says the exchange may still have processed the request: a 408, or a code of `UNKNOWN_OUTCOME_CODES`. */
function outcomeUnknown(status: number, body: string | undefined): boolean {
  if (status < 400) return false;
  if (status === 408) return true;
  const code = errorBody(body).code;
  return typeof code === 'string' && UNKNOWN_OUTCOME_CODES.has(code);
}

/** Kalshi's dollar string as micro-dollars: exact and not negative, else null (never a guess). */
function dollarsToMicro(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  try {
    const micro = parseMoney(v);
    return micro >= 0 ? micro : null;
  } catch {
    return null;
  }
}

const isShard = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 100;

/** One transfer of a read. Null when it doesn't parse: the caller counts those, they are never dropped silently. */
export function parseTransfer(v: unknown): TransferRecord | null {
  if (!isRecord(v)) return null;
  const { transfer_id, client_transfer_id, source_exchange_shard, destination_exchange_shard, status, created_ts } = v;
  if (typeof transfer_id !== 'string' || !KALSHI_ID.test(transfer_id)) return null;
  if (client_transfer_id !== undefined && client_transfer_id !== null && typeof client_transfer_id !== 'string') return null;
  if (!isShard(source_exchange_shard) || !isShard(destination_exchange_shard)) return null;
  if (status !== 'pending' && status !== 'complete' && status !== 'failed') return null;
  const amountMicro = dollarsToMicro(v.amount);
  if (amountMicro === null) return null;
  const t: TransferRecord = { transferId: transfer_id, sourceShard: source_exchange_shard, destinationShard: destination_exchange_shard, amountMicro, status };
  if (typeof client_transfer_id === 'string' && client_transfer_id !== '') t.clientTransferId = client_transfer_id;
  if (typeof created_ts === 'number' && Number.isSafeInteger(created_ts) && created_ts >= 0) t.createdTs = created_ts;
  return t;
}

/** What one request came to. */
type Wire = { kind: 'answer'; status: number; body: string | undefined } | { kind: 'no-answer' } | { kind: 'redirect' } | { kind: 'local'; code: LocalMoveRefusal };

export function createTransferClient(o: TransferClientOptions): TransferClient {
  if (o?.environment !== 'production') throw new Error('the transfer client needs its environment: production');
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  checkAddress(baseUrl, o.environment);
  // The signed path is the full URL path without the query: the base URL's own path, then the route.
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = o.now ?? Date.now;
  let stopped = false;
  let tail: Promise<unknown> = Promise.resolve();
  /** The client transfer IDs this process has sent (or is sending): an ID is used once. */
  const sentIds = new Set<string>();

  const log = (text: string): void => {
    try {
      o.log(`funding transfer: ${text}`);
    } catch {
      // a line that can't be written is lost
    }
  };
  const keyOf = (ask: () => TradingKey | undefined): TradingKey | undefined => {
    try {
      const k = ask();
      return k !== undefined && k !== null && typeof k.keyId === 'string' && typeof k.signer?.sign === 'function' ? k : undefined;
    } catch {
      return undefined;
    }
  };

  /** The call ends within `timeoutMs` even when the fetch ignores its signal and never settles (its late end is dropped). */
  const withTimeout = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
      p.then(
        (v) => (clearTimeout(timer), resolve(v)),
        (e: unknown) => (clearTimeout(timer), reject(e)),
      );
    });

  /** One signed request. A key that is gone or a signer or clock that throws is a local refusal: nothing was sent. */
  const send = async (method: 'GET' | 'POST', route: string, key: TradingKey, body?: unknown): Promise<Wire> => {
    let url: string;
    let init: Parameters<OrderFetch>[1];
    try {
      const ts = now();
      if (typeof ts !== 'number' || !Number.isFinite(ts)) throw new Error('the clock is not a number');
      const text = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'improvedbroccoli',
        ...(text === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...authHeaders(key.signer, key.keyId, method, `${basePath}${route.split('?')[0]}`, ts),
      };
      init = { method, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' };
      if (text !== undefined) init.body = text;
      url = `${baseUrl}${route}`;
    } catch {
      return { kind: 'local', code: 'not-sent' };
    }
    try {
      return await withTimeout(
        (async (): Promise<Wire> => {
          const res = await o.fetch(url, init);
          const answer = await res.text().catch(() => undefined);
          return { kind: 'answer', status: res.status, body: answer };
        })(),
      );
    } catch (err) {
      return isRedirectRefusal(err) ? { kind: 'redirect' } : { kind: 'no-answer' };
    }
  };

  const refusedLocally = (code: LocalMoveRefusal): MoveOutcome => {
    log(`a move was refused locally (${code})`);
    return { kind: 'refused', status: 0, code };
  };

  /** The move's turn in the queue. Never throws. */
  const runMove = async (r: MoveRequest): Promise<MoveOutcome> => {
    if (stopped) return refusedLocally('not-sent');
    let key: TradingKey | undefined;
    try {
      let may = false;
      try {
        may = r.mayStillSend() === true;
      } catch {
        may = false;
      }
      if (!may) return refusedLocally('withdrawn');
      key = keyOf(o.moneyKey);
    } catch {
      return refusedLocally('not-sent');
    }
    if (key === undefined) return refusedLocally('no-money-key');
    if (sentIds.has(r.clientTransferId)) return refusedLocally('bad-request'); // another queued move with the same ID went first
    sentIds.add(r.clientTransferId);
    const wire = await send('POST', '/portfolio/intra_exchange_instance_transfer', key, {
      source: 'event_contract',
      destination: 'event_contract',
      source_exchange_shard: r.from,
      destination_exchange_shard: r.to,
      amount: r.amountCenticents,
      client_transfer_id: r.clientTransferId,
    });
    if (wire.kind === 'local') return refusedLocally(wire.code);
    if (wire.kind === 'redirect') {
      log('a redirect was refused; outcome unknown');
      return { kind: 'unknown' };
    }
    if (wire.kind === 'no-answer') {
      log('no answer; outcome unknown');
      return { kind: 'unknown' };
    }
    const { status, body } = wire;
    if (status >= 400 && status < 500 && body === undefined) {
      log('a refusal whose body could not be read; outcome unknown');
      return { kind: 'unknown' };
    }
    if (status >= 200 && status < 300) {
      const parsed = parseJson(body);
      const id = isRecord(parsed) ? parsed.transfer_id : undefined;
      if (typeof id === 'string' && KALSHI_ID.test(id)) {
        log('a move was accepted');
        return { kind: 'accepted', transferId: id };
      }
      log('answer without a usable transfer; outcome unknown');
      return { kind: 'unknown' };
    }
    if (REFUSAL_STATUSES.has(status) && !outcomeUnknown(status, body)) {
      const code = status === 401 ? 'unauthorized' : status === 429 ? 'too_many_requests' : (kalshiCode(body) ?? 'other');
      log(`a move was refused (${code})`);
      return { kind: 'refused', status, code };
    }
    log(`answer ${status >= 100 && status < 600 ? String(status) : 'odd'}; outcome unknown`);
    return { kind: 'unknown' };
  };

  const move = (r: MoveRequest): Promise<MoveOutcome> => {
    // Checked before queueing: nothing is sent and the key isn't asked for.
    if (o.synthetic) return Promise.resolve(refusedLocally('synthetic'));
    if (!isRecord(r)) return Promise.resolve(refusedLocally('bad-request'));
    // Each field is read once, and what is validated is what is sent (a getter or a later change can't swap it).
    const { from, to, amountCenticents, clientTransferId, mayStillSend } = r as unknown as MoveRequest;
    const okShard = (s: unknown): boolean => typeof s === 'number' && MOVABLE_SHARDS.includes(s);
    if (
      !okShard(from) ||
      !okShard(to) ||
      from === to ||
      typeof amountCenticents !== 'number' ||
      !Number.isSafeInteger(amountCenticents) ||
      amountCenticents <= 0 ||
      amountCenticents > MOVE_MAX_CENTICENTS ||
      typeof clientTransferId !== 'string' ||
      !CLIENT_TRANSFER_ID.test(clientTransferId) ||
      sentIds.has(clientTransferId) ||
      typeof mayStillSend !== 'function'
    ) {
      return Promise.resolve(refusedLocally('bad-request'));
    }
    const snap: MoveRequest = { from, to, amountCenticents, clientTransferId, mayStillSend: () => mayStillSend.call(r) };
    const result = tail
      .then(() => runMove(snap))
      .catch((): MoveOutcome => {
        log('a move ended unexpectedly; outcome unknown');
        return { kind: 'unknown' };
      });
    tail = result;
    return result;
  };

  /** A read's answer: the body when it is a 2xx, else what the caller reports. */
  const read = async (route: string): Promise<{ kind: 'ok'; body: unknown } | { kind: 'not-found' } | { kind: 'failed-read'; code: string }> => {
    if (o.synthetic) return { kind: 'failed-read', code: 'synthetic' };
    const key = keyOf(o.readKey);
    if (key === undefined) return { kind: 'failed-read', code: 'no-read-key' };
    try {
      await o.readLimiter?.acquire(READ_COST, Priority.Interactive);
    } catch {
      return { kind: 'failed-read', code: 'not-sent' };
    }
    const wire = await send('GET', route, key);
    if (wire.kind === 'local') return { kind: 'failed-read', code: wire.code };
    if (wire.kind === 'redirect') return { kind: 'failed-read', code: 'redirect' };
    if (wire.kind === 'no-answer') return { kind: 'failed-read', code: 'no-answer' };
    if (wire.status >= 200 && wire.status < 300) {
      const parsed = parseJson(wire.body);
      return parsed === undefined ? { kind: 'failed-read', code: 'unreadable' } : { kind: 'ok', body: parsed };
    }
    if (wire.status === 404) return { kind: 'not-found' };
    const code = wire.status === 401 ? 'unauthorized' : wire.status === 429 ? 'too_many_requests' : wire.status >= 500 ? 'server_error' : (kalshiCode(wire.body) ?? 'other');
    return { kind: 'failed-read', code };
  };

  const status = async (transferId: string): Promise<TransferStatusRead> => {
    try {
      if (typeof transferId !== 'string' || !KALSHI_ID.test(transferId)) return { kind: 'failed-read', code: 'bad-request' };
      const got = await read(`/portfolio/intra_exchange_instance_transfers/${encodeURIComponent(transferId)}`);
      if (got.kind !== 'ok') {
        if (got.kind === 'failed-read') log(`a status read failed (${got.code})`);
        return got;
      }
      const t = parseTransfer(isRecord(got.body) ? got.body.transfer : undefined);
      // An answer about another transfer, or one that can't be read, is not an answer.
      if (t === null || t.transferId !== transferId) {
        log('a status read was unreadable');
        return { kind: 'failed-read', code: 'unreadable' };
      }
      return { kind: t.status, transfer: t };
    } catch {
      return { kind: 'failed-read', code: 'not-sent' };
    }
  };

  const findByClientId = async (clientTransferId: string): Promise<FindOutcome> => {
    try {
      if (typeof clientTransferId !== 'string' || !CLIENT_TRANSFER_ID.test(clientTransferId)) return { kind: 'failed-read', code: 'bad-request' };
      let cursor = '';
      let skipped = 0;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const q = `limit=${LIST_PAGE_SIZE}${cursor === '' ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
        const got = await read(`/portfolio/intra_exchange_instance_transfers?${q}`);
        if (got.kind === 'not-found') return { kind: 'failed-read', code: 'not_found' }; // the list itself can't be missing
        if (got.kind === 'failed-read') {
          log(`a lookup failed (${got.code})`);
          return got;
        }
        const items = isRecord(got.body) ? got.body.transfers : undefined;
        if (!Array.isArray(items)) {
          log('a lookup was unreadable');
          return { kind: 'failed-read', code: 'unreadable' };
        }
        for (const item of items as unknown[]) {
          if (!isRecord(item) || item.client_transfer_id !== clientTransferId) {
            if (parseTransfer(item) === null) skipped += 1;
            continue;
          }
          const t = parseTransfer(item);
          if (t === null) {
            log('a lookup found an item it could not read');
            return { kind: 'failed-read', code: 'unreadable' };
          }
          return { kind: 'found', transfer: t };
        }
        const next = isRecord(got.body) && typeof got.body.cursor === 'string' ? got.body.cursor : '';
        if (next === '') return { kind: 'not-found', complete: skipped === 0 }; // an empty page with a cursor goes on (within the page cap)
        if (next === cursor) return { kind: 'not-found', complete: false }; // a cursor that doesn't advance
        cursor = next;
      }
      return { kind: 'not-found', complete: false }; // more pages than are read
    } catch {
      return { kind: 'failed-read', code: 'not-sent' };
    }
  };

  return {
    move,
    status,
    findByClientId,
    stop: () => {
      stopped = true;
    },
  };
}
