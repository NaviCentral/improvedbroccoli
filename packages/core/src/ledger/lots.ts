/**
 * The records phase's lots engine (Kenning's decision 65; docs/ledger.md, "As built (the lots, the records phase's step 1)"): from a subaccount's fills and its
 * markets' settlements, every lot, first in first out per market and side. Pure; integers only; it never throws and never logs (account
 * data). Units are the ledger's: prices in $0.0001, counts in 0.01 contracts, fees in $0.000001 (the shapes are in `lot-types.ts`).
 *
 * The rules:
 * - Per subaccount (a fill's, else 0) and market, fills run oldest first by time. Fills with the same time keep the caller's order,
 *   except that where every fill of a tie carries `postPosition` they are ordered so the positions chain: the fill whose position before
 *   (its `postPosition` less its signed count, YES positive) equals the running position goes first (the running position is the last
 *   fill's `postPosition`, else the sum of the signed counts so far; if none matches, the caller's order). Not by trade ID (a random
 *   UUID): Kalshi's REST fills carry whole seconds, so one order filling at two prices gives two fills at the same instant. The caller's
 *   order decides the remaining ties; the December dry run against Kalshi's file is where this is settled. `moves` follow the same
 *   order. The running position decides everything,
 *   never the fill's `action` (Kalshi's REST fills lack it): `outcomeSide` is the direction a fill moved the position (docs.kalshi.com,
 *   "order direction"; owner-fills.ts reads it the same way). A fill toward YES first closes open NO lots, first in first out, each at the
 *   NO price (10000 less the fill's YES price), then opens a YES lot with the rest at the YES price; a fill toward NO is the mirror (it
 *   closes YES lots at the YES price and opens a NO lot at 10000 less the YES price). One side at most is open in a market at a time; a
 *   fill that crosses zero closes and opens.
 * - A fill's fee is split across the parts it touches (each lot part it closes, in order, then the part it opens) in proportion to their
 *   counts: each part `floor(fee * part / total)`, the remainder added to the first part, so the shares add back to the fee exactly
 *   (Kenning's decision 65 point 3). A closed part's share is its `closeFee`; the opened part's share is the new lot's `openFee`.
 * - A lot closed in part splits its own open fee as the owner confirmed on 2026-11-25: a part closed takes its share of the lot's open fee
 *   by count, rounded down to $0.000001; the rest stays with the part still open (Kenning's decision 65's fill rule applied to a lot's own fee).
 *   So the last part to close carries what is left and the shares add back exactly.
 * - A market's settlement closes every subaccount's lots in it: a YES lot at `yesPayout`, a NO lot at `10000 - yesPayout`, `closeFee` 0,
 *   `closedBy: 'settlement'`, `closeId` the settlement's id, `closedMs` its `settledMs`. A subaccount's own record (when it has one) gives
 *   its time, id and counts; a subaccount without one closes at the market's earliest record. Fills before `settledMs` count first; a fill
 *   at or after it is applied after the settlement. Before closing, an own record's `yesCount` and `noCount` (when given) are compared
 *   with the open YES and NO counts: a difference is a `settlement-count` problem (the lots still close). A lot opened after its
 *   market's settlement stays open and gives an `open-after-settlement` problem (one per subaccount and market).
 *   A market result (the backfill's, with no counts) reads as subaccount 0: a subaccount's own record is the earliest one that has counts,
 *   else the earliest of its records; counts are compared (the check and `settlement-differs`) only where both records give them.
 * - A fill that can't be read (count not a positive integer, YES price not an integer 0 to 10000, fee not an integer of 0 or more, no
 *   ticker or trade ID, a bad time, side or subaccount) is left out with an `unreadable-fill` problem. A second fill with a trade ID
 *   already read in that subaccount and market is skipped, not doubled, with a `duplicate-fill` problem. A settlement that can't be read
 *   (no ticker or id, a payout not an integer 0 to 10000, a bad time) is ignored with an `unreadable-settlement` problem; one whose count
 *   is present but not an integer of 0 or more still closes the lots at its payout, its count check skipped, with the same problem
 *   (as `lotSettlements` keeps such a record with the count null; the owner, 2026-11-25). A later record for a market whose payout differs from the earliest record's, or whose counts differ
 *   from an earlier record of the same subaccount, gives a `settlement-differs` problem (the lots still close by the rules above).
 * - `moves` holds one entry per fill read, oldest first. `closed` is oldest close first (then subaccount, ticker, side, opened time);
 *   `open` is oldest first.
 */
