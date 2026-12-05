/**
 * Indicator templates (decision 60, 197a; the parity phase's slice 4, step 4): a tab's indicators with their settings under a name, kept
 * in the workspace file and offered by each chart's top bar in its Templates menu. A template picked replaces the tab's indicators, as
 * TradingView's does (`fromTemplate`); Save indicators as template… names the tab's; Delete a template asks first. The list is the
 * workspace's, given by the page (`IndicatorTemplatesContext`); the tab's indicator dialogs (`useIndicatorDialogs`) ask for the name and
 * the delete, and give the menu.
 */
import type { WorkspaceIndicator, WorkspaceTemplate } from '@improvedbroccoli/protocol';
import { IconTemplate } from '@tabler/icons-react';
import { createContext, useContext } from 'react';
import { Icon, Menu, type MenuItem } from '../controls';

export interface IndicatorTemplates {
  /** The templates, the latest saved first. */
  templates: readonly WorkspaceTemplate[];
  save(name: string, indicators: readonly WorkspaceIndicator[]): void;
  remove(name: string): void;
}

/** The page's templates; none, and nothing kept, outside the page (a tab drawn alone). */
export const IndicatorTemplatesContext = createContext<IndicatorTemplates>({ templates: [], save: () => undefined, remove: () => undefined });

export const useIndicatorTemplates = (): IndicatorTemplates => useContext(IndicatorTemplatesContext);

/** `usable`: whether a template has an indicator for this chart (on an event market's, not only a perp's own); one that hasn't is offered disabled. */
export function TemplatesMenu({ templates, usable, canSave, onApply, onSave, onDelete }: { templates: readonly WorkspaceTemplate[]; usable(t: WorkspaceTemplate): boolean; canSave: boolean; onApply(t: WorkspaceTemplate): void; onSave(): void; onDelete(name: string): void }) {
  const items: MenuItem[] = [
    templates.length > 0
      ? { kind: 'group', label: 'Apply a template', items: templates.map((t, i) => ({ label: t.name, disabled: !usable(t), testId: `templates-apply-${i}`, onSelect: () => onApply(t) })) }
      : { kind: 'heading', label: 'No templates saved yet.', note: true },
    { kind: 'separator' },
    { label: 'Save indicators as template…', disabled: !canSave, testId: 'templates-save', onSelect: onSave },
    ...(templates.length > 0 ? [{ kind: 'submenu' as const, label: 'Delete a template', testId: 'templates-delete', items: templates.map((t, i) => ({ label: t.name, testId: `templates-delete-${i}`, onSelect: () => onDelete(t.name) })) }] : []),
  ];
  return (
    <Menu
      label={
        <>
          <Icon icon={IconTemplate} size={14} />
          Templates
        </>
      }
      title="Indicator templates: one applied replaces the chart's indicators"
      testId="indicator-templates"
      variant="chip"
      small
      items={items}
    />
  );
}
