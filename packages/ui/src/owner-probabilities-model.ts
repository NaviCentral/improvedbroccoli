/**
 * The owner's own probabilities in the event grid: reading what was typed into a "Mine" cell, showing a value, the sum of a bracket
 * event's values and the one-click scaling to 100%, the check that a threshold ladder's values fall as the strike rises, and the
 * words for the method menu and the file's notices. No React here, so it is tested in Node; the grid's panel draws it.
 *
 * Values are whole tenths of a percent everywhere (455 is 45.5%), as the core stores them, so no sum or scaling here goes through
 * floating point: a sum of 97.5% is exactly 975, and "exactly 100%" is exactly 1000.
 */
import { FAIR_METHODS, MAX_OWNER_PROBABILITY, MAX_PROBABILITY_VALUES, type EventCoverage, type EventGridMarket, type EventOwner, type EventProbabilitySource, type FairMethod, type OwnerProbability } from '@improvedbroccoli/protocol';

/** The whole of a bracket event: 100.0%, in tenths of a percent. */
export const FULL = MAX_OWNER_PROBABILITY;

// ---- Showing and reading one value -------------------------------------------------------------------------------------------

/** A value as the cell shows it: a percentage with one decimal and no percent sign, "45.5" (and "45.0", "0.0", "100.0"). A null is an empty cell. */
export function ownerText(tenths: number | null): string {
  return tenths === null ? '' : `${Math.floor(tenths / 10)}.${tenths % 10}`;
}

/** A value for a line of words: "45.5%", "100%" (a whole number has no decimal there). */
export function percentText(tenths: number): string {
  return `${tenths % 10 === 0 ? tenths / 10 : ownerText(tenths)}%`;
}

export type ParsedOwnerValue = { kind: 'value'; tenths: number } | { kind: 'clear' } | { kind: 'invalid'; reason: string };

const INVALID_NUMBER = 'Not a number: type a percentage such as 45.5.';

/**
 * Reads what the owner typed. Lenient about the form, strict about the value: blanks around it, one percent sign at the end, and a
 * comma for the decimal point ("45,5") are all fine, and an empty box clears the value. It is refused, with a short reason, when it
 * isn't a number, is below 0 or above 100, or has more than one decimal (the value is kept to a tenth of a percent, so "45.55"
 * would have to be rounded, and improvedbroccoli never rounds what the owner typed). The digits are read as text, so there is no rounding to go wrong.
 */
export function parseOwnerPercent(input: string): ParsedOwnerValue {
  let t = input.trim();
  if (t === '') return { kind: 'clear' };
  if (t.endsWith('%')) t = t.slice(0, -1).trimEnd();
  const m = /^(-?)(\d*)(?:[.,](\d*))?$/.exec(t);
  if (!m || (m[2] === '' && !m[3])) return { kind: 'invalid', reason: INVALID_NUMBER };
  const [, minus, whole = '', frac = ''] = m;
  if (frac.length > 1) return { kind: 'invalid', reason: 'One decimal at most: the value is kept to a tenth of a percent.' };
  const intPart = whole.replace(/^0+(?=\d)/, '');
  const tenths = intPart.length > 4 ? Number.POSITIVE_INFINITY : Number(intPart === '' ? '0' : intPart) * 10 + Number(frac === '' ? '0' : frac);
  if (tenths === 0) return { kind: 'value', tenths: 0 }; // "-0" is zero
  if (minus) return { kind: 'invalid', reason: "Can't be below 0%." };
  if (tenths > MAX_OWNER_PROBABILITY) return { kind: 'invalid', reason: "Can't be above 100%." };
  return { kind: 'value', tenths };
}

/** What leaving a cell (or Enter) does with what was typed, against the value the core last pushed. */
export type EditDecision = { kind: 'unchanged' } | { kind: 'save'; value: number | null } | { kind: 'invalid'; reason: string };

export function editDecision(draft: string, pushed: number | null): EditDecision {
  const parsed = parseOwnerPercent(draft);
  if (parsed.kind === 'invalid') return parsed;
  const value = parsed.kind === 'clear' ? null : parsed.tenths;
  return value === pushed ? { kind: 'unchanged' } : { kind: 'save', value };
}

/**
 * Why a Mine cell can't be edited, or null when it can: the owner's file isn't read yet or isn't readable now (the core is trying
 * again), or the market doesn't pay $1, so its value numbers would be wrong.
 */
