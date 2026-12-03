/**
 * One event's tab (docs/screen.md, "The page"; decision 54), chart-first: a top bar across the tab (`EventTopBar.tsx`: the event's
 * headline and star, then the chart's controls) and the chart of the selected market filling the rest of the tab, or all the outcomes
 * together when the top bar's Show says so. Outcomes (the ladder, the grid or a one-row table, by the event's class), Book (of the
 * selected market) and This event are sections of the shell's side panel (`PanelSection`), shown while this tab is active; the tab keeps
 * owning their data, and a hidden tab's sections unmount their content, so nothing the page relies on is reported from inside them. A
 * hidden tab (`active: false`) stays mounted but its chart holds no live bars and its book none, so a hidden tab costs the core nothing it
 * can avoid; the event view and the account view stay, because the tab's contracts, P&L (the tab strip's) and stakes come from them.
 *
 * The tab reports to the page (shell/tab-registry.ts): its summary (`tabPnl`, marked stale while its prices or the account can't be
 * trusted) and its stakes, a position held and a resting order in its markets (both from the account view the tab holds, so they stay
 * current while the tab is hidden). The selected market, the YES or NO view and the chart interval belong to the
 * workspace (`onTabState`); the tab derives everything else. The choice between the selected market's candles and all the outcomes
 * together (`outcomes-chart-model.ts`) is the tab's view only, not saved with it.
 *
 * The tab places no orders (decision 53): the chart shows the owner's position, fills and resting orders from the read-only account view,
 * and the owner trades on Kalshi's own site.
 */
import type { AccountPosition, AccountView, ChartInterval, EventGridMarket, EventLiveView } from '@improvedbroccoli/protocol';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { liveClient, feedSnapshot, subscribeChannel } from '../channel';
import { CandleChart } from '../chart/CandleChart';
import { marketBest } from '../chart/market-best';
import { EventGridPanel } from '../EventGridPanel';
import { LadderPanel } from '../LadderPanel';
import { liveView } from '../live-market-state';
import { OrderBook } from '../OrderBook';
import { showBook } from '../order-book-model';
import { useTimeZone } from '../settings';
import { reportCloseTs, reportTabMarkets } from '../alerts/alerts-store';
import { reportStake, reportSummary, reportTabName } from '../shell/tab-registry';
import { sharedAccountClient } from '../shell/shared-account';
import { PanelSection } from '../shell/side-panel';
import { accountStakes } from '../account/account-model';
import { AccountPanel } from '../account/AccountPanel';
import { useLiveMarket } from '../use-live-market';
import { classifyEvent, stickyClass, type OutcomesKind } from './classify';
import { eventHeader } from './event-header';
import { EventTopBar } from './EventTopBar';
import { OutcomesChart } from './OutcomesChart';
import { candlesShow, offersOutcomes, outcomesSource, type CandlesChoice } from './outcomes-chart-model';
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

export function EventTab({ tabId, eventTicker, selectedMarket, view: side, interval, active, onTabState, starred, onToggleStar }: EventTabProps) {
  const { view, state } = useTabEvent(eventTicker);
  const zone = useTimeZone();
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

  // The Book follows the selected market. While hidden the tab holds no market subscription at all.
  const market = useLiveMarket(liveClient, active && selected ? selected : undefined);
  const book = liveView(market, feedLive, now);
  const best = marketBest(market, feedLive, now);

  // The account: positions in this event's markets give the tab's contracts and P&L (Kenning's decision 46) and its stakes (below).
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
    () => (accountView ? { orders: accountView.orders, positions: accountView.positions } : null),
    [accountView],
  );

  const holds = positions !== null && positions.some((p) => p.position !== 0 && tickers.includes(p.ticker));
  useEffect(() => {
    if (positions !== null && marketsKnown) reportStake(tabId, 'position', holds ? 'a position' : null);
  }, [tabId, holds, positions, marketsKnown]);
  // The resting orders in the event's markets are the tab's other stake (rules 4 and 10), reported here from the account view the tab
  // holds whether or not it is shown: This event's panel in the side panel unmounts while the tab is hidden, so it can't keep the stake
  // current. When the view can't tell (no view yet, an unreadable list) the last word keeps.
  useEffect(() => {
    if (!marketsKnown) return;
    const stake = accountStakes(accountView, tickers);
    if (stake !== undefined) reportStake(tabId, 'orders', stake);
  }, [tabId, marketsKnown, accountView, tickers]);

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

  // The candles area: the selected market's candles, or every outcome together, from the last ready view of this event.
  const [candlesChoice, setCandlesChoice] = useState<CandlesChoice>('market');
  const heldSource = useRef<EventLiveView | undefined>(undefined);
  const source = outcomesSource(view, heldSource.current, eventTicker);
  useEffect(() => {
    heldSource.current = source;
  }, [source]);
  const outcomeCount = source?.markets.length ?? 0;
  const candles = candlesShow(candlesChoice, outcomeCount);

  const head = eventHeader(view, now, zone);
  const headline = [head.title || eventTicker, head.subtitle, head.closes, head.status].filter((p): p is string => !!p);
  const single = markets.length === 1 ? markets[0] : undefined;

  const tabMode = { tabId, view, selected, onSelect: select, quoteSide: side };
  const outcomes = (): ReactElement => {
    if (kind === 'ladder') return <LadderPanel tab={tabMode} />;
    if (kind === 'grid') return <EventGridPanel tab={tabMode} />;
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
    <div className={s.tab} data-testid={`event-tab-${eventTicker}`} data-tab-id={tabId}>
      <EventTopBar
        headline={headline}
        status={head.status}
        starred={starred}
        onToggleStar={() => onToggleStar(head.title || '')}
        interval={interval}
        onInterval={(i) => onTabState({ interval: i })}
        view={side}
        onView={(v) => onTabState({ view: v })}
        show={{ offered: offersOutcomes(outcomeCount), choice: candles, onChoice: setCandlesChoice }}
      />

      <section className={`${s.section} ${s.candles}`} data-testid="tab-candles" aria-label="Candles">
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
              market={best}
            />
          </div>
          {candles === 'outcomes' && source && <OutcomesChart source={source} interval={interval} active={active} />}
        </div>
      </section>

      {/* The side panel's sections, in this order; each wrapper keeps the section's old test id and name, so it is found in the panel. */}
      <PanelSection id="outcomes" title="Outcomes">
        <div className={s.panelFlush} data-testid="tab-outcomes" aria-label="Outcomes">
          {outcomes()}
        </div>
      </PanelSection>

      <PanelSection id="book" title="Book">
        <div className={s.panelBody} data-testid="tab-book" aria-label="Book">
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
      </PanelSection>

      <PanelSection id="event" title="This event">
        <div className={s.panelBody} data-testid="tab-event" aria-label="This event">
          {marketsKnown ? (
            <AccountPanel client={sharedAccountClient} onOpen={select} eventMarkets={tickers} compact marks={eventMarks} />
          ) : (
            <div className={s.note} data-testid="event-note">
              Reading the event…
            </div>
          )}
        </div>
      </PanelSection>
    </div>
  );
}
