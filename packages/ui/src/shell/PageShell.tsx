/**
 * The page above the status line (docs/screen.md; Kenning's decision 50): the toolbar, the tab strip and the tab host. The host holds the pinned Account tab
 * and one event tab per open event, all mounted so their drafts and feeds survive, the hidden ones told `active: false` (rule 5). The
 * workspace model (workspace/workspace-model.ts) decides every tab rule; this wires it to the field, the strip, the keys and the dialogs.
 * A series picked in the search or the favorites opens the series panel over the strip and the host, the toolbar left free; following a
 * series has its own watch beside the favorites' (Kenning's decision 63). A perp's tab (the chart phase) reads through the data client's perp
 * reads while it is in view; hidden, it stays mounted and reads nothing, and its interval is kept with the tab. The side panel (decision 54)
 * stands at the right of the host, drawing the active tab's sections (side-panel.tsx), then the page's own on every tab: the Account (the
 * whole account, read-only, the active tab's markets first; not on the Account tab, which is the account), the Favorites and the
 * Detections. Its state is the workspace's and is saved with it.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isSavedName, MAX_SAVED_ITEMS, MAX_SAVED_NAME, MAX_WORKSPACE_TABS, type DataPage, type SeriesEventRow, type SeriesRef } from '@improvedbroccoli/protocol';
import { useInView } from '../account/account-extras';
import { AccountPanel } from '../account/AccountPanel';
import { AccountTab, type AccountTabProps } from '../account-tab/AccountTab';
import { forgetAlertTab, reportFavoriteStatus, setActiveTab } from '../alerts/alerts-store';
import { useAppSettings } from '../app-settings';
import { readPanel } from '../bridge';
import { chartSync } from '../chart/chart-sync';
import { IndicatorTemplatesContext, type IndicatorTemplates } from '../chart/IndicatorTemplates';
import { feedSnapshot, liveClient, subscribeChannel } from '../channel';
import { ConfirmDialog, PromptDialog } from '../controls/Dialog';
import { WindowEnvironment } from '../controls/WindowEnvironment';
import { getMarket, getPerpBook, getPerpCandles, getPerpFunding, getPerpMarket, getPerpPremium } from '../data';
import type { Timers } from '../data-port';
import { EventTab } from '../event-tab/EventTab';
import { lookEventStatus } from '../favorites/event-status';
import { createFavoritesWatch, favoriteChangeText, type FavoritesWatch } from '../favorites/favorites-watch';
import { FavoritesList, type FavoritesListProps } from '../favorites/FavoritesList';
import { useHeldByEvent } from '../favorites/held-by-event';
import { createSeriesWatch, lookSeriesOpenEvents, seriesNewEventText } from '../favorites/series-watch';
import type { PickerRow } from '../market-search';
import { PerpTab, type PerpTabData } from '../perp/PerpTab';
import { SeriesPanel } from '../series/SeriesPanel';
import { SettingsDialog } from '../settings/SettingsDialog';
import {
  alsoAnnounced,
  byIndex,
  clearHistory,
  duplicateTab,
  GRID_RECTS,
  deleteLayout,
  deleteTemplate,
  freeName,
  layoutTabs,
  openLayout,
  saveLayout,
  saveTemplate,
  replacedName,
  setGridShape,
  setSync,
  close,
  enterLabel,
  forgetOpened,
  isFavorite,
  isFavoritePerp,
  isSeriesFollowed,
  pick,
  recordOpened,
  removeFavoritePerps,
  removeFavorites,
  removeFavoritesByStatus,
  removeFollowedSeries,
  reopen,
  select,
  setFavoriteStatuses,
  setFavoritesOnly,
  setFavoritesSort,
  setPanel,
  setSeriesSeen,
  setSeriesSort,
  setTabState,
  step,
  toggleFavorite,
  toggleFavoritePerp,
  toggleSeriesFollow,
  type PickMode,
  type PickTarget,
  type Tab,
} from '../workspace/workspace-model';
import { DetectionsSection } from '../detections/DetectionsSection';
import { detections, useAnnounced, type GoTo } from '../detections/detections-store';
import { keyAction } from './keyboard';
import s from './PageShell.module.css';
import { PanelHostProvider, PanelSection, PanelTabScope, SidePanel } from './side-panel';
import { PanelRegistry } from './side-panel-registry';
import { sharedAccountClient } from './shared-account';
import { forgetTab, reportTabName, stakeOf, tabNameOf, useTabRegistry } from './tab-registry';
import { TabStrip } from './TabStrip';
import { Toolbar } from './Toolbar';
import { useWorkspace } from './use-workspace';
import { windowLink, type LinkOpen } from './window-link';

export interface PageShellProps {
  /** What the Account tab shows of the window's status (the key panel, the core and the channel); the shell adds the Open. */
  account: Omit<AccountTabProps, 'onOpen' | 'onOpenPerp'>;
  /** The feed says LIVE: the field's results are greyed when it doesn't. */
  feedLive: boolean;
  /**
   * The window this page is in (decision 54's 167a): the main window (the toolbar, the tabs and the panel), or the side panel's pop-out,
   * which draws the side panel alone, for the tab in view in the main window, and follows the main window's workspace.
   */
  windowKind?: DataPage;
}

