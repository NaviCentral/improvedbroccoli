import { accountTab, expect, stripTab, test } from './fixtures';

test('the page connects to the fake core and shows the status line, the toolbar, the Account tab and its panels', async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();

  await expect(page.locator('[data-improvedbroccoli-status]').getByRole('button', { name: /^Production orders: OFF/ })).toHaveText('PRODUCTION ORDERS OFF');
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
