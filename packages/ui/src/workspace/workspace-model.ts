/**
 * The workspace's tabs, as a pure model: the pinned Account tab, the event tabs and the perp tabs (the chart phase), the rules for a pick
 * (docs/screen.md, rules 1 to 4, 7's cap, 10 and 11), the closed stack and the keyboard's moves. A perp tab is keyed by its perp's ticker and
 * keeps its interval; it is picked, replaced, closed, reopened and counted in the cap as an event tab is. Each event and perp tab keeps its
 * own interval, indicators and detectors (decision 55, 170b); a new tab, or one a pick replaces, starts with the interval and the
 * indicators of the chart tab viewed last and no detector switched on (the owner, 2026-12-03: a tab's switches are its own, and a new
 * tab follows the interval in use). No React, no I/O: the page keeps a `WorkspaceState` and saves `toSaved`.
 */
import {
  MAX_EVENT_TITLE_LENGTH,
  MAX_FAVORITE_PERPS,
  MAX_FAVORITE_SERIES,
  MAX_SAVED_ITEMS,
  MAX_SAVED_NAME,
  MAX_SERIES_SEEN,
  MAX_WORKSPACE_FAVORITES,
  MAX_WORKSPACE_HISTORY,
  MAX_WORKSPACE_TABS,
  GRID_CELLS,
  type ChartInterval,
  type ChartType,
  type GridShape,
  type FavoriteStatus,
  type FavoritesOnly,
  type FavoritesSort,
  type SeriesPanelSort,
  type SeriesRef,
  type Workspace,
  type WorkspaceEventRef,
  type WorkspaceFavorite,
  type WorkspaceDetector,
  type WorkspaceFavoritePerp,
  type WorkspaceFavoriteSeries,
  type WorkspaceIndicator,
  type WorkspaceLayout,
  type WorkspaceTab,
  type WorkspaceTemplate,
} from '@improvedbroccoli/protocol';
import { fromSaved as panelFromSaved, toSaved as panelToSaved, type SidePanelState } from '../shell/side-panel-model';

export interface Tab {
  id: string;
  kind: 'account' | 'event' | 'perp';
  /** An event tab's event; null for the Account tab and a perp tab. */
  eventTicker: string | null;
  /** A perp tab's perp; null for the Account tab and an event tab. */
  perpTicker: string | null;
  selectedMarket: string | null;
  view: 'yes' | 'no';
  interval: ChartInterval;
  /** The tab's indicators (decision 55, 170b), as saved, in the order added; none on the Account tab. */
  indicators: readonly WorkspaceIndicator[];
  /** The tab's detectors' switches (decision 55), as saved; none on the Account tab. */
  detectors: readonly WorkspaceDetector[];
  /** Its chart's type (decision 59, 190a); candles on the Account tab. */
  chartType: ChartType;
  lastViewedSeq: number;
}
export interface WorkspaceState {
  tabs: Tab[];
  activeId: string;
  /** Newest last, at most MAX_CLOSED, one per event. */
  closed: Tab[];
  seq: number;
  /** The events opened, newest first, at most 20 (Kenning's decision 58). */
  history: WorkspaceEventRef[];
  /** The starred events, newest first, at most 50 (Kenning's decision 58). */
  favorites: WorkspaceFavorite[];
  /** The series followed, newest first, at most 20 (Kenning's decision 63). */
  favoriteSeries: WorkspaceFavoriteSeries[];
  /** The starred perps, newest first, at most 50 (the owner, 2026-12-03). */
  favoritePerps: WorkspaceFavoritePerp[];
  /** The favorites list's order (Kenning's decision 63, point 5); 'added' when never chosen. */
  favoritesSort: FavoritesSort;
  /** The series panel's order (Kenning's decision 63, point 5); 'kalshi' when never chosen. */
  seriesSort: SeriesPanelSort;
  /** The favorites list's one group shown (Kenning's decision 63, point 6); null when both are. */
  favoritesOnly: FavoritesOnly | null;
  /** The side panel's state (decision 54): collapsed, its width, the sections folded shut. */
  panel: SidePanelState;
  /** The layout's grid (decision 60, 193a, 194a): its shape, and the event and perp tabs in its cells in their order (none for one). */
  grid: { shape: GridShape; cells: readonly string[] };
  /** The grid's sync switches (decision 60, 195a): the crosshair's time and the span of time shown followed from chart to chart; off to start. */
  sync: { crosshair: boolean; range: boolean };
  /** The saved layouts (decision 60, 196a), the latest saved first. */
  layouts: readonly WorkspaceLayout[];
  /** The indicator templates (decision 60, 197a), the latest saved first. */
  templates: readonly WorkspaceTemplate[];
}
export type PickMode = 'replace' | 'new';
/** What a pick opens: an event, with the market to select (null: none), or a perp. */
export type PickTarget = { eventTicker: string; market: string | null } | { perpTicker: string };
export type PickOutcome =
  | { kind: 'went-to'; tabId: string }
  | { kind: 'replaced'; tabId: string }
  | { kind: 'opened'; tabId: string }
  /** At the cap: offer to close this tab (the least recently viewed with nothing at stake). */
  | { kind: 'offer-close'; closeId: string }
  /** At the cap and every tab has something at stake. */
  | { kind: 'full' };

export const MAX_EVENT_TABS = MAX_WORKSPACE_TABS;
const MAX_CLOSED = 10;
const ACCOUNT_ID = 'account';
const DEFAULT_INTERVAL: ChartInterval = 15;
const DEFAULT_FAVORITES_SORT: FavoritesSort = 'added';
const DEFAULT_SERIES_SORT: SeriesPanelSort = 'kalshi';

type AtStake = (tabId: string) => string | null;

const accountTab = (): Tab => ({
  id: ACCOUNT_ID,
  kind: 'account',
  eventTicker: null,
  perpTicker: null,
  selectedMarket: null,
  view: 'yes',
  interval: DEFAULT_INTERVAL,
  chartType: 'candles',
  indicators: [],
  detectors: [],
  lastViewedSeq: 0,
});

