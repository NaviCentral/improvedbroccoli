import { describe, expect, it } from 'vitest';
import { createDialogGate } from './dialog-gate';

/** A window as the gate sees one: whether it has closed, and its name ('' stands for the main window here). */
const windowNamed = (name: string) => ({ closed: false, name });

describe('the dialog gate', () => {
  it('refuses a dialog while another is open in another window, and names that window', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    const popout = windowNamed('popout-1');
    expect(gate.claim('watchlist-prompt', popout)).toBeUndefined();
    expect(gate.claim('about', main)).toBe(popout);
  });

  it('refuses a second dialog in the same window too', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    gate.claim('settings', main);
    expect(gate.claim('prompt', main)).toBe(main);
  });

  it('lets a dialog open once the open one is released', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    const popout = windowNamed('popout-1');
    gate.claim('watchlist-prompt', popout);
    gate.release('watchlist-prompt');
    expect(gate.claim('about', main)).toBeUndefined();
    expect(gate.claim('watchlist-prompt', popout)).toBe(main);
  });

  it('does not count a dialog whose window has closed, and keeps the new holder when that dialog goes', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    const popout = windowNamed('popout-1');
    gate.claim('watchlist-prompt', popout);
    popout.closed = true;
    expect(gate.claim('about', main)).toBeUndefined();
    gate.release('watchlist-prompt');
    expect(gate.claim('settings', main)).toBe(main);
  });

  it('is not freed by a release from a dialog that does not hold it', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    gate.claim('about', main);
    gate.release('settings');
    expect(gate.claim('settings', windowNamed('popout-1'))).toBe(main);
  });

  it('lets the open dialog claim again (a remount), and still holds it for that dialog', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    expect(gate.claim('about', main)).toBeUndefined();
    expect(gate.claim('about', main)).toBeUndefined();
    expect(gate.claim('settings', main)).toBe(main);
    gate.release('about');
    expect(gate.claim('settings', main)).toBeUndefined();
  });

  it('leaves the holder in place when it refuses a claim', () => {
    const gate = createDialogGate();
    const main = windowNamed('');
    const popout = windowNamed('popout-1');
    gate.claim('about', main);
    expect(gate.claim('watchlist-prompt', popout)).toBe(main);
    expect(gate.claim('rename', windowNamed('popout-2'))).toBe(main);
    gate.release('watchlist-prompt');
    expect(gate.claim('rename', popout)).toBe(main);
  });
});
