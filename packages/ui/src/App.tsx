import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { CoreState, OrderGroupStatus, ProductionOrdersState, TradingLockState } from '@improvedbroccoli/protocol';
import { readBridge, readZoom } from './bridge';
import { channelSnapshot, feedSnapshot, subscribeChannel } from './channel';
import { feedMarker, type FeedInfo, type FeedTone } from './feed-marker';
import { capabilityLabel, simulatedBand, type CapabilityTone } from './capability-label';
import { KillSwitch } from './KillSwitch';
import { usableKillSwitch } from './kill-switch-model';
import { OneClickMarker } from './OneClickMarker';
import { followOrderGroups, usableOrderGroups } from './order-groups-model';
import { followTradingLock, usableTradingLock } from './trading-lock-model';
import { followProductionOrders, usableProductionOrders } from './ProductionOrdersMarker';
import { oneClickStops, oneClickStopsFromStatus, setOneClickBlocks } from './ticket/one-click';
import { useKillSwitch } from './use-kill-switch';
import { onWindowFocus } from './window-focus';
import { OrderGroupsMarker } from './OrderGroupsMarker';
import { PauseMarker } from './PauseMarker';
import { TradingLockMarker } from './TradingLockMarker';
import { ProductionOrdersMarker } from './ProductionOrdersMarker';
import { CapsLiftedMarker } from './CapsLiftedMarker';
import { PageShell } from './shell/PageShell';
import { keyAction } from './shell/keyboard';
import { STATUS_LINE, chipStyle } from './status-chip';
import { flushWorkspace } from './shell/use-workspace';
import { useKeyStatus } from './use-key-status';
import { fitFactor, parseZoomChoice, stepZoom, type ZoomChoice } from './zoom';

interface BandColors {
  background: string;
  color: string;
  border: string;
}

const CAPABILITY_STYLE: Record<CapabilityTone, BandColors> = {
  trading: { background: '#1f4d33', color: '#c9f2d6', border: '#6fcf8f' },
  read: { background: '#2f3b4a', color: '#cfe3ff', border: '#4a6a8f' },
  public: { background: '#3a3a3a', color: '#d8d8d8', border: '#777777' },
  unavailable: { background: '#5a2323', color: '#ffd0d0', border: '#ff7b7b' },
  unknown: { background: '#4d4220', color: '#ffe9a8', border: '#e8c766' },
  // Keys that look able while the status reports a problem: amber, never the healthy green or blue.
  warning: { background: '#5a3a12', color: '#ffd9a0', border: '#ff9f43' },
};

// The feed marker's tones borrow the capability band's colours: green for live, amber for in progress, grey for no feed, orange for a feed that stopped, red for refused.
export const FEED_STYLE: Record<FeedTone, BandColors> = {
  live: CAPABILITY_STYLE.trading,
  wait: CAPABILITY_STYLE.unknown,
  neutral: CAPABILITY_STYLE.public,
  warn: CAPABILITY_STYLE.warning,
  bad: CAPABILITY_STYLE.unavailable,
};

const SIMULATED_STYLE: BandColors = { background: '#4a2a5a', color: '#f0d4ff', border: '#c47bff' };

function bandStyle(c: BandColors): CSSProperties {
  return chipStyle(c);
}

// The window never scrolls: the status line takes one thin row at the bottom, and the page (shell/PageShell.tsx) shares the rest. The
// colours and the type are the theme's (theme/tokens.css and theme/base.css, loaded in main.tsx); the markers keep their own.
const page: CSSProperties = {
  height: '100vh',
  display: 'flex',
  flexDirection: 'column',
  // Nothing inside the page can make the window scroll, so the status line stays in view (shell/PageShell.module.css clips the tabs' area).
  overflow: 'clip',
};

const ZOOM_KEY = 'improvedbroccoli.zoom';

/**
 * The window's zoom (docs/screen.md): in fit mode the factor makes the 1920x1000 layout fill the window, and follows every resize; Ctrl+= and
 * Ctrl+- step it from the factor the window has now (so the dev menu's zoom isn't fought), Ctrl+0 goes back to fit. The choice is kept in
 * localStorage, a per-window convenience: with none, or none readable, it is fit. Display only.
 */