import type { PrivateFill } from '../live/private-messages';
import type { ClosedLot, FillMove, LotProblem, LotSettlement, LotsResult, OpenLot } from './lot-types';

/** $1 in $0.0001 units. */
const DOLLAR = 10_000;

type Side = 'yes' | 'no';

const isNonNegInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isText = (s: unknown): s is string => typeof s === 'string' && s.length > 0;

/** `floor(a * b / c)` exactly, for non-negative integers (the product can pass 2^53). */
function mulDiv(a: number, b: number, c: number): number {
  return Number((BigInt(a) * BigInt(b)) / BigInt(c));
}

/** A fill's fee split across parts by count: floor shares, the remainder added to the first, adding back to the fee exactly. */
function splitFee(fee: number, parts: readonly number[]): number[] {
  const total = parts.reduce((a, b) => a + b, 0);
  const shares = parts.map((p) => (total > 0 ? mulDiv(fee, p, total) : 0));
  if (shares.length > 0) shares[0] = (shares[0] ?? 0) + (fee - shares.reduce((a, b) => a + b, 0));
  return shares;
}

interface ReadFill {
  tradeId: string;
  ticker: string;
  subaccount: number;
  side: Side;
  yesPrice: number;
  count: number;
  fee: number;
  tsMs: number;
  /** Signed position after the fill (0.01 units, YES positive), when given and an integer. */
  postPosition: number | null;
  /** The caller's order, for ties in time. */
  idx: number;
}

function readFill(f: PrivateFill, idx: number): ReadFill | null {
  if (typeof f !== 'object' || f === null) return null;
  const sub = f.subaccount === undefined || f.subaccount === null ? 0 : f.subaccount;
  if (
    !isText(f.ticker) ||
    !isText(f.tradeId) ||
    !isNonNegInt(sub) ||
    (f.outcomeSide !== 'yes' && f.outcomeSide !== 'no') ||
    !isNonNegInt(f.count) ||
    f.count <= 0 ||
    !isNonNegInt(f.yesPrice) ||
    f.yesPrice > DOLLAR ||
    !isNonNegInt(f.fee) ||
    typeof f.tsMs !== 'number' ||
    !Number.isFinite(f.tsMs)
  ) {
    return null;
  }
  return {
    tradeId: f.tradeId,
    ticker: f.ticker,
    subaccount: sub,
    side: f.outcomeSide,
    yesPrice: f.yesPrice,
    count: f.count,
    fee: f.fee,
    tsMs: f.tsMs,
    postPosition: Number.isSafeInteger(f.postPosition) ? (f.postPosition as number) : null,
    idx,
  };
}

interface ReadSettlement {
  /** A count was given but couldn't be read: used as null (no count check), and the problem raised. */
  badCount: boolean;
  ticker: string;
  subaccount: number;
  settledMs: number;
  yesPayout: number;
  yesCount: number | null;
  noCount: number | null;
  id: string;
}

