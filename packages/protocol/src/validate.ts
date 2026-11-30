/**
 * Checks a message that arrived on the data channel, which the renderer controls and the core must not trust.
 * Hand-written on purpose: the messages are few, and a validator library would be a dependency for little.
 */
import { DEFAULT_SETTINGS, FAIR_METHODS, MAX_OWNER_PROBABILITY, MAX_RECORDS_FILE_BYTES, MAX_PAYOFF_LEGS, MAX_PAYOFF_PRESETS, MAX_PAYOFF_PRICE, MAX_PAYOFF_QUANTITY, MAX_PRESET_OUTCOME, MAX_PROBABILITY_VALUES, PAYOFF_PRESET_KINDS, SETTINGS_LIMITS, TICKET_MAX_COUNT, TICKET_MAX_PRICE, TICKET_MIN_COUNT, CHART_INTERVALS, FAVORITE_STATUSES, FAVORITES_SORTS, SERIES_PANEL_SORTS, FAVORITES_ONLY, type FavoritesOnly, type FavoritesSort, type SeriesPanelSort, type AppSettings, type FavoriteStatus, type WorkspaceEventRef, type WorkspaceFavorite, type WorkspaceFavoriteSeries, type BrowseClosing, type BrowseSort, type BrowseStatus, type EventHistoryPeriod, type FairMethod, type OwnerProbability, type PayoffLeg, type PayoffPresetKind, type PayoffPresetSpec, type Period, type TicketIntent, type UiToCore, type Workspace, type WorkspaceTab, type ChartInterval } from './index';
import { PERIODS } from './periods';

export type ParseResult =
  | { ok: true; message: UiToCore }
  /** `id` is set when the type and id were fine but the rest wasn't, so the sender can be told. */
  | { ok: false; reason: string; id?: number };

const KNOWN_TYPES = ['search', 'series-events', 'series-open-events', 'ledger-export', 'records-backfill', 'records-year', 'records-interest', 'records-check', 'records-8949', 'market', 'candles', 'cancel', 'live-subscribe', 'live-unsubscribe', 'event-subscribe', 'event-unsubscribe', 'payoff-subscribe', 'payoff-legs', 'payoff-presets', 'payoff-unsubscribe', 'next-events', 'event-history', 'followed-load', 'followed-set', 'probabilities-set', 'probabilities-method', 'track-record',
  'browse', 'categories', 'market-rows', 'watchlist-load', 'watchlist-create', 'watchlist-rename', 'watchlist-delete', 'watchlist-add', 'watchlist-remove', 'watchlist-record', 'watchlist-visible', 'status-subscribe', 'status-unsubscribe', 'settings-load', 'settings-save', 'workspace-load', 'workspace-save', 'fills', 'band', 'value-refresh',
  'ticket-preview', 'ticket-place', 'ticket-take', 'ticket-cancel', 'ticket-amend', 'ticket-close', 'ticket-put-back', 'ticket-subscribe', 'ticket-unsubscribe',
  'account-subscribe', 'account-unsubscribe', 'perp-market', 'perp-candles', 'perp-book'];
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
/** The most next events one request may ask for, and the most slots one event-history request may span (Kalshi stops an event's candles at 5,000 periods times markets). */
export const MAX_NEXT_EVENTS = 3;
export const MAX_EVENT_HISTORY_SLOTS = 5000;
/**
 * The perp reads (the chart phase): the most bars one perp-candles request may span (the chart asks for 400 at a time; at 15 minutes, 1,000 bars
 * are 15,000 one-minute candles, three of Kalshi's calls), the most book levels a side the core sends, and the most perps a search answers.
 */
export const MAX_PERP_CANDLE_BARS = 1000;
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

/**
 * The workspace in `v` if every part is usable, else undefined (nothing is kept from a damaged one: a file's or the renderer's).
 * At most `MAX_WORKSPACE_TABS` tabs; tickers by the ticker rule; the interval one of the chart's six; a tab for an event already open is
 * dropped (the first stays). A tab is an event's (no `kind`) or a perp's (`kind: 'perp'`, its ticker and interval; a perp already open is
 * dropped too); any other kind refuses the workspace; `active` is null or the index of a tab (counted after any drop: it follows its tab, and falls back to null
 * if its tab was the dropped one). The search history (at most 20) and the favorites (at most 50) are optional, kept only when given
 * (Kenning's decision 58): a ticker, a title of printable text and, for a favorite, its status or null; a repeated event is dropped. So are the
 * followed series (at most 20, Kenning's decision 63): a ticker, a title, and the open events seen (at most 200 tickers) or null. The two sort
 * choices (Kenning's decision 63, point 5) and the favorites' one group shown (point 6) are optional, and one of their words when given.
 */