function useZoom(): void {
  useEffect(() => {
    const zoom = readZoom(window as unknown as { improvedbroccoli?: unknown });
    if (!zoom) return;
    let choice: ZoomChoice;
    try {
      choice = parseZoomChoice(window.localStorage.getItem(ZOOM_KEY));
    } catch {
      choice = 'fit';
    }
    const apply = (): void => {
      try {
        const now = zoom.get();
        // innerWidth and innerHeight are in CSS pixels, which the current factor shrinks: times the factor is the window's own size.
        const target = choice === 'fit' ? fitFactor(window.innerWidth * now, window.innerHeight * now) : choice;
        if (Math.abs(target - now) > 0.005) zoom.set(target);
      } catch {
        // a zoom that fails leaves the window as it is
      }
    };
    apply();
    const onResize = (): void => {
      if (choice === 'fit') apply();
    };
    const onKey = (e: KeyboardEvent): void => {
      const a = keyAction(e);
      if (a === null || a.kind !== 'zoom') return;
      e.preventDefault();
      try {
        choice = a.op === 'fit' ? 'fit' : stepZoom(zoom.get(), a.op === 'in' ? 1 : -1);
        apply();
        window.localStorage.setItem(ZOOM_KEY, String(choice));
      } catch {
        // storage may be blocked: the choice then lasts until the window closes
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
}

type Bridge = NonNullable<ReturnType<typeof readBridge>>;

/**
 * One-click's stops (fluffyfiesta's decision 29 point 2): follows from main the same states the status line's markers show (the latch, the order groups,
 * the trading lock and the production-orders setting; each marker keeps its own follower) with the core's state, and hands the stops to
 * one-click on every change, which disarms on any stop and never arms. A state not known yet, or a bridge without it, is that stop, and so
 * is production orders outside production. When the window goes, every stop is set again.
 */
function useOneClickStopsWatch(bridge: Bridge, coreState: CoreState | null): void {
  const { state: killSwitch } = useKillSwitch(usableKillSwitch(bridge.killSwitch));
  const [orderGroups, setOrderGroups] = useState<OrderGroupStatus | null>(null);
  const [tradingLock, setTradingLock] = useState<TradingLockState | null>(null);
  const [productionOrders, setProductionOrders] = useState<ProductionOrdersState | null>(null);
  const groupsApi = usableOrderGroups(bridge.orderGroups);
  const lockApi = usableTradingLock(bridge.tradingLock);
  const productionApi = usableProductionOrders(bridge.productionOrders);
  const production = bridge.core.environment === 'production';
  useEffect(() => {
    if (!groupsApi) return undefined;
    const f = followOrderGroups(groupsApi, setOrderGroups, onWindowFocus);
    return () => f.stop();
  }, [groupsApi]);
  useEffect(() => {
    if (!lockApi) return undefined;
    const f = followTradingLock(lockApi, setTradingLock, onWindowFocus);
    return () => f.stop();
  }, [lockApi]);
  useEffect(() => {
    if (!production || !productionApi) return undefined;
    const f = followProductionOrders(productionApi, setProductionOrders, onWindowFocus);
    return () => f.stop();
  }, [productionApi, production]);
  useEffect(() => {
    setOneClickBlocks(oneClickStopsFromStatus({ killSwitch, orderGroups, tradingLock, productionOrders: production ? productionOrders : null, coreState }));
  }, [killSwitch, orderGroups, tradingLock, productionOrders, production, coreState]);
  useEffect(() => () => setOneClickBlocks(oneClickStops({ latched: null, tripped: null, locked: null, productionOn: null, coreReady: null })), []);
}

/** How long the page waits for the workspace's last save before it lets the quit go on. */
const QUIT_FLUSH_MS = 1000;

export function App() {
  // Read once: the preload fixes the bridge (and so the environment) for the window's life.
  const [bridge] = useState(() => readBridge(window as unknown as { improvedbroccoli?: unknown }));
  if (!bridge) {
    return (
      <div style={{ padding: 24 }}>
        <p style={{ fontSize: 18 }}>improvedbroccoli couldn't start its window properly.</p>
      </div>
    );
  }
  return <Window bridge={bridge} />;
}

function Window({ bridge }: { bridge: Bridge }) {
  const { core, quit, keys } = bridge;
  useZoom();
  const [keyStatus, setKeyStatus, recheckKeys, latestKeyStatus] = useKeyStatus(keys);
  const [coreState, setCoreState] = useState<CoreState | null>(null);
  // The data port is picked up and replaced by src/channel.ts (with src/data-port.ts) from the moment the page's script loads.
  const channel = useSyncExternalStore(subscribeChannel, channelSnapshot, channelSnapshot);
  const feed = useSyncExternalStore(subscribeChannel, feedSnapshot, feedSnapshot);

  // The core's state: follow every change, and read it once now. A change that arrives before the read answers wins.
  useEffect(() => {
    let changed = false;
    let live = true;
    const off = core.onState((s) => {
      changed = true;
      if (live) setCoreState(s);
    });
    core.state().then(
      (s) => {
        if (live && !changed) setCoreState(s);
      },
      () => {
        // main didn't answer: stay on "asking" rather than invent a state.
      },
    );
    return () => {
      live = false;
      off();
    };
  }, [core]);

  // When main says a quit is coming, the page sends the workspace's pending save at once and answers when it has settled, or after a
  // second (main waits for this at most its cap).
  useEffect(
    () =>
      quit?.onPending(() => {
        let answered = false;
        const answer = (): void => {
          if (answered) return;
          answered = true;
          quit.flushed();
        };
        const timer = setTimeout(answer, QUIT_FLUSH_MS);
        flushWorkspace().then(
          () => {
            clearTimeout(timer);
            answer();
          },
          () => {
            clearTimeout(timer);
            answer();
          },
        );
      }),
    [quit],
  );

  useOneClickStopsWatch(bridge, coreState);

  const capability = capabilityLabel(keyStatus, core.environment);
  const simulated = simulatedBand(core.synthetic, keyStatus);

  return (
    <div style={page}>
      {/* The status line, one thin row drawn at the bottom (Kenning's decision 50), first in the page's order: the live feed at the far left, the other markers after it, and the
          KILL SWITCH button at the far right (KillSwitch places it). The lock, production orders and caps chips are buttons that set them (Kenning's decision 55). What the keys can do and whether live data is coming are never out
          of sight. improvedbroccoli talks only to production, so no environment marker shows; a simulated run says so. */}
      <footer data-improvedbroccoli-status="" style={STATUS_LINE}>
        <FeedBand feed={feed} coreState={coreState} />
        <KillSwitch api={bridge.killSwitch} />
        <TradingLockMarker api={bridge.tradingLock} synthetic={core.synthetic} />
        <ProductionOrdersMarker environment={core.environment} api={bridge.productionOrders} synthetic={core.synthetic} />
        <CapsLiftedMarker api={bridge.capsLift} killSwitchApi={bridge.killSwitch} synthetic={core.synthetic} />
        <PauseMarker api={bridge.pause} />
        <OrderGroupsMarker api={bridge.orderGroups} />
        {/* The keys chip names itself (KEYS: TRADING), so its word is never read as the trading lock's (the owner's choice, 2026-11-24). */}
        <div role="status" aria-label={`Keys: ${capability.text}`} style={bandStyle(CAPABILITY_STYLE[capability.tone])}>
          {capability.text.startsWith('KEY') ? capability.text : `KEYS: ${capability.text}`}
        </div>
        {/* ONE-CLICK beside the keys chip's TRADING while one-click is armed (docs/stopping.md); a click disarms. */}
        <OneClickMarker />
        {simulated ? (
          <div role="status" aria-label={simulated} style={bandStyle(SIMULATED_STYLE)}>
            {simulated}
          </div>
        ) : null}
      </footer>
      <main style={{ order: 1, flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <PageShell
          feedLive={feed?.state === 'live'}
          account={{ keys, keyStatus, latestKeyStatus, onKeyStatus: setKeyStatus, onRecheckKeys: recheckKeys, coreState, channel, environment: core.environment }}
        />
      </main>
    </div>
  );
}

/** The live feed's chip, first in the status line (docs/stopping.md, "The status markers"; Kenning's decision 50). */
export function FeedBand({ feed, coreState }: { feed: FeedInfo | null; coreState: CoreState | null }) {
  const m = feedMarker(feed, coreState);
  const label = `Live feed: ${m.text}${m.reason ? `, ${m.reason}` : ''}${m.hint ? `, ${m.hint}` : ''}`;
  // aria-live is off: the band follows the feed and can change often, and a screen reader would otherwise speak every change. The label is there to be read on demand. The other bands keep the default.
  return (
    <div role="status" aria-live="off" aria-label={label} title={m.detail} style={bandStyle(FEED_STYLE[m.tone])}>
      {m.text}
      {/* The separator is real text, so a copy of the band or a reader without the label reads "NO LIVE FEED · no read key", not "FEEDno". */}
      {m.reason ? <span style={{ fontWeight: 400, letterSpacing: 0, fontSize: 11 }}>{`· ${m.reason}`}</span> : null}
      {m.hint ? <span style={{ fontWeight: 400, letterSpacing: 0, fontSize: 11 }}>{`· ${m.hint}`}</span> : null}
    </div>
  );
}
