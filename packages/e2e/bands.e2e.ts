/**
 * The status markers in the status line at the bottom of the window (docs/stopping.md, "The status markers"; Kenning's decision 50): no environment marker (production is the only one), the
 * simulated-Kalshi band, the keys band for each capability and a status with a problem, and the live feed band for each feed state.
 * The page's own words and roles: each band is `role="status"` with the label the page gives it (App.tsx). Synthetic values only.
 */
import type { Page } from '@playwright/test';
import type { Environment, FeedState, KeyStatus } from '@improvedbroccoli/protocol';
import { expect, test } from './fixtures';

/** A KeyStatus as the protocol types it, with made-up values; each test overrides what it is about. */
function keyStatus(over: Partial<KeyStatus> = {}): KeyStatus {
  return {
    environment: 'production',
    capability: 'trading',
    readFingerprint: 'ke01',
    tradingFingerprint: 'ke02',
    attestation: { level: 'ok', expiresAt: null, checkedAt: null },
    problem: null,
    synthetic: false,
    syntheticKeyId: null,
    makesTradingKey: true,
    ...over,
  };
}

// The band's border colours (App.tsx, CAPABILITY_STYLE), as the browser computes them.
const GREEN = 'rgb(111, 207, 143)';
const BLUE = 'rgb(74, 106, 143)';
const GREY = 'rgb(119, 119, 119)';
const RED = 'rgb(255, 123, 123)';
const AMBER_WARNING = 'rgb(255, 159, 67)';
const AMBER_UNKNOWN = 'rgb(232, 199, 102)';
const PURPLE = 'rgb(196, 123, 255)';

const keysBand = (page: Page, words: string) => page.getByRole('status', { name: `Keys: ${words}`, exact: true });
const feedBand = (page: Page, label: string) => page.getByRole('status', { name: `Live feed: ${label}`, exact: true });
const simulatedBand = (page: Page) => page.getByRole('status', { name: 'SIMULATED KALSHI', exact: true });

async function load(page: Page, desk: { flush(): Promise<void> }): Promise<void> {
  await page.goto('/');
  await desk.flush();
}

test.describe('the environment', () => {
  test('production, the only environment: no environment marker, and the live feed first in the status line', async ({ page, desk }) => {
    await load(page, desk);
    await expect(page.getByRole('status', { name: /^Environment:/ })).toHaveCount(0);
    await expect(page.locator('[data-improvedbroccoli-status] > [role="status"]').first()).toHaveAttribute('aria-label', /^Live feed: /);
  });
});

test.describe('the simulated band', () => {
  test('a real run (not synthetic, keys not synthetic): no simulated band', async ({ page, desk }) => {
    await load(page, desk);
    await expect(page.getByRole('status', { name: /^Keys: / })).toBeVisible();
    await expect(simulatedBand(page)).toHaveCount(0);
  });

  test.describe('the core says synthetic', () => {
    test.use({ deskOptions: { synthetic: true } });

    test('main says synthetic with no keys API: the band says SIMULATED KALSHI, whatever the keys say', async ({ page, desk }) => {
      await load(page, desk);
      await expect(simulatedBand(page)).toHaveText('SIMULATED KALSHI');
      await expect(simulatedBand(page)).toHaveCSS('border-bottom-color', PURPLE);
      await expect(keysBand(page, 'KEY STATUS UNKNOWN')).toBeVisible();
    });
  });

  test.describe('the key status says synthetic', () => {
    test.use({ deskOptions: { keys: keyStatus({ synthetic: true, syntheticKeyId: 'fake-key-id' }) } });

    test('a key status that says synthetic shows the band although the core flag is off', async ({ page, desk }) => {
      await load(page, desk);
      await expect(simulatedBand(page)).toHaveText('SIMULATED KALSHI');
      // The keys band still shows what the keys can do.
      await expect(keysBand(page, 'TRADING')).toBeVisible();
    });

    test('the status turning real takes the simulated band away', async ({ page, desk }) => {
      await load(page, desk);
      await expect(simulatedBand(page)).toBeVisible();
      await desk.setKeys(keyStatus({ synthetic: false, syntheticKeyId: null }));
      await expect(simulatedBand(page)).toHaveCount(0);
      await expect(keysBand(page, 'TRADING')).toBeVisible();
    });
  });
});

