import { describe, expect, it } from 'vitest';
import type { KillSwitchState, RearmOutcome } from '@improvedbroccoli/protocol';
import { hotkeyNote, latchBand, pressText, rearmNote, rearmText, stateKey, usableKillSwitch } from './kill-switch-model';

const st = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ latched: false, saving: false, triggerPending: false, rearming: false, ...over });
const bad = (over: Record<string, unknown>): KillSwitchState => ({ ...st(), ...over }) as unknown as KillSwitchState;

describe('latchBand', () => {
  it('shows LATCH STATUS UNKNOWN, amber, when the state is not known', () => {
    expect(latchBand(null)).toEqual({ text: 'LATCH STATUS UNKNOWN', tone: 'unknown' });
  });

  it('shows LATCH STATUS UNKNOWN for a state that is not an object, or whose latched is not a boolean', () => {
    const unknown = { text: 'LATCH STATUS UNKNOWN', tone: 'unknown' };
    expect(latchBand('latched' as unknown as KillSwitchState)).toEqual(unknown);
    expect(latchBand(bad({ latched: undefined }))).toEqual(unknown);
    expect(latchBand(bad({ latched: 'false' }))).toEqual(unknown);
    expect(latchBand(bad({ latched: 0 }))).toEqual(unknown);
    expect(latchBand(bad({ latched: null }))).toEqual(unknown);
    expect(latchBand(bad({ latched: 'yes' }))).toEqual(unknown);
  });

  it('shows LATCHED, red, for a latch', () => {
    expect(latchBand(st({ latched: true }))).toEqual({ text: 'LATCHED', tone: 'latched' });
  });

  it('shows LATCHED only for a latched that is exactly true', () => {
    expect(latchBand(bad({ latched: 1 }))?.tone).toBe('unknown');
    expect(latchBand(bad({ latched: 'true' }))?.tone).toBe('unknown');
  });

  it('adds TRIGGER PENDING and SAVING when they apply', () => {
    expect(latchBand(st({ latched: true, triggerPending: true }))?.text).toBe('LATCHED · TRIGGER PENDING');
    expect(latchBand(st({ latched: true, saving: true }))?.text).toBe('LATCHED · SAVING');
    expect(latchBand(st({ latched: true, triggerPending: true, saving: true }))).toEqual({ text: 'LATCHED · TRIGGER PENDING · SAVING', tone: 'latched' });
  });

  it('adds TRIPPED beside LATCHED for a tripped of exactly true', () => {
    expect(latchBand(st({ latched: true, tripped: true }))).toEqual({ text: 'LATCHED · TRIPPED', tone: 'latched' });
  });

  it('says TRIPPED WHILE CLOSED only for a latched, tripped state whose trippedWhy is exactly while-closed', () => {
    expect(latchBand(st({ latched: true, tripped: true, trippedWhy: 'while-closed' }))?.text).toBe('LATCHED · TRIPPED WHILE CLOSED');
    expect(latchBand(st({ latched: true, tripped: true, triggerPending: true, trippedWhy: 'while-closed' }))?.text).toBe('LATCHED · TRIPPED WHILE CLOSED · TRIGGER PENDING');
    expect(latchBand(bad({ latched: true, tripped: true, trippedWhy: 'other' }))?.text).toBe('LATCHED · TRIPPED');
    expect(latchBand(st({ latched: true, tripped: false, trippedWhy: 'while-closed' }))?.text).toBe('LATCHED');
    expect(latchBand(st({ latched: false, tripped: true, trippedWhy: 'while-closed' }))).toBeNull();
  });

  it('shows TRIPPED right after LATCHED, before TRIGGER PENDING and SAVING', () => {
    expect(latchBand(st({ latched: true, tripped: true, triggerPending: true }))?.text).toBe('LATCHED · TRIPPED · TRIGGER PENDING');
    expect(latchBand(st({ latched: true, tripped: true, saving: true }))?.text).toBe('LATCHED · TRIPPED · SAVING');
    expect(latchBand(st({ latched: true, tripped: true, triggerPending: true, saving: true }))).toEqual({ text: 'LATCHED · TRIPPED · TRIGGER PENDING · SAVING', tone: 'latched' });
  });

  it('shows no TRIPPED for a latched that is not exactly true, even with a pending trigger and a trip', () => {
    for (const latched of ['true', 1, {}]) {
      expect(latchBand(st({ latched: latched as never, tripped: true, triggerPending: true }))?.text, String(latched)).toBe('LATCHED · TRIGGER PENDING');
    }
  });

  it('shows no TRIPPED for a tripped that is absent, false or not exactly true', () => {
    expect(latchBand(st({ latched: true }))?.text).toBe('LATCHED');
    expect(latchBand(st({ latched: true, tripped: false }))?.text).toBe('LATCHED');
    for (const tripped of ['yes', 'true', 1, null, {}]) {
      expect(latchBand(bad({ latched: true, tripped }))?.text).toBe('LATCHED');
    }
  });

  it('shows no TRIPPED without LATCHED, whatever tripped says', () => {
    expect(latchBand(st({ latched: false, tripped: true }))).toBeNull();
    expect(latchBand(st({ latched: false, tripped: true, saving: true }))).toBeNull();
    expect(latchBand(st({ latched: false, tripped: true, triggerPending: true }))?.text).toBe('LATCHED · TRIGGER PENDING');
    expect(latchBand(bad({ latched: undefined, tripped: true }))).toEqual({ text: 'LATCH STATUS UNKNOWN', tone: 'unknown' });
    expect(latchBand(bad({ latched: 'true', tripped: true }))).toEqual({ text: 'LATCH STATUS UNKNOWN', tone: 'unknown' });
  });

  it('shows LATCH STATUS UNKNOWN, not TRIPPED, when the state is null', () => {
    expect(latchBand(null)).toEqual({ text: 'LATCH STATUS UNKNOWN', tone: 'unknown' });
  });

  it('shows no band only for a latched of exactly false with no pending trigger, whatever saving and rearming say', () => {
    expect(latchBand(st())).toBeNull();
    expect(latchBand(st({ saving: true, rearming: true }))).toBeNull();
  });

  it('shows a pending trigger as LATCHED · TRIGGER PENDING even when latched says false', () => {
    expect(latchBand(st({ triggerPending: true }))).toEqual({ text: 'LATCHED · TRIGGER PENDING', tone: 'latched' });
    expect(latchBand(st({ triggerPending: true, saving: true, rearming: true }))).toEqual({ text: 'LATCHED · TRIGGER PENDING · SAVING', tone: 'latched' });
    expect(latchBand(bad({ latched: undefined, triggerPending: true }))?.tone).toBe('latched');
  });

  it('keeps showing LATCHED while a re-arm is open', () => {
    expect(latchBand(st({ latched: true, rearming: true }))?.text).toBe('LATCHED');
  });
});

