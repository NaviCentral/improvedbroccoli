/**
 * The track record's snapshot, format version 1: the helpers both of its copies share. The same JSON object is a
 * `distribution_snapshots` row's `payload` and one line of `snapshots.jsonl`, and its key is the table's unique key.
 *
 * Both copies are read back at start to rebuild each other, so what is read is checked strictly: a line or a payload
 * that doesn't fit is skipped and counted, never half-trusted.
 */
import type { DistributionBin, TrackSnapshot, TrackSnapshotMarket } from '@improvedbroccoli/protocol';

/** A `distribution_snapshots` row, as the store takes and gives it. `source` stays `quotes`. */
export interface SnapshotRow {
  eventTicker: string;
  horizonSec: number;
  closeTs: number;
  source: 'quotes';
  takenTs: number;
  /** The snapshot as JSON text (`JSON.stringify` of a `TrackSnapshot`). */
  payload: string;
}

/** What makes a snapshot the same one in both copies. */
export interface SnapshotKey {
  eventTicker: string;
  horizonSec: number;
  closeTs: number;
  source: 'quotes';
}

export function snapshotKey(s: TrackSnapshot): SnapshotKey {
  return { eventTicker: s.eventTicker, horizonSec: s.horizonSec, closeTs: s.closeTs, source: 'quotes' };
}

/** A stable string for a key, for maps and sets (an array, so no separator can be confused with part of a ticker). */
export function keyText(k: SnapshotKey): string {
  return JSON.stringify([k.eventTicker, k.horizonSec, k.closeTs, k.source]);
}

export function toRow(s: TrackSnapshot): SnapshotRow {
  return { ...snapshotKey(s), takenTs: s.takenTs, payload: JSON.stringify(s) };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isFiniteOrNull = (v: unknown): v is number | null => v === null || isFiniteNumber(v);
/** A price in $0.0001 units: from nothing to a dollar. */
const isPriceOrNull = (v: unknown): v is number | null => v === null || (isFiniteNumber(v) && v >= 0 && v <= 10_000);
const isProbabilityOrNull = (v: unknown): v is number | null => v === null || (isFiniteNumber(v) && v >= 0 && v <= 1);

function parseMarket(raw: unknown): TrackSnapshotMarket | null {
  if (!isObject(raw)) return null;
  const { ticker, strikeLo, strikeHi, yesBid, yesAsk, probability } = raw;
  if (!isText(ticker) || !isFiniteOrNull(strikeLo) || !isFiniteOrNull(strikeHi)) return null;
  if (!isPriceOrNull(yesBid) || !isPriceOrNull(yesAsk) || !isProbabilityOrNull(probability)) return null;
  return { ticker, strikeLo, strikeHi, yesBid, yesAsk, probability };
}

function parseBin(raw: unknown): DistributionBin | null {
  if (!isObject(raw)) return null;
  const { lo, hi, p } = raw;
  if (!isFiniteOrNull(lo) || !isFiniteOrNull(hi) || !isFiniteNumber(p) || p < 0 || p > 1) return null;
  return { lo, hi, p };
}

function parseProof(raw: unknown): TrackSnapshot['proof'] | undefined {
  if (!isObject(raw)) return undefined;
  if (raw.kind === 'proven') return { kind: 'proven' };
  if (raw.kind === 'not-proven' && typeof raw.reason === 'string') return { kind: 'not-proven', reason: raw.reason };
  return undefined;
}

function parseList<T>(raw: unknown, one: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) return null;
  const out: T[] = [];
  for (const item of raw) {
    const parsed = one(item);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

/**
 * The snapshot in `raw` if it is a well-formed version 1, else null. Every field's type and range is checked; what comes back is
 * rebuilt from the checked fields, so an extra key in a line is dropped rather than carried into the database.
 *  - `observed` decides the rest: an observed snapshot has no reason, a request time, a proof and a method; one that wasn't
 *    observed has a reason (`closed` or `read-failed`) and no request time, proof or method.
 *  - times are whole numbers, prices are 0 to 10,000 ($0.0001 units), probabilities 0 to 1, no NaN or infinity anywhere.
 */
export function parseTrackSnapshot(raw: unknown): TrackSnapshot | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const { eventTicker, seriesTicker, horizonSec, closeTs, takenTs, requestedAtMs, observed, notObservedReason, proof, method } = raw;
  if (!isText(eventTicker) || !isText(seriesTicker)) return null;
  if (!isWhole(horizonSec) || !isWhole(closeTs) || !isWhole(takenTs)) return null;
  if (typeof observed !== 'boolean') return null;

  let checkedProof: TrackSnapshot['proof'];
  let checkedMethod: TrackSnapshot['method'];
  let reason: TrackSnapshot['notObservedReason'];
  let requested: number | null;
  if (observed) {
    if (notObservedReason !== null || !isWhole(requestedAtMs)) return null;
    const p = parseProof(proof);
    if (p === undefined || p === null) return null;
    if (method !== 'power' && method !== 'reference' && method !== 'quotes') return null;
    checkedProof = p;
    checkedMethod = method;
    reason = null;
    requested = requestedAtMs;
  } else {
    if (notObservedReason !== 'closed' && notObservedReason !== 'read-failed') return null;
    if (requestedAtMs !== null || proof !== null || method !== null) return null;
    checkedProof = null;
    checkedMethod = null;
    reason = notObservedReason;
    requested = null;
  }

  const markets = parseList(raw.markets, parseMarket);
  if (markets === null) return null;
  const distribution = raw.distribution === null ? null : parseList(raw.distribution, parseBin);
  if (distribution === null && raw.distribution !== null) return null;

  return {
    v: 1,
    eventTicker,
    seriesTicker,
    horizonSec,
    closeTs,
    takenTs,
    requestedAtMs: requested,
    observed,
    notObservedReason: reason,
    proof: checkedProof,
    method: checkedMethod,
    markets,
    distribution,
  };
}
