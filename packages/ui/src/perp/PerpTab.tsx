/**
 * A perp tab (docs/plan.md, "The chart, read-only, in detail", step 4), chart-first: the header across the top, the chart taking most of
 * the tab, the book beside it. Read-only: no order path. It reads through `PerpTabData` while it is shown, by polling (the margin feed's
 * signed handshake is unverified, so the feed waits): the market and its funding estimate every 5 s, the book every 2 s, and the chart its
 * bars once, the latest every 30 s and older ones on scroll (`PerpChart`). A hidden tab reads nothing and keeps what it holds.
 * Under the book, the small perps ticket (decision 46's 99a and 100a; `PerpsTicket`): the one order path here, until step 8's chart tool.
 */
import type { ChartInterval, PerpBar, PerpBookView } from '@improvedbroccoli/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Pending, PerpMarketReply } from '../data';
import { perpsTicketClient } from '../channel';
import { useTimeZone } from '../settings';
import { BOOK_POLL_MS, perpBook } from './perp-book-model';
import { MARKET_POLL_MS, perpHeader, perpMarketNote } from './perp-header';
import { perpPriceSpec } from './perp-price';
import { PerpBook } from './PerpBook';
import { PerpChart } from './PerpChart';
import { PerpHeader } from './PerpHeader';
import { PerpsTicket } from './PerpsTicket';
import type { PerpsTicketClient } from './perps-ticket-client';
import { usePerpPoll } from './use-perp-poll';
import s from './PerpTab.module.css';

/** A perp's market read: `market` null is "no such perp"; a failed read rejects. */
export type { PerpMarketReply };

/** What the tab reads through (the data client's perp requests); each rejects when its read fails. */
export interface PerpTabData {
  getMarket(ticker: string): Pending<PerpMarketReply>;
  /** The bars that opened in [fromTs, toTs), Unix seconds. */
  getCandles(ticker: string, interval: ChartInterval, fromTs: number, toTs: number): Pending<PerpBar[]>;
  /** Null when Kalshi has no book for it. */
  getBook(ticker: string): Pending<PerpBookView | null>;
}

export interface PerpTabProps {
  ticker: string;
  interval: ChartInterval;
  onInterval(i: ChartInterval): void;
  /** False while the tab is hidden: nothing is read. */
  shown: boolean;
  data: PerpTabData;
  /** The perp's title once read (for the tab strip's label); told again only when it changes. */
  onTitle?: (title: string) => void;
  /** The small perps ticket's client (default: the page's one, `perpsTicketClient`). */
  ticketClient?: PerpsTicketClient;
}

/** The clock for the header's counts ("funds in 3h 12m"), ticking while shown. */
function useNow(shown: boolean, everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!shown) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [shown, everyMs]);
  return now;
}

export function PerpTab({ ticker, interval, onInterval, shown, data, onTitle, ticketClient = perpsTicketClient }: PerpTabProps) {
  const zone = useTimeZone();
  const nowMs = useNow(shown, 15_000);
  const readMarket = useCallback(() => data.getMarket(ticker), [data, ticker]);
  const readBook = useCallback(() => data.getBook(ticker), [data, ticker]);
  const market = usePerpPoll(ticker, readMarket, MARKET_POLL_MS, shown);
  // A perp the market read says Kalshi doesn't have has no book to read.
  const { missing, note: marketNote } = perpMarketNote(market.value, market.failed);
  const book = usePerpPoll(ticker, readBook, BOOK_POLL_MS, shown && !missing);
  const view = market.value?.market ?? null;
  const tellTitle = useRef(onTitle);
  tellTitle.current = onTitle;
  const title = view?.title ?? '';
  useEffect(() => {
    if (title !== '') tellTitle.current?.(title);
  }, [title]);
  // One spec per market's numbers, so the chart is laid out again only when they change, not at each read.
  const size = view?.contractSize;
  const mult = view?.underlyingMultiplier;
  const tick = view?.tickSize;
  const spec = useMemo(() => (size === undefined || mult === undefined || tick === undefined ? null : perpPriceSpec({ contractSize: size, underlyingMultiplier: mult, tickSize: tick })), [size, mult, tick]);
  const header = perpHeader(view, market.value?.funding ?? null, spec, nowMs, zone);
  const bookNote = book.failed && !missing ? "couldn't read the book" : null;
  const getCandles = useCallback((t: string, iv: ChartInterval, fromTs: number, toTs: number) => data.getCandles(t, iv, fromTs, toTs), [data]);

  return (
    <div className={s.tab} data-testid="perp-tab">
      <PerpHeader model={{ ...header, ticker: header.ticker || ticker }} note={marketNote} />
      <section className={`${s.section} ${s.chartArea}`}>
        <PerpChart ticker={ticker} interval={interval} spec={spec} shown={shown} missing={missing} getCandles={getCandles} onInterval={onInterval} />
      </section>
      <div className={s.bookArea} style={{ flexDirection: 'column', gap: 4 }}>
        <PerpBook model={perpBook(book.value, spec, missing)} note={bookNote} />
        <div style={{ flex: 'none', maxHeight: '60%', overflow: 'auto' }}>
          <PerpsTicket ticker={ticker} shown={shown} client={ticketClient} />
        </div>
      </div>
    </div>
  );
}
