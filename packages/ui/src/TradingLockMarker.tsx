import { useEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import type { TradingLockState } from '@improvedbroccoli/protocol';
import { ConfirmDialog } from './controls/Dialog';
import { followTradingLock, lockMarker, usableTradingLock, type LockMarker, type LockTone } from './trading-lock-model';
import { CHIP_NOTE, chipButtonStyle, chipLabel, settled, useChipNote } from './status-chip';
import { onWindowFocus } from './window-focus';

const BAND_STYLE: Record<LockTone | 'trading', { background: string; color: string; border: string }> = {
  locked: { background: '#7a1f1f', color: '#ffe0e0', border: '#ff4d4d' },
  unknown: { background: '#4d4220', color: '#ffe9a8', border: '#e8c766' },
  trading: { background: '#1f3a24', color: '#d6f2da', border: '#4caf50' },
};

/**
 * The chip itself (marker in, markup out), a button: UNLOCKED while unlocked (a click locks; not TRADING, the keys chip's word: the owner's
 * choice, 2026-11-24), LOCKED while locked (a click asks to unlock),
 * LOCK STATUS UNKNOWN while the page can't tell (no click). `disabled` is for a change not saved yet.
 */
export function TradingLockBand({ marker, onClick, disabled = false, buttonRef }: { marker: LockMarker | null; onClick?: () => void; disabled?: boolean; buttonRef?: Ref<HTMLButtonElement> }) {
  const tone = marker ? marker.tone : 'trading';
  const action = tone === 'trading' ? 'lock trading' : tone === 'locked' ? 'unlock trading' : null;
  const off = disabled || action === null;
  const label = chipLabel(`Trading lock: ${marker ? marker.text : 'UNLOCKED'}`, off ? null : action);
  const style: CSSProperties = chipButtonStyle(BAND_STYLE[tone], false, off);
  return (
    <button ref={buttonRef} type="button" disabled={off} onClick={onClick} aria-label={label} title={label} style={style}>
      <span>{marker ? marker.text : 'UNLOCKED'}</span>
    </button>
  );
}

/**
 * The trading lock's widget (docs/stopping.md, "The status markers"; Kenning's decision 55), a chip in the status line after the kill switch's: TRADING
 * while unlocked, LOCKED while main holds the lock (with SAVING while the change isn't on disk), LOCK STATUS UNKNOWN while the page can't
 * tell (also for a bridge without a usable trading lock). A click on TRADING locks at once; a click on LOCKED opens the page's confirmation
 * (the retired native box's words), and its Unlock trading button unlocks. A lock or an unlock main didn't take is said in a short note.
 */
export function TradingLockMarker({ api: candidate, synthetic = false }: { api: unknown; synthetic?: boolean }) {
  const api = usableTradingLock(candidate);
  const [state, setState] = useState<TradingLockState | null>(null);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useChipNote(String(state?.locked));
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!api) return undefined;
    const f = followTradingLock(api, setState, onWindowFocus);
    return () => f.stop();
  }, [api]);
  const marker = lockMarker(api ? state : null);
  const onClick = () => {
    setNote('');
    if (!api) return;
    if (marker === null) {
      void settled(() => api.lock()).then((ok) => ok !== true && setNote("Trading is not locked: main didn't take the request."));
    } else setAsking(true);
  };
  const confirm = () => {
    setAsking(false);
    if (!api) return;
    void settled(() => api.unlock()).then((ok) => ok !== true && setNote("Trading is still locked: the unlock couldn't be saved, or improvedbroccoli is quitting."));
  };
  return (
    <>
      <TradingLockBand marker={marker} onClick={onClick} disabled={state?.saving === true} buttonRef={button} />
      {note ? (
        <span role="alert" style={CHIP_NOTE}>
          {note}
        </span>
      ) : null}
      {asking ? (
        <ConfirmDialog
          title={`Unlock trading in ${synthetic ? 'SIMULATED ' : ''}PRODUCTION?`}
          message="The trading lock stops every new order but a close: an immediate close and the Close still go. Unlock it only when you mean improvedbroccoli to place orders again."
          confirmLabel="Unlock trading"
          danger
          onConfirm={confirm}
          onCancel={() => setAsking(false)}
          finalFocus={() => button.current}
        />
      ) : null}
    </>
  );
}