export function mineLock(owner: Pick<EventOwner, 'state'>, payout: EventGridMarket['payout']): string | null {
  if (owner.state === 'loading') return 'Reading your probabilities; they can be changed once they are read.';
  if (owner.state !== 'ready') return "Your probabilities couldn't be read, so they can't be changed until they can.";
  if (payout !== 'one-dollar') return "This market doesn't pay $1 (or its payout couldn't be read), so improvedbroccoli takes no probability for it.";
  return null;
}

// ---- The sum and the scaling (bracket events) --------------------------------------------------------------------------------

type MineMarket = Pick<EventGridMarket, 'ticker' | 'mine'>;

/**
 * The markets the sum and the scaling work on: only those that pay $1 a contract. A market that pays something else has
 * no probability of its own to take (its cell is locked, `mineLock`), and a 100% total over outcomes of unequal worth means nothing,
 * so it is left out of both, and `excluded` says how many.
 */
export function scalable<T extends Pick<EventGridMarket, 'payout'>>(markets: readonly T[]): { counted: T[]; excluded: number } {
  const counted = markets.filter((m) => m.payout === 'one-dollar');
  return { counted, excluded: markets.length - counted.length };
}

/** The note about the markets left out of the sum, or null with none. */
export function excludedNote(excluded: number): string | null {
  return excluded === 0 ? null : `${excluded} market${excluded === 1 ? '' : 's'} not counted (${excluded === 1 ? "it doesn't" : "they don't"} pay $1)`;
}

export interface MineSum {
  /** The values' sum in tenths of a percent, over the markets that have one. */
  total: number;
  /** How many markets have a value, and how many don't. */
  set: number;
  missing: number;
  /** Not exactly 100.0%, with at least one value to add up: worth the owner's eye. */
  off: boolean;
}

export function mineSum(markets: readonly MineMarket[]): MineSum {
  let total = 0;
  let set = 0;
  for (const m of markets) {
    if (m.mine === null) continue;
    total += m.mine;
    set++;
  }
  return { total, set, missing: markets.length - set, off: set > 0 && total !== FULL };
}

/** The line under a bracket event's rows: "Mine: 97.5% of 100%", and how many markets have no value. */
export function mineSumLine(sum: MineSum): { text: string; flag: string | null; missing: string | null } {
  return {
    text: `Mine: ${percentText(sum.total)} of 100%`,
    flag: sum.off ? 'Not 100%' : null,
    missing: sum.missing === 0 ? null : `${sum.missing} market${sum.missing === 1 ? ' has' : 's have'} no value`,
  };
}

/**
 * The values scaled to sum to exactly 100.0%, by the largest-remainder rule: each value's share of the total, in tenths, rounded down,
 * and the tenths still missing handed one each to the values with the biggest remainders (a tie goes to the larger value, then the
 * earlier market). Markets with no value stay as they are (not in the result); a 0 stays 0. Null when there is nothing to scale: no value, or
 * values that add up to 0. Exact integer arithmetic, so the sum is exactly 1000.
 */
export function scaleToFull(markets: readonly MineMarket[]): OwnerProbability[] | null {
  const set = markets.filter((m): m is MineMarket & { mine: number } => m.mine !== null);
  const total = set.reduce((a, m) => a + m.mine, 0);
  if (set.length === 0 || total <= 0) return null;
  const shares = set.map((m, index) => ({ m, index, floor: Math.floor((m.mine * FULL) / total), rest: (m.mine * FULL) % total }));
  let left = FULL - shares.reduce((a, x) => a + x.floor, 0);
  for (const x of [...shares].sort((a, b) => b.rest - a.rest || b.m.mine - a.m.mine || a.index - b.index)) {
    if (left <= 0) break;
    x.floor++;
    left--;
  }
  return shares.map((x) => ({ marketTicker: x.m.ticker, value: x.floor }));
}

/** Whether "Scale to 100%" has anything to do: at least one value, a sum above 0, and not already exactly 100.0%. */
export const canScale = (sum: MineSum): boolean => sum.set > 0 && sum.total > 0 && sum.total !== FULL;

