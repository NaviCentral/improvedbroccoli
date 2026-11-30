import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, stripTab, test, toolbarField } from './fixtures';

// The market picker's behaviours in the toolbar's field (packages/ui/src/market-search.ts and shell/Toolbar.tsx), against the fake core (KaDesk's decision 62). The fake core's
// search follows the real catalog's: every word in the ticker or title, the busiest (24-hour volume) first, at most the request's limit. The list leads with events
// (Kenning's decision 53, item 10): an event's row, then its markets beneath, so every hit's market is two options (its event's row and its own) unless an event has several.

/** The toolbar holds the page's one picker; its list and messages drop from it. */
const tickerBox = (page: Page) => page.getByTestId('page-toolbar');

/** The search messages the page sent so far. */
function searches(desk: FakeDesk): { text: unknown; limit: unknown }[] {
  return desk.core.received.filter((m) => m.type === 'search').map((m) => ({ text: (m as { text?: unknown }).text, limit: (m as { limit?: unknown }).limit }));
}

/** Opens the page and types into the picker's field as keystrokes come, with no pause between them (several input events at once). */
async function typeInPicker(page: Page, text: string): Promise<void> {
  const field = toolbarField(page);
  await field.click();
  await field.pressSequentially(text);
}

/** The page's pause after the last key before a search is sent (DEBOUNCE_MS in packages/ui/src/market-search.ts). */
const DEBOUNCE_MS = 250;

/**
 * Opens the page with its timers on Playwright's clock, paused once it has loaded: the page's timers (the picker's pause before a search)
 * then move only when the test runs the clock, so no typing speed or runner slowness decides how many searches are sent. The fake core's
 * own timers run on Node's real clock and are not affected (docs/screen.md, "Testing the window").
 *
 * `desk.flush()` waits on the page's own setTimeout(0), which the paused clock never fires: it would hang. So while the clock is paused a
 * test waits on the screen (the list) instead, and calls `settled(page, desk)` before it reads what the core received.
 */
async function openOnPausedClock(page: Page): Promise<void> {
  await page.clock.install({ time: new Date('2026-11-22T10:00:00Z') });
  await page.goto('/');
  // The field is off until the page has read its saved workspace from the core: wait for that before the clock stops (a click waits for it itself).
  await expect(toolbarField(page)).toBeEnabled();
  await page.clock.pauseAt(new Date('2026-11-22T10:05:00Z'));
}

/**
 * Flushes, so `desk.core.received` is complete, with the page's clock still paused: the shim's idle() waits on a MessageChannel turn, not a
 * timer, so a flush works under a paused clock and no page timer moves meanwhile.
 */
async function settled(_page: Page, desk: FakeDesk): Promise<void> {
  await desk.flush();
}

function options(page: Page) {
  return tickerBox(page).getByRole('listbox', { name: 'Markets found' }).getByRole('option');
}

test('words find the markets whose title has them, listed under their event with its title, ticker and status', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51', eventTicker: 'KXFAKE-26NOV22', eventTitle: 'Fake high temperature event' });
  desk.core.addMarket({ ticker: 'KXOTHER-26NOV22-Q1', title: 'Other rainfall above 2 inches', eventTicker: 'KXOTHER-26NOV22' });
  await page.goto('/');
  await typeInPicker(page, 'high temperature');

  // The event's row, then its market beneath it.
  await expect(options(page)).toHaveCount(2);
  const event = options(page).nth(0);
  await expect(event).toContainText('Fake high temperature event');
  await expect(event).toContainText('KXFAKE-26NOV22');
  await expect(event).toContainText('open');
  const market = options(page).nth(1);
  await expect(market).toContainText('Fake high temperature 50 to 51');
  await expect(market).toContainText('KXFAKE-26NOV22-P10');
  const count = tickerBox(page).getByText('1 event, 1 market shown.');
  await expect(count).toBeVisible();
  await expect(toolbarField(page)).toHaveAttribute('aria-expanded', 'true');
  // The count has its own line above the first row, not drawn over it.
  const countBox = await count.boundingBox();
  const firstBox = await event.boundingBox();
  expect(countBox!.y + countBox!.height).toBeLessThanOrEqual(firstBox!.y + 1);
});

test('a ticker finds its market, in any case', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P11', title: 'Fake high temperature 52 to 53' });
  await page.goto('/');
  await typeInPicker(page, 'kxfake-26nov22-p10');

  await expect(options(page)).toHaveCount(2); // its event's row, then it
  await expect(options(page).nth(1)).toContainText('KXFAKE-26NOV22-P10');
  await expect(tickerBox(page).getByText('1 event, 1 market shown.')).toBeVisible();
});

