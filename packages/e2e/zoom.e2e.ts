import { accountTab, expect, stripTab, test } from './fixtures';
import { openSingleMarket } from './trade-setup';

// A section zoomed within the window (Kenning's decision 56): the same section, large and centered over its tab, still working; the ways back.
// The event tab lost its zoom with the chart-first window (decision 54: its sections are the side panel's); the Account tab still zooms its
// three sections (AccountTab.tsx: Status, Account, Track record), so the zoom is tried there.

const TICKER = 'KXFAKE-26NOV22-Z10';

test('a section zooms by its button or a double-click on its heading, still works, and comes back by Escape or the backdrop', async ({ page, desk }) => {
  await openSingleMarket(page, desk, TICKER, { yesBid: 4200, yesAsk: 4600, last: 4400 });
  await stripTab(page, 'Account').click();
  const tab = accountTab(page);
  await expect(tab).toBeVisible();
  const account = tab.locator('[data-section="account"]');
  const positions = account.getByRole('table', { name: 'Positions', exact: true }).locator('tbody tr');
  await expect(positions).toHaveCount(0);
  const small = (await account.boundingBox())!;

  await account.getByRole('button', { name: 'Zoom Account' }).click();
  const pane = (await tab.boundingBox())!;
  const big = (await account.boundingBox())!;
  expect(big.width).toBeGreaterThan(pane.width * 0.85);
  expect(big.height).toBeGreaterThan(pane.height * 0.85);
  expect(Math.abs(big.x + big.width / 2 - (pane.x + pane.width / 2))).toBeLessThan(2);
  expect(Math.abs(big.y + big.height / 2 - (pane.y + pane.height / 2))).toBeLessThan(2);
  // The zoomed section still works: a position that arrives is listed in it (the ticker is the row's title, the market named in words).
  desk.core.account.setPosition(TICKER, 100, 420_000);
  desk.core.account.pushAccount();
  await expect(positions).toHaveCount(1);
  await expect(positions.locator(`[title="${TICKER}"]`)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(account.getByRole('button', { name: 'Zoom Account' })).toBeVisible();
  expect((await account.boundingBox())!.width).toBeCloseTo(small.width, 0);
  await expect(positions).toHaveCount(1);

  // The Status section's heading is the app's name; a double-click on it zooms the section.
  const status = tab.locator('[data-section="status"]');
  await status.getByRole('heading', { name: 'improvedbroccoli', exact: true }).dblclick();
  await expect(status.getByRole('button', { name: 'Bring Status back' })).toBeVisible();
  await expect(page.getByTestId('zoom-backdrop')).toHaveCount(1);
  await page.getByTestId('zoom-backdrop').click({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId('zoom-backdrop')).toHaveCount(0);
  await expect(status.getByRole('button', { name: 'Zoom Status' })).toBeVisible();
});