/** The values that actually change when scaling (what is sent), in groups of at most `MAX_PROBABILITY_VALUES`; each group is one request. Empty when nothing changes. */
export function scaleRequests(markets: readonly MineMarket[], size = MAX_PROBABILITY_VALUES): OwnerProbability[][] {
  const scaled = scaleToFull(markets);
  if (!scaled) return [];
  const before = new Map(markets.map((m) => [m.ticker, m.mine]));
  const changed = scaled.filter((v) => before.get(v.marketTicker) !== v.value);
  const groups: OwnerProbability[][] = [];
  for (let i = 0; i < changed.length; i += size) groups.push(changed.slice(i, i + size));
  return groups;
}

// ---- Values the core has confirmed saved ---------------------------------------------------------------------------------------

/**
 * What the core answered "saved" for one market that its next push may not show yet. `value`: the saved value (null is a cleared
 * one). `was`: the pushed values the push may still show instead before it catches up: the one shown when the save was sent, and,
 * when an earlier save of the same market was still waiting, that one's value and its own `was` too.
 */
export interface ConfirmedEntry {
  value: number | null;
  was: readonly (number | null)[];
}

/**
 * The saves the push doesn't show yet, by market. The push follows the answer a moment later, and scaling from the pushed values in
 * between would work from numbers the owner has already replaced and then overwrite what was saved. So Scale always
 * works from the pushed values with these laid over them.
 */
export type ConfirmedValues = ReadonlyMap<string, ConfirmedEntry>;

/**
 * The confirmed saves with some more added (a later save of the same market replaces the earlier and keeps its `was` values). Each
 * save's `was` is the market's value in `pushed`, which must be the push as it was when the save was sent.
 */
export function confirmSaved(confirmed: ConfirmedValues, saved: readonly OwnerProbability[], pushed: readonly MineMarket[]): ConfirmedValues {
  if (saved.length === 0) return confirmed;
  const before = new Map(pushed.map((m) => [m.ticker, m.mine]));
  const next = new Map(confirmed);
  for (const v of saved) {
    const earlier = confirmed.get(v.marketTicker);
    const was: (number | null)[] = earlier ? [...earlier.was, earlier.value] : [];
    if (before.has(v.marketTicker)) was.push(before.get(v.marketTicker)!);
    next.set(v.marketTicker, { value: v.value, was: [...new Set(was)] });
  }
  return next;
}

/**
 * The confirmed saves the push has not caught up with. An entry goes when the pushed market shows its saved value (the push has
 * caught up), or a value that is neither that nor one the push showed before (someone else, another window, changed it, and the push
 * is the truth now). It stays while the push still shows an older value. The same map comes back when nothing goes, so a caller can
 * tell. A market missing from the push keeps its entry (nothing is known about it), and the caller drops every entry at an event
 * change or a core reset.
 */
export function settleConfirmed(confirmed: ConfirmedValues, pushed: readonly MineMarket[]): ConfirmedValues {
  if (confirmed.size === 0) return confirmed;
  const byTicker = new Map(pushed.map((m) => [m.ticker, m.mine]));
  let next: Map<string, ConfirmedEntry> | null = null;
  for (const [ticker, entry] of confirmed) {
    if (!byTicker.has(ticker)) continue;
    const shown = byTicker.get(ticker)!;
    if (shown === entry.value || !entry.was.includes(shown)) (next ??= new Map(confirmed)).delete(ticker);
  }
  return next ?? confirmed;
}

/** The markets as the owner last saved them: each confirmed value laid over the pushed one. The same array comes back with nothing confirmed. */
export function overlaySaved<T extends MineMarket>(markets: readonly T[], confirmed: ConfirmedValues): readonly T[] {
  if (confirmed.size === 0) return markets;
  return markets.map((m) => {
    const entry = confirmed.get(m.ticker);
    return entry ? { ...m, mine: entry.value } : m;
  });
}

// ---- What the Mine cells are doing ------------------------------------------------------------------------------------------------

/**
 * What one Mine cell is doing, as the panel needs it. `hold`: the cell has the keyboard focus, so its row must stay where it is (a
 * draft that isn't being edited doesn't hold it). `draft`: it holds text that isn't saved. `sending`: a save is out and
 * not yet answered (the cell showing a saved value until the push arrives is not "sending": Scale works from confirmed values).
 */
export interface CellActivity {
  hold: boolean;
  draft: boolean;
  sending: boolean;
}

/** A cell's activity, or null when it is at rest (a cell at rest has no entry). */
export function cellActivity(c: { focused: boolean; draft: boolean; sending: boolean }): CellActivity | null {
  return c.focused || c.draft || c.sending ? { hold: c.focused, draft: c.draft, sending: c.sending } : null;
}

