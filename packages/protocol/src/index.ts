/**
 * Message types for improvedbroccoli's two channels.
 *
 * - Control channel: main <-> core, over the utility process's parentPort.
 * - Data channel:    UI   <-> core, over a MessageChannelMain port pair.
 *
 * The data channel is request and reply: every UI request carries an `id`, and every reply
 * (or error) carries the same one, so a panel can ignore answers to anything but its latest
 * request. The core checks every incoming message with `parseUiMessage` before acting on it
 * (a malformed one is dropped, never allowed to crash the core).
 *
 * Prices are integers in $0.0001 units, quantities in 0.01-contract units, times in Unix
 * seconds.
 */

export { LONE_ASK_CAP, LONE_BID_FLOOR, ladderMid } from './ladder-mid';
export { barEnd, barOpen, derivedBucket, easternMidnightAtOrBefore, isDerived, nextEasternMidnight, sourcePeriod } from './period';
export { MAX_PERP_BOOK_LEVELS, MAX_PERP_CANDLE_BARS, MAX_PERP_HITS, MAX_BOOK_LEVELS, MAX_WORKSPACE_TABS, MAX_WORKSPACE_HISTORY, MAX_WORKSPACE_FAVORITES, MAX_FAVORITE_SERIES, MAX_SERIES_SEEN, MAX_SERIES_PANEL_EVENTS, MAX_EVENT_TITLE_LENGTH, parseWorkspace, MAX_BROWSE_LIMIT, MAX_BROWSE_OFFSET, MAX_CATEGORY_LENGTH, MAX_EVENT_HISTORY_SLOTS, MAX_NEXT_EVENTS, MAX_ROW_TICKERS, MAX_SEARCH_LENGTH, MAX_TICKER_LENGTH, MAX_NAME_LENGTH, isName, isTicker, parseSettings, parseUiMessage, type ParseResult } from './validate';

export { DERIVED_PERIODS, NATIVE_PERIODS, PERIODS, type DerivedPeriod, type NativePeriod, type Period } from './periods';
import type { Period } from './periods';

/** The chart's six intervals, minutes (a subset of Period). */
export type ChartInterval = 1 | 5 | 15 | 60 | 240 | 1440;
export const CHART_INTERVALS: readonly ChartInterval[] = [1, 5, 15, 60, 240, 1440];
/** An event's saved tab. It has no `kind`: a file from before the perp tabs holds only these. */
export interface WorkspaceEventTab {
  kind?: undefined;
  /** The event's ticker; the pinned Account tab is not stored (it is always first). */
  eventTicker: string;
  /** The market selected on the tab, a market of that event, or null. */
  selectedMarket: string | null;
  view: 'yes' | 'no';
  interval: ChartInterval;
}
/** A perp's saved tab (the chart phase), keyed by the perp's ticker, with its interval as an event tab keeps it. It has none of an event tab's fields. */
export interface WorkspacePerpTab {
  kind: 'perp';
  ticker: string;
  interval: ChartInterval;
  eventTicker?: never;
  selectedMarket?: never;
  view?: never;
}
export type WorkspaceTab = WorkspaceEventTab | WorkspacePerpTab;
/** An event in the search history or the favorites (Kenning's decision 58): its ticker, and its title when it was added ('' when not known). */
export interface WorkspaceEventRef {
  eventTicker: string;
  title: string;
}
/** A favorite's status in the owner's words, from the local catalog (Kenning's decision 58): 'unknown' when the catalog has none of its markets. */
export type FavoriteStatus = 'open' | 'paused' | 'closed' | 'settled' | 'unknown';
export const FAVORITE_STATUSES: readonly FavoriteStatus[] = ['open', 'paused', 'closed', 'settled', 'unknown'];
/** How the favorites list is sorted (Kenning's decision 63, point 5): as added (newest first), by name, by close (soonest first) or by contracts held (most first). */
export type FavoritesSort = 'added' | 'name' | 'closes' | 'held';
export const FAVORITES_SORTS: readonly FavoritesSort[] = ['added', 'name', 'closes', 'held'];
/** How a series panel's events are sorted (Kenning's decision 63, point 5): Kalshi's order (open, then upcoming), by name, by close or by contracts held. */
export type SeriesPanelSort = 'kalshi' | 'name' | 'closes' | 'held';
export const SERIES_PANEL_SORTS: readonly SeriesPanelSort[] = ['kalshi', 'name', 'closes', 'held'];
/** The one group the favorites list shows when the other is hidden (Kenning's decision 63, point 6). */
export type FavoritesOnly = 'events' | 'series';
export const FAVORITES_ONLY: readonly FavoritesOnly[] = ['events', 'series'];
export interface WorkspaceFavorite extends WorkspaceEventRef {
  /** The status last seen; null before the first look. A change from a seen status raises a quiet alert. */
  status: FavoriteStatus | null;
}
/**
 * A series followed as a whole (Kenning's decision 63): its ticker, its title when followed ('' when not known), and the tickers of its open
 * events at the last look in the catalog (null before the first look). An open event not seen before raises a quiet alert.
 */
export interface WorkspaceFavoriteSeries {
  seriesTicker: string;
  title: string;
  seen: string[] | null;
}
export interface Workspace {
  version: 1;
  /** The open event and perp tabs, in order (at most 10 in all). */
  tabs: WorkspaceTab[];
  /** The index in `tabs` of the tab in view, or null for the Account tab. */
  active: number | null;
  /** The events opened, newest first, at most 20 (Kenning's decision 58); absent in a file from before it, and when empty. */
  history?: WorkspaceEventRef[];
  /** The starred events, newest first, at most 50 (Kenning's decision 58); absent in a file from before it, and when empty. */
  favorites?: WorkspaceFavorite[];
  /** The series followed, newest first, at most 20 (Kenning's decision 63); absent in a file from before it, and when empty. */
  favoriteSeries?: WorkspaceFavoriteSeries[];
  /** The favorites' and the series panel's sort choices (Kenning's decision 63, point 5); absent for the defaults, 'added' and 'kalshi'. */
  favoritesSort?: FavoritesSort;
  seriesSort?: SeriesPanelSort;
  /** The favorites list shows only this group (Kenning's decision 63, point 6); absent when both are shown. */
  favoritesOnly?: FavoritesOnly;
}
export interface OwnerFill {
  /** Unix seconds (Kalshi's fill time). */
  ts: number;
  /** 'yes' or 'no': the side bought or sold. */
  side: 'yes' | 'no';
  action: 'buy' | 'sell';
  /** The price paid for that side, $0.0001 units (1 to 9999). */
  price: number;
  /** 0.01-contract units. */
  count: number;
}
/** The most fills one `fills` request is answered with. */
export const MAX_OWNER_FILLS = 2000;

/** What the core learned from `GET /api_keys` with the read key. */
export interface AttestationReport {
  /** Whether Kalshi accepted the read key and still lists it. */
  ok: boolean;
  /** Unix seconds when the location attestation expires; null if it never attested. Kept from the last good check if this one failed. */
  expiresAt: number | null;
  /** Unix seconds of the check. */
  checkedAt: number;
  /** A fixed phrase when `ok` is false (or when `ok` but something needs attention). Never Kalshi's own text. */
  problem?: string;
}

// ---- Keys: the preload API the page may call --------------------------------------------------------

export type Capability = 'public' | 'read-only' | 'trading' | 'trading-no-transfer' | 'unavailable';
export type AttestationLevel = 'unknown' | 'ok' | 'warn' | 'expired';

/** Everything the page may know about the keys. Nothing in it can sign, or identify a key beyond four characters. */
export interface KeyStatus {
  /** The environment the key service is for (one per run). The page checks it against the environment it shows, so a status for any other is never taken as this one's. */
  environment: Environment;
  capability: Capability;
  /** The last 4 characters of each key's ID, or null. */
  readFingerprint: string | null;
  tradingFingerprint: string | null;
  attestation: {
    level: AttestationLevel;
    /** Unix seconds, or null. */
    expiresAt: number | null;
    /** When the core last heard from Kalshi, or null. */
    checkedAt: number | null;
  };
  /** A fixed phrase about something wrong (keys unavailable, the key not accepted, ...), or null. */
  problem: string | null;
  /** True in synthetic mode: the keys flow runs against a fake Kalshi with a throwaway key. */
  synthetic: boolean;
  /** In synthetic mode, the key ID to type (the throwaway key's); null otherwise. */
  syntheticKeyId: string | null;
  /** Whether a key setup now would make the trading key too (KaDesk's decision 20; in production too since Kenning's decision 38). From main's own rule. */
  makesTradingKey: boolean;
}

/**
 * The result of a key change. On success, `oldKeysLeft` is the number of old improvedbroccoli keys still on Kalshi after a replace
 * (declined, or a deletion failed): the owner deletes them on Kalshi's site.
 */
export type KeysOutcome = { ok: true; status: KeyStatus; oldKeysLeft?: number } | { ok: false; message: string };

/** Exposed to the page as `window.improvedbroccoli.quit`: main asks the page to save what it keeps before a quit. */
export interface QuitApi {
  /** Main is about to stop the core after a quit the owner started: save now, then call `flushed`. */
  onPending(listener: () => void): () => void;
  /** The page's state is saved (or could not be); main may go on. */
  flushed(): void;
  /** Asks main to quit improvedbroccoli, as closing the main window does (the improvedbroccoli menu's "Quit improvedbroccoli"). Main believes only the main window's page. */
  request(): void;
}

/** Exposed to the page as `window.improvedbroccoli.menu`: what main asks of the main window's page. improvedbroccoli has no application menu; main reads the
 * shortcut itself, in every window (apps/desktop/src/app-menu.ts). */
export interface MenuApi {
  /** The owner pressed Ctrl+Shift+N, in any of improvedbroccoli's windows: open a pop-out. Returns the way to stop listening. */
  onNewPopout(listener: () => void): () => void;
}

/** Exposed to the page as `window.improvedbroccoli.windows`: what the page asks main to do with improvedbroccoli's own windows. */
export interface WindowsApi {
  /**
   * Brings one of improvedbroccoli's windows to the front: the main window for `''`, or else the pop-out with that window name (its
   * page's `window.name`). The page can't do this itself: Electron ignores `window.focus()` on another window. Used
   * when a dialog is asked for while another is open in another window (one dialog at a time). Main believes only the main
   * window's page, and ignores a name it doesn't know.
   */
  raise(name: string): void;
}

/**
 * Exposed to the page as `window.improvedbroccoli.start`: how this run of improvedbroccoli was started, as main was told. Main hands it to the preload as a
 * command-line switch of the window (`START_SWITCH_FIRST_START_CHART` in apps/desktop/src/start-switch.ts, kept out of this package so the preload bundles none of its code), read once when the page loads.
 */
export interface StartApi {
  /**
   * The preset a first start opens in place of "Event": "chart" when the packaged checks set
   * `IMPROVEDBROCCOLI_FIRST_START_PRESET=chart` in synthetic mode (`IMPROVEDBROCCOLI_SYNTHETIC=1`), so they keep their one-chart start; null otherwise.
   */
  firstStartPreset: 'chart' | null;
  /**
   * True when the packaged controls check set `IMPROVEDBROCCOLI_SYNTHETIC_MENU_CHECK=1` in synthetic mode (`IMPROVEDBROCCOLI_SYNTHETIC=1`): the page once showed extra link-dot
   * menu entries. Nothing in the page reads it since Kenning's decision 41 (the docking library and its link dots are gone); main's flag is kept. False otherwise.
   */
  menuCheck: boolean;
}

/** The Kalshi environment a run of improvedbroccoli works in (KaDesk's decision 16): production only (Kenning's decision 24). */
export type Environment = 'production';

/**
 * The core's state, as main sees it (docs/desktop.md, "Core supervision"): `starting` until the core says `ready`, `restarting` after it
 * exited and while main waits to start it again, `gave-up` after repeated crashes (nothing restarts it), and `stopping` once a quit has
 * begun.
 */
export type CoreState = 'starting' | 'ready' | 'restarting' | 'gave-up' | 'stopping';

/** Exposed to the page as `window.improvedbroccoli.core`: which environment this run is in, and the core's state. */
export interface CoreApi {
  /** Fixed for the window's life: main hands it to the preload when the window is made. */
  environment: Environment;
  /** True when this run talks to the simulated Kalshi; fixed for the window's life, from main's own flag (not from the key status). */
  synthetic: boolean;
  /** The core's state now. */
  state(): Promise<CoreState>;
  /** Every change of the core's state. Returns the way to stop listening. */
  onState(listener: (state: CoreState) => void): () => void;
}

/** Everything the preload exposes as `window.improvedbroccoli`. */
export interface ImprovedbroccoliBridge {
  core: CoreApi;
  /** Not exposed until the desktop app's key setup is built. */
  keys?: KeysApi;
  quit?: QuitApi;
  menu?: MenuApi;
  windows?: WindowsApi;
  start?: StartApi;
  killSwitch?: KillSwitchApi;
  tradingLock?: TradingLockApi;
  pause?: PauseApi;
  /** Each shard's order group for the status line (Kenning's decision 62). */
  orderGroups?: OrderGroupStatusApi;
  productionOrders?: ProductionOrdersApi;
  capsLift?: CapsLiftApi;
  /** Writing the ledger export's files (Kenning's decision 66); main does the writing, the page sends the rows. */
  ledgerExport?: LedgerExportApi;
  /** Opening Kalshi's transactions file for the check (the records phase's step 4); main reads it, the core checks it. */
  recordsFile?: RecordsFileApi;
}

/**
 * The records backfill's state (docs/ledger.md, "As built (the backfill, the records phase's step 2)"): every fill Kalshi has read into the ledger, and the result of
 * each market traded that has no settlement record. Kept by the core for its run (a core restart starts at `idle`).
 */
export interface RecordsBackfillState {
  status: 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
  /** What it's doing now, in the owner's words ("Reading fills from Kalshi's older records…", "Reading market results: 120 of 340"); '' when not running. */
  step: string;
  /** Fills read from Kalshi, and how many of them were new to the ledger. */
  fillsRead: number;
  fillsAdded: number;
  /** Markets traded with no settlement record, how many were read, and how many results were recorded. */
  marketsToRead: number;
  marketsRead: number;
  resultsAdded: number;
  /** Markets read but not settled yet, void, or with a result the run can't trust (no result recorded). */
  marketsSkipped: number;
  /** Market reads that failed (Kalshi unreachable, refused): run again to read them. After 5 in a row the run stops as failed. */
  marketsFailed: number;
  /** Fills Kalshi sent that couldn't be read (left out; the rest of the run goes on). */
  fillsUnreadable: number;
  /** Results recorded with the market's close time, Kalshi giving no settlement time (a lot near the year's end may then sit in the wrong year). */
  resultsFromClose: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
  /** Why it failed, in the owner's words; null otherwise. */
  error: string | null;
}

/** One box's totals in a tax year's figures: Form 8949's box C (short term) or F (long term); no 1099-B is issued. Money as exact dollar text. */
export interface RecordsYearBox {
  lots: number;
  proceeds: string;
  cost: string;
  gain: string;
}

