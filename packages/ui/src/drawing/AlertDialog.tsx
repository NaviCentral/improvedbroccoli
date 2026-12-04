/**
 * The alert dialog (decision 57, 179a; docs/plan.md, "The parity phase, in detail", slice 1, step 5), TradingView's in short: what the
 * alert is on (the drawing selected, said in words, or a price to type, in the chart's terms), its condition (those the target takes),
 * its trigger (only once, once per bar, once per bar close) and whether it interrupts (a sound and a taskbar flash) or is quiet. OK
 * keeps it; Cancel drops it.
 */
import { LINE_CONDITIONS, type AlertCondition, type AlertTrigger } from '@improvedbroccoli/protocol';
import { useState } from 'react';
import { Button, Checkbox, DialogShell, Select, TextInput } from '../controls';
import { conditionWords, triggerWords } from './alert-model';
import s from './ChartDrawings.module.css';

/** What the alert is on: a drawing (its id, its words and the conditions it takes), or a price (as the chart shows it, to start from). */
export type AlertTarget = { drawing: string; words: string; conditions: readonly AlertCondition[] } | { price: number };

/** The alert as the dialog leaves it: its target (a price as typed, as the chart shows it), its condition and trigger, and whether it interrupts. */
export interface AlertDraft {
  drawing?: string;
  price?: number;
  condition: AlertCondition;
  trigger: AlertTrigger;
  interrupt: boolean;
}

const TRIGGERS: readonly AlertTrigger[] = ['once', 'perBar', 'perBarClose'];

export function AlertDialog({ target, initial, onOk, onCancel }: { target: AlertTarget; initial?: Omit<AlertDraft, 'drawing' | 'price'>; onOk(draft: AlertDraft): void; onCancel(): void }) {
  const conditions = 'drawing' in target ? target.conditions : LINE_CONDITIONS;
  const [condition, setCondition] = useState<AlertCondition>(initial?.condition ?? conditions[0]!);
  const [trigger, setTrigger] = useState<AlertTrigger>(initial?.trigger ?? 'once');
  const [interrupt, setInterrupt] = useState(initial?.interrupt ?? false);
  const [priceText, setPriceText] = useState('price' in target ? String(target.price) : '');
  const price = /^-?\d+(\.\d+)?$/.test(priceText.trim()) ? Number(priceText.trim()) : null;
  const ok = !('price' in target) || price !== null;
  const done = () => {
    if (!ok) return;
    onOk({ ...('drawing' in target ? { drawing: target.drawing } : { price: price! }), condition, trigger, interrupt });
  };
  return (
    <DialogShell
      title="Alert"
      testId="drawing-alert-dialog"
      onCancel={onCancel}
      footer={
        <>
          <Button data-testid="drawing-alert-cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} data-testid="drawing-alert-ok" onClick={done}>
            OK
          </Button>
        </>
      }
    >
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          done();
        }}
      >
        <div className={s.field}>
          <span className={s.label}>On</span>
          {'drawing' in target ? (
            <span data-testid="drawing-alert-target">{target.words}</span>
          ) : (
            <TextInput aria-label="Price" inputMode="decimal" aria-invalid={price === null} data-testid="drawing-alert-price" value={priceText} onChange={(e) => setPriceText(e.target.value)} />
          )}
        </div>
        <div className={s.field}>
          <span className={s.label}>Condition</span>
          <Select<AlertCondition> ariaLabel="Condition" testId="drawing-alert-condition" value={condition} options={conditions.map((c) => ({ value: c, label: conditionWords(c) }))} onChange={setCondition} />
        </div>
        <div className={s.field}>
          <span className={s.label}>Trigger</span>
          <Select<AlertTrigger> ariaLabel="Trigger" testId="drawing-alert-trigger" value={trigger} options={TRIGGERS.map((t) => ({ value: t, label: triggerWords(t) }))} onChange={setTrigger} />
        </div>
        <Checkbox checked={interrupt} onChange={setInterrupt} label="Interrupt: a sound and a taskbar flash" testId="drawing-alert-interrupt" />
        <button type="submit" hidden />
      </form>
    </DialogShell>
  );
}
