/**
 * A small marker of state or identity: MAIN and POP-OUT, the feed's LIVE, the keys' READ-ONLY or TRADING, SYNTHETIC DATA.
 * The words always carry the meaning; the colour only repeats it.
 */
import type { HTMLAttributes } from 'react';
import s from './Badge.module.css';

export type BadgeTone = 'main' | 'popout' | 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export function Badge({ tone, className, ...rest }: HTMLAttributes<HTMLSpanElement> & { tone: BadgeTone }) {
  return <span className={[s.badge, s[tone], className].filter(Boolean).join(' ')} {...rest} />;
}
