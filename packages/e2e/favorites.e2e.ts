/**
 * The search history and the favorites (Kenning's decision 58; packages/ui/src/shell/HistoryButton.tsx, favorites/FavoritesButton.tsx, favorites/favorites-watch.ts and the star
 * in event-tab/EventTab.tsx), against the fake core: the history lists the events opened, newest first, and a row opens one by the search's rules; a star in an event's
 * tab puts it under Favorites with its status from the catalog; a status that changes raises a quiet alert and a mark on the toolbar's star until the panel is opened;
 * the three "remove" buttons take away the right ones; both lists are saved in the workspace. Synthetic tickers only; no sleeps.
 */
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { expect, openEvent, stripTab, tabPart, test, toolbarField } from './fixtures';

const EV_A = 'KXFAVA-26NOV22';
const EV_B = 'KXFAVB-26NOV22';
const EV_C = 'KXFAVC-26NOV22';

/** Events with one market each (`KXFAVA-26NOV22-A` and so on), each with the status the catalog reports. */
function addEvent(desk: FakeDesk, eventTicker: string, title: string, status = 'active'): void {
  desk.core.addMarket({ ticker: `${eventTicker}-A`, title, eventTicker, status });
}

const historyButton = (page: Page) => page.getByTestId('history-button');
const historyPanel = (page: Page) => page.getByTestId('history-panel');
const favoritesButton = (page: Page) => page.getByTestId('favorites-button');
const favoritesPanel = (page: Page) => page.getByTestId('favorites-panel');
const star = (page: Page, eventTicker: string) => tabPart(page, eventTicker, 'header').getByTestId('tab-star');
const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });

/** Opens a toolbar panel unless it is already open. */
async function showPanel(button: ReturnType<typeof historyButton>, panel: ReturnType<typeof historyPanel>): Promise<void> {
  if (!(await panel.isVisible())) await button.click();
  await expect(panel).toBeVisible();
}

/** Closes a toolbar panel: Escape, then the button if that did not do it. */
async function hidePanel(page: Page, button: ReturnType<typeof historyButton>, panel: ReturnType<typeof historyPanel>): Promise<void> {
  await page.keyboard.press('Escape');
  if (await panel.isVisible()) await button.click();
  await expect(panel).toBeHidden();
}

/** The history's event tickers in the saved workspace, newest first. */
const savedHistory = (desk: FakeDesk) => desk.core.pageData.saved?.history?.map((h) => h.eventTicker);
/** The favorites' event tickers in the saved workspace. */
const savedFavorites = (desk: FakeDesk) => desk.core.pageData.saved?.favorites?.map((f) => f.eventTicker).sort();

/** Opens the first event (replacing nothing) and then each later one as a new tab beside it, the last one in view. */
async function openAll(page: Page, events: string[]): Promise<void> {
  for (const [i, ev] of events.entries()) {
    await openEvent(page, ev.split('-')[0]!, undefined, i === 0 ? {} : { override: true });
    await expect(stripTab(page, new RegExp(`^${ev}`))).toHaveAttribute('aria-selected', 'true');
    await expect(star(page, ev)).toBeVisible();
  }
}

/** Stars an event from its tab's header (bringing the tab into view), unless it is starred already. */
async function starEvent(page: Page, ev: string): Promise<void> {
  await stripTab(page, new RegExp(`^${ev}`)).click();
  await expect(star(page, ev)).toBeVisible();
  if ((await star(page, ev).getAttribute('aria-pressed')) !== 'true') await star(page, ev).click();
  await expect(star(page, ev)).toHaveAttribute('aria-pressed', 'true');
}

test('the history lists the events opened newest first; a row brings one back, and ✕ and Clear history take them away', async ({ page, desk }) => {
  addEvent(desk, EV_A, 'Fake favorites alpha');
  addEvent(desk, EV_B, 'Fake favorites beta');
  await page.goto('/');
  await showPanel(historyButton(page), historyPanel(page));
  await expect(historyPanel(page)).toContainText('No events opened yet.');
  await hidePanel(page, historyButton(page), historyPanel(page));

  await openEvent(page, 'KXFAVA');
  await expect(stripTab(page, new RegExp(`^${EV_A}`))).toHaveAttribute('aria-selected', 'true');
  await openEvent(page, 'KXFAVB');
  await expect(stripTab(page, new RegExp(`^${EV_B}`))).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, new RegExp(`^${EV_A}`))).toHaveCount(0); // Replace, the default

  await showPanel(historyButton(page), historyPanel(page));
  const rows = historyPanel(page).locator('[data-testid^="history-row-"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-testid', `history-row-${EV_B}`);
  await expect(rows.nth(1)).toHaveAttribute('data-testid', `history-row-${EV_A}`);
  await expect(historyPanel(page).getByTestId(`history-status-${EV_A}`)).toHaveText('open');

  // A click on the older row brings that event back, replacing the tab in view, and it moves to the top.
  await historyPanel(page).getByTestId(`history-open-${EV_A}`).click();
  await expect(stripTab(page, new RegExp(`^${EV_A}`))).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, new RegExp(`^${EV_B}`))).toHaveCount(0);
  await showPanel(historyButton(page), historyPanel(page));
  await expect(rows.nth(0)).toHaveAttribute('data-testid', `history-row-${EV_A}`);
  await expect(rows.nth(1)).toHaveAttribute('data-testid', `history-row-${EV_B}`);

  // Ctrl held, a click does the opposite: a new tab beside the one in view.
  await historyPanel(page).getByTestId(`history-open-${EV_B}`).click({ modifiers: ['Control'] });
  await expect(stripTab(page, new RegExp(`^${EV_B}`))).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, new RegExp(`^${EV_A}`))).toBeVisible();

  await showPanel(historyButton(page), historyPanel(page));
  await historyPanel(page).getByTestId(`history-forget-${EV_A}`).click();
  await expect(historyPanel(page).getByTestId(`history-row-${EV_A}`)).toHaveCount(0);
  await expect(historyPanel(page).getByTestId(`history-row-${EV_B}`)).toBeVisible();
  await historyPanel(page).getByTestId('history-clear').click();
  await expect(historyPanel(page)).toContainText('No events opened yet.');
  await expect.poll(() => savedHistory(desk) ?? []).toEqual([]);
});