/** A new event tab; takes the next seq for both its id and its viewed stamp. */
function makeEventTab(
  seq: number,
  init: { eventTicker: string; selectedMarket: string | null; view?: 'yes' | 'no'; interval?: ChartInterval; indicators?: readonly WorkspaceIndicator[]; detectors?: readonly WorkspaceDetector[]; chartType?: ChartType },
): Tab {
  return {
    id: `t${seq}`,
    kind: 'event',
    eventTicker: init.eventTicker,
    perpTicker: null,
    selectedMarket: init.selectedMarket,
    view: init.view ?? 'yes',
    interval: init.interval ?? DEFAULT_INTERVAL,
    indicators: init.indicators ?? [],
    detectors: init.detectors ?? [],
    chartType: init.chartType ?? 'candles',
    lastViewedSeq: seq,
  };
}

/** A new perp tab; takes the next seq for both its id and its viewed stamp. */
function makePerpTab(seq: number, init: { ticker: string; interval?: ChartInterval; indicators?: readonly WorkspaceIndicator[]; detectors?: readonly WorkspaceDetector[]; chartType?: ChartType }): Tab {
  return {
    id: `t${seq}`,
    kind: 'perp',
    eventTicker: null,
    perpTicker: init.ticker,
    selectedMarket: null,
    view: 'yes',
    interval: init.interval ?? DEFAULT_INTERVAL,
    indicators: init.indicators ?? [],
    detectors: init.detectors ?? [],
    chartType: init.chartType ?? 'candles',
    lastViewedSeq: seq,
  };
}

/** What makes a tab one of a kind: its event, or its perp (an event and a perp never share a key, whatever their tickers). */
const keyOf = (t: Pick<Tab, 'kind' | 'eventTicker' | 'perpTicker'>): string => (t.kind === 'perp' ? `perp:${t.perpTicker}` : t.kind === 'event' ? `event:${t.eventTicker}` : 'account');
const targetKey = (p: { eventTicker: string } | { perpTicker: string }): string => ('perpTicker' in p ? `perp:${p.perpTicker}` : `event:${p.eventTicker}`);

/**
 * The Account tab first, then the saved event and perp tabs in their order (two of one instrument both, a tab duplicated: decision 60,
 * 193a; at most the cap); a saved `active` points into the saved tabs, and one that points at no tab kept leaves the Account tab in view.
 */
export function initialWorkspace(saved: Workspace | null): WorkspaceState {
  const tabs: Tab[] = [accountTab()];
  let seq = 0;
  /** The tab each saved tab opened as, in their order (those past the cap none). */
  const opened: Tab[] = [];
  const all = saved?.tabs ?? [];
  for (const t of all) {
    if (tabs.length > MAX_EVENT_TABS) break;
    seq += 1;
    const own = { indicators: copyIndicators(t.indicators ?? []), detectors: copyDetectors(t.detectors ?? []), ...(t.chartType !== undefined ? { chartType: t.chartType } : {}) };
    const tab = t.kind === 'perp' ? makePerpTab(seq, { ticker: t.ticker, interval: t.interval, ...own }) : makeEventTab(seq, { ...t, ...own });
    opened.push(tab);
    tabs.push(tab);
  }
  let activeId = ACCOUNT_ID;
  const given = saved?.active;
  const chosen = typeof given === 'number' && Number.isInteger(given) && given >= 0 ? opened[given] : undefined;
  if (chosen) {
    seq += 1;
    chosen.lastViewedSeq = seq;
    activeId = chosen.id;
  }
  const ws: WorkspaceState = {
    tabs,
    activeId,
    closed: [],
    seq,
    history: (saved?.history ?? []).slice(0, MAX_WORKSPACE_HISTORY).map((e) => ({ ...e })),
    favorites: (saved?.favorites ?? []).slice(0, MAX_WORKSPACE_FAVORITES).map((f) => ({ ...f })),
    favoriteSeries: (saved?.favoriteSeries ?? []).slice(0, MAX_FAVORITE_SERIES).map((f) => ({ ...f, seen: f.seen === null ? null : [...f.seen] })),
    favoritePerps: (saved?.favoritePerps ?? []).slice(0, MAX_FAVORITE_PERPS).map((p) => ({ ...p })),
    favoritesSort: saved?.favoritesSort ?? DEFAULT_FAVORITES_SORT,
    seriesSort: saved?.seriesSort ?? DEFAULT_SERIES_SORT,
    favoritesOnly: saved?.favoritesOnly ?? null,
    panel: panelFromSaved(saved?.panel),
    grid: { shape: saved?.grid?.shape ?? 'one', cells: (saved?.grid?.cells ?? []).flatMap((i) => (opened[i] ? [opened[i].id] : [])) },
    sync: { crosshair: saved?.sync?.crosshair === true, range: saved?.sync?.range === true },
    layouts: (saved?.layouts ?? []).slice(0, MAX_SAVED_ITEMS).map(copyLayout),
    templates: (saved?.templates ?? []).slice(0, MAX_SAVED_ITEMS).map(copyTemplate),
  };
  return withGrid(ws, ws);
}

/** An indicator as its own object, its inputs and colours too, so a saved or handed-out copy shares nothing with the state. */
const copyIndicators = (list: readonly WorkspaceIndicator[]): WorkspaceIndicator[] =>
  list.map((i) => ({ ...i, params: { ...i.params }, ...(i.colors ? { colors: { ...i.colors } } : {}) }));

/** A detector's switches as their own object. */
const copyDetectors = (list: readonly WorkspaceDetector[]): WorkspaceDetector[] => list.map((d) => ({ ...d }));

/** A tab's saved `indicators` and `detectors` (none in a layout: `detectors` false): each absent when it has none, as in a file from before them. */
const indicatorsField = (t: Tab, detectors: boolean): { indicators?: WorkspaceIndicator[]; detectors?: WorkspaceDetector[]; chartType?: ChartType } => ({
  ...(t.indicators.length > 0 ? { indicators: copyIndicators(t.indicators) } : {}),
  ...(detectors && t.detectors.length > 0 ? { detectors: copyDetectors(t.detectors) } : {}),
  // Candles, the default, aren't saved (decision 59).
  ...(t.chartType !== 'candles' ? { chartType: t.chartType } : {}),
});

