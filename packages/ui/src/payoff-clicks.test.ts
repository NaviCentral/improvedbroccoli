import { describe, expect, it } from 'vitest';
import { clickAction, clickNeeds, clickSide, clickTitle, FALLBACK_QUANTITY, priceCellTitle, referenceQuantity, type PriceCell } from './payoff-clicks';

describe('the side a price cell buys', () => {
  it('buys its own side at an ask and the other side at a bid', () => {
    expect(clickSide('yesAsk')).toBe('yes');
    expect(clickSide('yesBid')).toBe('no');
    expect(clickSide('noAsk')).toBe('no');
    expect(clickSide('noBid')).toBe('yes');
  });

  it('names the side it buys in the tooltip', () => {
    const cells: PriceCell[] = ['yesBid', 'yesAsk', 'noBid', 'noAsk'];
    for (const cell of cells) {
      const word = clickSide(cell) === 'yes' ? 'YES' : 'NO';
      expect(clickTitle(cell)).toContain(`buy ${word} `);
      expect(clickTitle(cell)).not.toContain(`buy ${word === 'YES' ? 'NO' : 'YES'} `);
    }
  });

  it('says in the tooltip that the leg takes Shift', () => {
    expect(clickTitle('yesAsk')).toBe('Shift+click: add buy YES to the Payoff panel');
  });
});

describe('what a click on a price cell does', () => {
  it('fills the ticket on a plain click', () => {
    expect(clickAction(false)).toBe('fill');
  });

  it('adds a leg on a Shift+click', () => {
    expect(clickAction(true)).toBe('leg');
  });
});

describe('the price cell tooltip', () => {
  const fill = "Click: set the Market panel's ticket to buy YES at 52¢ (sends nothing)";

  it('adds the Shift+click line to the ticket line', () => {
    expect(priceCellTitle(fill, 'noAsk', null)).toBe(`${fill}\nShift+click: add buy NO to the Payoff panel`);
  });

  it('keeps the cell\'s own note last, and drops an empty one', () => {
    expect(priceCellTitle(fill, 'yesAsk', 'Book not live')).toBe(`${fill}\n${clickTitle('yesAsk')}\nBook not live`);
    expect(priceCellTitle(fill, 'yesAsk', '')).toBe(`${fill}\n${clickTitle('yesAsk')}`);
  });
});

describe('the YES price a price cell needs', () => {
  it('needs the YES bid for the YES bid and the NO ask, and the YES ask for the YES ask and the NO bid', () => {
    expect(clickNeeds('yesBid')).toBe('bid');
    expect(clickNeeds('noAsk')).toBe('bid');
    expect(clickNeeds('yesAsk')).toBe('ask');
    expect(clickNeeds('noBid')).toBe('ask');
  });
});

describe('the size a click adds', () => {
  it('uses the reference size when it is a positive whole number', () => {
    expect(referenceQuantity(250)).toBe(250);
    expect(referenceQuantity(1)).toBe(1);
  });

  it('falls back to one contract for anything else', () => {
    expect(FALLBACK_QUANTITY).toBe(100);
    for (const bad of [0, -100, 1.5, '200', undefined, null, NaN, Infinity]) expect(referenceQuantity(bad)).toBe(FALLBACK_QUANTITY);
  });
});
