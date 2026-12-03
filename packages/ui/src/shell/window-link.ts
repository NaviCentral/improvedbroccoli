/**
 * The link between the page's two windows (decision 54's 167a: the main window and the side panel's pop-out, the same page in two modes):
 * one BroadcastChannel of the app's own origin per page (`windowLink()`), so it stays in the page's world and needs nothing of main.
 *
 * - **The main window owns the workspace:** it loads it from the core and saves it there, as before. It posts the whole workspace state on
 *   every change it makes, when the pop-out asks (`ask`), and after taking a change from the pop-out (so both end on the main window's
 *   state when they changed at once). The pop-out loads and saves nothing: it asks as it starts, takes what the main window posts, and
 *   posts its own changes. The pop-out never posts back what it took, so nothing loops.
 * - **Opening is the main window's:** a market, perp, event or series event the owner opens from the pop-out (the Account section, the
 *   Favorites, the series panel) is posted as `open`, and the main window opens it as if picked there, with its own tabs' stakes and
 *   its own dialogs.
 * - **The favorites' close times** (`closes`, from the main window's favorites watch, which runs there alone) are posted on every change
 *   and when the pop-out asks.
 * - **Settings:** the main window posts `settings` when its settings change, and the pop-out reads them again from the core.
 * - **Detections** (decision 55): the main window's charts announce the hits, so it posts the announced list (`hits`) on every change and
 *   when the pop-out asks; a hit clicked in the pop-out is asked of the main window (`goto`: the tab, the market and interval, the bar),
 *   which goes to it.
 *
 * What arrives is checked here, at the boundary between the two windows' processes (decision 48): a message that isn't one of these, or
 * whose parts haven't their shape, is dropped. Nothing here logs.
 */
import { CHART_INTERVALS, type ChartInterval } from '@improvedbroccoli/protocol';
import type { Announced, GoTo } from '../detections/detections-store';
import { MAX_ANNOUNCED } from '../detections/detections-store';
import type { WorkspaceState } from '../workspace/workspace-model';

export const WINDOW_LINK_CHANNEL = 'improvedbroccoli-windows';
/** The most favorites' close times a `closes` message carries (the favorites are at most 50). */
const MAX_CLOSES = 100;

/** What the pop-out asks the main window to open. */
export type LinkOpen =
  | { what: 'market' | 'perp' | 'event'; ticker: string; override: boolean }
  | { what: 'series-event'; eventTicker: string; market: string | null; title: string; override: boolean };

export type LinkMessage =
  | { kind: 'workspace'; ws: WorkspaceState }
  | { kind: 'ask' }
  | { kind: 'settings' }
  | { kind: 'open'; open: LinkOpen }
  | { kind: 'closes'; closes: Array<[string, number | null]> }
  | { kind: 'hits'; hits: Announced[] }
  | { kind: 'goto'; hit: GoTo };

/** What the link needs of a BroadcastChannel. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export interface WindowLink {
  post(message: LinkMessage): void;
  /** Hears each well-formed message from the other window until the returned function is called. */
  listen(listener: (message: LinkMessage) => void): () => void;
  close(): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;

/** Whether `v` has the workspace state's shape (its lists, its ids and its panel), as the workspace model makes it. */
export function isWorkspaceState(v: unknown): v is WorkspaceState {
  if (!isObject(v)) return false;
  return (
    Array.isArray(v.tabs) &&
    v.tabs.every((t) => isObject(t) && typeof t.id === 'string' && (t.kind === 'account' || t.kind === 'event' || t.kind === 'perp')) &&
    typeof v.activeId === 'string' &&
    Array.isArray(v.closed) &&
    typeof v.seq === 'number' &&
    Number.isSafeInteger(v.seq) &&
    Array.isArray(v.history) &&
    Array.isArray(v.favorites) &&
    Array.isArray(v.favoriteSeries) &&
    isObject(v.panel)
  );
}

function readOpen(v: unknown): LinkOpen | null {
  if (!isObject(v) || typeof v.override !== 'boolean') return null;
  if ((v.what === 'market' || v.what === 'perp' || v.what === 'event') && isText(v.ticker)) return { what: v.what, ticker: v.ticker, override: v.override };
  if (v.what === 'series-event' && isText(v.eventTicker) && (v.market === null || isText(v.market)) && typeof v.title === 'string' && v.title.length <= 500) {
    return { what: 'series-event', eventTicker: v.eventTicker, market: v.market as string | null, title: v.title, override: v.override };
  }
  return null;
}