/**
 * A tax year's figures for the Records section (Kenning's decision 65; docs/ledger.md, "As built (the year's figures, the records phase's step 3)"): the year's closed lots as Form 8949
 * totals them, the credits and the interest as lines of their own, and everything the lots couldn't square. Money is exact dollar text (at
 * least two decimals, further trailing zeros trimmed: "134.56", "0.012345", "-3.00"), never a float. Deposits, withdrawals and transfers
 * aren't counted. Account data: shown in the page only, never logged.
 */
export interface RecordsYear {
  year: number;
  /** The years with a fill or a credit, and the current year (US Eastern), newest first: the current year is always `years[0]`. */
  years: number[];
  /** The year's Form 8949 rows (a lot closed in parts is several) and their totals: proceeds less the close fees, cost with the open fees. */
  lots: number;
  proceeds: string;
  cost: string;
  /** The gain or loss with fees (proceeds less cost), and before them (plus every open and close fee in the rows). */
  gain: string;
  gainWithoutFees: string;
  fees: string;
  byBox: { C: RecordsYearBox; F: RecordsYearBox };
  /** Lots opened by the year's end (US Eastern) and not sold or settled by then: in the year-end values, not the report. */
  openLots: number;
  /**
   * Kalshi's credit history in the year (by each credit's created time, US Eastern): the applied credits' total and how many; the others
   * (pending, failed, unknown) counted, never added; and the credit records that couldn't be read.
   */
  credits: { total: string; applied: number; notApplied: number; unreadable: number };
  /** The interest the owner typed in from Kalshi's 1099-INT for the year (kept in the ledger) and when, or null when none is. */
  interest: { amount: string; enteredMs: number } | null;
  /**
   * What the lots couldn't square in the whole history (a fill or settlement that couldn't be read, a settlement that disagrees, lots open
   * after their market settled, a lot left out of the year's rows), each in the owner's words: `count` in all, `lines` the first 200.
   */
  problems: { count: number; lines: string[] };
}

/** A lot the check against Kalshi's file lists (the records phase's step 4): one that needs a look. Counts and money are exact decimal text. */
export interface RecordsCheckLot {
  /** `different`: matched, but a figure or a time differs by more than the tolerance; `only-kalshi` / `only-improvedbroccoli`: no match on the other side. */
  status: 'different' | 'only-kalshi' | 'only-improvedbroccoli';
  market: string;
  side: 'yes' | 'no';
  /** Contracts ("3", "2.5"). */
  count: string;
  /** When the lot was opened and closed, US Eastern, "yyyy-mm-dd hh:mm:ss" (Kalshi's times for a lot only Kalshi has, else improvedbroccoli's). */
  opened: string;
  closed: string;
  /** What differs, in the owner's words ("close fee: Kalshi 0.0012, improvedbroccoli 0.0011; closed: Kalshi 2026-03-10 11:00:05, improvedbroccoli 2026-03-10 11:00:00"); '' for a lot only one side has. */
  what: string;
}

/** A year's trade totals in the check: realized P&L with fees and before them, and the fees (open and close). Exact dollar text. */
export interface RecordsCheckTotals {
  withFees: string;
  withoutFees: string;
  fees: string;
}

/**
 * The check of a tax year's lots against Kalshi's yearly transactions CSV (Kenning's decision 65; docs/ledger.md, "As built (the check against Kalshi's file, the records phase's step 4)"). Each of
 * Kalshi's rows (one closed lot each) is matched to one of improvedbroccoli's lots by market, side, count and times; a matched pair whose fees, P&L or
 * prices differ by more than $0.00001, or whose times differ, is `different`. Money is exact dollar text (at least two decimals, further
 * trailing zeros trimmed). Account data: shown in the page only, never logged.
 */
export interface RecordsCheck {
  year: number;
  /** Rows of Kalshi's file in the year (by their close time, US Eastern), and rows of other years (not compared). */
  rows: number;
  otherYears: number;
  /**
   * The last day the file covers, yyyy-mm-dd: the end of the month of its latest close in the year (Kalshi updates its statement on the
   * first morning of each month); null with no row in the year. improvedbroccoli's lots of the year closed after it are counted in `afterFile`, not compared.
   */
  through: string | null;
  afterFile: number;
  matched: number;
  different: number;
  onlyKalshi: number;
  onlyImprovedbroccoli: number;
  /**
   * The year's totals by Kalshi's rows and by improvedbroccoli's lots (those to `through`), and whether each pair is within $0.01 (Kenning's decision 65);
   * never agreeing when the file has no row in the year while improvedbroccoli has lots in it.
   */
  kalshi: RecordsCheckTotals;
  improvedbroccoli: RecordsCheckTotals;
  totalsAgree: boolean;
  /**
   * The year's applied credits to `through` (US Eastern), and Kalshi's rows' total with fees plus them: what Kalshi's Tax Info page should
   * show (Kenning's decision 65 point 4); and the credit records of the year that couldn't be read (the figure may then be short).
   */
  credits: string;
  kalshiWithCredits: string;
  creditsUnreadable: number;
  /** Each of Kalshi's subtrader IDs (a UUID; the file names no subaccount number) with its rows in the year and the subaccounts of the lots its rows matched. */
  subtraders: { id: string; rows: number; subaccounts: number[] }[];
  /** Rows that couldn't be read, or of a type other than `trade` (not compared), each "Line 14: why.": `count` in all, `lines` the first 200. */
  unreadable: { count: number; lines: string[] };
  /** The lots that need a look: `count` in all, `lines` the first 500 (different, then only Kalshi's, then only improvedbroccoli's; each by close time). */
  lots: { count: number; lines: RecordsCheckLot[] };
}

/** The check's answer: the result, or why the file can't be checked ("This isn't Kalshi's transactions file: it has no quantity_fp column."). */
export type RecordsCheckOutcome = { ok: true; check: RecordsCheck } | { ok: false; reason: string };

/** The kinds of ledger event the export lists (Kenning's decision 66). */
export type LedgerExportKind = 'fill' | 'settlement' | 'credit' | 'deposit' | 'withdrawal' | 'subaccount-transfer' | 'internal-transfer';

/**
 * One row of the ledger export (Kenning's decision 66): one ledger event. Counts and money are exact decimal text (contracts; dollars), never a
 * float; null where the field doesn't apply to the kind or Kalshi didn't give it. Account data: never logged.
 */
export interface LedgerExportRow {
  /** When it happened, Unix ms (a fill's time; a settlement's settled time; a record's own time). */
  tsMs: number;
  kind: LedgerExportKind;
  market: string | null;
  /** A fill's side: the contract traded (a sale's side is the one sold); for a fill whose buy or sale isn't recorded, the direction it moved the position, with a note saying so. */
  side: 'yes' | 'no' | null;
  /** A fill's action. */
  action: 'buy' | 'sell' | null;
  /** Contracts, as exact decimal text ("3", "2.5"). */
  count: string | null;
  /** Dollars a contract, in the side's own terms (a NO fill's price is the NO price), exact decimal text. */
  price: string | null;
  /** Dollars, exact decimal text: a fill's cost (count times price), a settlement's revenue, a deposit's, withdrawal's, credit's or transfer's amount. */
  amount: string | null;
  /** Dollars, exact decimal text: a fill's fee, a deposit's or withdrawal's fee. */
  fee: string | null;
  liquidity: 'maker' | 'taker' | null;
  /** A settlement's market result as Kalshi gave it. */
  result: string | null;
  subaccount: number | null;
  orderId: string | null;
  /** The fill's trade ID, or the record's identity in the ledger. */
  id: string;
  /** Anything else worth a word: a credit's type, a transfer's direction, a settlement's YES and NO counts. */
  note: string | null;
}

/**
 * A cell of an export's Excel sheet, as main's writer takes it: text or a number (a money figure with the format "0.00"); null is an empty
 * cell. The format "0.00####" (two to six decimals) is the ledger export's own, built in main; main accepts only "0.00" from the page.
 */
export type ExportCell = { value: string | number; type: 'text' | 'number'; bold?: boolean; format?: '0.00' | '0.00####' } | null;

/** An export's Excel sheet: its name, its rows of cells (the first the header), its column widths (in characters) and the rows kept in view. */
export interface ExportSheet {
  sheet: string;
  data: ExportCell[][];
  columnWidths: number[];
  stickyRows: number;
}

/**
 * A tax year's Form 8949 export (Kenning's decision 65; docs/ledger.md, "As built (the Form 8949 export, the records phase's step 5)"), built by the core from the year's rows: the CSV's
 * text and the Excel sheet, the same table in each. Each row's proceeds and cost basis are rounded to the cent (half away from zero), its
 * gain is their difference, and the totals are the sums of the rows (the owner, 2026-11-25); dates are mm/dd/yyyy, US Eastern. Account
 * data: written to the owner's PC only, never logged.
 */
export interface Form8949File {
  year: number;
  /** The rows written (lots, a lot closed in parts being several), and the year's lots that couldn't be rows (listed under the year's problems). */
  rows: number;
  leftOut: number;
  /**
   * The other things the lots couldn't square in the whole history (an unreadable fill or settlement record, a settlement that disagrees,
   * lots open after their market settled, a count check skipped), which can keep a lot out of the year: listed under the year's problems.
   */
  problems: number;
  csv: string;
  sheet: ExportSheet;
}

/** What the page asks main to write (Kenning's decision 66). `name` has no extension; each format adds its own. */
export interface LedgerExportRequest {
  folder: string;
  name: string;
  csv: boolean;
  xlsx: boolean;
  /** Replace files that already exist; without it an existing file is reported, not touched. */
  replace: boolean;
  rows: LedgerExportRow[];
  /** The Form 8949 export (the records phase's step 5): when given, its CSV text and sheet are written instead of the rows, which are then empty. */
  form8949?: { csv: string; sheet: ExportSheet };
}

/** `written`: the files' full paths. `exists`: the files that would be replaced (full paths), nothing written. `refused`: why, in the owner's words. */
export type LedgerExportOutcome =
  | { kind: 'written'; files: string[] }
  | { kind: 'exists'; files: string[] }
  | { kind: 'refused'; reason: string };

/** Exposed to the main window's page as `window.improvedbroccoli.ledgerExport` (Kenning's decision 66). Main answers only the main window's page. */
export interface LedgerExportApi {
  /** The folder to start in: the last one exported to, else the owner's Documents folder; null when main refused. */
  defaults(): Promise<{ folder: string } | null>;
  /** Windows' folder picker, starting at `from`; null when cancelled. */
  chooseFolder(from: string): Promise<string | null>;
  write(request: LedgerExportRequest): Promise<LedgerExportOutcome>;
  /** Shows a file this session wrote in Explorer; any other path is ignored. */
  showInFolder(path: string): Promise<void>;
}

/** Kalshi's yearly transactions CSV, opened for the check (the records phase's step 4): its base name and text, or why it can't be read. */
export type RecordsFileOutcome = { name: string; text: string } | { refused: string };

/** The largest file the check opens, in bytes (Kalshi's yearly file is far smaller). */
export const MAX_RECORDS_FILE_BYTES = 20_000_000;

/** Exposed as `window.improvedbroccoli.recordsFile` (the records phase's step 4). Main answers only the main window's page. */
export interface RecordsFileApi {
  /** Windows' Open dialog for a .csv file, read as UTF-8 text (`MAX_RECORDS_FILE_BYTES` at most); null when cancelled. Nothing from the file is logged. */
  open(): Promise<RecordsFileOutcome | null>;
}

/** How long the owner's lift of the caps lasts (KaDesk's decision 59 point 5): 24 hours from the lift. */
export const CAPS_LIFT_MS = 24 * 60 * 60 * 1000;

/**
 * The caps' lift as main holds it (KaDesk's decision 59 points 5 to 7): in memory only, never saved, so every run starts with the caps on. It ends by itself
 * at `liftedUntil`, at the kill switch's latch, at the owner's click on the CAPS LIFTED chip and when improvedbroccoli quits.
 */
export interface CapsLiftState {
  /** Unix ms the lift ends at; null: the caps hold. */
  liftedUntil: number | null;
}

/** Exposed to the main window's page as `window.improvedbroccoli.capsLift`: the status line's CAPS widget shows it, lifts and restores (Kenning's decision 55). */
export interface CapsLiftApi {
  /** The state now; null when main didn't accept the request (not the main window, or the holder isn't built yet). */
  state(): Promise<CapsLiftState | null>;
  /** Every change of the state. Returns the way to stop listening. */
  onState(listener: (state: CapsLiftState) => void): () => void;
  /** Lifts the caps for 24 hours, after the page's own confirmation: `lifted`, or `refused` (latched, a quit begun, the holder not built,
   *  or not the main window's page). */
  lift(): Promise<'lifted' | 'refused'>;
  /** Restores the caps at once: true when main took the request. */
  restore(): Promise<boolean>;
}

/**
 * The owner's setting that turns production orders on, as main holds it (KaDesk's decision 51 point 3; Kenning's decision 38): its own file, off when
 * missing or unreadable; turned on from the status line's widget after the page's own confirmation, only in production; turned off there at once.
 * Production orders go only while it is on.
 */
export interface ProductionOrdersState {
  /** The owner's setting is on (a file that can't be read counts as off). */
  on: boolean;
  /** A change that is not saved yet (main keeps the new state in memory meanwhile). */
  saving: boolean;
}

/** Exposed to the main window's page as `window.improvedbroccoli.productionOrders`: the status line's widget shows it and turns it on and off (Kenning's decision 55). */
export interface ProductionOrdersApi {
  /** The state now; null when main didn't accept the request (not the main window, or the setting isn't loaded yet). */
  state(): Promise<ProductionOrdersState | null>;
  /** Every change of the state. Returns the way to stop listening. */
  onState(listener: (state: ProductionOrdersState) => void): () => void;
  /** Turns production orders on, after the page's own confirmation: the holder's answer (`on`; `not-allowed`: not production, not
   *  loaded, or a quit begun; `busy`: another turn-on is under way; `not-saved`: the save failed, it stays off), or null when main didn't
   *  take the request (not the main window's page, or the holder isn't built). */
  turnOn(): Promise<'on' | 'not-allowed' | 'not-saved' | 'busy' | null>;
  /** Turns them off at once: `off` once saved, `not-saved` when the save failed (off in memory, retried), or null when main didn't take it. */
  turnOff(): Promise<'off' | 'not-saved' | null>;
}

/** The kill switch as main holds it (docs/stopping.md, "The kill switch and the latch"). */
export interface KillSwitchState {
  /** The latch is set: no new order goes, closes included, until the owner re-arms after review. */
  latched: boolean;
  /** A latch in memory that is not saved yet (main keeps trying, and makes a last attempt at quit). */
  saving: boolean;
  /** A trigger main has sent (or must send) to an order group that Kalshi hasn't confirmed yet. */
  triggerPending: boolean;
  /** A re-arm is under way (its native confirmation is open). */
  rearming: boolean;
  /** The global hotkey (Ctrl+Alt+Shift+J): 'unavailable' while another program holds it (the tray and the button still work). Main adds it; absent before it is known. */
  hotkey?: 'registered' | 'unavailable';
  /**
   * An order group tripped and latched improvedbroccoli (KaDesk's decision 32 point 2): set when the core reports a trip, cleared by the owner's re-arm. Kept in
   * memory only, so after a restart the band shows LATCHED alone. Absent means not tripped.
   */
  tripped?: boolean;
  /** Why the trip latched, when it wasn't seen live: 'while-closed', the start-up check (Kenning's decision 62). Set and cleared with `tripped`; absent otherwise. */
  trippedWhy?: 'while-closed';
}

