/**
 * The simulated Kalshi's intra-account transfers and per-shard cash (shard funding, Kenning's decision 42; Kalshi's docs read 2026-11-23). Not Kalshi data:
 * an invented account for the funding code's tests (unit and replay), served through `SyntheticKalshi`'s HTTP face when it is built with
 * `transfers`. Without that option none of this exists and the face answers as before (the transfer list is an empty page).
 *
 * What it serves, as the docs describe the real calls:
 * - `POST /portfolio/intra_exchange_instance_transfer`: a signed request whose key has `write::transfer` (or the parent `write`), else 403
 *   `insufficient_scope`. `amount` is an integer in CENTICENTS ($0.0001); `source` and `destination` are `event_contract` or `margined`; the shards
 *   are integers 0 to 100 (default 0); `client_transfer_id` is idempotent per source instance and shard, primary account only: a repeat is a 409
 *   with NO `transfer_id`. The answer is 200 `{ transfer_id }`; the transfer is `pending` for `delayMs` and then `complete`, or `failed` when
 *   `failNext` marked it (Kalshi's state from 2026-12-03, decision 28): a failed transfer moves no cash, and its amount is free on the source again.
 *   Every error of these routes is Kalshi's nested shape, `{ error: { code, message } }`.
 * - `GET .../intra_exchange_instance_transfers/{id}` and the list (`limit` 1 to 500, `cursor`; read scope): real items with `amount` as a dollar
 *   string, `status`, `created_ts` in Unix seconds. The list is newest first (the real order is unverified). A transfer is invisible to both for
 *   `readLagMs` after it is made, so a just-returned ID can read 404.
 * - `GET /portfolio/balance`: per shard with `exchange_index` (the primary account's cash on that shard), else the total; `balance_breakdown` items
 *   are `{ exchange_index, balance }` with `balance` a dollar string. A completed move changes the cash on both shards, at completion.
 * - `GET /exchange/status` (public): the transfer flags, `intra_exchange_transfers_active` at the top and for each shard 0 to 3.
 *
 * Invented here, not from Kalshi's docs (the real words are unverified): a move the source shard's free cash can't cover is a 400
 * `insufficient_balance`, a repeated `client_transfer_id` is a 409 `conflict`, and equal shards (which Kalshi would treat as a subaccount transfer)
 * are a 400 `invalid_parameters`; the transfer debits the source (and credits the destination) at completion, not at once, and a move is held against the
 * source's cash from the start (the real timing is unverified); a key with only the write scopes (no `read`) can't read the transfers or the balance
 * (403 `insufficient_scope`: the money key is not a read key). A pause (a false flag) does not refuse a move here: the mover reads the flags first.
 *
 * Fault injection for the POST, first in first out, one per request that passes the checks: an answer of a given status that created nothing
 * (or, with `lands`, created the transfer and then answered so: a lost answer), or `drop`, the fetch rejecting with no answer (with `lands`, after
 * the transfer was made).
 */
import { formatDecimal } from '../money';

/** The key the HTTP face verified (its scopes decide). */
export interface TransferCaller {
  scopes: readonly string[];
}

export interface SyntheticTransferOptions {
  /** Cash per shard in $0.000001 units. Default: $100 on shard 0, nothing on 1, 2 and 3. */
  cash?: Record<number, number>;
  /** How long a transfer stays `pending`, in ms. Default 0 (complete at once). */
  delayMs?: number;
  /** How long after it is made a transfer stays invisible to reads, in ms. Default 0. */
  readLagMs?: number;
  /** The clock for all of the above, in ms. Default `Date.now`. */
  nowMs?: () => number;
}

export type TransferFault =
  | { status: number; code?: string; lands?: boolean }
  | { drop: true; lands?: boolean };

export interface SimTransfer {
  transferId: string;
  clientTransferId?: string;
  source: string;
  destination: string;
  sourceShard: number;
  destinationShard: number;
  amountCenticents: number;
  createdMs: number;
  /** Ends `failed` instead of `complete` (`failNext`). */
  fails?: boolean;
}

type Reply = { status: number; body: unknown };
export type PostReply = Reply & { drop?: boolean };

const SHARDS = [0, 1, 2, 3];
const INSTANCES = new Set(['event_contract', 'margined']);

const fail = (status: number, code: string, message: string): Reply => ({ status, body: { error: { code, message: `synthetic: ${message}` } } });

/** A dollar string as Kalshi writes one: 4 decimals, 6 when the amount needs them. */
const dollars = (micro: number): string => {
  const text = formatDecimal(micro, 6);
  return text.endsWith('00') ? text.slice(0, -2) : text;
};

export class SyntheticTransfers {
  delayMs: number;
  readLagMs: number;
  private readonly base = new Map<number, number>();
  private readonly nowMs: () => number;
  private readonly made: SimTransfer[] = [];
  private readonly flags = new Map<number | 'top', boolean>();
  private readonly faults: TransferFault[] = [];
  private failing = 0;
  /** How many transfer POSTs passed the auth and field checks (each one is a request Kalshi would have acted on). */
  accepted = 0;

