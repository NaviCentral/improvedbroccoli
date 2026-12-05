/**
 * The indicators' dialogs (decision 55, 170b; docs/plan.md, "The detection phase, in detail", step 1), for a tab's chart: **Indicators**,
 * opened by the top bar's button or `/`, lists the catalog (filtered by what is typed) and adds the one picked at its defaults, staying open
 * for another; a kind added is marked Added and can't be clicked again until the dialog is opened again (the owner, 2026-12-03: repeated
 * clicks had stacked identical copies), so a second of a kind is a deliberate new opening; and an indicator's **settings**, opened from its legend line, with its inputs and its outputs' colours, applied by OK. The
 * edits are the model's (`indicator-model.ts`); the tab saves the list with the workspace.
 *
 * `useIndicatorDialogs` is what a tab uses: the list's legend actions, the two openers, the Templates menu for its top bar (decision 60,
 * 197a; `IndicatorTemplates.tsx`), and the dialogs to render, a template's name and its delete among them. `/` opens Indicators while the
 * tab is active and the focus isn't in a field (`slashOpens`).
 */
import { indicatorDef, paramsOf, type IndicatorDef } from '@improvedbroccoli/detect';
import { isSavedName, MAX_SAVED_ITEMS, MAX_SAVED_NAME, MAX_TAB_INDICATORS, type WorkspaceIndicator } from '@improvedbroccoli/protocol';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, ColorPicker, ConfirmDialog, DialogShell, PromptDialog, TextInput } from '../controls';
import { freeName, replacedName } from '../workspace/workspace-model';
import type { IndicatorActions } from './ChartIndicators';
import { addIndicator, canAdd, colorSlots, fromTemplate, matchingKinds, paramFromText, removeIndicator, setHidden, setSettings, shownIndicators, slashOpens } from './indicator-model';
import { TemplatesMenu, useIndicatorTemplates } from './IndicatorTemplates';
import s from './IndicatorDialogs.module.css';

type Open = { kind: 'add' } | { kind: 'settings'; id: number } | { kind: 'save-template' } | { kind: 'delete-template'; name: string } | null;

export interface IndicatorDialogs {
  /** What the chart's legend buttons do. */
  actions: IndicatorActions;
  /** Opens Indicators (the top bar's button). */
  openAdd(): void;
  /** The top bar's Templates menu. */
  templates: ReactNode;
  /** The dialog open now, if any, to render with the tab. */
  dialogs: ReactNode;
  /** A dialog is open: the tab's keys are the dialog's. */
  open: boolean;
}

/**
 * A tab's indicator dialogs over its list (`list`, changed through `onChange`). `active`: the tab is the one in view in the main window,
 * so `/` is its to take.
 */
