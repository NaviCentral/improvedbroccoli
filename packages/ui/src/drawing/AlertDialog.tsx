/**
 * The alert dialog (decision 57, 179a; docs/plan.md, "The parity phase, in detail", slice 1, step 5), TradingView's in short: what the
 * alert is on (the drawing selected, said in words; a price to type, in the chart's terms; or an indicator, decision 58, 186a), its
 * condition (those the target takes), its trigger (only once, once per bar, once per bar close) and whether it interrupts (a sound and
 * a taskbar flash; ticked to start with, since an alert set by hand is one to be told of) or is quiet (only in the toolbar's alerts and
 * the tab's mark). OK keeps it; Cancel drops it. A drawing that ends before the latest bar is said so: an alert on it can't fire
 * (`canFire`).
 *
 * On an indicator (its name with its interval, and the view on an event market): the line watched (one of its lines, or the price);
 * for a line's condition, what it is measured against (a value, typed, starting at the line's latest; the price; or another of its
 * lines); for entering or exiting, the two lines the area is between. OK only for an alert the core keeps (`indicatorDraftOk`).
 */
import { AREA_CONDITIONS, LINE_CONDITIONS, type AlertCondition, type AlertTrigger, type IndicatorAlertOn, type IndicatorOperand } from '@improvedbroccoli/protocol';
import { useState } from 'react';
import { Button, Checkbox, DialogShell, Select, TextInput } from '../controls';
import { conditionWords, indicatorDraftOk, indicatorStart, triggerWords, type AlertDraft, type IndicatorTarget } from './alert-model';
import s from './ChartDrawings.module.css';

/**
 * What the alert is on: a drawing (its id, its words, the conditions it takes, and whether it ended before the latest bar), a price (as
 * the chart shows it, to start from), or an indicator (what the dialog offers for it, and its sides when an alert on it is edited).
 */
export type AlertTarget =
  | { drawing: string; words: string; conditions: readonly AlertCondition[]; ended: boolean }
  | { price: number }
  | { indicator: IndicatorTarget; sides?: Pick<IndicatorAlertOn, 'subject' | 'against'> };

const TRIGGERS: readonly AlertTrigger[] = ['once', 'perBar', 'perBarClose'];

/** A side as the dialog's lists name it: the price, a value, or one of the indicator's lines (`line:` and its key). */
type Side = 'price' | 'value' | `line:${string}`;
const sideOf = (o: IndicatorOperand | { value: number }): Side => ('price' in o ? 'price' : 'value' in o ? 'value' : `line:${o.line}`);
const operandOf = (side: Side): IndicatorOperand => (side === 'price' ? { price: true } : { line: side.slice('line:'.length) });
const NUMBER = /^-?\d+(\.\d+)?$/;

export function AlertDialog({ target, initial, onOk, onCancel }: { target: AlertTarget; initial?: Pick<AlertDraft, 'condition' | 'trigger' | 'interrupt'>; onOk(draft: AlertDraft): void; onCancel(): void }) {
  const ind = 'indicator' in target ? target.indicator : null;
  const conditions = 'drawing' in target ? target.conditions : ind && ind.lines.length >= 2 ? [...LINE_CONDITIONS, ...AREA_CONDITIONS] : LINE_CONDITIONS;
  const [condition, setCondition] = useState<AlertCondition>(initial?.condition ?? conditions[0]!);
  const [trigger, setTrigger] = useState<AlertTrigger>(initial?.trigger ?? 'once');
  const [interrupt, setInterrupt] = useState(initial?.interrupt ?? true);
  const [priceText, setPriceText] = useState('price' in target ? String(target.price) : '');
  const price = NUMBER.test(priceText.trim()) ? Number(priceText.trim()) : null;

  // An indicator's sides: as edited, or its start; the area's two lines, those not watched first.
  const sides = 'indicator' in target ? (target.sides ?? indicatorStart(target.indicator)) : null;
  const lineSides = ind ? ind.lines.map((l): Side => `line:${l.key}`) : [];
  const [subject, setSubject] = useState<Side>(sides ? sideOf(sides.subject) : 'price');
  const [against, setAgainst] = useState<Side>(sides && !('lines' in sides.against) ? sideOf(sides.against) : 'value');
  const [valueText, setValueText] = useState(sides && 'value' in sides.against ? String(sides.against.value) : '');
  const others = lineSides.filter((k) => k !== subject);
  const [upper, setUpper] = useState<Side>(sides && 'lines' in sides.against ? `line:${sides.against.lines[0]}` : (others[0] ?? 'price'));
  const [lower, setLower] = useState<Side>(sides && 'lines' in sides.against ? `line:${sides.against.lines[1]}` : (others[1] ?? others[0] ?? 'price'));
  const area = AREA_CONDITIONS.includes(condition);
  const value = NUMBER.test(valueText.trim()) ? Number(valueText.trim()) : null;
  const lineKey = (side: Side) => (side.startsWith('line:') ? side.slice('line:'.length) : '');
  const drafted: IndicatorAlertOn | null = ind
    ? { ...ind.on, subject: operandOf(subject), against: area ? { lines: [lineKey(upper), lineKey(lower)] } : against === 'value' ? { value: value ?? Number.NaN } : operandOf(against) }
    : null;

  const ok = 'price' in target ? price !== null : drafted ? indicatorDraftOk(drafted, condition) : true;
  const done = () => {
    if (!ok) return;
    const on = 'drawing' in target ? { drawing: target.drawing } : drafted ? { indicator: drafted } : { price: price! };
    onOk({ ...on, condition, trigger, interrupt });
  };
  const lineOptions = (ind?.lines ?? []).map((l) => ({ value: `line:${l.key}` as Side, label: l.label }));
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
          ) : ind ? (
            <span data-testid="drawing-alert-target">{ind.name}</span>
          ) : (
            <TextInput aria-label="Price" inputMode="decimal" aria-invalid={price === null} data-testid="drawing-alert-price" value={priceText} onChange={(e) => setPriceText(e.target.value)} />
          )}
        </div>
        {ind ? (
          <div className={s.field}>
            <span className={s.label}>Line</span>
            <Select<Side> ariaLabel="Line" testId="drawing-alert-subject" value={subject} options={[{ value: 'price', label: 'Price' }, ...lineOptions]} onChange={setSubject} />
          </div>
        ) : null}
        <div className={s.field}>
          <span className={s.label}>Condition</span>
          <Select<AlertCondition> ariaLabel="Condition" testId="drawing-alert-condition" value={condition} options={conditions.map((c) => ({ value: c, label: conditionWords(c) }))} onChange={setCondition} />
        </div>
        {ind && area ? (
          <div className={s.field}>
            <span className={s.label}>Between</span>
            <Select<Side> ariaLabel="Upper line" testId="drawing-alert-upper" value={upper} options={lineOptions} onChange={setUpper} />
            <Select<Side> ariaLabel="Lower line" testId="drawing-alert-lower" value={lower} options={lineOptions} onChange={setLower} />
          </div>
        ) : ind ? (
          <div className={s.field}>
            <span className={s.label}>Against</span>
            <Select<Side> ariaLabel="Against" testId="drawing-alert-against" value={against} options={[{ value: 'value', label: 'Value' }, { value: 'price', label: 'Price' }, ...lineOptions]} onChange={setAgainst} />
            {against === 'value' ? <TextInput aria-label="Value" inputMode="decimal" aria-invalid={value === null} data-testid="drawing-alert-value" value={valueText} onChange={(e) => setValueText(e.target.value)} /> : null}
          </div>
        ) : null}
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
