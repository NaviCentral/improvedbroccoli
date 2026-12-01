import { describe, expect, it } from 'vitest';
import type { KillSwitchState } from '@improvedbroccoli/protocol';
import { doneNote, hotkeyNote, killSwitchChip, pressText, usableKillSwitch, waitingText } from './kill-switch-model';

const st = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ stopping: false, ...over });
const bad = (over: Record<string, unknown>): KillSwitchState => ({ ...st(), ...over }) as unknown as KillSwitchState;

/** A local time today, as Unix ms: the note shows the PC's local time, so the expected HH:MM doesn't depend on the test's time zone. */
const at = (h: number, m: number): number => new Date(2026, 11, 1, h, m, 30).getTime();

const UNKNOWN = { text: 'KILL SWITCH STATUS UNKNOWN', tone: 'unknown', title: "This window can't get the kill switch's state from main." };
const REFUSED = 'New orders, closes included, are refused until it ends.';

describe('killSwitchChip', () => {
  it('shows no chip only for a stopping of exactly false', () => {
    expect(killSwitchChip(st())).toBeNull();
    expect(killSwitchChip(st({ cause: 'trip', done: { atMs: at(9, 5), groupsReset: 2 }, hotkey: 'unavailable' }))).toBeNull();
  });

  it('shows STOPPING, red, while a press is under way', () => {
    expect(killSwitchChip(st({ stopping: true, waitingFor: 'triggers' }))).toMatchObject({ text: 'STOPPING', tone: 'stopping' });
  });

  it("says in the tooltip what the press waits for, and that new orders are refused until it ends", () => {
    expect(killSwitchChip(st({ stopping: true, waitingFor: 'triggers' }))?.title).toBe(`Waiting for Kalshi to confirm the order groups' triggers. ${REFUSED}`);
    expect(killSwitchChip(st({ stopping: true, waitingFor: 'cancels' }))?.title).toBe(`Cancelling improvedbroccoli's resting orders. ${REFUSED}`);
    expect(killSwitchChip(st({ stopping: true, waitingFor: 'resets' }))?.title).toBe(`Waiting for Kalshi to confirm the order groups' resets. ${REFUSED}`);
  });

  it('still shows STOPPING when what the press waits for is missing or a value this page does not know', () => {
    for (const waitingFor of [undefined, 'TRIGGERS', 'groups', '', null, 3, {}]) {
      expect(killSwitchChip(bad({ stopping: true, waitingFor })), String(waitingFor)).toEqual({
        text: 'STOPPING',
        tone: 'stopping',
        title: `A press of the kill switch is under way. ${REFUSED}`,
      });
    }
  });

  it('shows STOPPING whatever the cause, and the same chip for a trip as for the owner', () => {
    for (const cause of ['owner', 'trip', 'while-closed', undefined]) {
      expect(killSwitchChip(bad({ stopping: true, waitingFor: 'resets', cause }))?.text).toBe('STOPPING');
    }
  });

  it('shows KILL SWITCH STATUS UNKNOWN, amber, when the state is not known', () => {
    expect(killSwitchChip(null)).toEqual(UNKNOWN);
  });

  it('shows KILL SWITCH STATUS UNKNOWN for a state that is not an object, or whose stopping is not a boolean', () => {
    expect(killSwitchChip('stopping' as unknown as KillSwitchState)).toEqual(UNKNOWN);
    expect(killSwitchChip(true as unknown as KillSwitchState)).toEqual(UNKNOWN);
    for (const stopping of [undefined, 'true', 'false', 1, 0, null, {}]) {
      expect(killSwitchChip(bad({ stopping })), String(stopping)).toEqual(UNKNOWN);
      expect(killSwitchChip(bad({ stopping, waitingFor: 'cancels' })), String(stopping)).toEqual(UNKNOWN);
    }
  });

  it("shows KILL SWITCH STATUS UNKNOWN for a latch-era state (a main from before decision 43), never no chip", () => {
    expect(killSwitchChip({ latched: false, saving: false, triggerPending: false, rearming: false } as unknown as KillSwitchState)).toEqual(UNKNOWN);
    expect(killSwitchChip({ latched: true, tripped: true } as unknown as KillSwitchState)).toEqual(UNKNOWN);
  });
});

