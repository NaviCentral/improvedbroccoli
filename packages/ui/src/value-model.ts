/**
 * What the event grid's value columns and the account line say: the better side of a market, the four cells, the popover with both sides in full, and the line that says which bankroll
 * Kelly used and whether the reads behind it succeeded. The core computes every number; this only chooses and words
 * them. No React here, so it is tested in Node; `EventGridPanel.tsx` draws it.
 *
 * Money arrives in $0.000001 units, prices in $0.0001 units and sizes in 0.01-contract units, as everywhere in the protocol.
 */
import type { AccountReadState, BasisValues, EventAccount, ExpectedValueView, KellyView, SideValues, ValueFigure } from '@improvedbroccoli/protocol';
import { priceText, sizeText } from './book-format';
import { formatSigned, MINUS } from './theme/numbers';

/** What improvedbroccoli writes for a number it doesn't have, as everywhere else. */
export const NONE = '–';

// ---- Why a number is withheld ------------------------------------------------------------------------------------------------

/**
 * The reason words of the pricing core (`WithheldReason`, `NotProvenReason`) and improvedbroccoli's own (`no-probability`, `no-read-key`) as plain
 * phrases. A word not in the table is shown as it is, so a reason added in the core is still said. It lives here, not in the grid's
 * model, because that model draws these cells and so depends on this file.
 */
export const REASON_PHRASES = {
  // Why the event isn't proven to cover every outcome.
  'no-fresh-event-read': "the event hasn't been read fresh from Kalshi yet",
  'not-mutually-exclusive': "Kalshi doesn't mark the event's outcomes as exclusive",
  'event-or-series-unknown': "the event or its series couldn't be read",
  'skipped-markets': "some of the event's markets couldn't be read",
  'market-not-one-dollar': "a market doesn't pay $1",
  'no-numeric-bounds': 'a market has no numeric range',
  'no-tail': 'the lowest or the highest range is missing',
  'no-resolution': "the series' resolution hasn't been entered",
  grid: 'the ranges leave a gap or overlap',
  'past-results': "the series' past results don't confirm its resolution",
  'created-not-listed': 'a market was created since the event was read',
  'session-changed': "the live feed isn't connected, or reconnected or missed a message since the event was read",
  provisional: 'a market is provisional',
  // Why a number is withheld.
  'not-one-dollar': "a market doesn't pay $1",
  'payout-unknown': "a market's payout couldn't be read",
  'fee-unknown': "a market's fee isn't known",
  'fee-type-not-supported': "a market's fee type isn't supported",
  'event-unknown': "the event couldn't be read",
  'series-unknown': "the series couldn't be read",
  'out-of-date': 'a price is out of date',
  'price-unusable': "a price can't be used",
  'not-proven': "the event isn't proven to cover every outcome",
  'bounds-unknown': "a market's range is unknown",
  'holds-position': 'you hold a position in the event',
  'positions-not-yet-known': "your positions aren't known yet",
  'no-bankroll': 'no bankroll is set',
  'no-edge': 'there is no edge',
  'stake-below-smallest-order': 'the stake is below the smallest order',
  'not-enough-size': 'the books are too thin for the reference size',
  'input-invalid': "a value given can't be used",
  // improvedbroccoli's own words for the value layer.
  'no-probability': 'there is no probability for this market on this basis',
  'owner-not-read': "your probabilities haven't been read yet",
  'no-read-key': "the read key isn't set, so improvedbroccoli can't read your account",
  'settings-not-read': "your settings haven't been read yet",
  'positions-failed': "your positions couldn't be read",
} as const satisfies Record<string, string>;

/** A reason word as a plain phrase; a word the table doesn't know is shown as it is. */
export function reasonPhrase(reason: string): string {
  return Object.hasOwn(REASON_PHRASES, reason) ? (REASON_PHRASES as Record<string, string>)[reason]! : reason;
}

const capital = (text: string): string => (text === '' ? text : text[0]!.toUpperCase() + text.slice(1));

// ---- The basis ---------------------------------------------------------------------------------------------------------------

/** Which probabilities the value columns are worked against: the fair ones, or the owner's own. */
export type ValueBasis = 'fair' | 'mine';

export const VALUE_BASIS_OPTIONS: readonly { value: ValueBasis; label: string }[] = [
  { value: 'fair', label: 'Fair' },
  { value: 'mine', label: 'Mine' },
];

