import type { KillSwitchApi, KillSwitchState } from '@improvedbroccoli/protocol';
import { clockText } from './ticket/ticket-model';

/** The kill switch chip's look: red while a press is under way, amber while the page can't tell (display only: main runs the press). */
export type KillSwitchTone = 'stopping' | 'unknown';

export interface KillSwitchChip {
  text: string;
  tone: KillSwitchTone;
  /** The chip's tooltip. */
  title: string;
}

/** What a press under way waits for (decision 43, 67a). A value this page doesn't know says only that a press is under way. */
export function waitingText(waitingFor: unknown): string {
  switch (waitingFor) {
    case 'triggers':
      return "Waiting for Kalshi to confirm the order groups' triggers";
    case 'cancels':
      return "Cancelling improvedbroccoli's resting orders";
    case 'resets':
      return "Waiting for Kalshi to confirm the order groups' resets";
    default:
      return 'A press of the kill switch is under way';
  }
}

const REFUSED = 'New orders, closes included, are refused until it ends.';
const UNKNOWN_TITLE = "This window can't get the kill switch's state from main.";

/**
 * The kill switch's chip in the status line (decision 43, 67a). A press under way (`stopping` exactly true) is STOPPING, its tooltip
 * saying what the press waits for and that new orders are refused until it ends. Only a `stopping` of exactly false shows no chip: a state
 * that is not known (asked for and not yet answered, main didn't answer, or a `stopping` that isn't a boolean) is KILL SWITCH STATUS
 * UNKNOWN, so the page never hides a press under way by guessing.
 */
export function killSwitchChip(state: KillSwitchState | null): KillSwitchChip | null {
  const s = typeof state === 'object' && state !== null ? state : null;
  const stopping = s ? (s.stopping as unknown) : undefined;
  if (stopping === false) return null;
  if (stopping === true && s) return { text: 'STOPPING', tone: 'stopping', title: `${waitingText(s.waitingFor)}. ${REFUSED}` };
  return { text: 'KILL SWITCH STATUS UNKNOWN', tone: 'unknown', title: UNKNOWN_TITLE };
}

/**
 * The note of what the run's last press did, once it has ended (a `stopping` of exactly false and a well-formed `done`), in local time
 * (docs/latch-removal.md, "5c-2 as designed"): "Kill switch at HH:MM: improvedbroccoli's resting orders cancelled; N order group(s)
 * reset". A press an order group's trip began says so, as does one begun because fills while improvedbroccoli was closed may have
 * tripped a group; an owner's press, or a cause this page doesn't know, is the kill switch's. Nothing while a press runs (the chip
 * shows it), before one has ended, or for a state or `done` this page can't read.
 */
export function doneNote(state: KillSwitchState | null): string {
  if (typeof state !== 'object' || state === null || (state.stopping as unknown) !== false) return '';
  const done = state.done as unknown;
  if (typeof done !== 'object' || done === null) return '';
  const { atMs, groupsReset } = done as { atMs?: unknown; groupsReset?: unknown };
  const at = clockText(atMs);
  if (at === null || typeof groupsReset !== 'number' || !Number.isSafeInteger(groupsReset) || groupsReset < 0) return '';
  const did = `improvedbroccoli's resting orders cancelled; ${groupsReset} order ${groupsReset === 1 ? 'group' : 'groups'} reset`;
  switch (state.cause as unknown) {
    case 'trip':
      return `An order group tripped at ${at}: ${did}`;
    case 'while-closed':
      return `Fills while improvedbroccoli was closed may have tripped an order group; at ${at}: ${did}`;
    default:
      return `Kill switch at ${at}: ${did}`;
  }
}

/** The kill switch from the bridge if it has all three functions, else undefined: the page then treats main as out of reach. */
export function usableKillSwitch(candidate: unknown): KillSwitchApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState', 'press']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as KillSwitchApi;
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
