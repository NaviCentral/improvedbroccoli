/**
 * The owner's colour scheme (2026-11-25): gains and losses, YES and NO as sides, status words, figures and headings, each in its colour
 * (tokens.css). Display only: nothing here changes a figure or a word, only the colour it is drawn in.
 */
import type { ReactNode } from 'react';
import s from './semantic.module.css';

export type Tone = 'gain' | 'loss' | 'yes' | 'no' | 'open' | 'warn' | 'ended' | 'error' | 'value' | 'heading';

/** A tone's class name, for an element that already exists. */
export const toneClass = (tone: Tone | null): string => (tone === null ? '' : (s[tone] ?? ''));

/** A signed money text's tone: '+' with a non-zero figure is a gain, '−' (or '-') a loss; zero, "—" or anything else none. */
export function signTone(text: string): Tone | null {
  const t = text.trim();
  if (!/\d/.test(t) || /^[+\u2212-]?\$?0(?:\.0+)?$/.test(t.replace(/[,\s]/g, ''))) return null;
  if (t.startsWith('+')) return 'gain';
  if (t.startsWith('\u2212') || t.startsWith('-')) return 'loss';
  return null;
}

/** A signed money text ("+$0.12", "\u2212$0.06") in its gain or loss colour; any other text as it is. */
export function Signed({ text, className }: { text: string; className?: string }) {
  const cls = [toneClass(signTone(text)), className].filter(Boolean).join(' ');
  return <span className={cls || undefined}>{text}</span>;
}

/** The words YES and NO (whole words, in capitals: the sides) in their colours; the rest of the text as it is. */
export function SideWords({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(/\b(YES|NO)\b/g)) {
    const at = m.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    parts.push(
      <span key={at} className={s[m[1] === 'YES' ? 'yes' : 'no']}>
        {m[1]}
      </span>,
    );
    last = at + m[0].length;
  }
  if (last === 0) return <>{text}</>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/** A side's tone: 'yes' or 'no' (either case), else none. */
export const sideTone = (side: string): Tone | null => (side.toLowerCase() === 'yes' ? 'yes' : side.toLowerCase() === 'no' ? 'no' : null);

/**
 * A status word's tone, by its first words as the screens write them: open (a market or event open, an order resting or accepted) green;
 * paused, closing, waiting, settling or looking amber; closed, settled, cancelled, ended or not in the catalog the secondary grey; an error,
 * a refusal or a failure red. Anything else, none.
 */
export function statusTone(word: string): Tone | null {
  const w = word.trim().toLowerCase();
  if (w === '') return null;
  if (/^(error|failed|refused|rejected|couldn|can't|can\u2019t|not reachable|unreachable)/.test(w) || /\b(failed|refused|rejected)\b/.test(w)) return 'error';
  if (/^(open|active|resting|accepted|live|ready|connected)\b/.test(w)) return 'open';
  if (/^(paused|inactive|closing|waiting|pending|settling|looking|determined|awaiting|not yet open|not open|unknown)/.test(w)) return 'warn';
  if (/^(closed|settled|finalized|cancel|canceled|cancelled|ended|expired|filled|not in the catalog|none)/.test(w)) return 'ended';
  return null;
}

/** A status word in its colour. */
export function StatusWord({ word, className }: { word: string; className?: string }) {
  const cls = [toneClass(statusTone(word)), className].filter(Boolean).join(' ');
  return <span className={cls || undefined}>{word}</span>;
}
