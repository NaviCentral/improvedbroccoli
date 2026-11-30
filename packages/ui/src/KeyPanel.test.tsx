import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Environment, KeyStatus, KeysApi } from '@improvedbroccoli/protocol';
import { KeyPanel } from './KeyPanel';

// A server render shows the first paint (effects don't run): what a status brings, with the form idle.
const STATUS: KeyStatus = {
  environment: 'production',
  capability: 'trading',
  readFingerprint: 'ab12',
  tradingFingerprint: 'cd34',
  attestation: { level: 'ok', expiresAt: 1_800_000_000, checkedAt: 1_790_000_000 },
  problem: null,
  synthetic: false,
  syntheticKeyId: null,
  makesTradingKey: true,
};

const fakeKeys = (): KeysApi => ({
  status: async () => STATUS,
  bootstrap: async () => ({ ok: false, message: 'no' }),
  remove: async () => ({ ok: false, message: 'no' }),
  openAttestationPage: async () => undefined,
  onChange: () => () => undefined,
  onProgress: () => () => undefined,
});

function render(status: KeyStatus | null, environment: Environment = 'production', keys: KeysApi | null = fakeKeys()): string {
  return renderToStaticMarkup(
    <KeyPanel keys={keys ?? undefined} status={status} latest={() => status} onStatus={() => undefined} onRecheck={() => undefined} environment={environment} />,
  );
}

describe('KeyPanel', () => {
  it('shows the fingerprints, the location verification, the key setup form and the removal button', () => {
    const html = render(STATUS);
    expect(html).toContain('Read key …ab12');
    expect(html).toContain('Trading key …cd34');
    expect(html).toContain('Location verification: verified until 2027-01-15 UTC');
    expect(html).toContain('aria-label="Full-access key ID"');
    expect(html).toContain('Set up keys');
    expect(html).toContain('Remove keys from this computer');
  });

  it('has no step sections: no subaccount setup or return', () => {
    const html = render(STATUS);
    expect(html).not.toMatch(/subaccount|one-off/i);
  });

  it('offers "Check again" while the status is unknown, and says so when the window has no key setup', () => {
    expect(render(null)).toContain('Check again');
    expect(render(STATUS, 'production', null)).toContain('This window has no key setup.');
  });

  it('shows no key text: only fingerprints and fixed words', () => {
    expect(render(STATUS)).not.toMatch(/BEGIN|PRIVATE KEY|signature/i);
  });
});
