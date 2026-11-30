/**
 * The bar that is still forming, built from live trades.
 *
 * A trade only ever changes the bar it falls in. Every so often (60 seconds, and after every reconnect) the core replaces
 * the forming bar with Kalshi's own REST candle with `reset`, which is the truth: trades are counted on top of it from then
 * on. Between resets the bar can be off by the trades that arrived while the REST request was in flight (missed, or counted
 * twice, because REST candles carry no trade IDs): the next reset or the bar's close corrects it.
 *
 * The bar also carries the YES bid's and ask's OHLC and the open interest. Kalshi's REST bar brings its own; a
 * quote (`quote`) received during the forming bar's period extends the bid's and ask's OHLC and sets the open interest to the
 * latest. A bar a trade opens starts from the latest quote. A quote never opens a bar: only a trade or a reset does.
 *
 * Pure: no clock, no I/O. Prices are $0.0001 units, volume is in 0.01 contracts, times are Unix seconds, as in `Bar`.
 */
import type { Bar, Period, PriceOhlc } from '@improvedbroccoli/protocol';
import { askOf, bidOf } from '../kalshi/quote-sides';
import { barOpen } from './period';

export interface LiveTrade {
  /** Unix seconds. */
  ts: number;
  price: number;
  /** 0.01-contract units. */
  count: number;
}

export interface LiveQuoteIn {
  /** Unix seconds: the time the quote is for, which picks the bar it falls in. */
  ts: number;
  /**
   * Unix seconds: when the quote arrived here (the hub's clock). A reset compares it with the time its request was made, so a
   * clock that is off cannot lose a quote that came in during the request. Defaults to `ts`; 0 marks a quote older than any request.
   */
  at?: number;
  bid: number | null;
  ask: number | null;
  /** 0.01-contract units. */
  openInterest: number | null;
}

const NO_PRICE: PriceOhlc = { open: null, high: null, low: null, close: null };

/** A price's OHLC for a bar that opens at a quote of `p`. */
function startOf(p: number | null): PriceOhlc {
  return p === null ? { ...NO_PRICE } : { open: p, high: p, low: p, close: p };
}

/** Folds a quote's price into an OHLC. Returns whether anything changed. */
function fold(o: PriceOhlc, p: number | null): boolean {
  if (p === null) return false;
  const { open, high, low, close } = o;
  o.open ??= p;
  o.high = o.high === null ? p : Math.max(o.high, p);
  o.low = o.low === null ? p : Math.min(o.low, p);
  o.close = p;
  return o.open !== open || o.high !== high || o.low !== low || o.close !== close;
}

export class LiveBar {
  private bar: Bar | null = null;
  /** The last trade price seen or reported, for the `previous` of a bar that opens next. */
  private lastClose: number | null = null;
  /** A bar that has just finished, until `takeFinished` collects it. */
  private finished: Bar | null = null;
  /**
   * The last known bid, ask and open interest, for a bar that a trade opens next: the latest quote's, or else the closes and
   * open interest of Kalshi's last REST bar (`reset`); the quotes since are newer than any bar built from them. Open interest changes only when Kalshi reports it.
   */
  private latest: { bid: number | null; ask: number | null; openInterest: number | null } = { bid: null, ask: null, openInterest: null };
  /**
   * When each of `latest`'s fields was last set by a quote (`at`, its arrival, for a reset to tell a quote newer than its request;
   * `ts`, its period). One stamp per field: a quote of a later period hides an in-period quote that was newer than the request,
   * which is rare and accepted.
   */
  private stamp: { bid: Stamp | null; ask: Stamp | null; openInterest: Stamp | null } = { bid: null, ask: null, openInterest: null };

  constructor(readonly periodMinutes: Period) {}

  /** The forming bar (a copy), or null if nothing is known for the current period. */
  current(): Bar | null {
    return this.bar ? copyOf(this.bar) : null;
  }