/** An event or perp tab as saved: in the workspace with its detectors, in a layout without them (each tab's switches are its own). */
const savedTab = (t: Tab, detectors: boolean): WorkspaceTab =>
  t.kind === 'perp'
    ? { kind: 'perp', ticker: t.perpTicker as string, interval: t.interval, ...indicatorsField(t, detectors) }
    : { eventTicker: t.eventTicker as string, selectedMarket: t.selectedMarket, view: t.view, interval: t.interval, ...indicatorsField(t, detectors) };

/** An indicator template as its own object. */
const copyTemplate = (t: WorkspaceTemplate): WorkspaceTemplate => ({ name: t.name, indicators: copyIndicators(t.indicators) });

/** A saved layout as its own object, its tabs' indicators too. */
const copyLayout = (l: WorkspaceLayout): WorkspaceLayout => ({ name: l.name, shape: l.shape, tabs: l.tabs.map((t) => ({ ...t, ...(t.indicators ? { indicators: copyIndicators(t.indicators) } : {}) })) });

/** The event and perp tabs in order (the Account tab is never saved), and the one in view among them (null: the Account tab). */
export function toSaved(ws: WorkspaceState): Workspace {
  const open = openTabs(ws);
  const idx = open.findIndex((t) => t.id === ws.activeId);
  const panel = panelToSaved(ws.panel);
  return {
    version: 1,
    tabs: open.map((t) => savedTab(t, true)),
    active: idx < 0 ? null : idx,
    // Absent when empty, as in a file from before Kenning's decision 58.
    ...(ws.history.length > 0 ? { history: ws.history.map((e) => ({ ...e })) } : {}),
    ...(ws.favorites.length > 0 ? { favorites: ws.favorites.map((f) => ({ ...f })) } : {}),
    ...(ws.favoriteSeries.length > 0 ? { favoriteSeries: ws.favoriteSeries.map((f) => ({ ...f, seen: f.seen === null ? null : [...f.seen] })) } : {}),
    ...(ws.favoritePerps.length > 0 ? { favoritePerps: ws.favoritePerps.map((p) => ({ ...p })) } : {}),
    // Absent for the defaults, so a file without them stays the same.
    ...(ws.favoritesSort !== DEFAULT_FAVORITES_SORT ? { favoritesSort: ws.favoritesSort } : {}),
    ...(ws.seriesSort !== DEFAULT_SERIES_SORT ? { seriesSort: ws.seriesSort } : {}),
    ...(ws.favoritesOnly !== null ? { favoritesOnly: ws.favoritesOnly } : {}),
    ...(panel !== undefined ? { panel } : {}),
    // The grid's cells as the saved tabs' indexes; absent for one tab in view.
    ...(ws.grid.shape !== 'one' ? { grid: { shape: ws.grid.shape, cells: ws.grid.cells.flatMap((id) => { const i = open.findIndex((t) => t.id === id); return i < 0 ? [] : [i]; }) } } : {}),
    // The sync switches, each only when on; kept whatever the shape, as TradingView keeps a layout's.
    ...(ws.sync.crosshair || ws.sync.range ? { sync: { ...(ws.sync.crosshair ? { crosshair: true as const } : {}), ...(ws.sync.range ? { range: true as const } : {}) } } : {}),
    ...(ws.layouts.length > 0 ? { layouts: ws.layouts.map(copyLayout) } : {}),
    ...(ws.templates.length > 0 ? { templates: ws.templates.map(copyTemplate) } : {}),
  };
}

/** The side panel's state (decision 54), from the panel model's functions; the same workspace object comes back when nothing changed. */
export function setPanel(ws: WorkspaceState, panel: SidePanelState): WorkspaceState {
  return ws.panel === panel ? ws : { ...ws, panel };
}

// ---- the search history and the favorites (Kenning's decision 58) ---------------------------------------------------------------------

/** A title as the workspace keeps it: printable, at most MAX_EVENT_TITLE_LENGTH. */
const keptTitle = (title: string): string => title.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MAX_EVENT_TITLE_LENGTH);

/** The event was opened (a pick from the search, the history or the favorites, or an open from the Account tab): it moves to the top of
 *  the history, which keeps 20. A blank title keeps the one the history already had. */
export function recordOpened(ws: WorkspaceState, ref: WorkspaceEventRef): WorkspaceState {
  const before = ws.history.find((e) => e.eventTicker === ref.eventTicker);
  const title = keptTitle(ref.title) || before?.title || '';
  if (ws.history[0]?.eventTicker === ref.eventTicker && ws.history[0].title === title) return ws;
  const rest = ws.history.filter((e) => e.eventTicker !== ref.eventTicker);
  return { ...ws, history: [{ eventTicker: ref.eventTicker, title }, ...rest].slice(0, MAX_WORKSPACE_HISTORY) };
}

/** One event out of the history. */
export function forgetOpened(ws: WorkspaceState, eventTicker: string): WorkspaceState {
  return ws.history.some((e) => e.eventTicker === eventTicker) ? { ...ws, history: ws.history.filter((e) => e.eventTicker !== eventTicker) } : ws;
}

export function clearHistory(ws: WorkspaceState): WorkspaceState {
  return ws.history.length === 0 ? ws : { ...ws, history: [] };
}

export const isFavorite = (ws: WorkspaceState, eventTicker: string): boolean => ws.favorites.some((f) => f.eventTicker === eventTicker);

export type FavoriteToggle = 'added' | 'removed' | 'full';

