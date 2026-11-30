import type { KillSwitchApi, KillSwitchState, RearmOutcome } from '@improvedbroccoli/protocol';

/** The latch band's look: red for a latch, amber while the page can't tell (display only: main holds the latch). */
export type LatchTone = 'latched' | 'unknown';

export interface LatchBand {
  text: string;
  tone: LatchTone;
}

/**
 * The LATCHED band's words (docs/stopping.md, "The status markers"). It fails closed: only a state that says `latched === false`
 * (with no pending trigger) shows no band. A state that is not known (asked for and not yet answered, main didn't answer, or a
 * `latched` that isn't a boolean) is LATCH STATUS UNKNOWN: the page never leaves a latch unshown by guessing "not latched". A latch
 * shows LATCHED, with TRIPPED while any order group is tripped (a `tripped` of exactly true, and only with `latched === true`), TRIGGER PENDING while Kalshi hasn't confirmed main's trigger and SAVING while the latch isn't yet on disk. A
 * pending trigger shows the band (LATCHED · TRIGGER PENDING) even when `latched` says false or something else.
 */
export function latchBand(state: KillSwitchState | null): LatchBand | null {
  const s = typeof state === 'object' && state !== null ? state : null;
  if (!s) return { text: 'LATCH STATUS UNKNOWN', tone: 'unknown' };
  if (s.latched !== true && s.triggerPending !== true) {
    return s.latched === false ? null : { text: 'LATCH STATUS UNKNOWN', tone: 'unknown' };
  }
  let text = 'LATCHED';
  // TRIPPED (a tripped order group, docs/stopping.md) beside LATCHED: only for a `tripped` of exactly true on a state that says latched.
  // A trip found at start-up (Kenning's decision 62) says so: only for a `trippedWhy` of exactly 'while-closed'.
  if (s.latched === true && s.tripped === true) text += s.trippedWhy === 'while-closed' ? ' · TRIPPED WHILE CLOSED' : ' · TRIPPED';
  if (s.triggerPending === true) text += ' · TRIGGER PENDING';
  if (s.saving === true) text += ' · SAVING';
  return { text, tone: 'latched' };
}

/** The kill switch from the bridge if it has all four functions, else undefined: the page then treats main as out of reach. */
export function usableKillSwitch(candidate: unknown): KillSwitchApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState', 'press', 'rearm']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as KillSwitchApi;
}

/** The parts of a state that clear the re-arm note when they change (a different state is a different story). */
export function stateKey(state: KillSwitchState | null): string {
  if (typeof state !== 'object' || state === null) return 'unknown';
  return `${String(state.latched)}|${String(state.triggerPending)}|${String(state.rearming)}`;
}

const NOT_ACCEPTED = "Main didn't accept the request.";

/** The fixed phrase for a re-arm's outcome. A cancelled confirmation says nothing; null or a value this page doesn't know fails closed. */
export function rearmText(outcome: RearmOutcome | null): string {
  // Compared as a string, so a value this page doesn't know falls through to the default.
  switch (outcome as string | null) {
    case 'rearmed':
      return 'Re-armed.';
    case 'not-latched':
      return 'Not latched: nothing to re-arm.';
    case 'trigger-pending':
      return "Can't re-arm while a trigger is pending: Kalshi hasn't confirmed it yet.";
    case 'cancelled':
      return '';
    case 'busy':
      return 'A re-arm is already open.';
    case 'latched-again':
      return 'The kill switch was pressed during the re-arm: still latched.';
    case 'not-saved':
      return "The re-arm couldn't be saved: still latched.";
    case 'not-asked':
      return "The confirmation couldn't be shown: still latched.";
    case 'reset-failed':
      return "An order group couldn't be reset on Kalshi: still latched. Try again.";
    case 'orders-rest':
      return 'An order improvedbroccoli placed still rests on Kalshi: still latched. Cancel it on Kalshi, or wait a moment, then try again.';
    case 'rest-unchecked':
      return "improvedbroccoli couldn't check that none of its orders rests on Kalshi (the core is hung, dead, can't reach Kalshi, or has no read key): still latched. Try again.";
    default:
      return NOT_ACCEPTED;
  }
}

/** The re-arm note to show now: "Re-armed." only while the state says not latched (a state that still says latched, or none, never shows it). */
export function rearmNote(outcome: RearmOutcome | null, state: KillSwitchState | null): string {
  if (outcome === 'rearmed' && !(typeof state === 'object' && state !== null && state.latched === false)) return '';
  return rearmText(outcome);
}

/**
 * What to say after a press of the kill switch: nothing when main took it, otherwise how to stop trading (the tray and the hotkey). While the
 * state says the hotkey is unavailable, it isn't offered as a way out.
 */
export function pressText(accepted: boolean, state?: KillSwitchState | null): string {
  if (accepted) return '';
  const hotkey = typeof state === 'object' && state !== null ? (state.hotkey as unknown) : undefined;
  return hotkey === 'unavailable' ? "Main didn't accept the kill switch. Use the tray." : "Main didn't accept the kill switch. Use the tray or the hotkey Ctrl+Alt+Shift+J.";
}

/**
 * The warning for a hotkey main couldn't register: only a state that says `hotkey === 'unavailable'` has one. A hotkey that isn't known yet,
 * is registered, or is a value this page doesn't know gives nothing, since the KILL SWITCH button and the tray still work.
 */
export function hotkeyNote(state: KillSwitchState | null): string {
  const hotkey = typeof state === 'object' && state !== null ? (state.hotkey as unknown) : undefined;
  return hotkey === 'unavailable' ? 'The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray.' : '';
}
