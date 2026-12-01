// The shard funding's line at the top of the account section, as a script against the fake core: kept (set by the script), stopped
// (a press of the kill switch under way) and off. The core's status is set with `desk.core.trading.setFunding`. The page's own words and roles; no sleeps.
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { FAKE_FUNDING_KEPT } from '@improvedbroccoli/fake-core';
import { expect, test } from './fixtures';

const account = (page: Page) => page.getByRole('region', { name: 'Account: orders and positions' });

async function load(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await expect(account(page).getByText(/^As of /)).toBeVisible();
}

test('the funding line shows the shards’ cash and what was moved today, then that moves are stopped, then that funding is off', async ({ page, desk }) => {
  await load(page, desk);
  const line = account(page).getByTestId('funding');

  // Kept: every funded shard at or above its floor.
  desk.core.trading.setFunding(FAKE_FUNDING_KEPT);
  await expect(line).toHaveText('Funding on: shard 0 $120.50 · shard 2 $15.25 (floor $10.00) · shard 3 $10.00 (floor $10.00) · moved today $25.00 of $100.00');

  // Stopped while a press of the kill switch is under way.
  desk.core.trading.setFunding({ ...FAKE_FUNDING_KEPT, state: 'stopped', stopReason: 'stopping' });
  await desk.flush();
  await expect(line).toHaveText('Funding stopped (a press of the kill switch)');

  // Off: no money key.
  desk.core.trading.setFunding({ ...FAKE_FUNDING_KEPT, state: 'off' });
  await desk.flush();
  await expect(line).toHaveText('Funding off: improvedbroccoli’s key can’t move cash between shards, or the account isn’t the primary one (set up the keys again to turn it on)');

  // No funding object in the core: no line at all.
  desk.core.trading.setFunding(null);
  await desk.flush();
  await expect(line).toHaveCount(0);
});