/** Stars the event (at the top, its status not yet looked at) or unstars it; at 50, a new one is refused ('full', nothing changes). */
export function toggleFavorite(ws: WorkspaceState, ref: WorkspaceEventRef): { ws: WorkspaceState; outcome: FavoriteToggle } {
  if (isFavorite(ws, ref.eventTicker)) return { ws: removeFavorites(ws, [ref.eventTicker]), outcome: 'removed' };
  if (ws.favorites.length >= MAX_WORKSPACE_FAVORITES) return { ws, outcome: 'full' };
  return { ws: { ...ws, favorites: [{ eventTicker: ref.eventTicker, title: keptTitle(ref.title), status: null }, ...ws.favorites] }, outcome: 'added' };
}

/** These events out of the favorites (a ✕, or the ticked ones). */
export function removeFavorites(ws: WorkspaceState, eventTickers: readonly string[]): WorkspaceState {
  const gone = new Set(eventTickers);
  const favorites = ws.favorites.filter((f) => !gone.has(f.eventTicker));
  return favorites.length === ws.favorites.length ? ws : { ...ws, favorites };
}

/** "Remove all closed" takes ['closed', 'settled']; "Remove all settled" takes ['settled']. A favorite not yet looked at stays. */
export function removeFavoritesByStatus(ws: WorkspaceState, statuses: readonly FavoriteStatus[]): WorkspaceState {
  return removeFavorites(ws, ws.favorites.filter((f) => f.status !== null && statuses.includes(f.status)).map((f) => f.eventTicker));
}

export interface FavoriteChange {
  eventTicker: string;
  title: string;
  from: FavoriteStatus;
  to: FavoriteStatus;
}

/** The statuses just looked at, for the favorites still starred (one unstarred meanwhile is left out). A change from a status already
 *  seen is returned, for its quiet alert; a first look is not. 'unknown' (the catalog had none of its markets: a sync under way, say)
 *  never replaces a status already seen and never alerts (review, 2026-11-25). A blank title is filled from the look. */
export function setFavoriteStatuses(
  ws: WorkspaceState,
  seen: ReadonlyMap<string, { status: FavoriteStatus; title: string }>,
): { ws: WorkspaceState; changes: FavoriteChange[] } {
  const changes: FavoriteChange[] = [];
  let changed = false;
  const favorites = ws.favorites.map((f) => {
    const look = seen.get(f.eventTicker);
    if (!look) return f;
    const title = f.title || keptTitle(look.title);
    const status = look.status === 'unknown' && f.status !== null ? f.status : look.status;
    if (status === f.status && title === f.title) return f;
    changed = true;
    if (f.status !== null && f.status !== 'unknown' && status !== f.status) changes.push({ eventTicker: f.eventTicker, title, from: f.status, to: status });
    return { ...f, title, status };
  });
  return { ws: changed ? { ...ws, favorites } : ws, changes };
}

// ---- the perps starred (the owner, 2026-12-03) ----------------------------------------------------------------------------------------

export const isFavoritePerp = (ws: WorkspaceState, ticker: string): boolean => ws.favoritePerps.some((p) => p.ticker === ticker);

/** Stars the perp (at the top) or unstars it; at 50, a new one is refused ('full', nothing changes). */
export function toggleFavoritePerp(ws: WorkspaceState, ref: WorkspaceFavoritePerp): { ws: WorkspaceState; outcome: FavoriteToggle } {
  if (isFavoritePerp(ws, ref.ticker)) return { ws: removeFavoritePerps(ws, [ref.ticker]), outcome: 'removed' };
  if (ws.favoritePerps.length >= MAX_FAVORITE_PERPS) return { ws, outcome: 'full' };
  return { ws: { ...ws, favoritePerps: [{ ticker: ref.ticker, title: keptTitle(ref.title) }, ...ws.favoritePerps] }, outcome: 'added' };
}

/** These perps out of the favorites (a ✕, or the ticked ones). */
export function removeFavoritePerps(ws: WorkspaceState, tickers: readonly string[]): WorkspaceState {
  const gone = new Set(tickers);
  const favoritePerps = ws.favoritePerps.filter((p) => !gone.has(p.ticker));
  return favoritePerps.length === ws.favoritePerps.length ? ws : { ...ws, favoritePerps };
}

// ---- the series followed (Kenning's decision 63) --------------------------------------------------------------------------------------

export const isSeriesFollowed = (ws: WorkspaceState, seriesTicker: string): boolean => ws.favoriteSeries.some((f) => f.seriesTicker === seriesTicker);

export type SeriesToggle = 'added' | 'removed' | 'full';

/** Follows the series (newest first, `seen` null) or unfollows it; at 20 a new one is refused ('full', nothing changes). */
export function toggleSeriesFollow(ws: WorkspaceState, ref: SeriesRef): { ws: WorkspaceState; outcome: SeriesToggle } {
  if (isSeriesFollowed(ws, ref.seriesTicker)) return { ws: removeFollowedSeries(ws, [ref.seriesTicker]), outcome: 'removed' };
  if (ws.favoriteSeries.length >= MAX_FAVORITE_SERIES) return { ws, outcome: 'full' };
  return {
    ws: { ...ws, favoriteSeries: [{ seriesTicker: ref.seriesTicker, title: keptTitle(ref.title), seen: null }, ...ws.favoriteSeries] },
    outcome: 'added',
  };
}

/** These series unfollowed (a ✕, or the ticked ones). */
export function removeFollowedSeries(ws: WorkspaceState, seriesTickers: readonly string[]): WorkspaceState {
  const gone = new Set(seriesTickers);
  const favoriteSeries = ws.favoriteSeries.filter((f) => !gone.has(f.seriesTicker));
  return favoriteSeries.length === ws.favoriteSeries.length ? ws : { ...ws, favoriteSeries };
}

/** The new open events of a followed series in one round (in the look's order), for one quiet alert. */
export interface SeriesNewEvent {
  seriesTicker: string;
  seriesTitle: string;
  events: WorkspaceEventRef[];
}

/** The open events just looked at, for the series still followed (one unfollowed meanwhile is left out): each one's `seen` becomes the
 *  looked-at tickers (at most MAX_SERIES_SEEN); the events not in a `seen` that was already a list are one change for the series, for its
 *  quiet alert; a first look (seen null) records them without one, and so does a look at the cap (MAX_SERIES_SEEN events or more: the
 *  catalog's answer was cut by ticker, so an event entering the window isn't necessarily new). The same workspace object comes back when nothing changed. */