function readCloses(v: unknown): Array<[string, number | null]> | null {
  if (!Array.isArray(v) || v.length > MAX_CLOSES) return null;
  const ok = v.every((e) => Array.isArray(e) && e.length === 2 && isText(e[0]) && (e[1] === null || (typeof e[1] === 'number' && Number.isSafeInteger(e[1]))));
  return ok ? (v as Array<[string, number | null]>) : null;
}

/** A message from the other window as one of the link's, or null. */
export function readLinkMessage(data: unknown): LinkMessage | null {
  if (!isObject(data)) return null;
  if (data.kind === 'ask' || data.kind === 'settings') return { kind: data.kind };
  if (data.kind === 'workspace' && isWorkspaceState(data.ws)) return { kind: 'workspace', ws: data.ws };
  if (data.kind === 'open') {
    const open = readOpen(data.open);
    return open ? { kind: 'open', open } : null;
  }
  if (data.kind === 'closes') {
    const closes = readCloses(data.closes);
    return closes ? { kind: 'closes', closes } : null;
  }
  if (data.kind === 'hits') {
    const hits = readHits(data.hits);
    return hits ? { kind: 'hits', hits } : null;
  }
  if (data.kind === 'goto' && isObject(data.hit)) {
    const h = data.hit;
    if (isText(h.tabId) && isText(h.ticker) && CHART_INTERVALS.includes(h.interval as ChartInterval) && isTime(h.time)) {
      return { kind: 'goto', hit: { tabId: h.tabId, ticker: h.ticker, interval: h.interval as ChartInterval, time: h.time } };
    }
  }
  return null;
}

const DIRECTIONS: readonly unknown[] = ['bullish', 'bearish', 'neutral'];
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** The announced hits as the main window posts them, or null when any isn't one. */
function readHits(v: unknown): Announced[] | null {
  if (!Array.isArray(v) || v.length > MAX_ANNOUNCED) return null;
  const ok = v.every(
    (a) =>
      isObject(a) &&
      isTime(a.id) &&
      isText(a.tabId) &&
      isText(a.ticker) &&
      CHART_INTERVALS.includes(a.interval as ChartInterval) &&
      isText(a.name) &&
      isText(a.label) &&
      DIRECTIONS.includes(a.direction) &&
      isTime(a.time) &&
      isTime(a.atMs),
  );
  return ok ? (v as Announced[]).map((a) => ({ ...a, interval: a.interval as ChartInterval })) : null;
}

/** Opens a link on a channel of its own (`make`). Null where there is no BroadcastChannel (a test without one): the window then works alone. */
export function createWindowLink(make: (name: string) => ChannelLike = (name) => new BroadcastChannel(name) as unknown as ChannelLike): WindowLink | null {
  let channel: ChannelLike;
  try {
    channel = make(WINDOW_LINK_CHANNEL);
  } catch {
    return null;
  }
  let closed = false;
  const listeners = new Set<(message: LinkMessage) => void>();
  channel.onmessage = (event) => {
    if (closed) return;
    const message = readLinkMessage(event.data);
    if (!message) return;
    for (const l of [...listeners]) {
      try {
        l(message);
      } catch {
        // one listener's failure must not keep the others from hearing
      }
    }
  };
  return {
    post(message) {
      if (closed) return;
      try {
        channel.postMessage(message);
      } catch {
        // a state that can't be cloned, or a closed channel: the other window keeps what it has, and the next change posts again
      }
    },
    listen(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close() {
      closed = true;
      listeners.clear();
      channel.onmessage = null;
      try {
        channel.close();
      } catch {
        // already closed
      }
    },
  };
}

let pageLink: WindowLink | null | undefined;

/** The page's one link, opened the first time it is asked for and kept for the page's life (a channel of its own would hear its siblings). */
export function windowLink(): WindowLink | null {
  if (pageLink === undefined) pageLink = createWindowLink();
  return pageLink;
}