test('an event\'s ticker finds that event\'s markets, the busiest first', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKEEVT-26NOV22-A', title: 'Fake event A', eventTicker: 'KXFAKEEVT-26NOV22', volume24h: 10 });
  desk.core.addMarket({ ticker: 'KXFAKEEVT-26NOV22-B', title: 'Fake event B', eventTicker: 'KXFAKEEVT-26NOV22', volume24h: 900 });
  desk.core.addMarket({ ticker: 'KXELSE-26NOV22-A', title: 'Fake else', eventTicker: 'KXELSE-26NOV22', volume24h: 5000 });
  await page.goto('/');
  await typeInPicker(page, 'KXFAKEEVT-26NOV22');

  await expect(options(page)).toHaveCount(3); // the event's row, then its two markets
  await expect(tickerBox(page).getByText('1 event, 2 markets shown.')).toBeVisible();
  // The busiest (24-hour volume) first, as the core orders them; the first row (the event's) is the highlighted one.
  await expect(options(page).nth(0)).toContainText('KXFAKEEVT-26NOV22');
  await expect(options(page).nth(1)).toContainText('KXFAKEEVT-26NOV22-B');
  await expect(options(page).nth(2)).toContainText('KXFAKEEVT-26NOV22-A');
  await expect(options(page).nth(0)).toHaveAttribute('aria-selected', 'true');
});

test('clicking a market opens its event in a tab', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51', eventTicker: 'KXFAKE-26NOV22' });
  await page.goto('/');
  await typeInPicker(page, 'high temperature');
  await options(page).nth(1).click();

  await expect(stripTab(page, /^KXFAKE-26NOV22/)).toHaveAttribute('aria-selected', 'true');
  await expect(eventTab(page, 'KXFAKE-26NOV22')).toBeVisible();
  // The list closes, and the field keeps the ticker.
  await expect(options(page)).toHaveCount(0);
  await expect(toolbarField(page)).toHaveValue('KXFAKE-26NOV22-P10');
  await expect(toolbarField(page)).toHaveAttribute('aria-expanded', 'false');
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'live-subscribe' && (m as { ticker?: unknown }).ticker === 'KXFAKE-26NOV22-P10')).not.toHaveLength(0);
});

test('picking an event\'s row leaves an open tab on its selected market', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXKEEP-26NOV22-A', title: 'Fake keep alpha', eventTicker: 'KXKEEP-26NOV22', volume24h: 900 });
  desk.core.addMarket({ ticker: 'KXKEEP-26NOV22-B', title: 'Fake keep beta', eventTicker: 'KXKEEP-26NOV22', volume24h: 100 });
  await page.goto('/');
  await openEvent(page, 'KXKEEP', 'KXKEEP-26NOV22-B'); // the second market's row: its tab opens on it
  await expect(stripTab(page, /^KXKEEP-26NOV22-B/)).toHaveAttribute('aria-selected', 'true');

  await openEvent(page, 'KXKEEP'); // the event's row (the first)
  await expect(stripTab(page, /^KXKEEP-26NOV22-B/)).toHaveAttribute('aria-selected', 'true');
});

test('Down twice then Enter picks the second event\'s row and opens that event', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKEONE-26NOV22-P10', title: 'Fake high temperature 50 to 51', eventTicker: 'KXFAKEONE-26NOV22', volume24h: 900 });
  desk.core.addMarket({ ticker: 'KXFAKETWO-26NOV22-P11', title: 'Fake high temperature 52 to 53', eventTicker: 'KXFAKETWO-26NOV22', volume24h: 100 });
  await page.goto('/');
  await typeInPicker(page, 'high temperature');
  await expect(tickerBox(page).getByText('2 events, 2 markets shown.')).toBeVisible();
  await expect(options(page)).toHaveCount(4); // the busiest event's row and market, then the other's
  await expect(options(page).nth(0)).toHaveAttribute('aria-selected', 'true');

  const field = toolbarField(page);
  await field.press('ArrowDown'); // the first event's market
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await field.press('ArrowDown'); // the second event's row
  await expect(options(page).nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(options(page).nth(2)).toContainText('KXFAKETWO-26NOV22');
  await field.press('Enter');

  await expect(stripTab(page, /^KXFAKETWO-26NOV22/)).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, /^KXFAKEONE-26NOV22/)).toHaveCount(0);
  await expect(options(page)).toHaveCount(0);
});