  constructor(o: SyntheticTransferOptions = {}) {
    this.delayMs = o.delayMs ?? 0;
    this.readLagMs = o.readLagMs ?? 0;
    this.nowMs = o.nowMs ?? Date.now;
    for (const s of SHARDS) this.base.set(s, 0);
    this.base.set(0, 100_000_000);
    for (const [s, v] of Object.entries(o.cash ?? {})) this.base.set(Number(s), v);
  }

  /** Sets a shard's starting cash ($0.000001 units); completed moves count on top of it. */
  setCash(shard: number, micro: number): void {
    this.base.set(shard, micro);
  }

  /** `intra_exchange_transfers_active` for one shard, or, with no shard, the top-level flag. All true by default. */
  setTransfersActive(shard: number | undefined, active: boolean): void {
    this.flags.set(shard ?? 'top', active);
  }

  /** Queues a fault for the next transfer POST that passes the checks. */
  injectFault(f: TransferFault): void {
    this.faults.push(f);
  }

  /** The next `count` transfers made end `failed` instead of `complete`, after their pending time. */
  failNext(count = 1): void {
    this.failing += count;
  }

  /** Every transfer made, oldest first (a copy). */
  list(): SimTransfer[] {
    return this.made.map((t) => ({ ...t }));
  }

  statusOf(t: SimTransfer): 'pending' | 'complete' | 'failed' {
    if (this.nowMs() < t.createdMs + this.delayMs) return 'pending';
    return t.fails === true ? 'failed' : 'complete';
  }

  /** A shard's cash now: its starting cash and every COMPLETED move in or out ($0.000001 units). */
  cash(shard: number): number {
    let micro = this.base.get(shard) ?? 0;
    for (const t of this.made) {
      if (this.statusOf(t) !== 'complete') continue;
      if (t.destinationShard === shard) micro += t.amountCenticents * 100;
      if (t.sourceShard === shard) micro -= t.amountCenticents * 100;
    }
    return micro;
  }

  private pendingOut(shard: number): number {
    return this.made.filter((t) => t.sourceShard === shard && this.statusOf(t) === 'pending').reduce((sum, t) => sum + t.amountCenticents * 100, 0);
  }

  private flag(key: number | 'top'): boolean {
    return this.flags.get(key) ?? true;
  }

  private visible(t: SimTransfer): boolean {
    return this.nowMs() >= t.createdMs + this.readLagMs;
  }

  private item(t: SimTransfer): Record<string, unknown> {
    return {
      transfer_id: t.transferId,
      ...(t.clientTransferId === undefined ? {} : { client_transfer_id: t.clientTransferId }),
      source: t.source,
      destination: t.destination,
      source_exchange_shard: t.sourceShard,
      destination_exchange_shard: t.destinationShard,
      amount: formatDecimal(t.amountCenticents, 4),
      status: this.statusOf(t),
      created_ts: Math.floor(t.createdMs / 1000),
    };
  }