export function parseWorkspace(v: unknown): Workspace | undefined {
  if (!isObject(v) || v.version !== 1 || !Array.isArray(v.tabs) || v.tabs.length > MAX_WORKSPACE_TABS) return undefined;
  const tabs: WorkspaceTab[] = [];
  const kept: number[] = []; // for each given tab, its index in `tabs`, or -1 when it was a duplicate
  for (const t of v.tabs) {
    if (!isObject(t)) return undefined;
    // A perp's tab (the chart phase): its ticker and interval only; a perp already open is dropped as an event is. Any other kind is refused.
    if (t.kind === 'perp') {
      const { ticker, interval } = t;
      if (!isTicker(ticker) || !CHART_INTERVALS.includes(interval as ChartInterval)) return undefined;
      const repeat = tabs.some((x) => x.kind === 'perp' && x.ticker === ticker);
      kept.push(repeat ? -1 : tabs.length);
      if (!repeat) tabs.push({ kind: 'perp', ticker, interval: interval as ChartInterval });
      continue;
    }
    if (t.kind !== undefined || !isTicker(t.eventTicker)) return undefined;
    const { selectedMarket, view, interval } = t;
    if (selectedMarket !== null && !isTicker(selectedMarket)) return undefined;
    if (view !== 'yes' && view !== 'no') return undefined;
    if (!CHART_INTERVALS.includes(interval as ChartInterval)) return undefined;
    if (tabs.some((x) => x.kind === undefined && x.eventTicker === t.eventTicker)) {
      kept.push(-1);
      continue;
    }
    kept.push(tabs.length);
    tabs.push({ eventTicker: t.eventTicker, selectedMarket, view, interval: interval as ChartInterval });
  }
  const { active } = v;
  if (active !== null && !isInt(active, 0, v.tabs.length - 1)) return undefined;
  const history = v.history === undefined ? undefined : eventRefs(v.history, MAX_WORKSPACE_HISTORY);
  const favorites = v.favorites === undefined ? undefined : favoritesOf(v.favorites);
  const favoriteSeries = v.favoriteSeries === undefined ? undefined : favoriteSeriesOf(v.favoriteSeries);
  if (history === null || favorites === null || favoriteSeries === null) return undefined;
  const { favoritesSort, seriesSort, favoritesOnly } = v;
  if (favoritesOnly !== undefined && !FAVORITES_ONLY.includes(favoritesOnly as FavoritesOnly)) return undefined;
  if (favoritesSort !== undefined && !FAVORITES_SORTS.includes(favoritesSort as FavoritesSort)) return undefined;
  if (seriesSort !== undefined && !SERIES_PANEL_SORTS.includes(seriesSort as SeriesPanelSort)) return undefined;
  return {
    version: 1,
    tabs,
    active: active === null ? null : kept[active] === -1 ? null : kept[active]!,
    ...(history !== undefined ? { history } : {}),
    ...(favorites !== undefined ? { favorites } : {}),
    ...(favoriteSeries !== undefined ? { favoriteSeries } : {}),
    ...(favoritesSort !== undefined ? { favoritesSort: favoritesSort as FavoritesSort } : {}),
    ...(seriesSort !== undefined ? { seriesSort: seriesSort as SeriesPanelSort } : {}),
    ...(favoritesOnly !== undefined ? { favoritesOnly: favoritesOnly as FavoritesOnly } : {}),
  };
}

/** The value settings a settings-save must name (null is a valid bankroll, so "named" means not undefined). */
const VALUE_SETTING_KEYS = ['bankroll', 'kellyFraction', 'spreadThreshold', 'referenceSize', 'interestRate'] as const;

const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * The legs of a payoff preview: at most `MAX_PAYOFF_LEGS`, each a buy of YES or NO on a ticker, in whole 0.01-contract
 * units (1 to 100,000,000), at a typed price of 1 to 9999 price units or null for the live book. Returns a reason on the first bad one.
 */
function parsePayoffLegs(v: unknown, who: string): PayoffLeg[] | string {
  if (!Array.isArray(v) || v.length > MAX_PAYOFF_LEGS) return `${who}: bad legs`;
  const legs: PayoffLeg[] = [];
  for (const leg of v) {
    if (!isObject(leg)) return `${who}: bad leg`;
    const { ticker, side, quantity, price } = leg;
    if (typeof ticker !== 'string' || !TICKER.test(ticker)) return `${who}: bad leg ticker`;
    if (side !== 'yes' && side !== 'no') return `${who}: bad leg side`;
    if (!isInt(quantity, 1, MAX_PAYOFF_QUANTITY)) return `${who}: bad leg quantity`;
    if (price !== null && !isInt(price, 1, MAX_PAYOFF_PRICE)) return `${who}: bad leg price`;
    legs.push({ ticker, side, quantity, price });
  }
  return legs;
}

