/**
 * The right-click menu of improvedbroccoli's window (the owner's request, 2026-11-24). In a text box: Cut, Copy, Paste and Select all, each enabled only
 * as Chromium says it can act there (the field's edit flags). On text selected elsewhere: Copy alone. Anywhere else: no menu. The items are
 * Electron's own edit roles, which act on the page's focused field through the window's edit commands: no clipboard API and no permission
 * (the window refuses every permission), and no text passes through improvedbroccoli's code. main.ts shows them on the window's `context-menu` event.
 */

/** What the menu needs of Electron's `ContextMenuParams`. */
export interface EditMenuParams {
  isEditable: boolean;
  selectionText: string;
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
}

/** One item: an Electron menu role, its label, and whether it can act now. */
export interface EditMenuItem {
  role: 'cut' | 'copy' | 'paste' | 'selectAll';
  label: string;
  enabled: boolean;
}

/** The items for a right-click with these params; none means no menu. */
export function editMenuItems(p: EditMenuParams): EditMenuItem[] {
  if (p.isEditable) {
    return [
      { role: 'cut', label: 'Cut', enabled: p.editFlags.canCut },
      { role: 'copy', label: 'Copy', enabled: p.editFlags.canCopy },
      { role: 'paste', label: 'Paste', enabled: p.editFlags.canPaste },
      { role: 'selectAll', label: 'Select all', enabled: p.editFlags.canSelectAll },
    ];
  }
  if (p.selectionText.trim() !== '') return [{ role: 'copy', label: 'Copy', enabled: p.editFlags.canCopy }];
  return [];
}

/** Shows the menu for one right-click; never throws (a menu that can't be built or shown is skipped, with one fixed line). */
export function showEditMenu(p: EditMenuParams, show: (items: EditMenuItem[]) => void, log?: (line: string) => void): void {
  try {
    const items = editMenuItems(p);
    if (items.length > 0) show(items);
  } catch {
    try {
      log?.('the right-click menu could not be shown');
    } catch {
      // a logger that throws changes nothing
    }
  }
}