  /** `POST /portfolio/intra_exchange_instance_transfer`. `caller` is null for a request that isn't signed with a registered key. */
  post(caller: TransferCaller | null, bodyText: string | undefined): PostReply {
    if (!caller) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
    if (!caller.scopes.includes('write::transfer') && !caller.scopes.includes('write')) return fail(403, 'insufficient_scope', 'write::transfer required');
    let body: unknown;
    try {
      body = bodyText === undefined ? undefined : (JSON.parse(bodyText) as unknown);
    } catch {
      return fail(400, 'invalid_parameters', 'the body is not JSON');
    }
    const b = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
    if (!b) return fail(400, 'invalid_parameters', 'the body is not an object');
    const { source, destination, amount, client_transfer_id } = b;
    const shard = (v: unknown): number | null => (v === undefined ? 0 : typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null);
    const sourceShard = shard(b.source_exchange_shard);
    const destinationShard = shard(b.destination_exchange_shard);
    const subaccount = (v: unknown): boolean => v === undefined || v === 0;
    if (typeof source !== 'string' || !INSTANCES.has(source) || typeof destination !== 'string' || !INSTANCES.has(destination)) return fail(400, 'invalid_parameters', 'source and destination are event_contract or margined');
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return fail(400, 'invalid_parameters', 'amount is a positive integer in centicents');
    if (sourceShard === null || destinationShard === null) return fail(400, 'invalid_parameters', 'a shard is an integer 0 to 100');
    if (client_transfer_id !== undefined && typeof client_transfer_id !== 'string') return fail(400, 'invalid_parameters', 'client_transfer_id is a string');
    if (client_transfer_id !== undefined && (!subaccount(b.source_subaccount) || !subaccount(b.destination_subaccount))) return fail(400, 'invalid_parameters', 'client_transfer_id is for the primary account only');
    if (sourceShard === destinationShard) return fail(400, 'invalid_parameters', 'equal shards would be a subaccount transfer, which this fake does not have');
    // Idempotency is per source instance and shard.
    if (client_transfer_id !== undefined && this.made.some((t) => t.clientTransferId === client_transfer_id && t.source === source && t.sourceShard === sourceShard)) {
      return fail(409, 'conflict', 'a transfer with this client_transfer_id was already accepted'); // no transfer_id, as Kalshi's
    }
    this.accepted += 1;
    const fault = this.faults.shift();
    if (fault && !('drop' in fault) && !fault.lands) return fail(fault.status, fault.code ?? (fault.status === 429 ? 'too_many_requests' : 'internal_server_error'), 'injected fault');
    if (fault && 'drop' in fault && !fault.lands) return { status: 0, body: undefined, drop: true };
    if (this.cash(sourceShard) - this.pendingOut(sourceShard) < amount * 100) return fail(400, 'insufficient_balance', 'the source shard cannot cover it');
    const transferId = `00000000-0000-4000-8000-${String(this.made.length + 1).padStart(12, '0')}`;
    this.made.push({
      transferId,
      ...(client_transfer_id === undefined ? {} : { clientTransferId: client_transfer_id }),
      source,
      destination,
      sourceShard,
      destinationShard,
      amountCenticents: amount,
      createdMs: this.nowMs(),
      ...(this.failing > 0 ? { fails: true } : {}),
    });
    if (this.failing > 0) this.failing -= 1;
    if (fault && 'drop' in fault) return { status: 0, body: undefined, drop: true }; // it landed; the answer didn't arrive
    if (fault) return fail(fault.status, fault.code ?? (fault.status === 429 ? 'too_many_requests' : 'internal_server_error'), 'injected fault, after it landed');
    return { status: 200, body: { transfer_id: transferId } };
  }

  /**
   * The GETs this account owns, or undefined for any other path. `path` has no leading slash; `caller` is asked only when a path needs one.
   */
  get(path: string, qs: URLSearchParams, caller: () => TransferCaller | null): Reply | undefined {
    const needRead = (...scopes: string[]): Reply | null => {
      const c = caller();
      if (!c) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
      return scopes.some((s) => c.scopes.includes(s)) ? null : fail(403, 'insufficient_scope', 'read required');
    };
    if (path === 'exchange/status') {
      const top = this.flag('top');
      return {
        status: 200,
        body: {
          exchange_active: true,
          trading_active: true,
          intra_exchange_transfers_active: top,
          exchange_index_statuses: SHARDS.map((s) => ({ exchange_index: s, exchange_active: true, trading_active: true, intra_exchange_transfers_active: this.flag(s) })),
        },
      };
    }
    if (path === 'portfolio/balance') {
      const refused = needRead('read', 'read::portfolio_balance');
      if (refused) return refused;
      const rawIndex = qs.get('exchange_index');
      const index = rawIndex === null || rawIndex === '' ? undefined : /^\d+$/.test(rawIndex) ? Number(rawIndex) : null;
      if (index === null) return fail(400, 'invalid_parameters', 'exchange_index is a whole number');
      const mine = (qs.get('subaccount') ?? '0') === '0'; // only the primary account has cash here
      const cashOf = (s: number): number => (mine ? this.cash(s) : 0);
      const micro = index === undefined ? SHARDS.reduce((sum, s) => sum + cashOf(s), 0) : cashOf(index);
      const cents = Math.floor(micro / 10_000);
      return {
        status: 200,
        body: {
          balance: cents,
          balance_dollars: dollars(micro),
          portfolio_value: cents,
          updated_ts: Math.floor(this.nowMs() / 1000),
          balance_breakdown: SHARDS.map((s) => ({ exchange_index: s, balance: dollars(this.cash(s)) })),
        },
      };
    }
    if (path === 'portfolio/intra_exchange_instance_transfers') {
      const refused = needRead('read');
      if (refused) return refused;
      const limit = qs.get('limit') === null ? 100 : Number(qs.get('limit'));
      const offset = Number(qs.get('cursor') || 0);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) return fail(400, 'invalid_parameters', 'invalid limit or cursor');
      const all = this.made.filter((t) => this.visible(t)).reverse(); // newest first
      return { status: 200, body: { transfers: all.slice(offset, offset + limit).map((t) => this.item(t)), cursor: offset + limit < all.length ? String(offset + limit) : '' } };
    }
    const one = /^portfolio\/intra_exchange_instance_transfers\/([^/]+)$/.exec(path);
    if (one) {
      const refused = needRead('read');
      if (refused) return refused;
      const t = this.made.find((x) => x.transferId === one[1] && this.visible(x));
      return t ? { status: 200, body: { transfer: this.item(t) } } : fail(404, 'not_found', 'no such transfer');
    }
    return undefined;
  }
}