/**
 * What became of a re-arm: `rearmed`; `not-latched` (nothing to re-arm); `trigger-pending` (refused until Kalshi confirms every trigger);
 * `cancelled` (the owner said no to the confirmation); `busy` (a re-arm is already open); `latched-again` (the kill switch was pressed
 * during it: still latched); `not-saved` (the re-arm couldn't be saved: still latched); `not-asked` (the confirmation couldn't be shown: still latched);
 * `reset-failed` (an order group couldn't be reset on Kalshi: still latched); `orders-rest` (an order of improvedbroccoli's still rests on Kalshi: still latched;
 * step 8b-ii); `rest-unchecked` (the check that none rests couldn't be made: still latched; KaDesk's decision 32 point 3).
 */
export type RearmOutcome =
  | 'rearmed'
  | 'not-latched'
  | 'trigger-pending'
  | 'cancelled'
  | 'busy'
  | 'latched-again'
  | 'not-saved'
  | 'not-asked'
  | 'reset-failed'
  | 'orders-rest'
  | 'rest-unchecked';

/**
 * The core's answer to main's re-arm check (step 8b-ii, KaDesk's decisions 30 point 4, 32 point 3 and 33): `none` (none of improvedbroccoli's orders rests on Kalshi),
 * `rests` (one or more does), `unchecked` (the check couldn't be made).
 */
export type RestCheckOutcome = 'none' | 'rests' | 'unchecked';

/**
 * The trading lock as main holds it (docs/stopping.md, "The trading lock"; step 9c-iii, KaDesk's decision 43 point 4). While it is locked no new order goes,
 * closes included; cancels still go. The owner sets it from the status line's widget, and unlocks it there after the page's own confirmation.
 */
export interface TradingLockState {
  /** The lock is set (or its file could not be read, which counts as locked). */
  locked: boolean;
  /** A change that is not saved yet (main keeps the new state in memory meanwhile). */
  saving: boolean;
}

/** Exposed to the main window's page as `window.improvedbroccoli.tradingLock`: the status line's widget shows it, locks and unlocks (Kenning's decision 55). */
export interface TradingLockApi {
  /** The state now; null when main didn't accept the request (not the main window, or the lock isn't loaded yet). */
  state(): Promise<TradingLockState | null>;
  /** Every change of the state. Returns the way to stop listening. */
  onState(listener: (state: TradingLockState) => void): () => void;
  /** Locks trading at once: true when main took the request. */
  lock(): Promise<boolean>;
  /** Unlocks, after the page's own confirmation: true once the unlock is saved; false when it couldn't be saved (trading stays locked),
   *  a quit has begun, or main didn't take the request. */
  unlock(): Promise<boolean>;
}

/**
 * Which of Kalshi's pauses the exchange is in, as the core last read `GET /exchange/status` (step 9c-iii, KaDesk's decision 43 point 5): `none`, a
 * `trading` pause (orders refused, cancels go) or an `exchange` pause (nothing goes); `unknown` while it can't be read or no core has said.
 * Display only: the gateway reads the status itself at each order.
 */
export type PauseStatus = 'none' | 'trading' | 'exchange' | 'unknown';

/**
 * An order group's state as the status line shows it (Kenning's decision 62), per exchange shard 0, 2 and 3: `checking` (not known yet: after a
 * start, until the start-up check and its reset, or a group event, settle it), `live` (known untripped), `tripped` (Kalshi reported it
 * tripped, the start-up check found fills that may have tripped it, or the kill switch is latched, which triggers every group), or
 * `none` (no group on the shard yet). Display only: the gateway and the keeper decide what is sent.
 */
export type OrderGroupShardState = 'checking' | 'live' | 'tripped' | 'none';
export interface OrderGroupStatus {
  shards: { exchangeIndex: number; state: OrderGroupShardState }[];
}

/** Exposed to the main window's page as `window.improvedbroccoli.orderGroups`: the order-group marker reads it (Kenning's decision 62). */
export interface OrderGroupStatusApi {
  /** The status now; null when main didn't accept the request or no core has said. */
  state(): Promise<OrderGroupStatus | null>;
  /** Every change. Returns the way to stop listening. */
  onState(listener: (status: OrderGroupStatus | null) => void): () => void;
}

/** Exposed to the main window's page as `window.improvedbroccoli.pause`: the pause marker reads it. */
export interface PauseApi {
  /** The status now; null when main didn't accept the request. */
  state(): Promise<PauseStatus | null>;
  /** Every change. Returns the way to stop listening. */
  onState(listener: (status: PauseStatus) => void): () => void;
}

/** Exposed to the page as `window.improvedbroccoli.killSwitch`. Main believes only the main window's page. */
export interface KillSwitchApi {
  /** The state now; null when main didn't accept the request (not the main window, or the kill switch isn't built yet). */
  state(): Promise<KillSwitchState | null>;
  /** Every change of the state. Returns the way to stop listening. */
  onState(listener: (state: KillSwitchState) => void): () => void;
  /** Asks main to latch now (the top-bar button; it only asks). True when the kill switch is latched after the press; false when main didn't accept the request or the latch isn't set. */
  press(): Promise<boolean>;
  /** Asks main to re-arm; main asks a native confirmation first. Null when main didn't accept the request. */
  rearm(): Promise<RearmOutcome | null>;
}

/** Exposed to the page as `window.improvedbroccoli.keys`. */
export interface KeysApi {
  /** Null if the request was not accepted (not from the main window). */
  status(): Promise<KeyStatus | null>;
  /** Asks for the full-access key's private-key file in the native dialog, then creates and stores both keys. */
  bootstrap(keyId: string): Promise<KeysOutcome>;
  /** Deletes the local keys, after a native confirmation. */
  remove(): Promise<KeysOutcome>;
  /** Opens the Kalshi page where the location is verified (the account's profile page) in the system browser. */
  openAttestationPage(): Promise<void>;
  onChange(listener: (status: KeyStatus) => void): () => void;
  /** Short progress phrases while a bootstrap runs. */
  onProgress(listener: (phrase: string) => void): () => void;
}

// ---- Control channel (main <-> core) --------------------------------------

export type MainToCore =
  /** Must be the first message at every core start (kill-switch latch state). */
  | {
      type: 'init';
      /** The Kalshi environment of this core run (KaDesk's decision 16): always production. */
      environment: Environment;
      /** The kill switch's latch state. The core refuses an `init` whose `latched` or `synthetic` isn't a boolean. */
      latched: boolean;
      /** The shared data folder (the settings). Each environment's own files go in `<dataDir>/<environment>` (KaDesk's decisions 16 and 18). */
      dataDir: string;
      /** Serve the synthetic Kalshi instead of the real one. `dataDir` is then a separate folder. */
      synthetic: boolean;
      /**
       * The order groups main holds for this environment (its latch file's), oldest first (step 8b-i, KaDesk's decision 30 point 2). The core uses the
       * newest and makes one only when there is none. Absent, or not a list of strings, counts as none.
       */
      groups?: string[];
      /**
       * The exchange index of each held group in `groups` (id to index; Kenning's decision 39: one order group per exchange index, since Kalshi's order group lives on one
       * index). Absent counts as every held ID on index 0 (an older main); a map that doesn't give an ID a valid index puts that ID in no keeper slot.
       */
      groupIndexes?: Record<string, number>;
    }
  | { type: 'ping'; id: number }
  /**
   * Asks the core to stop its work and close the storage worker (so the WAL is checkpointed), then reply
   * `shutdown-complete`. Safe to send more than once. `reason` says why: `'user'` for a quit the owner started (the core may wait for the
   * kill switch's sweep), `'session-end'` for a Windows log off, restart or shutdown (no wait; sent again if it arrives during a user
   * quit, which ends the wait). Absent counts as neither: no wait.
   */
  | { type: 'shutdown'; reason?: 'user' | 'session-end' }
  /**
   * The keys, sent at every core start (and after a restart) and whenever they change: the read key, or `null` when there is none; and the trading key
   * (KaDesk's decision 21 point 1), or `null` (Kenning's decision 38). Each carries the key ID and PEM once; the core
   * turns them into signers held in memory and drops the text. `subaccount` (KaDesk's decision 56, from the key's
   * metadata) is the subaccount the trading key is restricted to and improvedbroccoli trades in (1 to 63); null or absent means the primary account, which
   * is all improvedbroccoli sets now (step 12b reads it).
   * `canMove` (Kenning's decision 42 point 1; docs/desktop.md, "Keys") is true only when the trading key sent is the money key: main computed it from the
   * key's own stored scopes (`write::trade` and `write::transfer`, nothing outside the money-key list). The core treats anything but exactly `true` (false, absent,
   * another type, a message that can't be read) as false, so a trade-only key keeps placing orders with funding off, and a core that wasn't told
   * can never move cash. It is never true without a trading key.
   * `cancelsOnly` (the owner's decision of 2026-11-23; docs/desktop.md, "Keys") is `true` only when main hands over a trading key that may be used for cancels
   * only: its stored scopes aren't the trading list (a broad `write`, an unknown scope, transfer alone, none) or its stored fingerprint isn't the loaded key's. The
   * gateway then refuses every new order with it; cancels, the sweep, the never-flip guard and the order groups keep working. It never goes with `canMove`. The
   * core treats anything but absent or exactly `false` as cancels only (fail closed); main leaves it out for the money key, a trade-only key and no trading key.
   */
  | { type: 'keys'; read: { keyId: string; pem: string } | null; trading: { keyId: string; pem: string } | null; subaccount?: number | null; canMove?: boolean; cancelsOnly?: true }
  /** The computer woke from sleep (or the network changed): the live feed reconnects at once. */
  | { type: 'resume' }
  /**
   * The kill switch's latch changed (docs/stopping.md, "The kill switch and the latch"). Main saves the latch itself and sends this after `init`, which
   * carries the first state. While it is set the core refuses every new order, closes included; cancels may still go. The core reads a `latched` that
   * is not a boolean as latched, and nothing but main sending `false` clears it.
   */
  | { type: 'latch'; latched: boolean }
  /**
   * The trading lock changed (step 9c-iii, KaDesk's decision 43 point 4). Main sends it after `init` and at every change. Until it arrives, and for a
   * `locked` that is not a boolean, the core counts the lock as set (fail closed): no new order goes, closes included; cancels still go.
   */
  | { type: 'trading-lock'; locked: boolean }
  /**
   * The owner's production-orders setting changed (KaDesk's decision 51 point 3; Kenning's decision 38): the switch that turns production orders on. Main sends it after `init` and at
   * every change. Until it arrives, and for an `on` that is not exactly `true`, the core counts it as off (fail closed): the gateway refuses
   * every production order (`production-off`).
   */
  | { type: 'production-orders'; on: boolean }
  /**
   * The owner's lift of the caps changed (KaDesk's decision 59 points 5 to 7). Main sends it after `init` and at every change (never saved: a run starts with
   * the caps on). `until` is the Unix ms the lift ends at; the core lifts the caps only for a finite `until` still in the future, and null or anything
   * else means the caps hold (fail closed, also during a shutdown).
   */
  | { type: 'caps-lift'; until: number | null }
  /**
   * One of main's rows for the audit log (step 9c-iii, KaDesk's decision 43 point 6): the trading lock set or cleared, the latch, a re-arm. Main sends each
   * as it happens, keeps up to 100 while no core is running, and sends those at the next core's start, with their own times. Fixed words only.
   */
  | { type: 'audit'; atMs: number; kind: 'lock' | 'unlock' | 'latch' | 'rearm'; outcome: string; code?: string }
  /** Main has saved the core's new order group in its latch file (step 8b-i, KaDesk's decision 30 point 2): from now on orders may carry it. */
  | { type: 'order-group-saved'; id: string }
  /**
   * The re-arm's check that none of improvedbroccoli's orders rests (step 8b-ii, KaDesk's decision 33), sent after the owner's confirmation and before the resets.
   * `groups` are the order groups main holds; the core answers `rest-check-result` with the same `id`, and answers `unchecked` to one it can't make.
   */
  | { type: 'rest-check'; id: number; groups: string[] }
  /** Hands the core its end of the data channel (the port itself travels alongside). */
  | { type: 'attach-data-port' };

export type CoreToMain =
  | { type: 'ready'; pid: number }
  | { type: 'pong'; id: number }
  /** The core has stopped its work and closed storage; main may exit. */
  | { type: 'shutdown-complete' }
  /** The result of the core's check of the read key against Kalshi. */
  | { type: 'attestation'; report: AttestationReport }
  /** A line from the core's opt-in diagnostics (the heartbeat), and the fixed phrases for a refused or failed `init`. Counts, timings and fixed phrases only. */
  | { type: 'diagnostic'; detail: string }
  /** The storage worker's startup result, for main to log. Holds no data. */
  | { type: 'storage'; ok: boolean; detail: string }
  /** The catalog sync's progress and results, for main to log. Counts only, no market data. */
  | { type: 'catalog'; ok: boolean; detail: string }
  /**
   * The core made its order group (step 8b-i, KaDesk's decision 30 point 2): main saves the ID in its latch file and answers `order-group-saved`. The core
   * repeats it until then. `replaces` lists the groups the core reported and has since found gone (Kalshi deleted them, or no longer has them),
   * whether or not main had saved them: main drops each once the new one is saved.
   *
   * `exchangeIndex` is the exchange index the group was made on (Kenning's decision 39): main saves it with the ID, because Kalshi's trigger, reset and delete name it. A report without a valid one is not saved.
   */
  | { type: 'order-group'; id: string; exchangeIndex: number; replaces?: string[] }
  /**
   * The core's order group tripped (KaDesk's decision 31): main latches, as a press of the kill switch does (KaDesk's decision 32 point 2). The core repeats it while
   * it stays unlatched. `why`: 'while-closed' when the start-up check found fills, while improvedbroccoli was closed, that may have tripped a group (Kenning's decision 62); absent
   * for a trip seen live.
   */
  | { type: 'order-group-tripped'; why?: 'while-closed' }
  /**
   * improvedbroccoli's offset from Kalshi's clock, in milliseconds (Kalshi's less the PC's), as the core measures it (step 9c-i, KaDesk's decision 40 point 2): sent when
   * first measured and whenever it moves by a quarter of a second. Main signs its own requests with the PC's clock plus it.
   */
  | { type: 'clock-offset'; offsetMs: number }
  /** Kalshi's pause as the core last read it (step 9c-iii, KaDesk's decision 43 point 5): sent when it changes, and at the core's first read. */
  | { type: 'pause-status'; status: PauseStatus }
  /** Each order group's state for the status line, at every change (Kenning's decision 62). */
  | { type: 'order-group-status'; status: OrderGroupStatus }
  /** The start-up check found nothing that could have tripped a group while improvedbroccoli was closed, and none is tripped now: main resets
   *  the groups it holds unless it is latched (Kenning's decision 62). */
  | { type: 'order-groups-clean' }
  /** The answer to main's `rest-check` with the same `id` (step 8b-ii). Main reads anything but `none` or `rests` as `unchecked`. */
  | { type: 'rest-check-result'; id: number; outcome: RestCheckOutcome };

// ---- Data channel (UI <-> core) -------------------------------------------

