/**
 * The perps gateway's reads (GUARDED: the money path; the perps phase's steps 5e-1 and 5f-1; decisions 46 and 50 (and 44, 35)). It builds the reads the
 * entry part (perps/gateway.ts, `PerpsReads`) and the closes' part (perps/closer.ts, `PerpsCloserReads`) take through their options,
 * from the clients that exist: the perps REST reads (kalshi/margin-client.ts), the signed margin account reads (kalshi/margin-account.ts)
 * and the margin order client's order list (kalshi/orders-margin.ts). It does no I/O of its own beyond those sources; step 5e-2 wires it
 * into the core.
 *
 * - **`market(ticker)`:** the entry part's. The market, its book (one level a side) and the margin exchange's status, read together.
 *   `active` only while the market's status is exactly `active` with no halt source, its schedule is none or open (exactly true), and the
 *   exchange takes state changes and trades (both exactly true). The mark is Kalshi's liquidation mark; the best bid and ask are the
 *   book's first levels, null for an empty side, and a first level must have a size (a whole number of at least 1).
 * - **`closeMarket(ticker)`:** the closes' (decision 45's 90a: only a simulated run or a cancels-only key may stop a close). The market
 *   and its book (one level a side), read together, with no exchange status and no read key (both sources are unsigned): the ticker, the
 *   tick size and the best bid and ask, all a close's limit price takes (perps/limits.ts `closeLimitPrice`). It ignores the mark, the
 *   minimum quantity, the status, the halts and the schedule, so a market missing one of them never blocks a close; its best prices are
 *   the book's first levels whatever their size (a real price is enough for a close's limit). It still rejects a market other than the
 *   one asked for, a tick size that isn't a whole number of at least 1, and a book it can't read.
 * - **`closerReadsOf(reads)`:** the closes' reads (`PerpsCloserReads`) from these: `closeMarket` as their `market`, and `positions`, which
 *   are the app's subaccount's alone (decision 50's 121a), where the closer closes. Its close outside that subaccount reads
 *   `marketPositions` (step 5f-2).
 * - **The app's subaccount** (decision 50's 121a): `positions`, `resting`, `dayLoss` and `settledFunds` read only the app's numbered
 *   perps subaccount, asked at each read (`subaccount`), never held. With none (anything but an integer 1 to 63) each of them rejects,
 *   so no entry goes. `market`, `closeMarket` and `takerRate` name no subaccount.
 * - **`positions()`:** the app's subaccount's perps positions (no ticker), as the account read gives them. A position of another
 *   subaccount in the answer (Kalshi's filter not kept) rejects.
 * - **`resting()`:** every resting perps order in the app's subaccount, in every market: every page of the order list (no ticker, the
 *   subaccount named), up to `MAX_PAGES` pages. Each order with something resting is one view. An order carries no subaccount, so this
 *   rests on Kalshi's filter alone.
 * - **`takerRate(ticker)`:** the market's taker fee rate from the account's fee tiers, as exact decimal text; undefined when Kalshi gave none.
 * - **`dayLoss()`:** the day's loss (perps/limits.ts `dayLoss`) in the app's subaccount over the PC's local day holding now (decision 35):
 *   its fills from a minute before the day starts, and its funding payments of every UTC date the day touches (a local day can span
 *   two). A payment naming another subaccount rejects; a fill names none.
 * - **`settledFunds()`:** the app's subaccount's account equity from the balance list (`PerpSubaccountBalance.accountEquity`, Kalshi's
 *   `account_equity`): what the subaccount holds. The list's other numbers are margin requirements, the positions' value alone, or an
 *   available balance Kalshi gives only at ten times the cost. The account-wide `settledFunds` (every subaccount's) is not used. A list
 *   with no entry for the subaccount, or more than one, rejects: Kalshi's spec doesn't say a subaccount with nothing in it is listed,
 *   so a missing one is never read as zero.
 *
 * - **The read key** is asked at each signed read, never held. With none, the read rejects. `closeMarket` asks for none.
 * - **The order-time priority** (`Priority.Orders`, as the event order path's own reads): every source call that takes options gets it,
 *   each call its own options object, so a read for an entry or a close never waits behind what the panels read.
 * - **Fail closed:** a read rejects, never resolves to a made-up value, when there is no read key, a source rejects (its rejection goes
 *   on as it is: nothing here catches it to give a default), a source answers something it can't read, or a rule above says so: a market
 *   other than the one asked for, no minimum quantity, no mark, a best price with no size (`market` only); no subaccount; an answer
 *   holding another subaccount's position or funding payment; a balance list without exactly one entry for it; an order list that isn't whole
 *   (a failed read, a page with an order it couldn't read, a full page with no cursor, a cursor that repeats, a cursor still given after
 *   `MAX_PAGES` pages, an answer that isn't a page); a day's loss that isn't a safe integer. The gateway refuses an entry on a read that
 *   fails. Its own rejections carry fixed phrases, never a value.
 * - **Nothing throws synchronously:** a read that can't start returns a rejected promise.
 */
