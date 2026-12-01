import { accountTab, expect, stripTab, test } from './fixtures';

test('the page connects to the fake core and shows the status line, the toolbar, the Account tab and its panels', async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();

  // The status line, the live feed first; no production-orders chip (decisions 41 and 43: while the app runs in production, its orders are live).
  const statusLine = page.locator('[data-improvedbroccoli-status]');
  await expect(page.locator('[data-improvedbroccoli-status] > [role="status"]').first()).toHaveAttribute('aria-label', /^Live feed: /);
  await expect(statusLine.getByText(/production orders/i)).toHaveCount(0);
  await expect(page.getByRole('toolbar', { name: 'Page toolbar' })).toBeVisible();

  // The window opens on the pinned Account tab, with nothing else in the strip.
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(1);
  await expect(stripTab(page, 'Account')).toHaveAttribute('aria-selected', 'true');

  await expect(accountTab(page).getByText('Connected: the core answered')).toBeVisible();
  const account = accountTab(page).getByRole('region', { name: 'Account: orders and positions' });
  await expect(account).toBeVisible();
  await expect(account.getByText(/^As of /)).toBeVisible();

  // The packaged checks find the window by this heading.
  await expect(page.locator('main h1')).toHaveText('improvedbroccoli');
  // The window never scrolls: the toolbar, the strip, the tab and the status line share the height.
  const scrolls = await page.evaluate(() => (document.scrollingElement?.scrollHeight ?? 0) > window.innerHeight);
  expect(scrolls).toBe(false);
});
