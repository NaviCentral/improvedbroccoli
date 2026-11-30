/**
 * The YES / NO switch of the order book: which side's prices the panel shows. Two chips, one pressed. `label` is the group's accessible
 * name, so each panel's switch has its own.
 */
import type { CSSProperties } from 'react';

const group: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 2 };

const chip = (pressed: boolean, yes: boolean): CSSProperties => ({
  font: 'inherit',
  fontSize: 12,
  padding: '2px 8px',
  borderRadius: 4,
  border: 'none',
  cursor: 'pointer',
  // A side in its colour, in a lighter tint when pressed so it keeps 4.5:1 on the slate (review, 2026-11-25).
  color: `var(--improvedbroccoli-${yes ? 'yes' : 'no'}-text${pressed ? '-pressed' : ''})`,
  background: pressed ? '#3a4a63' : 'transparent',
});

export function SideSwitch({ no, onChange, testId, label }: { no: boolean; onChange: (no: boolean) => void; testId: string; label: string }) {
  return (
    <span style={group} role="group" aria-label={label} data-testid={testId}>
      <button type="button" style={chip(!no, true)} aria-pressed={!no} data-pressed={!no ? '' : undefined} data-testid={`${testId}-yes`} title="YES prices, as Kalshi quotes them" onClick={() => onChange(false)}>
        YES
      </button>
      <button type="button" style={chip(no, false)} aria-pressed={no} data-pressed={no ? '' : undefined} data-testid={`${testId}-no`} title="NO prices: 100 minus the YES price, with the bid and the ask swapped" onClick={() => onChange(true)}>
        NO
      </button>
    </span>
  );
}
