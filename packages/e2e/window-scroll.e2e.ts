/**
 * The page fits: the window never scrolls (App.tsx, shell/PageShell.tsx). The toolbar and the strip are a fixed header, the status line a
 * fixed row at the bottom (Kenning's decision 50), and the tab in view shares the rest of the height in a grid, each section scrolling inside itself. Found by the
 * packaged set's part B (2026-11-22), when a page taller than a 761 px window let a scroll into view lift the bands out of sight. The
 * page's two sizes: the owner's 1920 x 1000 inner area (docs/screen.md, "The inner size") and the 1264 x 761 window part B found.
 * Synthetic values only.
 */
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { accountTab, expect, openEvent, stripTab, tabPart, test, type TabPart } from './fixtures';
import { addSingleMarketEvent, eventOf, ticketOf } from './trade-setup';

const SERIES = 'KXFAKEFIT';
const EVENT = `${SERIES}-26NOV22`;
/** A long ladder: forty strikes, more rows than any section's height holds. */
const STRIKES = 40;
const PARTS: TabPart[] = ['header', 'outcomes', 'candles', 'book', 'ticket', 'strategy', 'event'];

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
  const kill = await page.getByRole('button', { name: 'KILL SWITCH' }).boundingBox();
  expect(after.innerWidth - (kill!.x + kill!.width), 'the KILL SWITCH is at the far right').toBeLessThanOrEqual(16);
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

    test('an event tab with a long ladder is no taller than the window, a scroll into view leaves the status line in place, and its seven parts lie inside the window above it', async ({ page, desk }) => {
      setUpLongEvent(desk);
      await page.goto('/');
      await openEvent(page, EVENT);
      await expect(tabPart(page, EVENT, 'outcomes').getByTestId('ladder-row')).not.toHaveCount(0);
      await desk.flush();

      await expectFits(page, [
        ['the tab strip', page.getByTestId('tab-strip')],
        ['the toolbar', page.getByTestId('page-toolbar')],
        ...PARTS.map((part): [string, Locator] => [`the ${part} part`, tabPart(page, EVENT, part)]),
      ]);
    });

    test('the Account tab is no taller than the window and its three sections lie inside the window above the status line', async ({ page, desk }) => {
      setUpLongEvent(desk);
      await page.goto('/');
      await openEvent(page, EVENT);
      await stripTab(page, 'Account').click();
      await expect(accountTab(page)).toBeVisible();
      await desk.flush();

      await expectFits(page, ['status', 'account', 'track-record'].map((id): [string, Locator] => [`the ${id} section`, accountTab(page).locator(`[data-section="${id}"]`)]));
    });
  });
}

/** How far an element of `part`'s body scrolls: its content's height and width past the box (0 and 0 when it all shows). */
const overflowOf = (part: Locator) =>
  part.evaluate((el) => {
    const body = Array.from(el.querySelectorAll<HTMLElement>('*')).find((e) => /auto|scroll/.test(getComputedStyle(e).overflowY));
    return body ? { down: body.scrollHeight - body.clientHeight, across: body.scrollWidth - body.clientWidth } : null;
  });

// The owner's note (2026-11-29): the ticket needed a scroll to show its summary, Take, orders and Close. It runs down both lower rows since,
// beside a narrower This event.
test.describe('at 1920 x 1000', () => {
  test.use({ viewport: { width: 1920, height: 1000 } });

  test('the ticket shows all of itself with no scroll, its own and elsewhere orders and the Close included, and This event fits beside it', async ({ page, desk }) => {
    const market = 'KXFAKEFIT-26NOV29-T50';
    const event = eventOf(market);
    addSingleMarketEvent(desk, market, { yesBid: 4000, yesAsk: 6000 });
    desk.core.trading.setPosition(market, 100, 300_000);
    desk.core.trading.addElsewhere({ ticker: market, side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' });
    await page.goto('/');
    await openEvent(page, market);
    const ticket = ticketOf(page, event);
    await ticket.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => desk.core.trading.openOrders.length).toBe(1);
    await expect(ticket.getByRole('button', { name: 'Close the whole position' })).toBeVisible();
    await expect(ticket.getByText(/^Take: /).first()).toBeVisible();
    await desk.flush();

    await expect.poll(() => overflowOf(tabPart(page, event, 'ticket')), { message: 'the ticket needs no scroll' }).toEqual({ down: 0, across: 0 });
    await expect.poll(() => overflowOf(tabPart(page, event, 'event')), { message: 'This event needs no scroll' }).toEqual({ down: 0, across: 0 });
  });
});