import type { ReadAuth } from '../kalshi/client';
import type { MarginAccount, PerpPosition } from '../kalshi/margin-account';
import type { MarginClient } from '../kalshi/margin-client';
import type { MarginOrderClient } from '../kalshi/orders-margin';
import { Priority } from '../kalshi/rate-limiter';
import type { PerpCloseMarketView, PerpsCloserReads } from './closer';
import type { PerpsReads } from './gateway';
import { dayLoss, type PerpMarketView, type PerpRestingView } from './limits';

/** How many pages of the resting orders a read takes at most. */
export const MAX_PAGES = 20;
/** Each page's size: the order client's largest for the margin orders' list. */
export const PAGE_LIMIT = 1000;
/** The fills are read from this long before the day starts (Kalshi filters fills after `min_ts`; margin-account.ts). */
export const FILLS_LEAD_MS = 60_000;

export interface PerpsReadsOptions {
  /** The perps REST reads (kalshi/margin-client.ts). */
  market: Pick<MarginClient, 'market' | 'orderbook'>;
  /** The signed margin account reads (kalshi/margin-account.ts). */
  account: Pick<MarginAccount, 'positions' | 'fillsSince' | 'fundingPayments' | 'feeRates' | 'balance' | 'exchangeStatus'>;
  /** The margin order client's order list. */
  orders: Pick<MarginOrderClient, 'getOrders'>;
  /** The read key at each read (ReadAuth from kalshi/client.ts); undefined: none, and the read rejects. */
  auth: () => ReadAuth | undefined;
  /** The app's numbered perps subaccount at each read (decision 50); anything but an integer 1 to 63: none, and the read rejects. */
  subaccount: () => number | undefined;
  now?: () => number;
  /** The PC's local day holding an instant: its start and the next day's start, Unix ms. Default: local midnight to the next local midnight. */
  localDay?: (ms: number) => { startMs: number; endMs: number };
}