test('the history is saved in the workspace and is there after a reload', async ({ page, desk }) => {
  addEvent(desk, EV_A, 'Fake favorites alpha');
  addEvent(desk, EV_B, 'Fake favorites beta');
  await page.goto('/');
  await openEvent(page, 'KXFAVA');
  await expect(stripTab(page, new RegExp(`^${EV_A}`))).toHaveAttribute('aria-selected', 'true');
  await openEvent(page, 'KXFAVB');
  await expect(stripTab(page, new RegExp(`^${EV_B}`))).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => savedHistory(desk)).toEqual([EV_B, EV_A]);

  await page.reload();
  await expect(toolbarField(page)).toBeEnabled();
  await showPanel(historyButton(page), historyPanel(page));
  const rows = historyPanel(page).locator('[data-testid^="history-row-"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-testid', `history-row-${EV_B}`);
  await expect(rows.nth(1)).toHaveAttribute('data-testid', `history-row-${EV_A}`);
});

test('the star in an event tab lists it under Favorites with its status; starring again takes it off', async ({ page, desk }) => {
  addEvent(desk, EV_A, 'Fake favorites alpha');
  await page.goto('/');
  await openEvent(page, 'KXFAVA');
  await expect(star(page, EV_A)).toHaveAttribute('aria-pressed', 'false');

  await star(page, EV_A).click();
  await expect(star(page, EV_A)).toHaveAttribute('aria-pressed', 'true');
  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(favoritesPanel(page).getByTestId(`favorite-row-${EV_A}`)).toBeVisible();
  await expect(favoritesPanel(page).getByTestId(`favorite-status-${EV_A}`)).toHaveText('open');
  await expect.poll(() => savedFavorites(desk)).toEqual([EV_A]);

  await hidePanel(page, favoritesButton(page), favoritesPanel(page));
  await star(page, EV_A).click();
  await expect(star(page, EV_A)).toHaveAttribute('aria-pressed', 'false');
  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(favoritesPanel(page).getByTestId(`favorite-row-${EV_A}`)).toHaveCount(0);
  await expect.poll(() => savedFavorites(desk) ?? []).toEqual([]);
});

test('a favorite whose markets close shows closed after the next look, with a quiet alert and a mark on the star until the panel is opened', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: `${EV_A}-A`, title: 'Fake favorites alpha', eventTicker: EV_A });
  desk.core.addMarket({ ticker: `${EV_A}-B`, title: 'Fake favorites alpha two', eventTicker: EV_A });
  // The page's clock is Playwright's, so the minute between looks passes when the test says so.
  await page.clock.install({ time: new Date('2026-11-22T10:00:00Z') });
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  await openEvent(page, 'KXFAVA');
  await star(page, EV_A).click();
  await expect(star(page, EV_A)).toHaveAttribute('aria-pressed', 'true');

  // The first look has been made, and is open: only a change from a status seen raises anything. Opening the panel clears any mark, so close it again.
  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(favoritesPanel(page).getByTestId(`favorite-status-${EV_A}`)).toHaveText('open');
  await hidePanel(page, favoritesButton(page), favoritesPanel(page));
  await expect(page.getByTestId('favorites-mark')).toHaveCount(0);

  desk.core.setStatus(`${EV_A}-A`, 'closed');
  desk.core.setStatus(`${EV_A}-B`, 'closed');
  await page.clock.runFor(61_000);

  await expect(page.getByTestId('favorites-mark')).toBeVisible();
  await alertsButton(page).click();
  await expect(page.getByRole('region', { name: 'Alert history' }).getByRole('listitem').first()).toContainText(/is now closed \(was open\)/);

  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(favoritesPanel(page).getByTestId(`favorite-status-${EV_A}`)).toHaveText('closed');
  await expect(page.getByTestId('favorites-mark')).toHaveCount(0);
});

