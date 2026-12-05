/**
 * The side panel's Detections section (decision 55; docs/plan.md, "The detection phase, in detail", step 3), the page's own on every tab:
 *
 * - **This chart's detectors** (on an event or perp tab): the catalog family by family, each detector with its three switches, kept with
 *   the tab (170b): **Auto** (each hit announced as its bar closes, while the tab is open, in view or not: 169a), **Alert** (the
 *   announcement interrupts with a sound and a taskbar flash, 173a; only with Auto) and **Show** (every hit in the chart's bars marked:
 *   the manual mode). The Account tab has no chart, and no detectors here.
 * - **Announced:** the hits announced on every open tab, newest first: the bar's time, the instrument and interval, and the pattern in its
 *   direction's colour; a click brings the tab forward and scrolls its chart to the bar.
 */
import { DETECTORS, type DetectorDef } from '@improvedbroccoli/detect';
import type { WorkspaceDetector } from '@improvedbroccoli/protocol';
import { Button } from '../controls';
import { intervalLabel } from '../chart/candle-model';
import { setSwitch, switchesOf, type SwitchName } from '../chart/detection-model';
import { useTimeZone } from '../settings';
import { formatClock } from '../time-format';
import type { Announced } from './detections-store';
import s from './DetectionsSection.module.css';

export interface DetectionsSectionProps {
  /** The tab in view's detectors' switches, or null where it has no chart (the Account tab). */
  detectors: readonly WorkspaceDetector[] | null;
  onDetectors(next: readonly WorkspaceDetector[]): void;
  announced: readonly Announced[];
  onGoTo(hit: Announced): void;
  /** The detectors another tab of the instrument at the same interval announces (decision 60, 199a): each hit would come twice, so their rows say so. */
  alsoOn: ReadonlySet<string>;
}

const FAMILIES = [...new Set(DETECTORS.map((d) => d.family))];

const SWITCHES: { name: SwitchName; label: string; title: string }[] = [
  { name: 'on', label: 'Auto', title: 'Announce each hit as its bar closes, in view or not' },
  { name: 'interrupt', label: 'Alert', title: 'The announcement interrupts: a sound and a taskbar flash (with Auto)' },
  { name: 'shown', label: 'Show', title: 'Mark every hit on the chart' },
];

export function DetectionsSection({ detectors, onDetectors, announced, onGoTo, alsoOn }: DetectionsSectionProps) {
  const zone = useTimeZone();
  return (
    <div className={s.section} data-testid="panel-detections">
      {detectors !== null && (
        <div className={s.detectors} role="group" aria-label="This chart's detectors">
          {FAMILIES.map((family) => (
            <div key={family}>
              <div className={s.family}>{family}</div>
              {DETECTORS.filter((d) => d.family === family).map((d) => (
                <DetectorRow key={d.kind} d={d} list={detectors} onChange={onDetectors} twinned={alsoOn.has(d.kind)} />
              ))}
            </div>
          ))}
        </div>
      )}
      <div className={s.family}>Announced</div>
      {announced.length === 0 ? (
        <p className={s.quiet}>None yet.</p>
      ) : (
        <ul className={s.hits} aria-label="Announced hits">
          {announced.map((a) => (
            <li key={a.id}>
              <button type="button" className={s.hit} title="Go to its bar" data-testid={`announced-${a.id}`} onClick={() => onGoTo(a)}>
                <span className={s.time}>{formatClock(a.time * 1000, zone).slice(0, 5)}</span>
                <span className={s.where}>
                  {a.ticker} {intervalLabel(a.interval)}
                </span>
                <span className={a.direction === 'bullish' ? s.up : a.direction === 'bearish' ? s.down : s.neutral}>{a.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DetectorRow({ d, list, onChange, twinned }: { d: DetectorDef; list: readonly WorkspaceDetector[]; onChange(next: readonly WorkspaceDetector[]): void; twinned: boolean }) {
  const on = switchesOf(list, d.kind);
  return (
    <div className={s.row} data-testid={`detector-${d.kind}`}>
      <span className={s.name} title={d.patterns.map((p) => p.name).join(', ')}>
        {d.name}
        {twinned ? (
          <span className={s.quiet} data-testid={`detector-${d.kind}-twin`} title="Another tab of this market at this interval has it on Auto: each tab announces its own, so each hit would come twice">
            {' '}
            · on in another tab
          </span>
        ) : null}
      </span>
      {SWITCHES.map((sw) => (
        <Button
          key={sw.name}
          variant="chip"
          small
          pressed={on[sw.name]}
          disabled={sw.name === 'interrupt' && !on.on && !on.interrupt}
          title={sw.title}
          aria-label={`${sw.label}: ${d.name}`}
          data-testid={`detector-${d.kind}-${sw.name}`}
          onClick={() => onChange(setSwitch(list, d.kind, sw.name, !on[sw.name]))}
        >
          {sw.label}
        </Button>
      ))}
    </div>
  );
}