describe('waitingText', () => {
  it('has the fixed phrase for each thing a press waits for, and a plain one for anything else', () => {
    expect(waitingText('triggers')).toBe("Waiting for Kalshi to confirm the order groups' triggers");
    expect(waitingText('cancels')).toBe("Cancelling improvedbroccoli's resting orders");
    expect(waitingText('resets')).toBe("Waiting for Kalshi to confirm the order groups' resets");
    expect(waitingText(undefined)).toBe('A press of the kill switch is under way');
    expect(waitingText('trigger')).toBe('A press of the kill switch is under way');
  });
});

describe('doneNote', () => {
  it("says what an owner's press did, in local time", () => {
    expect(doneNote(st({ cause: 'owner', done: { atMs: at(14, 7), groupsReset: 3 } }))).toBe(
      "Kill switch at 14:07: improvedbroccoli's resting orders cancelled; 3 order groups reset",
    );
  });

  it('says a trip began the press', () => {
    expect(doneNote(st({ cause: 'trip', done: { atMs: at(14, 7), groupsReset: 3 } }))).toBe(
      "An order group tripped at 14:07: improvedbroccoli's resting orders cancelled; 3 order groups reset",
    );
  });

  it('says fills while improvedbroccoli was closed may have tripped a group, for a press the start-up check began', () => {
    expect(doneNote(st({ cause: 'while-closed', done: { atMs: at(14, 7), groupsReset: 3 } }))).toBe(
      "Fills while improvedbroccoli was closed may have tripped an order group; at 14:07: improvedbroccoli's resting orders cancelled; 3 order groups reset",
    );
  });

  it("is the kill switch's note for a cause that is missing or one this page does not know", () => {
    const owner = "Kill switch at 14:07: improvedbroccoli's resting orders cancelled; 3 order groups reset";
    for (const cause of [undefined, 'TRIP', 'tripped', 'closed', null, 1, {}]) {
      expect(doneNote(bad({ cause, done: { atMs: at(14, 7), groupsReset: 3 } })), String(cause)).toBe(owner);
    }
  });

  it('writes the time as HH:MM on a 24-hour clock, with leading zeros, without seconds', () => {
    const note = (atMs: number) => doneNote(st({ cause: 'owner', done: { atMs, groupsReset: 2 } }));
    expect(note(at(0, 0))).toMatch(/^Kill switch at 00:00: /);
    expect(note(at(9, 5))).toMatch(/^Kill switch at 09:05: /);
    expect(note(at(13, 0))).toMatch(/^Kill switch at 13:00: /);
    expect(note(at(23, 59))).toMatch(/^Kill switch at 23:59: /);
  });

  it('counts the groups reset, one group in the singular', () => {
    const note = (groupsReset: number) => doneNote(st({ cause: 'owner', done: { atMs: at(9, 5), groupsReset } }));
    expect(note(0)).toBe("Kill switch at 09:05: improvedbroccoli's resting orders cancelled; 0 order groups reset");
    expect(note(1)).toBe("Kill switch at 09:05: improvedbroccoli's resting orders cancelled; 1 order group reset");
    expect(note(2)).toBe("Kill switch at 09:05: improvedbroccoli's resting orders cancelled; 2 order groups reset");
  });

  it('says nothing while a press runs, even with an earlier press done', () => {
    expect(doneNote(st({ stopping: true, waitingFor: 'cancels', cause: 'owner', done: { atMs: at(9, 5), groupsReset: 2 } }))).toBe('');
  });

  it('says nothing before a press has ended', () => {
    expect(doneNote(st())).toBe('');
    expect(doneNote(st({ cause: 'owner' }))).toBe('');
  });

  it('says nothing for a state that is not known: null, not an object, or a stopping that is not exactly false', () => {
    const done = { atMs: at(9, 5), groupsReset: 2 };
    expect(doneNote(null)).toBe('');
    expect(doneNote('done' as unknown as KillSwitchState)).toBe('');
    for (const stopping of [undefined, 'false', 0, null]) {
      expect(doneNote(bad({ stopping, cause: 'owner', done })), String(stopping)).toBe('');
    }
  });

  it('says nothing for a done it cannot read', () => {
    const note = (done: unknown) => doneNote(bad({ cause: 'owner', done }));
    for (const done of [null, 'done', 3, {}, { atMs: at(9, 5) }, { groupsReset: 2 }]) {
      expect(note(done), JSON.stringify(done)).toBe('');
    }
    for (const atMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, at(9, 5) + 0.5, String(at(9, 5)), null]) {
      expect(note({ atMs, groupsReset: 2 }), String(atMs)).toBe('');
    }
    for (const groupsReset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expect(note({ atMs: at(9, 5), groupsReset }), String(groupsReset)).toBe('');
    }
  });
});

