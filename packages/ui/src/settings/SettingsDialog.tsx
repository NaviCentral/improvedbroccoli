/**
 * The settings dialog, opened from the toolbar's gear (docs/screen.md, "Settings"): kept few and global. Each change is saved as it is
 * made, through the page's settings store (the core owns the file). Keys are in the Account tab's key panel, and the caps' 24-hour lift
 * is made from the tray: this dialog shows where, and the lift's state.
 */
import { SETTINGS_LIMITS, type AppSettings, type CapsLiftState } from '@improvedbroccoli/protocol';
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { appSettings, useAppSettings } from '../app-settings';
import { readBridge } from '../bridge';
import { capsLiftedMarker, followCapsLift, usableCapsLift } from '../CapsLiftedMarker';
import { Button, Checkbox, DialogShell, Select, TextInput } from '../controls';
import { GRID_COLUMN_INFO } from '../event-grid-model';
import { METHOD_LABELS } from '../owner-probabilities-model';
import { VALUE_BASIS_OPTIONS, type ValueBasis } from '../value-model';
import { onWindowFocus } from '../window-focus';
import { bankrollText, kellyText, parseBankroll, parseKelly, shownColumns, toggledColumns } from './settings-model';
import s from './SettingsDialog.module.css';

const ALL_COLUMNS: readonly string[] = GRID_COLUMN_INFO.map((c) => c.id);
const REPLACE_OPTIONS = [
  { value: 'replace' as const, label: 'Replace the tab in view' },
  { value: 'new' as const, label: 'Open a new tab' },
];

export interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  /** Takes the owner to the Account tab, where the key panel is (the dialog closes first). Without it the dialog only says where. */
  onShowAccountTab?: () => void;
}

export function SettingsDialog({ open, onClose, onShowAccountTab }: SettingsDialogProps) {
  if (!open) return null;
  return <SettingsBox onClose={onClose} onShowAccountTab={onShowAccountTab} />;
}

