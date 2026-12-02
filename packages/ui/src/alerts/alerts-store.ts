/**
 * The page's one alert store (docs/screen.md, rules 7 and 8). It raises an alert from what it is told or watches, keeps the last 100
 * (newest first), holds each tab's marks, and asks for an interrupting sound only when the settings allow sounds.
 *
 * The sources are four: the shared account view (a new filled ended order, or a position change, mapped to its tab by the markets the
 * tab reported), `reportRefusal`, the kill switch's tripped state and the feed going stale, and `reportCloseTs` with the registry's
 * `stakeOf` (an event closing within 15 minutes while something is at stake). `startAlerts` connects the watched ones; the rest are calls.
 * It holds no account data beyond what it needs to see a change (tickers, counts and prices in a history line, in memory only).
 */
import { useSyncExternalStore } from 'react';
import type { AccountView, KillSwitchApi, KillSwitchState, PerpsAlertKind } from '@improvedbroccoli/protocol';
import type { FeedInfo } from '../feed-marker';
import { followKillSwitch } from '../follow-kill-switch';
import type { AccountStateEvent } from '../request-client';
import { onWindowFocus, windowHasFocus } from '../window-focus';
import {
  NO_BASELINE,
  closingSoon,
  closingText,
  diffAccount,
  feedStale,
  interrupts,
  marksFrom,
  perpsAlertText,
  pushHistory,
  tripped,
  tripText,
  type AccountBaseline,
  type Alert,
  type AlertKind,
  type TabMarks,
} from './alerts-model';

export interface AlertsDeps {
  now(): number;
  /** Asks for the sound and the taskbar flash (`sendAlert(window, 'interrupt')`). Called at most once per batch of alerts, and only when sounds are on. */
  interrupt(): void;
  /** The alert-sounds setting; true when it is absent. */
  soundsOn(): boolean;
  /** What the tab holds at stake (the tab registry's `stakeOf`). */
  stakeOf(tabId: string): string | null;
  /** Whether the window has focus (default: it does). Marks raised while the owner is away stay until the tab is viewed. */
  hasFocus?(): boolean;
}

export interface AlertsSnapshot {
  /** The last 100, newest first. The same array until something changes. */
  history: readonly Alert[];
  /** Alerts raised since the history was last opened. */
  unread: number;
}

interface TabState {
  /** The newest alert id that touched this tab (any alert / an interrupting one). */
  activity: number;
  interrupt: number;
  /** The alert id when the tab was last viewed (or first seen). */
  viewedAt: number;
  markets: ReadonlySet<string>;
  label: string | null;
  closeTs: number | null;
  /** The close time a closing alert was raised for. */
  closingRaisedFor: number | null;
}

export interface AlertStore {
  reportRefusal(tabId: string, text: string): void;
  /** A favorite's status changed (Kenning's decision 58): a quiet entry in the history, on no tab. */
  reportFavorite(text: string): void;
  reportCloseTs(tabId: string, closeTs: number | null): void;
  reportTabMarkets(tabId: string, tickers: readonly string[], label?: string): void;
  forgetTab(tabId: string): void;
  /** The tab is being looked at: its ● and ! clear. */
  viewed(tabId: string): void;
  /** The tab being looked at (null: none): alerts for it leave no mark while it stays the active one. */
  setActiveTab(tabId: string | null): void;
  marksOf(tabId: string): TabMarks;
  /** The history was opened: nothing is unread. */
  markRead(): void;
  /** Looks for events closing soon (called on a timer, and when the registry changes). */
  tick(): void;
  ingestAccount(view: AccountView): void;
  ingestKillSwitch(state: KillSwitchState | null): void;
  ingestFeed(feed: FeedInfo | null): void;
  /** The core's `perps-alert` push (decision 50's 120a and decision 45): one interrupting, page-wide alert each time. */
  ingestPerpsAlert(what: PerpsAlertKind): void;
  getSnapshot(): AlertsSnapshot;
  subscribe(listener: () => void): () => void;
}