export function setSeriesSeen(
  ws: WorkspaceState,
  looks: ReadonlyMap<string, readonly WorkspaceEventRef[]>,
): { ws: WorkspaceState; changes: SeriesNewEvent[] } {
  const changes: SeriesNewEvent[] = [];
  let changed = false;
  const favoriteSeries = ws.favoriteSeries.map((f) => {
    const look = looks.get(f.seriesTicker);
    if (!look) return f;
    const events = look.slice(0, MAX_SERIES_SEEN);
    const seen = events.map((e) => e.eventTicker);
    if (f.seen !== null) {
      const before = new Set(f.seen);
      const fresh = events.filter((e) => !before.has(e.eventTicker)).map((e) => ({ eventTicker: e.eventTicker, title: e.title }));
      if (fresh.length > 0 && look.length < MAX_SERIES_SEEN) changes.push({ seriesTicker: f.seriesTicker, seriesTitle: f.title, events: fresh });
      if (seen.length === f.seen.length && seen.every((t, i) => t === f.seen![i])) return f;
    }
    changed = true;
    return { ...f, seen };
  });
  return { ws: changed ? { ...ws, favoriteSeries } : ws, changes };
}

// ---- the lists' sorts (Kenning's decision 63, point 5) --------------------------------------------------------------------------------

export function setFavoritesSort(ws: WorkspaceState, sort: FavoritesSort): WorkspaceState {
  return ws.favoritesSort === sort ? ws : { ...ws, favoritesSort: sort };
}

export function setSeriesSort(ws: WorkspaceState, sort: SeriesPanelSort): WorkspaceState {
  return ws.seriesSort === sort ? ws : { ...ws, seriesSort: sort };
}

/** The favorites list's one group shown, or null for both (Kenning's decision 63, point 6). */
export function setFavoritesOnly(ws: WorkspaceState, only: FavoritesOnly | null): WorkspaceState {
  return ws.favoritesOnly === only ? ws : { ...ws, favoritesOnly: only };
}

/** The tabs the cap counts: every event and perp tab. */
function openTabs(ws: WorkspaceState): Tab[] {
  return ws.tabs.filter((t) => t.kind !== 'account');
}
const activeTab = (ws: WorkspaceState): Tab | undefined => ws.tabs.find((t) => t.id === ws.activeId);
const openTabFor = (ws: WorkspaceState, key: string): Tab | undefined => ws.tabs.find((t) => t.kind !== 'account' && keyOf(t) === key);

/** The mode for this pick: the override inverts it. */
const effectiveMode = (mode: PickMode, override: boolean): PickMode => (override ? (mode === 'replace' ? 'new' : 'replace') : mode);

/** What Enter will do (rule 3), for an event or a perp. */
export function enterLabel(ws: WorkspaceState, pick: { eventTicker: string } | { perpTicker: string }, mode: PickMode, override: boolean, atStake: AtStake): string {
  if (openTabFor(ws, targetKey(pick))) return '↵ goes to open tab';
  if (effectiveMode(mode, override) === 'new') return '↵ new tab';
  const active = activeTab(ws);
  if (!active || active.kind === 'account') return '↵ new tab';
  const stake = atStake(active.id);
  return stake === null ? '↵ replaces tab' : `↵ new tab (this tab has ${stake})`;
}

/**
 * What a new tab takes from another: its interval (the owner, 2026-12-03), its indicators (decision 55, 170b) and its chart type
 * (decision 59, 190a). Not its detectors' switches: each tab's are its own, so an alert is never switched on by opening a tab (the
 * owner, 2026-12-03).
 */
type Carried = Pick<Tab, 'interval' | 'indicators' | 'chartType'>;
const carriedFrom = (t: Tab): Carried => ({ interval: t.interval, indicators: t.indicators, chartType: t.chartType });

/** What a new tab starts with: what the event or perp tab viewed last carries; nothing (the default interval) when there is none. */
function inherited(ws: WorkspaceState): Partial<Carried> {
  const last = openTabs(ws).reduce<Tab | undefined>((a, t) => (a === undefined || t.lastViewedSeq > a.lastViewedSeq ? t : a), undefined);
  return last ? carriedFrom(last) : {};
}

/** A new tab for the target, with the next seq. */
const tabFor = (seq: number, p: PickTarget, carried: Partial<Carried>): Tab =>
  'perpTicker' in p ? makePerpTab(seq, { ticker: p.perpTicker, ...carried }) : makeEventTab(seq, { eventTicker: p.eventTicker, selectedMarket: p.market, ...carried });

/** Rules 1 to 4 and 7's cap, for an event or a perp: an event and a perp tab are replaced, opened and counted alike. */
export function pick(ws: WorkspaceState, p: PickTarget, mode: PickMode, override: boolean, atStake: AtStake): { ws: WorkspaceState; outcome: PickOutcome } {
  // Rule 2: an open event (or perp) comes forward, an event with the picked market selected.
  const open = openTabFor(ws, targetKey(p));
  if (open) {
    const seq = ws.seq + 1;
    const market = 'perpTicker' in p ? null : p.market;
    const tabs = ws.tabs.map((t) => (t.id === open.id ? { ...t, lastViewedSeq: seq, selectedMarket: market ?? t.selectedMarket } : t));
    return { ws: { ...ws, tabs, activeId: open.id, seq }, outcome: { kind: 'went-to', tabId: open.id } };
  }

  // Rules 3 and 4: replace the active event or perp tab, unless it has something at stake.
  const active = activeTab(ws);
  if (effectiveMode(mode, override) === 'replace' && active && active.kind !== 'account' && atStake(active.id) === null) {
    // A new id: what a tab owns is keyed by it and must not carry the old event's state.
    const seq = ws.seq + 1;
    const fresh = tabFor(seq, p, carriedFrom(active));
    const tabs = ws.tabs.map((t) => (t.id === active.id ? fresh : t));
    return { ws: { ...ws, tabs, activeId: fresh.id, seq }, outcome: { kind: 'replaced', tabId: fresh.id } };
  }

  // A new tab, within the cap (event and perp tabs together).
  const counted = openTabs(ws);
  if (counted.length >= MAX_EVENT_TABS) {
    const free = counted.filter((t) => atStake(t.id) === null).sort((a, b) => a.lastViewedSeq - b.lastViewedSeq)[0];
    return { ws, outcome: free ? { kind: 'offer-close', closeId: free.id } : { kind: 'full' } };
  }
  const seq = ws.seq + 1;
  const tab = tabFor(seq, p, inherited(ws));
  return { ws: { ...ws, tabs: [...ws.tabs, tab], activeId: tab.id, seq }, outcome: { kind: 'opened', tabId: tab.id } };
}

