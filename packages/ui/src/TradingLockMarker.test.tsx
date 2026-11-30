import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TradingLockState } from '@improvedbroccoli/protocol';
import { TradingLockBand, TradingLockMarker } from './TradingLockMarker';
import { lockMarker } from './trading-lock-model';

// A server render shows the first paint (effects don't run): the state is not known yet, so a bridge with a lock shows LOCK STATUS UNKNOWN too.
const render = (api: unknown): string => renderToStaticMarkup(<TradingLockMarker api={api} />);
const band = (state: TradingLockState | null): string => renderToStaticMarkup(<TradingLockBand marker={lockMarker(state)} disabled={state?.saving === true} />);

describe('TradingLockBand', () => {
  it('shows LOCKED in red', () => {
    const html = band({ locked: true, saving: false });
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="Trading lock: LOCKED. Click to unlock trading."');
    expect(html).toContain('<span>LOCKED</span>');
    expect(html).not.toContain('disabled');
    expect(html).toContain('background:#7a1f1f');
    expect(html).toContain('color:#ffe0e0');
    expect(html).toContain('border:1px solid #ff4d4d');
  });

  it('shows LOCKED · SAVING in red', () => {
    const html = band({ locked: true, saving: true });
    expect(html).toContain('aria-label="Trading lock: LOCKED · SAVING"');
    expect(html).toContain('disabled');
    expect(html).toContain('<span>LOCKED · SAVING</span>');
    expect(html).toContain('background:#7a1f1f');
    expect(html).toContain('border:1px solid #ff4d4d');
  });

  it('shows LOCK STATUS UNKNOWN in amber', () => {
    const html = band(null);
    expect(html).toContain('aria-label="Trading lock: LOCK STATUS UNKNOWN"');
    expect(html).toContain('disabled');
    expect(html).toContain('<span>LOCK STATUS UNKNOWN</span>');
    expect(html).toContain('background:#4d4220');
    expect(html).toContain('color:#ffe9a8');
    expect(html).toContain('border:1px solid #e8c766');
  });

  it('shows UNLOCKED in green while unlocked, a click locking it, and disabled while the change is saving', () => {
    const html = band({ locked: false, saving: false });
    expect(html).toContain('aria-label="Trading lock: UNLOCKED. Click to lock trading."');
    expect(html).toContain('background:#1f3a24');
    expect(html).not.toContain('disabled');
    expect(band({ locked: false, saving: true })).toContain('disabled');
  });
});

describe('TradingLockMarker', () => {
  it('shows LOCK STATUS UNKNOWN when the bridge has no trading lock', () => {
    const html = render(undefined);
    expect(html).toContain('LOCK STATUS UNKNOWN');
    expect(html).toContain('aria-label="Trading lock: LOCK STATUS UNKNOWN"');
  });

  it('shows LOCK STATUS UNKNOWN for a malformed trading lock', () => {
    for (const api of [null, 'lock', {}, { state: async () => null }]) {
      expect(render(api)).toContain('LOCK STATUS UNKNOWN');
    }
  });

  it('shows LOCK STATUS UNKNOWN on the first paint of a usable trading lock, until main answers', () => {
    const html = render({ state: async () => ({ locked: false, saving: false }), onState: () => () => undefined });
    expect(html).toContain('LOCK STATUS UNKNOWN');
    expect(html).not.toContain('>LOCKED');
  });
});
