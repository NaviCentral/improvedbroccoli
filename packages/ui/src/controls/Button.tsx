/**
 * improvedbroccoli's buttons: TradingView's flat, borderless controls that light up under the pointer.
 *
 * - `bar`: a toolbar button (the default);
 * - `icon`: a square button holding only an icon (give it an `aria-label` and a `title`);
 * - `chip`: a small button that can stay pressed (a timeframe, a filter): pass `pressed`;
 * - `primary`: the action that confirms a dialog; `danger`: one that deletes; `secondary`: Cancel beside them.
 *
 * Every variant is a real `<button type="button">`, so `disabled` works as usual, and `data-testid`, `title` and `aria-*` pass through.
 */
import { forwardRef, type ButtonHTMLAttributes } from 'react';
import s from './Button.module.css';

export type ButtonVariant = 'bar' | 'icon' | 'chip' | 'primary' | 'danger' | 'secondary';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** The smaller height, for dense strips. */
  small?: boolean;
  /** A button that is on (a chosen timeframe): it looks pressed, and says so to assistive technology. */
  pressed?: boolean;
}

/** The class names of a button, for a control that renders its own button element (a menu's or a select's). */
export function buttonClass(variant: ButtonVariant = 'bar', small = false, extra?: string): string {
  return [s.button, s[variant], small ? s.small : undefined, extra].filter(Boolean).join(' ');
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'bar', small = false, pressed, className, type = 'button', ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      aria-pressed={pressed}
      data-pressed={pressed ? '' : undefined}
      className={buttonClass(variant, small, className)}
      {...rest}
    />
  );
});