/** The activities with one market's replaced or removed; the same object comes back when nothing changed. */
export function withActivity(map: Readonly<Record<string, CellActivity>>, ticker: string, a: CellActivity | null): Readonly<Record<string, CellActivity>> {
  const was = map[ticker];
  if (a === null) {
    if (!was) return map;
    const { [ticker]: _gone, ...rest } = map;
    return rest;
  }
  return was && was.hold === a.hold && was.draft === a.draft && was.sending === a.sending ? map : { ...map, [ticker]: a };
}

/** What all the cells together are doing: whether any holds the order, holds an unsaved value, or has a save out. */
export function activityTotals(map: Readonly<Record<string, CellActivity>>): { holding: boolean; drafting: boolean; sending: boolean } {
  const all = Object.values(map);
  return { holding: all.some((a) => a.hold), drafting: all.some((a) => a.draft), sending: all.some((a) => a.sending) };
}

/**
 * Whether leaving a Mine cell saves what was typed: it does unless the owner left improvedbroccoli (the window lost the focus: the
 * browser blurs the box then, and the draft waits for the owner's return) or the box is gone or switched off (its row went away, or
 * the owner's file stopped being readable). Moving the focus anywhere inside improvedbroccoli, including to nothing in particular, is the owner
 * leaving the cell. The box's own state is read after the blur has finished: Chrome sends the blur of a removed box before it detaches
 * it, so `connected` read inside the event would still say true.
 */
export function blurSaves(b: { connected: boolean; windowFocused: boolean; disabled: boolean }): boolean {
  return b.connected && b.windowFocused && !b.disabled;
}

// ---- The Scale button ----------------------------------------------------------------------------------------------------------------

/** The line under the rows when a remembered Scale click is dropped, with the reason. */
export const scaleCancelledText = (reason: string): string => `Scale cancelled: ${reason}`;

/**
 * The Scale button's words and whether it is really off. While a save is out it only looks off (the panel sets `aria-disabled`): a click
 * that lands just after typing is the very one that starts the save, and a really disabled button drops the click. A typed value that
 * isn't saved keeps the button on too, because the click is what says so. "Scaling after the save…" is shown only while a remembered
 * click is waiting for a save, and a button with nothing to scale says why.
 */
export function scaleButton(s: { ownerState: EventOwner['state'] | undefined; saving: boolean; drafting: boolean; queued: boolean; sum: MineSum }): { label: string; title: string; disabled: boolean } {
  const plain = 'Scale to 100%';
  if (s.ownerState !== 'ready') {
    return {
      label: plain,
      disabled: true,
      title: s.ownerState === 'loading' ? 'Waiting for your probabilities to be read.' : "Your probabilities couldn't be read, so they can't be scaled until they can.",
    };
  }
  if (s.saving) {
    return s.queued
      ? { label: 'Scaling after the save…', disabled: false, title: 'Waiting for your last change to be saved; the values are then scaled if they need it.' }
      : { label: plain, disabled: false, title: 'Waiting for your last change to be saved. A click now scales as soon as it is.' };
  }
  if (s.drafting) return { label: plain, disabled: false, title: "A value you typed isn't saved yet. Press Enter in its cell to save it, or Escape to put back the saved one." };
  if (!canScale(s.sum)) {
    const why = s.sum.set === 0 ? 'no value is entered.' : s.sum.total === 0 ? "the values add up to 0%, which can't be scaled." : 'the values already add up to 100%.';
    return { label: plain, disabled: true, title: `Nothing to scale: ${why}` };
  }
  return { label: plain, disabled: false, title: 'Scales the values you have entered so they add up to exactly 100%, keeping their proportions. Markets with no value stay empty.' };
}

// ---- Threshold ladders ----------------------------------------------------------------------------------------------------------

type StrikeMarket = Pick<EventGridMarket, 'ticker' | 'mine' | 'strikeLo' | 'strikeHi'>;

/**
 * The markets of a threshold ladder whose value breaks the order a ladder must keep: "above X" can't be likelier at a
 * higher X, nor "below X" at a lower X. A market is flagged when some market of its kind with a lower strike (for "above", by `strikeLo`,
 * the market with no cap) has a smaller value, or, for "below" (by `strikeHi`, no floor), some market with a higher strike does. The
 * flagged market is the one that breaks it. Equal strikes are never compared; a market with no value, no strike, or both bounds
 * (a range, not a threshold) is left out. Only flags: nothing is changed.
 */