test('Remove selected, Remove all settled and Remove all closed take off exactly the right favorites, and the removal is saved', async ({ page, desk }) => {
  addEvent(desk, EV_A, 'Fake favorites alpha', 'active');
  addEvent(desk, EV_B, 'Fake favorites beta', 'closed');
  addEvent(desk, EV_C, 'Fake favorites gamma', 'finalized');
  await page.goto('/');
  await openAll(page, [EV_A, EV_B, EV_C]);
  for (const ev of [EV_A, EV_B, EV_C]) await starEvent(page, ev);
  await expect.poll(() => savedFavorites(desk)).toEqual([EV_A, EV_B, EV_C]);

  await showPanel(favoritesButton(page), favoritesPanel(page));
  const panel = favoritesPanel(page);
  await expect(panel.getByTestId(`favorite-status-${EV_A}`)).toHaveText('open');
  await expect(panel.getByTestId(`favorite-status-${EV_B}`)).toHaveText('closed');
  await expect(panel.getByTestId(`favorite-status-${EV_C}`)).toHaveText('settled');
  await expect(panel.getByTestId('favorites-remove-selected')).toBeDisabled();

  // Remove selected: only the ticked one (the closed one) goes.
  await panel.getByTestId(`favorite-tick-${EV_B}`).check();
  await expect(panel.getByTestId('favorites-remove-selected')).toBeEnabled();
  await panel.getByTestId('favorites-remove-selected').click();
  await expect(panel.getByTestId(`favorite-row-${EV_B}`)).toHaveCount(0);
  await expect(panel.getByTestId(`favorite-row-${EV_A}`)).toBeVisible();
  await expect(panel.getByTestId(`favorite-row-${EV_C}`)).toBeVisible();
  await expect.poll(() => savedFavorites(desk)).toEqual([EV_A, EV_C]);

  // Star the closed one again: Remove all settled takes only the settled one.
  await hidePanel(page, favoritesButton(page), favoritesPanel(page));
  await starEvent(page, EV_B);
  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(panel.getByTestId(`favorite-status-${EV_B}`)).toHaveText('closed');
  await panel.getByTestId('favorites-remove-settled').click();
  await expect(panel.getByTestId(`favorite-row-${EV_C}`)).toHaveCount(0);
  await expect(panel.getByTestId(`favorite-row-${EV_A}`)).toBeVisible();
  await expect(panel.getByTestId(`favorite-row-${EV_B}`)).toBeVisible();
  await expect.poll(() => savedFavorites(desk)).toEqual([EV_A, EV_B]);

  // Star the settled one again: Remove all closed takes the closed and the settled, and leaves the open one.
  await hidePanel(page, favoritesButton(page), favoritesPanel(page));
  await starEvent(page, EV_C);
  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(panel.getByTestId(`favorite-status-${EV_C}`)).toHaveText('settled');
  await panel.getByTestId('favorites-remove-closed').click();
  await expect(panel.getByTestId(`favorite-row-${EV_B}`)).toHaveCount(0);
  await expect(panel.getByTestId(`favorite-row-${EV_C}`)).toHaveCount(0);
  await expect(panel.getByTestId(`favorite-row-${EV_A}`)).toBeVisible();
  await expect.poll(() => savedFavorites(desk)).toEqual([EV_A]);

  await page.reload();
  await expect(toolbarField(page)).toBeEnabled();
  await showPanel(favoritesButton(page), favoritesPanel(page));
  await expect(favoritesPanel(page).locator('[data-testid^="favorite-row-"]')).toHaveCount(1);
  await expect(favoritesPanel(page).getByTestId(`favorite-row-${EV_A}`)).toBeVisible();
});

test('an event reopened from the history in a new tab opens on its busiest market, so its chart has one to draw (the owner, 2026-11-25)', async ({ page, desk }) => {
  const MULTI = 'KXFAVM-26NOV22';
  desk.core.addMarket({ ticker: `${MULTI}-QUIET`, title: 'Fake multi quiet', eventTicker: MULTI, volume24h: 10 });
  desk.core.addMarket({ ticker: `${MULTI}-BUSY`, title: 'Fake multi busy', eventTicker: MULTI, volume24h: 500 });
  desk.core.events.set(MULTI, eventView(MULTI, [{ ticker: `${MULTI}-QUIET`, label: 'Quiet' }, { ticker: `${MULTI}-BUSY`, label: 'Busy' }]));
  addEvent(desk, EV_A, 'Fav alpha');
  await page.goto('/');
  await openEvent(page, MULTI, 'Fake multi quiet'); // opened on the quiet market from the search
  await openEvent(page, EV_A.split('-')[0]!); // Replace: the multi-market event's tab goes
  await expect(stripTab(page, new RegExp(`^${MULTI}`))).toHaveCount(0);

  await showPanel(historyButton(page), historyPanel(page));
  await page.getByTestId(`history-open-${MULTI}`).click();
  const busy = tabPart(page, MULTI, 'outcomes').locator(`[data-testid="event-row"][data-ticker="${MULTI}-BUSY"]`);
  await expect(busy).toHaveAttribute('data-selected', '');
});
