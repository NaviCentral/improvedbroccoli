/**
 * Checks a message that arrived on the data channel, which the renderer controls and the core must not trust.
 * Hand-written on purpose: the messages are few, and a validator library would be a dependency for little.
 */
import { DEFAULT_SETTINGS, FAIR_METHODS, MAX_OWNER_PROBABILITY, MAX_RECORDS_FILE_BYTES, MAX_PROBABILITY_VALUES, SETTINGS_LIMITS, CHART_INTERVALS, FAVORITE_STATUSES, FAVORITES_SORTS, SERIES_PANEL_SORTS, FAVORITES_ONLY, SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_MAX_WIDTH, SIDE_PANEL_SECTION_ID, MAX_SIDE_PANEL_CLOSED, SIDE_PANEL_MIN_WEIGHT, SIDE_PANEL_MAX_WEIGHT, MAX_TAB_INDICATORS, MAX_TAB_DETECTORS, MAX_INDICATOR_FIELDS, INDICATOR_WORD, DRAWING_ANCHORS, MAX_DRAWINGS, MAX_DRAWING_TEXT, ALERT_CONDITIONS, ALERT_TRIGGERS, CHART_TYPES, GRID_CELLS, GRID_SHAPES, MAX_SAVED_ITEMS, MAX_SAVED_NAME, type ChartType, type GridShape, type WorkspaceGrid, type WorkspaceLayout, type WorkspaceSync, type WorkspaceTemplate, AREA_CONDITIONS, LINE_CONDITIONS, MAX_ALERTS, type AlertCondition, type AlertTrigger, type DrawingAlert, type IndicatorAlertOn, type IndicatorOperand, type Drawing, type DrawingKind, type DrawingPoint, type WorkspaceDetector, type WorkspaceIndicator, type WorkspacePanel, type FavoritesOnly, type FavoritesSort, type SeriesPanelSort, type AppSettings, type FavoriteStatus, type WorkspaceEventRef, type WorkspaceFavorite, type WorkspaceFavoriteSeries, type WorkspaceFavoritePerp, type BrowseClosing, type BrowseSort, type BrowseStatus, type EventHistoryPeriod, type FairMethod, type OwnerProbability, type Period, type UiToCore, type Workspace, type WorkspaceTab, type ChartInterval } from './index';
import { PERIODS } from './periods';

export type ParseResult =
  | { ok: true; message: UiToCore }
  /** `id` is set when the type and id were fine but the rest wasn't, so the sender can be told. */
  | { ok: false; reason: string; id?: number };

const KNOWN_TYPES = ['search', 'series-events', 'series-open-events', 'ledger-export', 'records-backfill', 'records-year', 'records-interest', 'records-check', 'records-8949', 'market', 'candles', 'cancel', 'live-subscribe', 'live-unsubscribe', 'event-subscribe', 'event-unsubscribe', 'event-history', 'followed-load', 'followed-set', 'probabilities-set', 'probabilities-method', 'track-record',
  'browse', 'categories', 'market-rows', 'watchlist-load', 'watchlist-create', 'watchlist-rename', 'watchlist-delete', 'watchlist-add', 'watchlist-remove', 'watchlist-record', 'watchlist-visible', 'status-subscribe', 'status-unsubscribe', 'settings-load', 'settings-save', 'workspace-load', 'workspace-save', 'drawings-load', 'drawings-save', 'fills', 'band', 'value-refresh',
  'account-subscribe', 'account-unsubscribe', 'perp-market', 'perp-candles', 'perp-book', 'perp-funding', 'perp-premium', 'perp-list'];
/** The longest ticker the validator accepts; the UI keeps its inputs within the same limits. */
export const MAX_TICKER_LENGTH = 100;
/** The most rows a browse page may have, how far into the results a page may start, the longest category name, and the most markets one market-rows request names. */
export const MAX_BROWSE_LIMIT = 100;
export const MAX_BROWSE_OFFSET = 5000;
export const MAX_CATEGORY_LENGTH = 100;
export const MAX_ROW_TICKERS = 100;
/** The most book levels per side a live subscription may ask for. */
export const MAX_BOOK_LEVELS = 200;
/** The longest search text the validator accepts. */
export const MAX_SEARCH_LENGTH = 200;
/** The longest name (a watchlist's) the validator accepts. */
export const MAX_NAME_LENGTH = 60;
/** The most slots one event-history request may span (Kalshi stops an event's candles at 5,000 periods times markets). */
export const MAX_EVENT_HISTORY_SLOTS = 5000;
/**
 * The perp reads (the chart phase): the most bars one perp-candles request may span (the chart asks for 400 at a time, a 1m chart back to New
 * York's midnight: a day of 1,440 bars, 1,500 on the clock change's; at 15 minutes, 1,500 bars are 22,500 one-minute candles, five of
 * Kalshi's calls), the most book levels a side the core sends, and the most perps a search answers.
 */
export const MAX_PERP_CANDLE_BARS = 1500;
/** The longest span one perp-funding request may cover, in days (a 1d chart's 400 bars: 1,200 fundings at Kalshi's three a day). */
export const MAX_PERP_FUNDING_DAYS = 400;
/** The longest span one perp-premium request may cover, in seconds: Kalshi serves its premium index an hour a read (refusing more). */
export const MAX_PERP_PREMIUM_SEC = 3600;
export const MAX_PERP_BOOK_LEVELS = 20;
export const MAX_PERP_HITS = 20;