test.describe('the keys band', () => {
  test('no keys API (no status): KEY STATUS UNKNOWN, in amber', async ({ page, desk }) => {
    await load(page, desk);
    const band = keysBand(page, 'KEY STATUS UNKNOWN');
    await expect(band).toHaveText('KEY STATUS UNKNOWN');
    await expect(band).toHaveCSS('border-bottom-color', AMBER_UNKNOWN);
  });

  test.describe('trading', () => {
    test.use({ deskOptions: { keys: keyStatus({ capability: 'trading' }) } });

    test('trading keys: TRADING, in green', async ({ page, desk }) => {
      await load(page, desk);
      const band = keysBand(page, 'TRADING');
      await expect(band).toHaveText('KEYS: TRADING');
      await expect(band).toHaveCSS('border-bottom-color', GREEN);
    });

    test('a change through the keys API: TRADING becomes READ-ONLY, then PUBLIC DATA ONLY, then KEYS UNAVAILABLE, live', async ({ page, desk }) => {
      await load(page, desk);
      await expect(keysBand(page, 'TRADING')).toBeVisible();

      await desk.setKeys(keyStatus({ capability: 'read-only', tradingFingerprint: null }));
      await expect(keysBand(page, 'READ-ONLY')).toHaveText('KEYS: READ-ONLY');
      await expect(keysBand(page, 'TRADING')).toHaveCount(0);

      await desk.setKeys(keyStatus({ capability: 'public', readFingerprint: null, tradingFingerprint: null }));
      await expect(keysBand(page, 'PUBLIC DATA ONLY')).toHaveText('KEYS: PUBLIC DATA ONLY');
      await expect(keysBand(page, 'READ-ONLY')).toHaveCount(0);

      await desk.setKeys(keyStatus({ capability: 'unavailable', readFingerprint: null, tradingFingerprint: null, problem: 'the keys are unavailable' }));
      await expect(keysBand(page, 'KEYS UNAVAILABLE')).toHaveText('KEYS UNAVAILABLE');
      await expect(keysBand(page, 'PUBLIC DATA ONLY')).toHaveCount(0);
    });
  });

  test.describe('read only', () => {
    test.use({ deskOptions: { keys: keyStatus({ capability: 'read-only', tradingFingerprint: null }) } });

    test('read-only keys: READ-ONLY, in blue', async ({ page, desk }) => {
      await load(page, desk);
      const band = keysBand(page, 'READ-ONLY');
      await expect(band).toHaveText('KEYS: READ-ONLY');
      await expect(band).toHaveCSS('border-bottom-color', BLUE);
    });
  });

  test.describe('public', () => {
    test.use({ deskOptions: { keys: keyStatus({ capability: 'public', readFingerprint: null, tradingFingerprint: null }) } });

    test('no keys: PUBLIC DATA ONLY, in grey', async ({ page, desk }) => {
      await load(page, desk);
      const band = keysBand(page, 'PUBLIC DATA ONLY');
      await expect(band).toHaveText('KEYS: PUBLIC DATA ONLY');
      await expect(band).toHaveCSS('border-bottom-color', GREY);
    });
  });

  test.describe('unavailable', () => {
    test.use({ deskOptions: { keys: keyStatus({ capability: 'unavailable', readFingerprint: null, tradingFingerprint: null, problem: 'the keys are unavailable' }) } });

    test('keys the core can’t use: KEYS UNAVAILABLE, in red', async ({ page, desk }) => {
      await load(page, desk);
      const band = keysBand(page, 'KEYS UNAVAILABLE');
      await expect(band).toHaveText('KEYS UNAVAILABLE');
      await expect(band).toHaveCSS('border-bottom-color', RED);
    });
  });

  test.describe('a problem with trading keys', () => {
    test.use({ deskOptions: { keys: keyStatus({ capability: 'trading', problem: 'the key was not accepted' }) } });

    test('trading keys with a reported problem: the words stay TRADING, the band turns amber, never green', async ({ page, desk }) => {
      await load(page, desk);
      const band = keysBand(page, 'TRADING');
      await expect(band).toHaveText('KEYS: TRADING');
      await expect(band).toHaveCSS('border-bottom-color', AMBER_WARNING);
      await expect(band).not.toHaveCSS('border-bottom-color', GREEN);
    });

    test('the problem clearing through the keys API: the band goes back to green', async ({ page, desk }) => {
      await load(page, desk);
      await expect(keysBand(page, 'TRADING')).toHaveCSS('border-bottom-color', AMBER_WARNING);
      await desk.setKeys(keyStatus({ capability: 'trading', problem: null }));
      await expect(keysBand(page, 'TRADING')).toHaveCSS('border-bottom-color', GREEN);
    });
  });

  test.describe('a problem with read-only keys', () => {
    test.use({ deskOptions: { keys: keyStatus({ capability: 'read-only', tradingFingerprint: null, problem: 'the key was not accepted' }) } });

    test('read-only keys with a reported problem: the words stay READ-ONLY, the band is amber, not blue', async ({ page, desk }) => {
      await load(page, desk);
      const band = keysBand(page, 'READ-ONLY');
      await expect(band).toHaveText('KEYS: READ-ONLY');
      await expect(band).toHaveCSS('border-bottom-color', AMBER_WARNING);
    });
  });

  test.describe('a status for the other environment', () => {
    test.use({ deskOptions: { keys: keyStatus({ environment: 'demo' as unknown as Environment, capability: 'trading' }) } });

    test('a status that is for another environment, in a production window: KEY STATUS UNKNOWN, never TRADING', async ({ page, desk }) => {
      await load(page, desk);
      await expect(keysBand(page, 'KEY STATUS UNKNOWN')).toBeVisible();
      await expect(keysBand(page, 'TRADING')).toHaveCount(0);
    });
  });
});