/** What the UI may ask. Anything else is dropped by `parseUiMessage`. */
export type UiToCore =
  /** Markets in the local catalog whose ticker, title or "yes" subtitle contains every word. */
  | { type: 'search'; id: number; text: string; limit: number }
  /** A series' open and upcoming events for its panel (Kenning's decision 63), read from Kalshi. Answered with `series-events-result`. */
  | { type: 'series-events'; id: number; seriesTicker: string }
  /** A series' open events in the local catalog, for a followed series' look (Kenning's decision 63). Answered with `series-open-events-result`. */
  | { type: 'series-open-events'; id: number; seriesTicker: string }
  /** The whole ledger as the export's rows, oldest first (Kenning's decision 66). Answered with `ledger-export-result`. Account data: never logged. */
  | { type: 'ledger-export'; id: number }
  /**
   * The records backfill (the records phase's step 2): `start` begins a run (a run already going is left as it is), `status` asks how it
   * stands, `cancel` stops it at its next read. Each is answered with `records-backfill-state`. Account data: never logged.
   */
  | { type: 'records-backfill'; id: number; action: 'start' | 'status' | 'cancel' }
  /**
   * A tax year's figures for the Records section (the records phase's step 3); `year` null for the current year (US Eastern). Answered with
   * `records-year-result`. Account data: never logged.
   */
  | { type: 'records-year'; id: number; year: number | null }
  /**
   * The interest the owner typed in from Kalshi's 1099-INT for a year, kept in the ledger: dollars and cents as typed ("12.34"), or null to
   * clear it. Answered with that year's figures (`records-year-result`). Account data: never logged.
   */
  | { type: 'records-interest'; id: number; year: number; amount: string | null }
  /**
   * The check of a tax year's lots against Kalshi's yearly transactions CSV (the records phase's step 4): the file's text as main read it
   * (`MAX_RECORDS_FILE_BYTES` at most). Answered with `records-check-result`. Account data: never logged.
   */
  | { type: 'records-check'; id: number; year: number; csv: string }
  /** A tax year's Form 8949 export, built from the ledger (the records phase's step 5). Answered with `records-8949-result`. Account data: never logged. */
  | { type: 'records-8949'; id: number; year: number }
  /**
   * One market by exact ticker. The catalog is used if it holds the market; otherwise Kalshi is asked (live
   * endpoint, then the archive), which finds settled markets too. With `refresh`, Kalshi is always asked, to bring
   * the quote up to date.
   */
  | { type: 'market'; id: number; ticker: string; refresh: boolean }
  /** Candles for bars that OPENED in [fromTs, toTs). */
  | { type: 'candles'; id: number; ticker: string; periodMinutes: Period; fromTs: number; toTs: number }
  /** A perp's market and its funding estimate, read from Kalshi now (the chart phase's perp tab; read-only). Answered with `perp-market-result`. */
  | { type: 'perp-market'; id: number; ticker: string }
  /**
   * A perp's bars of `periodMinutes` that OPENED in [fromTs, toTs) (Unix seconds, `fromTs` before `toTs`, a span of at most `MAX_PERP_CANDLE_BARS`
   * bars), read from Kalshi now. Answered with `perp-candles-result`.
   */
  | { type: 'perp-candles'; id: number; ticker: string; periodMinutes: ChartInterval; fromTs: number; toTs: number }
  /** A perp's book, read from Kalshi now: at most `MAX_PERP_BOOK_LEVELS` levels a side. Answered with `perp-book-result`. */
  | { type: 'perp-book'; id: number; ticker: string }
  /** Stop working on an earlier request. No reply is sent for it. */
  | { type: 'cancel'; id: number }
  /**
   * Live data for a market: the core pushes `live` messages carrying this `id`, at most 4 a second, the first within a quarter
   * of a second and carrying everything known. `book` also subscribes to the order book, `bookLevels` (1 to 200, default 20) says how many levels
   * of each side the pushes carry. `bars` (default true) says whether the forming bar of `periodMinutes` is wanted; a panel that shows only a
   * quote or the book sets it false and costs the core no candle requests. `record`, when true, makes the core record the market (its
   * trades, and its book if `book`), as `event-subscribe`'s `record` does: a market a page watches is recorded. Without it, a quote-only
   * subscription (no bars, no book), like a watchlist row, is not recorded. `record: false` stops a subscription with bars or a book from asking for
   * recording, as in `event-subscribe`. Ends with `live-unsubscribe` (or when the channel closes).
   */
  | { type: 'live-subscribe'; id: number; ticker: string; periodMinutes: Period; book: boolean; bars?: boolean; bookLevels?: number; record?: boolean }
  | { type: 'live-unsubscribe'; id: number }
  /**
   * Live data for a whole event: the core reads the event fresh (`readEventView`), watches every market of it
   * at the feed (each one is then a watched market), and pushes `event-live` messages carrying this `id`, at most 4 a
   * second, the first at once, each carrying the whole view. `record` says whether the event's markets are recorded; the
   * event grid passes false. It counts as one of the page's live subscriptions (100 at most, shared with the other kinds). Ends with `event-unsubscribe` (or
   * when the channel closes).
   */
  | { type: 'event-subscribe'; id: number; eventTicker: string; record: boolean }
  | { type: 'event-unsubscribe'; id: number }
  /**
   * The payoff preview of an event: the core prices a basket of buys (`legs`, at most `MAX_PAYOFF_LEGS`) against the event's
   * live state and pushes `payoff-live` messages carrying this `id`, at most 4 a second, only when the view changed. It attaches to
   * the event's shared state without recording. It counts as one of the page's shared limit of 100 subscriptions (live, event and payoff together). Ends with `payoff-unsubscribe` (or when the channel closes). `presets` are the preset cards'
   * settings; the validator gives `[]` when absent.
   */
  | { type: 'payoff-subscribe'; id: number; eventTicker: string; legs: PayoffLeg[]; presets?: PayoffPresetSpec[] }
  /** Replaces the legs of a payoff subscription (`id` is the subscription's); the new view comes at the next tick. */
  | { type: 'payoff-legs'; id: number; legs: PayoffLeg[] }
  /**
   * Replaces the preset cards' settings of a payoff subscription (at most `MAX_PAYOFF_PRESETS`): every push then carries
   * each card's builds in `PayoffView.presets`. An empty list asks for none. The new view comes at the next tick.
   */
  | { type: 'payoff-presets'; id: number; presets: PayoffPresetSpec[] }
  | { type: 'payoff-unsubscribe'; id: number }
  /**
   * A series' next events for the event ladder: Kalshi's not-yet-open and open events of the series (at most 4
   * of each read, each with its markets' quotes, which Kalshi caches up to 15 s), without `excludeEventTicker`, the earliest closing
   * first, at most `limit` (1 to 3). `afterTs` (Unix seconds, or null for none) is the event in view's earliest close: only events
   * with a market closing after it are asked for (Kalshi's `min_close_ts`), so "next" means after the event in view.
   * Answered with `next-events-result`.
   */
  | { type: 'next-events'; id: number; seriesTicker: string; excludeEventTicker: string | null; afterTs: number | null; limit: number }
  /**
   * An event's probability history for the event ladder's chart: each market's mid from Kalshi's event candlesticks,
   * one point per `periodMinutes` slot in [fromTs, toTs), carried forward where Kalshi has no bar. Answered with `event-history-result`.
   */
  | { type: 'event-history'; id: number; seriesTicker: string; eventTicker: string; periodMinutes: EventHistoryPeriod; fromTs: number; toTs: number }
  /** The followed series, kept in `followed-series.json`. Both are answered with `followed`. */
  | { type: 'followed-load'; id: number }
  /** Follows or unfollows a series. Following beyond `limit` is refused; unfollowing keeps every snapshot taken. */
  | { type: 'followed-set'; id: number; seriesTicker: string; follow: boolean }
  /**
   * The owner's probabilities for an event's markets: each value in tenths of a percent, or null to clear it,
   * at most `MAX_PROBABILITY_VALUES`, no market twice. Saved together in `probabilities.json`, with one history line per market whose
   * value changed. Answered with `probabilities-saved`, or an error when the file is full or can't be written (nothing is saved).
   */
  | { type: 'probabilities-set'; id: number; eventTicker: string; values: OwnerProbability[] }
  /** The event's fair-probability method, with one history line when it changed. Answered with `probabilities-saved`. */
  | { type: 'probabilities-method'; id: number; eventTicker: string; method: FairMethod }
  /** Reads the portfolio value and this event's positions again now. Answered with `value-refreshed` once both answered. */
  | { type: 'value-refresh'; id: number; eventTicker: string }
  /**
   * A series' track record: its stored snapshots (the newest first, at most `MAX_TRACK_SNAPSHOTS`)
   * and the settled outcomes of their events, read from Kalshi now. Answered with `track-record-result`.
   */
  | { type: 'track-record'; id: number; seriesTicker: string }
  /** A page of the catalog's markets that match the filters. Answered with `browse-result`. */
  | {
      type: 'browse';
      id: number;
      /** Every word must be in the ticker, a title, the "yes" subtitle or the event's title. */
      text: string;
      category: string | null;
      status: BrowseStatus;
      closing: BrowseClosing;
      sort: BrowseSort;
      offset: number;
      limit: number;
    }
  /** The categories the catalog has. Answered with `categories-result`. */
  | { type: 'categories'; id: number }
  /** The catalog's rows for these markets (at most 100), for a list that shows prices when there is no live feed. Answered with `market-rows-result`. */
  | { type: 'market-rows'; id: number; tickers: string[] }
  /** The watchlists. Every one of these is answered with `watchlists`. */
  | { type: 'watchlist-load'; id: number }
  | { type: 'watchlist-create'; id: number; name: string }
  | { type: 'watchlist-rename'; id: number; name: string; newName: string }
  | { type: 'watchlist-delete'; id: number; name: string }
  | { type: 'watchlist-add'; id: number; list: string; ticker: string }
  | { type: 'watchlist-remove'; id: number; list: string; ticker: string }
  /** Sets the Record flag of a market on a list (at most `recordLimit` markets are recorded because of a flag). */
  | { type: 'watchlist-record'; id: number; list: string; ticker: string; record: boolean }
  /** Shows or hides a list's chip on the watchlist panels' tab bars (a display choice: the list and its markets are unchanged). */
  | { type: 'watchlist-visible'; id: number; name: string; visible: boolean }
  /** The status of the catalog sync and of what is being recorded: the core pushes `status` messages with this id, at most once a second. */
  | { type: 'status-subscribe'; id: number }
  | { type: 'status-unsubscribe'; id: number }
  /** The settings. Both are answered with `settings`; a save is checked, kept in `settings.json` and applied to the recorder at once. */
  | { type: 'settings-load'; id: number }
  | { type: 'settings-save'; id: number; settings: AppSettings }
  /** The page's workspace (its open event tabs). `workspace-load` is answered with `workspace`; a save is checked whole, kept in `workspace.json` and answered with `workspace-saved`. */
  | { type: 'workspace-load'; id: number }
  | { type: 'workspace-save'; id: number; workspace: Workspace }
  /** The owner's fills in one market at or after `fromTs` (Unix seconds), oldest first, at most `MAX_OWNER_FILLS`; answered with `fills-result`. */
  | { type: 'fills'; id: number; ticker: string; fromTs: number }
  /**
   * The recorded best bid and ask of a market, from the book snapshots the recorder stored: one point per `periodMinutes` slot (the
   * last snapshot in it), for slots in [fromTs, toTs). Answered with `band-result`.
   */
  | { type: 'band'; id: number; ticker: string; periodMinutes: Period; fromTs: number; toTs: number }
  /**
   * The minimal ticket (KaDesk's decision 47). The preview is the order's costs and the day's cap as the gateway would count them; answered with
   * `ticket-preview-result`. The place is answered with `ticket-place-result`. The intent is exactly a resting order: the window can't
   * set a close, a press or any flag on it.
   *
   * `postOnly` is the ticket's toggle (fluffyfiesta's decision 15, cut 4; fluffyfiesta's decision 28 point 4): only an explicit `false` sends the resting order without
   * post-only, so that one which crosses the book fills at once, at up to its own limit. Absent means post-only, and the validator refuses
   * anything but a boolean (`ticket-place: bad postOnly`). A take never carries it.
   */
  | { type: 'ticket-preview'; id: number; intent: TicketIntent; take?: true }
  | { type: 'ticket-place'; id: number; intent: TicketIntent; postOnly?: boolean }
  /**
   * The take order (Kenning's decision 46): an immediate-or-cancel order sent by the owner's one press of Take (fluffyfiesta's decision 15, cut 1: no second press; the
   * validator refuses a message that still carries `press`). The intent's price is the price the window showed; the core sends the take at its slippage limit
   * (fluffyfiesta's decisions 26 point 3 and 28). The intent is the same five fields as a place's (`ticket-place` can never be made a take). `ticket-preview` with
   * `take: true` previews it (with its slippage limit, and its cost and fee counted at it). A take is never post-only: the validator refuses one that
   * carries `postOnly`, whatever its value.
   * Answered with `ticket-take-result`.
   */
  | { type: 'ticket-take'; id: number; intent: TicketIntent }
  /** Cancels one of improvedbroccoli's own orders by its key (a lower-case UUID). Answered with `ticket-cancel-result`. */
  | { type: 'ticket-cancel'; id: number; orderKey: string }
  /**
   * Moves one of improvedbroccoli's own resting orders, by its key (a lower-case UUID), to a new price and/or a smaller count, by Kalshi's amend call
   * (fluffyfiesta's decisions 26 point 2 and 29 point 1). Answered with `ticket-amend-result`.
   *
   * `price` is the order's new YES price, $0.0001 units, 1 to 9999, as `TicketOrder` shows every order (in YES terms), and a move carries no side
   * (fluffyfiesta's decision 30: one way to write a move's price, and none to write it wrong). `count` is what should rest after the move, in 0.01-contract units,
   * whole contracts only. The market and the book side always come from the stored order, never from the message.
   *
   * A move never carries `postOnly`: one that would trade at once is refused, whatever the post-only toggle (fluffyfiesta's decision 29 point 1). The validator
   * refuses any field but these five (`ticket-amend: unknown field`), `postOnly` and `side` among them.
   */
  | { type: 'ticket-amend'; id: number; orderKey: string; price: number; count: number }
  /**
   * The one-action Close of a market's position, sent by the owner's one press of Close (fluffyfiesta's decision 15, cut 1: no second press; the validator refuses
   * a message that still carries `press`). Answered with `ticket-close-result`.
   */
  | { type: 'ticket-close'; id: number; ticker: string }
  /** Puts back the closing orders the one-action Close cancelled for this market. Answered with `ticket-put-back-result`. */
  | { type: 'ticket-put-back'; id: number; ticker: string }
  /** The market's position and improvedbroccoli's open orders in it: the core pushes `ticket-state` messages with this id, now and at every change, until `ticket-unsubscribe`. */
  | { type: 'ticket-subscribe'; id: number; ticker: string }
  | { type: 'ticket-unsubscribe'; id: number }
  /** The account-wide orders and positions panel (step 14): the core pushes `account-state` messages with this id, now and at every change, until `account-unsubscribe`. */
  | { type: 'account-subscribe'; id: number }
  | { type: 'account-unsubscribe'; id: number };

