/**
 * The shapes of the records phase's lots (Kenning's decision 65; docs/ledger.md, "As built (the lots, the records phase's step 1)"; docs/ledger.md, "The yearly
 * summary and CSV export"). Units are the ledger's: prices in $0.0001, counts in 0.01 contracts, money in $0.000001; integers only.
 *
 * `lots.ts` builds the lots from a subaccount's fills and its markets' settlements; `form-8949.ts` turns the closed ones into a tax
 * year's rows and summary, and reads the settlements out of Kalshi's records. Account data: never logged.
 */

/** A market's settlement as the lots need it: what one YES contract paid, in $0.0001 (10000 for a YES result, 0 for NO, a scalar market's
 *  value otherwise); a NO contract paid 10000 less that. `settledMs`: when Kalshi settled it. `yesCount` and `noCount` (0.01 units): the
 *  position Kalshi says it settled, when its record gives them, for the check against the lots' own (null when not given). */
export interface LotSettlement {
  ticker: string;
  /** The subaccount whose record this is (null when the record names none: the primary account, 0). The payout is the market's, so it
   *  closes every subaccount's lots in the market; the counts are checked only against this subaccount's lots. */
  subaccount: number | null;
  settledMs: number;
  yesPayout: number;
  yesCount: number | null;
  noCount: number | null;
  /** The record's identity in the ledger. */
  id: string;
}

/** A lot: contracts of one side of one market, opened by one fill. */
export interface OpenLot {
  subaccount: number;
  ticker: string;
  side: 'yes' | 'no';
  /** 0.01 units, > 0. */
  count: number;
  /** The fill that opened it. */
  openTradeId: string;
  openedMs: number;
  /** In the side's own terms ($0.0001): a YES lot's YES price, a NO lot's 10000 less the YES price. */
  entryPrice: number;
  /** Its share of the opening fill's fee ($0.000001), less what closed parts of it have taken. */
  openFee: number;
}

/** A lot, or a part of one, closed by a fill (a sale) or by its market's settlement. */
export interface ClosedLot extends OpenLot {
  closedMs: number;
  /** In the side's own terms ($0.0001); a settlement's payout for the side. */
  exitPrice: number;
  /** Its share of the closing fill's fee ($0.000001); 0 at a settlement. */
  closeFee: number;
  closedBy: 'fill' | 'settlement';
  /** The closing fill's trade ID, or the settlement record's id. */
  closeId: string;
}

/** Something the lots couldn't square, for the owner to see: the history may be missing fills (e.g. before the ledger began). */
export type LotProblem =
  /** A settlement's YES or NO count differs from the lots open at that moment. */
  | { kind: 'settlement-count'; subaccount: number; ticker: string; settlementId: string; lotsYes: number; lotsNo: number; kalshiYes: number | null; kalshiNo: number | null }
  /** A fill that can't be read as lots (a count or price out of range): left out. */
  | { kind: 'unreadable-fill'; subaccount: number; ticker: string; tradeId: string }
  /** A second fill with a trade ID already read in that subaccount and market: skipped, not doubled. */
  | { kind: 'duplicate-fill'; subaccount: number; ticker: string; tradeId: string }
  /** A settlement the lots can't read (no ticker or id, a bad time, a payout not an integer 0 to 10000): left out; or one whose count is present but unreadable: used, its count check skipped. */
  | { kind: 'unreadable-settlement'; ticker: string | null; settlementId: string | null }
  /** A later record for a market whose payout differs from the earliest record's, or whose counts differ from an earlier record of the same subaccount. */
  | { kind: 'settlement-differs'; subaccount: number | null; ticker: string; settlementId: string }
  /** Lots still open after their market's settlement (a settlement without a matching position, or fills after it). */
  | { kind: 'open-after-settlement'; subaccount: number; ticker: string; settlementId: string };

/** How one fill moved the lots: contracts it closed and contracts it opened (0.01 units), on which side; for the export's buy or sell. */
export interface FillMove {
  tradeId: string;
  /** The side whose lots it closed (a sale), and how many; 0 when none. */
  closedSide: 'yes' | 'no' | null;
  closed: number;
  /** The side whose lot it opened (a buy), and how many; 0 when none. */
  openedSide: 'yes' | 'no' | null;
  opened: number;
}

export interface LotsResult {
  /** Oldest close first (then by subaccount, ticker, side, opened time). */
  closed: ClosedLot[];
  /** Still open, oldest first. */
  open: OpenLot[];
  moves: FillMove[];
  problems: LotProblem[];
}