describe('usableKillSwitch', () => {
  const ok = { state: () => {}, onState: () => {}, press: () => {} };
  it('returns the kill switch when it has all three functions', () => {
    expect(usableKillSwitch(ok)).toBe(ok);
  });
  it('needs no re-arm: a bridge with one is still usable', () => {
    const withRearm = { ...ok, rearm: () => {} };
    expect(usableKillSwitch(withRearm)).toBe(withRearm);
  });
  it('returns undefined for a missing or malformed one', () => {
    for (const v of [undefined, null, 'x', 3, {}, { ...ok, press: 1 }, { ...ok, press: undefined }, { ...ok, state: null }, { ...ok, onState: 'f' }]) {
      expect(usableKillSwitch(v)).toBeUndefined();
    }
  });
});

describe('pressText', () => {
  it('says nothing when main accepted the press', () => {
    expect(pressText(true)).toBe('');
  });
  it('says to use the tray or the hotkey when main did not accept it', () => {
    expect(pressText(false)).toBe("Main didn't accept the kill switch. Use the tray or the hotkey Ctrl+Alt+Shift+J.");
  });
  it('still offers the hotkey when the state says it is registered, or does not say, or there is no state', () => {
    const phrase = "Main didn't accept the kill switch. Use the tray or the hotkey Ctrl+Alt+Shift+J.";
    expect(pressText(false, st({ hotkey: 'registered' }))).toBe(phrase);
    expect(pressText(false, st())).toBe(phrase);
    expect(pressText(false, null)).toBe(phrase);
    expect(pressText(false, undefined)).toBe(phrase);
    expect(pressText(false, bad({ hotkey: 'Unavailable' }))).toBe(phrase);
  });
  it('leaves the hotkey out of the phrase while the state says it is unavailable', () => {
    expect(pressText(false, st({ hotkey: 'unavailable' }))).toBe("Main didn't accept the kill switch. Use the tray.");
    expect(pressText(false, st({ stopping: true, waitingFor: 'triggers', hotkey: 'unavailable' }))).toBe("Main didn't accept the kill switch. Use the tray.");
  });
  it('says nothing for an accepted press, whatever the hotkey', () => {
    expect(pressText(true, st({ hotkey: 'unavailable' }))).toBe('');
  });
});

describe('hotkeyNote', () => {
  const WARNING = 'The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray.';
  it('warns only when the hotkey is unavailable', () => {
    expect(hotkeyNote(st({ hotkey: 'unavailable' }))).toBe(WARNING);
    expect(hotkeyNote(st({ stopping: true, waitingFor: 'cancels', hotkey: 'unavailable' }))).toBe(WARNING);
  });
  it('says nothing for a registered hotkey, one not known yet, or no state', () => {
    expect(hotkeyNote(st({ hotkey: 'registered' }))).toBe('');
    expect(hotkeyNote(st())).toBe('');
    expect(hotkeyNote(null)).toBe('');
  });
  it('says nothing for a value it does not know', () => {
    for (const v of ['UNAVAILABLE', 'failed', '', null, 3, true, {}]) {
      expect(hotkeyNote(bad({ hotkey: v }))).toBe('');
    }
    expect(hotkeyNote('unavailable' as unknown as KillSwitchState)).toBe('');
  });
});