export function select(ws: WorkspaceState, tabId: string): WorkspaceState {
  if (!ws.tabs.some((t) => t.id === tabId)) return ws;
  const seq = ws.seq + 1;
  return { ...ws, tabs: ws.tabs.map((t) => (t.id === tabId ? { ...t, lastViewedSeq: seq } : t)), activeId: tabId, seq };
}

/** Closes an event or perp tab and keeps it on the closed stack; the tab to its right (else left) comes into view if it was the one in view. */
export function close(ws: WorkspaceState, tabId: string): WorkspaceState {
  const i = ws.tabs.findIndex((t) => t.id === tabId);
  const tab = ws.tabs[i];
  if (!tab || tab.kind === 'account') return ws;
  const tabs = ws.tabs.filter((t) => t.id !== tabId);
  const closed = [...ws.closed.filter((t) => keyOf(t) !== keyOf(tab)), tab].slice(-MAX_CLOSED);
  const next: WorkspaceState = { ...ws, tabs, closed };
  if (ws.activeId !== tabId) return next;
  return select(next, (tabs[i] ?? tabs[i - 1]!).id);
}

/** Ctrl+Shift+T: the newest closed tab comes back with its market, view, interval, indicators and detectors (a perp's with all but the market and view; nothing typed). At the cap nothing changes and it stays on the stack. */
export function reopen(ws: WorkspaceState): WorkspaceState {
  const last = ws.closed[ws.closed.length - 1];
  if (!last) return ws;
  const rest = ws.closed.slice(0, -1);
  const open = openTabFor(ws, keyOf(last));
  if (open) return select({ ...ws, closed: rest }, open.id);
  if (openTabs(ws).length >= MAX_EVENT_TABS) return ws;
  const seq = ws.seq + 1;
  const tab =
    last.kind === 'perp'
      ? makePerpTab(seq, { ticker: last.perpTicker as string, interval: last.interval, indicators: last.indicators, detectors: last.detectors, chartType: last.chartType })
      : makeEventTab(seq, {
          eventTicker: last.eventTicker as string,
          selectedMarket: last.selectedMarket,
          view: last.view,
          interval: last.interval,
          indicators: last.indicators,
          detectors: last.detectors,
          chartType: last.chartType,
        });
  return { ...ws, tabs: [...ws.tabs, tab], activeId: tab.id, closed: rest, seq };
}

/** Ctrl+Tab and Ctrl+Shift+Tab: the next or previous tab in order, wrapping. */
export function step(ws: WorkspaceState, dir: 1 | -1): WorkspaceState {
  const i = ws.tabs.findIndex((t) => t.id === ws.activeId);
  const n = ws.tabs.length;
  return select(ws, ws.tabs[(((i < 0 ? 0 : i) + dir) % n + n) % n]!.id);
}

/** Ctrl+1 is the Account tab, Ctrl+2 to 8 the event and perp tabs in order, Ctrl+9 the last tab. */
export function byIndex(ws: WorkspaceState, n: number): WorkspaceState {
  if (!Number.isInteger(n) || n < 1 || n > 9) return ws;
  const tab = n === 9 ? ws.tabs[ws.tabs.length - 1] : ws.tabs[n - 1];
  return tab ? select(ws, tab.id) : ws;
}

/** An event tab's market, view, interval, indicators or detectors; a perp tab takes only its interval, indicators and detectors from the patch. */
export function setTabState(ws: WorkspaceState, tabId: string, patch: TabPatch): WorkspaceState {
  return {
    ...ws,
    tabs: ws.tabs.map((t) => {
      if (t.id !== tabId) return t;
      if (t.kind === 'event') return { ...t, ...patch };
      if (t.kind !== 'perp') return t;
      return {
        ...t,
        ...(patch.interval !== undefined ? { interval: patch.interval } : {}),
        ...(patch.indicators !== undefined ? { indicators: patch.indicators } : {}),
        ...(patch.detectors !== undefined ? { detectors: patch.detectors } : {}),
        ...(patch.chartType !== undefined ? { chartType: patch.chartType } : {}),
      };
    }),
  };
}

/** What a tab may change of its own state. */
export type TabPatch = Partial<Pick<Tab, 'selectedMarket' | 'view' | 'interval' | 'indicators' | 'detectors' | 'chartType'>>;

/**
 * A tab duplicated (decision 60, 193a): a new tab of the same instrument (an event's with its market and view), interval, chart type and
 * indicators, after it and in view; its detectors' switches its own, so none (the owner, 2026-12-03). At the cap, nothing changes.
 */
export function duplicateTab(ws: WorkspaceState, tabId: string): WorkspaceState {
  const i = ws.tabs.findIndex((x) => x.id === tabId);
  const t = ws.tabs[i];
  if (!t || t.kind === 'account' || openTabs(ws).length >= MAX_EVENT_TABS) return ws;
  const seq = ws.seq + 1;
  const own = { interval: t.interval, indicators: copyIndicators(t.indicators), chartType: t.chartType };
  const copy = t.kind === 'perp' ? makePerpTab(seq, { ticker: t.perpTicker as string, ...own }) : makeEventTab(seq, { eventTicker: t.eventTicker as string, selectedMarket: t.selectedMarket, view: t.view, ...own });
  return { ...ws, tabs: [...ws.tabs.slice(0, i + 1), copy, ...ws.tabs.slice(i + 1)], activeId: copy.id, seq };
}

