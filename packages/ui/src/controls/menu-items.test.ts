import { describe, expect, it } from 'vitest';
import { chooseLeaf, CLOSING_MENU_LIST_SELECTOR, flattenItems, focusHolder, focusReturnDue, focusToKeep, focusToRestore, focusToSave, isSubmenuEscape, itemKind, itemRole, itemValue, menuBusy, MENU_LIST_SELECTOR, OPEN_KEYS, startsInside, SUBMENU_OPEN_KEYS, type MenuItem } from './menu-items';

const pick = (label: string): MenuItem => ({ label, onSelect: () => undefined });

describe('itemValue', () => {
  it('gives every item of a list its own value, whichever group it is in', () => {
    // A list as App draws it: an item, a group of two, a separator, a second group of two.
    const items: MenuItem[] = [pick('a'), { kind: 'group', label: 'g1', items: [pick('b'), pick('c')] }, { kind: 'separator' }, { kind: 'group', label: 'g2', items: [pick('d'), pick('e')] }];
    const values: string[] = [];
    const walk = (list: MenuItem[], path: number[]) =>
      list.forEach((item, i) => {
        if (item.kind === 'group') walk(item.items, [...path, i]);
        else if (itemKind(item) === 'item') values.push(itemValue([...path, i]));
      });
    walk(items, []);
    expect(values).toEqual(['item-0', 'item-1-0', 'item-1-1', 'item-3-0', 'item-3-1']);
    expect(new Set(values).size).toBe(values.length);
  });

  it('does not mix the first item of a group with the item at its position in the outer list', () => {
    expect(itemValue([1])).not.toBe(itemValue([1, 0]));
    expect(itemValue([1, 1])).not.toBe(itemValue([1, 10]));
  });
});

