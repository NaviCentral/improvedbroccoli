/**
 * One event's tab (docs/screen.md, "The page"): the event's header line, then a fixed grid of sections for a 1920×1000 inner area:
 * Outcomes (the ladder, the grid or a one-row table, by the event's class), Candles, Book and Ticket (of the selected market), and along
 * the bottom Strategy and This event. Each section scrolls inside itself. A hidden tab (`active: false`) stays mounted but its
 * chart holds no live bars, its ticket no subscription and its book none, so a hidden tab costs the core nothing it can avoid; the event
 * view and the account view stay, because the tab's contracts and P&L (the tab strip's) come from them.
 *
 * The tab reports to the page (shell/tab-registry.ts): its summary (`tabPnl`, marked stale while its prices or the account can't be
 * trusted) and, while it holds a position, that stake. The selected market, the YES or NO view and the chart interval belong to the
 * workspace (`onTabState`); the tab derives everything else. The Candles section's choice between the selected market's candles and all
 * the outcomes together (`outcomes-chart-model.ts`) is the tab's view only, not saved with it.
 *
 * Orders from the chart (plan step 6; fluffyfiesta's decision 29 point 2): the tab owns the ticket's controller (one per tab, shared by the ticket, the chart, the
 * ladder and the grid). A chart action or a price cell's click is judged by `chart-intent.ts` against what the tab holds AT THE ACTION (read from a ref,
 * never a render's: the book's best prices, the view, the owner's lines and orders, the position, the ticket's count and toggle, and One-click's arm,
 * read from its store at that moment), and its intent handed to the controller: an unarmed click fills the ticket; an armed one is previewed and placed
 * only when the preview is clean; a drag moves, a cross cancels, the Close closes. A refusal is a short note on the chart.
 */
import { IconStar, IconStarFilled } from '@tabler/icons-react';
import type { AccountPosition, AccountView, ChartInterval, EventGridMarket, EventLiveView } from '@improvedbroccoli/protocol';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { liveClient, feedSnapshot, subscribeChannel, ticketClient } from '../channel';
import { Button } from '../controls/Button';
import { Icon } from '../controls/Icon';
import { CandleChart } from '../chart/CandleChart';
import { ownerLines } from '../chart/owner-lines';
import { EventGridPanel } from '../EventGridPanel';
import { LadderPanel } from '../LadderPanel';
import { liveView } from '../live-market-state';
import { OrderBook } from '../OrderBook';
import { PayoffPanel } from '../PayoffPanel';
import { showBook } from '../order-book-model';
import { useTimeZone } from '../settings';
import { reportCloseTs, reportTabMarkets } from '../alerts/alerts-store';
import { reportStake, reportSummary, reportTabName } from '../shell/tab-registry';
import { sharedAccountClient } from '../shell/shared-account';
import { AccountPanel } from '../account/AccountPanel';
import { cellIntent, CENT_GRID, chartIntent, dispatchChartIntent, type ChartAction, type ChartOrderDeps } from '../ticket/chart-intent';
import { oneClickArmed, useOneClick, useOneClickBlocks } from '../ticket/one-click';
import { requestTicketFill, type TicketFill } from '../ticket/ticket-fill';
import { centsText } from '../ticket/ticket-model';
import { TicketPanel, ticketBest, useTicketController } from '../ticket/TicketPanel';
import { useSectionZoom, zoomClass, ZoomBackdrop, ZoomButton } from '../section-zoom';
import { StatusWord } from '../theme/semantic';
import { useLiveMarket } from '../use-live-market';
import { classifyEvent, stickyClass, type OutcomesKind } from './classify';
import { eventHeader } from './event-header';
import { OutcomesChart } from './OutcomesChart';
import { candlesHeading, candlesShow, offersOutcomes, outcomesPeriod, outcomesSource, type CandlesChoice } from './outcomes-chart-model';
import { SingleOutcome } from './SingleOutcome';
import { tabPnl, valuedMarkets } from './tab-pnl';
import { useTabEvent } from './use-tab-event';
import s from './EventTab.module.css';

export interface EventTabProps {
  tabId: string;
  eventTicker: string;
  selectedMarket: string | null;
  view: 'yes' | 'no';
  interval: ChartInterval;
  active: boolean;
  onTabState(patch: { selectedMarket?: string | null; view?: 'yes' | 'no'; interval?: ChartInterval }): void;
  /** Whether the event is a favorite (Kenning's decision 58): the header's star is filled. */
  starred: boolean;
  /** The header's star was clicked: star or unstar the event (the caller passes the event's title). */
  onToggleStar(title: string): void;
}

