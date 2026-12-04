/**
 * The drawing tools (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1, step 1), against the fake core: the tools'
 * column down the chart's left edge, a horizontal line placed with one click and a trend line with two, Alt+H and Alt+T, Escape; each
 * instrument's drawings kept by the core, so they show at another interval and after a reload, and another instrument has its own; the
 * core's notice of a damaged or missing file in the chart's corner.
 *
 * The drawings are on the canvas: what is asserted is the chart's list of them in words (`chart-drawings`, for screen readers), and what
 * the fake core was asked to keep. Synthetic data only.
 */
import type { PerpBar } from '@improvedbroccoli/protocol';
import { FAKE_COIN_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, test } from './fixtures';

const MINUTE = 60_000;

/** 300 one-minute bars ending now, rising from 100 to 130 in the coin's terms (micro-dollars: a thousandth of a contract). */
function risingBars(nowMs: number): PerpBar[] {
  const first = Math.floor(nowMs / MINUTE) * MINUTE - 300 * MINUTE;
  return Array.from({ length: 300 }, (_, i) => {
    const open = 100 + i / 10;
    const close = open + 0.1;
    return { startMs: first + i * MINUTE, endMs: first + (i + 1) * MINUTE, price: { open: open * 1000, high: (close + 0.5) * 1000, low: (open - 0.5) * 1000, close: close * 1000 }, bid: null, ask: null, volume: 10 };
  });
}

const active = (page: Page) => page.locator('[data-tab-active]');
const tool = (page: Page, name: string): Locator => active(page).getByTestId(`drawing-tool-${name}`);
const drawings = (page: Page): Locator => active(page).locator('[data-testid="chart-drawings"] li');
const plot = (page: Page): Locator => active(page).locator('[data-testid="perp-chart"] canvas').first();

/** A click on the chart's plot at a share of its width and height (away from the price axis on the right). */
async function clickAt(page: Page, x: number, y: number): Promise<void> {
  const box = (await active(page).getByTestId('perp-chart').boundingBox())!;
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

async function openCoin(page: Page): Promise<void> {
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await active(page).getByTestId('perp-interval-1m').click();
  await expect(plot(page)).toBeVisible();
}

test("draws a horizontal line with a click and a trend line with two, kept as the coin's: at another interval, after a reload, none on another perp", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');

  // The horizontal line: one click, at the price there; the tool goes back to the cursor, and the core keeps it.
  await tool(page, 'horizontalLine').click();
  await expect(tool(page, 'horizontalLine')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.6, 0.4);
  await expect(drawings(page)).toHaveCount(1);
  await expect(drawings(page).first()).toHaveText(/^Horizontal line \d+(\.\d+)?$/);
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => d.kind)).toEqual(['horizontalLine']);

  // The trend line (Alt+T): its first click holds an anchor and draws nothing yet; its second finishes it, anchored at bars' times.
  await page.keyboard.press('Alt+t');
  await expect(tool(page, 'trendLine')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.3, 0.7);
  await expect(drawings(page)).toHaveCount(1);
  await clickAt(page, 0.7, 0.3);
  await expect(drawings(page)).toHaveCount(2);
  const trend = drawings(page).nth(1);
  await expect(trend).toHaveText(/^Trend line \d+(\.\d+)? to \d+(\.\d+)?$/);
  const [from, to] = [Number(await trend.getAttribute('data-from')), Number(await trend.getAttribute('data-to'))];
  expect(to).toBeGreaterThan(from);
  expect([from % 60, to % 60]).toEqual([0, 0]);
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => d.kind)).toEqual(['horizontalLine', 'trendLine']);
  const words = await drawings(page).allTextContents();

  // Alt+H picks the horizontal line; Escape gives it up, and a click then draws nothing.
  await page.keyboard.press('Alt+h');
  await expect(tool(page, 'horizontalLine')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.5, 0.5);
  await expect(drawings(page)).toHaveCount(2);

  // The coin's drawings at another interval, and after a reload (the core kept them).
  await active(page).getByTestId('perp-interval-5m').click();
  await expect(drawings(page)).toHaveText(words);
  await expect.poll(() => desk.core.pageData.saved?.tabs.map((t) => ('ticker' in t ? [t.ticker, t.interval] : null))).toEqual([[FAKE_COIN_PERP, 5]]);
  await page.reload();
  await desk.flush();
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(drawings(page)).toHaveText(words);

  // Another perp has its own: none.
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(active(page).getByTestId('drawing-tools')).toBeVisible();
  await expect(drawings(page)).toHaveCount(0);
});

test("the core's notice that the drawings came from a backup shows in the chart's corner, until a drawing saved puts a file back", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  desk.core.pageData.drawingsNotice = 'restored-from-backup';
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const chart = active(page).getByTestId('perp-chart');
  await expect(chart).toContainText('drawings from a backup: the latest may be missing');
  await page.keyboard.press('Alt+h');
  await clickAt(page, 0.6, 0.4);
  await expect(drawings(page)).toHaveCount(1);
  await expect(chart).not.toContainText('drawings from a backup');
});