function readSettlement(s: LotSettlement): ReadSettlement | null {
  if (typeof s !== 'object' || s === null) return null;
  const sub = s.subaccount === undefined || s.subaccount === null ? 0 : s.subaccount;
  if (!isText(s.ticker) || !isText(s.id) || !isNonNegInt(sub) || typeof s.settledMs !== 'number' || !Number.isFinite(s.settledMs)) return null;
  if (!isNonNegInt(s.yesPayout) || s.yesPayout > DOLLAR) return null;
  const given = (n: unknown): boolean => n !== undefined && n !== null;
  const badCount = (given(s.yesCount) && !isNonNegInt(s.yesCount)) || (given(s.noCount) && !isNonNegInt(s.noCount));
  return {
    badCount,
    ticker: s.ticker,
    subaccount: sub,
    settledMs: s.settledMs,
    yesPayout: s.yesPayout,
    yesCount: isNonNegInt(s.yesCount) ? s.yesCount : null,
    noCount: isNonNegInt(s.noCount) ? s.noCount : null,
    id: s.id,
  };
}

const cmp = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);

/** A group's fills oldest first: by time, ties in the caller's order, except that a tie whose fills all carry `postPosition` is chained. */
function orderFills(list: readonly ReadFill[]): ReadFill[] {
  const sorted = list.slice().sort((a, b) => cmp(a.tsMs, b.tsMs) || cmp(a.idx, b.idx));
  const signed = (f: ReadFill): number => (f.side === 'yes' ? f.count : -f.count);
  const out: ReadFill[] = [];
  let running = 0;
  const take = (f: ReadFill): void => {
    out.push(f);
    running = f.postPosition ?? running + signed(f);
  };
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && (sorted[j] as ReadFill).tsMs === (sorted[i] as ReadFill).tsMs) j++;
    const run = sorted.slice(i, j);
    if (run.length > 1 && run.every((f) => f.postPosition !== null)) {
      while (run.length > 0) {
        let k = run.findIndex((f) => (f.postPosition as number) - signed(f) === running);
        if (k < 0) k = 0;
        take(run.splice(k, 1)[0] as ReadFill);
      }
    } else {
      for (const f of run) take(f);
    }
    i = j;
  }
  return out;
}