/** What the settings dialog holds. Times are seconds or days; the core keeps them in `settings.json`. */
export interface AppSettings {
  /** Seconds between the order-book snapshots of a recorded market. */
  snapshotIntervalSec: number;
  /** Trades are kept this many days. */
  tradesDays: number;
  /** Book snapshots are all kept this many days, then one an hour until `snapshotThinDays`, then deleted. */
  snapshotFullDays: number;
  snapshotThinDays: number;
  /**
   * Once how the docking library kept a tab that was not showing. Read by nothing since Kenning's decision 41 (the library is gone); kept so a
   * settings file that carries it still reads.
   */
  renderer: 'onlyWhenVisible' | 'always';
  /**
   * The colors of up and down: TradingView's green up and red down (`green-red`, the default), or blue up and orange down for red-green
   * color blindness (`blue-orange`). The page's alone (the core only keeps it), applied at once when saved. A set saved before it existed has none and is read with the default.
   */
  upDownColors: 'green-red' | 'blue-orange';
  /**
   * The value layer's settings. A set saved before they existed has none and is read with the defaults.
   * `bankroll`: the bankroll the owner typed, money units ($0.000001), or null for Kalshi's portfolio value.
   * `kellyFraction`: lambda, the share of full Kelly. `spreadThreshold`: price units ($0.0001); a wider spread gives
   * no mid. `referenceSize`: 0.01-contract units, the size expected value is priced at. They apply to
   * every event view; the track record's snapshots keep the defaults.
   */
  bankroll: number | null;
  kellyFraction: number;
  spreadThreshold: number;
  referenceSize: number;
  /**
   * The interest Kalshi pays on money held in positions, a share per year (0.035 is 3.5%), for the payoff preview's cost of holding.
   * A set saved before it existed has none and is read with the default.
   */
  interestRate: number;
  /**
   * The page's settings (Kenning's decision 46). A set saved before they existed has none and is read with the defaults.
   * `gridColumns`: the ids of the outcomes grid's columns in the owner's order, or null for the grid's default set (the page knows the ids; the core
   * only keeps them: at most `SETTINGS_LIMITS.gridColumns.max` distinct ids of 1 to `idLength` characters).
   * `valueAgainst`: what the value columns compare the price with: `fair` (the fair method's estimate) or `mine` (the owner's own estimate).
   * `replaceDefault`: what Enter in the field does by default: `replace` (the current tab) or `new` (a new tab).
   * `alertSounds`: whether an interrupting alert makes its sound and flashes the taskbar.
   */
  gridColumns: string[] | null;
  valueAgainst: 'fair' | 'mine';
  replaceDefault: 'replace' | 'new';
  alertSounds: boolean;
}

/** The limits of each setting (the validator and the dialog use the same). */
export const SETTINGS_LIMITS = {
  snapshotIntervalSec: { min: 15, max: 300 },
  tradesDays: { min: 7, max: 3650 },
  snapshotFullDays: { min: 1, max: 365 },
  snapshotThinDays: { min: 1, max: 3650 },
  /** $1 to $10,000,000, money units. */
  bankroll: { min: 1_000_000, max: 10_000_000_000_000 },
  /** 0.01 to 1. */
  kellyFraction: { min: 0.01, max: 1 },
  /** 1 cent to 50 cents, price units. */
  spreadThreshold: { min: 100, max: 5000 },
  /** 1 to 1,000 contracts, 0.01-contract units. */
  referenceSize: { min: 100, max: 100_000 },
  /** 0 to 20% a year, as a share. */
  interestRate: { min: 0, max: 0.2 },
  /** The grid's columns: how many, and how long an id. */
  gridColumns: { max: 30, idLength: 40 },
} as const;

/** What a first start has (the recording numbers, TradingView's up and down colors, and the value layer's defaults). */
export const DEFAULT_SETTINGS: AppSettings = {
  snapshotIntervalSec: 60,
  tradesDays: 365,
  snapshotFullDays: 14,
  snapshotThinDays: 180,
  renderer: 'onlyWhenVisible',
  upDownColors: 'green-red',
  bankroll: null,
  kellyFraction: 0.25,
  spreadThreshold: 1000,
  referenceSize: 100,
  interestRate: 0.035,
  gridColumns: null,
  valueAgainst: 'fair',
  replaceDefault: 'replace',
  alertSounds: true,
};

/** One recorded point of a market's best bid and ask (0.0001-dollar units, like every price); a side that was empty is null. */
export interface BandPoint {
  /** Unix seconds: the time of the last snapshot in its slot. */
  ts: number;
  bid: number | null;
  ask: number | null;
}

export type BrowseStatus = 'open' | 'closed' | 'settled' | 'all';
export type BrowseClosing = 'hour' | 'day' | 'week' | 'any';
export type BrowseSort = 'volume' | 'closing';

/** A market as the browser and the watchlists show it: the catalog's own last prices (no live data). $0.0001 and 0.01-contract units. */
export interface MarketRow {
  ticker: string;
  eventTicker: string;
  title: string;
  yesSubTitle: string;
  category: string;
  status: string;
  lastPrice: number | null;
  yesBid: number | null;
  yesAsk: number | null;
  volume24h: number | null;
  closeTs: number | null;
}

export interface WatchlistItem {
  ticker: string;
  /** Record this market's trades and order book while it is on this list. */
  record: boolean;
}

export interface Watchlist {
  name: string;
  items: WatchlistItem[];
  /** Set (true) when the list's chip is hidden from the tab bar of the watchlist panels (the Watchlist menu); absent when it is shown. */
  hidden?: true;
}

/** The state of the catalog sync, as the status bar says it. */
export interface SyncStatus {
  /** `waiting`: not begun (storage is starting); `syncing`; `idle`: the last sync is done; `failed`: the last one failed and another is scheduled. */
  state: 'waiting' | 'syncing' | 'idle' | 'failed';
  kind: 'full' | 'incremental' | null;
  /** While syncing: what it is on (`series`, `events`, `markets`, `filling`). */
  phase: string | null;
  /** Markets in the catalog, as last counted. */
  markets: number;
  /** When the last sync finished, Unix seconds; null if none has since improvedbroccoli started. */
  syncedAt: number | null;
}

/** What improvedbroccoli is recording. */
export interface RecordingStatus {
  /** Markets whose trades or order book are being recorded right now (a panel is open, or the market is flagged). */
  recording: string[];
  /** The markets recorded because a watchlist flags them. */
  flagged: string[];
  /** The most markets that can be flagged. */
  limit: number;
}

export interface SearchHit {
  ticker: string;
  /** The market's event, as the catalog holds it. */
  eventTicker: string;
  /** The event's title, as the catalog holds it; null when the catalog has no row for the event (Kenning's decision 53, item 10). */
  eventTitle: string | null;
  title: string;
  yesSubTitle: string;
  status: string;
  volume24h: number | null;
  closeTs: number | null;
}

/** A series the search field names by its ticker (Kenning's decision 63), as the catalog holds it. */
export interface SeriesRef {
  seriesTicker: string;
  /** The series' title ('' when the catalog has none). */
  title: string;
}

/** One event in a series' panel (Kenning's decision 63), read from Kalshi when the panel opens. */
export interface SeriesEventRow {
  eventTicker: string;
  /** Kalshi's title and subtitle ('' when it sent none). */
  title: string;
  subTitle: string;
  /** 'open': in Kalshi's open list; 'upcoming': in its not-yet-open list (an event in both is open). */
  status: 'open' | 'upcoming';
  /** The earliest opening and the earliest close among its markets, Unix seconds; null when no market has one. */
  openTs: number | null;
  closeTs: number | null;
  /** How many markets it has (combos left out). */
  markets: number;
  /** The market its tab opens on: the most 24-hour volume, ties by ticker; null with no market. */
  busiestTicker: string | null;
}

export interface MarketInfo {
  ticker: string;
  /** The market's event, so a view that picks a market opens that market's event. */
  eventTicker: string;
  title: string;
  yesSubTitle: string;
  eventTitle: string | null;
  seriesTitle: string | null;
  category: string | null;
  /** Kalshi's own status word (`active`, `closed`, `finalized`...). */
  status: string;
  openTs: number | null;
  closeTs: number | null;
  expirationTs: number | null;
  settlementTs: number | null;
  /** `yes`, `no`, or null while undecided. When Kalshi sent something that isn't text it is kept as JSON text, at most 200 characters, so show it as is and never read it as a result. */
  result: string | null;
  lastPrice: number | null;
  yesBid: number | null;
  yesAsk: number | null;
  volume: number | null;
  volume24h: number | null;
  openInterest: number | null;
  /**
   * The market's finest tick in $0.0001 units (100 = 1¢, 10 = 0.1¢), from Kalshi's price ranges; null when they are unknown.
   * Read when the market is opened or refreshed, so a change of the ticks while it trades shows after a Refresh.
   */
  tickStep: number | null;
  /** When the catalog last wrote this market, Unix seconds. */
  syncedAt: number;
  /** The last full sync didn't see this market, so its status is unknown. */
  stale: boolean;
}

/** A price's open, high, low and close over a bar, in $0.0001 units; null where the bar had none. */
export interface PriceOhlc {
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
}

/** One bar. `time` is when it OPENED (Kalshi stamps the end; the core shifts it back). */
export interface Bar {
  time: number;
  /** Trade prices; null when the bar had no trade. */
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  /** The last trade price before the bar, when Kalshi sends it. A bar with no trade carries only this. */
  previous: number | null;
  /** 0.01-contract units. */
  volume: number;
  /** The YES bid's OHLC over the bar: Kalshi's candle, or for the forming bar the quotes received during it. */
  bid: PriceOhlc;
  /** The YES ask's OHLC over the bar, as `bid`. */
  ask: PriceOhlc;
  /**
   * Open interest at the bar's end in 0.01-contract units, as Kalshi counts it (contracts bought, without netting); the latest quote's, or the last
   * bar's, for the forming bar. Null only on a forming bar that no quote or REST bar has given one yet: a stored candle that lacked the field reads as 0.
   */
  openInterest: number | null;
}

// ---- Perps (the chart phase; read-only) ---------------------------------------------------------------------
// Units: prices and dollar amounts in $0.000001 ("micro-dollars"), counts in 0.01 contracts, times in Unix ms, ratios as exact decimal text.

/** Kalshi's word for a perp's state. */
export type PerpStatus = 'active' | 'inactive' | 'finalized';
export const PERP_STATUSES: readonly PerpStatus[] = ['active', 'inactive', 'finalized'];

/** Fixed phrases a perp read's `error` carries (the core's `PERP_ERRORS`): its read failed; Kalshi has no such perp; Kalshi refused the request. */
export const PERP_READ_FAILED = "Kalshi's perp read failed";
export const PERP_NOT_FOUND = 'no such perp';
export const PERP_READ_REFUSED = 'the read was refused';

/** A perp the search found (by its ticker or title). */
export interface PerpHit {
  ticker: string;
  title: string;
  /** Kalshi's word (`Crypto`, `Equities`...); null when it sent none. */
  assetClass: string | null;
  status: PerpStatus;
}

/** A price with its source's time: a mark, or the underlying's index scaled to one contract. */
export interface PerpMarkView {
  /** Micro-dollars. */
  price: number;
  /** Unix ms; null when Kalshi sent none. */
  tsMs: number | null;
}

/** One leverage estimate (1 / margin rate) at a position's notional size. */
export interface PerpLeverageView {
  /** Whole dollars. */
  notionalDollars: number;
  /** Exact decimal text. */
  leverage: string;
}

/** A perp market as Kalshi's market read gives it. */
export interface PerpView {
  ticker: string;
  title: string;
  assetClass: string | null;
  status: PerpStatus;
  /** The underlying's units in one contract, and the asset's units in one underlying unit, both in 0.000001 units: the underlying's price is the contract's price / (size × multiplier). */
  contractSize: number;
  underlyingMultiplier: number;
  /** Micro-dollars. */
  tickSize: number;
  /** Micro-dollars; null for no quote or no trade. */
  bid: number | null;
  ask: number | null;
  lastPrice: number | null;
  /** 0.01 contracts; null when Kalshi has no market stats. */
  bidSize: number | null;
  askSize: number | null;
  /** Used for settlement and funding. */
  settlementMark: PerpMarkView | null;
  /** Used for liquidation. */
  liquidationMark: PerpMarkView | null;
  /** The underlying index, scaled to one contract. */
  referencePrice: PerpMarkView | null;
  /** At a small retail notional; exact decimal text. */
  leverageEstimate: string | null;
  /** By notional, ascending; sizes Kalshi has no estimate for are left out. */
  leverageEstimates: PerpLeverageView[];
  /** The current session; null means around the clock. */
  schedule: { isOpen: boolean; nextCloseMs: number | null; nextOpenMs: number | null } | null;
  /** 0.01 contracts. */
  volume24h: number | null;
  openInterest: number | null;
}

/** The in-progress funding period's estimate, as Kalshi gives it. */
export interface PerpFundingView {
  /** The estimated rate, exact decimal text, final only at `nextFundingTimeMs`; null when Kalshi sent none (an inactive perp). */
  rate: string | null;
  nextFundingTimeMs: number;
  /** Micro-dollars: the settlement mark when it was computed. */
  markPrice: number | null;
}

/** Open, high, low and close in micro-dollars, all four there. */
export interface PerpBarOhlc {
  open: number;
  high: number;
  low: number;
  close: number;
}

/** One perp bar, stamped as the event bars are (5 and 15 minutes on the clock's grid, 4 hours from Eastern midnight, `barOpen`). */
export interface PerpBar {
  startMs: number;
  endMs: number;
  /** Trades; null when nothing traded in any part of the bar. */
  price: PerpBarOhlc | null;
  /** The best bid's and the best ask's; null when the bar had no quote on that side. */
  bid: PerpBarOhlc | null;
  ask: PerpBarOhlc | null;
  /** 0.01 contracts. */
  volume: number;
}

/** A perp's book: each level `[price, count]` (micro-dollars, 0.01 contracts), each side best first (bids high to low, asks low to high), an empty side `[]`. */
export interface PerpBookView {
  bids: [number, number][];
  asks: [number, number][];
}

// ---- Live data ----------------------------------------------------------------------------------------------

export type FeedState = 'no-key' | 'connecting' | 'live' | 'reconnecting' | 'auth-failed' | 'stopped';

/** The latest ticker message for a market. Prices are $0.0001 units, quantities 0.01-contract units; null if never sent. */
export interface LiveQuote {
  last: number | null;
  yesBid: number | null;
  yesAsk: number | null;
  volume: number | null;
  openInterest: number | null;
  /** Unix seconds of Kalshi's last update. */
  ts: number | null;
}

export interface BookLevel {
  price: number;
  qty: number;
}

/** An order book in YES terms: `bids` from the highest price down, `asks` from the lowest up. */
export interface LiveBook {
  bids: BookLevel[];
  asks: BookLevel[];
  /** A snapshot has been applied since the last loss of sync. While false, the levels are old. */
  synced: boolean;
  /** False if the book is out of sync, keeps coming back crossed, or disagrees with the ticker: do not trade on it. */
  reliable: boolean;
  /** No snapshot ever came for this market: its book is given up for this session of the feed. */
  unavailable: boolean;
}

/** A market's status as live lifecycle events last reported it, in the words the page knows (`active`, `inactive`, `determined`, `finalized`). */
export interface LiveMarketStatus {
  status: string;
  result: string | null;
}

// ---- Live data for a whole event ----------------------------------------------------------------

