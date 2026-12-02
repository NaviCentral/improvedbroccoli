/**
 * The pause marker at the bottom of the window (docs/stopping.md, "The status markers"; KaDesk's decision 62 point 4): a chip with role "status"
 * and an aria-label that says which of Kalshi's pauses is on, and nothing when none is. Synthetic states only. `desk.setPause` sets the
 * state directly, as a broadcast of main's would.
 */
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

const pauseBand = (page: Page, text: string) => page.getByRole('status', { name: `Pause: ${text}`, exact: true });
const anyPauseBand = (page: Page) => page.getByRole('status', { name: /^Pause: / });

test.describe('the pause marker', () => {
  test.describe('an exchange pause', () => {
    test.use({ deskOptions: { pause: 'exchange' } });

    test('says EXCHANGE PAUSED, and nothing once Kalshi is out of it', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(pauseBand(page, 'EXCHANGE PAUSED')).toHaveText('EXCHANGE PAUSED');

      await desk.setPause('none');
      await expect(anyPauseBand(page)).toHaveCount(0);
    });
  });

  test.describe('a trading pause', () => {
    test.use({ deskOptions: { pause: 'trading' } });

    test('says TRADING PAUSED, and the exchange pause replaces it when it comes', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(pauseBand(page, 'TRADING PAUSED')).toHaveText('TRADING PAUSED');

      await desk.setPause('exchange');
      await expect(pauseBand(page, 'EXCHANGE PAUSED')).toBeVisible();
      await expect(pauseBand(page, 'TRADING PAUSED')).toHaveCount(0);
    });
  });

  test.describe('no pause', () => {
    test.use({ deskOptions: { pause: 'none' } });

    test('shows no marker, and TRADING PAUSED when a pause starts', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(anyPauseBand(page)).toHaveCount(0);

      await desk.setPause('trading');
      await expect(pauseBand(page, 'TRADING PAUSED')).toBeVisible();
    });

    test("a status that can't be read ('unknown') clears a pause and shows nothing", async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await desk.setPause('trading');
      await expect(pauseBand(page, 'TRADING PAUSED')).toBeVisible();

      await desk.setPause('unknown');
      await expect(anyPauseBand(page)).toHaveCount(0);
    });
  });

  test('a bridge without a pause status shows nothing', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(page.getByRole('status', { name: /^Keys: / })).toBeVisible();
    await expect(anyPauseBand(page)).toHaveCount(0);
  });
});