const BASIS_WORDS: Record<ValueBasis, string> = { fair: 'the fair probabilities', mine: 'your own probabilities' };

/** Says what the Kelly figure is, wherever one is shown: the raw sizing, before improvedbroccoli's own caps on an order. */
export const KELLY_CAPS_NOTE = "before improvedbroccoli's own caps on an order (1 contract an order, 3 open orders, 3 contracts a market or event while the caps hold)";

// ---- Numbers -----------------------------------------------------------------------------------------------------------------

/** Dollars from $0.000001 units, rounded to the cent and without cents when there are none: "$2,000", "$20.15". */
export function dollarsText(units: number): string {
  const cents = Math.round(units / 10_000);
  const whole = cents % 100 === 0;
  return `${cents < 0 ? MINUS : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** Dollars from $0.000001 units, exactly: at least two decimals and at most six, as the core's pricing (packages/core/src/pricing) writes them: "$0.4269", "$41.70". */
export function exactDollarsText(units: number): string {
  return `$${(units / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

/** Signed dollars from a float: "+$0.0231", "−$0.0966". */
export function signedDollarsText(dollars: number, fractionDigits = 4): string {
  const text = formatSigned(dollars, fractionDigits, { plus: true });
  return text.startsWith('+') || text.startsWith(MINUS) ? `${text[0]}$${text.slice(1)}` : `$${text}`;
}

/** Expected value per contract in cents, signed: 0.0231 dollars is "+2.31¢". */
export const evCentsText = (perContract: number): string => `${formatSigned(perContract * 100, 2, { plus: true })}¢`;

/** Expected value as a share of the cost, signed, from percentage points as the core sends them: 5.41 is "+5.41%". */
export const evPercentText = (points: number): string => `${formatSigned(points, 2, { plus: true })}%`;

/** A probability (0 to 1) as a percentage with at most one decimal. */
const probabilityText = (p: number | null): string => (p === null || !Number.isFinite(p) ? NONE : `${+(p * 100).toFixed(1)}%`);

/** A fraction (0 to 1) as a percentage with two decimals, so a small Kelly fraction doesn't read "0%" beside a stake. */
const fractionText = (f: number): string => (Number.isFinite(f) ? `${(f * 100).toFixed(2)}%` : NONE);

const contractsText = (qty: number): string => `${sizeText(qty)} contract${qty === 100 ? '' : 's'}`;

/** The time of day of a Unix time in seconds, in the PC's own zone: "14:02". */
export function clockText(sec: number): string {
  const d = new Date(sec * 1000);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

// ---- The better side ---------------------------------------------------------------------------------------------------------

export type ValueSide = 'yes' | 'no';
const SIDE_NAME: Record<ValueSide, 'YES' | 'NO'> = { yes: 'YES', no: 'NO' };
const OTHER: Record<ValueSide, ValueSide> = { yes: 'no', no: 'yes' };

const evNumber = (s: SideValues): number | null => (s.ev.kind === 'value' && Number.isFinite(s.ev.value.perContract) ? s.ev.value.perContract : null);

/**
 * The side the row shows: when either side has an expected value above zero, the higher expected value per
 * contract wins (YES on a tie, or when the other side has none). Otherwise a side with a Kelly size but no expected value (a book
 * thinner than the reference size withholds the expected value, not Kelly) is shown over a side whose expected
 * value is at or below zero, and the larger full-Kelly fraction wins between two such sides. Otherwise the less negative expected value
 * wins, YES on a tie. Null when nothing can be shown.
 */
export function betterSide(values: BasisValues): ValueSide | null {
  const yes = evNumber(values.yes);
  const no = evNumber(values.no);
  const higher = (): ValueSide => (no !== null && yes !== null && no > yes ? 'no' : 'yes');
  if ((yes !== null && yes > 0) || (no !== null && no > 0)) {
    if (yes !== null && no !== null) return higher();
    return yes !== null ? 'yes' : 'no';
  }
  // Neither side has an expected value above zero. A side that has no expected value but does have a Kelly size beats one that has not.
  const kellyOnly = (s: SideValues, ev: number | null): number | null => (ev === null && s.kelly.kind === 'value' ? s.kelly.value.fullKelly : null);
  const ky = kellyOnly(values.yes, yes);
  const kn = kellyOnly(values.no, no);
  if (ky !== null && kn !== null) return kn > ky ? 'no' : 'yes';
  if (ky !== null) return 'yes';
  if (kn !== null) return 'no';
  if (yes !== null && no !== null) return higher();
  if (yes !== null) return 'yes';
  if (no !== null) return 'no';
  return null;
}

/** The shown side has a number and it is not above zero: the cells are greyed and Kelly says "no edge". */
export function hasNoEdge(side: SideValues): boolean {
  const ev = evNumber(side);
  return ev !== null && ev <= 0;
}

/** Why a side's figure is withheld, as a phrase; the expected value's reason first, else Kelly's. Empty when it has a figure. */
function sideWhy(side: SideValues): string {
  if (side.ev.kind === 'withheld') return reasonPhrase(side.ev.reason);
  if (side.kelly.kind === 'withheld') return reasonPhrase(side.kelly.reason);
  return '';
}

/** Why a row shows nothing: one reason when both sides have it, otherwise each side's own. */
function whyNothing(values: BasisValues): string {
  const yes = sideWhy(values.yes);
  const no = sideWhy(values.no);
  return yes === no ? yes : `buying YES: ${yes || 'nothing withheld'}; buying NO: ${no || 'nothing withheld'}`;
}

// ---- Kelly's words -----------------------------------------------------------------------------------------------------------

const withheldText = (reason: string): string => `${NONE} (${reasonPhrase(reason)})`;

const BELOW_SMALLEST = 'stake below the smallest order';
const LIMITED_BY_BOOK = 'limited by the book';
const NO_EDGE = 'no edge';
/** The short words of the cell, which has little room; the popover and the hover say them in full. */
const TOO_SMALL = 'too small';
const BOOK_LIMITED = 'book-limited';
const HELD = 'held';
const NO_KEY = 'no key';

/** The Kelly cell for one side: the short text the cell shows, the same in full (the popover's row), and the hover. */
export interface KellyCell {
  text: string;
  long: string;
  title: string;
}

/** The Kelly cell for one side. `noEdge`: the side's expected value isn't above zero, which says "no edge" whatever Kelly itself says. */
export function kellyCell(kelly: ValueFigure<KellyView>, noEdge: boolean): KellyCell {
  const word = (text: string, title: string, long = text): KellyCell => ({ text, long, title });
  if (noEdge) return word(NO_EDGE, `No edge: the expected value is not above zero, so Kelly sizes nothing. Kelly's size comes ${KELLY_CAPS_NOTE}.`);
  if (kelly.kind === 'withheld') {
    const { reason } = kelly;
    if (reason === 'no-edge') return word(NO_EDGE, `No edge: the price is not below the probability, so Kelly sizes nothing.`);
    if (reason === 'stake-below-smallest-order') return word(TOO_SMALL, `The stake is below the smallest order (0.01 contracts), so there is nothing to buy. The size would come ${KELLY_CAPS_NOTE}.`, BELOW_SMALLEST);
    const title = `No Kelly size: ${reasonPhrase(reason)}.`;
    const long = withheldText(reason);
    if (reason === 'holds-position') return word(HELD, title, long);
    if (reason === 'no-read-key') return word(NO_KEY, title, long);
    return word(NONE, title, long);
  }
  const k = kelly.value;
  if (k.quantity === 0) return word(TOO_SMALL, `The stake (${dollarsText(k.stake)}) is below the smallest order (0.01 contracts), so there is nothing to buy. The size would come ${KELLY_CAPS_NOTE}.`, BELOW_SMALLEST);
  const size = `${sizeText(k.quantity)} · ${dollarsText(k.cost)}`;
  const book = k.cappedByBook ? ` The size is limited by the book: it ran out before the stake did.` : '';
  return {
    text: k.cappedByBook ? `${size} · ${BOOK_LIMITED}` : size,
    long: k.cappedByBook ? `${size} · ${LIMITED_BY_BOOK}` : size,
    title: `Fractional Kelly: ${contractsText(k.quantity)} costing ${exactDollarsText(k.cost)} on a bankroll of ${dollarsText(k.bankroll)} (${fractionText(k.usedFraction)} of it is the stake), ${KELLY_CAPS_NOTE}.${book}`,
  };
}

// ---- The columns -------------------------------------------------------------------------------------------------------------

export type ValueColumnId = 'valueSide' | 'valueEv' | 'valueEvPct' | 'valueKelly';

export interface ValueColumnInfo {
  id: ValueColumnId;
  head: string;
  numeric: boolean;
}

/** The value columns, in order; the grid puts them after "Mine". */
export const VALUE_COLUMN_INFO: readonly ValueColumnInfo[] = [
  { id: 'valueSide', head: 'Buy', numeric: false },
  { id: 'valueEv', head: 'EV/ct', numeric: true },
  { id: 'valueEvPct', head: 'EV %', numeric: true },
  { id: 'valueKelly', head: 'Kelly', numeric: true },
];

export const isValueColumn = (id: string): id is ValueColumnId => VALUE_COLUMN_INFO.some((c) => c.id === id);

/** A value column's heading note, which names the basis in use. */
export function valueColumnNote(id: ValueColumnId, basis: ValueBasis): string {
  const against = `Worked against ${BASIS_WORDS[basis]} (the switch above the rows), after taker fees, for the better side of the market.`;
  if (id === 'valueSide') return `The side worth more per contract to buy now: YES at the best ask, or NO at the best NO ask. ${against} When both are negative the better one is shown greyed.`;
  if (id === 'valueEv') return `Expected value per contract, in cents, at the reference size (a setting). ${against} A lower bound, as the fee is a bound.`;
  if (id === 'valueEvPct') return `Expected value as a share of the cost with fees. ${against}`;
  return `Fractional-Kelly size in contracts and dollars, ${KELLY_CAPS_NOTE}. It shows only when you hold nothing in this event, a bankroll is known and the edge is positive; otherwise it says why. ${against}`;
}

/** What the value cells of a row show, and what the row's popover is drawn from. */
export interface ValueRowCells {
  text: Record<ValueColumnId, string>;
  /** The hover note of each cell. */
  title: Record<ValueColumnId, string>;
  /** The shown side's expected value isn't above zero: the cells are drawn greyed. */
  muted: boolean;
  /** Which side is shown, if any. */
  side: ValueSide | null;
  /** Both sides' figures on this basis, for the popover. */
  detail: BasisValues;
  basis: ValueBasis;
  /** Everything the cells and the popover show: a push that leaves it the same needn't redraw the row. */
  key: string;
}

/** The four cells of a row for one basis. */
export function valueCells(values: BasisValues, basis: ValueBasis): ValueRowCells {
  const side = betterSide(values);
  const key = `${basis}\u0002${JSON.stringify(values)}`;
  if (side === null) {
    const why = `Not shown: ${whyNothing(values)}.`;
    return { text: { valueSide: NONE, valueEv: NONE, valueEvPct: NONE, valueKelly: NONE }, title: { valueSide: why, valueEv: why, valueEvPct: why, valueKelly: why }, muted: false, side: null, detail: values, basis, key };
  }
  const v = values[side];
  const other = values[OTHER[side]];
  const name = SIDE_NAME[side];
  const muted = hasNoEdge(v);
  const kelly = kellyCell(v.kelly, muted);
  const ev = v.ev.kind === 'value' ? v.ev.value : null;
  const evWhy = v.ev.kind === 'withheld' ? `Expected value not shown: ${reasonPhrase(v.ev.reason)}.` : '';
  const otherEv = evNumber(other);
  const versus =
    ev !== null && otherEv !== null
      ? `Buying ${SIDE_NAME[OTHER[side]]} is worth ${evCentsText(otherEv)} a contract.`
      : ev !== null
        ? `Buying ${SIDE_NAME[OTHER[side]]} has no expected value: ${sideWhy(other) || 'none'}.`
        : '';
  const title: Record<ValueColumnId, string> = {
    valueSide: `Buy ${name}: ${ev !== null ? `${evCentsText(ev.perContract)} a contract against ${BASIS_WORDS[basis]}. ${versus}` : `${evWhy}${otherEv !== null ? ` Buying ${SIDE_NAME[OTHER[side]]} is worth ${evCentsText(otherEv)} a contract, but this side has a Kelly size.` : ''}`}${muted && otherEv !== null && otherEv <= 0 ? ' No edge on either side.' : ''}`.trim(),
    valueEv:
      ev === null
        ? evWhy
        : `Buying ${contractsText(ev.quantity)} of ${name} at an average ${priceText(ev.price)} costs ${exactDollarsText(ev.cost)} with the fee bound. Expected value ${signedDollarsText(ev.perContract)} a contract. A lower bound.`,
    valueEvPct: ev === null ? evWhy : `Expected value as a share of the ${exactDollarsText(ev.cost)} cost with fees. A lower bound.`,
    valueKelly: kelly.title,
  };
  return {
    text: {
      valueSide: `Buy ${name}`,
      valueEv: ev === null ? NONE : evCentsText(ev.perContract),
      valueEvPct: ev === null ? NONE : evPercentText(ev.percent),
      valueKelly: kelly.text,
    },
    title,
    muted,
    side,
    detail: values,
    basis,
    key,
  };
}

/**
 * What a value column sorts by, on the chosen basis: the shown side's name, its expected value per contract, its percentage, and its
 * Kelly dollars. Undefined (sorted last either way) when the row shows nothing for it.
 */
export function valueSortValue(id: ValueColumnId, values: BasisValues): string | number | undefined {
  const side = betterSide(values);
  if (side === null) return undefined;
  const v = values[side];
  if (id === 'valueSide') return `Buy ${SIDE_NAME[side]}`;
  if (id === 'valueEv') return v.ev.kind === 'value' ? v.ev.value.perContract : undefined;
  if (id === 'valueEvPct') return v.ev.kind === 'value' ? v.ev.value.percent : undefined;
  // A size of 0 is the cell's "too small": a word, so it sorts as nothing, like the other words.
  return v.kelly.kind === 'value' && !hasNoEdge(v) && v.kelly.value.quantity > 0 ? v.kelly.value.cost : undefined;
}

// ---- The popover -------------------------------------------------------------------------------------------------------------

export type DetailKey = 'buy' | 'price' | 'size' | 'cost' | 'probability' | 'ev' | 'evPct' | 'kelly' | 'fullKelly' | 'stake' | 'bankroll';

export interface DetailRow {
  key: DetailKey;
  label: string;
  text: string;
}

export interface DetailSide {
  side: ValueSide;
  /** The side the row shows. */
  better: boolean;
  rows: DetailRow[];
}

export interface ValueDetail {
  heading: string;
  sides: DetailSide[];
  /** One line under the sides: what the figures are. */
  note: string;
}

/** One side's rows: the core's pricing (packages/core/src/pricing) table of rows (Buy, Price, Size, Cost with fees, Probability, Expected value per contract, EV%), then Kelly. */
function detailRows(side: ValueSide, v: SideValues): DetailRow[] {
  const rows: DetailRow[] = [{ key: 'buy', label: 'Buy', text: SIDE_NAME[side] }];
  if (v.ev.kind === 'value') {
    const e: ExpectedValueView = v.ev.value;
    rows.push(
      { key: 'price', label: 'Price', text: priceText(e.price) },
      { key: 'size', label: 'Size', text: contractsText(e.quantity) },
      { key: 'cost', label: 'Cost with fees', text: exactDollarsText(e.cost) },
      { key: 'probability', label: 'Probability', text: probabilityText(v.probability) },
      { key: 'ev', label: 'Expected value per contract', text: signedDollarsText(e.perContract) },
      { key: 'evPct', label: 'EV %', text: evPercentText(e.percent) },
    );
  } else {
    rows.push(
      { key: 'probability', label: 'Probability', text: probabilityText(v.probability) },
      { key: 'ev', label: 'Expected value per contract', text: withheldText(v.ev.reason) },
    );
  }
  const noEdge = hasNoEdge(v);
  const kelly = kellyCell(v.kelly, noEdge);
  // The popover has room for the full words, not the cell's short ones.
  rows.push({ key: 'kelly', label: 'Kelly size', text: kelly.long });
  if (!noEdge && v.kelly.kind === 'value' && v.kelly.value.quantity > 0) {
    const k = v.kelly.value;
    rows.push(
      { key: 'fullKelly', label: 'Full Kelly / used', text: `${fractionText(k.fullKelly)} / ${fractionText(k.usedFraction)}` },
      { key: 'stake', label: 'Stake', text: exactDollarsText(k.stake) },
      { key: 'bankroll', label: 'Bankroll', text: dollarsText(k.bankroll) },
    );
  }
  return rows;
}

/** Both sides of a market in full, on one basis. `label` names the market. */
export function valueDetail(values: BasisValues, basis: ValueBasis, label: string): ValueDetail {
  const better = betterSide(values);
  return {
    heading: `${label}: value against ${basis === 'fair' ? 'Fair' : 'Mine'}`,
    sides: (['yes', 'no'] as const).map((side) => ({ side, better: better === side, rows: detailRows(side, values[side]) })),
    note: `Worked against ${BASIS_WORDS[basis]}, after taker fees at the reference size. Expected value is a lower bound, as the fee is a bound. Kelly's size comes ${KELLY_CAPS_NOTE}.`,
  };
}

// ---- The account line --------------------------------------------------------------------------------------------------------

export type AccountTone = 'normal' | 'secondary' | 'warning';

export interface AccountPart {
  text: string;
  tone: AccountTone;
  title: string;
}

/**
 * The bankroll Kelly uses and where it came from: never a number from an earlier read
 * presented as current. The core sends a portfolio bankroll only from a read that succeeded, so a portfolio bankroll is taken only while
 * the read is `read`; after a failed read the old value is not printed.
 */
export function bankrollPart(account: Pick<EventAccount, 'portfolio' | 'bankroll' | 'settings'>): AccountPart {
  const { portfolio, bankroll } = account;
  if (account.settings === 'reading') {
    return { text: 'Reading your settings…', tone: 'secondary', title: 'Expected value and Kelly wait until your settings have been read, because they are worked out from them.' };
  }
  if (bankroll?.source === 'typed') {
    return { text: `Bankroll ${dollarsText(bankroll.value)} typed`, tone: 'normal', title: 'The bankroll you typed in Settings. Kelly sizes against it, and the portfolio value is not used.' };
  }
  if (bankroll?.source === 'portfolio' && portfolio.state === 'read') {
    const read = portfolio.readAt === null ? '' : `, read ${clockText(portfolio.readAt)}`;
    return {
      text: `Portfolio ${dollarsText(bankroll.value)}${read}`,
      tone: 'normal',
      title: "Kalshi's portfolio value (cash plus positions). Kelly sizes against it, as no bankroll is typed in Settings.",
    };
  }
  if (portfolio.state === 'no-key') return { text: 'Bankroll: needs the read key', tone: 'warning', title: "improvedbroccoli reads Kalshi's portfolio value with the read key. Without it, type a bankroll in Settings." };
  if (portfolio.state === 'failed') return { text: "Bankroll: the portfolio value couldn't be read", tone: 'warning', title: 'The read failed, so Kelly shows no size. Refresh tries again; or type a bankroll in Settings.' };
  if (portfolio.state === 'reading') return { text: 'Bankroll: reading the portfolio value…', tone: 'secondary', title: "Kelly shows no size until the portfolio value is read, unless you type a bankroll in Settings." };
  return { text: 'No bankroll', tone: 'warning', title: 'No bankroll is typed in Settings and the portfolio value is not known, so Kelly shows no size.' };
}

/** The positions in this event and what they mean for Kelly. */
export function positionsPart(account: Pick<EventAccount, 'positions'>): AccountPart {
  const { positions } = account;
  const read = positions.readAt === null ? '' : `, read ${clockText(positions.readAt)}`;
  if (positions.state === 'no-key') return { text: 'Needs the read key', tone: 'warning', title: 'improvedbroccoli reads your positions with the read key. Without them Kelly shows no size, even with a typed bankroll.' };
  if (positions.state === 'failed') return { text: "Positions couldn't be read", tone: 'warning', title: 'Kelly shows no size until your positions in this event have been read. Refresh tries again.' };
  if (positions.state === 'reading') return { text: 'Reading positions…', tone: 'secondary', title: 'Kelly shows no size until your positions in this event have been read.' };
  if (positions.holdsAny === true) return { text: `Holds a position: no Kelly size${read}`, tone: 'warning', title: 'You hold a position in this event, so Kelly shows no size (it would size on top of it).' };
  if (positions.holdsAny === false) return { text: `No positions in this event${read}`, tone: 'normal', title: 'Your positions in this event were read and none is held, so Kelly may show a size.' };
  return { text: 'Positions not known yet', tone: 'secondary', title: 'Kelly shows no size until your positions in this event have been read.' };
}

export interface RefreshButton {
  label: string;
  disabled: boolean;
  title: string;
}

/** The Refresh button of the value header: off while its request is out. */
export function refreshButton(out: boolean): RefreshButton {
  return out
    ? { label: 'Refreshing…', disabled: true, title: 'Reading the portfolio value and your positions in this event again.' }
    : { label: 'Refresh', disabled: false, title: 'Read the portfolio value and your positions in this event again now.' };
}

/** What a failed Refresh says (the core's own message, or a plain one). */
export const refreshFailedText = (message: string): string => `Couldn't refresh: ${message}`;

/** What the grid says when a Refresh comes back with both reads failed. */
export const refreshBothFailedText = "Couldn't refresh: neither the portfolio value nor your positions could be read";
