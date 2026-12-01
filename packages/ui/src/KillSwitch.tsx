import { useState, type CSSProperties } from 'react';
import type { KillSwitchState } from '@improvedbroccoli/protocol';
import { doneNote, hotkeyNote, killSwitchChip, pressText, usableKillSwitch, type KillSwitchTone } from './kill-switch-model';
import { FAR_RIGHT, chipStyle } from './status-chip';
import { disarmOneClick } from './ticket/one-click';
import { useKillSwitch } from './use-kill-switch';

const CHIP_STYLE: Record<KillSwitchTone, { background: string; color: string; border: string }> = {
  stopping: { background: '#7a1f1f', color: '#ffe0e0', border: '#ff4d4d' },
  unknown: { background: '#4d4220', color: '#ffe9a8', border: '#e8c766' },
};

function chipLook(tone: KillSwitchTone): CSSProperties {
  return chipStyle(CHIP_STYLE[tone]);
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

/**
 * The kill switch in the status line at the bottom of the window (Kenning's decision 50; decision 43, 67a): the STOPPING chip while a
 * press runs (its tooltip says what the press waits for) among the other markers, and the KILL SWITCH button at the line's far right,
 * where it never moves, with its notes beside it: what the last press did once it has ended, and an amber warning when main couldn't
 * register the hotkey. The button only asks main to press; main runs the press. A bridge with no usable kill switch shows the button
 * and KILL SWITCH STATUS UNKNOWN: a press then says main can't be reached. It renders as two items of the line, so the line can place
 * them apart. The words are the model's (`kill-switch-model.ts`).
 */
export function KillSwitch({ api: candidate }: { api: unknown }) {
  const api = usableKillSwitch(candidate);
  const { state, refresh } = useKillSwitch(api);
  const [pressNote, setPressNote] = useState('');
  const chip = killSwitchChip(state);
  const done = doneNote(state);

  const onPress = () => {
    // One-click goes off at the press, before anything else and before main confirms it (fluffyfiesta's decision 29 point 2).
    disarmOneClick();
    setPressNote('');
    if (!api) {
      setPressNote(pressText(false));
      return;
    }
    call(() => api.press()).then(
      (accepted) => setPressNote(pressText(accepted === true, state)),
      () => setPressNote(pressText(false, state)),
    ).finally(() => void refresh());
  };

  return (
    <>
      {chip ? (
        <div role="status" aria-label={`Kill switch: ${chip.text}`} title={chip.title} style={chipLook(chip.tone)}>
          <span>{chip.text}</span>
        </div>
      ) : null}
      <div data-improvedbroccoli-kill-switch="" style={FAR_RIGHT}>
        <span aria-live="polite" style={{ fontSize: 12 }}>
          {done}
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
