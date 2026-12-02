import { describe, expect, it } from 'vitest';
import { centsText, clockText, clockUntilText, contractsText, dollarsDown, dollarsUp } from './money-text';

describe('money text', () => {
  it('centsText: whole, half and hundredth cents', () => {
    expect(centsText(2500)).toBe('25¢');
    expect(centsText(2550)).toBe('25.5¢');
    expect(centsText(2555)).toBe('25.55¢');
    expect(centsText(2505)).toBe('25.05¢');
    expect(centsText(1)).toBe('0.01¢');
    expect(centsText(9999)).toBe('99.99¢');
    expect(centsText(100)).toBe('1¢');
  });
  it('centsText: a value that is not a price says unknown', () => {
    expect(centsText(Number.NaN)).toBe('unknown');
    expect(centsText(-1)).toBe('unknown');
    expect(centsText(2500.5)).toBe('unknown');
  });
  it('dollarsUp rounds up at the cent', () => {
    expect(dollarsUp(0)).toBe('$0.00');
    expect(dollarsUp(1)).toBe('$0.01');
    expect(dollarsUp(10_000)).toBe('$0.01');
    expect(dollarsUp(10_001)).toBe('$0.02');
    expect(dollarsUp(250_000)).toBe('$0.25');
    expect(dollarsUp(250_001)).toBe('$0.26');
    expect(dollarsUp(1_000_000)).toBe('$1.00');
  });
  it('dollarsDown rounds down at the cent', () => {
    expect(dollarsDown(0)).toBe('$0.00');
    expect(dollarsDown(9_999)).toBe('$0.00');
    expect(dollarsDown(10_000)).toBe('$0.01');
    expect(dollarsDown(259_999)).toBe('$0.25');
    expect(dollarsDown(260_000)).toBe('$0.26');
  });
  it('groups thousands', () => {
    expect(dollarsUp(1_234_567_000_000)).toBe('$1,234,567.00');
    expect(dollarsDown(5_000_000)).toBe('$5.00');
  });
  it('rounds negatives the cautious way: up toward zero for a cost, down away from zero for a gain', () => {
    expect(dollarsUp(-10_001)).toBe('−$0.01');
    expect(dollarsDown(-10_001)).toBe('−$0.02');
    expect(dollarsDown(-10_000)).toBe('−$0.01');
    expect(dollarsUp(-1)).toBe('$0.00');
  });
  it('a money value that is not a whole number says unknown', () => {
    expect(dollarsUp(Number.NaN)).toBe('unknown');
    expect(dollarsDown(Number.POSITIVE_INFINITY)).toBe('unknown');
    expect(dollarsUp(0.5)).toBe('unknown');
  });
  it('contractsText', () => {
    expect(contractsText(100)).toBe('1');
    expect(contractsText(150)).toBe('1.5');
    expect(contractsText(101)).toBe('1.01');
    expect(contractsText(1_000_000)).toBe('10000');
    expect(contractsText(0)).toBe('0');
    expect(contractsText(-5)).toBe('unknown');
  });
});

describe('clock text', () => {
  it('writes the time in the PC’s local time with two digits each', () => {
    expect(clockText(new Date(2026, 10, 22, 9, 3).getTime())).toBe('09:03');
    expect(clockText(new Date(2026, 10, 22, 23, 59, 59).getTime())).toBe('23:59');
    expect(clockText(new Date(2026, 10, 22, 0, 0).getTime())).toBe('00:00');
    for (const odd of [undefined, null, 0, -1, Number.NaN, 'x', 1e300]) expect(clockText(odd)).toBeNull();
  });
  it('clockUntilText adds " tomorrow" only for a later local date than the one given', () => {
    const at = (d: number, h: number, mi: number) => new Date(2026, 10, d, h, mi).getTime();
    expect(clockUntilText(at(22, 9, 15), at(22, 8, 0))).toBe('09:15');
    expect(clockUntilText(at(23, 9, 15), at(22, 11, 0))).toBe('09:15 tomorrow');
    expect(clockUntilText(at(23, 9, 15), at(22, 23, 59))).toBe('09:15 tomorrow');
    expect(clockUntilText(at(23, 9, 15), at(23, 0, 0))).toBe('09:15');
    expect(clockUntilText(at(21, 9, 15), at(22, 8, 0))).toBe('09:15');
    for (const odd of [undefined, null, 0, -1, Number.NaN, 'x', 1e300]) expect(clockUntilText(odd, at(22, 8, 0))).toBeNull();
  });
});