/**
 * The preset cards' settings of a payoff preview: at most `MAX_PAYOFF_PRESETS`, each a known kind, `from` and `to` each
 * null or an outcome index (a whole number from 0 to 1000), and a quantity in whole 0.01-contract units (1 to 100,000,000, the legs'
 * range). Only those four fields are kept. Returns a reason on the first bad one.
 */
function parsePayoffPresets(v: unknown, who: string): PayoffPresetSpec[] | string {
  if (!Array.isArray(v) || v.length > MAX_PAYOFF_PRESETS) return `${who}: bad presets`;
  const presets: PayoffPresetSpec[] = [];
  for (const preset of v) {
    if (!isObject(preset)) return `${who}: bad preset`;
    const { kind, from, to, quantity } = preset;
    if (!PAYOFF_PRESET_KINDS.includes(kind as PayoffPresetKind)) return `${who}: bad preset kind`;
    if (from !== null && !isInt(from, 0, MAX_PRESET_OUTCOME)) return `${who}: bad preset from`;
    if (to !== null && !isInt(to, 0, MAX_PRESET_OUTCOME)) return `${who}: bad preset to`;
    if (!isInt(quantity, 1, MAX_PAYOFF_QUANTITY)) return `${who}: bad preset quantity`;
    presets.push({ kind: kind as PayoffPresetKind, from, to, quantity });
  }
  return presets;
}

/** An order's key, the gateway's form: a lower-case UUID (8-4-4-4-12 hex digits). */
const ORDER_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TICKET_INTENT_KEYS = ['ticker', 'side', 'action', 'price', 'count'];
/** The only fields a move may carry (fluffyfiesta's decision 29 point 1): no `postOnly`, and nothing that names the market or the order's book side, which come from the stored order. */
const TICKET_AMEND_KEYS = ['type', 'id', 'orderKey', 'price', 'count'];

/**
 * The ticket's intent (KaDesk's decision 47): exactly the five fields (a sixth, such as a close or a press, refuses the whole intent), a ticker,
 * a side and an action, a price of 1 to 9999 and a count in whole contracts (a multiple of 100, 100 to 1,000,000), all safe integers.
 * Returns a reason on the first bad field.
 */