/** One market of an event, as the event grid shows it. Prices are $0.0001 units, quantities 0.01-contract units. */
export interface EventGridMarket {
  ticker: string;
  /** Kalshi's `yes_sub_title`: the outcome's name. */
  label: string;
  /** Kalshi's status word: the live one when the feed has said one, else the fresh read's. */
  status: string;
  /** `yes`, `no`, or null while undecided; kept as text, never read as a result when it is anything else. */
  result: string | null;
  openTs: number | null;
  closeTs: number | null;
  /** The best YES bid and ask with their sizes, from the live book; null when that side is empty or there is no live book yet. */
  yesBid: number | null;
  yesBidQty: number | null;
  yesAsk: number | null;
  yesAskQty: number | null;
  /** The last trade price and the volume, from the ticker channel (or the fresh read until it speaks). */
  last: number | null;
  volume: number | null;
  openInterest: number | null;
  /** The book: `live` (in sync and reliable), `unreliable` (out of sync, crossed, or disagreeing with the ticker), `waiting` (no snapshot yet) or `unavailable` (given up for this feed session). */
  book: 'live' | 'unreliable' | 'waiting' | 'unavailable';
  /**
   * Weight of money (provisional): the YES bids' size over the bids' and asks' size, top 5 levels
   * each side, from 0 to 1. Null without a live book, or when both sides are empty.
   */
  weightOfMoney: number | null;
  /**
   * Net taker flow (provisional): contracts bought by YES takers minus those bought by NO takers,
   * in 0.01-contract units, over `EventLiveView.flowWindowSec`. Trades without a taker side don't count.
   */
  netTakerFlow: number;
  /** The $1 test: a market that pays a fraction, or whose payout fields couldn't be read, gets no value numbers. */
  payout: 'one-dollar' | 'fraction' | 'unknown';
  /**
   * The market's probability, from 0 to 1: its fair probability on a proven bracket event, its reference price on a
   * threshold event (no margin removed). Null on any other event, or when this market has none (see `EventLiveView.probability`).
   */
  probability: number | null;
  /** The owner's probability for this market, in tenths of a percent (0 to 1000); null when not set. */
  mine: number | null;
  /** Expected value and Kelly against the fair probabilities and against the owner's, each side. */
  value: { fair: BasisValues; mine: BasisValues };
  /**
   * The market's own strike bounds in the strikes' units (the ladder orders its rows by them): `strikeLo` is the
   * floor (null for a lower open tail or when unreadable), `strikeHi` the cap (null for an upper open tail or when unreadable).
   */
  strikeLo: number | null;
  strikeHi: number | null;
}

/** Why a side of the arbitrage flag, or the whole flag, isn't shown: the pricing core's `WithheldReason` word. */
export type EventWithheld = { kind: 'withheld'; reason: string };

/** One side of the arbitrage flag after fees, at the reference size. Money in $0.000001 units (one cent is 10000). */
export type EventArbitrageSide = { kind: 'value'; cost: number; payout: number; profit: number; flagged: boolean } | EventWithheld;

/** The arbitrage flag, both sides, only on a proven event. `quantity` is the reference size, 0.01-contract units. */
export type EventArbitrage = { kind: 'value'; quantity: number; yes: EventArbitrageSide; no: EventArbitrageSide } | EventWithheld;

/**
 * The coverage proof: `proven` when the event's markets provably cover every outcome; otherwise the pricing core's
 * `NotProvenReason` word. An event that isn't proven keeps its "if none of these" row (threshold events always do).
 */
export type EventCoverage = { kind: 'proven' } | { kind: 'not-proven'; reason: string };

/**
 * Where an event's probabilities come from: fair probabilities by the event's method on a proven bracket event, the
 * reference prices of a threshold event, or none, with the pricing core's word for why (a `NotProvenReason` or `WithheldReason`).
 */
export type EventProbabilitySource = { kind: 'fair'; method: FairMethod } | { kind: 'reference' } | { kind: 'none'; reason: string };

/**
 * The methods that remove the margin from a proven bracket event's prices. `power` is the
 * default; the owner picks another per event, and the track record's snapshots always use `power`.
 */
export type FairMethod = 'power' | 'multiplicative' | 'shin' | 'worst-case';
export const FAIR_METHODS: readonly FairMethod[] = ['power', 'multiplicative', 'shin', 'worst-case'];

/** The highest owner's probability: 100.0%, in tenths of a percent. */
export const MAX_OWNER_PROBABILITY = 1000;
/** The most values one `probabilities-set` may carry. */
export const MAX_PROBABILITY_VALUES = 200;

/** One market's owner's probability: tenths of a percent, 0 to 1000; null clears it. */
export interface OwnerProbability {
  marketTicker: string;
  value: number | null;
}

/**
 * The owner's side of an event: the fair-probability method chosen for it (`power` unless the owner chose
 * another), and the state of `probabilities.json`: `loading` until its first read finishes, `ready`, or `failed` while it couldn't
 * be read (the core tries again). The "Mine" column can't be edited until it is `ready`, and until then `method` is the default,
 * not necessarily the owner's. `notice`: the file was damaged and a backup was used, or none could be.
 */
export interface EventOwner {
  state: 'loading' | 'ready' | 'failed';
  method: FairMethod;
  notice?: 'restored-from-backup' | 'started-empty';
}

/**
 * One bin of an event's distribution: the outcome's value lies in [lo, hi) with probability `p` (0 to 1). `lo` is null for the
 * lower open tail and `hi` for the upper one. Bounds are in the strikes' own units (a temperature, a price).
 */
export interface DistributionBin {
  lo: number | null;
  hi: number | null;
  p: number;
}

/**
 * The distribution over the outcome's value, its bins in ascending order: from a proven bracket event's fair
 * probabilities and the markets' bounds, or from a threshold event's ladder. `adjusted`: a threshold ladder's prices were out of
 * order and the bins come from the monotone fit. `method`: on a proven bracket event, the method the bins
 * came from; it is `power` when the event's method is `worst-case`, a per-side bound for trading that isn't a forecast.
 * Absent on a threshold event. `none` carries the pricing core's word for why there is none.
 */
export type EventDistribution = { kind: 'value'; bins: DistributionBin[]; adjusted: boolean; method?: FairMethod } | { kind: 'none'; reason: string };

/** What an `event-live` push carries: the whole view, every time. */
export interface EventLiveView {
  eventTicker: string;
  /**
   * `reading` until the first fresh read answers; `failed` when it couldn't be read (the core tries again); `not-found` when Kalshi
   * answered that the event doesn't exist (404: the core stops asking, withdraws the rows, prices and proof as before any read, and
   * stops watching its markets until the last view ends or a new view joins and asks once more); `ready` after. Only a `ready` view's
   * prices are for trading.
   */
  state: 'reading' | 'ready' | 'failed' | 'not-found';
  title: string | null;
  subTitle: string | null;
  seriesTicker: string | null;
  category: string | null;
  mutuallyExclusive: boolean | null;
  /** When the last fresh event read was made, Unix seconds; null before the first. */
  readAt: number | null;
  /**
   * How many seconds the net taker flow covers, up to 900 (15 minutes). The window starts when the event's first read is applied and
   * the feed is live, and again after missed trades or a reconnect. It counts only while the feed is live: it is 0 while no read is in
   * use, while the feed isn't live (also during an outage after it was), and until the feed's return starts it again.
   */
  flowWindowSec: number;
  /** In the fresh read's order. */
  markets: EventGridMarket[];
  /** Σ of the best YES bids and Σ of the best YES asks, exact; each null unless every market has that side. */
  bidSum: number | null;
  askSum: number | null;
  coverage: EventCoverage;
  arbitrage: EventArbitrage;
  /** Where the markets' `probability` comes from. */
  probability: EventProbabilitySource;
  distribution: EventDistribution;
  /** The owner's method and the state of their probabilities file; the values are each market's `mine`. */
  owner: EventOwner;
  /** The reads Kelly needs and the bankroll it uses. */
  account: EventAccount;
}

/** A leg of the payoff preview: a buy of YES or of NO; `price` a typed "what if" price in price units ($0.0001), or null for the live book. `quantity` in 0.01-contract units. */
export interface PayoffLeg {
  ticker: string;
  side: 'yes' | 'no';
  quantity: number;
  price: number | null;
}

/** The most legs one payoff preview takes. */
export const MAX_PAYOFF_LEGS = 40;
/** A leg's or a preset's quantity, in 0.01-contract units: 1 to this (the validator and the page both use these). */
export const MAX_PAYOFF_QUANTITY = 100_000_000;
/** A leg's typed price, in price units ($0.0001): 1 to this. */
export const MAX_PAYOFF_PRICE = 9999;
/** A preset's `from` and `to`, an outcome index: 0 to this. */
export const MAX_PRESET_OUTCOME = 1000;

/** One end of a range of the event's outcome line: the strike's value as Kalshi gives it, and whether the end itself is in the range. */
export interface PayoffRangeEnd {
  value: string;
  inclusive: boolean;
}

/** One range of outcomes along the event's line, and what the legs do on it. Money in money units ($0.000001). */
export interface PayoffOutcome {
  /** The range's ends; null is an open tail. */
  lower: PayoffRangeEnd | null;
  upper: PayoffRangeEnd | null;
  /** The markets that resolve YES on it. */
  yes: string[];
  /** What the legs pay here. */
  payout: number;
  /** `payout` minus the cost. */
  settle: number;
  /** Its probability under the market's view; null when that view is withheld. */
  market: number | null;
  /** Its probability under the owner's view; null when that view is withheld. */
  mine: number | null;
}

/** One leg as priced: `typedPrice` is the "what if" price the owner gave (or null); `feeBound` and `cost` are in money units ($0.000001). */
export interface PayoffOrder {
  ticker: string;
  side: 'yes' | 'no';
  quantity: number;
  typedPrice: number | null;
  /** In money units before fees: Σ quantity × price; `cost` adds the fee bound. */
  price: number;
  feeBound: number;
  cost: number;
}

/** The odds of a profit under one view: the probability the legs end above their cost, and the expected settlement (money units, a float). */
export interface PayoffOdds {
  pProfit: number;
  expected: number;
  /** The sum of the probabilities as given; 1 when they are whole, and the way to see a real mis-sum, which `pProfit` is not clamped to hide. */
  total: number;
}

/** What the payoff preview shows for a basket of legs. Money in money units. */
export interface PayoffFigures {
  /** Along the line. */
  outcomes: PayoffOutcome[];
  orders: PayoffOrder[];
  cost: number;
  /** What closing every leg now would give: `pnl` is `value` minus the cost. Withheld alone when that can't be priced. */
  closeNow: ValueFigure<{ proceeds: number; feeBound: number; value: number; pnl: number }>;
  maxProfit: number;
  maxLoss: number;
  breakevens: PayoffRangeEnd[];
  /** The odds under the market's view: the event's fair probabilities (or the reference ones). `method` is null for a threshold line. */
  market: ValueFigure<PayoffOdds & { source: 'fair' | 'reference'; method: FairMethod | null; adjusted: boolean }>;
  /** The odds under the owner's probabilities; `sumTenths` is their sum on a bracket event, tenths of a percent, else null. */
  mine: ValueFigure<PayoffOdds & { sumTenths: number | null }>;
  /** What the cost would earn at the interest rate until the legs' markets close; null when short-dated or the settings aren't read. `rate` is a share per year. */
  interest: { days: number; amount: number; rate: number } | null;
}

/** The five presets: above a level, below a level, in a range, outside a range, and not this outcome. */
export type PayoffPresetKind = 'above' | 'below' | 'inside' | 'outside' | 'not';
export const PAYOFF_PRESET_KINDS: readonly PayoffPresetKind[] = ['above', 'below', 'inside', 'outside', 'not'];
/** The most preset cards one payoff subscription asks for: at most five. */
export const MAX_PAYOFF_PRESETS = 5;

/**
 * One preset card's settings. The target is given by outcome indexes along the event's line (0 is the lowest
 * outcome, as `PayoffPresets.line` orders them):
 * - 'above': outcomes `from` and up (`to` is ignored);
 * - 'below': outcomes up to `to` (`from` is ignored);
 * - 'inside': outcomes `from` to `to`;
 * - 'outside': every outcome but `from` to `to`;
 * - 'not': every outcome but `from` (`to` is ignored).
 * A null end the kind uses asks the core for its default, from the market's view; the card sends back the ends used.
 * `quantity` is each leg's size, in 0.01-contract units.
 */
export interface PayoffPresetSpec {
  kind: PayoffPresetKind;
  from: number | null;
  to: number | null;
  quantity: number;
}

/** A build's figures at its card's size against the live books. Money in money units ($0.000001). */
export interface PayoffBuildFigures {
  /** The cost with the orders' fee bounds. */
  cost: number;
  /** What the build pays on every outcome, the floor its target's $1 a contract sits on: 0 for YES on the target, more for NO on the rest. */
  guaranteed: number;
  /** `cost − guaranteed`: what the builds are compared on; the cheapest has the lowest. */
  net: number;
  maxProfit: number;
  maxLoss: number;
  /** The probability of a profit and the expected result under the market's view and the owner's, or why not. */
  market: ValueFigure<PayoffOdds>;
  mine: ValueFigure<PayoffOdds>;
}

/** One equivalent build of a card's target: legs that all take the live book (`price` null), at the card's size. */
export interface PayoffBuild {
  legs: PayoffLeg[];
  /** Its figures, or why it can't be priced (e.g. 'not-enough-size'). */
  figures: ValueFigure<PayoffBuildFigures>;
  /** The index in `legs` that a withheld figure is about, else null. */
  refusedLeg: number | null;
}

/** One step of a card's narrowing: the target with one more outcome dropped from its less likely end, by its cheapest build. */
export interface PayoffNarrowStep {
  /** The narrowed run of outcomes. */
  from: number;
  to: number;
  /** The cheapest build's figures and its number of legs, or why no build could be priced. */
  figures: ValueFigure<{ legs: number; cost: number; maxProfit: number; pProfit: number | null }>;
}

/** One preset card: the settings used, the target's equivalent builds, the cheapest, and the narrowing. */
export interface PayoffPresetCard {
  /** The settings as the core used them, with both ends set (a default resolved, the ends a kind ignores filled in). */
  spec: { kind: PayoffPresetKind; from: number; to: number; quantity: number };
  /** The builds that pay the target's shape (each checked on every outcome), in a fixed order: YES builds first. */
  builds: PayoffBuild[];
  /** The index in `builds` of the cheapest priced build (lowest `net`), or null when none could be priced. */
  cheapest: number | null;
  /** For a target that is one run of more than one outcome ('above', 'below', 'inside'): each narrowing step, else null. */
  narrowing: PayoffNarrowStep[] | null;
}

/** The preset cards of a payoff subscription. */
export interface PayoffPresets {
  /** The event's outcomes along its line, lowest first, with the market's probability of each (null without a market view). */
  line: { lower: PayoffRangeEnd | null; upper: PayoffRangeEnd | null; market: number | null }[];
  /** One per card asked for, in order: the card, or why it can't be built (e.g. 'input-invalid' for a target off the line). */
  cards: ValueFigure<PayoffPresetCard>[];
}