test.describe('the live feed band', () => {
  // [state, the band's label, its words, its colour, the detail the core gives]. The label is the page's: "Live feed: <words>[, reason][, hint]".
  const cases: Array<{ state: FeedState; label: string; text: RegExp; border: string }> = [
    { state: 'live', label: 'LIVE', text: /^LIVE$/, border: GREEN },
    { state: 'connecting', label: 'CONNECTING', text: /^CONNECTING$/, border: AMBER_UNKNOWN },
    { state: 'reconnecting', label: 'RECONNECTING', text: /^RECONNECTING$/, border: AMBER_UNKNOWN },
    { state: 'no-key', label: 'NO LIVE FEED, no read key', text: /^NO LIVE FEED\s*· no read key$/, border: GREY },
    { state: 'auth-failed', label: 'FEED REFUSED, refused by Kalshi, check the PC\'s clock', text: /^FEED REFUSED\s*· refused by Kalshi\s*· check the PC's clock$/, border: RED },
    { state: 'stopped', label: 'NO LIVE FEED, feed stopped', text: /^NO LIVE FEED\s*· feed stopped$/, border: AMBER_WARNING },
  ];

  for (const c of cases) {
    test(`feed '${c.state}': the band says ${c.label}`, async ({ page, desk }) => {
      await load(page, desk);
      desk.core.setFeed(c.state, `detail for ${c.state}`);
      await desk.flush();

      const band = feedBand(page, c.label);
      await expect(band).toBeVisible();
      await expect(band).toHaveText(c.text);
      await expect(band).toHaveCSS('border-bottom-color', c.border);
      // The core's own words are the band's tooltip.
      await expect(band).toHaveAttribute('title', `detail for ${c.state}`);
    });
  }

  test('the band follows the feed: live, then reconnecting, then live again', async ({ page, desk }) => {
    await load(page, desk);
    desk.core.setFeed('live');
    await desk.flush();
    await expect(feedBand(page, 'LIVE')).toBeVisible();

    desk.core.setFeed('reconnecting', 'the socket closed');
    await desk.flush();
    await expect(feedBand(page, 'RECONNECTING')).toBeVisible();
    await expect(feedBand(page, 'LIVE')).toHaveCount(0);

    desk.core.setFeed('live');
    await desk.flush();
    await expect(feedBand(page, 'LIVE')).toBeVisible();
  });

  test('a core that is not ready: WAITING FOR THE CORE, never LIVE, whatever the feed last said', async ({ page, desk }) => {
    await load(page, desk);
    desk.core.setFeed('live');
    await desk.flush();
    await expect(feedBand(page, 'LIVE')).toBeVisible();

    await desk.setCoreState('restarting');
    await expect(feedBand(page, 'WAITING FOR THE CORE')).toBeVisible();
    await expect(feedBand(page, 'LIVE')).toHaveCount(0);
  });
});
