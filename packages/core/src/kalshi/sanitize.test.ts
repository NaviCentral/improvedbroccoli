import { describe, expect, it } from 'vitest';
import { safeText } from './sanitize';

const nl = String.fromCharCode(10);
const cr = String.fromCharCode(13);

describe('safeText', () => {
  it('makes text one line, and keeps ordinary text as it is', () => {
    expect(safeText('plain text, 123')).toBe('plain text, 123');
    expect(safeText('a' + nl + '[core] FORGED' + cr + 'b')).toBe('a [core] FORGED b');
    expect(safeText(String.fromCharCode(0, 7, 27) + 'x')).toBe('x');
  });

  it('removes text-direction and zero-width characters that could disguise what a line says', () => {
    for (const code of [0x0085, 0x009b, 0x202e, 0x202a, 0x2066, 0x2069, 0x200b, 0x200f, 0xfeff, 0x2028, 0x2029, 0x061c, 0x00ad, 0x180e, 0x115f, 0x3164, 0xfff9, 0xfffb, 0xe0041, 0xe007f]) {
      expect(safeText('ab' + String.fromCodePoint(code) + 'cd')).toBe('ab cd');
    }
  });

  it('cuts to the length given, adds an ellipsis, and bounds the work on huge input', () => {
    expect(safeText('x'.repeat(500), 10)).toBe('x'.repeat(10) + '…');
    expect(safeText('x'.repeat(10), 10)).toBe('x'.repeat(10));
    const started = Date.now();
    expect(safeText('y'.repeat(20_000_000), 50).length).toBe(51);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('never cuts inside a surrogate pair', () => {
    const emoji = String.fromCodePoint(0x1f600);
    const out = safeText(emoji.repeat(30), 5);
    expect(out).toBe(emoji.repeat(5) + '…');
    expect(Array.from(out).every((c) => c === '…' || c === emoji)).toBe(true);
  });
});
