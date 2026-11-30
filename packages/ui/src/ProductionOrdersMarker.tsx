import { useEffect, useRef, useState, type Ref } from 'react';
import { type Environment, type ProductionOrdersApi, type ProductionOrdersState } from '@improvedbroccoli/protocol';
import { followMain, type FocusSubscription, type MainFollower } from './follow-main';
import { ConfirmDialog } from './controls/Dialog';
import { CHIP_NOTE, chipButtonStyle, chipLabel, settled, useChipNote } from './status-chip';
import { onWindowFocus } from './window-focus';

/** The marker's look: red and bold while production orders are on, quiet grey while they are off (a button: a click turns it off at once, or on after a confirmation). */
export type ProductionOrdersTone = 'on' | 'off';

export interface ProductionOrdersMarkerInfo {
  text: 'PRODUCTION ORDERS ON' | 'PRODUCTION ORDERS ON (SIMULATED)' | 'PRODUCTION ORDERS OFF';
  tone: ProductionOrdersTone;
}

/**
 * The production-orders marker's words (KaDesk's decisions 21 point 6 and 51 point 4). It fails closed: it says ON only when the state is an
 * object whose `on` is exactly true. Anything else (a state not known yet, a null, an object whose `on` is missing, false or not a boolean)
 * says OFF. No marker may suggest production can trade when it can't.
 * In a simulated run the ON look stays (red) and the text adds (SIMULATED): no real order goes there, and the owner must not read it as real.
 */
export function productionOrdersMarker(
  state: ProductionOrdersState | null,
  synthetic: boolean = false,
): ProductionOrdersMarkerInfo {
  const on = typeof state === 'object' && state !== null && (state.on as unknown) === true;
  if (!on) return { text: 'PRODUCTION ORDERS OFF', tone: 'off' };
  return { text: (synthetic as unknown) === true ? 'PRODUCTION ORDERS ON (SIMULATED)' : 'PRODUCTION ORDERS ON', tone: 'on' };
}

/** The setting's api from the bridge if it has both functions, else undefined: the page then shows PRODUCTION ORDERS OFF. */
export function usableProductionOrders(candidate: unknown): ProductionOrdersApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as ProductionOrdersApi;
}

/** A state the page can treat as known: an object whose `on` is a boolean. Anything else is read again (and shows OFF meanwhile). */
function isKnown(s: unknown): s is ProductionOrdersState {
  return typeof s === 'object' && s !== null && typeof (s as { on?: unknown }).on === 'boolean';
}

const RETRY_FIRST_MS = 1000;
const RETRY_CAP_MS = 30000;

/** Follows the setting from main as the other markers follow theirs (through `followMain`): read on start, on change and on every focus. */
export function followProductionOrders(api: Pick<ProductionOrdersApi, 'state' | 'onState'>, apply: (state: ProductionOrdersState) => void, subscribeFocus?: FocusSubscription): MainFollower {
  return followMain<ProductionOrdersState>(api, apply, { isKnown, accepts: isKnown, firstMs: RETRY_FIRST_MS, capMs: RETRY_CAP_MS }, subscribeFocus);
}

const BAND_STYLE: Record<ProductionOrdersTone, { background: string; color: string; border: string }> = {
  on: { background: '#b71c1c', color: '#ffffff', border: '#ff8a80' },
  off: { background: '#3a3a3a', color: '#d8d8d8', border: '#777777' },
};

/** The chip itself (marker in, markup out), a button: a click on ON turns it off, a click on OFF asks to turn it on. `canAct` is false when a click can't do either now. */
export function ProductionOrdersBand({ marker, onClick, canAct = false, buttonRef }: { marker: ProductionOrdersMarkerInfo; onClick?: () => void; canAct?: boolean; buttonRef?: Ref<HTMLButtonElement> }) {
  const on = marker.tone === 'on';
  const state = `Production orders: ${on ? 'ON' : 'OFF'}${marker.text === 'PRODUCTION ORDERS ON (SIMULATED)' ? ' (SIMULATED)' : ''}`;
  const label = chipLabel(state, canAct ? (on ? 'turn production orders off' : 'turn production orders on') : null);
  return (
    <button ref={buttonRef} type="button" disabled={!canAct} onClick={onClick} aria-label={label} title={label} style={chipButtonStyle(BAND_STYLE[marker.tone], on, !canAct)}>
      <span>{marker.text}</span>
    </button>
  );
}