/**
 * The detectors another tab of the tab's instrument (an event's on the same market, in the same view: detection reads the view's prices,
 * so a NO tab's hits are YES's mirrored, not repeated) at its interval announces, on Auto (decision 60, 199a): each tab announces its own,
 * so one switched on in both would announce each hit twice, which its switch says.
 */
export function alsoAnnounced(ws: WorkspaceState, tabId: string): ReadonlySet<string> {
  const t = ws.tabs.find((x) => x.id === tabId);
  if (!t || t.kind === 'account') return new Set();
  const twins = openTabs(ws).filter((x) => x.id !== tabId && keyOf(x) === keyOf(t) && x.interval === t.interval && x.selectedMarket === t.selectedMarket && x.view === t.view);
  return new Set(twins.flatMap((x) => x.detectors.filter((d) => d.on).map((d) => d.kind)));
}

/** The tabs another tab shows the instrument of (an event's, its event): their labels add their interval, to be told apart. */
export function twinIds(tabs: readonly Tab[]): ReadonlySet<string> {
  const count = new Map<string, number>();
  for (const t of tabs) if (t.kind !== 'account') count.set(keyOf(t), (count.get(keyOf(t)) ?? 0) + 1);
  return new Set(tabs.filter((t) => t.kind !== 'account' && (count.get(keyOf(t)) ?? 0) > 1).map((t) => t.id));
}

// ---- The grid (decision 60, 193a and 194a; the parity phase's slice 4, step 2) ---------------------------------------------------

/** Each cell's place in the tab host, in percent of it, by shape (three: one large on the left, two stacked on the right). */
export const GRID_RECTS: Readonly<Record<GridShape, readonly { left: number; top: number; width: number; height: number }[]>> = {
  one: [{ left: 0, top: 0, width: 100, height: 100 }],
  twoSide: [
    { left: 0, top: 0, width: 50, height: 100 },
    { left: 50, top: 0, width: 50, height: 100 },
  ],
  twoStacked: [
    { left: 0, top: 0, width: 100, height: 50 },
    { left: 0, top: 50, width: 100, height: 50 },
  ],
  three: [
    { left: 0, top: 0, width: 50, height: 100 },
    { left: 50, top: 0, width: 50, height: 50 },
    { left: 50, top: 50, width: 50, height: 50 },
  ],
  four: [
    { left: 0, top: 0, width: 50, height: 50 },
    { left: 50, top: 0, width: 50, height: 50 },
    { left: 0, top: 50, width: 50, height: 50 },
    { left: 50, top: 50, width: 50, height: 50 },
  ],
};

/** The open event and perp tabs, most recently viewed first. */
const byRecent = (ws: WorkspaceState): Tab[] => [...openTabs(ws)].sort((a, b) => b.lastViewedSeq - a.lastViewedSeq);

/**
 * The grid kept true after a change from `before` to `after`: one tab in view keeps no cells; else each cell keeps its place and holds
 * only an open tab, a tab gone (closed, or replaced by a pick) leaving a hole where it was, and the tab in view (an event's or a perp's)
 * is among them: it takes the hole of the tab in view before (the one it replaced, or closed), else an empty cell (a tab opened while
 * every open tab is shown), else the cell of the tab in view before (a tab picked from the strip), else the last. The holes left take the
 * most recently viewed tabs not shown, in the cells' order; a hole nothing fills goes, the cells after it moving up. The same state comes
 * back when nothing changes.
 */
export function withGrid(before: WorkspaceState, after: WorkspaceState): WorkspaceState {
  const { shape } = after.grid;
  if (shape === 'one') return after.grid.cells.length === 0 ? after : { ...after, grid: { shape, cells: [] } };
  const count = GRID_CELLS[shape];
  const open = new Set(openTabs(after).map((t) => t.id));
  const cells: (string | null)[] = Array.from({ length: count }, (_, i) => {
    const id = after.grid.cells[i];
    return id !== undefined && open.has(id) ? id : null;
  });
  const active = after.tabs.find((t) => t.id === after.activeId);
  if (active && active.kind !== 'account' && !cells.includes(active.id)) {
    const was = after.grid.cells.indexOf(before.activeId);
    const inRange = was >= 0 && was < count;
    const hole = cells.indexOf(null);
    cells[inRange && cells[was] === null ? was : hole >= 0 ? hole : inRange ? was : count - 1] = active.id;
  }
  const waiting = byRecent(after).filter((t) => !cells.includes(t.id));
  for (let i = 0; i < count && waiting.length > 0; i++) if (cells[i] === null) cells[i] = waiting.shift()!.id;
  const kept = cells.filter((id): id is string => id !== null);
  const same = kept.length === after.grid.cells.length && kept.every((id, i) => id === after.grid.cells[i]);
  return same ? after : { ...after, grid: { shape, cells: kept } };
}

/** A sync switch turned on or off (decision 60, 195a). */
export function setSync(ws: WorkspaceState, which: 'crosshair' | 'range', on: boolean): WorkspaceState {
  return ws.sync[which] === on ? ws : { ...ws, sync: { ...ws.sync, [which]: on } };
}

/** The layout's shape set (decision 60, 194a): its cells kept as far as they go, filled as `withGrid` fills them. */
export function setGridShape(ws: WorkspaceState, shape: GridShape): WorkspaceState {
  return withGrid(ws, { ...ws, grid: { shape, cells: ws.grid.cells } });
}

// ---- Saved layouts (decision 60, 196a; the parity phase's slice 4, step 4) ----------------------------------------------------------

/**
 * The tabs a layout saved now holds: the grid's cells' in their order, or with one tab in view that tab alone; none with the Account tab
 * in view, which shows alone, the grid behind it unseen.
 */
