/**
 * The alert dialog (decision 57, 179a; docs/plan.md, "The parity phase, in detail", slice 1, step 5), TradingView's in short: what the
 * alert is on (the drawing selected, said in words, or a price to type, in the chart's terms), its condition (those the target takes),
 * its trigger (only once, once per bar, once per bar close) and whether it interrupts (a sound and a taskbar flash; ticked to start
 * with, since an alert set by hand is one to be told of) or is quiet (only in the toolbar's alerts and the tab's mark). OK
 * keeps it; Cancel drops it. A drawing that ends before the latest bar is said so: an alert on it can't fire (`canFire`).
 */
import { LINE_CONDITIONS, type AlertCondition, type AlertTrigger } from '@improvedbroccoli/protocol';
import { useState } from 'react';
import { Button, Checkbox, DialogShell, Select, TextInput } from '../controls';
import { conditionWords, triggerWords, type AlertDraft } from './alert-model';
import s from './ChartDrawings.module.css';

/**
 * What the alert is on: a drawing (its id, its words, the conditions it takes, and whether it ended before the latest bar), or a price
 * (as the chart shows it, to start from).
 */
export type AlertTarget = { drawing: string; words: string; conditions: readonly AlertCondition[]; ended: boolean } | { price: number };

const TRIGGERS: readonly AlertTrigger[] = ['once', 'perBar', 'perBarClose'];

export function AlertDialog({ target, initial, onOk, onCancel }: { target: AlertTarget; initial?: Omit<AlertDraft, 'drawing' | 'price'>; onOk(draft: AlertDraft): void; onCancel(): void }) {
  const conditions = 'drawing' in target ? target.conditions : LINE_CONDITIONS;
  const [condition, setCondition] = useState<AlertCondition>(initial?.condition ?? conditions[0]!);
  const [trigger, setTrigger] = useState<AlertTrigger>(initial?.trigger ?? 'once');
  const [interrupt, setInterrupt] = useState(initial?.interrupt ?? true);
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
            <span data-testid="drawing-alert-target">
              {target.words}
              {target.ended ? <span className={s.quiet}> ends before the latest bar: an alert on it can't fire</span> : null}
            </span>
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
