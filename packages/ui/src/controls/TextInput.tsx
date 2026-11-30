/**
 * improvedbroccoli's text box: TradingView's pill input. Everything an `<input>` takes passes through; `compact` is the smaller height for
 * dense strips, and `aria-invalid` shows a red edge.
 */
import { forwardRef, type InputHTMLAttributes } from 'react';
import s from './TextInput.module.css';

export interface TextInputProps extends InputHTMLAttributes<HTMLInputElement> {
  compact?: boolean;
}

export const TextInput = forwardRef<HTMLInputElement, TextInputProps>(function TextInput({ compact = false, className, ...rest }, ref) {
  return <input ref={ref} className={[s.input, compact ? s.compact : undefined, className].filter(Boolean).join(' ')} {...rest} />;
});
