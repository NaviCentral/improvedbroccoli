import { eventTab, expect, tabPart, test } from './fixtures';
import { openSingleMarket } from './trade-setup';

// A section zoomed within the window (Kenning's decision 56): the same section, large and centered over its tab, still working; the ways back; the kill switch in reach.

const EVENT = 'KXFAKE-26NOV22';

test('a section zooms by its button or a double-click on its heading, still works, and comes back by Escape or the backdrop', async ({ page, desk }) => {
  await openSingleMarket(page, desk, 'KXFAKE-26NOV22-Z10', { yesBid: 4200, yesAsk: 4600, last: 4400 });
  const pane = eventTab(page, EVENT).locator('..');
  const book = tabPart(page, EVENT, 'book');
  const ladder = book.getByRole('region', { name: 'Order book' }).getByTestId('ladder');
  const noSwitch = book.getByRole('group', { name: 'Order book prices' }).getByRole('button', { name: 'NO', exact: true });
  const kill = page.getByRole('button', { name: 'KILL SWITCH', exact: true });
  await expect(ladder).toHaveAttribute('data-side', 'yes');
  const small = (await book.boundingBox())!;

  await book.getByRole('button', { name: 'Zoom Book' }).click();
  const tab = (await pane.boundingBox())!;
  const big = (await book.boundingBox())!;
  expect(big.width).toBeGreaterThan(tab.width * 0.85);
  expect(big.height).toBeGreaterThan(tab.height * 0.85);
  expect(Math.abs(big.x + big.width / 2 - (tab.x + tab.width / 2))).toBeLessThan(2);
  expect(Math.abs(big.y + big.height / 2 - (tab.y + tab.height / 2))).toBeLessThan(2);
  // The zoomed section still works: its NO switch turns the book.
  await noSwitch.click();
  await expect(ladder).toHaveAttribute('data-side', 'no');
  await expect(kill).toBeEnabled();
  await kill.click({ trial: true });
  await page.keyboard.press('Escape');
  await expect(book.getByRole('button', { name: 'Zoom Book' })).toBeVisible();
  expect((await book.boundingBox())!.width).toBeCloseTo(small.width, 0);
  await expect(ladder).toHaveAttribute('data-side', 'no');

  const outcomes = tabPart(page, EVENT, 'outcomes');
  await outcomes.getByRole('heading', { name: 'Outcomes', exact: true }).dblclick();
  await expect(outcomes.getByRole('button', { name: 'Bring Outcomes back' })).toBeVisible();
  await expect(page.getByTestId('zoom-backdrop')).toHaveCount(1);
  await page.getByTestId('zoom-backdrop').click({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId('zoom-backdrop')).toHaveCount(0);
  await expect(outcomes.getByRole('button', { name: 'Zoom Outcomes' })).toBeVisible();
});
