import { describe, expect, it } from 'vitest';
import { axisPriceText, depthText, priceText, shortSizeText, sideLabelText, sizeText, spreadText } from './book-format';

describe('priceText', () => {
  it('shows a missing price as a dash', () => {
    expect(priceText(null)).toBe('–');
  });

  it('shows 0 and the smallest unit', () => {
    expect(priceText(0)).toBe('0%');
    expect(priceText(1)).toBe('0.01%');
    expect(priceText(5)).toBe('0.05%');
  });

  it('shows whole cents without decimals', () => {
    expect(priceText(4100)).toBe('41%');
    expect(priceText(10000)).toBe('100%');
  });

  it('shows part cents with only the decimals they need', () => {
    expect(priceText(4150)).toBe('41.5%');
    expect(priceText(4125)).toBe('41.25%');
    expect(priceText(1234)).toBe('12.34%');
  });

  it('rounds a fraction of a unit to two decimals of a percentage point', () => {
    expect(priceText(4125.4)).toBe('41.25%');
    expect(priceText(4125.6)).toBe('41.26%');
  });
});

describe('axisPriceText', () => {
  it('writes percentage points with only the decimals needed', () => {
    expect(axisPriceText(0)).toBe('0%');
    expect(axisPriceText(41)).toBe('41%');
    expect(axisPriceText(41.5)).toBe('41.5%');
    expect(axisPriceText(100)).toBe('100%');
  });

  it('rounds to two decimals', () => {
    expect(axisPriceText(41.256)).toBe('41.26%');
    expect(axisPriceText(41.254)).toBe('41.25%');
  });
});

describe('sizeText', () => {
  it('converts 0.01-contract units to contracts', () => {
    expect(sizeText(0)).toBe('0');
    expect(sizeText(1)).toBe('0.01');
    expect(sizeText(100)).toBe('1');
    expect(sizeText(150)).toBe('1.5');
    expect(sizeText(12345)).toBe('123.45');
  });

  it('adds thousands separators', () => {
    expect(sizeText(100000)).toBe('1,000');
    expect(sizeText(123456)).toBe('1,234.56');
    expect(sizeText(12345678)).toBe('123,456.78');
    expect([depthText(3370), depthText(1411748), depthText(70), depthText(0), depthText(12345678)]).toEqual(['33', '14,117', '<1', '0', '123k']); // whole contracts, rounded down
  });
});

describe('shortSizeText', () => {
  it('shows small sizes in full, to two decimals under 10 contracts', () => {
    expect(shortSizeText(0)).toBe('0');
    expect(shortSizeText(1)).toBe('0.01');
    expect(shortSizeText(250)).toBe('2.5');
    expect(shortSizeText(999)).toBe('9.99');
  });

  it('shows sizes from 10 to 999 contracts as whole contracts', () => {
    expect(shortSizeText(1000)).toBe('10');
    expect(shortSizeText(1234)).toBe('12');
    expect(shortSizeText(35900)).toBe('359');
  });

  it('writes thousands with k to one decimal', () => {
    expect(shortSizeText(150000)).toBe('1.5k');
    expect(shortSizeText(123456)).toBe('1.2k');
    expect(shortSizeText(99949999)).toBe('999.5k');
  });

  it('writes a value that rounds up to 1,000 as 1k, never "1000"', () => {
    expect(shortSizeText(100000)).toBe('1k');
    expect(shortSizeText(99950)).toBe('1k'); // 999.5 contracts
    expect(shortSizeText(99996)).toBe('1k'); // 999.96 contracts
  });

  it('writes millions with M to one decimal', () => {
    expect(shortSizeText(100000000)).toBe('1M');
    expect(shortSizeText(230000000)).toBe('2.3M');
    expect(shortSizeText(1234500000)).toBe('12.3M');
  });

  it('writes a value that rounds up to a million as 1M, never "1000k"', () => {
    expect(shortSizeText(99999900)).toBe('1M'); // 999,999 contracts
  });
});

describe('sideLabelText', () => {
  it('names the side and its size', () => {
    expect(sideLabelText('Asks', 35900)).toBe('Asks · 359');
    expect(sideLabelText('Bids', 150000)).toBe('Bids · 1.5k');
  });

  it('says none for an empty side, whether null or not positive', () => {
    expect(sideLabelText('Asks', null)).toBe('Asks · none');
    expect(sideLabelText('Bids', 0)).toBe('Bids · none');
    expect(sideLabelText('Bids', -5)).toBe('Bids · none');
  });

  it('shows the smallest positive size rather than none', () => {
    expect(sideLabelText('Asks', 1)).toBe('Asks · 0.01');
  });
});

describe('spreadText', () => {
  it('writes points, singular only for exactly one', () => {
    expect(spreadText(100)).toBe('1 pt');
    expect(spreadText(200)).toBe('2 pts');
    expect(spreadText(150)).toBe('1.5 pts');
    expect(spreadText(125)).toBe('1.25 pts');
    expect(spreadText(101)).toBe('1.01 pts');
  });

  it('writes a zero or sub-point spread in the plural', () => {
    expect(spreadText(0)).toBe('0 pts');
    expect(spreadText(1)).toBe('0.01 pts');
  });
});