/** Why a turn-on that didn't end ON left the setting off, in plain words. */
function stayedOff(answer: Awaited<ReturnType<ProductionOrdersApi['turnOn']>>): string {
  if (answer === 'not-saved') return "Production orders stay off: the setting couldn't be saved.";
  if (answer === 'busy') return 'Production orders stay off: another turn-on is under way.';
  return "Production orders stay off: they can't be turned on now.";
}

/**
 * The production-orders widget (KaDesk's decision 21 point 6, KaDesk's decision 51 point 4; Kenning's decision 55), a chip in the status line beside the trading lock's: in production only: an environment
 * that isn't production shows nothing. It shows PRODUCTION ORDERS ON (red) only while main says the owner's setting is on; otherwise
 * PRODUCTION ORDERS OFF, also while the state is unknown and when the bridge has no usable setting. A click on ON turns the setting off at
 * once; a click on OFF opens the page's confirmation (the retired native box's words), enabled only while the state is known off and not
 * saving, and its Turn production orders on button turns it on. An answer other than on says in a short note why it stays off.
 */
export function ProductionOrdersMarker({
  environment,
  api: candidate,
  synthetic = false,
}: {
  environment: Environment;
  api: unknown;
  /** A simulated run: the ON look stays, with SIMULATED in its text. */
  synthetic?: boolean;
}) {
  const api = usableProductionOrders(candidate);
  const [state, setState] = useState<ProductionOrdersState | null>(null);
  const [asking, setAsking] = useState(false);
  // The note goes when its cause does: on or off, and a save under way (review, 2026-11-24).
  const [note, setNote] = useChipNote(`${state?.on}/${state?.saving}`);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (environment !== 'production' || !api) return undefined;
    const f = followProductionOrders(api, setState, onWindowFocus);
    return () => f.stop();
  }, [api, environment]);
  if (environment !== 'production') return null;
  const marker = productionOrdersMarker(api ? state : null, synthetic);
  const known = api !== undefined && state !== null;
  const canAct = known && (marker.tone === 'on' || state.saving !== true);
  const onClick = () => {
    setNote('');
    if (!api) return;
    if (marker.tone === 'on') {
      void settled(() => api.turnOff()).then((a) => {
        if (a === 'not-saved') setNote('Production orders are off, but the setting is not saved yet: improvedbroccoli keeps trying.', 'false');
        else if (a !== 'off') setNote("Production orders could not be turned off: main didn't take the request.");
      });
    } else setAsking(true);
  };
  const confirm = () => {
    setAsking(false);
    if (!api) return;
    void settled(() => api.turnOn()).then((a) => a !== 'on' && setNote(stayedOff(a)));
  };
  return (
    <>
      <ProductionOrdersBand marker={marker} onClick={onClick} canAct={canAct} buttonRef={button} />
      {note ? (
        <span role="alert" style={CHIP_NOTE}>
          {note}
        </span>
      ) : null}
      {asking ? (
        <ConfirmDialog
          title={synthetic ? 'Turn SIMULATED production orders on?' : 'Turn production orders on?'}
          message={
            synthetic
              ? "This is a SIMULATED run: no real order goes to Kalshi's production. improvedbroccoli will place orders only on the simulated Kalshi. You can turn them off again from the status line."
              : "improvedbroccoli will then place real orders on your PRODUCTION account (Kalshi's production, real money), within the caps. Turn them on only when you mean improvedbroccoli to trade for real. You can turn them off again from the status line."
          }
          confirmLabel="Turn production orders on"
          danger
          onConfirm={confirm}
          onCancel={() => setAsking(false)}
          finalFocus={() => button.current}
        />
      ) : null}
    </>
  );
}
