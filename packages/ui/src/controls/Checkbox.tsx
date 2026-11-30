/**
 * improvedbroccoli's check box: Ark UI's, styled as TradingView's. The label is part of it, so a click on the words ticks it too.
 * `data-testid` names the whole control.
 */
import { Checkbox as Ark } from '@ark-ui/react';
import { IconCheck } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import s from './Checkbox.module.css';

/** `describedBy`: the id of a note that says more about the box, such as why it is disabled, which a screen reader reads with it. */
export function Checkbox(props: { checked: boolean; onChange: (checked: boolean) => void; label: ReactNode; disabled?: boolean; title?: string; testId?: string; className?: string; describedBy?: string }) {
  return (
    <Ark.Root
      checked={props.checked}
      onCheckedChange={(d) => props.onChange(d.checked === true)}
      disabled={props.disabled}
      className={[s.root, props.className].filter(Boolean).join(' ')}
      title={props.title}
      data-testid={props.testId}
    >
      <Ark.Control className={s.box}>
        <Ark.Indicator className={s.tick}>
          <IconCheck size={12} stroke={3} aria-hidden />
        </Ark.Indicator>
      </Ark.Control>
      <Ark.Label className={s.label}>{props.label}</Ark.Label>
      <Ark.HiddenInput aria-describedby={props.describedBy} />
    </Ark.Root>
  );
}