type Confirm =
  | { kind: 'close'; tabId: string; ticker: string; stake: string }
  | { kind: 'make-room'; closeId: string; closeTicker: string; target: PickTarget; title: string }
  | { kind: 'delete-layout'; name: string };

/** What a perp tab reads through: the data client's perp reads. */
const perpData: PerpTabData = { getMarket: getPerpMarket, getCandles: getPerpCandles, getBook: getPerpBook, getFunding: getPerpFunding, getPremium: getPerpPremium };

/** A tab's ticker in the page's words: its event's, or its perp's. */
const tabTicker = (t: { eventTicker: string | null; perpTicker: string | null } | undefined): string => t?.eventTicker ?? t?.perpTicker ?? '';
const targetTicker = (p: PickTarget): string => ('perpTicker' in p ? p.perpTicker : p.eventTicker);

const shellTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** An event's status and title from the local catalog (Kenning's decision 58). */
const lookStatus = (eventTicker: string) => lookEventStatus(liveClient, eventTicker);

/** The Account tab's id (the workspace's): the side panel's Account section isn't shown there, since that tab is the account. */
const ACCOUNT_TAB_ID = 'account';

/** The markets the side panel's Account section lists first on the tab: a perp's ticker, an event's markets as its tab reported them. */
function tabMarkets(tab: Tab | undefined): string[] {
  if (tab?.kind === 'perp') return tab.perpTicker === null ? [] : [tab.perpTicker];
  if (tab?.kind === 'event') return Object.keys(tabNameOf(tab.id)?.labels ?? {});
  return [];
}

/**
 * The side panel's Account section (decision 54; the chart-first window's step 3): the whole account, read-only, compact, with the active
 * tab's markets first; positions valued as the Account tab's panel values them (names and live bids, asked for only while the section is
 * on screen: open, not folded, the panel not collapsed). It reads the tab registry, so the event tab's markets come as the tab reports them.
 */
function AccountSection({ tab, onOpen, onOpenPerp }: { tab: Tab | undefined; onOpen(ticker: string): void; onOpenPerp(ticker: string): void }) {
  useTabRegistry();
  const root = useRef<HTMLDivElement>(null);
  const inView = useInView(root);
  const feed = useSyncExternalStore(subscribeChannel, feedSnapshot, feedSnapshot);
  // The same list while the markets are the same (tickers hold no spaces), so the panel isn't handed a new one at every report.
  const key = tabMarkets(tab).join(' ');
  const first = useMemo(() => (key === '' ? [] : key.split(' ')), [key]);
  return (
    <div ref={root} className={s.panelBody} data-testid="panel-account">
      <AccountPanel
        client={sharedAccountClient}
        onOpen={onOpen}
        onOpenPerp={onOpenPerp}
        compact
        first={first}
        watch={{ client: liveClient, feedLive: feed?.state === 'live', inView }}
      />
    </div>
  );
}

/** No detector kinds (the Account tab's twins). */
const NO_KINDS: ReadonlySet<string> = new Set();