export function useIndicatorDialogs(list: readonly WorkspaceIndicator[], onChange: (next: readonly WorkspaceIndicator[]) => void, active: boolean, perp: boolean): IndicatorDialogs {
  const [open, setOpen] = useState<Open>(null);
  const now = useRef({ list, onChange });
  now.current = { list, onChange };
  const change = (next: readonly WorkspaceIndicator[]) => {
    if (next !== now.current.list) now.current.onChange(next);
  };

  useEffect(() => {
    if (!active) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !slashOpens(e, e.target)) return;
      e.preventDefault();
      setOpen((o) => o ?? { kind: 'add' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  const actions = useMemo<IndicatorActions>(
    () => ({
      onHide: (id, hidden) => change(setHidden(now.current.list, id, hidden)),
      onSettings: (id) => setOpen({ kind: 'settings', id }),
      onRemove: (id) => change(removeIndicator(now.current.list, id)),
    }),
    // `change` reads the latest list and callback through the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const tpl = useIndicatorTemplates();
  const templates = (
    <TemplatesMenu
      templates={tpl.templates}
      usable={(t) => fromTemplate(t.indicators, perp).length > 0}
      canSave={list.length > 0}
      onApply={(t) => change(fromTemplate(t.indicators, perp))}
      onSave={() => setOpen({ kind: 'save-template' })}
      onDelete={(name) => setOpen({ kind: 'delete-template', name })}
    />
  );

  const editing = open?.kind === 'settings' ? list.find((i) => i.id === open.id) : undefined;
  const editingDef = editing ? indicatorDef(editing.kind) : undefined;
  let dialogs: ReactNode = null;
  if (open?.kind === 'add') dialogs = <AddDialog list={list} perp={perp} onAdd={(kind) => change(addIndicator(now.current.list, kind))} onClose={() => setOpen(null)} />;
  else if (open?.kind === 'save-template')
    dialogs = (
      <PromptDialog
        title="Save indicator template"
        label="Name"
        initial={freeName(list.map((i) => indicatorDef(i.kind)?.short ?? i.kind).join(', '), tpl.templates.map((t) => t.name))}
        confirmLabel="Save"
        validate={(text) => {
          const name = text.trim();
          if (name === '') return 'Give the template a name.';
          if (!isSavedName(name)) return `A name is at most ${MAX_SAVED_NAME} characters, with no control characters.`;
          if (tpl.templates.length >= MAX_SAVED_ITEMS && !tpl.templates.some((t) => t.name.toLowerCase() === name.toLowerCase())) return `${MAX_SAVED_ITEMS} templates are saved: delete one first.`;
          return undefined;
        }}
        note={(text) => {
          const old = replacedName(text, tpl.templates.map((t) => t.name));
          return old === undefined ? undefined : `Replaces the saved template “${old}”.`;
        }}
        onSubmit={(text) => {
          tpl.save(text.trim(), now.current.list);
          setOpen(null);
        }}
        onCancel={() => setOpen(null)}
      />
    );
  else if (open?.kind === 'delete-template') {
    const { name } = open;
    dialogs = (
      <ConfirmDialog
        title="Delete this template?"
        message={`The template “${name}” is deleted. The charts' indicators stay as they are.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          tpl.remove(name);
          setOpen(null);
        }}
        onCancel={() => setOpen(null)}
      />
    );
  } else if (editing && editingDef)
    dialogs = (
      <SettingsDialog
        indicator={editing}
        def={editingDef}
        onApply={(params, colors) => {
          change(setSettings(now.current.list, editing.id, params, colors));
          setOpen(null);
        }}
        onClose={() => setOpen(null)}
      />
    );
  return { actions, openAdd: () => setOpen({ kind: 'add' }), templates, dialogs, open: open !== null };
}

function AddDialog({ list, perp, onAdd, onClose }: { list: readonly WorkspaceIndicator[]; perp: boolean; onAdd(kind: string): void; onClose(): void }) {
  const [query, setQuery] = useState('');
  // The kinds added since the dialog opened: each once per opening.
  const [added, setAdded] = useState<ReadonlySet<string>>(() => new Set());
  const kinds = matchingKinds(query, perp);
  const room = canAdd(list);
  const field = useRef<HTMLInputElement>(null);
  return (
    <DialogShell
      title="Indicators"
      testId="indicators-dialog"
      onCancel={onClose}
      initialFocus={() => field.current}
      footer={
        <Button data-testid="indicators-close" onClick={onClose}>
          Close
        </Button>
      }
    >
      <TextInput ref={field} className={s.search} placeholder="Search" aria-label="Search the indicators" data-testid="indicators-search" value={query} onChange={(e) => setQuery(e.target.value)} />
      {!room && <div className={s.note}>A chart holds at most {MAX_TAB_INDICATORS} indicators: remove one to add another.</div>}
      <ul className={s.list} aria-label="Indicators">
        {kinds.map((d) => {
          const done = added.has(d.kind);
          return (
            <li key={d.kind}>
              <button
                type="button"
                className={s.item}
                disabled={!room || done}
                data-testid={`indicator-add-${d.kind}`}
                onClick={() => {
                  onAdd(d.kind);
                  setAdded(new Set([...added, d.kind]));
                }}
              >
                <span>{d.name}</span>
                <span className={s.short}>{done ? 'Added' : d.short}</span>
              </button>
            </li>
          );
        })}
        {kinds.length === 0 && <li className={s.note}>No indicator by that name.</li>}
      </ul>
    </DialogShell>
  );
}

function SettingsDialog({ indicator, def, onApply, onClose }: { indicator: WorkspaceIndicator; def: IndicatorDef; onApply(params: Record<string, number>, colors: Record<string, string>): void; onClose(): void }) {
  const shown = shownIndicators([indicator])[0]!;
  const [texts, setTexts] = useState<Record<string, string>>(() => {
    const p = paramsOf(def, indicator.params);
    return Object.fromEntries(def.params.map((spec) => [spec.key, String(p[spec.key])]));
  });
  const [colors, setColors] = useState<Record<string, string>>(shown.colors);
  const read = def.params.map((spec) => [spec, paramFromText(spec, texts[spec.key] ?? '')] as const);
  const ok = read.every(([, v]) => v !== null);
  const apply = () => {
    if (ok) onApply(Object.fromEntries(read.map(([spec, v]) => [spec.key, v as number])), colors);
  };
  return (
    <DialogShell
      title={def.short}
      testId="indicator-settings-dialog"
      onCancel={onClose}
      footer={
        <>
          <Button data-testid="indicator-settings-cancel" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} data-testid="indicator-settings-ok" onClick={apply}>
            OK
          </Button>
        </>
      }
    >
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        {read.map(([spec, v]) => (
          <label key={spec.key} className={s.row}>
            <span className={s.name}>{spec.label}</span>
            <TextInput
              className={s.input}
              inputMode={spec.integer ? 'numeric' : 'decimal'}
              aria-invalid={v === null}
              data-testid={`indicator-param-${spec.key}`}
              value={texts[spec.key] ?? ''}
              onChange={(e) => setTexts({ ...texts, [spec.key]: e.target.value })}
            />
            {v === null && <span className={s.problem}>{spec.integer ? `A whole number from ${spec.min} to ${spec.max}` : `A number from ${spec.min} to ${spec.max}`}</span>}
          </label>
        ))}
        {colorSlots(def).map((c) => (
          <div key={c.key} className={s.row}>
            <span className={s.name}>{c.label}</span>
            <ColorPicker label={`${c.label} colour`} testId={`indicator-color-${c.key}`} value={colors[c.key] ?? c.color} onChange={(v) => setColors({ ...colors, [c.key]: v })} />
          </div>
        ))}
        <button type="submit" hidden />
      </form>
    </DialogShell>
  );
}
