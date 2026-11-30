import { useState, type CSSProperties } from 'react';
import type { KillSwitchState, RearmOutcome } from '@improvedbroccoli/protocol';
import { hotkeyNote, latchBand, pressText, rearmNote, stateKey, usableKillSwitch, type LatchTone } from './kill-switch-model';
import { CHIP_BUTTON, FAR_RIGHT, chipStyle } from './status-chip';
import { disarmOneClick } from './ticket/one-click';
import { useKillSwitch } from './use-kill-switch';

const BAND_STYLE: Record<LatchTone, { background: string; color: string; border: string }> = {
  latched: { background: '#7a1f1f', color: '#ffe0e0', border: '#ff4d4d' },
  unknown: { background: '#4d4220', color: '#ffe9a8', border: '#e8c766' },
};

function bandStyle(tone: LatchTone): CSSProperties {
  return chipStyle(BAND_STYLE[tone]);
}

/** Calls a bridge function so that a synchronous throw is a rejection like any other failure. */
function call<T>(f: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(f());
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error('threw'));
  }
}

/** The amber line that warns when main couldn't register the hotkey: nothing for any other hotkey status (see `hotkeyNote`). */
export function HotkeyNote({ state }: { state: KillSwitchState | null }) {
  const text = hotkeyNote(state);
  return text ? (
    <span role="alert" style={{ fontSize: 12, color: '#e8c766' }}>
      {text}
    </span>
  ) : null;
}

/** A re-arm's outcome, with the state's key when it was noted: a change of that key (latched, trigger pending, re-arm open) clears the note. */
interface Note {
  outcome: RearmOutcome | null;
  key: string;
}

/**
 * The kill switch in the status line at the bottom of the window (Kenning's decision 50): the LATCHED chip (with Re-arm while latched) among the
 * other markers, and the KILL SWITCH button at the line's far right, where it never moves, with its notes beside it. An amber note
 * beside the button warns when main couldn't register the hotkey. The button only asks main to latch; main handles the rest, and the
 * re-arm's confirmation is main's native dialog (docs/stopping.md). A bridge with no usable kill switch shows the button and LATCH STATUS
 * UNKNOWN: a press then says main can't be reached. It renders as two items of the line, so the line can place them apart.
 */
export function KillSwitch({ api: candidate }: { api: unknown }) {
  const api = usableKillSwitch(candidate);
  const { state, refresh } = useKillSwitch(api);
  const [pressNote, setPressNote] = useState('');
  const [note, setNote] = useState<Note | null>(null);
  const [asking, setAsking] = useState(false);
  const band = latchBand(state);
  const key = stateKey(state);
  // A note belongs to the state it was made in: once latched, trigger pending or re-arm open changes, it is gone.
  const rearmShown = note && note.key === key ? rearmNote(note.outcome, state) : '';

  const onPress = () => {
    // One-click goes off at the press, before anything else and before main confirms the latch (fluffyfiesta's decision 29 point 2).
    disarmOneClick();
    setPressNote('');
    setNote(null);
    if (!api) {
      setPressNote(pressText(false));
      return;
    }
    call(() => api.press()).then(
      (accepted) => setPressNote(pressText(accepted === true, state)),
      () => setPressNote(pressText(false, state)),
    ).finally(() => void refresh());
  };
  const onRearm = () => {
    if (!api) return;
    setAsking(true);
    setNote(null);
    const settle = (outcome: RearmOutcome | null) => {
      // Read the state again first, so the note is tied to the state it was made in.
      void refresh().then((latest) => {
        setNote({ outcome, key: stateKey(latest) });
        setAsking(false);
      });
    };
    call(() => api.rearm()).then(settle, () => settle(null));
  };

  return (
    <>
      {band ? (
        <div role="status" aria-label={`Kill switch: ${band.text}`} style={bandStyle(band.tone)}>
          <span>{band.text}</span>
          {state?.latched === true ? (
            <button type="button" disabled={asking || state.rearming === true} onClick={onRearm} style={CHIP_BUTTON}>
              Re-arm…
            </button>
          ) : null}
        </div>
      ) : null}
      <div data-improvedbroccoli-kill-switch="" style={FAR_RIGHT}>
        <span aria-live="polite" style={{ fontSize: 12 }}>
          {rearmShown}
        </span>
        <HotkeyNote state={state} />
        {pressNote ? (
          <span role="alert" style={{ fontSize: 12, color: '#ffb0b0' }}>
            {pressNote}
          </span>
        ) : null}
        <button type="button" onClick={onPress} style={{ padding: '1px 12px', fontSize: 12, lineHeight: '18px', fontWeight: 800, letterSpacing: 1, background: '#b32020', color: '#ffffff', border: '1px solid #ff6b6b', borderRadius: 3, cursor: 'pointer' }}>
          KILL SWITCH
        </button>
      </div>
    </>
  );
}