function SettingsBox({ onClose, onShowAccountTab }: { onClose: () => void; onShowAccountTab?: () => void }) {
  const { state, settings, error } = useAppSettings();
  const [problem, setProblem] = useState('');
  // The boxes hold what is typed until it is valid and the owner leaves the box or presses Enter.
  const [bankroll, setBankroll] = useState<string | null>(null);
  const [kelly, setKelly] = useState<string | null>(null);
  const lift = useCapsLift();

  const save = async (patch: Partial<AppSettings>): Promise<boolean> => {
    const refused = await appSettings.save({ ...appSettings.getSnapshot().settings, ...patch });
    setProblem(refused ? `Not saved: ${refused}` : '');
    return refused === undefined;
  };
  const commitBankroll = async () => {
    if (bankroll === null) return;
    const r = parseBankroll(bankroll);
    if (!r.ok) return setProblem(r.problem);
    if (r.value === settings.bankroll || (await save({ bankroll: r.value }))) setBankroll(null);
  };
  const commitKelly = async () => {
    if (kelly === null) return;
    const r = parseKelly(kelly);
    if (!r.ok) return setProblem(r.problem);
    if (r.value === settings.kellyFraction || (await save({ kellyFraction: r.value }))) setKelly(null);
  };
  const onEnter = (commit: () => void) => (e: KeyboardEvent) => {
    if (e.key === 'Enter') commit();
  };

  const shown = shownColumns(settings.gridColumns, ALL_COLUMNS);
  const marker = capsLiftedMarker(lift);
  const waiting = state !== 'ready';

  return (
    <DialogShell
      title="Settings"
      testId="settings-dialog"
      size="wide"
      onCancel={onClose}
      footer={
        <Button variant="primary" data-testid="settings-close" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className={s.form}>
        {waiting && <div className={s.note}>{state === 'failed' ? `The settings could not be read (${error}); improvedbroccoli is trying again.` : 'Reading the settings…'}</div>}
        <Field name="Value against">
          <Select<ValueBasis> ariaLabel="Value against" testId="settings-value-against" value={settings.valueAgainst} options={VALUE_BASIS_OPTIONS} disabled={waiting} onChange={(valueAgainst) => void save({ valueAgainst })} />
          <span className={s.note}>Which probabilities the value columns are worked against: the fair ones, or your own (Mine).</span>
        </Field>
        <Field name="Fair-probability method">
          <span>{METHOD_LABELS.power} unless an event says otherwise</span>
          <span className={s.note}>The method is chosen for each event, in that event's outcomes, as part of the probabilities kept for it.</span>
        </Field>
        <Field name="Bankroll for Kelly">
          <TextInput
            className={s.input}
            aria-label="Bankroll for Kelly, in dollars"
            data-testid="settings-bankroll"
            placeholder="Kalshi's portfolio value"
            disabled={waiting}
            value={bankroll ?? bankrollText(settings.bankroll)}
            onChange={(e) => setBankroll(e.target.value)}
            onBlur={() => void commitBankroll()}
            onKeyDown={onEnter(() => void commitBankroll())}
          />
          <span className={s.note}>Dollars, from ${SETTINGS_LIMITS.bankroll.min / 1_000_000} up. Empty uses your portfolio's value on Kalshi.</span>
        </Field>
        <Field name="Kelly fraction">
          <TextInput
            className={s.input}
            aria-label="Kelly fraction, in percent"
            data-testid="settings-kelly"
            disabled={waiting}
            value={kelly ?? kellyText(settings.kellyFraction)}
            onChange={(e) => setKelly(e.target.value)}
            onBlur={() => void commitKelly()}
            onKeyDown={onEnter(() => void commitKelly())}
          />
          <span className={s.note}>The share of full Kelly the size column shows, in percent.</span>
        </Field>
        <Field name="A pick in the field">
          <Select<'replace' | 'new'> ariaLabel="What Enter does in the toolbar field" testId="settings-replace-default" value={settings.replaceDefault} options={REPLACE_OPTIONS} disabled={waiting} onChange={(replaceDefault) => void save({ replaceDefault })} />
          <span className={s.note}>What a pick in the toolbar field does: it replaces the tab in view, or opens a new tab. Ctrl+Enter does the other for one pick, and a tab with something at stake is never replaced.</span>
        </Field>
        <Field name="Alert sounds">
          <Checkbox testId="settings-alert-sounds" label="Sound and flash the taskbar for fills, refusals, trips and stale feeds" checked={settings.alertSounds} disabled={waiting} onChange={(alertSounds) => void save({ alertSounds })} />
        </Field>
        <Field name="Grid columns">
          <div className={s.columns} data-testid="settings-grid-columns">
            {GRID_COLUMN_INFO.map((c) => (
              <Checkbox
                key={c.id}
                testId={`settings-column-${c.id}`}
                label={c.head}
                title={c.note}
                checked={shown.has(c.id)}
                disabled={waiting || c.id === 'outcome'}
                onChange={(on) => void save({ gridColumns: toggledColumns(settings.gridColumns, ALL_COLUMNS, c.id, on) })}
              />
            ))}
          </div>
          <Button small disabled={waiting || settings.gridColumns === null} data-testid="settings-columns-reset" onClick={() => void save({ gridColumns: null })}>
            Show every column
          </Button>
        </Field>
        <Field name="Keys">
          <span className={s.note}>Set up, check and remove keys in the Account tab's key panel.</span>
          {onShowAccountTab && (
            <Button
              small
              data-testid="settings-show-keys"
              onClick={() => {
                onClose();
                onShowAccountTab();
              }}
            >
              Go to the Account tab
            </Button>
          )}
        </Field>
        <Field name="Caps, 24-hour lift">
          <span data-testid="settings-caps-lift">{marker ? marker.text.replace('CAPS LIFTED', 'The caps are lifted') : 'The caps hold.'}</span>
          <span className={s.note}>Lift them for 24 hours from the CAPS chip in the status line, and restore them from its CAPS LIFTED chip.</span>
        </Field>
        {(problem || (error && !waiting)) && (
          <div className={s.problem} role="status">
            {problem || error}
          </div>
        )}
      </div>
    </DialogShell>
  );
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className={s.row}>
      <div className={s.name}>{name}</div>
      <div className={s.what}>{children}</div>
    </div>
  );
}

/** The caps' lift as main holds it, followed while the dialog is open; null while unknown or without a bridge. */
function useCapsLift(): CapsLiftState | null {
  const [state, setState] = useState<CapsLiftState | null>(null);
  useEffect(() => {
    const api = usableCapsLift(readBridge(window as unknown as { improvedbroccoli?: unknown })?.capsLift);
    if (!api) return undefined;
    const f = followCapsLift(api, setState, onWindowFocus);
    return () => f.stop();
  }, []);
  return state;
}
