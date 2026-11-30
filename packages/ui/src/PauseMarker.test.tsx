import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PauseStatus } from '@improvedbroccoli/protocol';
import { PauseBand, PauseMarker } from './PauseMarker';
import { pauseMarker } from './pause-model';

// A server render shows the first paint (effects don't run): the status is not known yet, so every bridge shows nothing.
const render = (api: unknown): string => renderToStaticMarkup(<PauseMarker api={api} />);
const band = (status: PauseStatus | null): string => renderToStaticMarkup(<PauseBand marker={pauseMarker(status)} />);

describe('PauseBand', () => {
  it('shows TRADING PAUSED in amber', () => {
    const html = band('trading');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Pause: TRADING PAUSED"');
    expect(html).toContain('<span>TRADING PAUSED</span>');
    expect(html).toContain('background:#4d4220');
    expect(html).toContain('color:#ffe9a8');
    expect(html).toContain('border:1px solid #e8c766');
  });

  it('shows EXCHANGE PAUSED in red', () => {
    const html = band('exchange');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Pause: EXCHANGE PAUSED"');
    expect(html).toContain('<span>EXCHANGE PAUSED</span>');
    expect(html).toContain('background:#7a1f1f');
    expect(html).toContain('color:#ffe0e0');
    expect(html).toContain('border:1px solid #ff4d4d');
  });

  it('shows no band for none, unknown and a status that is not known', () => {
    for (const status of ['none', 'unknown', null] as const) {
      expect(band(status)).toBe('');
    }
  });
});

describe('PauseMarker', () => {
  it('shows nothing when the bridge has no pause status', () => {
    expect(render(undefined)).toBe('');
  });

  it('shows nothing for a malformed pause status', () => {
    for (const api of [null, 'pause', {}, { state: async () => null }]) {
      expect(render(api)).toBe('');
    }
  });

  it('shows nothing on the first paint of a usable pause status, until main answers', () => {
    const html = render({ state: async () => 'trading', onState: () => () => undefined });
    expect(html).toBe('');
    expect(html).not.toContain('PAUSED');
  });
});
