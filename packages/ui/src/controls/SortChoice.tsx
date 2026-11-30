/**
 * "Sort:" and one button per choice, the chosen one pressed: the top of a list that can be ordered (Kenning's decision 63, point 5). One choice at
 * a time; a press on the chosen one changes nothing.
 */
import { Button } from './Button';
import s from './SortChoice.module.css';

export interface SortOption<T extends string> {
  value: T;
  label: string;
}

export function SortChoice<T extends string>({
  value,
  options,
  onChange,
  testId,
}: {
  value: T;
  options: readonly SortOption<T>[];
  onChange: (value: T) => void;
  testId: string;
}) {
  return (
    <div className={s.group} role="group" aria-label="Sort" data-testid={testId}>
      <span className={s.label} aria-hidden="true">
        Sort:
      </span>
      {options.map((o) => (
        <Button key={o.value} variant="chip" pressed={o.value === value} data-testid={`${testId}-${o.value}`} onClick={() => onChange(o.value)}>
          {o.label}
        </Button>
      ))}
    </div>
  );
}