export function PageShell({ account, feedLive, windowKind = 'main' }: PageShellProps) {
  const w = useWorkspace(windowKind);
  const { ws } = w;
  // The contracts held per event, for the sort by contracts held and the held marks (Kenning's decision 63).
  const held = useHeldByEvent();
  const { replaceDefault } = useAppSettings().settings;
  const mode: PickMode = replaceDefault === 'new' ? 'new' : 'replace';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  /** The Save layout prompt is open (decision 60, 196a). */
  const [savingLayout, setSavingLayout] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // The series panel's series (Kenning's decision 63), and its layer, whose top is the tab strip's.
  const [series, setSeries] = useState<SeriesRef | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  // The side panel's pop-out (decision 54's 167a): the main window follows whether the panel is out, from main's word; with no pop-out calls
  // (a test's page) the panel is always docked.
  const panelApi = useMemo(() => readPanel(window as unknown as { improvedbroccoli?: unknown }), []);
  const [panelOut, setPanelOut] = useState(false);
  useEffect(() => {
    if (!panelApi || windowKind !== 'main') return undefined;
    let live = true;
    let changed = false;
    const off = panelApi.onState((out) => {
      changed = true;
      if (live) setPanelOut(out);
    });
    panelApi.state().then(
      (out) => {
        if (live && !changed && out !== null) setPanelOut(out);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [panelApi, windowKind]);
  // The side panel's registry (decision 54): which sections each tab has put in the panel. One per page, kept for its life.
  const panelRegistry = useRef<PanelRegistry<HTMLElement> | null>(null);
  panelRegistry.current ??= new PanelRegistry<HTMLElement>();
  const fieldRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  // Set on each mount, not only at creation: React's development mode mounts, unmounts and mounts again, and a flag left false by that
  // first unmount would drop every pick.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // What a tab owns goes with it: the registry's reports and the alerts' marks, for every tab that is no longer open.
  const known = useRef<Set<string>>(new Set());
  useEffect(() => {
    const now = new Set(ws.tabs.map((t) => t.id));
    for (const id of known.current) {
      if (!now.has(id)) {
        forgetTab(id);
        forgetAlertTab(id);
        detections.forgetTab(id);
      }
    }
    known.current = now;
  }, [ws.tabs]);

  // The tab in view is the one whose alerts leave no mark.
  useEffect(() => {
    setActiveTab(ws.activeId);
    return () => setActiveTab(null);
  }, [ws.activeId]);

  // A note about a pick that opened nothing fades.
  useEffect(() => {
    if (note === null) return;
    const id = setTimeout(() => setNote(null), 8000);
    return () => clearTimeout(id);
  }, [note]);

  /**
   * Rules 1 to 4 and 7's cap, for an event whose ticker is known or a perp. An event opened, or gone to, tops the search history
   * (Kenning's decision 58); a perp is not an event and stays out of it.
   */
  const placeTarget = useCallback(
    (target: PickTarget, override: boolean, as: PickMode, title = ''): void => {
      const r = pick(w.get(), target, as, override, stakeOf);
      if (r.outcome.kind === 'offer-close') {
        const closing = w.get().tabs.find((t) => t.id === (r.outcome as { closeId: string }).closeId);
        setConfirm({ kind: 'make-room', closeId: r.outcome.closeId, closeTicker: tabTicker(closing), target, title });
      } else if (r.outcome.kind === 'full') {
        setNote(`All ${MAX_WORKSPACE_TABS} tabs have something at stake, so nothing opened. Close one first.`);
      } else {
        setNote(null);
        w.set('perpTicker' in target ? r.ws : recordOpened(r.ws, { eventTicker: target.eventTicker, title }));
      }
    },
    [w],
  );
  const place = useCallback(
    (eventTicker: string, market: string | null, override: boolean, as: PickMode, title = ''): void => placeTarget({ eventTicker, market }, override, as, title),
    [placeTarget],
  );

  /** A perp picked in the field: its open tab comes forward, or the tab in view is replaced, or a new one opens, as for an event. */
  const openPerp = useCallback(
    (ticker: string, override: boolean): void => {
      if (!w.ready) {
        setNote('Still reading your tabs');
        return;
      }
      placeTarget({ perpTicker: ticker }, override, mode);
    },
    [w, placeTarget, mode],
  );

  /**
   * A market picked in the field or opened from the Account tab: its event is read, then the model decides. An event's row (`eventRow`)
   * picks no market when that event's tab is already open, so the tab keeps its selection; otherwise it opens on the row's busiest market.
   */
  const openMarket = useCallback(
    (ticker: string, override: boolean, eventRow = false): void => {
      if (!w.ready) {
        setNote('Still reading your tabs');
        return;
      }
      setNote(null);
      getMarket(ticker, false).promise.then(
        ({ market }) => {
          if (!mounted.current) return;
          const open = w.get().tabs.some((t) => t.kind === 'event' && t.eventTicker === market.eventTicker);
          place(market.eventTicker, eventRow && open ? null : ticker, override, mode, market.eventTitle ?? '');
        },
        () => {
          if (mounted.current) setNote(`Couldn't read ${ticker}.`);
        },
      );
    },
    [w, place, mode],
  );

  /** An event from the search history or the favorites (Kenning's decision 58): its open tab comes forward with its selection; a new tab opens on
   *  the event's busiest market, as a search's event row does. */
  const openEvent = useCallback(
    (eventTicker: string, override: boolean): void => {
      if (!w.ready) {
        setNote('Still reading your tabs');
        return;
      }
      const now = w.get();
      const ref = [...now.history, ...now.favorites].find((e) => e.eventTicker === eventTicker);
      const title = ref?.title ?? '';
      // An open tab comes forward with its own selection.
      if (now.tabs.some((t) => t.kind === 'event' && t.eventTicker === eventTicker)) {
        place(eventTicker, null, override, mode, title);
        return;
      }
      // A new tab opens on the event's busiest market, as a search's event row does: with none selected its chart drew nothing (the
      // owner, 2026-11-25). The catalog's search lists the event's markets busiest first; if it can't answer, the tab opens with none.
      setNote(null);
      liveClient.request({ type: 'search', text: eventTicker, limit: 100 }, 'search-result').then(
        (reply) => {
          if (!mounted.current) return;
          const busiest = reply.hits.find((h) => h.eventTicker === eventTicker);
          place(eventTicker, busiest?.ticker ?? null, override, mode, title || (busiest?.eventTitle ?? ''));
        },
        () => {
          if (mounted.current) place(eventTicker, null, override, mode, title);
        },
      );
    },
    [w, place, mode],
  );

  // The favorites' statuses, from the catalog each minute (Kenning's decision 58): a change is a quiet alert.
  // Each favorite's close from the watch's latest look, for its "closes" text and the sort by close (Kenning's decision 63).
  const [closes, setCloses] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  const watch = useRef<FavoritesWatch | null>(null);
  const { get: getWs, set: setWs, ready } = w;
  // The watches are the main window's: the pop-out takes what they find with the workspace, and raises no alert of its own.
  const watching = ready && windowKind === 'main';
  useEffect(() => {
    if (!watching) return undefined;
    const fw = createFavoritesWatch({
      favorites: () => getWs().favorites,
      look: lookStatus,
      apply: (seen) => {
        const r = setFavoriteStatuses(getWs(), seen);
        if (r.ws !== getWs()) setWs(r.ws);
        if (mounted.current) {
          setCloses((prev) => {
            let next: Map<string, number | null> | null = null;
            for (const [ticker, look] of seen) {
              if (prev.has(ticker) && prev.get(ticker) === look.closeTs) continue;
              next ??= new Map(prev);
              next.set(ticker, look.closeTs);
            }
            return next ?? prev;
          });
        }
        return r.changes;
      },
      onChange: (change) => reportFavoriteStatus(favoriteChangeText(change)),
      timers: shellTimers,
    });
    watch.current = fw;
    fw.start();
    return () => {
      fw.stop();
      if (watch.current === fw) watch.current = null;
    };
  }, [watching, getWs, setWs]);

  // Followed series' open events, from the catalog each minute (Kenning's decision 63): a new one is a quiet alert.
  const seriesWatch = useRef<ReturnType<typeof createSeriesWatch> | null>(null);
  useEffect(() => {
    if (!watching) return undefined;
    const sw = createSeriesWatch({
      series: () => getWs().favoriteSeries,
      look: (t) => lookSeriesOpenEvents(liveClient, t),
      apply: (seen) => {
        const r = setSeriesSeen(getWs(), seen);
        if (r.ws !== getWs()) setWs(r.ws);
        return r.changes;
      },
      onChange: (c) => reportFavoriteStatus(seriesNewEventText(c)),
      timers: shellTimers,
    });
    seriesWatch.current = sw;
    sw.start();
    return () => {
      sw.stop();
      if (seriesWatch.current === sw) seriesWatch.current = null;
    };
  }, [watching, getWs, setWs]);

  /** The panel's Follow: follows or unfollows the series; at 20 a new one is refused with a note. */
  /** A saved layout opened from the layout menu (decision 60, 196a); with too few tabs free, nothing opens and the note says so. */
  const openSaved = useCallback(
    (name: string): void => {
      const layout = w.get().layouts.find((l) => l.name === name);
      if (!layout) return;
      const r = openLayout(w.get(), layout);
      if (r.outcome.kind === 'no-room') {
        const { opens, fit } = r.outcome;
        setNote(`“${name}” opens ${opens} new tab${opens === 1 ? '' : 's'} and ${fit === 0 ? 'no more fit' : `only ${fit} more fit${fit === 1 ? 's' : ''}`}, so nothing opened. Close a tab first.`);
        return;
      }
      setNote(null);
      w.set(r.ws);
    },
    [w],
  );

  const toggleSeries = useCallback(
    (ref: SeriesRef, title: string): void => {
      const r = toggleSeriesFollow(w.get(), { seriesTicker: ref.seriesTicker, title });
      if (r.outcome === 'full') {
        setNote('20 series followed already: remove one first.');
        return;
      }
      w.set(r.ws);
      if (r.outcome === 'added') seriesWatch.current?.poke();
    },
    [w],
  );

  /** An event row of the panel: the panel closes; an open tab comes forward with its selection, a new one opens on the row's busiest market. */
  const placeSeriesEvent = useCallback(
    (eventTicker: string, busiest: string | null, title: string, override: boolean): void => {
      if (!w.ready) {
        setNote('Still reading your tabs');
        return;
      }
      setNote(null);
      const open = w.get().tabs.some((t) => t.kind === 'event' && t.eventTicker === eventTicker);
      place(eventTicker, open ? null : busiest, override, mode, title);
    },
    [w, place, mode],
  );

  // Opening is the main window's (window-link.ts): in the pop-out, what the owner opens is asked of the main window, which opens it as a
  // pick of its own, with its own tabs' stakes and its own dialogs. Null in the main window, which opens it itself.
  const link = useMemo(() => windowLink(), []);
  const askMain = useMemo(() => (windowKind === 'panel' && link ? (open: LinkOpen) => link.post({ kind: 'open', open }) : null), [windowKind, link]);

  const openSeriesEvent = useCallback(
    (row: SeriesEventRow, override: boolean): void => {
      setSeries(null);
      if (askMain) askMain({ what: 'series-event', eventTicker: row.eventTicker, market: row.busiestTicker, title: row.title, override });
      else placeSeriesEvent(row.eventTicker, row.busiestTicker, row.title, override);
    },
    [askMain, placeSeriesEvent],
  );
  /** A position's market (`market`), a perp or a favorite event, opened from the side panel's sections: in the pop-out, by the main window. */
  const openFromPanel = useCallback(
    (what: 'market' | 'perp' | 'event', ticker: string, override: boolean): void => {
      if (askMain) askMain({ what, ticker, override });
      else if (what === 'market') openMarket(ticker, override);
      else if (what === 'perp') openPerp(ticker, override);
      else openEvent(ticker, override);
    },
    [askMain, openMarket, openPerp, openEvent],
  );

  // A detector's hit clicked in the Detections section (decision 55): its tab comes forward and its chart, once shown, scrolls to the bar.
  // In the pop-out it is asked of the main window, whose charts these are.
  const announced = useAnnounced();
  const goToHit = useCallback(
    (hit: GoTo): void => {
      if (windowKind === 'panel') {
        link?.post({ kind: 'goto', hit: { tabId: hit.tabId, ticker: hit.ticker, interval: hit.interval, time: hit.time } });
        return;
      }
      if (!w.get().tabs.some((t) => t.id === hit.tabId)) return;
      detections.requestGoTo(hit);
      w.set(select(w.get(), hit.tabId));
    },
    [windowKind, link, w],
  );

  // The main window opens what the pop-out asks for, goes to the hits it asks for, and answers its ask with the favorites' close times and the
  // announced hits (the workspace is use-workspace's).
  const fromPanel = useRef({ openFromPanel, placeSeriesEvent, closes, goToHit });
  fromPanel.current = { openFromPanel, placeSeriesEvent, closes, goToHit };
  useEffect(() => {
    if (windowKind !== 'main' || !link) return undefined;
    return link.listen((m) => {
      const f = fromPanel.current;
      if (m.kind === 'ask') {
        link.post({ kind: 'closes', closes: [...f.closes] });
        link.post({ kind: 'hits', hits: [...detections.snapshot()] });
      } else if (m.kind === 'goto') f.goToHit(m.hit);
      else if (m.kind === 'open') {
        const o = m.open;
        if (o.what === 'series-event') f.placeSeriesEvent(o.eventTicker, o.market, o.title, o.override);
        else f.openFromPanel(o.what, o.ticker, o.override);
      }
    });
  }, [windowKind, link]);
  // The favorites' close times: the main window's watch finds them and posts them; the pop-out takes them.
  useEffect(() => {
    if (windowKind === 'main') link?.post({ kind: 'closes', closes: [...closes] });
  }, [windowKind, link, closes]);
  // The announced hits likewise: the main window's charts announce them, and the pop-out lists what it posts.
  useEffect(() => {
    if (windowKind === 'main') link?.post({ kind: 'hits', hits: [...announced] });
  }, [windowKind, link, announced]);
  useEffect(() => {
    if (windowKind !== 'panel' || !link) return undefined;
    return link.listen((m) => {
      if (m.kind === 'closes' && mounted.current) setCloses(new Map(m.closes));
      else if (m.kind === 'hits') detections.replaceAll(m.hits);
    });
  }, [windowKind, link]);

  // The panel's layer starts where the tab strip does, so it covers the strip and the host and leaves the toolbar (and the field) free.
  // While it is open the strip and the host are inert, so focus can't reach the tab's buttons underneath; the strip is TabStrip's own
  // element, so its attribute is set here. The top is set again when the window resizes.
  const panelOpen = series !== null;
  useLayoutEffect(() => {
    if (!panelOpen) return undefined;
    const strip = shellRef.current?.querySelector('[data-testid="tab-strip"]');
    const setTop = (): void => {
      const layer = layerRef.current;
      if (layer) layer.style.top = `${strip instanceof HTMLElement ? strip.offsetTop : 0}px`;
    };
    setTop();
    if (strip instanceof HTMLElement) strip.inert = true;
    window.addEventListener('resize', setTop);
    return () => {
      window.removeEventListener('resize', setTop);
      if (strip instanceof HTMLElement) strip.inert = false;
    };
  }, [panelOpen]);

  /** The tab header's star: stars or unstars the event; at 50 a new one is refused with a note. */
  const toggleStar = useCallback(
    (eventTicker: string, title: string): void => {
      const r = toggleFavorite(w.get(), { eventTicker, title });
      if (r.outcome === 'full') {
        setNote('50 favorites already: remove one first.');
        return;
      }
      w.set(r.ws);
      if (r.outcome === 'added') watch.current?.poke();
    },
    [w],
  );

  /** A perp tab's star (the owner, 2026-12-03): stars or unstars the perp; at 50 a new one is refused with a note. A perp has no status to watch. */
  const toggleStarPerp = useCallback(
    (ticker: string, title: string): void => {
      const r = toggleFavoritePerp(w.get(), { ticker, title });
      if (r.outcome === 'full') {
        setNote('50 favorite perps already: remove one first.');
        return;
      }
      w.set(r.ws);
    },
    [w],
  );

  const closeNow = useCallback(
    (tabId: string): void => {
      w.set(close(w.get(), tabId));
    },
    [w],
  );

  /** Rule 10: closing a tab with something at stake asks once, naming it. */
  const closeTab = useCallback(
    (tabId: string): void => {
      const tab = w.get().tabs.find((t) => t.id === tabId);
      if (!tab || tab.kind === 'account') return;
      const stake = stakeOf(tabId);
      if (stake === null) closeNow(tabId);
      else setConfirm({ kind: 'close', tabId, ticker: tabTicker(tab), stake });
    },
    [w, closeNow],
  );

  // Rule 11's window keys. They place no order. While a dialog is open they wait, and while the series panel is open all but the field's.
  const handlers = useRef({ closeTab, dialog: false, panel: false });
  handlers.current = { closeTab, dialog: confirm !== null || savingLayout || settingsOpen, panel: series !== null };
  useEffect(() => {
    // The window keys move the main window's tabs: the pop-out has none to move.
    if (windowKind !== 'main') return undefined;
    const onKey = (e: KeyboardEvent): void => {
      const a = keyAction(e);
      if (a === null || handlers.current.dialog) return;
      // The series panel covers the tabs, so only the field's focus key still works; the panel handles its own Escape.
      if (handlers.current.panel && a.kind !== 'focus-field') return;
      e.preventDefault();
      if (a.kind === 'focus-field') {
        fieldRef.current?.focus();
        fieldRef.current?.select();
      } else if (a.kind === 'step') w.set(step(w.get(), a.dir));
      else if (a.kind === 'go') w.set(byIndex(w.get(), a.n));
      else if (a.kind === 'reopen') w.set(reopen(w.get()));
      else if (a.kind === 'close') handlers.current.closeTab(w.get().activeId);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [w, windowKind]);

  const hint = (row: PickerRow | null, override: boolean): string =>
    enterLabel(ws, row?.kind === 'perp' ? { perpTicker: row.ticker } : { eventTicker: row?.event ?? '' }, mode, override, stakeOf);

  // The side panel's Favorites section (the list was the toolbar star's dropdown, Kenning's decision 58).
  const favorites: FavoritesListProps = {
    perps: ws.favoritePerps,
    onOpenPerp: (t, override) => {
      setSeries(null);
      openFromPanel('perp', t, override);
    },
    onRemovePerps: (tickers) => w.set(removeFavoritePerps(w.get(), tickers)),
    favorites: ws.favorites,
    onOpen: (t, override) => {
      setSeries(null);
      openFromPanel('event', t, override);
    },
    onRemove: (tickers) => w.set(removeFavorites(w.get(), tickers)),
    onRemoveByStatus: (statuses) => w.set(removeFavoritesByStatus(w.get(), statuses)),
    series: ws.favoriteSeries,
    onOpenSeries: setSeries,
    onRemoveSeries: (t) => w.set(removeFollowedSeries(w.get(), t)),
    sort: ws.favoritesSort,
    onSort: (sort) => w.set(setFavoritesSort(w.get(), sort)),
    only: ws.favoritesOnly,
    onOnly: (only) => w.set(setFavoritesOnly(w.get(), only)),
    closes,
    held,
  };
  const activeTab = ws.tabs.find((t) => t.id === ws.activeId);

  // `/` (the Indicators dialog, decision 55) waits as the window keys do: while a dialog or the series panel is open.
  // The grid (decision 60): its cells' tabs in view, each in its place, a cell with no tab saying so; the Account tab in view shows alone.
  const gridded = ws.grid.shape !== 'one' && activeTab?.kind !== 'account';
  // The sync switches (decision 60, 195a) given to the page's hub, which the charts in view join.
  useEffect(() => chartSync.set(ws.sync), [ws.sync]);
  // The indicator templates (decision 60, 197a), for every chart's Templates menu.
  const templates = useMemo<IndicatorTemplates>(
    () => ({ templates: ws.templates, save: (name, list) => w.set(saveTemplate(w.get(), name, list)), remove: (name) => w.set(deleteTemplate(w.get(), name)) }),
    [ws.templates, w],
  );
  const keysHeld = confirm !== null || savingLayout || settingsOpen || series !== null;
  /** A perp or event tab's component; `panelOnly` in the pop-out, where it draws only its side panel sections. */
  /** `active`: the tab last clicked (the keys and the side panel are its); `shown`: in view (a grid's cell, or the one in view), reading. */
  const tabView = (t: (typeof ws.tabs)[number], active: boolean, panelOnly: boolean, shown: boolean = active) =>
    t.kind === 'perp' ? (
      <PerpTab
        tabId={t.id}
        ticker={t.perpTicker as string}
        interval={t.interval}
        onInterval={(interval) => w.set(setTabState(w.get(), t.id, { interval }))}
        chartType={t.chartType}
        onChartType={(chartType) => w.set(setTabState(w.get(), t.id, { chartType }))}
        indicators={t.indicators}
        onIndicators={(indicators) => w.set(setTabState(w.get(), t.id, { indicators }))}
        indicatorKey={active && !panelOnly && !keysHeld}
        detectors={t.detectors}
        shown={shown}
        data={perpData}
        onTitle={(title) => reportTabName(t.id, title, [])}
        starred={isFavoritePerp(ws, t.perpTicker as string)}
        onToggleStar={(title) => toggleStarPerp(t.perpTicker as string, title)}
        panelOnly={panelOnly}
      />
    ) : (
      <EventTab
        tabId={t.id}
        eventTicker={t.eventTicker as string}
        selectedMarket={t.selectedMarket}
        view={t.view}
        interval={t.interval}
        chartType={t.chartType}
        indicators={t.indicators}
        indicatorKey={active && !panelOnly && !keysHeld}
        detectors={t.detectors}
        active={shown}
        onTabState={(patch) => w.set(setTabState(w.get(), t.id, patch))}
        starred={isFavorite(ws, t.eventTicker as string)}
        onToggleStar={(title) => toggleStar(t.eventTicker as string, title)}
        panelOnly={panelOnly}
      />
    );

  /* The page's own sections, on every tab after the tab's own, in this order (the registry keeps the order they register in). */
  const sharedSections = (
    <>
      <PanelSection shared except={ACCOUNT_TAB_ID} id="account" title="Account" size={2}>
        <AccountSection tab={activeTab} onOpen={(ticker) => openFromPanel('market', ticker, false)} onOpenPerp={(ticker) => openFromPanel('perp', ticker, false)} />
      </PanelSection>
      <PanelSection shared id="favorites" title="Favorites" size={2}>
        <div className={s.panelFlush} data-testid="panel-favorites">
          <FavoritesList {...favorites} />
        </div>
      </PanelSection>
      <PanelSection shared id="detections" title="Detections" size={2}>
        <DetectionsSection
          detectors={activeTab && activeTab.kind !== 'account' ? activeTab.detectors : null}
          onDetectors={(next) => {
            if (activeTab && activeTab.kind !== 'account') w.set(setTabState(w.get(), activeTab.id, { detectors: next }));
          }}
          announced={announced}
          onGoTo={goToHit}
          alsoOn={activeTab ? alsoAnnounced(ws, activeTab.id) : NO_KINDS}
        />
      </PanelSection>
    </>
  );

  const seriesLayer =
    series !== null ? (
      <div ref={layerRef} className={s.seriesLayer} data-testid="series-layer">
        <SeriesPanel
          key={series.seriesTicker}
          series={series}
          followed={isSeriesFollowed(ws, series.seriesTicker)}
          onToggleFollow={(title) => toggleSeries(series, title)}
          isStarred={(t) => isFavorite(ws, t)}
          onToggleStar={toggleStar}
          onOpenEvent={openSeriesEvent}
          onClose={() => setSeries(null)}
          sort={ws.seriesSort}
          onSort={(sort) => w.set(setSeriesSort(w.get(), sort))}
          held={held}
        />
      </div>
    ) : null;

  const dialogs = (
    <>
      {confirm?.kind === 'close' ? (
        <ConfirmDialog
          title={`Close ${confirm.ticker}?`}
          message={`${confirm.ticker} has ${confirm.stake}. Closing the tab cancels nothing: whatever is on Kalshi stays there.`}
          confirmLabel="Close tab"
          danger
          onConfirm={() => {
            closeNow(confirm.tabId);
            setConfirm(null);
          }}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
      {confirm?.kind === 'delete-layout' ? (
        <ConfirmDialog
          title="Delete this layout?"
          message={`The layout “${confirm.name}” is deleted. Its tabs stay open.`}
          confirmLabel="Delete"
          danger
          onConfirm={() => {
            w.set(deleteLayout(w.get(), confirm.name));
            setConfirm(null);
          }}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
      {savingLayout ? (
        <PromptDialog
          title="Save layout"
          label="Name"
          initial={freeName('Layout', ws.layouts.map((l) => l.name))}
          confirmLabel="Save"
          validate={(text) => {
            const name = text.trim();
            if (name === '') return 'Give the layout a name.';
            if (!isSavedName(name)) return `A name is at most ${MAX_SAVED_NAME} characters, with no control characters.`;
            if (ws.layouts.length >= MAX_SAVED_ITEMS && !ws.layouts.some((l) => l.name.toLowerCase() === name.toLowerCase())) return `${MAX_SAVED_ITEMS} layouts are saved: delete one first.`;
            return undefined;
          }}
          note={(text) => {
            const old = replacedName(text, ws.layouts.map((l) => l.name));
            return old === undefined ? undefined : `Replaces the saved layout “${old}”.`;
          }}
          onSubmit={(text) => {
            w.set(saveLayout(w.get(), text.trim()));
            setSavingLayout(false);
          }}
          onCancel={() => setSavingLayout(false)}
        />
      ) : null}
      {confirm?.kind === 'make-room' ? (
        <ConfirmDialog
          title="Close a tab to make room?"
          message={`${MAX_WORKSPACE_TABS} tabs are open. Close ${confirm.closeTicker}, the one you looked at longest ago with nothing at stake, and open ${targetTicker(confirm.target)}?`}
          confirmLabel={`Close ${confirm.closeTicker}`}
          onConfirm={() => {
            const c = confirm;
            setConfirm(null);
            // Only if it is still free: closing a tab with something at stake is rule 10's question, not this one's.
            if (stakeOf(c.closeId) === null) {
              w.set(close(w.get(), c.closeId));
              placeTarget(c.target, false, 'new', c.title);
            } else setNote(`${c.closeTicker} has something at stake now, so nothing was closed.`);
          }}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
    </>
  );

  // The side panel's pop-out (decision 54's 167a): the panel alone, filling the window, for the tab in view in the main window. That tab is
  // drawn hidden, panel only, so its sections read their data on this window's own channel; nothing shows until the main window's workspace
  // arrives.
  if (windowKind === 'panel') {
    return (
      <WindowEnvironment>
        <div ref={shellRef} className={s.shell} data-testid="page-shell" data-window="panel">
          {!w.ready ? (
            <p className={s.quiet} role="status">
              Waiting for the main window…
            </p>
          ) : null}
          {note !== null ? (
            <p className={s.quiet} role="status">
              {note}
            </p>
          ) : null}
          <PanelHostProvider registry={panelRegistry.current} activeTabId={ws.activeId}>
            <div hidden>
              {w.ready && activeTab && activeTab.kind !== 'account' ? (
                <PanelTabScope key={activeTab.id} tabId={activeTab.id}>
                  {tabView(activeTab, true, true)}
                </PanelTabScope>
              ) : null}
            </div>
            <div className={s.row}>
              <SidePanel
                registry={panelRegistry.current}
                activeTabId={ws.activeId}
                state={ws.panel}
                onChange={(panel) => w.set(setPanel(w.get(), panel))}
                place="window"
                onDock={() => panelApi?.close()}
              />
            </div>
            {sharedSections}
          </PanelHostProvider>
          {seriesLayer}
          {dialogs}
        </div>
      </WindowEnvironment>
    );
  }

  return (
    <WindowEnvironment>
      <div ref={shellRef} className={s.shell} data-testid="page-shell">
        <Toolbar
          hint={hint}
          onPick={(ticker, override, eventRow) => {
            setSeries(null);
            openMarket(ticker, override, eventRow);
          }}
          onSeries={setSeries}
          onPerp={(ticker, override) => {
            setSeries(null);
            openPerp(ticker, override);
          }}
          ready={w.ready}
          fieldRef={fieldRef}
          note={note}
          feedLive={feedLive}
          onOpenSettings={() => setSettingsOpen(true)}
          history={{
            entries: ws.history,
            look: lookStatus,
            onOpen: (t, override) => {
              setSeries(null);
              openEvent(t, override);
            },
            onForget: (t) => w.set(forgetOpened(w.get(), t)),
            onClear: () => w.set(clearHistory(w.get())),
          }}
        />
        <TabStrip
          tabs={ws.tabs}
          activeId={ws.activeId}
          onSelect={(id) => w.set(select(w.get(), id))}
          onClose={closeTab}
          onDuplicate={(id) => w.set(duplicateTab(w.get(), id))}
          shape={ws.grid.shape}
          onShape={(shape) => w.set(setGridShape(w.get(), shape))}
          sync={ws.sync}
          onSync={(which, on) => w.set(setSync(w.get(), which, on))}
          layouts={ws.layouts.map((l) => l.name)}
          canSaveLayout={layoutTabs(ws).length > 0}
          onSaveLayout={() => setSavingLayout(true)}
          onOpenLayout={openSaved}
          onDeleteLayout={(name) => setConfirm({ kind: 'delete-layout', name })}
        />
        <IndicatorTemplatesContext.Provider value={templates}>
          <PanelHostProvider registry={panelRegistry.current} activeTabId={ws.activeId} elsewhere={panelOut}>
            <div className={s.row} inert={panelOpen}>
              <div className={s.host}>
                {ws.tabs.map((t) => {
                  const active = t.id === ws.activeId;
                  const cell = gridded ? ws.grid.cells.indexOf(t.id) : active ? 0 : -1;
                  const rect = cell >= 0 ? (gridded ? GRID_RECTS[ws.grid.shape] : GRID_RECTS.one)[cell] : undefined;
                  return (
                    <div
                      key={t.id}
                      className={`${s.pane} ${gridded ? s.cell : ''} ${gridded && active ? s.focused : ''}`}
                      hidden={rect === undefined}
                      style={rect ? { left: `${rect.left}%`, top: `${rect.top}%`, width: `${rect.width}%`, height: `${rect.height}%` } : undefined}
                      data-tab-id={t.id}
                      data-tab-active={active ? '' : undefined}
                      data-cell={gridded && cell >= 0 ? cell : undefined}
                      // A press in another cell makes its tab the one last clicked: the keys and the side panel go to it.
                      onPointerDownCapture={gridded && !active ? () => w.set(select(w.get(), t.id)) : undefined}
                    >
                      <PanelTabScope tabId={t.id}>
                        {t.kind === 'account' ? (
                          <AccountTab {...account} onOpen={(ticker) => openMarket(ticker, false)} onOpenPerp={(ticker) => openPerp(ticker, false)} />
                        ) : (
                          tabView(t, active, false, rect !== undefined)
                        )}
                      </PanelTabScope>
                    </div>
                  );
                })}
                {gridded &&
                  GRID_RECTS[ws.grid.shape].slice(ws.grid.cells.length).map((r, i) => (
                    <div
                      key={`empty-${ws.grid.cells.length + i}`}
                      className={`${s.pane} ${s.cell} ${s.empty}`}
                      style={{ left: `${r.left}%`, top: `${r.top}%`, width: `${r.width}%`, height: `${r.height}%` }}
                      data-testid="grid-empty"
                    >
                      <p className={s.quiet}>A tab opened shows here.</p>
                    </div>
                  ))}
              </div>
              <SidePanel
                registry={panelRegistry.current}
                activeTabId={ws.activeId}
                state={ws.panel}
                onChange={(panel) => w.set(setPanel(w.get(), panel))}
                place={panelOut ? 'out' : 'docked'}
                onPopOut={panelApi ? () => panelApi.open() : undefined}
                onDock={() => panelApi?.close()}
              />
            </div>
            {sharedSections}
          </PanelHostProvider>
        </IndicatorTemplatesContext.Provider>
        {seriesLayer}
        <SettingsDialog
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onShowAccountTab={() => {
            setSettingsOpen(false);
            setSeries(null);
            w.set(select(w.get(), 'account'));
          }}
        />
        {dialogs}
      </div>
    </WindowEnvironment>
  );
}