export function createAlertStore(deps: AlertsDeps): AlertStore {
  let history: readonly Alert[] = [];
  let seq = 0;
  let readUpTo = 0;
  let snapshot: AlertsSnapshot = { history, unread: 0 };
  let baseline: AccountBaseline = NO_BASELINE;
  let wasTripped = false;
  /** A trip's press was under way at the last state: a new one starting (a runaway that trips again) is an alarm of its own (decision 43, 63a). */
  let wasTripPress = false;
  let stale = false;
  let everyActivity = 0;
  let everyInterrupt = 0;
  let active: string | null = null;
  const tabs = new Map<string, TabState>();
  const listeners = new Set<() => void>();

  const tabOf = (tabId: string): TabState => {
    let t = tabs.get(tabId);
    if (!t) {
      t = { activity: 0, interrupt: 0, viewedAt: seq, markets: new Set(), label: null, closeTs: null, closingRaisedFor: null };
      tabs.set(tabId, t);
    }
    return t;
  };

  const publish = (): void => {
    snapshot = { history, unread: history.filter((a) => a.id > readUpTo).length };
    for (const l of [...listeners]) l();
  };

  /** Raises each alert (in order), asks for one sound if any interrupts and sounds are on, and tells the listeners once. */
  const raise = (items: { kind: AlertKind; text: string; tabId: string | null; everyTab?: boolean }[]): void => {
    if (items.length === 0) return;
    let sound = false;
    for (const item of items) {
      const t = item.tabId === null ? null : tabOf(item.tabId);
      const alert: Alert = {
        id: ++seq,
        kind: item.kind,
        text: item.text,
        tabId: item.tabId,
        everyTab: item.everyTab === true,
        interrupt: interrupts(item.kind),
        atMs: deps.now(),
      };
      history = pushHistory(history, alert);
      if (alert.everyTab) {
        everyActivity = alert.id;
        if (alert.interrupt) everyInterrupt = alert.id;
      } else if (t) {
        t.activity = alert.id;
        if (alert.interrupt) t.interrupt = alert.id;
      }
      if (alert.interrupt) sound = true;
    }
    // The tab being looked at has seen what just happened, if the owner is there to see it.
    if (active !== null && (deps.hasFocus?.() ?? true)) tabOf(active).viewedAt = seq;
    publish();
    if (sound && deps.soundsOn()) {
      try {
        deps.interrupt();
      } catch {
        // a sound is a courtesy: it must not break the page
      }
    }
  };

  const tabOfTicker = (ticker: string): string | null => {
    for (const [id, t] of tabs) if (t.markets.has(ticker)) return id;
    return null;
  };

  const self: AlertStore = {
    reportRefusal(tabId, text) {
      raise([{ kind: 'refusal', text, tabId }]);
    },

    reportCloseTs(tabId, closeTs) {
      const t = tabOf(tabId);
      if (t.closeTs === closeTs) return;
      t.closeTs = closeTs;
      self.tick();
    },

    reportTabMarkets(tabId, tickers, label) {
      const t = tabOf(tabId);
      if (label !== undefined) t.label = label;
      if (t.markets.size === tickers.length && tickers.every((x) => t.markets.has(x))) return;
      t.markets = new Set(tickers);
    },

    forgetTab(tabId) {
      tabs.delete(tabId);
      if (active === tabId) active = null;
    },

    viewed(tabId) {
      const t = tabOf(tabId);
      if (t.viewedAt === seq) return;
      t.viewedAt = seq;
      publish();
    },

    setActiveTab(tabId) {
      active = tabId;
      if (tabId !== null) self.viewed(tabId);
    },

    marksOf(tabId) {
      const t = tabOf(tabId);
      return marksFrom({ tabActivity: t.activity, tabInterrupt: t.interrupt, everyActivity, everyInterrupt, viewedAt: t.viewedAt, stale });
    },

    reportFavorite(text) {
      raise([{ kind: 'favorite', text, tabId: null }]);
    },

    markRead() {
      if (readUpTo === seq) return;
      readUpTo = seq;
      publish();
    },

    tick() {
      const now = deps.now();
      const due: { kind: AlertKind; text: string; tabId: string | null }[] = [];
      for (const [tabId, t] of tabs) {
        if (t.closeTs === null || t.closingRaisedFor === t.closeTs || !closingSoon(t.closeTs, now)) continue;
        const stake = deps.stakeOf(tabId);
        if (stake === null) continue;
        t.closingRaisedFor = t.closeTs;
        due.push({ kind: 'closing', text: closingText(t.label ?? tabId, t.closeTs, now, stake), tabId });
      }
      raise(due);
    },

    ingestAccount(view) {
      const { baseline: next, events } = diffAccount(baseline, view);
      baseline = next;
      raise(events.map((e) => ({ kind: e.kind, text: e.text, tabId: tabOfTicker(e.ticker) })));
    },

    ingestKillSwitch(state) {
      const now = tripped(state);
      const was = wasTripped;
      const pressNow = now && state?.stopping === true;
      const pressWas = wasTripPress;
      wasTripped = now;
      wasTripPress = pressNow;
      // A trip first seen, or a trip's press that starts after the last one ended (the cause stays 'trip' between two trips in a row).
      if ((now && !was) || (pressNow && !pressWas)) raise([{ kind: 'trip', text: tripText(state), tabId: null, everyTab: true }]);
    },

    ingestFeed(feed) {
      const now = feedStale(feed);
      const was = stale;
      stale = now;
      if (now && !was) raise([{ kind: 'stale', text: 'The live feed went stale', tabId: null, everyTab: true }]);
      else if (now !== was) publish();
    },

    ingestPerpsAlert(what) {
      raise([{ kind: 'perps', text: perpsAlertText(what), tabId: null, everyTab: true }]);
    },

    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return self;
}

// ---- the page's one store ------------------------------------------------------------------------------------------------

let wiring: AlertsDeps = { now: () => Date.now(), interrupt: () => undefined, soundsOn: () => true, stakeOf: () => null, hasFocus: windowHasFocus };

const store = createAlertStore({
  now: () => wiring.now(),
  interrupt: () => wiring.interrupt(),
  soundsOn: () => wiring.soundsOn(),
  stakeOf: (tabId) => wiring.stakeOf(tabId),
  hasFocus: () => windowHasFocus(),
});

/** An event tab calls this on a refused, not-placed or unknown result. */
export const reportRefusal = (tabId: string, text: string): void => store.reportRefusal(tabId, text);
/** The event tab reports its event's close time (null when unknown). */
export const reportCloseTs = (tabId: string, closeTs: number | null): void => store.reportCloseTs(tabId, closeTs);
/** The event tab reports its event's market tickers (and its label, for the closing alert), so a fill maps to its tab. */
export const reportTabMarkets = (tabId: string, tickers: readonly string[], label?: string): void => store.reportTabMarkets(tabId, tickers, label);
/** A favorite's status changed (Kenning's decision 58): a quiet alert. */
export const reportFavoriteStatus = (text: string): void => store.reportFavorite(text);
/** The tab was closed. */
export const forgetAlertTab = (tabId: string): void => store.forgetTab(tabId);
/** The tab was viewed: its ● and ! clear. */
export const viewed = (tabId: string): void => store.viewed(tabId);
/** The tab being looked at (null: none): alerts for it leave no mark while it stays active. */
export const setActiveTab = (tabId: string | null): void => store.setActiveTab(tabId);
export const marksOf = (tabId: string): TabMarks => store.marksOf(tabId);
export const markAlertsRead = (): void => store.markRead();
/** The channel calls this on the core's `perps-alert` push (decision 50's 120a and decision 45). */
export const reportPerpsAlert = (what: PerpsAlertKind): void => store.ingestPerpsAlert(what);

/** The history (the last 100, newest first) and the unread count; re-renders on every change (the marks too: read `marksOf` in the same render). */
export function useAlerts(): AlertsSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export interface AlertSources extends Partial<Pick<AlertsDeps, 'now' | 'interrupt' | 'soundsOn' | 'stakeOf'>> {
  /** The shared account view (`sharedAccountClient`). */
  account: { state(listener: (e: AccountStateEvent) => void): () => void };
  /** The channel's latest feed message, and a subscription to its changes. */
  feed: { get(): FeedInfo | null; subscribe(listener: () => void): () => void };
  /** The bridge's kill switch, when it has a usable one. */
  killSwitch?: KillSwitchApi;
  /** Called when the tab registry changes (it re-checks the closing times). */
  subscribeTabs?: (listener: () => void) => () => void;
  /** How often the closing times are checked (ms). */
  checkMs?: number;
}

/** Connects the watched sources to the page's store; returns the way to stop. */
export function startAlerts(sources: AlertSources): () => void {
  wiring = {
    now: sources.now ?? (() => Date.now()),
    interrupt: sources.interrupt ?? (() => undefined),
    soundsOn: sources.soundsOn ?? (() => true),
    stakeOf: sources.stakeOf ?? (() => null),
    hasFocus: windowHasFocus,
  };
  const offs: (() => void)[] = [];
  offs.push(
    sources.account.state((e) => {
      if (e.kind === 'state') store.ingestAccount(e.state);
    }),
  );
  store.ingestFeed(sources.feed.get());
  offs.push(sources.feed.subscribe(() => store.ingestFeed(sources.feed.get())));
  if (sources.killSwitch) {
    const f = followKillSwitch(sources.killSwitch, (s) => store.ingestKillSwitch(s), onWindowFocus);
    offs.push(() => f.stop());
  }
  if (sources.subscribeTabs) offs.push(sources.subscribeTabs(() => store.tick()));
  const timer = setInterval(() => store.tick(), sources.checkMs ?? 30_000);
  offs.push(() => clearInterval(timer));
  return () => {
    for (const off of offs) off();
  };
}