/** The lots of a set of fills and settlements. See the header for the rules. */
export function buildLots(fills: readonly PrivateFill[], settlements: readonly LotSettlement[]): LotsResult {
  const closed: ClosedLot[] = [];
  const open: OpenLot[] = [];
  const moves: FillMove[] = [];
  const problems: LotProblem[] = [];

  // Fills, read; the unreadable ones become problems, in the order given.
  const readFills: ReadFill[] = [];
  const seenFills = new Set<string>();
  let fillIdx = 0;
  for (const raw of fills ?? []) {
    const f = readFill(raw, fillIdx++);
    if (f) {
      const key = `${f.subaccount}\u0000${f.ticker}\u0000${f.tradeId}`;
      if (seenFills.has(key)) {
        problems.push({ kind: 'duplicate-fill', subaccount: f.subaccount, ticker: f.ticker, tradeId: f.tradeId });
        continue;
      }
      seenFills.add(key);
      readFills.push(f);
    } else {
      const r = (raw ?? {}) as Partial<PrivateFill>;
      problems.push({
        kind: 'unreadable-fill',
        subaccount: isNonNegInt(r.subaccount) ? r.subaccount : 0,
        ticker: typeof r.ticker === 'string' ? r.ticker : '',
        tradeId: typeof r.tradeId === 'string' ? r.tradeId : '',
      });
    }
  }

  // Settlements by market, earliest first (time, then id).
  const byTicker = new Map<string, ReadSettlement[]>();
  for (const raw of settlements ?? []) {
    const s = readSettlement(raw);
    if (!s) {
      const r = (raw ?? {}) as Partial<LotSettlement>;
      problems.push({ kind: 'unreadable-settlement', ticker: isText(r.ticker) ? r.ticker : null, settlementId: isText(r.id) ? r.id : null });
      continue;
    }
    if (s.badCount) problems.push({ kind: 'unreadable-settlement', ticker: s.ticker, settlementId: s.id });
    const list = byTicker.get(s.ticker);
    if (list) list.push(s);
    else byTicker.set(s.ticker, [s]);
  }
  for (const list of byTicker.values()) list.sort((a, b) => cmp(a.settledMs, b.settledMs) || cmp(a.id, b.id));
  // Later records that disagree: a different payout than the earliest record's, or different counts than an earlier record of the same subaccount.
  for (const [ticker, list] of byTicker) {
    // Counts are compared only where both records give them (a market result has none).
    const firstOf = new Map<number, ReadSettlement>();
    list.forEach((r, k) => {
      const prev = firstOf.get(r.subaccount);
      const payoutDiffers = k > 0 && r.yesPayout !== (list[0] as ReadSettlement).yesPayout;
      const countsDiffer =
        prev !== undefined &&
        ((prev.yesCount !== null && r.yesCount !== null && prev.yesCount !== r.yesCount) ||
          (prev.noCount !== null && r.noCount !== null && prev.noCount !== r.noCount));
      if (payoutDiffers || countsDiffer) problems.push({ kind: 'settlement-differs', subaccount: r.subaccount, ticker, settlementId: r.id });
      if (!prev && (r.yesCount !== null || r.noCount !== null)) firstOf.set(r.subaccount, r);
    });
  }

  // Groups: one per subaccount and market, from the fills and from the settlement records' own subaccounts.
  interface Group {
    subaccount: number;
    ticker: string;
    fills: ReadFill[];
  }
  const groups = new Map<string, Group>();
  const groupOf = (subaccount: number, ticker: string): Group => {
    const key = `${subaccount}\u0000${ticker}`;
    let g = groups.get(key);
    if (!g) {
      g = { subaccount, ticker, fills: [] };
      groups.set(key, g);
    }
    return g;
  };
  for (const f of readFills) groupOf(f.subaccount, f.ticker).fills.push(f);
  for (const [ticker, list] of byTicker) for (const s of list) groupOf(s.subaccount, ticker);

  const orderedGroups = [...groups.values()].sort((a, b) => cmp(a.subaccount, b.subaccount) || cmp(a.ticker, b.ticker));
  const moveOf = new Map<ReadFill, FillMove>();
  const rankOf = new Map<ReadFill, number>();

  for (const g of orderedGroups) {
    g.fills = orderFills(g.fills);
    g.fills.forEach((f, rank) => rankOf.set(f, rank));
    const records = byTicker.get(g.ticker) ?? [];
    const mine = records.filter((r) => r.subaccount === g.subaccount);
    const own = mine.find((r) => r.yesCount !== null || r.noCount !== null) ?? mine[0] ?? null;
    const settle = own ?? records[0] ?? null;

    const lots: Record<Side, OpenLot[]> = { yes: [], no: [] };
    let openedAfterSettlement = false;
    let settled = false;

    const applyFill = (f: ReadFill): void => {
      const toward: Side = f.side;
      const against: Side = toward === 'yes' ? 'no' : 'yes';
      const ownPrice = (side: Side): number => (side === 'yes' ? f.yesPrice : DOLLAR - f.yesPrice);

      // Parts: the lots it closes (first in first out), then what it opens.
      const takes: { lot: OpenLot; take: number }[] = [];
      let remaining = f.count;
      for (const lot of lots[against]) {
        if (remaining <= 0) break;
        const take = Math.min(lot.count, remaining);
        takes.push({ lot, take });
        remaining -= take;
      }
      const opens = remaining;
      const partCounts: number[] = [];
      for (const t of takes) partCounts.push(t.take);
      if (opens > 0) partCounts.push(opens);
      const shares = splitFee(f.fee, partCounts);

      let closedCount = 0;
      let wholeCount = 0;
      takes.forEach(({ lot, take }, i) => {
        const whole = take === lot.count;
        const openFee = whole ? lot.openFee : mulDiv(lot.openFee, take, lot.count);
        closed.push({
          ...lot,
          count: take,
          openFee,
          closedMs: f.tsMs,
          exitPrice: ownPrice(against),
          closeFee: shares[i] ?? 0,
          closedBy: 'fill',
          closeId: f.tradeId,
        });
        if (whole) wholeCount++;
        else {
          lot.count -= take;
          lot.openFee -= openFee;
        }
        closedCount += take;
      });
      if (wholeCount > 0) lots[against].splice(0, wholeCount);

      if (opens > 0) {
        lots[toward].push({
          subaccount: f.subaccount,
          ticker: f.ticker,
          side: toward,
          count: opens,
          openTradeId: f.tradeId,
          openedMs: f.tsMs,
          entryPrice: ownPrice(toward),
          openFee: shares[takes.length] ?? 0,
        });
        if (settled) openedAfterSettlement = true;
      }

      moveOf.set(f, {
        tradeId: f.tradeId,
        closedSide: closedCount > 0 ? against : null,
        closed: closedCount,
        openedSide: opens > 0 ? toward : null,
        opened: opens,
      });
    };

    const settleLots = (s: ReadSettlement, record: ReadSettlement | null): void => {
      if (record) {
        const lotsYes = lots.yes.reduce((a, l) => a + l.count, 0);
        const lotsNo = lots.no.reduce((a, l) => a + l.count, 0);
        if ((record.yesCount !== null && record.yesCount !== lotsYes) || (record.noCount !== null && record.noCount !== lotsNo)) {
          problems.push({
            kind: 'settlement-count',
            subaccount: g.subaccount,
            ticker: g.ticker,
            settlementId: record.id,
            lotsYes,
            lotsNo,
            kalshiYes: record.yesCount,
            kalshiNo: record.noCount,
          });
        }
      }
      for (const side of ['yes', 'no'] as const) {
        for (const lot of lots[side]) {
          closed.push({
            ...lot,
            closedMs: s.settledMs,
            exitPrice: side === 'yes' ? s.yesPayout : DOLLAR - s.yesPayout,
            closeFee: 0,
            closedBy: 'settlement',
            closeId: s.id,
          });
        }
        lots[side] = [];
      }
    };

    let i = 0;
    if (settle) {
      for (; i < g.fills.length && (g.fills[i] as ReadFill).tsMs < settle.settledMs; i++) applyFill(g.fills[i] as ReadFill);
      settleLots(settle, own);
      settled = true;
    }
    for (; i < g.fills.length; i++) applyFill(g.fills[i] as ReadFill);

    if (settle && openedAfterSettlement) {
      problems.push({ kind: 'open-after-settlement', subaccount: g.subaccount, ticker: g.ticker, settlementId: settle.id });
    }
    for (const lot of lots.yes) open.push(lot);
    for (const lot of lots.no) open.push(lot);
  }

  closed.sort(
    (a, b) =>
      cmp(a.closedMs, b.closedMs) ||
      cmp(a.subaccount, b.subaccount) ||
      cmp(a.ticker, b.ticker) ||
      cmp(a.side, b.side) ||
      cmp(a.openedMs, b.openedMs) ||
      cmp(a.openTradeId, b.openTradeId) ||
      cmp(a.closeId, b.closeId),
  );
  open.sort((a, b) => cmp(a.openedMs, b.openedMs) || cmp(a.subaccount, b.subaccount) || cmp(a.ticker, b.ticker) || cmp(a.openTradeId, b.openTradeId));
  const orderedMoves = readFills
    .slice()
    .sort((a, b) => cmp(a.tsMs, b.tsMs) || cmp(a.subaccount, b.subaccount) || cmp(a.ticker, b.ticker) || cmp(rankOf.get(a) ?? 0, rankOf.get(b) ?? 0));
  for (const f of orderedMoves) {
    const m = moveOf.get(f);
    if (m) moves.push(m);
  }

  return { closed, open, moves, problems };
}