test('words no market has show "No market found." and list nothing', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  await page.goto('/');
  await typeInPicker(page, 'zebra crossing');

  await expect(tickerBox(page).getByText('No market found.')).toBeVisible();
  await expect(options(page)).toHaveCount(0);
  await expect(toolbarField(page)).toHaveAttribute('aria-expanded', 'false');
});

test('every word must be in the market: one that is missing finds nothing', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  await page.goto('/');
  await typeInPicker(page, 'high rainfall');

  await expect(tickerBox(page).getByText('No market found.')).toBeVisible();
  await expect(options(page)).toHaveCount(0);
});

test('empty text lists nothing and sends no search; one character asks for two', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  await openOnPausedClock(page);
  const field = toolbarField(page);
  await expect(field).toHaveValue('');
  await expect(options(page)).toHaveCount(0);
  await expect(field).toHaveAttribute('aria-expanded', 'false');

  await typeInPicker(page, 'h');
  await expect(tickerBox(page).getByText('Type at least 2 characters.')).toBeVisible();
  await expect(options(page)).toHaveCount(0);

  // Longer than the pause, so that a search that was going to be sent would have been.
  await page.clock.runFor(2 * DEBOUNCE_MS);
  await settled(page, desk);
  expect(searches(desk)).toHaveLength(0);
});

test('Escape clears the field and the list, and sends nothing more', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  await openOnPausedClock(page);
  await typeInPicker(page, 'high temperature');
  await page.clock.runFor(DEBOUNCE_MS);
  await expect(options(page)).toHaveCount(2);
  // The list is showing the search's reply, so the search has reached the core.
  const before = searches(desk).length;
  expect(before).toBe(1);

  const field = toolbarField(page);
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(options(page)).toHaveCount(0);
  await expect(tickerBox(page).getByText('1 event, 1 market shown.')).toHaveCount(0);
  await page.clock.runFor(2 * DEBOUNCE_MS);
  await settled(page, desk);
  expect(searches(desk)).toHaveLength(before);
});

test('the search asks for 30 and the list shows the first 30 with the note to add a word', async ({ page, desk }) => {
  for (let i = 0; i < 35; i++) {
    // Volumes descend with the number, so the first 30 are 00 to 29.
    desk.core.addMarket({ ticker: `KXFAKEMANY-26NOV22-M${String(i).padStart(2, '0')}`, title: `Fake many ${i}`, volume24h: 1000 - i, eventTicker: 'KXFAKEMANY-26NOV22', eventTitle: 'Fake many event' });
  }
  await page.goto('/');
  await typeInPicker(page, 'fakemany');

  // One event's row and its 30 markets.
  await expect(options(page)).toHaveCount(31);
  await expect(tickerBox(page).getByText('Showing the first 30: add a word to narrow it.')).toBeVisible();
  await expect(options(page).nth(1)).toContainText('KXFAKEMANY-26NOV22-M00');
  await expect(options(page).last()).toContainText('KXFAKEMANY-26NOV22-M29');
  await desk.flush();
  expect(searches(desk).at(-1)).toEqual({ text: 'fakemany', limit: 30 });
});

test('fewer than 30 hits show their count, not the limit\'s note', async ({ page, desk }) => {
  for (let i = 0; i < 3; i++) desk.core.addMarket({ ticker: `KXFAKEFEW-26NOV22-M${i}`, title: `Fake few ${i}` });
  await page.goto('/');
  await typeInPicker(page, 'fakefew');

  await expect(options(page)).toHaveCount(6); // each market is its own event in the fake core: three events' rows and their markets
  await expect(tickerBox(page).getByText('3 events, 3 markets shown.')).toBeVisible();
  await expect(tickerBox(page).getByText(/Showing the first/)).toHaveCount(0);
});

test('typing fast sends one search, for the last words', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P11', title: 'Fake high temperature 52 to 53' });
  desk.core.addMarket({ ticker: 'KXOTHER-26NOV22-Q1', title: 'Other rainfall above 2 inches' });
  await openOnPausedClock(page);
  // Many input events with the page's clock stopped: each restarts the pause before a search is sent.
  await typeInPicker(page, 'fake high temperature');

  // One millisecond short of the pause: nothing is sent yet.
  await page.clock.runFor(DEBOUNCE_MS - 1);
  // A page round trip, so a search the page made during that run has reached the core's list before it is read.
  await page.evaluate(() => undefined);
  expect(searches(desk)).toEqual([]);

  await page.clock.runFor(1);
  await expect(options(page)).toHaveCount(4);
  await expect(tickerBox(page).getByText('2 events, 2 markets shown.')).toBeVisible();
  await settled(page, desk);
  expect(searches(desk)).toEqual([{ text: 'fake high temperature', limit: 30 }]);
});

