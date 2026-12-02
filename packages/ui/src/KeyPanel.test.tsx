import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Environment, KeyStatus, KeysApi } from '@improvedbroccoli/protocol';
import { KeyPanel, perpsSubaccountSuccessText, progressFor } from './KeyPanel';
import { outcomeText } from './key-panel-text';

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
  makePerpsSubaccount: async () => ({ ok: false, message: 'no' }),
  openAttestationPage: async () => undefined,
  onChange: () => () => undefined,
  onProgress: () => () => undefined,
});

function render(status: KeyStatus | null, environment: Environment = 'production', keys: KeysApi | null = fakeKeys()): string {
  return renderToStaticMarkup(
    <KeyPanel keys={keys ?? undefined} status={status} latest={() => status} onStatus={() => undefined} onRecheck={() => undefined} environment={environment} />,
  );
}

/** The `<button>` whose text is `text`, as markup. */
const button = (html: string, text: string): string => {
  const m = new RegExp(`<button[^>]*>${text}</button>`).exec(html);
  if (m === null) throw new Error(`no ${text} button`);
  return m[0];
};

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

  it('offers "Check again" while the status is unknown, and says so when the window has no key setup', () => {
    expect(render(null)).toContain('Check again');
    expect(render(STATUS, 'production', null)).toContain('This window has no key setup.');
  });

  it('shows no key text: only fingerprints and fixed words', () => {
    expect(render(STATUS)).not.toMatch(/BEGIN|PRIVATE KEY|signature/i);
  });

  describe('the perps subaccount part (decision 50, 117a)', () => {
    it('offers its own key ID field and Make perps subaccount, disabled while the field is empty, before the subaccount is made', () => {
      const html = render(STATUS);
      expect(html).toContain('Perps subaccount');
      expect(html).toContain('<input type="text" aria-label="Full-access key ID for the perps subaccount"');
      expect(button(html, 'Make perps subaccount')).toContain('disabled');
      expect(html).toContain('deletes the full-access key on Kalshi');
      expect(html).not.toContain('Perps subaccount: made');
    });

    it('offers it while the status is unknown too', () => {
      expect(render(null)).toContain('Make perps subaccount');
    });

    it('shows "made" with the number once the status carries it, and no field or button', () => {
      const html = render({ ...STATUS, perpsSubaccount: 7 });
      expect(html).toContain('Perps subaccount: made (number 7)');
      expect(html).not.toContain('Make perps subaccount');
      expect(html).not.toContain('Full-access key ID for the perps subaccount');
    });

    it("words the outcome as the key setup's: the number on success, the one-off key left, and the failure's message", () => {
      const made = { ...STATUS, perpsSubaccount: 3 };
      expect(outcomeText({ ok: true, status: made }, perpsSubaccountSuccessText)).toBe('Perps subaccount 3 made.');
      expect(outcomeText({ ok: true, status: made, setupKeyLeft: true }, perpsSubaccountSuccessText)).toMatch(/^Perps subaccount 3 made\. The full-access key you used may still be on Kalshi/);
      expect(outcomeText({ ok: false, message: 'Cancelled.' }, perpsSubaccountSuccessText)).toBe('Cancelled.');
      expect(perpsSubaccountSuccessText(STATUS)).toBe('Perps subaccount made.');
    });

    it("shows a running action's progress under its own part only", () => {
      expect(progressFor('perps', 'perps', 'Making the subaccount…')).toBe('Making the subaccount…');
      expect(progressFor('setup', 'perps', 'Making the subaccount…')).toBeNull();
      expect(progressFor('remove', 'perps', 'Making the subaccount…')).toBeNull();
      expect(progressFor('setup', 'setup', 'Checking the key…')).toBe('Checking the key…');
      expect(progressFor('perps', 'setup', 'Checking the key…')).toBeNull();
      expect(progressFor('perps', 'perps', null)).toBeNull();
      expect(progressFor('perps', null, 'stale')).toBeNull();
    });
  });
});