describe('flattenItems', () => {
  it('lifts the items out of groups in order, and drops separators, messages and the groups themselves', () => {
    const items: MenuItem[] = [
      { kind: 'heading', label: 'a message' },
      pick('a'),
      { kind: 'group', label: 'g', items: [pick('b'), { kind: 'separator' }, { kind: 'group', label: 'inner', items: [pick('c')] }] },
      pick('d'),
    ];
    expect(flattenItems(items).map((i) => (i as { label: string }).label)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps a submenu as one entry and does not enter it', () => {
    const items: MenuItem[] = [{ kind: 'submenu', label: 'more', items: [pick('x')] }, pick('y')];
    const flat = flattenItems(items);
    expect(flat.map(itemKind)).toEqual(['submenu', 'item']);
  });
});

describe('itemKind', () => {
  it('reads an item with no kind as an item', () => {
    expect(itemKind(pick('a'))).toBe('item');
    expect(itemKind({ kind: 'group', label: 'g', items: [] })).toBe('group');
  });
});

describe('chooseLeaf', () => {
  it('closes the chain, then runs the item', () => {
    const calls: string[] = [];
    chooseLeaf({ onSelect: () => calls.push('run') }, () => calls.push('close'))();
    expect(calls).toEqual(['close', 'run']);
  });

  it('leaves the chain open for an item that keeps it open', () => {
    const calls: string[] = [];
    chooseLeaf({ onSelect: () => calls.push('run'), keepOpen: true }, () => calls.push('close'))();
    expect(calls).toEqual(['run']);
  });

  it('still closes the chain when the item throws', () => {
    let closed = false;
    const choose = chooseLeaf({ onSelect: () => { throw new Error('no'); } }, () => (closed = true));
    expect(choose).toThrow('no');
    expect(closed).toBe(true);
  });
});

describe('isSubmenuEscape', () => {
  const press = (over: Partial<{ key: string; defaultPrevented: boolean; isComposing: boolean }> = {}) => ({ key: 'Escape', defaultPrevented: false, isComposing: false, ...over });

  it('is an Escape with the focus in the submenu', () => {
    expect(isSubmenuEscape(press(), true)).toBe(true);
  });

  it('is not when the focus is elsewhere, or for another key', () => {
    expect(isSubmenuEscape(press(), false)).toBe(false);
    expect(isSubmenuEscape(press({ key: 'ArrowLeft' }), true)).toBe(false);
  });

  it('is not when something already took the key, or while a composition is on', () => {
    expect(isSubmenuEscape(press({ defaultPrevented: true }), true)).toBe(false);
    expect(isSubmenuEscape(press({ isComposing: true }), true)).toBe(false);
  });
});

describe('startsInside', () => {
  // A fake surface: `contains` knows its own descendants only, as the DOM does, so a node in a portal is not inside it.
  const inner = {};
  const portalled = {};
  const surface = { contains: (n: unknown) => n === inner };

  it('takes an event that began inside the surface', () => {
    expect(startsInside(surface, inner)).toBe(true);
  });

  it('refuses an event from a portalled list, though React bubbles it up to the surface', () => {
    expect(startsInside(surface, portalled)).toBe(false);
  });

  it('refuses a missing target or surface', () => {
    expect(startsInside(surface, null)).toBe(false);
    expect(startsInside(surface, undefined)).toBe(false);
    expect(startsInside(null, inner)).toBe(false);
  });
});

describe('focusToSave and focusToRestore', () => {
  const node = (isConnected = true) => ({ isConnected });
  const body = node();

  it('saves an element that has the focus, not the page itself or nothing', () => {
    const a = node();
    expect(focusToSave(a, body)).toBe(a);
    expect(focusToSave(body, body)).toBeNull();
    expect(focusToSave(null, body)).toBeNull();
  });

  it('gives the focus back when it fell to the page, to nothing, or to a node that is gone', () => {
    const saved = node();
    expect(focusToRestore(saved, body, body)).toBe(saved);
    expect(focusToRestore(saved, null, body)).toBe(saved);
    expect(focusToRestore(saved, node(false), body)).toBe(saved);
  });

  it('leaves the focus alone when something else has it', () => {
    expect(focusToRestore(node(), node(), body)).toBeNull();
  });

  it('leaves the focus alone when the saved element is gone or was the page', () => {
    expect(focusToRestore(node(false), body, body)).toBeNull();
    expect(focusToRestore(body, body, body)).toBeNull();
    expect(focusToRestore(null, body, body)).toBeNull();
  });
});

describe('menuBusy', () => {
  it('is busy while open, while a return waits, or while one is owed', () => {
    expect(menuBusy(true, false, false)).toBe(true);
    expect(menuBusy(false, true, false)).toBe(true);
    expect(menuBusy(false, false, true)).toBe(true);
    expect(menuBusy(false, false, false)).toBe(false);
  });

  it('keeps the saved element through a second begin in one press, when only a return is owed', () => {
    const a = { isConnected: true };
    const body = { isConnected: true };
    // The first pointerdown cancelled the waiting return (owed now); the native contextmenu begins again with the focus on the page.
    expect(focusToKeep(a, menuBusy(false, false, true), body, body)).toBe(a);
    // With no debt, the same call would replace it with nothing.
    expect(focusToKeep(a, menuBusy(false, false, false), body, body)).toBeNull();
  });
});

describe('focusToKeep', () => {
  const a = { isConnected: true };
  const list = { isConnected: true };
  const body = { isConnected: true };

  it('saves the focused element when the menu is not busy', () => {
    expect(focusToKeep(null, false, a, body)).toBe(a);
    expect(focusToKeep(null, false, body, body)).toBeNull();
  });

  it('keeps the saved element through a second right-click, whatever has the focus now', () => {
    expect(focusToKeep(a, true, list, body)).toBe(a);
    expect(focusToKeep(a, true, body, body)).toBe(a);
    expect(focusToKeep(a, true, null, body)).toBe(a);
  });

  it('has nothing to keep when none was saved, so it saves what has the focus', () => {
    expect(focusToKeep(null, true, a, body)).toBe(a);
  });

  it('replaces a stale saved element when the menu is not busy', () => {
    expect(focusToKeep(list, false, a, body)).toBe(a);
  });
});

describe('focusHolder', () => {
  // A fake element that answers `closest` as the DOM would: it is in a menu list that is open, or closing, or in none. A selector for
  // any list matches both; the closing selector matches only a closing one.
  const el = (list: 'open' | 'closing' | null) => ({
    closest: (sel: string) => (list !== null && (sel === MENU_LIST_SELECTOR || (sel === CLOSING_MENU_LIST_SELECTOR && list === 'closing')) ? {} : null),
  });

  it('counts a closing menu list, root or submenu, as nothing having taken the focus', () => {
    expect(focusHolder(el('closing'))).toBeNull();
  });

  it('keeps an element in an open menu list: another menu that just opened has taken the focus', () => {
    const inOpen = el('open');
    expect(focusHolder(inOpen)).toBe(inOpen);
  });

  it('keeps any other element, and nothing', () => {
    const other = el(null);
    expect(focusHolder(other)).toBe(other);
    expect(focusHolder(null)).toBeNull();
  });

  it('keeps an element that has no `closest`', () => {
    const odd = {};
    expect(focusHolder(odd)).toBe(odd);
  });
});

describe('focusReturnDue', () => {
  it('gives the focus back after a menu that really opened', () => {
    expect(focusReturnDue(true, false)).toBe(true);
    expect(focusReturnDue(true, true)).toBe(true);
  });

  it('gives it back when the menu never opened but a return was owed (a tap that cancelled a waiting return)', () => {
    expect(focusReturnDue(false, true)).toBe(true);
  });

  it('does not when the menu never opened and nothing was owed (a touch that ended before the long-press)', () => {
    expect(focusReturnDue(false, false)).toBe(false);
  });
});

describe('the keys that open a list from its trigger', () => {
  it('are those Zag.js opens a button or a select with, and a submenu from its trigger item', () => {
    expect([...OPEN_KEYS].sort()).toEqual([' ', 'ArrowDown', 'ArrowUp', 'Enter']);
    expect([...SUBMENU_OPEN_KEYS].sort()).toEqual([' ', 'ArrowRight', 'Enter']);
  });
});

describe('itemRole', () => {
  it('announces a checked or unchecked item as a checkbox, or as a radio when it is one choice of several', () => {
    expect(itemRole({ checked: true })).toBe('menuitemcheckbox');
    expect(itemRole({ checked: false })).toBe('menuitemcheckbox');
    expect(itemRole({ checked: true, radio: true })).toBe('menuitemradio');
    expect(itemRole({ checked: false, radio: true })).toBe('menuitemradio');
  });

  it('gives an item that cannot be checked no role of its own, even if it carries the radio flag', () => {
    expect(itemRole({})).toBeUndefined();
    expect(itemRole({ radio: true })).toBeUndefined();
  });
});
