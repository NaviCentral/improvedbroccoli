/**
 * Layouts (decision 60; the parity phase's slice 4), against the fake core: a tab duplicated by its right-click menu, so one instrument is
 * open in two tabs, their labels told apart by their intervals; the instrument's drawings held once in the page, so a line drawn in one
 * tab shows in the other; a detector on Auto in one tab said so in the other's Detections section at the same interval. Synthetic data
 * only.
 */
import type { PerpBar } from '@improvedbroccoli/protocol';
import { FAKE_COIN_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Page } from '@playwright/test';
import { expect, openEvent, test } from './fixtures';

const MINUTE = 60_000;

/** 300 one-minute bars ending now, rising, whole micro-dollar units. */
function bars(nowMs: number): PerpBar[] {
  const first = Math.floor(nowMs / MINUTE) * MINUTE - 300 * MINUTE;
  const units = (p: number) => Math.round(p * 1000);
  return Array.from({ length: 300 }, (_, i) => {
    const open = 100 + i / 10;
    return { startMs: first + i * MINUTE, endMs: first + (i + 1) * MINUTE, price: { open: units(open), high: units(open + 0.6), low: units(open - 0.5), close: units(open + 0.1) }, bid: null, ask: null, volume: 10 };
  });
}

const coinTabs = (page: Page) => page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`);
const active = (page: Page) => page.locator('[data-tab-active]');

test('a tab duplicated by its right-click shows the same perp; a line drawn in one shows in the other; a twin detector on Auto is said', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await active(page).getByTestId('perp-interval-1m').click();

  // Duplicated: beside it and in view, both labelled with their interval.
  await coinTabs(page).click({ button: 'right' });
  await page.getByTestId('tab-duplicate').click();
  await expect(coinTabs(page)).toHaveCount(2);
  await expect(coinTabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(coinTabs(page).nth(0)).toContainText('· 1m');
  await expect(coinTabs(page).nth(1)).toContainText('· 1m');
  await expect.poll(() => desk.core.pageData.saved?.tabs?.filter((t) => t.kind === 'perp').length).toBe(2);

  // A horizontal line drawn in the copy shows in the first tab too, saved once.
  const box = (await active(page).getByTestId('perp-chart').boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.keyboard.press('Alt+h');
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45);
  await expect(active(page).locator('[data-testid="chart-drawings"] li')).toHaveCount(1);
  await coinTabs(page).nth(0).click();
  await expect(active(page).locator('[data-testid="chart-drawings"] li')).toHaveText([/^Horizontal line /]);
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.length).toBe(1);

  // A detector on Auto in the first tab: the copy's Detections section says another tab has it on, at the same interval.
  await page.getByTestId('detector-engulfing-on').click();
  await coinTabs(page).nth(1).click();
  await expect(page.getByTestId('detector-engulfing-twin')).toBeVisible();
  await active(page).getByTestId('perp-interval-5m').click();
  await expect(page.getByTestId('detector-engulfing-twin')).toHaveCount(0);
});

test('a grid of two (decision 60, 194a): both tabs in view side by side, a press in a cell makes its tab the one in view, kept through a reload', async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');

  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-twoSide').click();
  const cells = page.locator('[data-cell]');
  await expect(cells).toHaveCount(2);
  for (const c of [0, 1]) await expect(page.locator(`[data-cell="${c}"]`).getByTestId('perp-chart')).toBeVisible();
  // Side by side: the second cell starts where the first ends.
  const [left, right] = [(await page.locator('[data-cell="0"]').boundingBox())!, (await page.locator('[data-cell="1"]').boundingBox())!];
  expect(Math.abs(left.x + left.width - right.x)).toBeLessThan(2);
  expect(Math.abs(left.y - right.y)).toBeLessThan(2);

  // A press in the coin's cell makes it the tab in view (its keys and the side panel's sections).
  const coinCell = page.locator('[data-tab-id]').filter({ has: page.getByTestId('perp-chart') }).filter({ hasNot: page.locator('[data-tab-active]') });
  await coinCell.first().click({ position: { x: 40, y: 10 } });
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-cell]')).toHaveCount(2);

  await expect.poll(() => desk.core.pageData.saved?.grid).toMatchObject({ shape: 'twoSide' });
  await page.reload();
  await expect(page.locator('[data-cell]')).toHaveCount(2);
  // Four cells for two tabs: the two others say a tab opened shows there.
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-four').click();
  await expect(page.locator('[data-cell]')).toHaveCount(2);
  await expect(page.getByTestId('grid-empty')).toHaveCount(2);
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-one').click();
  await expect(page.locator('[data-cell]')).toHaveCount(0);
  await expect(page.getByTestId('grid-empty')).toHaveCount(0);
});

