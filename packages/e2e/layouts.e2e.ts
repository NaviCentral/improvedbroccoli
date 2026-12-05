/**
 * Layouts (decision 60; the parity phase's slice 4), against the fake core: a tab duplicated by its right-click menu, so one instrument is
 * open in two tabs, their labels told apart by their intervals; the instrument's drawings held once in the page, so a line drawn in one
 * tab shows in the other; a detector on Auto in one tab said so in the other's Detections section at the same interval; the grid; the
 * crosshair and date range sync; saved layouts; indicator templates. Synthetic data only.
 */
import type { PerpBar } from '@improvedbroccoli/protocol';
import { FAKE_COIN_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, test } from './fixtures';

const MINUTE = 60_000;

/** `count` bars of `minutes` ending now, rising, whole micro-dollar units. */
function bars(nowMs: number, count = 300, minutes = 1): PerpBar[] {
  const step = minutes * MINUTE;
  const first = Math.floor(nowMs / step) * step - count * step;
  const units = (p: number) => Math.round(p * 1000);
  return Array.from({ length: count }, (_, i) => {
    const open = 100 + i / 10;
    return { startMs: first + i * step, endMs: first + (i + 1) * step, price: { open: units(open), high: units(open + 0.6), low: units(open - 0.5), close: units(open + 0.1) }, bid: null, ask: null, volume: 10 };
  });
}