test('a pause between two typings sends a search for each', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P10', title: 'Fake high temperature 50 to 51' });
  desk.core.addMarket({ ticker: 'KXFAKE-26NOV22-P11', title: 'Fake low temperature 40 to 41' });
  await openOnPausedClock(page);
  await typeInPicker(page, 'fake');
  // The pause passes: the first search is sent.
  await page.clock.runFor(DEBOUNCE_MS);
  await expect(options(page)).toHaveCount(4);

  await toolbarField(page).pressSequentially(' high');
  await page.clock.runFor(DEBOUNCE_MS);
  await expect(options(page)).toHaveCount(2);
  await settled(page, desk);
  expect(searches(desk)).toEqual([
    { text: 'fake', limit: 30 },
    { text: 'fake high', limit: 30 },
  ]);
});

/** Two events with a market each, for the tests of what Enter does. */
function twoEvents(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: 'KXPICKA-26NOV22-A', title: 'Fake pick alpha', eventTicker: 'KXPICKA-26NOV22' });
  desk.core.addMarket({ ticker: 'KXPICKB-26NOV22-A', title: 'Fake pick beta', eventTicker: 'KXPICKB-26NOV22' });
}

test('the field says before Enter what Enter will do, and Ctrl inverts it', async ({ page, desk }) => {
  twoEvents(desk);
  await page.goto('/');
  const label = page.getByTestId('enter-label');
  await expect(label).toHaveText('↵ new tab'); // the Account tab is in view: nothing to replace
  await openEvent(page, 'KXPICKA');

  // Replace is the default while an event tab is in view.
  await toolbarField(page).fill('KXPICKB');
  await expect(options(page)).toHaveCount(2);
  await expect(label).toHaveText('↵ replaces tab');
  await page.keyboard.down('Control');
  await expect(label).toHaveText('↵ new tab');
  await page.keyboard.up('Control');
  await expect(label).toHaveText('↵ replaces tab');

  // An event that is open comes forward, whatever the mode.
  await toolbarField(page).fill('KXPICKA');
  await expect(options(page)).toHaveCount(2);
  await expect(label).toHaveText('↵ goes to open tab');
});

test('Enter replaces the tab in view and Ctrl+Enter opens a new one beside it', async ({ page, desk }) => {
  twoEvents(desk);
  await page.goto('/');
  await openEvent(page, 'KXPICKA');
  await expect(stripTab(page, /^KXPICKA/)).toBeVisible();

  await toolbarField(page).fill('KXPICKB');
  await expect(options(page)).toHaveCount(2);
  await toolbarField(page).press('Enter');
  await expect(stripTab(page, /^KXPICKB/)).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, /^KXPICKA/)).toHaveCount(0);

  await toolbarField(page).fill('KXPICKA');
  await expect(options(page)).toHaveCount(2);
  await toolbarField(page).press('Control+Enter');
  await expect(stripTab(page, /^KXPICKA/)).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, /^KXPICKB/)).toBeVisible();
});

test('a middle-click on a result does the opposite of the mode, like Ctrl+Enter', async ({ page, desk }) => {
  twoEvents(desk);
  await page.goto('/');
  await openEvent(page, 'KXPICKA');
  await openEvent(page, 'KXPICKB', undefined, { override: true });

  await expect(stripTab(page, /^KXPICKA/)).toBeVisible();
  await expect(stripTab(page, /^KXPICKB/)).toHaveAttribute('aria-selected', 'true');
});

test('a Ctrl+click on a result does the opposite of the mode, like Ctrl+Enter', async ({ page, desk }) => {
  twoEvents(desk);
  await page.goto('/');
  await openEvent(page, 'KXPICKA');
  await expect(stripTab(page, /^KXPICKA/)).toBeVisible();

  await toolbarField(page).fill('KXPICKB');
  await expect(options(page)).toHaveCount(2);
  await options(page).first().click({ modifiers: ['Control'] });
  await expect(stripTab(page, /^KXPICKB/)).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, /^KXPICKA/)).toBeVisible();
});
