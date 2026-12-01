import { useEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import type { CapsLiftApi, CapsLiftState, KillSwitchState } from '@improvedbroccoli/protocol';
import { followMain, type FocusSubscription, type MainFollower } from './follow-main';
import { clockUntilText } from './ticket/ticket-model';
import { ConfirmDialog } from './controls/Dialog';
import { usableKillSwitch } from './kill-switch-model';
import { CHIP_NOTE, chipButtonStyle, chipLabel, settled, useChipNote } from './status-chip';
import { useKillSwitch } from './use-kill-switch';
import { onWindowFocus } from './window-focus';

/**
 * The caps' widget (KaDesk's decision 59 points 5 to 7; Kenning's decision 55): a chip in the status line beside the trading lock's widget, always shown. It reads "CAPS"
 * while the caps hold and "CAPS LIFTED until HH:MM" (the PC's local time, with " tomorrow" when the end is on a later date) while main says they are lifted.
 * A click on CAPS opens the page's confirmation (the retired native box's words) and its Lift the caps button lifts them for 24 hours, enabled only while the caps
 * are known to hold and no press of the kill switch is known to be under way (decisions 41 and 43); a click on CAPS LIFTED restores them at once. Main
 * holds the lift, tells the core, and ends it (24 hours, a restore, a press of the kill switch, or a quit). It shows a lift only when its end is a time after now, so it never suggests the caps are off when they
 * are not; a state not known yet, a null, an absent bridge or a malformed answer show CAPS with no click.
 */
export interface CapsLiftedMarkerInfo {
  text: string;
  /** The time the lift ends, "HH:MM", with " tomorrow" when that is on a later local date than today's. */
  until: string;
}

/** The marker for a state at `nowMs`: null (the caps hold) unless the lift ends at a time after now. */
export function capsLiftedMarker(state: CapsLiftState | null, nowMs: number = Date.now()): CapsLiftedMarkerInfo | null {
  if (typeof state !== 'object' || state === null) return null;
  const ends: unknown = state.liftedUntil;
  if (typeof ends !== 'number' || !Number.isSafeInteger(ends) || ends <= nowMs) return null;
  const until = clockUntilText(ends, nowMs);
  if (until === null) return null;
  return { text: `CAPS LIFTED until ${until}`, until };
}

/** The lift's api from the bridge if it has both functions, else undefined: the page then shows nothing. */
export function usableCapsLift(candidate: unknown): CapsLiftApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as CapsLiftApi;
}

/** A state the page can treat as known: an object whose `liftedUntil` is a number or null. Anything else is read again (and shows nothing meanwhile). */
function isKnown(s: unknown): s is CapsLiftState {
  if (typeof s !== 'object' || s === null) return false;
  const u = (s as { liftedUntil?: unknown }).liftedUntil;
  return u === null || typeof u === 'number';
}

const RETRY_FIRST_MS = 1000;
const RETRY_CAP_MS = 30000;
/** The longest a timer can wait (a larger delay fires at once). */
const MAX_TIMER_MS = 2_147_483_647;

/** Follows the lift from main as the other markers follow theirs (through `followMain`): read on start, on change and on every focus. */
export function followCapsLift(api: Pick<CapsLiftApi, 'state' | 'onState'>, apply: (state: CapsLiftState) => void, subscribeFocus?: FocusSubscription): MainFollower {
  return followMain<CapsLiftState>(api, apply, { isKnown, accepts: isKnown, firstMs: RETRY_FIRST_MS, capMs: RETRY_CAP_MS }, subscribeFocus);
}

const LIFTED_STYLE = { background: '#e65100', color: '#ffffff', border: '#ffcc80' };
const HELD_STYLE = { background: '#2a3340', color: '#cfd8e6', border: '#5f7391' };

/** The chip itself (marker in, markup out), a button: CAPS (a click asks to lift) or CAPS LIFTED until ... (a click restores). `action` is null when a click can't act. */
export function CapsLiftedBand({ marker, action = null, onClick, buttonRef }: { marker: CapsLiftedMarkerInfo | null; action?: string | null; onClick?: () => void; buttonRef?: Ref<HTMLButtonElement> }) {
  const label = chipLabel(marker ? `Caps lifted until ${marker.until}` : 'Caps: holding', action);
  const style: CSSProperties = chipButtonStyle(marker ? LIFTED_STYLE : HELD_STYLE, marker !== null, action === null);
  return (
    <button ref={buttonRef} type="button" disabled={action === null} onClick={onClick} aria-label={label} title={label} style={style}>
      <span>{marker ? marker.text : 'CAPS'}</span>
    </button>
  );
}

/** The lift's confirmation, after its environment line: what lifts, what still holds, how it ends. */
export const LIFT_DETAIL: readonly string[] = [
  "What lifts: the day's cost cap, one order's size cap (raised from 1 to 100 contracts), one market's and one event's contracts caps, the open orders cap, and the order group's limit on Kalshi's side (from 3 to 100 contracts in 15 seconds).",
  'What still holds: never-flip, the slippage limit on takes and Closes, the kill switch and the error alarm.',
  'How it ends: after 24 hours, when improvedbroccoli quits, when you click the CAPS chip to restore them, or at a press of the kill switch. It is never saved: the next run starts with the caps on.',
  'Restoring the caps right after fills of more than 3 contracts within 15 seconds trips the order group, which cancels its orders and runs the kill switch’s press.',
];