/** What a `payoff-live` push carries: the whole view, every time. */
export interface PayoffView {
  eventTicker: string;
  /** 'bracket': a proven bracket event. 'threshold': a ladder. null: neither, so the preview is not supported. */
  kind: 'bracket' | 'threshold' | null;
  legs: PayoffLeg[];
  /** The event's markets in the read's order, with their row labels (the market's yes sub-title); empty without a fresh event read. */
  markets: { ticker: string; label: string }[];
  /** The figures, or why there are none, checked in this order: 'event-not-found', 'no-fresh-event-read', the proof's own reason when `kind` is null ('not-proven' if it gives none), 'no-legs', or a pricing reason. */
  figures: ValueFigure<PayoffFigures>;
  /** The index in `legs` that a withheld figure is about, else null. */
  refusedLeg: number | null;
  /** Whether the owner holds anything in the event: the positions read's answer, or null when not known. */
  holdsAny: boolean | null;
  /**
   * The state of the owner's probabilities file. Until it is `ready` the owner's view is withheld as 'owner-not-read'
   * (here and on the cards), and a bracket event's market view is priced with the default method, not necessarily the owner's choice.
   * 'ready' when there is no event context to say otherwise.
   */
  ownerState: EventOwner['state'];
  /**
   * The preset cards, for the settings the panel sent; null when it sent none. Withheld for the same reasons as `figures`
   * before 'no-legs' ('event-not-found', 'no-fresh-event-read', or the reason the event isn't supported): the cards need no legs.
   */
  presets: ValueFigure<PayoffPresets> | null;
}

/** A value figure, or why it is withheld: the pricing core's reason word, or improvedbroccoli's own (`no-probability`, `no-read-key` and so on). */
export type ValueFigure<T> = { kind: 'value'; value: T } | { kind: 'withheld'; reason: string };

/**
 * Expected value of buying one side now, after taker fees, at the reference size: `price` is the average
 * price paid per contract before fees, in price units ($0.0001), and `cost` the whole cost with the fee bound, in money units
 * ($0.000001); `quantity` in 0.01 contracts, always the reference size (a book too thin for it withholds expected value as
 * `not-enough-size`; only Kelly prices at the book's depth); `perContract` in dollars and `percent` in percentage points
 * of the cost (5.41 means 5.41%), both floats.
 */
export interface ExpectedValueView {
  price: number;
  quantity: number;
  cost: number;
  perContract: number;
  percent: number;
}

/**
 * A fractional-Kelly size, before any safety caps.
 * `quantity` 0.01 contracts (0 means the stake is below the smallest order) and `cost` money units for that size; `stake` and
 * `bankroll` money units; `fullKelly` and `usedFraction` the f and lambda times f; `cappedByBook` when the book ran out first.
 */
export interface KellyView {
  quantity: number;
  cost: number;
  stake: number;
  bankroll: number;
  fullKelly: number;
  usedFraction: number;
  cappedByBook: boolean;
}

/** One side's figures on one basis: the probability it wins (YES and NO each their own), expected value and Kelly. */
export interface SideValues {
  probability: number | null;
  ev: ValueFigure<ExpectedValueView>;
  kelly: ValueFigure<KellyView>;
}

/** Both sides on one basis. */
export interface BasisValues {
  yes: SideValues;
  no: SideValues;
}

/** The state of one of Kelly's reads. */
export type AccountReadState = 'reading' | 'read' | 'failed' | 'no-key';

/** The reads Kelly needs and the bankroll it uses; `readAt` is the last good read, Unix seconds. */
export interface EventAccount {
  /** Kalshi's portfolio value, money units, from the core's one balance read; null before a good read. */
  portfolio: { state: AccountReadState; value: number | null; readAt: number | null };
  /** Whether the owner holds anything in this event; null before a good read. */
  positions: { state: AccountReadState; holdsAny: boolean | null; readAt: number | null };
  /**
   * Whether the owner's settings file has been read. While it is `reading` the settings in use are the defaults standing
   * in, so every expected value, Kelly size and the arbitrage flag is withheld as `settings-not-read`, and `bankroll` is null.
   */
  settings: 'reading' | 'read';
  /** What Kelly sizes against: the typed bankroll, else the portfolio value; null when neither is known, and while `settings` is `reading`. */
  bankroll: { source: 'typed' | 'portfolio'; value: number } | null;
}

/** A followed series: when it was followed, Unix seconds. */
export interface FollowedSeries {
  seriesTicker: string;
  followedAt: number;
}

/** The most snapshots a `track-record-result` carries; older ones are left out and `truncated` says so. */
export const MAX_TRACK_SNAPSHOTS = 5000;

/** One market of a snapshot. Prices in $0.0001 units, null when that side was empty; bounds in the strikes' units. */
export interface TrackSnapshotMarket {
  ticker: string;
  strikeLo: number | null;
  strikeHi: number | null;
  yesBid: number | null;
  yesAsk: number | null;
  /** The fair probability (method `power`) or the reference price (method `reference`), 0 to 1; null with method `quotes` or none. */
  probability: number | null;
}

/**
 * A snapshot, format version 1: one event at one horizon before its close, taken
 * from one fresh REST read. The same object is the database row's `payload` and one line of `snapshots.jsonl`; its key is
 * (eventTicker, horizonSec, closeTs, source `quotes`).
 */
export interface TrackSnapshot {
  v: 1;
  eventTicker: string;
  seriesTicker: string;
  /** Seconds before the close. */
  horizonSec: number;
  /** The close the horizon was measured from (the earliest close among the event's markets), Unix seconds. */
  closeTs: number;
  /** When it was taken (or found missing), Unix seconds. */
  takenTs: number;
  /** When the read was asked for, Unix milliseconds; null for a snapshot not observed. */
  requestedAtMs: number | null;
  /** False when the horizon wasn't observed: `notObservedReason` says why, and the rest is empty. */
  observed: boolean;
  notObservedReason: 'closed' | 'read-failed' | null;
  /** The coverage proof's result; null when not observed. */
  proof: { kind: 'proven' } | { kind: 'not-proven'; reason: string } | null;
  /** `power`: fair probabilities of a proven event; `reference`: a threshold event's reference prices; `quotes`: the quotes alone. Null when not observed. */
  method: 'power' | 'reference' | 'quotes' | null;
  markets: TrackSnapshotMarket[];
  /** The distribution's bins in ascending order (as in `EventDistribution`), or null when there was none. */
  distribution: DistributionBin[] | null;
}

/** A settled event's outcome: its markets' results and its settled value, read from Kalshi when the track record is asked for. */
export interface TrackOutcome {
  eventTicker: string;
  /** The value the event settled at (Kalshi's `expiration_value`, as a number), or null when unknown or unreadable. */
  settledValue: number | null;
  markets: { ticker: string; result: 'yes' | 'no' | null }[];
}

/** The bar periods the event ladder's chart asks for: 1-minute for an event closing within a day, hourly otherwise. */
export type EventHistoryPeriod = 1 | 60;

/**
 * One market of a next event, from the list read: prices in $0.0001 units, null when that side is empty (Kalshi's
 * empty-book placeholders, a $0 bid or a $1 ask, are read as empty).
 */
export interface NextEventMarket {
  ticker: string;
  /** Kalshi's `yes_sub_title`: the outcome's name. */
  label: string;
  /** Kalshi's status word (`initialized` before the market opens). */
  status: string;
  yesBid: number | null;
  yesAsk: number | null;
  /** The market's own strike bounds, as on `EventGridMarket` (the columns follow the ladder's strike order). */
  strikeLo: number | null;
  strikeHi: number | null;
}

/** A series' next event, as the event ladder shows it beside the event in view. */
export interface NextEvent {
  eventTicker: string;
  title: string | null;
  subTitle: string | null;
  /** The list it came from: not yet open, or open. */
  listed: 'unopened' | 'open';
  /** The earliest close among its markets, Unix seconds; null when no market has one. */
  closeTs: number | null;
  /** In the read's order. */
  markets: NextEventMarket[];
  /** Markets of the event that couldn't be read. */
  skipped: number;
}

/** One point of a market's probability history: the end of its slot (Unix seconds) and the mid, from 0 to 1; null before the first bar with both sides. */
export interface EventHistoryPoint {
  ts: number;
  mid: number | null;
}

/** A market's probability history, oldest first, one point per slot. */
export interface EventHistoryMarket {
  ticker: string;
  points: EventHistoryPoint[];
}

/**
 * What the ticket asks for (KaDesk's decision 47): five fields, no close, no press, no flags. `ticket-place` makes it a resting order, post-only unless
 * the message's own `postOnly` is exactly `false` (fluffyfiesta's decision 15, cut 4); only `ticket-take` makes it a take.
 */
export interface TicketIntent {
  ticker: string;
  side: 'yes' | 'no';
  action: 'buy' | 'sell';
  /** That side's price, $0.0001 units, 1 to 9999. */
  price: number;
  /** 0.01-contract units: whole contracts, 100 to 1,000,000. */
  count: number;
}
/** The ticket's limits, which `parseUiMessage` holds an intent to. */
export const TICKET_MAX_PRICE = 9999;
export const TICKET_MIN_COUNT = 100;
export const TICKET_MAX_COUNT = 1_000_000;
/** $0.000001 units. Shown only for a market that passes the $1-payout test; otherwise withheld with a fixed reason. */
export type TicketPayoff = { kind: 'value'; payout: number; profitIfRight: number; maxLoss: number } | { kind: 'withheld'; reason: string };
export type TicketPreview =
  | {
      kind: 'ok';
      /** The order's maximum cost and maximum fee, $0.000001 units, as the gateway counts them. */
      maxCost: number;
      maxFee: number;
      /** The day's cost before and after this order, and the day's cap, $0.000001 units (the date the gateway would count it against). */
      dayCostBefore: number;
      dayCostAfter: number;
      dayCap: number;
      /** Whether the order would cross the book now, judged on the core's own live book (a crossing resting order is refused, KaDesk's decision 47 point 3). */
      wouldCross: boolean;
      /** True when `dayCostAfter` is over `dayCap`: the gateway would refuse the order `daily-cap`. */
      overCap: boolean;
      /** Present only while the caps are lifted (KaDesk's decision 59): Unix ms the lift ends at. Then `overCap` is false and the per-order cap is not applied. */
      capsLiftedUntil?: number;
      /**
       * A take's slippage limit (fluffyfiesta's decisions 15 cut 3, 26 point 3 and 28), on the same live book as `wouldCross`: present only on a take's preview, never on a
       * resting order's (a resting order has no band). With a limit, `maxCost` and `maxFee` (and the day's cost after and the payoff) are counted at it.
       */
      slippage?: TicketSlippage;
      /** Counted as if the order opens a position (the cost figures are the gateway's counting); the window labels it so. */
      payoff: TicketPayoff;
    }
  /**
   * The reasons include `no-live-book` (no live book, or one not heard from within 30 s), `over-per-order-cap` (a count over the
   * gateway's per-order cap) and `off-grid` (a price not on the market's grid).
   */
  | { kind: 'unavailable'; reason: string };
/**
 * A take's slippage limit now (fluffyfiesta's decisions 15 cut 3, 26 point 3 and 28), worked out as the press works it out, on the core's live book and the market's grid:
 * - `limit`: the price the take would be sent at, in the order side's own terms ($0.0001 units; a NO order's is $1 less the YES limit): 3 steps of the
 *   market's grid through the better for the owner of the price shown and the best opposite price, fewer near 1 or 9999.
 * - `nothing-to-fill`: the opposite side of the book is empty. The press refuses `nothing-to-fill`.
 * - `unreadable`: a crossed or locked book, a side of the book that isn't a price, or a best opposite price off the market's grid. The press refuses
 *   (`book-not-live` or `off-grid`).
 */
export type TicketSlippage = { kind: 'limit'; price: number } | { kind: 'nothing-to-fill' } | { kind: 'unreadable' };
/**
 * One of improvedbroccoli's own open orders in the market. `count` is the count it was committed at: the store keeps no fills, so a partly filled order still shows its whole size.
 * It is always in YES terms: `side` is `'yes'` and `price` the YES price (a bid is a buy, an ask a sell), which a move's `ticket-amend` relies on (fluffyfiesta's decision 30).
 */
export interface TicketOrder { orderKey: string; side: 'yes' | 'no'; action: 'buy' | 'sell'; price: number; count: number; state: string }
/**
 * An open order in the market that improvedbroccoli didn't place (ticket-iii), in YES terms and at its committed count, as `TicketOrder`. It has no
 * key: the window shows it read-only, and it is cancelled on Kalshi's site.
 */
export interface TicketOtherOrder { side: 'yes' | 'no'; action: 'buy' | 'sell'; price: number; count: number; state: string }
/** The most orders placed elsewhere a ticket state lists (the newest); `others` still counts them all. */
export const TICKET_ELSEWHERE_MAX = 20;

/**
 * The account-wide orders and positions panel (step 14, the owner's choices of 2026-11-21: one list of improvedbroccoli's orders and the orders placed
 * elsewhere, every position, and today's ended orders; no Close in the panel). Everything is in the trading account only, and in the same
 * units and YES terms as the ticket's state.
 */
/**
 * One of improvedbroccoli's own open orders, in any market: a `TicketOrder` with its market. Its `price` and `count` are where Kalshi lists the order
 * resting (its YES price and what rests, after a move or a part fill) when Kalshi's resting list shows it, and else the committed ones.
 * It is always in YES terms.
 */
export interface AccountOrder extends TicketOrder { ticker: string }
/** An order resting on Kalshi that improvedbroccoli didn't place (from Kalshi's own list of resting orders), with its market; read-only, no key. */
export interface AccountOtherOrder extends TicketOtherOrder { ticker: string }
/** One market's position: signed 0.01-contract units (positive YES, negative NO); its cost basis without fees, $0.000001 units, null when absent. */
export interface AccountPosition { ticker: string; position: number; marketExposure: number | null }
/**
 * One of improvedbroccoli's orders that ended today (the PC's local date of its end): `filled` (executed), `canceled-by-improvedbroccoli` (a cancel improvedbroccoli asked
 * for and Kalshi confirmed) or `canceled` (ended by Kalshi, the kill switch's sweep, or Kalshi's site). A refused order never reached Kalshi
 * and isn't listed. `count` is the count it was committed at; `endedAtMs` is when the store saw it end (Unix ms).
 */
export interface AccountEndedOrder { ticker: string; side: 'yes' | 'no'; action: 'buy' | 'sell'; price: number; count: number; how: 'filled' | 'canceled-by-improvedbroccoli' | 'canceled'; endedAtMs: number }
/**
 * The panel's whole view. Each list is null when it can't be read (no key, a read that failed), never an empty list in its place.
 * `elsewhereCount` counts every resting order placed elsewhere; `elsewhere` lists the newest `ACCOUNT_ELSEWHERE_MAX` of them.
 */
