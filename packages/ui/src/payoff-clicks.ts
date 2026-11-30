/**
 * Legs added by a click on a bid or an ask: which side a price cell buys, what the cell says about the Shift+click,
 * and the size a click adds. Pure; the store that takes the leg is `payoff-drafts.ts`.
 */

/** The price cells that take a click. The grid's Bid and Ask are the YES bid and ask; the ladder has all four. */
export type PriceCell = 'yesBid' | 'yesAsk' | 'noBid' | 'noAsk';

/** An ask buys its own side, and a bid buys the other: selling one side at its bid is buying the other at its ask. */
export function clickSide(cell: PriceCell): 'yes' | 'no' {
  switch (cell) {
    case 'yesAsk':
      return 'yes';
    case 'yesBid':
      return 'no';
    case 'noAsk':
      return 'no';
    case 'noBid':
      return 'yes';
  }
}

/**
 * Which of the market's YES prices a cell shows, so a cell adds a leg only when that price is there: the YES bid and the NO ask (a
 * dollar less the YES bid) need a YES bid; the YES ask and the NO bid (a dollar less the YES ask) need a YES ask.
 */
export function clickNeeds(cell: PriceCell): 'bid' | 'ask' {
  return cell === 'yesBid' || cell === 'noAsk' ? 'bid' : 'ask';
}

/** The payoff line of the cell's tooltip. */
export function clickTitle(cell: PriceCell): string {
  return `Shift+click: add buy ${clickSide(cell) === 'yes' ? 'YES' : 'NO'} to the Payoff panel`;
}

/** What a click on a price cell does: a plain click fills the ticket; a Shift+click adds a payoff leg (the caller only asks for a cell that has its price). */
export function clickAction(shiftKey: boolean): 'fill' | 'leg' {
  return shiftKey ? 'leg' : 'fill';
}

/**
 * A price cell's tooltip, one line each: what a plain click does (the ticket's words), the Shift+click line, and then the cell's own
 * note (for example that the book isn't live), when it has one.
 */
export function priceCellTitle(fillTitle: string | null, cell: PriceCell, note: string | null | undefined): string {
  return [fillTitle, clickTitle(cell), note || null].filter((line): line is string => line !== null).join('\n');
}

/** One contract, in 0.01-contract units: the size when the reference size setting can't be used. */
export const FALLBACK_QUANTITY = 100;

/**
 * The size a click adds, and a new leg starts at: the reference size setting (`AppSettings.referenceSize`, already in 0.01-contract
 * units), or one contract when it isn't a positive whole number.
 */
export function referenceQuantity(referenceSize: unknown): number {
  return typeof referenceSize === 'number' && Number.isInteger(referenceSize) && referenceSize > 0 ? referenceSize : FALLBACK_QUANTITY;
}
