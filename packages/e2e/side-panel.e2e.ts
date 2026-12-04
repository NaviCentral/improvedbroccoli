/**
 * The side panel (decision 54; shell/side-panel.tsx, shell/side-panel-model.ts), against the fake core: with a perp tab open the panel shows
 * the tab's sections (the perp tab's "Book", registered by the perp tab through `PanelSection`: the contract this spec is written to), then
 * the page's own (Account, Favorites, Detections; the chart-first window's step 3); the panel collapses to its strip and expands by its
 * toggle, also from the keyboard; a section folds and unfolds; a width drag is saved with the workspace and holds across a reload; with the
 * Account tab in view, which has no section of its own and is the account, the panel shows Favorites and Detections only; and an event
 * tab's Outcomes and Book lead the page's sections. Synthetic tickers only; no sleeps.
 */
import type { Locator, Page } from '@playwright/test';
import { FAKE_COIN_PERP } from '@improvedbroccoli/fake-core';
import { expect, openEvent, panelAccount, stripTab, tabPart, test } from './fixtures';
import { openSingleMarket } from './trade-setup';

const DEFAULT_WIDTH = 340;

const panel = (page: Page): Locator => page.getByTestId('side-panel');
const toggle = (page: Page): Locator => page.getByTestId('side-panel-toggle');
const handle = (page: Page): Locator => page.getByTestId('side-panel-handle');
/** The panel's section by its id (a `<section>` named by its heading, so it is also the region named "Book"). */
const section = (page: Page, id: string): Locator => panel(page).locator(`section[data-section-id="${id}"]`);
const host = (page: Page): Locator => page.locator('[data-testid="page-shell"] [data-tab-active]');
/** The ids of the panel's sections, top to bottom (for `expect.poll`). */
const sectionIds = (page: Page) => () => panel(page).locator('section[data-section-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-section-id')));

/** Opens the fake coin perp through the toolbar's search, as perp.e2e.ts does. */
async function openPerp(page: Page): Promise<void> {
  await page.goto('/');
  await openEvent(page, FAKE_COIN_PERP.replace(/^KX/, '').replace(/PERP$/, ''), FAKE_COIN_PERP);
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
}

const widthOf = async (l: Locator): Promise<number> => Math.round((await l.boundingBox())!.width);

test('with a perp tab open the panel shows the tab\'s Book, then Account, Favorites and Detections; on the Account tab, Favorites and Detections only', async ({ page, desk }) => {
  void desk; // the fixture starts the fake core
  await openPerp(page);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('region', { name: 'Book' })).toBeVisible();
  await expect(section(page, 'book')).toHaveAttribute('data-section-id', 'book');
  await expect.poll(sectionIds(page)).toEqual(['book', 'alerts', 'account', 'favorites', 'detections']);
  await expect(panelAccount(page)).toBeVisible();
  await expect(section(page, 'detections')).toContainText('Candlestick patterns');
  expect(await widthOf(panel(page))).toBe(DEFAULT_WIDTH);

  // The Account tab is the account: the panel is drawn there too, with the page's other sections, and the tab takes what it leaves.
  await stripTab(page, 'Account').click();
  await expect(panel(page)).toBeVisible();
  await expect.poll(sectionIds(page)).toEqual(['favorites', 'detections']);
  await expect(panelAccount(page)).toHaveCount(0);
  const side = (await panel(page).boundingBox())!;
  const pane = (await host(page).boundingBox())!;
  expect(Math.round(pane.x + pane.width)).toBeLessThanOrEqual(Math.round(side.x) + 1);

  await page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`).click();
  await expect(panel(page).getByRole('region', { name: 'Book' })).toBeVisible();
  await expect.poll(sectionIds(page)).toEqual(['book', 'alerts', 'account', 'favorites', 'detections']);
});

test('the panel collapses to a strip and expands again by its toggle, with the pointer and the keyboard', async ({ page, desk }) => {
  await openPerp(page);
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(panel(page)).toHaveAttribute('data-collapsed', '');
  await expect(panel(page).getByRole('region', { name: 'Book' })).toHaveCount(0);
  expect(await widthOf(panel(page))).toBeLessThan(40);
  await expect.poll(() => desk.core.pageData.saved?.panel).toEqual({ collapsed: true });

  // The strip names the sections; its title opens the panel again. Then the toggle from the keyboard.
  await panel(page).getByRole('button', { name: 'Book' }).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(panel(page).getByRole('region', { name: 'Book' })).toBeVisible();
  await toggle(page).focus();
  await page.keyboard.press('Enter');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => desk.core.pageData.saved?.panel).toBeUndefined();
});

test('a section folds shut and unfolds by its heading, and the fold is saved', async ({ page, desk }) => {
  await openPerp(page);
  const fold = section(page, 'book').getByRole('button', { name: 'Book' });
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  // The body's id is React's (`useId`), with characters a `#` selector can't take.
  const body = section(page, 'book').locator(`[id="${await fold.getAttribute('aria-controls')}"]`);
  await expect(body).toBeVisible();

  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(body).toBeHidden();
  await expect.poll(() => desk.core.pageData.saved?.panel).toEqual({ closed: ['book'] });

  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(body).toBeVisible();
  await expect.poll(() => desk.core.pageData.saved?.panel).toBeUndefined();
});

