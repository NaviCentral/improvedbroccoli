import { eventTab, expect, tabPart, test } from './fixtures';
import { openSingleMarket, ticketOf, typePrice } from './trade-setup';

// A section zoomed within the window (Kenning's decision 56): the same section, large and centered over its tab, still working; the ways back; the kill switch in reach.

const EVENT = 'KXFAKE-26NOV22';

test('a section zooms by its button or a double-click on its heading, still works, and comes back by Escape or the backdrop', async ({ page, desk }) => {
  await openSingleMarket(page, desk, 'KXFAKE-26NOV22-Z10', { yesBid: 4200, yesAsk: 4600, last: 4400 });
  const pane = eventTab(page, EVENT).locator('..');
  const ticket = tabPart(page, EVENT, 'ticket');
  const kill = page.getByRole('button', { name: 'KILL SWITCH', exact: true });
  const small = (await ticket.boundingBox())!;

  await ticket.getByRole('button', { name: 'Zoom Ticket' }).click();
  const tab = (await pane.boundingBox())!;
  const big = (await ticket.boundingBox())!;
  expect(big.width).toBeGreaterThan(tab.width * 0.85);
  expect(big.height).toBeGreaterThan(tab.height * 0.85);
  expect(Math.abs(big.x + big.width / 2 - (tab.x + tab.width / 2))).toBeLessThan(2);
  expect(Math.abs(big.y + big.height / 2 - (tab.y + tab.height / 2))).toBeLessThan(2);
  await typePrice(ticketOf(page, EVENT), '40');
  await expect(ticketOf(page, EVENT).getByLabel('Price in cents')).toHaveValue('40');
  await expect(kill).toBeEnabled();
  await kill.click({ trial: true });
  await page.keyboard.press('Escape');
  await expect(ticket.getByRole('button', { name: 'Zoom Ticket' })).toBeVisible();
  expect((await ticket.boundingBox())!.width).toBeCloseTo(small.width, 0);
  await expect(ticketOf(page, EVENT).getByLabel('Price in cents')).toHaveValue('40');

  const book = tabPart(page, EVENT, 'book');
  await book.getByRole('heading', { name: 'Book', exact: true }).dblclick();
  await expect(book.getByRole('button', { name: 'Bring Book back' })).toBeVisible();
  await expect(page.getByTestId('zoom-backdrop')).toHaveCount(1);
  await page.getByTestId('zoom-backdrop').click({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId('zoom-backdrop')).toHaveCount(0);
  await expect(book.getByRole('button', { name: 'Zoom Book' })).toBeVisible();
});
