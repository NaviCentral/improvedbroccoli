/**
 * improvedbroccoli's vertical tabs: the names in a column at the left and the chosen tab's content at the right, as in
 * TradingView's settings dialog. Ark UI's tabs, vertical: Tab moves into the column and out of it, Up and Down move between the names
 * (Zag.js, as `orientation="vertical"` asks), Home and End jump to the first and last. Each name's `data-testid` is its item's `testId`.
 * The content scrolls on its own, inside a box of a fixed height, so a dialog doesn't change height from one tab to the next
 * (Dialog.module.css's `tabs` size gives the box its room).
 */
import { Tabs as Ark } from '@ark-ui/react';
import type { ReactNode } from 'react';
import s from './Tabs.module.css';

export interface TabItem {
  value: string;
  label: string;
  testId?: string;
  content: ReactNode;
}

/** Tabs down the left with their panel at the right (TradingView's settings dialog), Ark UI's tabs, vertical. */
export function Tabs(props: { items: TabItem[]; value?: string; onValueChange?: (value: string) => void; ariaLabel: string; testId?: string }) {
  return (
    <Ark.Root
      orientation="vertical"
      value={props.value}
      defaultValue={props.items[0]?.value}
      onValueChange={(d) => props.onValueChange?.(d.value)}
      className={s.root}
      data-testid={props.testId}
    >
      <Ark.List className={s.list} aria-label={props.ariaLabel}>
        {props.items.map((item) => (
          <Ark.Trigger key={item.value} value={item.value} className={s.trigger} data-testid={item.testId}>
            {item.label}
          </Ark.Trigger>
        ))}
      </Ark.List>
      {props.items.map((item) => (
        <Ark.Content key={item.value} value={item.value} className={s.panel}>
          {item.content}
        </Ark.Content>
      ))}
    </Ark.Root>
  );
}
