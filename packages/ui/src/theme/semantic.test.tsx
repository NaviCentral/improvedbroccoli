import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SideWords, signTone, statusTone } from './semantic';

describe("the owner's colour scheme (2026-11-25)", () => {
  it('colours a signed money text by its sign, and leaves zero and "—" alone', () => {
    expect(signTone('+$0.12')).toBe('gain');
    expect(signTone('\u2212$0.06')).toBe('loss');
    expect(signTone('-$1.00')).toBe('loss');
    for (const t of ['+$0.00', '$0.00', '\u2014', '$1.32', '']) expect(signTone(t)).toBeNull();
  });

  it('colours YES and NO only as whole words in capitals', () => {
    const out = renderToStaticMarkup(<SideWords text="Buy YES 45¢ × 2 · NO 1 · No figures" />);
    expect(out.match(/<span class="[^"]*">YES<\/span>/)).not.toBeNull();
    expect(out.match(/<span class="[^"]*">NO<\/span>/)).not.toBeNull();
    expect(out).toContain('No figures');
    expect(renderToStaticMarkup(<SideWords text="Nothing here" />)).toBe('Nothing here');
  });

  it('gives status words their tone', () => {
    expect(statusTone('open')).toBe('open');
    expect(statusTone('resting')).toBe('open');
    expect(statusTone('paused')).toBe('warn');
    expect(statusTone('closed, awaiting settlement')).toBe('ended');
    expect(statusTone('settled')).toBe('ended');
    expect(statusTone('Cancelled by improvedbroccoli')).toBe('ended');
    expect(statusTone('refused')).toBe('error');
    expect(statusTone('Fair')).toBeNull();
  });
});