describe('usableKillSwitch', () => {
  const ok = { state: () => {}, onState: () => {}, press: () => {}, rearm: () => {} };
  it('returns the kill switch when it has all four functions', () => {
    expect(usableKillSwitch(ok)).toBe(ok);
  });
  it('returns undefined for a missing or malformed one', () => {
    for (const v of [undefined, null, 'x', 3, {}, { ...ok, press: 1 }, { ...ok, rearm: undefined }, { ...ok, state: null }, { ...ok, onState: 'f' }]) {
      expect(usableKillSwitch(v)).toBeUndefined();
    }
  });
});

describe('stateKey', () => {
  it('differs when latched, triggerPending or rearming differ, and not when saving does', () => {
    const keys = [st(), st({ latched: true }), st({ triggerPending: true }), st({ rearming: true })].map(stateKey);
    expect(new Set(keys).size).toBe(4);
    expect(stateKey(st({ saving: true }))).toBe(stateKey(st()));
  });
  it('is its own key for an unknown state', () => {
    expect(stateKey(null)).toBe('unknown');
    expect(stateKey(null)).not.toBe(stateKey(st()));
  });
});

describe('rearmText', () => {
  const cases: [string | null, string][] = [
    ['rearmed', 'Re-armed.'],
    ['not-latched', 'Not latched: nothing to re-arm.'],
    ['trigger-pending', "Can't re-arm while a trigger is pending: Kalshi hasn't confirmed it yet."],
    ['cancelled', ''],
    ['busy', 'A re-arm is already open.'],
    ['latched-again', 'The kill switch was pressed during the re-arm: still latched.'],
    ['not-saved', "The re-arm couldn't be saved: still latched."],
    ['not-asked', "The confirmation couldn't be shown: still latched."],
    ['reset-failed', "An order group couldn't be reset on Kalshi: still latched. Try again."],
    ['orders-rest', 'An order improvedbroccoli placed still rests on Kalshi: still latched. Cancel it on Kalshi, or wait a moment, then try again.'],
    ['rest-unchecked', "improvedbroccoli couldn't check that none of its orders rests on Kalshi (the core is hung, dead, can't reach Kalshi, or has no read key): still latched. Try again."],
    [null, "Main didn't accept the request."],
  ];
  it.each(cases)('says the fixed phrase for %s', (outcome, text) => {
    expect(rearmText(outcome as RearmOutcome | null)).toBe(text);
  });

  it('fails closed on a value it does not know', () => {
    for (const v of ['ok', '', 'REARMED', undefined, 3, {}]) {
      expect(rearmText(v as unknown as RearmOutcome)).toBe("Main didn't accept the request.");
    }
  });

  it('never says Re-armed for anything but rearmed', () => {
    for (const [outcome] of cases) {
      if (outcome !== 'rearmed') expect(rearmText(outcome as RearmOutcome | null)).not.toContain('Re-armed');
    }
  });
});

