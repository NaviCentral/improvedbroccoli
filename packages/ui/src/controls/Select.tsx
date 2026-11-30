/**
 * improvedbroccoli's select: Ark UI's, styled as TradingView's dropdowns, in place of the native `<select>`. Its list opens in the window
 * it is in, looks like improvedbroccoli's menus, and closes when that window loses the focus.
 *
 * As the packaged checks expect: `testId` names the button and `${testId}-list` the list, and each option carries its value as
 * `data-value`, so a check can open the select and click the option it wants.
 */
import { createListCollection, Portal, Select as Ark } from '@ark-ui/react';
import { IconCheck, IconChevronDown } from '@tabler/icons-react';
import { useMemo, useRef, useState } from 'react';
import { buttonClass } from './Button';
import { useCloseOnWindowBlur } from './close-on-blur';
import { ICON_STROKE } from './Icon';
import { useKeyboardBar } from './keyboard-bar';
import menu from './Menu.module.css';
import { OPEN_KEYS } from './menu-items';
import s from './Select.module.css';

export interface SelectOption<V extends string> {
  value: V;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<V extends string> {
  value: V;
  options: readonly SelectOption<V>[];
  onChange: (value: V) => void;
  /** The select's name for assistive technology (or `labelledBy`, the id of a visible label). */
  ariaLabel?: string;
  labelledBy?: string;
  title?: string;
  disabled?: boolean;
  /** The smaller height, for dense strips. */
  small?: boolean;
  testId?: string;
  className?: string;
}

export function Select<V extends string>(props: SelectProps<V>) {
  const { options, onChange } = props;
  const collection = useMemo(
    () => createListCollection({ items: [...options], itemToValue: (o) => o.value, itemToString: (o) => o.label, isItemDisabled: (o) => o.disabled === true }),
    [options],
  );
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const bar = useKeyboardBar<HTMLDivElement>(OPEN_KEYS);
  useCloseOnWindowBlur(open, button, () => setOpen(false));
  return (
    <Ark.Root
      collection={collection}
      value={[props.value]}
      onValueChange={(d) => {
        const next = d.value[0] as V | undefined;
        if (next !== undefined && next !== props.value) onChange(next);
      }}
      open={open}
      onOpenChange={(d) => setOpen(d.open)}
      disabled={props.disabled}
      lazyMount
      unmountOnExit
      // Not `sameWidth`: Zag.js would then fix the list's width to the button's, so a longer option ("Closed (awaiting result)" beside a
      // 96 px button) overflowed it and the list scrolled sideways. The list is at least as wide as the button
      // (Select.module.css, `--reference-width`) and grows to its widest option.
      positioning={{ placement: 'bottom-start', gutter: 4, sameWidth: false }}
      className={s.root}
    >
      <Ark.Control className={s.control}>
        <Ark.Trigger
          ref={button}
          className={buttonClass('bar', props.small ?? false, [s.trigger, props.className].filter(Boolean).join(' '))}
          aria-label={props.ariaLabel}
          aria-labelledby={props.labelledBy}
          title={props.title}
          data-testid={props.testId}
          {...bar.triggerProps}
        >
          <Ark.ValueText className={s.value} />
          <Ark.Indicator className={s.indicator}>
            <IconChevronDown size={14} stroke={ICON_STROKE} aria-hidden />
          </Ark.Indicator>
        </Ark.Trigger>
      </Ark.Control>
      <Portal>
        <Ark.Positioner>
          <Ark.Content ref={bar.ref} className={`${menu.list} ${s.list}`} data-testid={props.testId ? `${props.testId}-list` : undefined}>
            {collection.items.map((option) => (
              <Ark.Item key={option.value} item={option} className={menu.item}>
                <span className={menu.check}>
                  <Ark.ItemIndicator>
                    <IconCheck size={16} stroke={2} aria-hidden />
                  </Ark.ItemIndicator>
                </span>
                <Ark.ItemText className={menu.label}>{option.label}</Ark.ItemText>
              </Ark.Item>
            ))}
          </Ark.Content>
        </Ark.Positioner>
      </Portal>
    </Ark.Root>
  );
}
