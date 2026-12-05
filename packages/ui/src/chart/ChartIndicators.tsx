/**
 * A chart's indicators (decision 55, 170b; docs/plan.md, "The detection phase, in detail", step 1): the hook the event chart and the perp
 * chart share. It puts an `IndicatorLayer` on the chart when the chart is built, draws the tab's indicators over the chart's points at
 * each update, and keeps the legend: a line per indicator with its name, its values at the crosshair's bar (the last bar without one) and,
 * under the pointer or the focus, its buttons to hide or show it, open its settings and remove it, as TradingView's legend has them. The
 * lines of the indicators over the price sit at the plot's top left (the chart puts `priceLegend` where its own lines are); those of an
 * indicator in a pane of its own at the top left of its pane (`paneLegends`).
 *
 * The legend has its own small store, so a crosshair move redraws the legend and not the chart.
 */
import { IconBell, IconEye, IconEyeOff, IconSettings, IconX } from '@tabler/icons-react';
import type { WorkspaceIndicator } from '@improvedbroccoli/protocol';
import type { AutoscaleInfo, IChartApi, MouseEventParams, PriceFormat, Time } from 'lightweight-charts';
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { Icon } from '../controls/Icon';
import type { ChartPoint } from './bar-grid';
import { IndicatorLayer } from './indicator-layer';
import { legendRows, shownIndicators, type LegendRow } from './indicator-model';
import s from './ChartIndicators.module.css';

/** What the legend's buttons do: the tab changes its list, or opens the indicator's settings. */
export interface IndicatorActions {
  onHide(id: number, hidden: boolean): void;
  onSettings(id: number): void;
  onRemove(id: number): void;
}

/** The legend's buttons: the tab's, and the bell, which opens an alert on the indicator (decision 58, 186a; the chart's drawings hook). */
export interface LegendActions extends IndicatorActions {
  onAlert(id: number): void;
}

interface LegendState {
  rows: LegendRow[];
  /** Each pane's top and height in CSS px from the chart's top. */
  boxes: { top: number; height: number }[];
  series: number;
  panes: number;
}

const EMPTY: LegendState = { rows: [], boxes: [], series: 0, panes: 1 };

export interface ChartIndicators {
  /** The chart was built: the layer goes on it, with the indicators now. */
  attach(chart: IChartApi): void;
  /** The chart goes. */
  detach(): void;
  /** The chart's points changed (each update: the indicators are worked out again over all of them). */
  draw(points: readonly ChartPoint[]): void;
  /** The chart was resized: the panes moved. */
  resized(): void;
  /** The price scale's format changed: the indicators over the price take it. */
  formatChanged(): void;
  /** The legend's lines for the indicators over the price, for the chart's top left. */
  priceLegend: ReactNode;
  /** The legend's lines for each pane of its own, at its pane's top left. */
  paneLegends: ReactNode;
}

export function useChartIndicators(opts: {
  indicators: readonly WorkspaceIndicator[];
  /** The price scale's format, for the values that are prices. */
  priceFormat: () => PriceFormat;
  /** How an indicator over the price takes part in the price axis's range (the library's own when absent). */
  priceAutoscale?: (base: () => AutoscaleInfo | null) => AutoscaleInfo | null;
  /** A price as the chart writes it, for the legend. */
  priceText: (v: number) => string;
  actions: LegendActions;
}): ChartIndicators {
  const shown = useMemo(() => shownIndicators(opts.indicators), [opts.indicators]);
  const now = useRef({ shown, priceFormat: opts.priceFormat, priceText: opts.priceText, priceAutoscale: opts.priceAutoscale });
  now.current = { shown, priceFormat: opts.priceFormat, priceText: opts.priceText, priceAutoscale: opts.priceAutoscale };
  const layer = useRef<IndicatorLayer | undefined>(undefined);
  const crossTime = useRef<number | null>(null);
  const store = useRef<{ state: LegendState; listeners: Set<() => void> }>({ state: EMPTY, listeners: new Set() });

  const refresh = useCallback(() => {
    const l = layer.current;
    const st = store.current;
    const counts = l ? l.counts() : { series: 0, panes: 1 };
    st.state = l
      ? { rows: legendRows(now.current.shown, (id) => l.lines(id), crossTime.current, now.current.priceText), boxes: l.paneBoxes(), ...counts }
      : EMPTY;
    for (const f of st.listeners) f();
  }, []);

  // The panes' places settle on the library's next frame (`paneBoxes`): the legend is placed now and again a frame later.
  const refreshSoon = useCallback(() => {
    refresh();
    requestAnimationFrame(refresh);
  }, [refresh]);

  const attach = useCallback(
    (chart: IChartApi) => {
      const l = new IndicatorLayer(chart, {
        priceFormat: () => now.current.priceFormat(),
        ...(now.current.priceAutoscale ? { priceAutoscale: (base: () => AutoscaleInfo | null) => now.current.priceAutoscale!(base) } : {}),
      });
      layer.current = l;
      l.set(now.current.shown);
      chart.subscribeCrosshairMove((p: MouseEventParams<Time>) => {
        if (layer.current !== l) return;
        crossTime.current = typeof p.time === 'number' ? p.time : null;
        refresh();
      });
      refreshSoon();
    },
    [refresh, refreshSoon],
  );
  const detach = useCallback(() => {
    layer.current = undefined;
    crossTime.current = null;
    refresh();
  }, [refresh]);
  const draw = useCallback(
    (points: readonly ChartPoint[]) => {
      layer.current?.draw(points);
      refresh();
    },
    [refresh],
  );

  const formatChanged = useCallback(() => {
    layer.current?.formatChanged();
    refresh();
  }, [refresh]);

  // A changed list (added, removed, hidden, new inputs or colours) is applied and drawn at once.
  useEffect(() => {
    layer.current?.set(shown);
    refreshSoon();
  }, [shown, refreshSoon]);

  const subscribe = useCallback((f: () => void) => {
    store.current.listeners.add(f);
    return () => store.current.listeners.delete(f);
  }, []);
  const snapshot = useCallback(() => store.current.state, []);
  const actions = useRef(opts.actions);
  actions.current = opts.actions;
  const stableActions = useMemo<LegendActions>(
    () => ({ onHide: (id, h) => actions.current.onHide(id, h), onSettings: (id) => actions.current.onSettings(id), onRemove: (id) => actions.current.onRemove(id), onAlert: (id) => actions.current.onAlert(id) }),
    [],
  );

  return {
    attach,
    detach,
    draw,
    resized: refreshSoon,
    formatChanged,
    priceLegend: <PriceLegend subscribe={subscribe} snapshot={snapshot} actions={stableActions} />,
    paneLegends: <PaneLegends subscribe={subscribe} snapshot={snapshot} actions={stableActions} />,
  };
}