  /**
   * Takes Kalshi's bar's closing bid and ask and its open interest as the last known, where it has them, and puts back (in `latest`
   * and in the adopted bar, if the quote is for its period) each value a quote gave at or after `now`, the time the bar was asked for.
   */
  private carry(b: Bar, now: number): void {
    const l = this.latest;
    const s = this.stamp;
    const held = { ...l };
    const newer = (k: 'bid' | 'ask' | 'openInterest'): boolean => (s[k]?.at ?? -1) >= now;
    const bid = bidOf(b.bid.close);
    const ask = askOf(b.ask.close);
    // A side that ended empty in Kalshi's bar (a null close) leaves the last known price as it is: an emptied side is cleared by the
    // quotes (a ticker's $0 bid or $1 ask, the hub's merge and its seed), not by the REST bar.
    if (bid !== null) l.bid = bid;
    if (ask !== null) l.ask = ask;
    if (b.openInterest !== null) l.openInterest = b.openInterest;
    if (newer('bid')) l.bid = held.bid;
    if (newer('ask')) l.ask = held.ask;
    if (newer('openInterest')) l.openInterest = held.openInterest;
    if (this.bar) this.foldNewer(this.bar, held, now);
  }

  /**
   * Folds into a bar the held quotes that arrived at or after `now` and are for the bar's own period; one for a later period waits
   * in `latest` for the bar a trade opens.
   */
  private foldNewer(target: Bar, held: { bid: number | null; ask: number | null; openInterest: number | null }, now: number): void {
    const s = this.stamp;
    const inBar = (k: 'bid' | 'ask' | 'openInterest'): boolean => {
      const st = s[k];
      return st !== null && st.at >= now && barOpen(st.ts, this.periodMinutes) === target.time;
    };
    this.foldInto(target, inBar('bid') ? held.bid : null, inBar('ask') ? held.ask : null, inBar('openInterest') ? held.openInterest : null);
    // A side a newer quote emptied (stamped, yet no price held): Kalshi's bar cannot have seen that, so its close is gone.
    for (const k of ['bid', 'ask'] as const) if (inBar(k) && held[k] === null) target[k].close = null;
  }

  /** Remembers a quote's value as a field's last known, unless a quote that arrived later already set it. Returns whether it did. */
  private note(k: 'bid' | 'ask' | 'openInterest', value: number, at: number, ts: number): boolean {
    const st = this.stamp[k];
    if (st && at < st.at) return false;
    this.latest[k] = value;
    this.stamp[k] = { at, ts };
    return true;
  }

  /**
   * Gives the bar a quote. It is kept for the bar a trade opens next. If it falls in the forming bar's period, it extends the
   * bar's bid and ask OHLC (a null side leaves that side as it is) and sets its open interest (unless null); the bar is
   * returned if that changed it. A quote for an older or a later period changes no bar: a bar opens on a trade or a reset only.
   * A side that is present but empty (Kalshi's placeholder: a bid of $0, an ask of $0 or $1) is news, unlike an absent one: the
   * market no longer has that price, so the side's last known price is cleared and the forming bar's close for it becomes null,
   * as it is in a REST candle that ends empty.
   */
  quote(q: LiveQuoteIn): Bar | null {
    const bid = bidOf(q.bid); // an empty side's placeholder is no price
    const ask = askOf(q.ask);
    const at = q.at ?? q.ts;
    // A value that arrived earlier than the one held is refused (a clock stepped back): it must not reach the bar either.
    const applied = {
      bid: bid !== null && this.note('bid', bid, at, q.ts) ? bid : null,
      ask: ask !== null && this.note('ask', ask, at, q.ts) ? ask : null,
      openInterest: q.openInterest !== null && this.note('openInterest', q.openInterest, at, q.ts) ? q.openInterest : null,
    };
    const emptied = {
      bid: q.bid !== null && bid === null && this.clear('bid', at, q.ts),
      ask: q.ask !== null && ask === null && this.clear('ask', at, q.ts),
    };
    const b = this.bar;
    if (!b || barOpen(q.ts, this.periodMinutes) !== b.time) return null;
    let changed = this.foldInto(b, applied.bid, applied.ask, applied.openInterest);
    for (const k of ['bid', 'ask'] as const) {
      if (emptied[k] && b[k].close !== null) {
        b[k].close = null;
        changed = true;
      }
    }
    return changed ? this.current() : null;
  }

