/**
 * The page fits: the window never scrolls (App.tsx, shell/PageShell.tsx). The toolbar and the strip are a fixed header, the status line a
 * fixed row at the bottom (Kenning's decision 50), and the tab in view and the side panel (decision 54) share the rest of the height, each section scrolling inside itself. Found by the
 * packaged set's part B (2026-11-22), when a page taller than a 761 px window let a scroll into view lift the bands out of sight. The
 * page's two sizes: the owner's 1920 x 1000 inner area (docs/screen.md, "The inner size") and the 1264 x 761 window part B found.
 * Synthetic values only.
 */
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { accountTab, expect, openEvent, panelAccount, stripTab, tabPart, test, type TabPart } from './fixtures';

const SERIES = 'KXFAKEFIT';
const EVENT = `${SERIES}-26NOV22`;
/** A long ladder: forty strikes, more rows than any section's height holds. */
const STRIKES = 40;
/** The event tab's own parts (the top bar and the candles) and the parts the side panel holds (decision 54): Outcomes and Book. */
const TAB_PARTS: TabPart[] = ['header', 'candles'];
const PANEL_PARTS: TabPart[] = ['outcomes', 'book'];
/** The page's own sections of the side panel (the chart-first window's step 3), by their ids. */
const sharedSection = (page: Page, id: string): Locator => page.getByTestId('side-panel').locator(`section[data-section-id="${id}"]`);

const ticker = (i: number) => `${EVENT}-M${String(i).padStart(2, '0')}`;

/** The event's forty markets in the fake core's catalog (what the field finds) and the view its subscription gets. */
function setUpLongEvent(desk: FakeDesk): void {
  const specs = [];
  for (let i = 0; i < STRIKES; i++) {
    desk.core.addMarket({ ticker: ticker(i), title: `Fake fit ${i}`, eventTicker: EVENT, volume24h: 1000 - i });
    specs.push({ ticker: ticker(i), label: `Strike ${i}`, yesBid: 4000, yesAsk: 4400, strikeLo: i * 10, strikeHi: i * 10 + 10 });
  }
  desk.core.events.set(EVENT, eventView(EVENT, specs, { seriesTicker: SERIES }));
}

const pageScroll = (page: Page) =>
  page.evaluate(() => {
    const s = document.scrollingElement;
    return { height: s?.scrollHeight ?? 0, width: s?.scrollWidth ?? 0, top: s?.scrollTop ?? 0, left: s?.scrollLeft ?? 0, innerHeight: window.innerHeight, innerWidth: window.innerWidth };
  });

/** The page is no taller or wider than the window; a scroll into view of each box's last element leaves the page and the status line where they were; and every box lies inside the window above the status line. */
async function expectFits(page: Page, boxes: [string, Locator][]): Promise<void> {
  const before = await pageScroll(page);
  expect(before.height, 'the page is no taller than the window').toBeLessThanOrEqual(before.innerHeight);
  expect(before.width, 'the page is no wider than the window').toBeLessThanOrEqual(before.innerWidth);

  // A real click scrolls its target into view first (the packaged checks' realClick does): aim at each box's last element.
  for (const [, box] of boxes) await box.evaluate((el) => (el.querySelectorAll('*')[el.querySelectorAll('*').length - 1] ?? el).scrollIntoView({ block: 'center', inline: 'center' }));
  const after = await pageScroll(page);
  expect([after.top, after.left], 'the page did not scroll').toEqual([0, 0]);
  // The status line is drawn at the bottom of the window, and each box is inside the window above it (the page ends where the line starts).
  const line = await page.locator('[data-improvedbroccoli-status]').boundingBox();
  expect(line, 'the status line is drawn').not.toBeNull();
  expect(line!.y + line!.height, 'the status line ends at the bottom of the window').toBeCloseTo(after.innerHeight, 0);
  expect(line!.height, 'the status line is one thin row').toBeLessThanOrEqual(40);
  const chips = await page.locator('[data-improvedbroccoli-status] > *').evaluateAll((els) =>
    els.map((el) => ({ label: el.getAttribute('aria-label') ?? '', x: el.getBoundingClientRect().x, right: el.getBoundingClientRect().right })));
  expect(chips[0]?.label, 'the live feed is first').toMatch(/^Live feed: /);
  expect(Math.min(...chips.map((c) => c.x)), 'the live feed is farthest left').toBe(chips[0]!.x);
  for (const c of chips) expect(c.right, `${c.label} lies inside the window`).toBeLessThanOrEqual(after.innerWidth + 0.5);
  expect(await page.locator('[data-improvedbroccoli-status]').evaluate((el) => el.scrollWidth <= el.clientWidth), 'nothing in the line is clipped').toBe(true);
  for (const [name, locator] of boxes) {
    const box = await locator.boundingBox();
    expect(box, `${name} is drawn`).not.toBeNull();
    expect(box!.width, `${name} has a width`).toBeGreaterThan(0);
    expect(box!.height, `${name} has a height`).toBeGreaterThan(0);
    expect(box!.y + box!.height, `${name} ends above the status line`).toBeLessThanOrEqual(line!.y + 0.5);
    expect(box!.x, `${name} starts inside the window`).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, `${name} ends inside the window's width`).toBeLessThanOrEqual(after.innerWidth + 0.5);
    expect(box!.y + box!.height, `${name} ends inside the window's height`).toBeLessThanOrEqual(after.innerHeight + 0.5);
  }
}

for (const size of [
  { width: 1920, height: 1000 },
  { width: 1264, height: 761 },
]) {
  test.describe(`at ${size.width} x ${size.height}`, () => {
    test.use({ viewport: size });

    test('an event tab with a long ladder is no taller than the window, a scroll into view leaves the status line in place, and its parts, the side panel and its sections lie inside the window above it', async ({ page, desk }) => {
      setUpLongEvent(desk);
      await page.goto('/');
      await openEvent(page, EVENT);
      await expect(tabPart(page, EVENT, 'outcomes').getByTestId('ladder-row')).not.toHaveCount(0);
      await desk.flush();

      // The panel is part of the window: a scroll into view inside its sections must not scroll the window either.
      await expectFits(page, [
        ['the tab strip', page.getByTestId('tab-strip')],
        ['the toolbar', page.getByTestId('page-toolbar')],
        ...TAB_PARTS.map((part): [string, Locator] => [`the ${part} part`, tabPart(page, EVENT, part)]),
        ['the side panel', page.getByTestId('side-panel')],
        ...PANEL_PARTS.map((part): [string, Locator] => [`the ${part} section of the panel`, tabPart(page, EVENT, part)]),
        ['the Account section of the panel', panelAccount(page)],
        ...['favorites', 'detections'].map((id): [string, Locator] => [`the ${id} section of the panel`, sharedSection(page, id)]),
      ]);
    });

    test('the Account tab is no taller than the window, and its three sections and the side panel (Favorites and Detections) lie inside the window above the status line', async ({ page, desk }) => {
      setUpLongEvent(desk);
      await page.goto('/');
      await openEvent(page, EVENT);
      await stripTab(page, 'Account').click();
      await expect(accountTab(page)).toBeVisible();
      await desk.flush();

      await expect(page.getByTestId('side-panel')).toBeVisible();
      await expectFits(page, [
        ...['status', 'account', 'track-record'].map((id): [string, Locator] => [`the ${id} section`, accountTab(page).locator(`[data-section="${id}"]`)]),
        ['the side panel', page.getByTestId('side-panel')],
        ...['favorites', 'detections'].map((id): [string, Locator] => [`the ${id} section of the panel`, sharedSection(page, id)]),
      ]);
    });
  });
}