function parseTicketIntent(v: unknown, who: string): TicketIntent | string {
  if (!isObject(v)) return `${who}: bad intent`;
  const keys = Object.keys(v);
  if (keys.length !== TICKET_INTENT_KEYS.length || !keys.every((k) => TICKET_INTENT_KEYS.includes(k))) return `${who}: bad intent`;
  const { ticker, side, action, price, count } = v;
  if (!isTicker(ticker)) return `${who}: bad intent ticker`;
  if (side !== 'yes' && side !== 'no') return `${who}: bad intent side`;
  if (action !== 'buy' && action !== 'sell') return `${who}: bad intent action`;
  // `isInt` bounds a whole number to the range, so these are safe integers.
  if (!isInt(price, 1, TICKET_MAX_PRICE)) return `${who}: bad intent price`;
  if (!isInt(count, TICKET_MIN_COUNT, TICKET_MAX_COUNT) || count % 100 !== 0) return `${who}: bad intent count`;
  return { ticker, side, action, price, count };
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
    case 'payoff-subscribe': {
      const { eventTicker, legs } = data;
      if (typeof eventTicker !== 'string' || !TICKER.test(eventTicker)) return bad('payoff-subscribe: bad eventTicker');
      const parsed = parsePayoffLegs(legs, 'payoff-subscribe');
      if (typeof parsed === 'string') return bad(parsed);
      // The presets are optional: absent or undefined is none, but one that is there must be good.
      const parsedPresets = data.presets === undefined ? [] : parsePayoffPresets(data.presets, 'payoff-subscribe');
      if (typeof parsedPresets === 'string') return bad(parsedPresets);
      return { ok: true, message: { type, id, eventTicker, legs: parsed, presets: parsedPresets } };
    }
    case 'payoff-presets': {
      const parsed = parsePayoffPresets(data.presets, 'payoff-presets');
      if (typeof parsed === 'string') return bad(parsed);
      return { ok: true, message: { type, id, presets: parsed } };
    }
    case 'payoff-legs': {
      const parsed = parsePayoffLegs(data.legs, 'payoff-legs');
      if (typeof parsed === 'string') return bad(parsed);
      return { ok: true, message: { type, id, legs: parsed } };
    }
    case 'payoff-unsubscribe':
      return { ok: true, message: { type, id } };
    case 'next-events': {
      // The series and the excluded event name requests to Kalshi, so both follow the ticker rules; the exclusion must be there, as null or a ticker.
      // `afterTs` must be there too, as null (no lower bound) or whole Unix seconds: a missing one must not pass as "none".
      const { seriesTicker, excludeEventTicker, afterTs, limit } = data;
      if (typeof seriesTicker !== 'string' || !TICKER.test(seriesTicker)) return bad('next-events: bad seriesTicker');
      if (excludeEventTicker !== null && (typeof excludeEventTicker !== 'string' || !TICKER.test(excludeEventTicker))) return bad('next-events: bad excludeEventTicker');
      if (afterTs !== null && !isInt(afterTs, 0, MAX_TS)) return bad('next-events: bad afterTs');
      if (!isInt(limit, 1, MAX_NEXT_EVENTS)) return bad('next-events: bad limit');
      return { ok: true, message: { type, id, seriesTicker, excludeEventTicker, afterTs, limit } };
    }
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
    case 'ticket-preview':
    case 'ticket-place': {
      const intent = parseTicketIntent(data.intent, type);
      if (typeof intent === 'string') return bad(intent);
      // A preview of a take (Kenning's decision 46): `take` is absent or literally `true`; a place never takes one.
      if (type === 'ticket-preview' && 'take' in data) {
        if (data.take !== true) return bad('ticket-preview: bad take');
        return { ok: true, message: { type, id, intent, take: true } };
      }
      // The post-only toggle (fluffyfiesta's decision 15, cut 4): absent or a boolean; anything else refuses the place rather than guess. Only an explicit
      // `false` reaches the core as `false`; absent stays absent, which means post-only. A preview never carries it (an extra, cut).
      if (type === 'ticket-place' && 'postOnly' in data) {
        if (typeof data.postOnly !== 'boolean') return bad('ticket-place: bad postOnly');
        return { ok: true, message: { type, id, intent, postOnly: data.postOnly } };
      }
      return { ok: true, message: { type, id, intent } };
    }
    case 'ticket-take': {
      // One press of Take sends it (fluffyfiesta's decision 15, cut 1). A message that still carries `press` (any value) is refused, not ignored: the second
      // press is gone, and a sender that still sends one is out of step with the window.
      if ('press' in data) return bad('ticket-take: unknown field press');
      // A take is immediate-or-cancel and never post-only (fluffyfiesta's decision 15, cut 4): one that carries `postOnly` (any value) is out of step, refused.
      if ('postOnly' in data) return bad('ticket-take: unknown field postOnly');
      const intent = parseTicketIntent(data.intent, type);
      if (typeof intent === 'string') return bad(intent);
      return { ok: true, message: { type, id, intent } };
    }
    case 'ticket-cancel': {
      const { orderKey } = data;
      if (typeof orderKey !== 'string' || !ORDER_KEY.test(orderKey)) return bad('ticket-cancel: bad orderKey');
      return { ok: true, message: { type, id, orderKey } };
    }
    case 'ticket-amend': {
      // A move is checked whole: any field but its five (a `postOnly`, a `side`, a ticker, an action, even one present with no value) is refused,
      // never cut, because a sender that adds one expects it to count: a move never trades at once whatever the toggle (fluffyfiesta's decision 29 point 1), and
      // its price is the YES price, with no side to frame it otherwise (fluffyfiesta's decision 30).
      if (!Object.keys(data).every((k) => TICKET_AMEND_KEYS.includes(k))) return bad('ticket-amend: unknown field');
      const { orderKey, price, count } = data;
      if (typeof orderKey !== 'string' || !ORDER_KEY.test(orderKey)) return bad('ticket-amend: bad orderKey');
      // The new YES price, as `TicketOrder` shows the order, and the count that should rest after the move, held to the intent's limits.
      if (!isInt(price, 1, TICKET_MAX_PRICE)) return bad('ticket-amend: bad price');
      if (!isInt(count, TICKET_MIN_COUNT, TICKET_MAX_COUNT) || count % 100 !== 0) return bad('ticket-amend: bad count');
      return { ok: true, message: { type, id, orderKey, price, count } };
    }
    case 'ticket-close': {
      // One press of Close sends it (fluffyfiesta's decision 15, cut 1). A message that still carries `press` (any value) is refused, as the take's.
      if ('press' in data) return bad('ticket-close: unknown field press');
      const { ticker } = data;
      if (!isTicker(ticker)) return bad('ticket-close: bad ticker');
      return { ok: true, message: { type, id, ticker } };
    }
    case 'ticket-put-back':
    case 'ticket-subscribe': {
      const { ticker } = data;
      if (!isTicker(ticker)) return bad(`${type}: bad ticker`);
      return { ok: true, message: { type, id, ticker } };
    }
    case 'ticket-unsubscribe':
    case 'account-subscribe':
    case 'account-unsubscribe':
      return { ok: true, message: { type, id } };
    default:
      return { ok: false, reason: 'unreachable' };
  }
}