  /** A side the quote said is empty: its last known price is gone (unless a quote that arrived later set it). Returns whether it was cleared. */
  private clear(k: 'bid' | 'ask', at: number, ts: number): boolean {
    const st = this.stamp[k];
    if (st && at < st.at) return false;
    this.latest[k] = null;
    this.stamp[k] = { at, ts };
    return true;
  }

  /** Folds a quote's sides and open interest into a bar. Returns whether anything changed. */
  private foldInto(b: Bar, bid: number | null, ask: number | null, openInterest: number | null): boolean {
    let changed = fold(b.bid, bid);
    changed = fold(b.ask, ask) || changed;
    if (openInterest !== null && b.openInterest !== openInterest) {
      b.openInterest = openInterest;
      changed = true;
    }
    return changed;
  }

  /** The bar that finished since the last call (the one a trade for the next period just closed), or null. */
  takeFinished(): Bar | null {
    const f = this.finished;
    this.finished = null;
    return f;
  }

  /**
   * Replaces the forming bar with Kalshi's REST candle for the bar open at `now`, the time the request was MADE. `rest` is that
   * bar (which may hold only a `previous` price if nothing traded yet), or null if Kalshi sent none. A bar for an older period
   * is not the forming bar. If trades have meanwhile opened the next bar (the answer came after the boundary), the forming bar
   * is kept, and Kalshi's bar is the final state of the one before: it is offered through `takeFinished`. A quote received at or
   * after `now` is newer than Kalshi's answer, which cannot have seen it: it is applied again on top of the adopted bar.
   */
  reset(rest: Bar | null, now: number): Bar | null {
    const open = barOpen(now, this.periodMinutes);
    if (this.bar && this.bar.time > open) {
      if (rest && rest.time === open) {
        this.finished = copyOf(rest);
        this.foldNewer(this.finished, this.latest, now); // a quote that came in during the request is in the bar it was for
      }
      return this.current();
    }
    // "No bar", or a bar for an older period, is not the forming bar: the trades since are real, so the trade-built bar is kept.
    if ((!rest || rest.time !== open) && this.bar && this.bar.time === open) return this.current();
    if (rest && rest.time === open) {
      this.bar = copyOf(rest);
      this.carry(rest, now);
      this.lastClose = rest.close ?? rest.previous ?? this.lastClose;
    } else {
      if (this.bar && this.bar.time < open) this.lastClose = this.bar.close ?? this.lastClose;
      this.bar = null;
    }
    return this.current();
  }

  /** Counts a trade. Returns the bar as it is now, or null if the trade belongs to a bar older than the forming one. */
  add(trade: LiveTrade): Bar | null {
    const open = barOpen(trade.ts, this.periodMinutes);
    if (this.bar && open < this.bar.time) return null; // a late trade for a bar that has already moved on
    if (!this.bar || open > this.bar.time) {
      if (this.bar) this.finished = copyOf(this.bar); // the bar that this trade closes
      const previous = this.bar?.close ?? this.lastClose;
      const { bid, ask, openInterest } = this.latest;
      this.bar = {
        time: open, open: trade.price, high: trade.price, low: trade.price, close: trade.price, previous, volume: trade.count,
        bid: startOf(bid), ask: startOf(ask), openInterest,
      };
    } else {
      const b = this.bar;
      b.open ??= trade.price; // a REST bar that held only a previous price
      b.high = b.high === null ? trade.price : Math.max(b.high, trade.price);
      b.low = b.low === null ? trade.price : Math.min(b.low, trade.price);
      b.close = trade.price;
      b.volume += trade.count;
    }
    this.lastClose = trade.price;
    return this.current();
  }
}

/** When a quote arrived (`at`) and what time it is for (`ts`), Unix seconds. */
interface Stamp {
  at: number;
  ts: number;
}

/** A bar with its own copies of the bid and ask. */
function copyOf(b: Bar): Bar {
  return { ...b, bid: { ...b.bid }, ask: { ...b.ask } };
}