test('a drag of the left edge sets the width within 280 to 520, saved with the workspace and kept across a reload', async ({ page, desk }) => {
  await openPerp(page);
  const grip = (await handle(page).boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  // 100 px to the left widens the panel by 100.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 50, y);
  await page.mouse.move(x - 100, y);
  await page.mouse.up();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(DEFAULT_WIDTH + 100));
  expect(await widthOf(panel(page))).toBe(DEFAULT_WIDTH + 100);
  await expect.poll(() => desk.core.pageData.saved?.panel).toEqual({ width: DEFAULT_WIDTH + 100 });

  // Far past the bound, the width stops at it.
  const again = (await handle(page).boundingBox())!;
  await page.mouse.move(again.x + again.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(again.x - 600, y);
  await page.mouse.up();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '520');
  // The arrow keys step it: Right narrows.
  await handle(page).focus();
  await page.keyboard.press('ArrowRight');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '504');
  await expect.poll(() => desk.core.pageData.saved?.panel).toEqual({ width: 504 });

  await page.reload();
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '504');
  expect(await widthOf(panel(page))).toBe(504);
});

// The event tab's sections (decision 54, the chart-first window): Outcomes and Book are the panel's, in that order, each keeping its old
// test id inside, then the page's own (step 3: Account, which replaced the tab's This event, Favorites and Detections); a fold of one
// leaves the others.
test('with an event tab open the panel shows Outcomes, Book, Account, Favorites and Detections in that order; folding Book keeps the others', async ({ page, desk }) => {
  const ticker = 'KXFAKE-26NOV22-P10';
  const eventTicker = await openSingleMarket(page, desk, ticker, { yesBid: 4200, yesAsk: 4600 });
  await expect(panel(page)).toBeVisible();
  await expect.poll(sectionIds(page)).toEqual(['outcomes', 'book', 'alerts', 'account', 'favorites', 'detections']);
  // Each tab section's body is the tab's old part, by its test id and label (the section and its wrapper may both be regions of that name,
  // so the sections are told apart by their ids, not their roles).
  await expect(section(page, 'outcomes').getByTestId('tab-outcomes')).toHaveAttribute('aria-label', 'Outcomes');
  await expect(section(page, 'book').getByTestId('tab-book')).toHaveAttribute('aria-label', 'Book');
  await expect(section(page, 'account').getByTestId('panel-account')).toBeVisible();
  await expect(panel(page).getByTestId('tab-event')).toHaveCount(0);
  await expect(tabPart(page, eventTicker, 'outcomes').getByTestId(`outcome-row-${ticker}`)).toHaveAttribute('data-selected', 'true');

  const fold = section(page, 'book').getByRole('button', { name: 'Book' });
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(section(page, 'book').locator(`[id="${await fold.getAttribute('aria-controls')}"]`)).toBeHidden();
  await expect(tabPart(page, eventTicker, 'outcomes')).toBeVisible();
  await expect(panelAccount(page)).toBeVisible();
  await expect.poll(sectionIds(page)).toEqual(['outcomes', 'book', 'alerts', 'account', 'favorites', 'detections']);
});

// The sections' separators (the chart-first window's step 6, the owner's ask of 2026-12-03): the one under a section drags up and down to
// move height between it and the next, saved with the workspace and kept across a reload; a double-click puts both back.
test('a drag of the separator between two sections moves height from one to the other, saved and kept across a reload; a double-click puts both back', async ({ page, desk }) => {
  await openPerp(page);
  const heightOf = async (id: string): Promise<number> => Math.round((await section(page, id).boundingBox())!.height);
  const account = await heightOf('account');
  const favorites = await heightOf('favorites');
  const grip = (await page.getByTestId('side-panel-separator-account').boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 30);
  await page.mouse.move(x, y + 60);
  await page.mouse.up();
  // Account took 60 px from the Favorites section below it; the sections around them didn't move.
  await expect.poll(() => heightOf('account')).toBeGreaterThan(account + 55);
  expect(Math.abs((await heightOf('account')) + (await heightOf('favorites')) - (account + favorites))).toBeLessThanOrEqual(2);
  await expect.poll(() => Object.keys(desk.core.pageData.saved?.panel?.sizes ?? {}).sort()).toEqual(['account', 'favorites']);

  // The arrow keys move it too: Up gives Favorites 16 px back, and that is saved (before the reload below, which keeps what was saved).
  const grown = await heightOf('account');
  const dragged = desk.core.pageData.saved?.panel?.sizes?.account;
  await page.getByTestId('side-panel-separator-account').focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => heightOf('account')).toBeLessThan(grown - 10);
  await expect.poll(() => desk.core.pageData.saved?.panel?.sizes?.account).not.toBe(dragged);

  const kept = await heightOf('account');
  await page.reload();
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => heightOf('account')).toBeGreaterThan(kept - 3);
  expect(await heightOf('account')).toBeLessThan(kept + 3);

  await page.getByTestId('side-panel-separator-account').dblclick();
  await expect.poll(() => heightOf('account')).toBeLessThan(account + 3);
  await expect.poll(() => desk.core.pageData.saved?.panel?.sizes).toBeUndefined();
});

// Every open section shares the height, Detections included (the owner, 2026-12-03: the line above it didn't move): a separator under each
// but the last, and the one above Detections drags as the others do.
test('every section but the last has a separator under it, and the one above Detections drags', async ({ page, desk }) => {
  await openPerp(page);
  for (const id of ['book', 'account', 'favorites']) await expect(page.getByTestId(`side-panel-separator-${id}`)).toBeVisible();
  await expect(page.getByTestId('side-panel-separator-detections')).toHaveCount(0);
  const heightOf = async (id: string): Promise<number> => Math.round((await section(page, id).boundingBox())!.height);
  const detections = await heightOf('detections');
  const grip = (await page.getByTestId('side-panel-separator-favorites').boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 20);
  await page.mouse.move(x, y - 40);
  await page.mouse.up();
  await expect.poll(() => heightOf('detections')).toBeGreaterThan(detections + 35);
  await expect.poll(() => Object.keys(desk.core.pageData.saved?.panel?.sizes ?? {}).sort()).toEqual(['detections', 'favorites']);
});
