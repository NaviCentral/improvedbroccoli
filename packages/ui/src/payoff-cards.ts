/**
 * What the Payoff panel's preset cards hold and say: the outlook each card sits under,
 * the settings the panel sends for the five cards, the target in words, how a stepper moves a target along the event's line, and whether a
 * card still waits for the push that carries its new settings. The core builds the cards; this only words and moves their
 * settings. No React here, so it is tested in Node; `PayoffCards.tsx` draws it.
 */
import { PAYOFF_PRESET_KINDS, type PayoffPresetKind, type PayoffPresets, type PayoffPresetSpec } from '@improvedbroccoli/protocol';
import type { CardSettings } from './payoff-drafts';
import { rangeShortText } from './payoff-model';

type Line = PayoffPresets['line'];

/** Each card's outlook and its short title: "Bullish · above a level". */
export const CARD_OUTLOOK: Readonly<Record<PayoffPresetKind, { outlook: string; title: string }>> = {
  above: { outlook: 'Bullish', title: 'Above a level' },
  below: { outlook: 'Bearish', title: 'Below a level' },
  inside: { outlook: 'Neutral', title: 'In a range' },
  outside: { outlook: 'Volatile', title: 'Outside a range' },
  not: { outlook: 'Against one', title: 'Not this outcome' },
};

/** The five cards' settings as the panel sends them, in the kinds' order; a card with no size of its own takes the reference size. */
export function presetSpecs(cards: CardSettings, referenceQuantity: number): PayoffPresetSpec[] {
  return PAYOFF_PRESET_KINDS.map((kind) => {
    const { from, to, quantity } = cards[kind];
    return { kind, from, to, quantity: quantity ?? referenceQuantity };
  });
}

const onLine = (line: Line, i: number): boolean => Number.isInteger(i) && i >= 0 && i < line.length;

/** One outcome's words, "74–75" or "above 77"; '' for an index off the line. */
function outcomeWords(line: Line, i: number): string {
  const o = line[i];
  return o && onLine(line, i) ? rangeShortText(o.lower, o.upper) : '';
}

/**
 * A run of outcomes in words: one outcome's own words; a longer run as one merged span from the first outcome's lower end to
 * the last one's upper end, written as `rangeShortText` writes a range ("70–75", "−5 to −1"), so a run that starts on the lowest tail reads
 * "below 75" or "75 or below" and one that ends on the highest tail "74 or above" or "above 74". '' when an end is off the line or the run is backwards.
 */
function runWords(line: Line, from: number, to: number): string {
  if (!onLine(line, from) || !onLine(line, to) || from > to) return '';
  if (from === to) return outcomeWords(line, from);
  const first = line[from];
  const last = line[to];
  return first && last ? rangeShortText(first.lower, last.upper) : '';
}

/** A card's target in words, from the line's short ranges; '' when an end the kind uses is off the line. */
export function targetWords(kind: PayoffPresetKind, from: number, to: number, line: Line): string {
  switch (kind) {
    case 'above': {
      const w = outcomeWords(line, from);
      // The highest tail already says "or above" or "above": its own words alone.
      return w === '' ? '' : line[from]?.upper === null ? w : `${w} and up`;
    }
    case 'below': {
      const w = outcomeWords(line, to);
      // The lowest tail already says "below" or "or below": its own words alone.
      return w === '' ? '' : line[to]?.lower === null ? w : `up to ${w}`;
    }
    case 'inside':
      return runWords(line, from, to);
    case 'outside': {
      const w = runWords(line, from, to);
      return w === '' ? '' : `outside ${w}`;
    }
    case 'not': {
      const w = outcomeWords(line, from);
      return w === '' ? '' : `not ${w}`;
    }
  }
}

export type CardMove = 'left' | 'right' | 'wider' | 'narrower';

/**
 * A stepper's move of a card's target along the line, or null when it can't be made: the target is off the
 * line, the kind doesn't take the move, or the result would be no outcome or every outcome.
 * - 'above' moves its `from` within 1..n−1 and 'below' its `to` within 0..n−2 (left and right only; the end the kind ignores is kept);
 * - 'not' moves its one outcome within 0..n−1 (`to` follows `from`);
 * - 'inside' and 'outside' move the run, both ends, with left and right; 'wider' adds the neighbouring outcome on the more likely side
 *   (the side that exists when only one does; the upper side on a tie or without probabilities), and 'narrower' drops the less likely
 *   end (the upper end on a tie or without probabilities), never below one outcome.
 */
export function moveTarget(kind: PayoffPresetKind, ends: { from: number; to: number }, move: CardMove, line: Line): { from: number; to: number } | null {
  const n = line.length;
  const { from, to } = ends;
  const step = move === 'left' ? -1 : move === 'right' ? 1 : 0;
  switch (kind) {
    case 'above': {
      if (step === 0 || !onLine(line, from) || from < 1) return null;
      const next = from + step;
      return next >= 1 && next <= n - 1 ? { from: next, to } : null;
    }
    case 'below': {
      if (step === 0 || !onLine(line, to) || to > n - 2) return null;
      const next = to + step;
      return next >= 0 && next <= n - 2 ? { from, to: next } : null;
    }
    case 'not': {
      if (step === 0 || !onLine(line, from)) return null;
      const next = from + step;
      return onLine(line, next) ? { from: next, to: next } : null;
    }
    case 'inside':
    case 'outside': {
      // A run of every outcome makes no target (an inside of everything, an outside of nothing).
      if (!onLine(line, from) || !onLine(line, to) || from > to || to - from + 1 >= n) return null;
      if (step !== 0) {
        const lo = from + step;
        const hi = to + step;
        return lo >= 0 && hi <= n - 1 ? { from: lo, to: hi } : null;
      }
      const p = (i: number): number | null => line[i]?.market ?? null;
      if (move === 'wider') {
        const lowerExists = from > 0;
        const upperExists = to < n - 1;
        if (!lowerExists && !upperExists) return null;
        const below = lowerExists ? p(from - 1) : null;
        const above = upperExists ? p(to + 1) : null;
        const takeLower = !upperExists || (lowerExists && below !== null && above !== null && below > above);
        const next = takeLower ? { from: from - 1, to } : { from, to: to + 1 };
        return next.to - next.from + 1 >= n ? null : next;
      }
      if (from === to) return null;
      const lowest = p(from);
      const highest = p(to);
      const dropLower = lowest !== null && highest !== null && lowest < highest;
      return dropLower ? { from: from + 1, to } : { from, to: to - 1 };
    }
  }
}

/**
 * Whether a card still waits for a push that carries its settings: `used` is the resolved spec of the card in the push
 * (null when the card is withheld or there is no push yet), and the card is updating when it doesn't answer what was sent: another kind
 * or size, or an end the kind uses that the sent spec set and the push didn't take. A null end sent is the core's default, so any
 * resolved value answers it. A card with nothing to compare (`used` null) is not updating here: the caller words that case.
 */
export function cardUpdating(sent: PayoffPresetSpec, used: { kind: PayoffPresetKind; from: number; to: number; quantity: number } | null): boolean {
  if (used === null) return false;
  if (used.kind !== sent.kind || used.quantity !== sent.quantity) return true;
  const usesFrom = sent.kind !== 'below';
  const usesTo = sent.kind === 'below' || sent.kind === 'inside' || sent.kind === 'outside';
  return (usesFrom && sent.from !== null && sent.from !== used.from) || (usesTo && sent.to !== null && sent.to !== used.to);
}