export function layoutTabs(ws: WorkspaceState): Tab[] {
  const inView = ws.tabs.find((t) => t.id === ws.activeId);
  if (!inView || inView.kind === 'account') return [];
  return ws.grid.shape !== 'one' ? ws.grid.cells.flatMap((id) => ws.tabs.filter((t) => t.id === id)) : [inView];
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The saved name among `names` that `name` would replace (case aside), or undefined. */
export const replacedName = (name: string, names: readonly string[]): string | undefined => names.find((n) => sameName(n, name.trim()));

/** A name to suggest: `base` when no saved name is it (case aside), else `base 2`, `base 3` and on, `base` cut to keep within MAX_SAVED_NAME. */
export function freeName(base: string, names: readonly string[]): string {
  for (let n = 1; ; n++) {
    const tail = n === 1 ? '' : ` ${n}`;
    const name = `${base.slice(0, MAX_SAVED_NAME - tail.length).trim()}${tail}`;
    if (replacedName(name, names) === undefined) return name;
  }
}

/**
 * The layout in view saved under `name` (a name the protocol's `isSavedName` takes): the grid's shape and its cells' tabs, first in the
 * list; one of the same name (case aside) is replaced. Nothing changes with no tab to save, or with MAX_SAVED_ITEMS saved and the name new.
 */
export function saveLayout(ws: WorkspaceState, name: string): WorkspaceState {
  const tabs = layoutTabs(ws);
  const rest = ws.layouts.filter((l) => !sameName(l.name, name));
  if (tabs.length === 0 || rest.length >= MAX_SAVED_ITEMS) return ws;
  return { ...ws, layouts: [{ name, shape: ws.grid.shape, tabs: tabs.map((t) => savedTab(t, false)) }, ...rest] };
}

/** A saved layout deleted. */
export function deleteLayout(ws: WorkspaceState, name: string): WorkspaceState {
  const layouts = ws.layouts.filter((l) => l.name !== name);
  return layouts.length === ws.layouts.length ? ws : { ...ws, layouts };
}

/** An indicator as compared: its kind, inputs, colours and whether it is hidden, its id aside. */
const indicatorKey = (i: WorkspaceIndicator): string =>
  JSON.stringify([i.kind, Object.entries(i.params).sort(), Object.entries(i.colors ?? {}).sort(), i.hidden === true]);

/** Whether an open tab shows the chart a layout's tab saved: the same instrument (an event's market and view too), interval, type and indicators. */
function sameChart(t: Tab, s: WorkspaceTab): boolean {
  const instrument = s.kind === 'perp' ? t.kind === 'perp' && t.perpTicker === s.ticker : t.kind === 'event' && t.eventTicker === s.eventTicker && t.selectedMarket === s.selectedMarket && t.view === s.view;
  const indicators = s.indicators ?? [];
  return (
    instrument &&
    t.interval === s.interval &&
    t.chartType === (s.chartType ?? 'candles') &&
    t.indicators.length === indicators.length &&
    t.indicators.every((x, i) => indicatorKey(x) === indicatorKey(indicators[i]!))
  );
}

export type OpenLayoutOutcome = { kind: 'opened' } | { kind: 'no-room'; opens: number; fit: number };

/**
 * A saved layout opened (decision 60, 196a): its grid's shape, and in its cells its tabs: an open tab already showing the same chart
 * (`sameChart`), else a new tab with the saved instrument, interval, type and indicators (its detectors' switches none), after the
 * others. The open tabs all stay, so opening a layout twice opens no tab twice; the first cell's tab is the one in view. Past the cap of
 * open tabs nothing changes (`no-room`: how many it would open, and how many fit).
 */
export function openLayout(ws: WorkspaceState, layout: WorkspaceLayout): { ws: WorkspaceState; outcome: OpenLayoutOutcome } {
  let seq = ws.seq;
  const cells: string[] = [];
  const added: Tab[] = [];
  for (const s of layout.tabs) {
    const match = openTabs(ws).find((t) => !cells.includes(t.id) && sameChart(t, s));
    if (match) {
      cells.push(match.id);
      continue;
    }
    seq += 1;
    const own = { interval: s.interval, indicators: copyIndicators(s.indicators ?? []), ...(s.chartType !== undefined ? { chartType: s.chartType } : {}) };
    const tab = s.kind === 'perp' ? makePerpTab(seq, { ticker: s.ticker, ...own }) : makeEventTab(seq, { eventTicker: s.eventTicker, selectedMarket: s.selectedMarket, view: s.view, ...own });
    added.push(tab);
    cells.push(tab.id);
  }
  const fit = MAX_EVENT_TABS - openTabs(ws).length;
  if (added.length > fit) return { ws, outcome: { kind: 'no-room', opens: added.length, fit } };
  const next = select({ ...ws, tabs: [...ws.tabs, ...added], seq, grid: { shape: layout.shape, cells: layout.shape === 'one' ? [] : cells } }, cells[0]!);
  return { ws: withGrid(next, next), outcome: { kind: 'opened' } };
}

// ---- Indicator templates (decision 60, 197a; the parity phase's slice 4, step 4) -------------------------------------------------------

/**
 * A tab's indicators saved as a template under `name` (a name the protocol's `isSavedName` takes), first in the list; one of the same name
 * (case aside) is replaced. Nothing changes with no indicator, or with MAX_SAVED_ITEMS saved and the name new.
 */
export function saveTemplate(ws: WorkspaceState, name: string, indicators: readonly WorkspaceIndicator[]): WorkspaceState {
  const rest = ws.templates.filter((t) => !sameName(t.name, name));
  if (indicators.length === 0 || rest.length >= MAX_SAVED_ITEMS) return ws;
  return { ...ws, templates: [{ name, indicators: copyIndicators(indicators) }, ...rest] };
}

/** An indicator template deleted. */
export function deleteTemplate(ws: WorkspaceState, name: string): WorkspaceState {
  const templates = ws.templates.filter((t) => t.name !== name);
  return templates.length === ws.templates.length ? ws : { ...ws, templates };
}

