/**
 * A perp tab (docs/plan.md, "The chart-first window, in detail", step 1; decision 54), chart-first: a top bar across the tab with the
 * title, the ticker, the interval chips, the Bid/Ask chip and the market's figures, and the chart filling the rest of the tab. The book
 * is a section of the shell's side panel (`PanelSection`, shown while this tab is active); the tab keeps owning its data. Read-only: no
 * order path. It reads through `PerpTabData` while it is shown, by polling (the margin feed's signed handshake is unverified, so the
 * feed waits): the market and its funding estimate every 5 s, the book every 2 s, and the chart its bars once, the latest every 30 s and
 * older ones on scroll (`PerpChart`). A hidden tab reads nothing and keeps what it holds, unless one of its detectors is on (169a): then
 * its market and its latest candles go on being read, so its hits are announced (the book waits until it is shown). The owner's open position in this perp, a
 * line on the chart per subaccount (`perp-position-lines.ts`), follows the page's shared account view (`useSharedAccount`), which the
 * tab only reads. Its indicators (decision 55, 170b) are the tab's, saved with the workspace: the top bar's Indicators button or `/` adds
 * one, its legend line on the chart hides, sets or removes it (`chart/IndicatorDialogs.tsx`).
 */
import type { ChartInterval, ChartType, PerpBar, PerpBookView, PerpFunding, PerpPremium, WorkspaceDetector, WorkspaceIndicator } from '@improvedbroccoli/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { watching } from '../chart/detection-model';
import { useAlertWatched } from '../drawing/alert-watch';
import { useIndicatorDialogs } from '../chart/IndicatorDialogs';
import type { Pending, PerpMarketReply } from '../data';
import { useTimeZone } from '../settings';
import { useSharedAccount } from '../shell/shared-account';
import { PanelSection } from '../shell/side-panel';
import { BOOK_POLL_MS, perpBook } from './perp-book-model';
import { MARKET_POLL_MS, perpHeader, perpMarketNote } from './perp-header';
import { perpMarkLines, useMarksShown } from './perp-marks';
import { formatNumber } from './perp-price';
import { perpPositionLines } from './perp-position-lines';
import { perpPriceSpec } from './perp-price';
import { PerpBook } from './PerpBook';
import { PerpChart } from './PerpChart';
import { PerpTopBar } from './PerpTopBar';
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
  /** The fundings paid in [fromTs, toTs), Unix seconds, oldest first (decision 58: the Funding Rate indicator's). */
  getFunding(ticker: string, fromTs: number, toTs: number): Pending<PerpFunding[]>;
  /** The premium index over [fromTs, toTs), Unix seconds, at most an hour, each minute's last value (decision 58, 184a: the Premium Index's). */
  getPremium(ticker: string, fromTs: number, toTs: number): Pending<PerpPremium[]>;
}

export interface PerpTabProps {
  /** The tab's id, for its detectors' announcements. */
  tabId: string;
  ticker: string;
  interval: ChartInterval;
  onInterval(i: ChartInterval): void;
  /** The chart's type, the tab's (decision 59, 190a), and its change. */
  chartType: ChartType;
  onChartType(t: ChartType): void;
  /** The tab's indicators (decision 55, 170b), and their change. */
  indicators: readonly WorkspaceIndicator[];
  onIndicators(next: readonly WorkspaceIndicator[]): void;
  /** `/` opens this tab's Indicators dialog: it is in view in the main window and no dialog or panel holds the keys. */
  indicatorKey: boolean;
  /** The tab's detectors' switches (decision 55). */
  detectors: readonly WorkspaceDetector[];
  /** False while the tab is hidden: nothing is read. */
  shown: boolean;
  data: PerpTabData;
  /** The perp's title once read (for the tab strip's label); told again only when it changes. */
  onTitle?: (title: string) => void;
  /** Whether the perp is among the favorites; the star's toggle is told the title as read ('' before the first read). */
  starred: boolean;
  onToggleStar(title: string): void;
  /** In the side panel's pop-out (decision 54): only the side panel's sections are drawn (no top bar, no chart); the data is read as ever. */
  panelOnly?: boolean;
}

/** The clock for the top bar's counts ("funds in 3h 12m"), ticking while shown. */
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

export function PerpTab({ tabId, ticker, interval, onInterval, chartType, onChartType, indicators, onIndicators, indicatorKey, detectors, shown, data, onTitle, starred, onToggleStar, panelOnly = false }: PerpTabProps) {
  const zone = useTimeZone();
  const nowMs = useNow(shown, 15_000);
  const readMarket = useCallback(() => data.getMarket(ticker), [data, ticker]);
  const readBook = useCallback(() => data.getBook(ticker), [data, ticker]);
  // The market (and so the price spec the chart needs) is read while shown, and once while hidden with a detector on (step 3's review: the
  // chart needs the spec, not the market every 5 s).
  const haveMarket = useRef(false);
  const alertWatched = useAlertWatched(ticker);
  const market = usePerpPoll(ticker, readMarket, MARKET_POLL_MS, shown || ((watching(detectors) || alertWatched) && !haveMarket.current));
  haveMarket.current = market.value !== undefined;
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
  const getFunding = useCallback((t: string, fromTs: number, toTs: number) => data.getFunding(t, fromTs, toTs), [data]);
  const getPremium = useCallback((t: string, fromTs: number, toTs: number) => data.getPremium(t, fromTs, toTs), [data]);
  const account = useSharedAccount();
  const positions = useMemo(() => perpPositionLines(account.view, ticker, spec), [account.view, ticker, spec]);
  const marksShown = useMarksShown();
  const marks = useMemo(() => perpMarkLines(view, spec, marksShown, (p) => formatNumber(p, spec?.underlyingDecimals ?? 2)), [view, spec, marksShown]);
  const indicatorDialogs = useIndicatorDialogs(indicators, onIndicators, indicatorKey, true);

  return (
    <div className={s.tab} data-testid="perp-tab">
      {panelOnly ? null : (
        <>
          <PerpTopBar
            model={{ ...header, ticker: header.ticker || ticker }}
            note={marketNote}
            starred={starred}
            onToggleStar={() => onToggleStar(title)}
            interval={interval}
            onInterval={onInterval}
            chartType={chartType}
            onChartType={onChartType}
            onIndicators={indicatorDialogs.openAdd}
            templates={indicatorDialogs.templates}
          />
          <section className={`${s.section} ${s.chartArea}`}>
            <PerpChart
              ticker={ticker}
              interval={interval}
              spec={spec}
              shown={shown}
              missing={missing}
              getCandles={getCandles}
              getFunding={getFunding}
              getPremium={getPremium}
              positions={positions}
              marks={marks}
              chartType={chartType}
              indicators={indicators}
              indicatorActions={indicatorDialogs.actions}
              tabId={tabId}
              detectors={detectors}
              drawingKeys={indicatorKey && !indicatorDialogs.open}
            />
          </section>
          {indicatorDialogs.dialogs}
        </>
      )}
      <PanelSection id="book" title="Book" size={3}>
        <PerpBook model={perpBook(book.value, spec, missing)} note={bookNote} />
      </PanelSection>
    </div>
  );
}
