import { describe, expect, it, vi } from 'vitest';
import { editMenuItems, showEditMenu, type EditMenuParams } from './edit-menu';

const flags = { canCut: false, canCopy: true, canPaste: true, canSelectAll: true };
const at = (over: Partial<EditMenuParams>): EditMenuParams => ({ isEditable: false, selectionText: '', editFlags: flags, ...over });

describe('the right-click menu', () => {
  it('in a text box: Cut, Copy, Paste and Select all, each enabled as the field allows', () => {
    expect(editMenuItems(at({ isEditable: true })).map((i) => `${i.label}:${i.enabled}`)).toEqual(['Cut:false', 'Copy:true', 'Paste:true', 'Select all:true']);
  });

  it('on text selected elsewhere: Copy alone; anywhere else: no menu', () => {
    expect(editMenuItems(at({ selectionText: '62.4%' }))).toEqual([{ role: 'copy', label: 'Copy', enabled: true }]);
    expect(editMenuItems(at({ selectionText: '  ' }))).toEqual([]);
    const show = vi.fn();
    showEditMenu(at({}), show);
    expect(show).not.toHaveBeenCalled();
  });

  it('a menu that cannot be shown is skipped with one line, never a throw', () => {
    const log = vi.fn();
    expect(() => showEditMenu(at({ isEditable: true }), () => { throw new Error('no menu'); }, log)).not.toThrow();
    expect(log).toHaveBeenCalledWith('the right-click menu could not be shown');
  });
});