const coinTabs = (page: Page) => page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`);

/** The pixels a chart draws on the library's top layers (its canvases at z-index 2): the crosshair and its axis labels, nothing else. */
async function crosshairPixels(chart: Locator): Promise<number> {
  return chart.evaluate((el) => {
    let n = 0;
    for (const c of Array.from(el.querySelectorAll('canvas')).filter((x) => x.style.zIndex === '2' && x.width > 0 && x.height > 0)) {
      const data = c.getContext('2d')?.getImageData(0, 0, c.width, c.height).data ?? [];
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) n++;
    }
    return n;
  });
}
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

test('sync (decision 60, 195a): switched on, the crosshair in one cell shows in the other, and a drag back moves the other, which reads what it lacks', async ({ page, desk }) => {
  // At 5m, whose first read is the newest 400 bars (a 1m chart's reaches back to New York's midnight).
  for (const perp of [FAKE_COIN_PERP, FAKE_SHARE_PERP]) desk.core.perps.setBars(perp, 5, bars(Date.now(), 700, 5));
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await active(page).getByTestId('perp-interval-5m').click();
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await active(page).getByTestId('perp-interval-5m').click();
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-twoSide').click();
  // The share perp in view in the first cell, the coin's beside it.
  const [share, coin] = [page.locator('[data-cell="0"]').getByTestId('perp-chart'), page.locator('[data-cell="1"]').getByTestId('perp-chart')];
  await expect(page.locator('[data-cell="0"]')).toHaveAttribute('data-tab-active', '');
  for (const c of [share, coin]) await expect.poll(() => c.evaluate((el) => el.querySelectorAll('canvas').length)).toBeGreaterThan(2);
  await desk.flush();
  const plot = (await share.locator('table').first().boundingBox())!;
  const hover = (fx: number) => page.mouse.move(plot.x + plot.width * fx, plot.y + plot.height * 0.5);

  // Off, the start: the crosshair stays in its own chart.
  await hover(0.5);
  await expect.poll(() => crosshairPixels(share)).toBeGreaterThan(0);
  expect(await crosshairPixels(coin)).toBe(0);

  // On: the coin's chart shows a crosshair too, and none once the pointer leaves.
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-sync-crosshair').click();
  await expect(page.getByTestId('layout-sync-crosshair')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await hover(0.6);
  await expect.poll(() => crosshairPixels(coin)).toBeGreaterThan(0);
  await page.mouse.move(2, 2);
  await expect.poll(() => crosshairPixels(coin)).toBe(0);

  // Date range: a drag back in the share's chart reads older bars for it alone while off; on, the coin's chart follows and reads its own.
  const firstRead = (ticker: string) => desk.core.perps.reads.find((r) => r.kind === 'candles' && r.ticker === ticker && r.periodMinutes === 5)!;
  const [firstCoin, firstShare] = [firstRead(FAKE_COIN_PERP), firstRead(FAKE_SHARE_PERP)];
  const older = (ticker: string, before: number) => desk.core.perps.count('candles', (r) => r.ticker === ticker && r.periodMinutes === 5 && r.toTs! <= before);
  // A half-width chart shows about a third of the 400 bars it holds: dragged back until it reaches past the oldest, which reads older.
  const dragBack = async (until: () => boolean) => {
    for (let i = 0; i < 8 && !until(); i++) {
      await page.mouse.move(plot.x + plot.width * 0.05, plot.y + plot.height * 0.4);
      await page.mouse.down();
      await page.mouse.move(plot.x + plot.width * 0.95, plot.y + plot.height * 0.4, { steps: 10 });
      await page.mouse.up();
      await desk.flush();
    }
  };
  await dragBack(() => older(FAKE_SHARE_PERP, firstShare.fromTs!) > 0);
  expect(older(FAKE_SHARE_PERP, firstShare.fromTs!)).toBe(1);
  await desk.flush();
  expect(older(FAKE_COIN_PERP, firstCoin.fromTs!)).toBe(0);

  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-sync-range').click();
  await page.keyboard.press('Escape');
  await expect.poll(() => desk.core.pageData.saved?.sync).toEqual({ crosshair: true, range: true });
  await dragBack(() => older(FAKE_COIN_PERP, firstCoin.fromTs!) > 0);
  expect(older(FAKE_COIN_PERP, firstCoin.fromTs!)).toBe(1);
});

test('a saved layout (decision 60, 196a): saved by name from the layout menu, opened again after its tabs closed, the same charts not opened twice, deleted', async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await active(page).getByTestId('perp-interval-5m').click();
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await active(page).getByTestId('perp-interval-1h').click();
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-twoSide').click();

  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-save').click();
  await page.getByTestId('prompt-input').fill('Coin and share');
  await page.getByTestId('prompt-ok').click();
  await expect
    .poll(() => desk.core.pageData.saved?.layouts)
    .toEqual([{ name: 'Coin and share', shape: 'twoSide', tabs: [{ kind: 'perp', ticker: FAKE_SHARE_PERP, interval: 60 }, { kind: 'perp', ticker: FAKE_COIN_PERP, interval: 5 }] }]);

  // Both tabs closed, then the layout opened: the two perps again, side by side, the coin at 5m.
  for (const ticker of [FAKE_SHARE_PERP, FAKE_COIN_PERP]) await page.getByRole('button', { name: `Close ${ticker}` }).click();
  await expect(page.locator('[data-cell]')).toHaveCount(0);
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-open-0').click();
  await expect(page.locator('[data-cell]')).toHaveCount(2);
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-cell="1"]').getByTestId('perp-interval-5m')).toHaveAttribute('aria-pressed', 'true');

  // Opened again: no tab twice.
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-open-0').click();
  await expect.poll(() => desk.core.pageData.saved?.tabs.length).toBe(2);

  // Deleted, after the question; its tabs stay.
  await page.getByTestId('layout-menu').click();
  await page.getByTestId('layout-delete').click();
  await page.getByTestId('layout-delete-0').click();
  await page.getByTestId('confirm-ok').click();
  await expect.poll(() => desk.core.pageData.saved?.layouts).toBeUndefined();
  await expect(page.locator('[data-cell]')).toHaveCount(2);
});

test("an indicator template (decision 60, 197a): a tab's indicators saved by name, applied to another tab in place of its own, deleted", async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await active(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  for (const kind of ['sma', 'rsi']) await dialog.getByTestId(`indicator-add-${kind}`).click();
  await dialog.getByTestId('indicators-close').click();

  await active(page).getByTestId('indicator-templates').click();
  await page.getByTestId('templates-save').click();
  await expect(page.getByTestId('prompt-input')).toHaveValue('SMA, RSI');
  await page.getByTestId('prompt-input').fill('Trend and momentum');
  await page.getByTestId('prompt-ok').click();
  await expect.poll(() => desk.core.pageData.saved?.templates?.map((t) => [t.name, t.indicators.map((i) => i.kind)])).toEqual([['Trend and momentum', ['sma', 'rsi']]]);

  // Another perp (starting with the indicators of the tab viewed last), an EMA added: the template applied replaces all three.
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await active(page).getByTestId('perp-indicators').click();
  await dialog.getByTestId('indicator-add-ema').click();
  await dialog.getByTestId('indicators-close').click();
  const share = () => desk.core.pageData.saved?.tabs.find((t) => t.kind === 'perp' && t.ticker === FAKE_SHARE_PERP)?.indicators?.map((i) => [i.id, i.kind]);
  await expect.poll(share).toEqual([
    [1, 'sma'],
    [2, 'rsi'],
    [3, 'ema'],
  ]);
  await active(page).getByTestId('indicator-templates').click();
  await page.getByTestId('templates-apply-0').click();
  await expect.poll(share).toEqual([
    [1, 'sma'],
    [2, 'rsi'],
  ]);

  // Deleted, after the question: the tabs' indicators stay.
  await active(page).getByTestId('indicator-templates').click();
  await page.getByTestId('templates-delete').click();
  await page.getByTestId('templates-delete-0').click();
  await page.getByTestId('confirm-ok').click();
  await expect.poll(() => desk.core.pageData.saved?.templates).toBeUndefined();
  expect(share()).toEqual([
    [1, 'sma'],
    [2, 'rsi'],
  ]);
});

// The batched review of slice 4 (2026-12-05): each chart's undo held whole lists from before its own changes, so an undo in one tab of an
// instrument brought back a list without the other tab's drawings (and dropped their alerts). Another tab's change now clears its undo.
test("an undo in one tab of an instrument never undoes the other tab's drawing", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await active(page).getByTestId('perp-interval-1m').click();
  const drawLine = async (fy: number) => {
    const box = (await active(page).getByTestId('perp-chart').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.keyboard.press('Alt+h');
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * fy);
  };
  await drawLine(0.4);
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.length).toBe(1);

  await coinTabs(page).click({ button: 'right' });
  await page.getByTestId('tab-duplicate').click();
  await drawLine(0.6);
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.length).toBe(2);

  await coinTabs(page).nth(0).click();
  await expect(active(page).locator('[data-testid="chart-drawings"] li')).toHaveCount(2);
  await page.keyboard.press('Control+z');
  await desk.flush();
  await expect(active(page).locator('[data-testid="chart-drawings"] li')).toHaveCount(2);
  expect(desk.core.pageData.drawings.get(FAKE_COIN_PERP)).toHaveLength(2);
});