interface LegendProps {
  subscribe(f: () => void): () => void;
  snapshot(): LegendState;
  actions: LegendActions;
}

function PriceLegend({ subscribe, snapshot, actions }: LegendProps) {
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const rows = state.rows.filter((r) => r.pane === 0);
  // The counts are the tests' view of what the chart draws (its canvas can't be read).
  return (
    <div className={s.legend} data-testid="indicator-legend" data-series={state.series} data-panes={state.panes}>
      {rows.map((r) => (
        <Row key={r.id} row={r} actions={actions} />
      ))}
    </div>
  );
}

function PaneLegends({ subscribe, snapshot, actions }: LegendProps) {
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const panes = new Map<number, LegendRow[]>();
  for (const r of state.rows) if (r.pane > 0) panes.set(r.pane, [...(panes.get(r.pane) ?? []), r]);
  return (
    <>
      {[...panes].map(([pane, rows]) => {
        const box = state.boxes[pane];
        if (!box) return null;
        return (
          <div key={pane} className={`${s.legend} ${s.pane}`} style={{ top: box.top + 4 }} data-testid={`indicator-pane-legend-${pane}`}>
            {rows.map((r) => (
              <Row key={r.id} row={r} actions={actions} />
            ))}
          </div>
        );
      })}
    </>
  );
}

function Row({ row, actions }: { row: LegendRow; actions: LegendActions }) {
  return (
    <div className={`${s.row} ${row.hidden ? s.hidden : ''}`} data-testid={`indicator-legend-${row.id}`} data-hidden={row.hidden ? '' : undefined}>
      <span className={s.name}>{row.name}</span>
      {row.values.map((v) => (
        <span key={v.key} className={s.value} style={{ color: v.color }} data-testid={`indicator-value-${row.id}-${v.key}`}>
          {v.text}
        </span>
      ))}
      <span className={s.buttons}>
        <button type="button" className={s.button} aria-label={row.hidden ? `Show ${row.name}` : `Hide ${row.name}`} title={row.hidden ? 'Show' : 'Hide'} data-testid={`indicator-hide-${row.id}`} onClick={() => actions.onHide(row.id, !row.hidden)}>
          <Icon icon={row.hidden ? IconEyeOff : IconEye} size={14} />
        </button>
        <button type="button" className={s.button} aria-label={`Add an alert on ${row.name}`} title="Add alert" data-testid={`indicator-alert-${row.id}`} onClick={() => actions.onAlert(row.id)}>
          <Icon icon={IconBell} size={14} />
        </button>
        <button type="button" className={s.button} aria-label={`Settings of ${row.name}`} title="Settings" data-testid={`indicator-settings-${row.id}`} onClick={() => actions.onSettings(row.id)}>
          <Icon icon={IconSettings} size={14} />
        </button>
        <button type="button" className={s.button} aria-label={`Remove ${row.name}`} title="Remove" data-testid={`indicator-remove-${row.id}`} onClick={() => actions.onRemove(row.id)}>
          <Icon icon={IconX} size={14} />
        </button>
      </span>
    </div>
  );
}

