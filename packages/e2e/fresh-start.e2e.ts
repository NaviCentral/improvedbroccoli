// The fresh start (docs/plan.md, "The chart-first window, in detail", step 3; decision 54's 168a), against the fake core: a page with no saved
// workspace opens the first active perp of the core's list in a tab of its own, in view, its chart drawn, and saves it; a saved workspace wins,
// and no perp tab is added to it, nor to one whose every tab was closed; an empty list leaves the page on the Account tab. The fake core's list
// is a test seam, off by default (`desk.core.perps.listed`, fake-perps.ts): every other spec's fresh page starts on the Account tab. Its
// perps in the list's order are FAKE_COIN_PERP and FAKE_SHARE_PERP (active), then FAKE_FX_PERP (inactive). Synthetic tickers only; no sleeps.
import type { Workspace } from '@improvedbroccoli/protocol';
import { eventView, FAKE_COIN_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { accountTab, eventTab, expect, test } from './fixtures';

/** A new perp tab's interval. */
const DEFAULT_INTERVAL = 15;

const stripAccount = (page: Page): Locator => page.getByTestId('tab-account');
const stripPerp = (page: Page, ticker: string): Locator => page.getByTestId(`tab-perp-${ticker}`);
/** Every perp tab in the strip. */
const stripPerps = (page: Page): Locator => page.getByTestId('tab-strip').locator('[data-testid^="tab-perp-"]');
/** The perp tab in view (a hidden one stays mounted in its own pane). */
const perpTab = (page: Page): Locator => page.locator('[data-tab-active] [data-testid="perp-tab"]');

/** Two animation frames: what the page was sent has been drawn (after `desk.flush()`, the replies are in the page). */
const rendered = (page: Page): Promise<unknown> => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/** How many pixels of the canvases under `root` are in a colour (the greys of the grid and the text are not). */
async function colourful(root: Locator): Promise<number> {
  return root.evaluate((el) => {
    let n = 0;
    for (const canvas of Array.from(el.querySelectorAll('canvas'))) {
      const ctx = canvas.getContext('2d');
      if (!ctx || canvas.width === 0 || canvas.height === 0) continue;
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < data.length; i += 4) if (data[i + 3]! > 0 && Math.max(data[i]!, data[i + 1]!, data[i + 2]!) - Math.min(data[i]!, data[i + 1]!, data[i + 2]!) > 40) n++;
    }
    return n;
  });
}

test('a fresh page opens the first active perp of the list in view, draws its chart and saves the tab, asking the list once', async ({ page, desk }) => {
  desk.core.perps.listed = true;
  await page.goto('/');
  await desk.flush();

  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(stripAccount(page)).toHaveAttribute('aria-selected', 'false');
  await expect(stripPerps(page)).toHaveCount(1);
  await expect(perpTab(page)).toBeVisible();
  await expect(perpTab(page).getByTestId('perp-topbar')).toContainText(FAKE_COIN_PERP);
  await expect.poll(() => colourful(perpTab(page).getByTestId('perp-chart')), { message: 'the chart draws candles' }).toBeGreaterThan(100);

  // Saved as any change is, a moment after it.
  await expect.poll(() => desk.core.pageData.saved?.tabs).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: DEFAULT_INTERVAL }]);
  expect(desk.core.pageData.saved?.active).toBe(0);
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'perp-list')).toHaveLength(1);

  // The next start is no fresh one: the saved tab comes back, alone, and the list isn't asked again.
  await page.reload();
  await desk.flush();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await rendered(page);
  await expect(stripPerps(page)).toHaveCount(1);
  expect(desk.core.received.filter((m) => m.type === 'perp-list')).toHaveLength(1);
});

test('a saved workspace wins: its tabs come back as saved, no perp tab is added and the list is not asked', async ({ page, desk }) => {
  const EVENT = 'KXFAKEFRESH-26DEC02';
  desk.core.addMarket({ ticker: `${EVENT}-A`, title: 'Fake fresh alpha', eventTicker: EVENT });
  desk.core.events.set(EVENT, eventView(EVENT, [{ ticker: `${EVENT}-A`, label: 'Alpha', yesBid: 3000, yesAsk: 3400 }]));
  desk.core.perps.listed = true;
  const saved: Workspace = { version: 1, tabs: [{ eventTicker: EVENT, selectedMarket: null, view: 'yes', interval: DEFAULT_INTERVAL }], active: 0 };
  desk.core.pageData.saved = saved;
  await page.goto('/');
  await desk.flush();

  await expect(page.getByTestId(`tab-${EVENT}`)).toHaveAttribute('aria-selected', 'true');
  await expect(eventTab(page, EVENT)).toBeVisible();
  await rendered(page);
  await desk.flush();
  await expect(stripPerps(page)).toHaveCount(0);
  expect(desk.core.received.filter((m) => m.type === 'perp-list')).toHaveLength(0);
});

test('a saved workspace with every tab closed stays on the Account tab, with the list opted in', async ({ page, desk }) => {
  desk.core.perps.listed = true;
  desk.core.pageData.saved = { version: 1, tabs: [], active: null };
  await page.goto('/');
  await desk.flush();

  await expect(stripAccount(page)).toHaveAttribute('aria-selected', 'true');
  await expect(accountTab(page)).toBeVisible();
  await rendered(page);
  await desk.flush();
  await expect(stripPerps(page)).toHaveCount(0);
  expect(desk.core.received.filter((m) => m.type === 'perp-list')).toHaveLength(0);
});

test('an empty list leaves a fresh page on the Account tab, quietly, with no tab saved', async ({ page, desk }) => {
  // The fake's default: the list answered empty, as the real core's before its first read.
  await page.goto('/');
  await desk.flush();
  await expect.poll(() => desk.core.received.filter((m) => m.type === 'perp-list').length).toBe(1);
  await desk.flush();
  await rendered(page);

  await expect(stripAccount(page)).toHaveAttribute('aria-selected', 'true');
  await expect(accountTab(page)).toBeVisible();
  await expect(stripPerps(page)).toHaveCount(0);
  expect(desk.core.pageData.saved?.tabs ?? []).toEqual([]);
});