/** The PC's local day holding `ms`: local midnight to the next local midnight (a day across a clock change is 23 or 25 hours). */
export function localDayOf(ms: number): { startMs: number; endMs: number } {
  const d = new Date(ms);
  return {
    startMs: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(),
    endMs: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
/** A whole number of units, at least `min`. */
const isUnits = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/;

function fail(what: string): never {
  throw new Error(`perps reads: ${what}`);
}

/** The UTC date (`YYYY-MM-DD`) holding `ms`. */
function utcDate(ms: number): string {
  const text = new Date(ms).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) fail('the day is out of range');
  return text;
}

/** The book side's best price, or null for an empty side. `sized`: the first level must have a size (a whole number of at least 1). */
function bestOf(side: unknown, sized: boolean): number | null {
  if (!Array.isArray(side)) fail('the book could not be read');
  if (side.length === 0) return null;
  const top: unknown = side[0];
  if (!isObject(top) || !isUnits(top.price, 0)) fail('the book could not be read');
  if (sized && !isUnits(top.count, 1)) fail('the book could not be read');
  return top.price;
}

/** The entry part's reads, and the closes' lenient market read. */
export type PerpsAllReads = PerpsReads & {
  closeMarket(ticker: string): Promise<PerpCloseMarketView>;
  /** Every subaccount's perps positions in one market (decision 50's 121a): the ticket's list, and the closer's outside close. */
  marketPositions(ticker: string): Promise<PerpPosition[]>;
};

/** The closes' reads (step 5e-2 wires them): `closeMarket` as their market read, and the positions. */
export function closerReadsOf(r: Pick<PerpsAllReads, 'closeMarket' | 'positions'>): PerpsCloserReads {
  return { market: r.closeMarket, positions: r.positions };
}

/** The reads the perps gateway and its closes take (step 5e-1). */
export function createPerpsReads(o: PerpsReadsOptions): PerpsAllReads {
  const now = o.now ?? Date.now;
  const localDay = o.localDay ?? localDayOf;

  /** The read key, asked now. */
  const key = (): ReadAuth => {
    const auth = o.auth();
    if (!isObject(auth)) fail('no read key');
    return auth;
  };
  /** The app's subaccount, asked now. */
  const sub = (): number => {
    const n: unknown = o.subaccount();
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 63) fail('no subaccount');
    return n;
  };
  const ticker = (t: unknown): string => {
    if (typeof t !== 'string' || t === '') fail('a ticker is required');
    return t;
  };
  /** Fresh options for each call, so no source shares an object with another. */
  const opts = () => ({ priority: Priority.Orders });

  return {
    async market(asked) {
      const t = ticker(asked);
      key();
      const [m, book, status] = await Promise.all([o.market.market(t, opts()), o.market.orderbook(t, { depth: 1 }, opts()), o.account.exchangeStatus(opts())]);
      if (!isObject(m)) fail('the market could not be read');
      if (m.ticker !== t) fail('the market read is of another market');
      if (typeof m.status !== 'string' || !Array.isArray(m.haltSources)) fail('the market could not be read');
      if (!isUnits(m.tickSize, 1) || typeof m.fractionalTrading !== 'boolean') fail('the market could not be read');
      if (m.minimumQuantity === null || m.minimumQuantity === undefined) fail('the market gave no minimum quantity');
      if (!isUnits(m.minimumQuantity, 1)) fail('the market could not be read');
      const mark: unknown = m.liquidationMark;
      if (mark === null || mark === undefined) fail('the market gave no mark');
      if (!isObject(mark) || !isUnits(mark.price, 0)) fail('the market could not be read');
      if (!isObject(book)) fail('the book could not be read');
      const bestBid = bestOf(book.bids, true);
      const bestAsk = bestOf(book.asks, true);
      if (!isObject(status) || typeof status.exchangeActive !== 'boolean' || typeof status.tradingActive !== 'boolean') {
        fail('the exchange status could not be read');
      }
      const open = m.schedule === null || (isObject(m.schedule) && m.schedule.isOpen === true);
      const view: PerpMarketView = {
        ticker: m.ticker,
        active: m.status === 'active' && m.haltSources.length === 0 && open && status.exchangeActive === true && status.tradingActive === true,
        tickSize: m.tickSize,
        minimumQuantity: m.minimumQuantity,
        fractional: m.fractionalTrading,
        markPrice: mark.price,
        bestBid,
        bestAsk,
      };
      return view;
    },

    async closeMarket(asked) {
      const t = ticker(asked);
      const [m, book] = await Promise.all([o.market.market(t, opts()), o.market.orderbook(t, { depth: 1 }, opts())]);
      if (!isObject(m)) fail('the market could not be read');
      if (m.ticker !== t) fail('the market read is of another market');
      if (!isUnits(m.tickSize, 1)) fail('the market could not be read');
      if (!isObject(book)) fail('the book could not be read');
      const view: PerpCloseMarketView = { ticker: t, tickSize: m.tickSize, bestBid: bestOf(book.bids, false), bestAsk: bestOf(book.asks, false) };
      return view;
    },

    async positions() {
      const auth = key();
      const subaccount = sub();
      const got = await o.account.positions(auth, { subaccount }, opts());
      if (!Array.isArray(got) || !got.every(isObject)) fail('the positions could not be read');
      if (!got.every((p) => p.subaccount === subaccount)) fail("the positions read gave another subaccount's");
      return got;
    },

    async marketPositions(asked) {
      const auth = key();
      const t = ticker(asked);
      const got = await o.account.positions(auth, { ticker: t }, opts());
      if (!Array.isArray(got) || !got.every(isObject)) fail('the positions could not be read');
      if (!got.every((p) => p.ticker === t)) fail("the positions read gave another market's");
      return got;
    },

    async resting() {
      key();
      const subaccount = sub();
      const out: PerpRestingView[] = [];
      const cursors = new Set<string>();
      let cursor = '';
      for (let page = 0; page < MAX_PAGES; page++) {
        const read = await o.orders.getOrders({ status: 'resting', limit: PAGE_LIMIT, subaccount, ...(cursor === '' ? {} : { cursor }) });
        if (!isObject(read)) fail('the resting orders could not be read');
        if (read.kind === 'failed') fail('a read of the resting orders failed');
        if (read.kind !== 'ok' || !Array.isArray(read.orders) || typeof read.cursor !== 'string' || typeof read.skipped !== 'number') {
          fail('the resting orders could not be read');
        }
        // An order missing from the page could undercount the caps.
        if (read.skipped !== 0) fail('a page of the resting orders had an order it could not read');
        // A full page with no cursor can't prove the list ended.
        if (read.orders.length >= PAGE_LIMIT && read.cursor === '') fail('a full page of the resting orders gave no cursor');
        for (const x of read.orders as unknown[]) {
          if (!isObject(x) || !isUnits(x.remainingCount, 0)) fail('the resting orders could not be read');
          if (x.remainingCount === 0) continue;
          if (typeof x.ticker !== 'string' || x.ticker === '' || (x.side !== 'bid' && x.side !== 'ask') || !isUnits(x.price, 0)) {
            fail('the resting orders could not be read');
          }
          const view: PerpRestingView = { ticker: x.ticker, side: x.side, price: x.price, remaining: x.remainingCount };
          if (typeof x.orderId === 'string' && x.orderId !== '') view.orderId = x.orderId;
          out.push(view);
        }
        if (read.cursor === '') return out;
        if (cursors.has(read.cursor)) fail('a cursor of the resting orders repeated');
        cursors.add(read.cursor);
        cursor = read.cursor;
      }
      return fail('the resting orders had more pages than a read takes');
    },

    async takerRate(asked) {
      const t = ticker(asked);
      const rates = await o.account.feeRates(key(), opts());
      if (!isObject(rates) || !(rates.taker instanceof Map)) fail('the fee rates could not be read');
      const rate: unknown = rates.taker.get(t);
      if (rate === undefined) return undefined;
      if (typeof rate !== 'string' || !PLAIN_DECIMAL.test(rate)) fail('the fee rates could not be read');
      return rate;
    },

    async dayLoss() {
      const auth = key();
      const subaccount = sub();
      const at = now();
      if (!isUnits(at, 0)) fail('the time could not be read');
      const day: unknown = localDay(at);
      if (!isObject(day) || !isUnits(day.startMs, FILLS_LEAD_MS) || !isUnits(day.endMs, 0) || !(day.startMs <= at && at < day.endMs)) {
        fail('the day could not be read');
      }
      const { startMs, endMs } = day as { startMs: number; endMs: number };
      const minTs = Math.floor((startMs - FILLS_LEAD_MS) / 1000);
      const dates = { startDate: utcDate(startMs), endDate: utcDate(endMs - 1) };
      const [fills, funding] = await Promise.all([
        o.account.fillsSince(auth, minTs, { subaccount }, opts()),
        o.account.fundingPayments(auth, { ...dates, subaccount }, opts()),
      ]);
      if (!Array.isArray(fills) || !fills.every(isObject)) fail('the fills could not be read');
      if (!Array.isArray(funding) || !funding.every(isObject)) fail('the funding payments could not be read');
      // Kalshi may leave a payment's subaccount out (null); one it names must be the app's.
      if (!funding.every((f) => f.subaccount === null || f.subaccount === subaccount)) fail("the funding payments read gave another subaccount's");
      const loss = dayLoss(fills, funding, startMs, endMs);
      if (!Number.isSafeInteger(loss)) fail('the day loss is out of range');
      return loss;
    },

    async settledFunds() {
      const auth = key();
      const subaccount = sub();
      const balance = await o.account.balance(auth, {}, opts());
      if (!isObject(balance) || !Array.isArray(balance.subaccounts) || !balance.subaccounts.every(isObject)) fail('the balance could not be read');
      const mine = balance.subaccounts.filter((b) => b.subaccount === subaccount);
      // Kalshi's spec doesn't say a subaccount with nothing in it is listed: a missing one is never zero.
      if (mine.length === 0) fail('the balance gave no entry for the subaccount');
      if (mine.length > 1) fail('the balance gave the subaccount twice');
      const funds: unknown = mine[0]!.accountEquity;
      if (typeof funds !== 'number' || !Number.isSafeInteger(funds)) fail('the balance could not be read');
      return funds;
    },
  };
}