/**
 * What a click on the chip does, or null when it can't act: no usable bridge or a state not known yet is null; a lift showing is restored;
 * the caps known to hold are offered a lift only while the kill switch is known not stopping (`stopping` exactly false: a press under way,
 * a state not known yet, or a malformed one offers nothing, so a lift is never asked for during a press).
 */
export function capsLiftAction(s: { usable: boolean; state: CapsLiftState | null; marker: CapsLiftedMarkerInfo | null; killSwitch: KillSwitchState | null }): string | null {
  if (!s.usable || typeof s.state !== 'object' || s.state === null) return null;
  if (s.marker !== null) return 'restore the caps';
  const ks: unknown = s.killSwitch;
  const notStopping = typeof ks === 'object' && ks !== null && (ks as { stopping?: unknown }).stopping === false;
  return s.state.liftedUntil === null && notStopping ? 'lift the caps for 24 hours' : null;
}

/** Main's answer to a lift that wasn't `lifted`, for the chip's note. */
export const LIFT_REFUSED_NOTE = "The caps can't be lifted now (a press of the kill switch is under way, or improvedbroccoli is quitting).";

/** The widget's clicks and confirmation (a component of its own, so the marker's own hooks stay the following of main). */
function CapsWidget({ api, state, marker, killSwitchApi, synthetic }: { api: CapsLiftApi | undefined; state: CapsLiftState | null; marker: CapsLiftedMarkerInfo | null; killSwitchApi: unknown; synthetic: boolean }) {
  const killSwitch = useKillSwitch(usableKillSwitch(killSwitchApi)).state;
  const [asking, setAsking] = useState(false);
  // The note goes when its cause does: the lift's state, or the press it may have been refused for (review, 2026-11-24).
  const [note, setNote] = useChipNote(`${marker !== null}/${killSwitch?.stopping}`);
  const button = useRef<HTMLButtonElement>(null);
  const action = capsLiftAction({ usable: api !== undefined, state, marker, killSwitch });
  const onClick = () => {
    setNote('');
    if (!api || action === null) return;
    if (marker === null) setAsking(true);
    else void settled(() => api.restore()).then((ok) => ok !== true && setNote("The caps could not be restored: main didn't take the request."));
  };
  const confirm = () => {
    setAsking(false);
    if (!api) return;
    void settled(() => api.lift()).then((a) => a !== 'lifted' && setNote(LIFT_REFUSED_NOTE));
  };
  return (
    <>
      <CapsLiftedBand marker={marker} action={action} onClick={onClick} buttonRef={button} />
      {note ? (
        <span role="alert" style={CHIP_NOTE}>
          {note}
        </span>
      ) : null}
      {asking ? (
        <ConfirmDialog
          title="Lift the caps for 24 hours?"
          message={[synthetic ? 'Environment: SIMULATED PRODUCTION (no real order goes to Kalshi).' : "Environment: PRODUCTION (Kalshi's production, real money).", ...LIFT_DETAIL].join(' ')}
          confirmLabel="Lift the caps"
          danger
          onConfirm={confirm}
          onCancel={() => setAsking(false)}
          finalFocus={() => button.current}
        />
      ) : null}
    </>
  );
}

/**
 * The widget. It reads CAPS until main says the caps are lifted, and goes back to it when the lift's end passes even if main's word
 * that it ended has not arrived yet. `killSwitchApi` is the bridge's kill switch: a lift is offered only while it is known not stopping.
 */
export function CapsLiftedMarker({ api: candidate, killSwitchApi, synthetic = false }: { api: unknown; killSwitchApi?: unknown; synthetic?: boolean }) {
  const api = usableCapsLift(candidate);
  const [state, setState] = useState<CapsLiftState | null>(null);
  // Bumped when the lift's end passes and at each local midnight (when "tomorrow" stops being true), so the band is worked out again.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!api) return undefined;
    const f = followCapsLift(api, setState, onWindowFocus);
    return () => f.stop();
  }, [api]);
  const ends = api && state !== null && typeof state.liftedUntil === 'number' ? state.liftedUntil : null;
  useEffect(() => {
    if (ends === null) return undefined;
    const wait = ends - Date.now();
    if (wait <= 0) return undefined;
    const t = setTimeout(() => setTick((n) => n + 1), Math.min(wait + 50, MAX_TIMER_MS));
    return () => clearTimeout(t);
  }, [ends]);
  // While a lift is showing, the band's "tomorrow" is worked out again at the next local midnight (re-armed after each tick).
  useEffect(() => {
    if (ends === null || ends <= Date.now()) return undefined;
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    const t = setTimeout(() => setTick((n) => n + 1), Math.min(Math.max(midnight - now.getTime(), 0) + 50, MAX_TIMER_MS));
    return () => clearTimeout(t);
  }, [ends, tick]);
  const marker = capsLiftedMarker(api ? state : null);
  return <CapsWidget api={api} state={api ? state : null} marker={marker} killSwitchApi={killSwitchApi} synthetic={synthetic} />;
}