export function ladderBreaks(markets: readonly StrikeMarket[]): Set<string> {
  const flagged = new Set<string>();
  const above = markets.filter((m) => m.mine !== null && m.strikeLo !== null && m.strikeHi === null).map((m) => ({ t: m.ticker, strike: m.strikeLo!, v: m.mine! }));
  const below = markets.filter((m) => m.mine !== null && m.strikeHi !== null && m.strikeLo === null).map((m) => ({ t: m.ticker, strike: -m.strikeHi!, v: m.mine! }));
  // "Above": the value may not rise with the strike. "Below": it may not fall as the strike rises, so the mirror, by the negated strike.
  for (const group of [above, below]) {
    group.sort((a, b) => a.strike - b.strike);
    let lowest = Number.POSITIVE_INFINITY; // the smallest value among strictly lower strikes
    for (let i = 0; i < group.length; ) {
      let j = i;
      while (j < group.length && group[j]!.strike === group[i]!.strike) j++;
      for (let k = i; k < j; k++) if (group[k]!.v > lowest) flagged.add(group[k]!.t);
      for (let k = i; k < j; k++) lowest = Math.min(lowest, group[k]!.v);
      i = j;
    }
  }
  return flagged;
}

/** The note above the rows for flagged markets, or null with none. */
export function ladderBreakNote(flagged: ReadonlySet<string>): string | null {
  if (flagged.size === 0) return null;
  return `${flagged.size} marked market${flagged.size === 1 ? ' has' : 's have'} a probability that doesn't fit the ladder: it is higher than a lower strike's for "above", or than a higher strike's for "below". improvedbroccoli changes nothing.`;
}

/** The hover note of a flagged row. */
export const LADDER_BREAK_ROW_NOTE = "This probability doesn't fit the ladder: a market that needs more to happen can't be likelier.";

// ---- The method menu and the file's notices ------------------------------------------------------------------------------------

export const METHOD_LABELS: Record<FairMethod, string> = { power: 'Power', multiplicative: 'Multiplicative', shin: 'Shin', 'worst-case': 'Worst-case' };

export const METHOD_OPTIONS = FAIR_METHODS.map((value) => ({ value, label: METHOD_LABELS[value] }));

/**
 * The word in the heading of the probability column: "Fair" for any fair method, "Ref." for a threshold ladder's reference prices,
 * and "Fair" when there is none. It is short because the column is 56 to 72 pixels wide and the heading is uppercase and unbroken
 * ("Fair (Multiplicative)" scrolled the ladder sideways and was cut off in the grid); the method and the reason are in
 * the heading's hover (`probabilityHeadNote`).
 */
export function probabilityHeading(source: EventProbabilitySource | undefined): string {
  return source?.kind === 'reference' ? 'Ref.' : 'Fair';
}

/** Said beside the method menu when the method can't take effect yet: it is saved, and applies once the event is proven to cover every outcome. */
export function methodNote(coverage: EventCoverage): string | null {
  return coverage.kind === 'proven' ? null : 'Saved; it applies once improvedbroccoli can prove the event covers every outcome.';
}

export type OwnerNoteKind = 'loading' | 'failed' | 'notice';

/**
 * The notes about the file of the owner's probabilities: it is being read (no warning: that is the normal first moment), it couldn't
 * be read (the method then shown is the default, not necessarily the owner's), or what happened when it was damaged.
 */
export function ownerNotes(owner: EventOwner): { kind: OwnerNoteKind; text: string }[] {
  const notes: { kind: OwnerNoteKind; text: string }[] = [];
  if (owner.state === 'loading') notes.push({ kind: 'loading', text: 'Reading your probabilities…' });
  if (owner.state === 'failed') notes.push({ kind: 'failed', text: "Your probabilities couldn't be read; improvedbroccoli is trying again. The method shown is the default until the file can be read." });
  if (owner.notice === 'restored-from-backup') notes.push({ kind: 'notice', text: 'Your probabilities file was damaged, so improvedbroccoli restored them from its backup. The last changes may be missing.' });
  if (owner.notice === 'started-empty') notes.push({ kind: 'notice', text: 'Your probabilities file was damaged and there was no backup, so improvedbroccoli started with none. Enter them again.' });
  return notes;
}
