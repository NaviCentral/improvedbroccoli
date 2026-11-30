import { describe, expect, it } from 'vitest';
import { menuOpened } from './menu-registry';

/** A menu as the component uses the registry: it registers on open, and its close (called by another's open) releases it. */
function makeMenu() {
  let release: (() => void) | null = null;
  const menu = {
    isOpen: false,
    open() {
      menu.isOpen = true;
      release = menuOpened(() => menu.close());
    },
    close() {
      menu.isOpen = false;
      release?.();
      release = null;
    },
  };
  return menu;
}

describe('menuOpened', () => {
  it('closes the menu that was open when another opens', () => {
    const a = makeMenu();
    const b = makeMenu();
    a.open();
    b.open();
    expect(a.isOpen).toBe(false);
    expect(b.isOpen).toBe(true);
  });

  it('does not close anything when the first menu opens, or after the last one closed', () => {
    const a = makeMenu();
    const b = makeMenu();
    a.open();
    expect(a.isOpen).toBe(true);
    a.close();
    b.open();
    expect(b.isOpen).toBe(true);
  });

  it('keeps the newer menu registered when an older one releases late', () => {
    const calls: string[] = [];
    const releaseA = menuOpened(() => calls.push('a'));
    const releaseB = menuOpened(() => calls.push('b'));
    expect(calls).toEqual(['a']);
    // A's release arrives after B opened: it must not forget B.
    releaseA();
    const releaseC = menuOpened(() => calls.push('c'));
    expect(calls).toEqual(['a', 'b']);
    releaseB();
    releaseC();
  });

  it('leaves nothing open whichever order the menus close in', () => {
    const calls: string[] = [];
    const releaseA = menuOpened(() => calls.push('a'));
    const releaseB = menuOpened(() => calls.push('b'));
    releaseB();
    releaseA();
    // Nothing is registered now: a new open closes no one.
    const releaseC = menuOpened(() => calls.push('c'));
    expect(calls).toEqual(['a']);
    releaseC();
    const releaseD = menuOpened(() => calls.push('d'));
    expect(calls).toEqual(['a']);
    releaseD();
  });

  it('does not close a menu a second time once it has released', () => {
    let closes = 0;
    const release = menuOpened(() => closes++);
    release();
    release();
    menuOpened(() => undefined)();
    expect(closes).toBe(0);
  });
});
