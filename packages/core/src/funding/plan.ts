/**
 * The plan of a funding move (steps 4 and 5 of the mover, as a function the mover calls): which shards give how much to bring a
 * shortfall to one shard, or the refusal. It sends nothing and never rejects. Money is in micro-dollars.
 *
 * A source gives only its available cash (cash less what its orders hold, read fresh) less its floor; the destination is never a
 * source, and shard 1 is never used. The shortfall is split into moves of at most $25 within what is left of the day's $100 (or all of
 * it is refused, `splitShortfall`). Kalshi's transfer flags are asked once per distinct pair, and any false pauses the whole plan.
 * An unreadable figure is never zero: an unreadable source is left out, all of them unreadable refuses, and a store that cannot be
 * read refuses.
 */
import type { ShardCash } from './shard-cash';
import type { FundingStore } from './funding-store';
import { DAY_MAX_MICRO, floorOf, FUNDED_SHARDS, isFundedShard, splitShortfall, type FundingLimits, type FundingSource } from './limits';

export type FundingRefusal =
  | 'funding-off' | 'funding-paused' | 'funding-unreadable' | 'funding-limit' | 'funding-source'
  | 'funding-refused' | 'funding-timeout' | 'funding-unknown' | 'funding-short';

export type PlannedTransfer = { from: number; to: number; amountMicro: number };
export type PlanResult = { ok: true; moves: PlannedTransfer[]; localDate: string } | { ok: false; reason: FundingRefusal };

export interface PlanDeps {
  cash: Pick<ShardCash, 'available'>;
  store: Pick<FundingStore, 'todayMovedMicro' | 'dateFor'>;
  limits: FundingLimits;
  transfersActive(from: number, to: number): Promise<boolean>;
  now(): number;
}

const refuse = (reason: FundingRefusal): PlanResult => ({ ok: false, reason });

/**
 * The moves that bring `shortfallMicro` to shard `to`, or the refusal. Never rejects. `background` (the floor's top-up) reads the
 * sources at the background priority, so an order's reads go first.
 */
export async function planMoves(deps: PlanDeps, q: { to: number; shortfallMicro: number; background?: boolean }): Promise<PlanResult> {
  try {
    if (!isFundedShard(q.to)) return refuse('funding-off');

    // The day: what is left of the PC's local date's $100. A store that cannot be read refuses.
    let localDate: string;
    let movedMicro: number;
    try {
      localDate = await deps.store.dateFor(deps.now());
      movedMicro = await deps.store.todayMovedMicro(localDate);
    } catch {
      return refuse('funding-unreadable');
    }
    if (typeof localDate !== 'string' || !Number.isSafeInteger(movedMicro) || movedMicro < 0) return refuse('funding-unreadable');
    const dayLeftMicro = Math.max(0, DAY_MAX_MICRO - movedMicro);

    // The sources: every funded shard but the destination, fresh, one after another; an unreadable one is left out.
    const sources: FundingSource[] = [];
    let anyReadable = false;
    for (const shard of FUNDED_SHARDS) {
      if (shard === q.to) continue;
      let read;
      try {
        read = await deps.cash.available(shard, q.background === true ? { fresh: true, background: true } : { fresh: true });
      } catch {
        continue;
      }
      if (read?.kind !== 'ok' || !Number.isFinite(read.availableMicro)) continue;
      anyReadable = true;
      const floor = floorOf(deps.limits, shard);
      sources.push({ shard, freeMicro: read.availableMicro - floor });
    }
    if (!anyReadable) return refuse('funding-unreadable');

    const split = splitShortfall(q.shortfallMicro, sources, dayLeftMicro);
    if (!split.ok) return refuse(split.refusal === 'limit' ? 'funding-limit' : split.refusal === 'source' ? 'funding-source' : 'funding-unreadable');
    const moves: PlannedTransfer[] = split.moves.map((m) => ({ from: m.from, to: q.to, amountMicro: m.amountMicro }));

    // Kalshi's transfer flags, once per distinct pair; a false or a failed read pauses all of it.
    const asked = new Set<number>();
    for (const m of moves) {
      if (asked.has(m.from)) continue;
      asked.add(m.from);
      let active = false;
      try {
        active = (await deps.transfersActive(m.from, m.to)) === true;
      } catch {
        active = false;
      }
      if (!active) return refuse('funding-paused');
    }
    return { ok: true, moves, localDate };
  } catch {
    return refuse('funding-unreadable');
  }
}