/** What the tab knows of the account: the last view read, and whether the subscription is answering now. */
interface HeldAccount {
  view: AccountView | undefined;
  available: boolean;
}

/** The shared account view for this tab: the last view stays through a lost connection or a silence, flagged unavailable. */
function useAccountView(): HeldAccount {
  const [held, setHeld] = useState<HeldAccount>({ view: undefined, available: false });
  useEffect(
    () =>
      sharedAccountClient.state((e) => {
        if (e.kind === 'state') setHeld({ view: e.state, available: true });
        else setHeld((h) => (h.available ? { ...h, available: false } : h));
      }),
    [],
  );
  return held;
}

/** The page's clock in milliseconds, renewed every `everyMs` while `on` (a hidden tab holds it still). */
function useClock(everyMs: number, on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs, on]);
  return now;
}

const NO_MARKETS: EventGridMarket[] = [];
/** How long a refusal's note stays on the chart. */
const NOTE_MS = 6000;

export function EventTab({ tabId, eventTicker, selectedMarket, view: side, interval, active, onTabState, starred, onToggleStar }: EventTabProps) {
  const { view, state } = useTabEvent(eventTicker);
  const zone = useTimeZone();
  const root = useRef<HTMLDivElement>(null);
  const zoom = useSectionZoom(root);
  const now = useClock(5000, active);
  const feed = useSyncExternalStore(subscribeChannel, feedSnapshot, feedSnapshot);
  // The feed marker also needs the core's state (App.tsx holds it); the feed's own word is what this tab can see, and the core
  // decides what is allowed whatever the page shows.
  const feedLive = feed?.state === 'live';

  // The class decides only the Outcomes section; a re-read that is unknown for a moment keeps the last known class.
  const [heldKind, setHeldKind] = useState<OutcomesKind>('unknown');
  const kind = stickyClass(heldKind, classifyEvent(view));
  useEffect(() => {
    if (kind !== heldKind) setHeldKind(kind);
  }, [kind, heldKind]);

  // The event's markets: the view's while it is ready, else the last ones read (a re-read must not blank This event or the summary).
  const lastMarkets = useRef<EventGridMarket[]>(NO_MARKETS);
  const markets = view && view.state === 'ready' ? view.markets : lastMarkets.current;
  useEffect(() => {
    if (view && view.state === 'ready') lastMarkets.current = view.markets;
  }, [view]);
  const marketsKnown = view?.state === 'ready' || lastMarkets.current !== NO_MARKETS;

  // The selected market: the workspace's if the event has it; the only market of a single-market event; else none (once the event is known).
  const selected = useMemo<string | null>(() => {
    if (!marketsKnown) return selectedMarket;
    if (selectedMarket !== null && markets.some((m) => m.ticker === selectedMarket)) return selectedMarket;
    return markets.length === 1 ? (markets[0]?.ticker ?? null) : null;
  }, [marketsKnown, markets, selectedMarket]);
  const selectedRow = markets.find((m) => m.ticker === selected);
  const select = (ticker: string): void => onTabState({ selectedMarket: ticker });

  // The Book and the Ticket follow the selected market. While hidden the tab holds no market subscription at all.
  const market = useLiveMarket(liveClient, active && selected ? selected : undefined);
  const best = ticketBest(market, feedLive, now);
  const book = liveView(market, feedLive, now);

  // The account: positions in this event's markets give the tab's contracts and P&L (Kenning's decision 46) and its position stake.
  const account = useAccountView();
  // The same list while the markets are the same (every push makes a new `markets`), so what takes it as a prop isn't redrawn for nothing.
  const tickerKey = markets.map((m) => m.ticker).join(' ');
  const tickers = useMemo(() => (tickerKey === '' ? [] : tickerKey.split(' ')), [tickerKey]);
  const positions: AccountPosition[] | null = account.view?.positions ?? null;
  // The markets as positions are valued at them: only while active (Kenning's decision 59), for the label and This event alike.
  const valued = useMemo(() => valuedMarkets(markets), [markets]);
  const summary = useMemo(() => {
    if (!marketsKnown || positions === null) return { yes: null, no: null, pnlMicro: null, stale: true };
    const r = tabPnl(positions, valued);
    // Stale (the account unavailable, the feed not live, the event not live): the P&L would be marked at old bids, so it shows "—" (Kenning's decision 46).
    const stale = !account.available || !feedLive || state !== 'live';
    return { ...r, pnlMicro: stale ? null : r.pnlMicro, stale };
  }, [marketsKnown, positions, valued, account.available, feedLive, state]);
  useEffect(() => {
    reportSummary(tabId, summary);
  }, [tabId, summary.yes, summary.no, summary.pnlMicro, summary.stale]); // eslint-disable-line react-hooks/exhaustive-deps
  // The tab's name in words (Kenning's decision 53, item 3): the event's title and each market's own label; the registry ignores a repeat.
  // The last title read stands while the view isn't ready (an outage, a retry), so the label doesn't fall back to the ticker (review, 2026-11-24).
  const lastTitle = useRef<string | null>(null);
  const eventTitle = view && view.state === 'ready' ? view.title : lastTitle.current;
  useEffect(() => {
    if (view && view.state === 'ready') lastTitle.current = view.title;
    if (marketsKnown) reportTabName(tabId, eventTitle, markets);
  }, [tabId, eventTitle, markets, marketsKnown, view]);
  // This event's positions table (the owner's ask, 2026-11-25): valued from the tab's own quotes and named by the markets' labels, marked
  // only while the feed and the event are live, as the tab's summary (Kenning's decision 46); the panel adds the account's availability.
  const eventMarks = useMemo(
    () => ({
      quotes: new Map(valued.map((m) => [m.ticker, { yesBid: m.yesBid, yesAsk: m.yesAsk }])),
      names: new Map(markets.filter((m) => m.label.trim() !== '').map((m) => [m.ticker, m.label])),
      live: feedLive && state === 'live',
    }),
    [markets, valued, feedLive, state],
  );
  // The chart's lines for the owner's orders and position (`chart/owner-lines.ts`), from the same account view: the lists are the view's
  // own, so a push with the same lists draws nothing new; while the view is unavailable the last lists stay, faded.
  const accountView = account.view;
  const owner = useMemo(
    () => (accountView ? { orders: accountView.orders, elsewhere: accountView.elsewhere, positions: accountView.positions } : null),
    [accountView],
  );
  // Orders from the chart, the ladder and the grid (plan step 6): one controller for the tab, and what an action is judged against, read at the action.
  const controller = useTicketController(ticketClient, tabId);
  const armed = useOneClick();
  const blocks = useOneClickBlocks();
  // The note with a count, so the same words again restart its time (React skips setting a string to its own value).
  const [orderNote, setNote] = useState<{ text: string; seq: number } | null>(null);
  const setOrderNote = useCallback((text: string): void => setNote((n) => ({ text, seq: (n?.seq ?? 0) + 1 })), []);
  useEffect(() => {
    if (orderNote === null) return;
    const id = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(id);
  }, [orderNote]);
  const latest = useRef({ selected, side, best, owner, ownerStale: !account.available, positions });
  useLayoutEffect(() => {
    latest.current = { selected, side, best, owner, ownerStale: !account.available, positions };
  });
  const orderDeps = useMemo<ChartOrderDeps>(
    () => ({
      // An unarmed click fills the ticket and sends nothing; the chart says so, as it says why a click was refused.
      fill: (f) => {
        requestTicketFill(f, tabId);
        setOrderNote(`Ticket set: buy ${f.side === 'yes' ? 'YES' : 'NO'} at ${centsText(f.price)}; nothing sent.`);
      },
      place: (i, postOnly) => void controller.oneClickPlace(i.ticker, i, postOnly),
      amend: (ticker, key, price, count) => {
        if (!controller.amend(ticker, key, price, count)) setOrderNote('That order is already being moved or cancelled.');
      },
      cancel: (ticker, key) => void controller.cancel(ticker, key),
      close: (ticker) => {
        if (!controller.closeFromChart(ticker)) setOrderNote('The Close is not offered now: see the ticket.');
      },
      note: (text) => setOrderNote(text),
    }),
    [controller, tabId, setOrderNote],
  );
  const onChartAction = useCallback(
    (a: ChartAction): void => {
      const l = latest.current;
      const position = l.positions === null || l.selected === null ? null : (l.positions.find((p) => p.ticker === l.selected)?.position ?? 0);
      const intent = chartIntent(a, {
        ticker: l.selected,
        view: l.side,
        yesBid: l.best.yesBid,
        yesAsk: l.best.yesAsk,
        grid: CENT_GRID,
        armed: oneClickArmed(),
        count: l.selected === null ? null : controller.countFor(l.selected),
        postOnly: controller.postOnly(),
        lines: ownerLines(l.selected, l.side, l.owner),
        orders: l.owner?.orders ?? null,
        ownerStale: l.ownerStale,
        position,
      });
      dispatchChartIntent(intent, orderDeps);
    },
    [controller, orderDeps],
  );
  // A ladder or grid price cell: the same rule, at that row's market and the count its own ticket reported (none for a market not shown: refused).
  const onCellClick = useCallback(
    (fill: TicketFill, detail: number): void => {
      dispatchChartIntent(cellIntent(fill, detail, { armed: oneClickArmed(), count: controller.countFor(fill.ticker), postOnly: controller.postOnly() }), orderDeps);
    },
    [controller, orderDeps],
  );
  const marketBid = best.yesBid;
  const marketAsk = best.yesAsk;
  const orderActions = useMemo(
    () => ({ onAction: onChartAction, armed, note: orderNote?.text ?? null, blocks, market: { yesBid: marketBid, yesAsk: marketAsk } }),
    [onChartAction, armed, orderNote, blocks, marketBid, marketAsk],
  );

  const holds = positions !== null && positions.some((p) => p.position !== 0 && tickers.includes(p.ticker));
  useEffect(() => {
    if (positions !== null && marketsKnown) reportStake(tabId, 'position', holds ? 'a position' : null);
  }, [tabId, holds, positions, marketsKnown]);

  // The alerts learn which markets are this tab's, and when the event closes: the earliest open market's close, as the header says (the
  // markets give seconds, the alerts take milliseconds).
  useEffect(() => {
    if (marketsKnown) reportTabMarkets(tabId, tickers, eventTicker);
  }, [tabId, eventTicker, marketsKnown, tickers]);
  const closeSec = useMemo(() => {
    const open = markets.filter((m) => m.status === 'active' && m.closeTs !== null).map((m) => m.closeTs as number);
    return open.length > 0 ? Math.min(...open) : null;
  }, [markets]);
  useEffect(() => {
    if (marketsKnown) reportCloseTs(tabId, closeSec === null ? null : closeSec * 1000);
  }, [tabId, marketsKnown, closeSec]);

  // The Candles section: the selected market's candles, or every outcome together, from the last ready view of this event.
  const [candlesChoice, setCandlesChoice] = useState<CandlesChoice>('market');
  const heldSource = useRef<EventLiveView | undefined>(undefined);
  const source = outcomesSource(view, heldSource.current, eventTicker);
  useEffect(() => {
    heldSource.current = source;
  }, [source]);
  const outcomeCount = source?.markets.length ?? 0;
  const candles = candlesShow(candlesChoice, outcomeCount);
  const candlesTitle = candlesHeading(candles, selectedRow ? selectedRow.label || selectedRow.ticker : null, outcomesPeriod(interval));

  const head = eventHeader(view, now, zone);
  const headline = [head.title || eventTicker, head.subtitle, head.closes, head.status].filter((p): p is string => !!p);
  const single = markets.length === 1 ? markets[0] : undefined;

  const tabMode = { tabId, view, selected, onSelect: select, quoteSide: side };
  const outcomes = (): ReactElement => {
    if (kind === 'ladder') return <LadderPanel tab={tabMode} onCellClick={onCellClick} />;
    if (kind === 'grid') return <EventGridPanel tab={tabMode} onCellClick={onCellClick} />;
    if (kind === 'single' && single)
      return (
        <SingleOutcome
          market={single}
          position={positions?.find((p) => p.ticker === single.ticker)}
          positionsKnown={positions !== null}
          selected={selected === single.ticker}
          onSelect={select}
        />
      );
    return (
      <div className={s.note} data-testid="outcomes-note">
        {state === 'failed' ? "This event couldn't be read; improvedbroccoli asks again." : 'reading…'}
      </div>
    );
  };

  return (
    <div className={s.tab} data-testid={`event-tab-${eventTicker}`} data-tab-id={tabId} ref={root}>
      <ZoomBackdrop zoomed={zoom.zoomed} onClose={zoom.close} />
      <div className={s.header} data-testid="tab-header">
        {headline.map((part, i) => (
          <Fragment key={i}>
            <span className={i === 0 ? s.title : s.fact}>{i > 0 && i === headline.length - 1 && part === head.status ? <StatusWord word={part} /> : part}</span>
            {i === 0 && (
              <button
                type="button"
                className={`${s.star} ${starred ? s.starred : ''}`}
                aria-pressed={starred}
                aria-label="Favorite"
                title={starred ? 'Remove from favorites' : 'Add to favorites'}
                data-testid="tab-star"
                onClick={() => onToggleStar(head.title || '')}
              >
                <Icon icon={starred ? IconStarFilled : IconStar} size={16} />
              </button>
            )}
          </Fragment>
        ))}
      </div>

      <section className={zoomClass(`${s.section} ${s.outcomes}`, zoom.zoomed, 'Outcomes')} data-testid="tab-outcomes" aria-label="Outcomes">
        <h2 className={s.heading} onDoubleClick={() => zoom.toggle('Outcomes')}>Outcomes</h2>
        <ZoomButton name="Outcomes" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
        <div className={s.bodyFlush}>{outcomes()}</div>
      </section>

      <section className={zoomClass(`${s.section} ${s.candles}`, zoom.zoomed, 'Candles')} data-testid="tab-candles" aria-label="Candles">
        <div className={s.headingBar} onDoubleClick={() => zoom.toggle('Candles')}>
          <h2 className={s.headingWords}>{candlesTitle}</h2>
          {offersOutcomes(outcomeCount) && (
            <div className={s.choices} role="group" aria-label="Show" onDoubleClick={(e) => e.stopPropagation()}>
              <Button variant="chip" small className={s.choice} pressed={candles === 'market'} data-testid="candles-show-market" onClick={() => setCandlesChoice('market')}>
                This market
              </Button>
              <Button variant="chip" small className={s.choice} pressed={candles === 'outcomes'} data-testid="candles-show-outcomes" onClick={() => setCandlesChoice('outcomes')}>
                All outcomes
              </Button>
            </div>
          )}
        </div>
        <ZoomButton name="Candles" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
        <div className={s.bodyFlush}>
          {/* Kept mounted while the outcomes are shown, with no live bars, so the market's view comes back as it was left. */}
          <div className={s.candlesBody} hidden={candles === 'outcomes'}>
            <CandleChart
              ticker={selected}
              interval={interval}
              view={side}
              closeTs={selectedRow?.closeTs ?? null}
              openTs={selectedRow?.openTs ?? null}
              live={active && candles === 'market'}
              owner={owner}
              ownerStale={!account.available}
              orderActions={orderActions}
              onInterval={(i) => onTabState({ interval: i })}
              onView={(v) => onTabState({ view: v })}
            />
          </div>
          {candles === 'outcomes' && source && <OutcomesChart source={source} interval={interval} active={active} />}
        </div>
      </section>

      <section className={zoomClass(`${s.section} ${s.book}`, zoom.zoomed, 'Book')} data-testid="tab-book" aria-label="Book">
        <h2 className={s.heading} onDoubleClick={() => zoom.toggle('Book')}>Book</h2>
        <ZoomButton name="Book" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
        <div className={s.body}>
          {!selected ? (
            <div className={s.note}>Select an outcome.</div>
          ) : showBook(market) ? (
            <OrderBook book={market.book} feedLive={feedLive} no={side === 'no'} onNoChange={(no) => onTabState({ view: no ? 'no' : 'yes' })} />
          ) : (
            <div className={s.note} data-testid="book-note">
              {book.message || 'reading…'}
            </div>
          )}
        </div>
      </section>

      <section className={zoomClass(`${s.section} ${s.ticket}`, zoom.zoomed, 'Ticket')} data-testid="tab-ticket" aria-label="Ticket">
        <h2 className={s.heading} onDoubleClick={() => zoom.toggle('Ticket')}>Ticket</h2>
        <ZoomButton name="Ticket" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
        <div className={s.body}>
          {selected ? (
            <TicketPanel
              client={ticketClient}
              controller={controller}
              accountOrders={accountView?.orders ?? null}
              tabId={tabId}
              ticker={selected}
              yesBid={best.yesBid}
              yesAsk={best.yesAsk}
              active={active}
            />
          ) : (
            <div className={s.note}>Select an outcome to trade.</div>
          )}
        </div>
      </section>

      <section className={zoomClass(`${s.section} ${s.strategy}`, zoom.zoomed, 'Strategy')} data-testid="tab-strategy" aria-label="Strategy">
        <h2 className={s.heading} onDoubleClick={() => zoom.toggle('Strategy')}>Strategy</h2>
        <ZoomButton name="Strategy" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
        <div className={s.bodyFlush}>
          <PayoffPanel tab={{ tabId, eventTicker }} />
        </div>
      </section>

      <section className={zoomClass(`${s.section} ${s.event}`, zoom.zoomed, 'This event')} data-testid="tab-event" aria-label="This event">
        <h2 className={s.heading} onDoubleClick={() => zoom.toggle('This event')}>This event</h2>
        <ZoomButton name="This event" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
        <div className={s.body}>
          {marketsKnown ? (
            <AccountPanel client={sharedAccountClient} onOpen={select} eventMarkets={tickers} compact tabId={tabId} marks={eventMarks} />
          ) : (
            <div className={s.note} data-testid="event-note">
              Reading the event…
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