export interface AccountView {
  /** The trading account (0, the primary, to 63); null while the core has none. */
  account: number | null;
  /** improvedbroccoli's open orders, oldest commit first, at most `ACCOUNT_ORDERS_MAX`. */
  orders: AccountOrder[] | null;
  elsewhere: AccountOtherOrder[] | null;
  elsewhereCount: number | null;
  /** Every non-zero position, by ticker, at most `ACCOUNT_POSITIONS_MAX`. */
  positions: AccountPosition[] | null;
  /** Today's ended orders, newest first, at most `ACCOUNT_ENDED_MAX`. */
  ended: AccountEndedOrder[] | null;
  /** When the view was read (Unix ms). */
  readAtMs: number;
  /**
   * Kalshi's balance for the trading account (Kenning's decision 53, item 9): its cash and its portfolio value (Kalshi's `portfolio_value`), both in
   * $0.000001 units, from the core's balance read, and when that read was made (Unix ms). null before a good read, with no key, or when the
   * read fails: never a stale figure standing in.
   */
  balance: { cashMicro: number; portfolioMicro: number; readAtMs: number } | null;
  /** The shard funding's status (the funding line); null when the core has no funding object (e.g. a simulated run) or it can't be read. */
  funding: FundingStatus | null;
  /**
   * The day's committed cost and the day's cap, for the trading account, in micro-dollars ($0.000001): the ledger's day cost for the date the
   * gateway counts against (the PC's local date, or the latest date any order counted against when that is later) and the gateway's daily cap.
   * While the caps are lifted the gateway skips the daily cap, but this still shows the cap's figure (as the ticket's preview does; the page may
   * show the lift beside it). null when there is no account, the ledger isn't ready, or the cost can't be read.
   */
  day: { costMicro: number; capMicro: number } | null;
}
/** The shard funding's status, as the account section's funding line shows it. Money in micro-dollars. */
export interface FundingStatus {
  /** 'off': no money key, or not the primary account; 'waiting': not ready yet (key, account, production setting, Kalshi's status);
   *  'stopped': moves are stopped (`stopReason`); 'kept': every funded shard at or above its floor; 'under': a shard is below its floor. */
  state: 'off' | 'waiting' | 'stopped' | 'kept' | 'under';
  /** The mover's StopReason word when `state` is 'stopped', else null. */
  stopReason:
    | 'shutdown'
    | 'latched'
    | 'locked'
    | 'production-off'
    | 'group-tripped'
    | 'no-money-key'
    | 'journal-blocked'
    /** The start-up check for a group tripped while closed hasn't settled yet (fluffyfiesta's decision 28 point 6). */
    | 'start-up-check'
    | null;
  /** Moves followed and not ended. */
  inFlight: number;
  /** A move has been pending for more than 30 minutes. */
  stuck: boolean;
  /** An order is waiting on a move right now. */
  orderWaiting: boolean;
  /** Each funded shard (0, 2, 3): its available cash as last read (the owner's own screen) or null when unknown; its floor. */
  shards: { exchangeIndex: number; availableMicro: number | null; floorMicro: number }[];
  /** Moved today (the PC's date), null when the journal can't be read; and the day's limit. */
  movedTodayMicro: number | null;
  dayMaxMicro: number;
  /** The journal was damaged at this start and a backup or nothing was used (moves are blocked for the day). */
  notice: 'restored-from-backup' | 'started-empty' | null;
}
export const ACCOUNT_ORDERS_MAX = 200;
export const ACCOUNT_ELSEWHERE_MAX = 50;
export const ACCOUNT_POSITIONS_MAX = 500;
export const ACCOUNT_ENDED_MAX = 100;
export interface TicketState {
  /** The market's signed position, 0.01-contract units (positive YES, negative NO); null when it can't be read. */
  position: number | null;
  orders: TicketOrder[];
  /** How many of the store's open orders in this market improvedbroccoli didn't place: they count toward the caps and can block the Close. */
  others: number;
  /** The newest `TICKET_ELSEWHERE_MAX` of those, in the store's order, oldest first (ticket-iii). */
  elsewhere: TicketOtherOrder[];
  /** How many cancelled closing orders the one-action Close keeps to put back for this market. */
  offered: number;
}
/** `unknown` may carry Kalshi's own code (a plain lowercase word) when the refusal doesn't prove nothing was placed (`insufficient_shard_balance`): the order may have gone all the same (Kenning's decision 40). */
export type TicketPlaceResult = { kind: 'placed' } | { kind: 'refused'; reason: string } | { kind: 'not-placed'; code: string } | { kind: 'unknown'; code?: string };
/**
 * The take's outcome (Kenning's decision 46). `filled` and `left` are 0.01-contract units: what Kalshi filled and what of the order it did not (the order has ended; nothing rests).
 * `unknown` may have gone and is never resent: the window holds Take for the market until the state shows what happened.
 * `limit` is the price the core handed the gateway (the take's slippage limit worked out at the press, in the order side's own terms, $0.0001 units): every
 * outcome that sent an order carries it, a refused one has none. An `unknown` lacks it only when the core never got as far as pricing the take, or when the
 * window's own wait ran out (it never heard the core's answer).
 */
export type TicketTakeResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'not-placed'; code: string; limit: number }
  | { kind: 'unknown'; code?: string; limit?: number }
  | { kind: 'filled'; filled: number; left: number; limit: number }
  | { kind: 'partial'; filled: number; left: number; limit: number }
  | { kind: 'none'; limit: number }
  /** Placed, but how much filled could not be read: the position says. */
  | { kind: 'unreadable'; placed: true; limit: number };
export type TicketCancelResult = { kind: 'canceled' } | { kind: 'not-confirmed' } | { kind: 'not-sent'; reason: string };
/** A move's outcome (fluffyfiesta's decisions 26 point 2 and 29 point 1). */
export type TicketAmendResult =
  /**
   * Kalshi moved it. `filled` is what the move itself filled and `left` is what rests after it, in 0.01-contract units. Each is null when Kalshi
   * didn't say: unknown, never 0.
   */
  | { kind: 'amended'; filled: number | null; left: number | null }
  /** The core's checks refused it and nothing was sent. `reason` is the gateway's word. */
  | { kind: 'refused'; reason: string }
  /** Kalshi refused it, or it was withdrawn before sending, and the order is as it was. `code` is Kalshi's code. */
  | { kind: 'not-amended'; code: string }
  /** It may or may not have been moved. That order can't be moved again this run, but it can still be cancelled. */
  | { kind: 'unknown'; code?: string };
export type TicketCloseResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'flat'; fractionLeft: boolean }
  | { kind: 'blocked' }
  | { kind: 'not-placed'; reason: string; putBack: number }
  /** The close may or may not have gone (and filled): the window must not invite another Close or a put-back until the state shows the position. */
  | { kind: 'unknown'; putBack: number; code?: string }
  | { kind: 'placed'; filled: number | null; left: number | null; fractionLeft: boolean; putBack: number };
/** `unknown` counts put-back orders whose outcome is unknown: they may rest. */
export type TicketPutBackResult =
  | { kind: 'none' }
  | { kind: 'refused'; reason: string }
  | { kind: 'done'; placed: number; refused: number; dropped: number; unknown: number };

export type CoreToUi =
  /**
   * What changed for a live subscription since its last push; fields that did not change are absent. `finished` carries bars
   * that closed since the last push (so the last trades of a bar are never lost to the coalescing); `bar` is the one forming now.
   * `recording` says whether improvedbroccoli is recording this market's trades and book.
   */
  | { type: 'live'; id: number; ticker: string; quote?: LiveQuote; marketStatus?: LiveMarketStatus | null; bar?: Bar | null; finished?: Bar[]; book?: LiveBook | null; recording?: boolean }
  /** The state of the live feed; sent when a channel attaches and at every change. No `id`. */
  | { type: 'feed'; state: FeedState; detail: string }
  /** The whole view of a live event subscription (`event-subscribe`), at most 4 a second. */
  | { type: 'event-live'; id: number; view: EventLiveView }
  /** The whole view of a live payoff subscription (`payoff-subscribe`), at most 4 a second, only when it changed. */
  | { type: 'payoff-live'; id: number; view: PayoffView }
  /**
   * A series' next events (`next-events`), the earliest closing first. `skipped`: whole events Kalshi listed that couldn't be read;
   * an event's own unreadable markets are on its `NextEvent.skipped`. An unreadable event that both reads list counts twice.
   */
  | { type: 'next-events-result'; id: number; seriesTicker: string; events: NextEvent[]; skipped: number }
  /**
   * An event's probability history (`event-history`), one entry per market Kalshi returned, in its order. `incomplete`: some bars
   * couldn't be read, or Kalshi's answer couldn't be told whole, so the history may have holes.
   */
  | { type: 'event-history-result'; id: number; eventTicker: string; periodMinutes: EventHistoryPeriod; markets: EventHistoryMarket[]; incomplete: boolean }
  /** The followed series, oldest first. `limit` is how many may be followed. `notice`: the file was damaged and a backup was used, or none could be. */
  | { type: 'followed'; id: number; series: FollowedSeries[]; limit: number; notice?: 'restored-from-backup' | 'started-empty' }
  /** A `probabilities-set` or `probabilities-method` was saved; the event's push brings the new values. */
  | { type: 'probabilities-saved'; id: number }
  /** A `value-refresh`'s reads answered: how each ended, as the account's reads then report them. The event's push carries the figures. */
  | { type: 'value-refreshed'; id: number; portfolio: AccountReadState; positions: AccountReadState }
  /**
   * A series' track record (`track-record`): its snapshots, the newest first; `truncated` when more were stored than sent. `outcomes`
   * for the snapshots' events that have settled; `outcomesRead` is `failed` when Kalshi couldn't be read, so no outcome is known, and
   * `partial` when the read stopped at its page cap before reaching the oldest event asked about, so older outcomes may be missing.
   * `skipped` is how many stored rows could not be read and are left out of `snapshots`, so the panel can say the record is
   * incomplete.
   */
  | { type: 'track-record-result'; id: number; seriesTicker: string; snapshots: TrackSnapshot[]; truncated: boolean; skipped: number; outcomes: TrackOutcome[]; outcomesRead: 'read' | 'partial' | 'failed' }
  | { type: 'browse-result'; id: number; rows: MarketRow[]; hasMore: boolean }
  | { type: 'categories-result'; id: number; categories: string[] }
  | { type: 'market-rows-result'; id: number; rows: MarketRow[] }
  /** All watchlists. `recorded` is the markets recorded because of a flag, `recordLimit` how many may be. `notice`: the file was damaged and a backup was used, or none could be. */
  | { type: 'watchlists'; id: number; lists: Watchlist[]; recorded: string[]; recordLimit: number; notice?: 'restored-from-backup' | 'started-empty' }
  | { type: 'status'; id: number; sync: SyncStatus; recording: RecordingStatus }
  /** The settings. `notice`: the file was damaged and a backup was used, or none could be. */
  | { type: 'settings'; id: number; settings: AppSettings; notice?: 'restored-from-backup' | 'started-empty' }
  /** The workspace; null when none was saved (a first start, or none could be read: `notice` says which). */
  | { type: 'workspace'; id: number; workspace: Workspace | null; notice?: 'restored-from-backup' | 'started-empty' }
  | { type: 'workspace-saved'; id: number }
  /** The owner's fills in the market, oldest first. Account data: it stays on the owner's page and is never logged. */
  | { type: 'fills-result'; id: number; ticker: string; fills: OwnerFill[] }
  /** The recorded band of a market, oldest first. `truncated`: the stretch asked for holds more snapshots than were read, so its oldest part is missing. */
  | { type: 'band-result'; id: number; ticker: string; periodMinutes: Period; points: BandPoint[]; truncated: boolean }
  /**
   * `filling`: the catalog in this environment has never finished a sync, or a full sync is running, so a short or empty answer may only mean that the catalog is not complete yet.
   * `series` (Kenning's decision 63): the series whose ticker the text is, exactly but for case and the spaces around it, when the catalog holds one; null (or absent) otherwise.
   * `perps` (the chart phase): perps whose ticker or title contains the text (case-insensitive), at most `MAX_PERP_HITS`, active ones first; `[]` while
   * the core's list of perps can't be read, which leaves `hits` as they are.
   */
  | { type: 'search-result'; id: number; hits: SearchHit[]; filling: boolean; series?: SeriesRef | null; perps: PerpHit[] }
  /**
   * A series' panel (Kenning's decision 63): `series` as the catalog holds it (null when it doesn't); `events` the open ones first, the earliest
   * closing first, then the upcoming ones, the earliest opening first (a null time last, then by ticker). `truncated`: a read listed as
   * many events as it may hold (`MAX_SERIES_PANEL_EVENTS`), so there may be more. `skipped`: events Kalshi listed that couldn't be read.
   */
  | { type: 'series-events-result'; id: number; series: SeriesRef | null; events: SeriesEventRow[]; truncated: boolean; skipped: number }
  /**
   * A series' open events in the catalog (Kenning's decision 63): each event of the series with a market open (Kalshi's `active`), its ticker and
   * title, by ticker. `known`: the catalog holds the series. `filling`: as for a search.
   */
  | { type: 'series-open-events-result'; id: number; known: boolean; events: WorkspaceEventRef[]; filling: boolean }
  /** The ledger export's rows (Kenning's decision 66), oldest first. */
  | { type: 'ledger-export-result'; id: number; rows: LedgerExportRow[] }
  /** How the records backfill stands. */
  | { type: 'records-backfill-state'; id: number; state: RecordsBackfillState }
  /** A tax year's figures (the records phase's step 3). */
  | { type: 'records-year-result'; id: number; figures: RecordsYear }
  /** The check against Kalshi's file (the records phase's step 4). */
  | { type: 'records-check-result'; id: number; outcome: RecordsCheckOutcome }
  /** A tax year's Form 8949 export (the records phase's step 5). */
  | { type: 'records-8949-result'; id: number; file: Form8949File }
  /** `refreshed` is false when the record came from the catalog, either by choice or because Kalshi couldn't be reached. */
  | { type: 'market'; id: number; market: MarketInfo; refreshed: boolean }
  | { type: 'candles'; id: number; ticker: string; periodMinutes: Period; bars: Bar[] }
  /**
   * The perp reads' answers (the chart phase; read-only), one for each request, with its id. `error` is a fixed phrase of the core's (never Kalshi's
   * text or a value) and the read's fields are null with it. `funding` is null on its own when only the estimate couldn't be read.
   */
  | { type: 'perp-market-result'; id: number; market: PerpView | null; funding: PerpFundingView | null; error: string | null }
  /** `bars` ascending by `startMs`. */
  | { type: 'perp-candles-result'; id: number; bars: PerpBar[] | null; error: string | null }
  | { type: 'perp-book-result'; id: number; book: PerpBookView | null; error: string | null }
  /** The minimal ticket's answers and pushes (KaDesk's decision 47), each carrying the id of the request or subscription it belongs to. */
  | { type: 'ticket-preview-result'; id: number; preview: TicketPreview }
  | { type: 'ticket-place-result'; id: number; result: TicketPlaceResult }
  | { type: 'ticket-cancel-result'; id: number; result: TicketCancelResult }
  | { type: 'ticket-amend-result'; id: number; result: TicketAmendResult }
  | { type: 'ticket-close-result'; id: number; result: TicketCloseResult }
  | { type: 'ticket-take-result'; id: number; result: TicketTakeResult }
  | { type: 'ticket-put-back-result'; id: number; result: TicketPutBackResult }
  | { type: 'ticket-state'; id: number; state: TicketState }
  /** The account-wide panel's view (step 14), for an `account-subscribe` id. */
  | { type: 'account-state'; id: number; state: AccountView }
  /** The request failed. `message` carries no response bodies or other raw Kalshi text. `code` is set when Kalshi answered 404 (whatever the request): the page matches on it, not on the message. An old page ignores it. */
  | { type: 'error'; id: number; message: string; code?: 'not-found' };