describe('rearmNote', () => {
  it('shows Re-armed. only while the state says not latched', () => {
    expect(rearmNote('rearmed', st())).toBe('Re-armed.');
    expect(rearmNote('rearmed', st({ latched: true }))).toBe('');
    expect(rearmNote('rearmed', null)).toBe('');
    expect(rearmNote('rearmed', bad({ latched: undefined }))).toBe('');
  });
  it('shows the other outcomes whatever the state says', () => {
    expect(rearmNote('not-saved', st({ latched: true }))).toBe("The re-arm couldn't be saved: still latched.");
    expect(rearmNote(null, null)).toBe("Main didn't accept the request.");
    expect(rearmNote('cancelled', st())).toBe('');
  });
  it('passes the re-arm check outcomes through for a latched state', () => {
    expect(rearmNote('orders-rest', st({ latched: true }))).toBe(rearmText('orders-rest'));
    expect(rearmNote('rest-unchecked', st({ latched: true }))).toBe(rearmText('rest-unchecked'));
    expect(rearmNote('orders-rest', st({ latched: true }))).toContain('still latched');
    expect(rearmNote('rest-unchecked', st({ latched: true }))).toContain('still latched');
    expect(rearmNote('orders-rest', null)).toBe(rearmText('orders-rest'));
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
    expect(pressText(false, st({ latched: true, hotkey: 'unavailable' }))).toBe("Main didn't accept the kill switch. Use the tray.");
  });
  it('says nothing for an accepted press, whatever the hotkey', () => {
    expect(pressText(true, st({ hotkey: 'unavailable' }))).toBe('');
  });
});

describe('hotkeyNote', () => {
  const WARNING = 'The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray.';
  it('warns only when the hotkey is unavailable', () => {
    expect(hotkeyNote(st({ hotkey: 'unavailable' }))).toBe(WARNING);
    expect(hotkeyNote(st({ latched: true, hotkey: 'unavailable' }))).toBe(WARNING);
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