/** The ticker rule: the one place it is written; the core's stores and the validator all use it. */
const TICKER = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${MAX_TICKER_LENGTH - 1}}$`);
export const isTicker = (value: unknown): value is string => typeof value === 'string' && TICKER.test(value);
const MAX_ID = 2 ** 31 - 1;
/** Unix seconds: a generous window, so a bad number can't reach arithmetic that overflows. */
const MAX_TS = 4_102_444_800; // 2100-01-01

/** A watchlist's name: 1 to 60 printable characters, no leading or trailing space. */
export const isName = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length >= 1 &&
  v.length <= MAX_NAME_LENGTH &&
  v === v.trim() &&
  [...v].every((ch) => {
    const code = ch.codePointAt(0)!;
    return code >= 32 && code !== 127;
  });
const BROWSE_STATUSES: readonly string[] = ['open', 'closed', 'settled', 'all'];
const BROWSE_CLOSINGS: readonly string[] = ['hour', 'day', 'week', 'any'];
const BROWSE_SORTS: readonly string[] = ['volume', 'closing'];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * The settings in `v` if every one is usable, else undefined (nothing is kept from a damaged set: a file's or the renderer's). Only the
 * known fields are read. The up and down colors came later: a set without them was saved before they existed and is read
 * with the default, because taking it for damage would set the owner's file aside and hold the recorder's clean-up until they saved
 * settings again. Colors that are there must be usable, like every other setting.
 *
 * The value settings came later still and are read the same way: a set saved before they existed is
 * read with their defaults, and ones that are there must be within their limits. The settings-save message is stricter (it names
 * every field, see `VALUE_SETTING_KEYS`), because a dialog that sends a set without them has a bug, and quietly filling them in
 * would hide it. The spread threshold is whole price units, the same rule the pricing core holds it to (`checkSpreadThreshold`).
 */
export function parseSettings(v: unknown): AppSettings | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const s = v as Record<string, unknown>;
  const L = SETTINGS_LIMITS;
  const {
    snapshotIntervalSec,
    tradesDays,
    snapshotFullDays,
    snapshotThinDays,
    renderer,
    upDownColors = DEFAULT_SETTINGS.upDownColors,
    bankroll = DEFAULT_SETTINGS.bankroll,
    kellyFraction = DEFAULT_SETTINGS.kellyFraction,
    spreadThreshold = DEFAULT_SETTINGS.spreadThreshold,
    referenceSize = DEFAULT_SETTINGS.referenceSize,
    interestRate = DEFAULT_SETTINGS.interestRate,
    gridColumns = DEFAULT_SETTINGS.gridColumns,
    valueAgainst = DEFAULT_SETTINGS.valueAgainst,
    replaceDefault = DEFAULT_SETTINGS.replaceDefault,
    alertSounds = DEFAULT_SETTINGS.alertSounds,
  } = s;
  if (!isInt(snapshotIntervalSec, L.snapshotIntervalSec.min, L.snapshotIntervalSec.max)) return undefined;
  if (!isInt(tradesDays, L.tradesDays.min, L.tradesDays.max)) return undefined;
  if (!isInt(snapshotFullDays, L.snapshotFullDays.min, L.snapshotFullDays.max)) return undefined;
  if (!isInt(snapshotThinDays, L.snapshotThinDays.min, L.snapshotThinDays.max) || snapshotThinDays < snapshotFullDays) return undefined;
  if (renderer !== 'onlyWhenVisible' && renderer !== 'always') return undefined;
  if (upDownColors !== 'green-red' && upDownColors !== 'blue-orange') return undefined;
  // null is a real answer for the bankroll (use Kalshi's portfolio value), so only undefined, not null, falls back to the default.
  if (bankroll !== null && !isInt(bankroll, L.bankroll.min, L.bankroll.max)) return undefined;
  if (typeof kellyFraction !== 'number' || !Number.isFinite(kellyFraction) || kellyFraction < L.kellyFraction.min || kellyFraction > L.kellyFraction.max) return undefined;
  if (!isInt(spreadThreshold, L.spreadThreshold.min, L.spreadThreshold.max)) return undefined;
  if (!isInt(referenceSize, L.referenceSize.min, L.referenceSize.max)) return undefined;
  if (typeof interestRate !== 'number' || !Number.isFinite(interestRate) || interestRate < L.interestRate.min || interestRate > L.interestRate.max) return undefined;
  // The page's settings came later again and are read the same way. null is a real answer for the grid's columns (the default set), so only
  // undefined falls back; ids are distinct strings of 1 to `idLength` characters.
  let columns: string[] | null = null;
  if (gridColumns !== null) {
    if (!Array.isArray(gridColumns) || gridColumns.length > L.gridColumns.max) return undefined;
    for (const id of gridColumns) if (typeof id !== 'string' || id.length < 1 || id.length > L.gridColumns.idLength) return undefined;
    if (new Set<unknown>(gridColumns).size !== gridColumns.length) return undefined;
    columns = [...(gridColumns as string[])];
  }
  if (valueAgainst !== 'fair' && valueAgainst !== 'mine') return undefined;
  if (replaceDefault !== 'replace' && replaceDefault !== 'new') return undefined;
  if (typeof alertSounds !== 'boolean') return undefined;
  return { snapshotIntervalSec, tradesDays, snapshotFullDays, snapshotThinDays, renderer, upDownColors, bankroll, kellyFraction, spreadThreshold, referenceSize, interestRate, gridColumns: columns, valueAgainst, replaceDefault, alertSounds };
}

/** The most tabs a workspace holds, event and perp tabs together. */
export const MAX_WORKSPACE_TABS = 10;
/** The most events the search history keeps, and the most favorites (Kenning's decision 58). */
export const MAX_WORKSPACE_HISTORY = 20;
export const MAX_WORKSPACE_FAVORITES = 50;
/** The most series followed, and the most open events a followed series remembers seeing (Kenning's decision 63). */
export const MAX_FAVORITE_SERIES = 20;
export const MAX_SERIES_SEEN = 200;
/** The most perps starred (the owner, 2026-12-03), as many as the events. */
export const MAX_FAVORITE_PERPS = 50;
/** The most events each of a series panel's two reads (open, upcoming) asks Kalshi for (Kenning's decision 63). */
export const MAX_SERIES_PANEL_EVENTS = 100;
/** The longest event title the history and the favorites keep. */
export const MAX_EVENT_TITLE_LENGTH = 200;

const isEventTitle = (t: unknown): t is string => typeof t === 'string' && t.length <= MAX_EVENT_TITLE_LENGTH && !/[\u0000-\u001f\u007f]/.test(t);

/** The history's or the favorites' entries, a repeated event dropped (the first stays); null when the list or an entry isn't usable. */
function eventRefs(v: unknown, max: number): WorkspaceEventRef[] | null {
  if (!Array.isArray(v) || v.length > max) return null;
  const out: WorkspaceEventRef[] = [];
  for (const e of v) {
    if (!isObject(e) || !isTicker(e.eventTicker) || !isEventTitle(e.title)) return null;
    if (!out.some((x) => x.eventTicker === e.eventTicker)) out.push({ eventTicker: e.eventTicker, title: e.title });
  }
  return out;
}

function favoritesOf(v: unknown): WorkspaceFavorite[] | null {
  const refs = eventRefs(v, MAX_WORKSPACE_FAVORITES);
  if (refs === null) return null;
  const out: WorkspaceFavorite[] = [];
  for (const ref of refs) {
    // The status of the first entry for the event (a repeat was dropped above).
    const status = ((v as unknown[]).find((e) => isObject(e) && e.eventTicker === ref.eventTicker) as Record<string, unknown>).status;
    if (status !== null && !FAVORITE_STATUSES.includes(status as FavoriteStatus)) return null;
    out.push({ ...ref, status: status as FavoriteStatus | null });
  }
  return out;
}

/** The followed series (Kenning's decision 63), a repeated series dropped (the first stays); null when the list or an entry isn't usable. */
function favoriteSeriesOf(v: unknown): WorkspaceFavoriteSeries[] | null {
  if (!Array.isArray(v) || v.length > MAX_FAVORITE_SERIES) return null;
  const out: WorkspaceFavoriteSeries[] = [];
  for (const e of v) {
    if (!isObject(e) || !isTicker(e.seriesTicker) || !isEventTitle(e.title)) return null;
    const { seen } = e;
    if (seen !== null && (!Array.isArray(seen) || seen.length > MAX_SERIES_SEEN || !seen.every(isTicker))) return null;
    if (!out.some((x) => x.seriesTicker === e.seriesTicker)) out.push({ seriesTicker: e.seriesTicker, title: e.title, seen: seen === null ? null : [...new Set(seen as string[])] });
  }
  return out;
}

/** The starred perps (the owner, 2026-12-03), a repeated perp dropped (the first stays); null when the list or an entry isn't usable. */
function favoritePerpsOf(v: unknown): WorkspaceFavoritePerp[] | null {
  if (!Array.isArray(v) || v.length > MAX_FAVORITE_PERPS) return null;
  const out: WorkspaceFavoritePerp[] = [];
  for (const e of v) {
    if (!isObject(e) || !isTicker(e.ticker) || !isEventTitle(e.title)) return null;
    if (!out.some((x) => x.ticker === e.ticker)) out.push({ ticker: e.ticker, title: e.title });
  }
  return out;
}

/**
 * The layout's grid (decision 60), read leniently as the side panel's state is: a shape but one, and its cells' tabs (indexes of the
 * workspace's tabs, each once, at most the shape's count); anything else dropped (one tab in view).
 */
function gridOf(v: unknown, tabCount: number): WorkspaceGrid | undefined {
  if (!isObject(v) || typeof v.shape !== 'string' || v.shape === 'one' || !GRID_SHAPES.includes(v.shape as GridShape) || !Array.isArray(v.cells)) return undefined;
  const shape = v.shape as GridShape;
  const cells = v.cells.filter((c, i, all): c is number => isInt(c, 0, tabCount - 1) && all.indexOf(c) === i).slice(0, GRID_CELLS[shape]);
  return { shape, cells };
}

/** The grid's sync switches (decision 60, 195a), read leniently as the grid is: each kept when it is `true`, anything else off. */
function syncOf(v: unknown): WorkspaceSync | undefined {
  if (!isObject(v)) return undefined;
  const sync: WorkspaceSync = { ...(v.crosshair === true ? { crosshair: true as const } : {}), ...(v.range === true ? { range: true as const } : {}) };
  return sync.crosshair || sync.range ? sync : undefined;
}

/** A tab's chart type, read leniently as its indicators are (decision 59): one of CHART_TYPES but candles (the default) kept, anything else dropped. */
const chartTypeOf = (v: unknown): { chartType?: ChartType } => (typeof v === 'string' && v !== 'candles' && CHART_TYPES.includes(v as ChartType) ? { chartType: v as ChartType } : {});

/**
 * The workspace in `v` if every part is usable, else undefined (nothing is kept from a damaged one: a file's or the renderer's).
 * At most `MAX_WORKSPACE_TABS` tabs; tickers by the ticker rule; the interval one of the chart's six. A tab is an event's (no `kind`) or a
 * perp's (`kind: 'perp'`, its ticker and interval); any other kind refuses the workspace; two tabs of one instrument are both kept (a tab
 * duplicated: decision 60, 193a); `active` is null or the index of a tab. The search history (at most 20) and the favorites (at most 50) are optional, kept only when given
 * (Kenning's decision 58): a ticker, a title of printable text and, for a favorite, its status or null; a repeated event is dropped. So are the
 * followed series (at most 20, Kenning's decision 63): a ticker, a title, and the open events seen (at most 200 tickers) or null; and the
 * starred perps (at most 50, the owner, 2026-12-03): a ticker and a title, a repeated perp dropped. The two sort
 * choices (Kenning's decision 63, point 5) and the favorites' one group shown (point 6) are optional, and one of their words when given.
 * Each tab's indicators and detectors (decision 55) and the side panel's state are read leniently (`indicatorsOf`, `detectorsOf`,
 * `panelOf`): a part not usable is dropped, never the workspace.
 */
export function parseWorkspace(v: unknown): Workspace | undefined {
  if (!isObject(v) || v.version !== 1 || !Array.isArray(v.tabs) || v.tabs.length > MAX_WORKSPACE_TABS) return undefined;
  const tabs: WorkspaceTab[] = [];
  for (const t of v.tabs) {
    const tab = tabOf(t, true);
    if (tab === undefined) return undefined;
    tabs.push(tab);
  }
  const { active } = v;
  if (active !== null && !isInt(active, 0, v.tabs.length - 1)) return undefined;
  const history = v.history === undefined ? undefined : eventRefs(v.history, MAX_WORKSPACE_HISTORY);
  const favorites = v.favorites === undefined ? undefined : favoritesOf(v.favorites);
  const favoriteSeries = v.favoriteSeries === undefined ? undefined : favoriteSeriesOf(v.favoriteSeries);
  const favoritePerps = v.favoritePerps === undefined ? undefined : favoritePerpsOf(v.favoritePerps);
  if (history === null || favorites === null || favoriteSeries === null || favoritePerps === null) return undefined;
  const { favoritesSort, seriesSort, favoritesOnly } = v;
  if (favoritesOnly !== undefined && !FAVORITES_ONLY.includes(favoritesOnly as FavoritesOnly)) return undefined;
  if (favoritesSort !== undefined && !FAVORITES_SORTS.includes(favoritesSort as FavoritesSort)) return undefined;
  if (seriesSort !== undefined && !SERIES_PANEL_SORTS.includes(seriesSort as SeriesPanelSort)) return undefined;
  const panel = panelOf(v.panel);
  const grid = gridOf(v.grid, tabs.length);
  const sync = syncOf(v.sync);
  const layouts = layoutsOf(v.layouts);
  const templates = templatesOf(v.templates);
  return {
    version: 1,
    tabs,
    active,
    ...(history !== undefined ? { history } : {}),
    ...(favorites !== undefined ? { favorites } : {}),
    ...(favoriteSeries !== undefined ? { favoriteSeries } : {}),
    ...(favoritePerps !== undefined ? { favoritePerps } : {}),
    ...(favoritesSort !== undefined ? { favoritesSort: favoritesSort as FavoritesSort } : {}),
    ...(seriesSort !== undefined ? { seriesSort: seriesSort as SeriesPanelSort } : {}),
    ...(favoritesOnly !== undefined ? { favoritesOnly: favoritesOnly as FavoritesOnly } : {}),
    ...(panel !== undefined ? { panel } : {}),
    ...(grid !== undefined ? { grid } : {}),
    ...(sync !== undefined ? { sync } : {}),
    ...(layouts !== undefined ? { layouts } : {}),
    ...(templates !== undefined ? { templates } : {}),
  };
}

/**
 * A saved tab: a perp's (`kind: 'perp'`, its ticker and interval) or an event's (no `kind`; its ticker, the market selected or null, the
 * view and the interval), with its indicators, its detectors when `detectors` (a layout's tabs keep none) and its chart type, those read
 * leniently; undefined when it isn't usable, or is of another kind.
 */
function tabOf(t: unknown, detectors: boolean): WorkspaceTab | undefined {
  if (!isObject(t)) return undefined;
  const own = () => {
    const indicators = indicatorsOf(t.indicators);
    const switches = detectors ? detectorsOf(t.detectors) : undefined;
    return { ...(indicators !== undefined ? { indicators } : {}), ...(switches !== undefined ? { detectors: switches } : {}), ...chartTypeOf(t.chartType) };
  };
  if (t.kind === 'perp') {
    const { ticker, interval } = t;
    if (!isTicker(ticker) || !CHART_INTERVALS.includes(interval as ChartInterval)) return undefined;
    return { kind: 'perp', ticker, interval: interval as ChartInterval, ...own() };
  }
  if (t.kind !== undefined || !isTicker(t.eventTicker)) return undefined;
  const { selectedMarket, view, interval } = t;
  if (selectedMarket !== null && !isTicker(selectedMarket)) return undefined;
  if (view !== 'yes' && view !== 'no') return undefined;
  if (!CHART_INTERVALS.includes(interval as ChartInterval)) return undefined;
  return { eventTicker: t.eventTicker, selectedMarket, view, interval: interval as ChartInterval, ...own() };
}

/** A saved layout's or template's name: printable text, trimmed, of 1 to MAX_SAVED_NAME characters. */
export const isSavedName = (n: unknown): n is string => typeof n === 'string' && n.length >= 1 && n.length <= MAX_SAVED_NAME && n.trim() === n && !/[\u0000-\u001f\u007f]/.test(n);

/**
 * The saved layouts (decision 60, 196a), read leniently as the grid is: a layout whose name isn't usable or repeats one before it (case
 * aside), whose shape isn't known, or whose tabs aren't usable or outnumber its shape's cells is dropped, never the workspace; its tabs'
 * detectors aren't kept. At most MAX_SAVED_ITEMS; undefined when none is left.
 */
function layoutsOf(v: unknown): WorkspaceLayout[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: WorkspaceLayout[] = [];
  for (const l of v) {
    if (out.length >= MAX_SAVED_ITEMS) break;
    if (!isObject(l) || !isSavedName(l.name) || !GRID_SHAPES.includes(l.shape as GridShape) || !Array.isArray(l.tabs)) continue;
    const name = l.name;
    const shape = l.shape as GridShape;
    if (out.some((x) => x.name.toLowerCase() === name.toLowerCase()) || l.tabs.length < 1 || l.tabs.length > GRID_CELLS[shape]) continue;
    const tabs = l.tabs.map((t) => tabOf(t, false));
    if (tabs.every((t): t is WorkspaceTab => t !== undefined)) out.push({ name, shape, tabs });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * The indicator templates (decision 60, 197a), read leniently as the layouts are: a template whose name isn't usable or repeats one
 * before it (case aside), or with no usable indicator (`indicatorsOf`), is dropped. At most MAX_SAVED_ITEMS; undefined when none is left.
 */
function templatesOf(v: unknown): WorkspaceTemplate[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: WorkspaceTemplate[] = [];
  for (const t of v) {
    if (out.length >= MAX_SAVED_ITEMS) break;
    if (!isObject(t) || !isSavedName(t.name)) continue;
    const name = t.name;
    const indicators = indicatorsOf(t.indicators);
    if (indicators !== undefined && !out.some((x) => x.name.toLowerCase() === name.toLowerCase())) out.push({ name, indicators });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * The side panel's state (decision 54), read leniently: the panel is the owner's layout, not money, so a bad field is dropped (its default)
 * and never refuses the workspace. `collapsed` is kept only as `true`; `width` only as an integer within the panel's bounds; `closed` keeps the
 * section ids that fit the id rule, each once, at most MAX_SIDE_PANEL_CLOSED; `sizes` keeps the entries whose id fits the rule and whose weight is a
 * finite number within SIDE_PANEL_MIN_WEIGHT and SIDE_PANEL_MAX_WEIGHT, at most MAX_SIDE_PANEL_CLOSED of them. Undefined when nothing is left to keep.
 */
function panelOf(v: unknown): WorkspacePanel | undefined {
  if (!isObject(v)) return undefined;
  const out: WorkspacePanel = {};
  if (v.collapsed === true) out.collapsed = true;
  if (isInt(v.width, SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_MAX_WIDTH)) out.width = v.width;
  if (Array.isArray(v.closed)) {
    const closed = [...new Set(v.closed.filter((id): id is string => typeof id === 'string' && SIDE_PANEL_SECTION_ID.test(id)))].slice(0, MAX_SIDE_PANEL_CLOSED);
    if (closed.length > 0) out.closed = closed;
  }
  if (isObject(v.sizes)) {
    const sizes = Object.entries(v.sizes)
      .filter((e): e is [string, number] => SIDE_PANEL_SECTION_ID.test(e[0]) && typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] >= SIDE_PANEL_MIN_WEIGHT && e[1] <= SIDE_PANEL_MAX_WEIGHT)
      .slice(0, MAX_SIDE_PANEL_CLOSED);
    if (sizes.length > 0) out.sizes = Object.fromEntries(sizes);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A tab's detectors' switches (decision 55), read leniently as its indicators are: kept, a kind by the word rule not already kept, with
 * each switch only as `true`; one with no switch set is dropped; at most MAX_TAB_DETECTORS. Undefined when none is left.
 */
function detectorsOf(v: unknown): WorkspaceDetector[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: WorkspaceDetector[] = [];
  for (const e of v) {
    if (out.length >= MAX_TAB_DETECTORS) break;
    if (!isObject(e) || typeof e.kind !== 'string' || !INDICATOR_WORD.test(e.kind) || out.some((x) => x.kind === e.kind)) continue;
    const d: WorkspaceDetector = { kind: e.kind, ...(e.on === true ? { on: true as const } : {}), ...(e.interrupt === true ? { interrupt: true as const } : {}), ...(e.shown === true ? { shown: true as const } : {}) };
    if (d.on || d.interrupt || d.shown) out.push(d);
  }
  return out.length > 0 ? out : undefined;
}

/** A colour as the colour control gives it. */
const INDICATOR_COLOR = /^#[0-9a-f]{6}([0-9a-f]{2})?$/;

/**
 * A tab's indicators (decision 55, 170b), read leniently as the side panel is: the chart's layout, not money, so an indicator that isn't
 * usable is dropped and never refuses the workspace. Kept: an id that is a whole number from 1 not already taken, a kind by the word rule,
 * the inputs whose key fits the rule and whose value is a finite number, `hidden` only as `true`, and the colours whose key fits the rule
 * and whose value is '#rrggbb' or '#rrggbbaa'; at most MAX_INDICATOR_FIELDS inputs and colours each, and MAX_TAB_INDICATORS indicators.
 * Whether a kind and its inputs mean anything is the page's to judge, against the detection package's catalog. Undefined when none is
 * left.
 */
function indicatorsOf(v: unknown): WorkspaceIndicator[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: WorkspaceIndicator[] = [];
  for (const e of v) {
    if (out.length >= MAX_TAB_INDICATORS) break;
    if (!isObject(e) || !isInt(e.id, 1, 2 ** 31 - 1) || out.some((x) => x.id === e.id)) continue;
    if (typeof e.kind !== 'string' || !INDICATOR_WORD.test(e.kind)) continue;
    const params = isObject(e.params)
      ? Object.fromEntries(Object.entries(e.params).filter((p): p is [string, number] => INDICATOR_WORD.test(p[0]) && typeof p[1] === 'number' && Number.isFinite(p[1])).slice(0, MAX_INDICATOR_FIELDS))
      : {};
    const colors = isObject(e.colors)
      ? Object.entries(e.colors).filter((c): c is [string, string] => INDICATOR_WORD.test(c[0]) && typeof c[1] === 'string' && INDICATOR_COLOR.test(c[1])).slice(0, MAX_INDICATOR_FIELDS)
      : [];
    out.push({ id: e.id, kind: e.kind, params, ...(e.hidden === true ? { hidden: true as const } : {}), ...(colors.length > 0 ? { colors: Object.fromEntries(colors) } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

/** The value settings a settings-save must name (null is a valid bankroll, so "named" means not undefined). */
const VALUE_SETTING_KEYS = ['bankroll', 'kellyFraction', 'spreadThreshold', 'referenceSize', 'interestRate'] as const;

const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** A drawing's id: 1 to 40 letters, digits, `_` or `-`. */
const DRAWING_ID = /^[A-Za-z0-9_-]{1,40}$/;
/** A text drawing's words: 1 to MAX_DRAWING_TEXT characters, none a control character (a line break included: one line). */
const isDrawingText = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length >= 1 &&
  v.length <= MAX_DRAWING_TEXT &&
  [...v].every((ch) => {
    const code = ch.codePointAt(0)!;
    return code >= 32 && !(code >= 127 && code < 160);
  });
/** A drawing's price: finite, and within this either side of 0, so no arithmetic on it overflows. */
const MAX_DRAWING_PRICE = 1e12;

/**
 * An instrument's drawings (decision 57, 177a) in `v` if every one is usable, else undefined: at most MAX_DRAWINGS, each id once, each
 * of a known kind with its own number of anchors, each anchor a whole Unix second and a finite price, a text with its words (1 to
 * MAX_DRAWING_TEXT characters, none a control character) and no other kind with any, `locked` only as `true`. Strict, as a save from
 * the page with a drawing not usable is a bug, and a file with one is damage.
 */
export function parseDrawings(v: unknown): Drawing[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_DRAWINGS) return undefined;
  const out: Drawing[] = [];
  const ids = new Set<string>();
  for (const d of v) {
    if (!isObject(d) || typeof d.id !== 'string' || !DRAWING_ID.test(d.id) || ids.has(d.id)) return undefined;
    const { kind } = d;
    if (typeof kind !== 'string' || !Object.hasOwn(DRAWING_ANCHORS, kind)) return undefined;
    if (!Array.isArray(d.points) || d.points.length !== DRAWING_ANCHORS[kind as DrawingKind]) return undefined;
    const points: DrawingPoint[] = [];
    for (const p of d.points) {
      if (!isObject(p) || !isInt(p.time, 0, MAX_TS) || typeof p.price !== 'number' || !(Math.abs(p.price) <= MAX_DRAWING_PRICE)) return undefined;
      points.push({ time: p.time, price: p.price });
    }
    const { text, locked } = d;
    if (kind === 'text' ? !isDrawingText(text) : text !== undefined) return undefined;
    if (locked !== undefined && locked !== true) return undefined;
    ids.add(d.id);
    out.push({ id: d.id, kind: kind as DrawingKind, points, ...(kind === 'text' ? { text: text as string } : {}), ...(locked ? { locked } : {}) });
  }
  return out;
}

/**
 * An instrument's alerts (decision 57, 179a) in `v` if every one is usable with its `drawings`, else undefined: at most MAX_ALERTS, each
 * id once, on a drawing there (by its id) or on a finite price, never both, with a condition for a price or that drawing's kind
 * (`ALERT_CONDITIONS`), a known trigger, `interrupt` only as `true`, and `stopped` only as `true` and only on an only-once alert (the
 * one trigger that stops). Strict, as `parseDrawings` is.
 */
/** How many of `keys` an object holds: the known fields of a side of an indicator alert, of which it holds exactly one (others dropped). */
const heldOf = (v: Record<string, unknown>, keys: readonly string[]): number => keys.filter((k) => v[k] !== undefined).length;

/** One side of an indicator alert: `{ line }` (a word) or `{ price: true }`, one of the two. */
function operandOf(v: unknown): IndicatorOperand | undefined {
  if (!isObject(v) || heldOf(v, ['line', 'price']) !== 1) return undefined;
  if (v.line !== undefined) return typeof v.line === 'string' && INDICATOR_WORD.test(v.line) ? { line: v.line } : undefined;
  return v.price === true ? { price: true } : undefined;
}

const sameOperand = (a: IndicatorOperand, b: IndicatorOperand): boolean => ('price' in a ? 'price' in b : 'line' in b && b.line === a.line);

/**
 * An indicator alert's indicator (decision 58, 186a), as the condition takes it: its kind and inputs by the word rule a tab's
 * indicators are read by (at most MAX_INDICATOR_FIELDS, each a finite number), a chart's interval, a view; a line's condition
 * against a value (not the price's: that is a price alert), the price or another line, never the line watched; entering or exiting
 * between two lines, neither the one watched. Undefined when any of it isn't so.
 */
function indicatorOn(v: unknown, condition: AlertCondition): IndicatorAlertOn | undefined {
  if (!isObject(v)) return undefined;
  const { kind, params, interval, view, subject, against } = v;
  if (typeof kind !== 'string' || !INDICATOR_WORD.test(kind) || !isObject(params)) return undefined;
  const inputs = Object.entries(params);
  if (inputs.length > MAX_INDICATOR_FIELDS || !inputs.every(([k, n]) => INDICATOR_WORD.test(k) && typeof n === 'number' && Number.isFinite(n))) return undefined;
  if (!CHART_INTERVALS.includes(interval as ChartInterval) || (view !== 'yes' && view !== 'no')) return undefined;
  const watched = operandOf(subject);
  if (!watched || !isObject(against) || heldOf(against, ['value', 'line', 'price', 'lines']) !== 1) return undefined;
  let vs: IndicatorAlertOn['against'] | undefined;
  if (AREA_CONDITIONS.includes(condition)) {
    const l = against.lines;
    const ok = Array.isArray(l) && l.length === 2 && l.every((x) => typeof x === 'string' && INDICATOR_WORD.test(x)) && l[0] !== l[1];
    vs = ok && !('line' in watched && l.includes(watched.line)) ? { lines: [l[0] as string, l[1] as string] } : undefined;
  } else if (LINE_CONDITIONS.includes(condition)) {
    if (against.value !== undefined) vs = typeof against.value === 'number' && Math.abs(against.value) <= MAX_DRAWING_PRICE && !('price' in watched) ? { value: against.value } : undefined;
    else {
      const other = operandOf(against);
      vs = other && !sameOperand(other, watched) ? other : undefined;
    }
  }
  return vs ? { kind, params: Object.fromEntries(inputs) as Record<string, number>, interval: interval as ChartInterval, view, subject: watched, against: vs } : undefined;
}

export function parseAlerts(v: unknown, drawings: readonly Drawing[]): DrawingAlert[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_ALERTS) return undefined;
  const out: DrawingAlert[] = [];
  const ids = new Set<string>();
  for (const a of v) {
    if (!isObject(a) || typeof a.id !== 'string' || !DRAWING_ID.test(a.id) || ids.has(a.id)) return undefined;
    const { drawing, price, indicator, condition, trigger, interrupt, stopped } = a;
    if (typeof condition !== 'string' || typeof trigger !== 'string' || !ALERT_TRIGGERS.includes(trigger as AlertTrigger)) return undefined;
    let on: { drawing: string } | { price: number } | { indicator: IndicatorAlertOn };
    if (indicator !== undefined) {
      const i = drawing === undefined && price === undefined ? indicatorOn(indicator, condition as AlertCondition) : undefined;
      if (!i) return undefined;
      on = { indicator: i };
    } else if (drawing !== undefined) {
      const d = drawings.find((x) => x.id === drawing);
      if (price !== undefined || !d || !ALERT_CONDITIONS[d.kind].includes(condition as AlertCondition)) return undefined;
      on = { drawing: d.id };
    } else {
      if (typeof price !== 'number' || !(Math.abs(price) <= MAX_DRAWING_PRICE) || !LINE_CONDITIONS.includes(condition as AlertCondition)) return undefined;
      on = { price };
    }
    if ((interrupt !== undefined && interrupt !== true) || (stopped !== undefined && (stopped !== true || trigger !== 'once'))) return undefined;
    ids.add(a.id);
    out.push({ id: a.id, ...on, condition: condition as AlertCondition, trigger: trigger as AlertTrigger, ...(interrupt ? { interrupt } : {}), ...(stopped ? { stopped } : {}) });
  }
  return out;
}

export function parseUiMessage(data: unknown): ParseResult {
  if (!isObject(data)) return { ok: false, reason: 'not an object' };
  const { type, id } = data;
  if (typeof type !== 'string') return { ok: false, reason: 'no type' };
  // A drop reason names the type for the log line: a known type as it is, an unknown one cut to 30 characters with anything
  // outside printable ASCII replaced by `?`.
  if (!KNOWN_TYPES.includes(type)) return { ok: false, reason: `unknown type "${type.slice(0, 30).replace(/[^ -~]/g, '?')}"` };
  if (!isInt(id, 0, MAX_ID)) return { ok: false, reason: `${type}: bad id` };
  const bad = (reason: string): ParseResult => ({ ok: false, reason, id });

  switch (type) {
    case 'search': {
      const { text, limit } = data;
      if (typeof text !== 'string' || text.length > MAX_SEARCH_LENGTH) return bad('search: bad text');
      if (!isInt(limit, 1, 100)) return bad('search: bad limit');
      return { ok: true, message: { type, id, text, limit } };
    }
    case 'ledger-export':
      return { ok: true, message: { type, id } };
    case 'records-backfill': {
      const { action } = data;
      if (action !== 'start' && action !== 'status' && action !== 'cancel') return bad('records-backfill: bad action');
      return { ok: true, message: { type, id, action } };
    }
    case 'records-year': {
      const { year } = data;
      if (year !== null && !isInt(year, 2000, 2100)) return bad('records-year: bad year');
      return { ok: true, message: { type, id, year } };
    }
    case 'records-8949': {
      const { year } = data;
      if (!isInt(year, 2000, 2100)) return bad('records-8949: bad year');
      return { ok: true, message: { type, id, year } };
    }
    case 'records-check': {
      // The file's text as main read it: a string of at most MAX_RECORDS_FILE_BYTES characters (UTF-8 never has fewer bytes than characters).
      const { year, csv } = data;
      if (!isInt(year, 2000, 2100)) return bad('records-check: bad year');
      if (typeof csv !== 'string' || csv.length > MAX_RECORDS_FILE_BYTES) return bad('records-check: bad csv');
      return { ok: true, message: { type, id, year, csv } };
    }
    case 'records-interest': {
      // Dollars and cents as on the form: at most nine whole digits and two decimals, never a sign or a float.
      const { year, amount } = data;
      if (!isInt(year, 2000, 2100)) return bad('records-interest: bad year');
      if (amount !== null && (typeof amount !== 'string' || !/^\d{1,9}(\.\d{1,2})?$/.test(amount))) return bad('records-interest: bad amount');
      return { ok: true, message: { type, id, year, amount } };
    }
    case 'series-events':
    case 'series-open-events': {
      // The series names a request to Kalshi (the panel's) or a catalog read, so it follows the ticker rule.
      const { seriesTicker } = data;
      if (typeof seriesTicker !== 'string' || !TICKER.test(seriesTicker)) return bad(`${type}: bad seriesTicker`);
      return { ok: true, message: { type, id, seriesTicker } };
    }
    case 'market': {
      const { ticker, refresh } = data;
      if (typeof ticker !== 'string' || !TICKER.test(ticker)) return bad('market: bad ticker');
      if (typeof refresh !== 'boolean') return bad('market: bad refresh');
      return { ok: true, message: { type, id, ticker, refresh } };
    }
    case 'candles': {
      const { ticker, periodMinutes, fromTs, toTs } = data;
      if (typeof ticker !== 'string' || !TICKER.test(ticker)) return bad('candles: bad ticker');
      if (!PERIODS.includes(periodMinutes as Period)) return bad('candles: bad period');
      if (!isInt(fromTs, 0, MAX_TS) || !isInt(toTs, 0, MAX_TS) || fromTs >= toTs) return bad('candles: bad range');
      return { ok: true, message: { type, id, ticker, periodMinutes: periodMinutes as Period, fromTs, toTs } };
    }
    case 'perp-market':
    case 'perp-book': {
      // The ticker names a request to Kalshi, so it follows the ticker rule.
      const { ticker } = data;
      if (!isTicker(ticker)) return bad(`${type}: bad ticker`);
      return { ok: true, message: { type, id, ticker } };
    }
    case 'perp-candles': {
      // One of the chart's six intervals; the range is whole seconds inside the window, from before to, at most MAX_PERP_CANDLE_BARS bars long.
      const { ticker, periodMinutes, fromTs, toTs } = data;
      if (!isTicker(ticker)) return bad('perp-candles: bad ticker');
      if (!CHART_INTERVALS.includes(periodMinutes as ChartInterval)) return bad('perp-candles: bad period');
      if (!isInt(fromTs, 0, MAX_TS) || !isInt(toTs, 0, MAX_TS) || fromTs >= toTs || (toTs - fromTs) / ((periodMinutes as number) * 60) > MAX_PERP_CANDLE_BARS) return bad('perp-candles: bad range');
      return { ok: true, message: { type, id, ticker, periodMinutes: periodMinutes as ChartInterval, fromTs, toTs } };
    }
    case 'perp-funding': {
      // The range is whole seconds inside the window, from before to, at most MAX_PERP_FUNDING_DAYS long.
      const { ticker, fromTs, toTs } = data;
      if (!isTicker(ticker)) return bad('perp-funding: bad ticker');
      if (!isInt(fromTs, 0, MAX_TS) || !isInt(toTs, 0, MAX_TS) || fromTs >= toTs || toTs - fromTs > MAX_PERP_FUNDING_DAYS * 86_400) return bad('perp-funding: bad range');
      return { ok: true, message: { type, id, ticker, fromTs, toTs } };
    }
    case 'perp-premium': {
      // The range is whole seconds inside the window, from before to, at most MAX_PERP_PREMIUM_SEC long.
      const { ticker, fromTs, toTs } = data;
      if (!isTicker(ticker)) return bad('perp-premium: bad ticker');
      if (!isInt(fromTs, 0, MAX_TS) || !isInt(toTs, 0, MAX_TS) || fromTs >= toTs || toTs - fromTs > MAX_PERP_PREMIUM_SEC) return bad('perp-premium: bad range');
      return { ok: true, message: { type, id, ticker, fromTs, toTs } };
    }
    case 'perp-list':
      // The whole list, so nothing but the id to check.
      return { ok: true, message: { type, id } };
    case 'cancel':
      return { ok: true, message: { type, id } };
    case 'live-subscribe': {
      const { ticker, periodMinutes, book, bars, bookLevels, record } = data;
      if (typeof ticker !== 'string' || !TICKER.test(ticker)) return bad('live-subscribe: bad ticker');
      if (!PERIODS.includes(periodMinutes as Period)) return bad('live-subscribe: bad period');
      if (typeof book !== 'boolean') return bad('live-subscribe: bad book');
      if (bars !== undefined && typeof bars !== 'boolean') return bad('live-subscribe: bad bars');
      if (bookLevels !== undefined && !isInt(bookLevels, 1, MAX_BOOK_LEVELS)) return bad('live-subscribe: bad bookLevels');
      if (record !== undefined && typeof record !== 'boolean') return bad('live-subscribe: bad record');
      return {
        ok: true,
        message: {
          type, id, ticker, periodMinutes: periodMinutes as Period, book,
          ...(bars !== undefined ? { bars } : {}),
          ...(bookLevels !== undefined ? { bookLevels } : {}),
          ...(record !== undefined ? { record } : {}),
        },
      };
    }
    case 'live-unsubscribe':
      return { ok: true, message: { type, id } };
    case 'event-subscribe': {
      // An event ticker follows the same rules as a market's: it names a request to Kalshi and a key in the core's maps.
      const { eventTicker, record } = data;
      if (typeof eventTicker !== 'string' || !TICKER.test(eventTicker)) return bad('event-subscribe: bad eventTicker');
      if (typeof record !== 'boolean') return bad('event-subscribe: bad record');
      return { ok: true, message: { type, id, eventTicker, record } };
    }
    case 'event-unsubscribe':
      return { ok: true, message: { type, id } };
    case 'event-history': {
      const { seriesTicker, eventTicker, periodMinutes, fromTs, toTs } = data;
      if (typeof seriesTicker !== 'string' || !TICKER.test(seriesTicker)) return bad('event-history: bad seriesTicker');
      if (typeof eventTicker !== 'string' || !TICKER.test(eventTicker)) return bad('event-history: bad eventTicker');
      if (periodMinutes !== 1 && periodMinutes !== 60) return bad('event-history: bad period');
      // The span is bounded in slots, not seconds: one slot is a minute or an hour, and the core answers with one point per slot.
      if (!isInt(fromTs, 0, MAX_TS) || !isInt(toTs, 0, MAX_TS) || fromTs >= toTs || (toTs - fromTs) / (periodMinutes * 60) > MAX_EVENT_HISTORY_SLOTS) return bad('event-history: bad range');
      return { ok: true, message: { type, id, seriesTicker, eventTicker, periodMinutes: periodMinutes as EventHistoryPeriod, fromTs, toTs } };
    }
    case 'followed-load':
      return { ok: true, message: { type, id } };
    case 'followed-set': {
      // The series ticker names a request to Kalshi and a key in the core's file; `follow` must be a real boolean, so a missing one can't pass as "unfollow".
      const { seriesTicker, follow } = data;
      if (typeof seriesTicker !== 'string' || !TICKER.test(seriesTicker)) return bad('followed-set: bad seriesTicker');
      if (typeof follow !== 'boolean') return bad('followed-set: bad follow');
      return { ok: true, message: { type, id, seriesTicker, follow } };
    }
    case 'probabilities-set': {
      // Every ticker names a key in the core's file, and the values are tenths of a percent, so a fractional or out-of-range one is refused rather than rounded.
      const { eventTicker, values } = data;
      if (typeof eventTicker !== 'string' || !TICKER.test(eventTicker)) return bad('probabilities-set: bad eventTicker');
      if (!Array.isArray(values) || values.length === 0 || values.length > MAX_PROBABILITY_VALUES) return bad('probabilities-set: bad values');
      const seen = new Set<string>();
      const clean: OwnerProbability[] = [];
      for (const v of values) {
        if (!isObject(v)) return bad('probabilities-set: bad values');
        const { marketTicker, value } = v;
        if (typeof marketTicker !== 'string' || !TICKER.test(marketTicker)) return bad('probabilities-set: bad marketTicker');
        if (seen.has(marketTicker)) return bad('probabilities-set: a market twice');
        seen.add(marketTicker);
        if (value !== null && !isInt(value, 0, MAX_OWNER_PROBABILITY)) return bad('probabilities-set: bad value');
        clean.push({ marketTicker, value });
      }
      return { ok: true, message: { type, id, eventTicker, values: clean } };
    }
    case 'probabilities-method': {
      const { eventTicker, method } = data;
      if (typeof eventTicker !== 'string' || !TICKER.test(eventTicker)) return bad('probabilities-method: bad eventTicker');
      if (typeof method !== 'string' || !FAIR_METHODS.includes(method as FairMethod)) return bad('probabilities-method: bad method');
      return { ok: true, message: { type, id, eventTicker, method: method as FairMethod } };
    }
    case 'track-record': {
      const { seriesTicker } = data;
      if (typeof seriesTicker !== 'string' || !TICKER.test(seriesTicker)) return bad('track-record: bad seriesTicker');
      return { ok: true, message: { type, id, seriesTicker } };
    }
    case 'value-refresh': {
      const { eventTicker } = data;
      if (typeof eventTicker !== 'string' || !TICKER.test(eventTicker)) return bad('value-refresh: bad eventTicker');
      return { ok: true, message: { type, id, eventTicker } };
    }
    case 'browse': {
      const { text, category, status, closing, sort, offset, limit } = data;
      if (typeof text !== 'string' || text.length > MAX_SEARCH_LENGTH) return bad('browse: bad text');
      if (category !== null && (typeof category !== 'string' || category.length < 1 || category.length > MAX_CATEGORY_LENGTH)) return bad('browse: bad category');
      if (!BROWSE_STATUSES.includes(status as string)) return bad('browse: bad status');
      if (!BROWSE_CLOSINGS.includes(closing as string)) return bad('browse: bad closing');
      if (!BROWSE_SORTS.includes(sort as string)) return bad('browse: bad sort');
      if (!isInt(offset, 0, MAX_BROWSE_OFFSET)) return bad('browse: bad offset');
      if (!isInt(limit, 1, MAX_BROWSE_LIMIT)) return bad('browse: bad limit');
      return { ok: true, message: { type, id, text, category, status: status as BrowseStatus, closing: closing as BrowseClosing, sort: sort as BrowseSort, offset, limit } };
    }
    case 'categories':
      return { ok: true, message: { type, id } };
    case 'market-rows': {
      const { tickers } = data;
      if (!Array.isArray(tickers) || tickers.length > MAX_ROW_TICKERS || !tickers.every((t) => typeof t === 'string' && TICKER.test(t))) return bad('market-rows: bad tickers');
      return { ok: true, message: { type, id, tickers: tickers as string[] } };
    }
    case 'watchlist-load':
    case 'status-subscribe':
    case 'status-unsubscribe':
      return { ok: true, message: { type, id } };
    case 'watchlist-create':
    case 'watchlist-delete': {
      const { name } = data;
      if (!isName(name)) return bad(`${type}: bad name`);
      return { ok: true, message: { type, id, name } };
    }
    case 'watchlist-rename': {
      const { name, newName } = data;
      if (!isName(name) || !isName(newName)) return bad('watchlist-rename: bad name');
      return { ok: true, message: { type, id, name, newName } };
    }
    case 'watchlist-add':
    case 'watchlist-remove': {
      const { list, ticker } = data;
      if (!isName(list)) return bad(`${type}: bad list`);
      if (typeof ticker !== 'string' || !TICKER.test(ticker)) return bad(`${type}: bad ticker`);
      return { ok: true, message: { type, id, list, ticker } };
    }
    case 'settings-load':
    case 'workspace-load':
      return { ok: true, message: { type, id } };
    case 'workspace-save': {
      const workspace = parseWorkspace(data.workspace);
      if (!workspace) return bad('workspace-save: bad workspace');
      return { ok: true, message: { type, id, workspace } };
    }
    case 'drawings-load': {
      const { ticker } = data;
      if (!isTicker(ticker)) return bad('drawings-load: bad ticker');
      return { ok: true, message: { type, id, ticker } };
    }
    case 'drawings-save': {
      const { ticker } = data;
      if (!isTicker(ticker)) return bad('drawings-save: bad ticker');
      const drawings = parseDrawings(data.drawings);
      if (!drawings) return bad('drawings-save: bad drawings');
      const alerts = parseAlerts(data.alerts, drawings);
      if (!alerts) return bad('drawings-save: bad alerts');
      return { ok: true, message: { type, id, ticker, drawings, alerts } };
    }
    case 'fills': {
      const { ticker, fromTs } = data;
      if (!isTicker(ticker)) return bad('fills: bad ticker');
      if (!isInt(fromTs, 0, MAX_TS)) return bad('fills: bad fromTs');
      return { ok: true, message: { type, id, ticker, fromTs } };
    }
    case 'settings-save': {
      const given = data.settings;
      if (isObject(given) && VALUE_SETTING_KEYS.some((k) => given[k] === undefined)) return bad('settings-save: bad settings');
      const settings = parseSettings(given);
      if (!settings) return bad('settings-save: bad settings');
      return { ok: true, message: { type, id, settings } };
    }
    case 'band': {
      const { ticker, periodMinutes, fromTs, toTs } = data;
      if (typeof ticker !== 'string' || !TICKER.test(ticker)) return bad('band: bad ticker');
      if (!PERIODS.includes(periodMinutes as Period)) return bad('band: bad period');
      if (!isInt(fromTs, 0, MAX_TS) || !isInt(toTs, 0, MAX_TS) || fromTs >= toTs) return bad('band: bad range');
      return { ok: true, message: { type, id, ticker, periodMinutes: periodMinutes as Period, fromTs, toTs } };
    }
    case 'watchlist-visible': {
      const { name, visible } = data;
      if (!isName(name)) return bad('watchlist-visible: bad name');
      if (typeof visible !== 'boolean') return bad('watchlist-visible: bad visible');
      return { ok: true, message: { type, id, name, visible } };
    }
    case 'watchlist-record': {
      const { list, ticker, record } = data;
      if (!isName(list)) return bad('watchlist-record: bad list');
      if (typeof ticker !== 'string' || !TICKER.test(ticker)) return bad('watchlist-record: bad ticker');
      if (typeof record !== 'boolean') return bad('watchlist-record: bad record');
      return { ok: true, message: { type, id, list, ticker, record } };
    }
    case 'account-subscribe':
    case 'account-unsubscribe':
      return { ok: true, message: { type, id } };
    default:
      return { ok: false, reason: 'unreachable' };
  }
}
