/**
 * The tabs (docs/screen.md, "The rules" 1 to 4, 7, 10 and 11; shell/PageShell.tsx, workspace/workspace-model.ts), against the fake core:
 * an open event goes to its tab, Replace and New, a tab with something at stake is never replaced, the cap of 10 and its offer, closing a
 * tab with something at stake, Ctrl+Shift+T, the tab keys and the workspace restored after a reload. Synthetic tickers only; no sleeps.
 */
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, stripTab, tabPart, test, toolbarField } from './fixtures';

const event = (n: number) => `KXTAB${String(n).padStart(2, '0')}-26NOV22`;
const market = (n: number) => `${event(n)}-A`;
/** The tab of event n in the strip (its name starts with the ticker, then its position and marks). */
const tabOf = (page: Page, n: number) => stripTab(page, new RegExp(`^${event(n)}`));
const field = (page: Page) => toolbarField(page);

/** Events 1 to `count`, each with two markets in the catalog (what the field finds) and a view (what its tab reads). */
function setUpEvents(desk: FakeDesk, count: number): void {
  for (let n = 1; n <= count; n++) {
    const specs = ['A', 'B'].map((x) => ({ ticker: `${event(n)}-${x}`, label: `Outcome ${x}` }));
    for (const s of specs) desk.core.addMarket({ ticker: s.ticker, title: `Fake tab ${n} ${s.label}`, eventTicker: event(n) });
    desk.core.events.set(event(n), eventView(event(n), specs, { seriesTicker: 'KXFAKETAB', title: `Highest temperature in Tabville on Nov 22, 2026?` }));
  }
}

/** Opens events 1 to `count`, each in a new tab (Ctrl+Enter's way), the last in view. */
async function openAll(page: Page, count: number): Promise<void> {
  for (let n = 1; n <= count; n++) await openEvent(page, market(n), undefined, { override: n > 1 });
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(count + 1);
}

test('an open event goes to its tab with the picked market selected, in the strip after the Account tab', async ({ page, desk }) => {
  setUpEvents(desk, 1);
  await page.goto('/');
  await openEvent(page, market(1).replace('-A', '-B'));

  await expect(tabOf(page, 1)).toHaveAttribute('aria-selected', 'true');
  await expect(stripTab(page, 'Account')).toHaveAttribute('aria-selected', 'false');
  await expect(tabOf(page, 1)).toContainText(market(1).replace('-A', '-B')); // its accessible name starts with the picked market's ticker
  await expect(page.getByTestId(`tab-${event(1)}`)).toContainText('High temp Tabville, Nov 22 · Outcome B'); // the label is in words: the event, then the market's own label
  await expect(page.getByTestId(`tab-${event(1)}`)).toHaveAttribute('title', `Highest temperature in Tabville on Nov 22, 2026? · Outcome B · ${market(1).replace('-A', '-B')}`);
  await expect(tabPart(page, event(1), 'outcomes').locator('[data-testid="event-row"][data-selected]')).toContainText('Outcome B'); // the selected row (the candles have no heading since decision 54)
});

test('an event that is already open comes forward and is never duplicated', async ({ page, desk }) => {
  setUpEvents(desk, 2);
  await page.goto('/');
  await openAll(page, 2);
  await expect(tabOf(page, 2)).toHaveAttribute('aria-selected', 'true');

  await openEvent(page, market(1));
  await expect(tabOf(page, 1)).toHaveAttribute('aria-selected', 'true');
  await expect(tabOf(page, 1)).toHaveCount(1);
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(3);
});

test('Replace is the default: a pick replaces the tab in view, and Ctrl+Enter opens a new one instead', async ({ page, desk }) => {
  setUpEvents(desk, 3);
  await page.goto('/');
  await openEvent(page, market(1));
  await openEvent(page, market(2));
  await expect(tabOf(page, 2)).toHaveAttribute('aria-selected', 'true');
  await expect(tabOf(page, 1)).toHaveCount(0);
  await expect(eventTab(page, event(1))).toHaveCount(0);

  await openEvent(page, market(3), undefined, { override: true });
  await expect(tabOf(page, 3)).toHaveAttribute('aria-selected', 'true');
  await expect(tabOf(page, 2)).toBeVisible();
});

test('a tab with something at stake is never replaced: the field says so, and the pick opens a new tab', async ({ page, desk }) => {
  setUpEvents(desk, 2);
  desk.core.account.setPosition(market(1), 100);
  await page.goto('/');
  await openEvent(page, market(1));
  await expect(tabOf(page, 1)).toContainText('+1'); // the position is read: the tab holds it

  await field(page).fill(market(2));
  // Enter picks the highlighted result: wait for the search's answer before it (the label above the result says what it will do).
  await expect(page.getByRole('listbox', { name: 'Markets found' }).getByRole('option').first()).toBeVisible();
  await expect(page.getByTestId('enter-label')).toHaveText('↵ new tab (this tab has a position)');
  await field(page).press('Enter');

  await expect(tabOf(page, 2)).toHaveAttribute('aria-selected', 'true');
  await expect(tabOf(page, 1)).toBeVisible();
});

test('at 10 event tabs a new-tab pick offers to close the one looked at longest ago with nothing at stake', async ({ page, desk }) => {
  setUpEvents(desk, 11);
  await page.goto('/');
  await openAll(page, 10);

  await openEvent(page, market(11), undefined, { override: true });
  const dialog = page.getByRole('alertdialog', { name: 'Close a tab to make room?' });
  await expect(dialog).toContainText(`Close ${event(1)}`);
  // The open dialog hides the page behind it from the accessibility tree: count the tabs with it included.
  await expect(page.getByRole('tablist', { name: 'Tabs', includeHidden: true }).getByRole('tab', { includeHidden: true })).toHaveCount(11);
  await dialog.getByRole('button', { name: `Close ${event(1)}` }).click();

  await expect(tabOf(page, 1)).toHaveCount(0);
  await expect(tabOf(page, 11)).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(11);
});

test('at 10 event tabs that all have something at stake, a pick says so and opens nothing', async ({ page, desk }) => {
  setUpEvents(desk, 11);
  for (let n = 1; n <= 10; n++) desk.core.account.setPosition(market(n), 100);
  await page.goto('/');
  await openAll(page, 10);
  await expect(tabOf(page, 10)).toContainText('+1');
  await expect(tabOf(page, 1)).toContainText('+1');

  await openEvent(page, market(11));
  await expect(page.getByTestId('toolbar-note')).toHaveText('All 10 tabs have something at stake, so nothing opened. Close one first.');
  await expect(tabOf(page, 11)).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(11);
});

test('closing a tab with nothing at stake just closes it, and Ctrl+Shift+T brings it back', async ({ page, desk }) => {
  setUpEvents(desk, 2);
  await page.goto('/');
  await openAll(page, 2);

  await page.getByRole('button', { name: `Close ${event(2)}` }).click();
  await expect(tabOf(page, 2)).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(tabOf(page, 1)).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('Control+Shift+T');
  await expect(tabOf(page, 2)).toHaveAttribute('aria-selected', 'true');
});

test('closing a tab with something at stake asks once, naming it', async ({ page, desk }) => {
  setUpEvents(desk, 1);
  desk.core.account.setPosition(market(1), 100);
  await page.goto('/');
  await openEvent(page, market(1));
  await expect(tabOf(page, 1)).toContainText('+1');

  await page.getByRole('button', { name: `Close ${event(1)}` }).click();
  const dialog = page.getByRole('alertdialog', { name: `Close ${event(1)}?` });
  await expect(dialog).toContainText(`${event(1)} has a position`);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(tabOf(page, 1)).toBeVisible();

  await page.getByRole('button', { name: `Close ${event(1)}` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Close tab' }).click();
  await expect(tabOf(page, 1)).toHaveCount(0);
  await expect(stripTab(page, 'Account')).toHaveAttribute('aria-selected', 'true');
});

test('a resting order placed in a hidden tab\'s market is its stake too: closing that tab asks, naming the order', async ({ page, desk }) => {
  // The tab's sections unmount while it is hidden, and the side panel's Account section is the page's, not the tab's (decision 54): the
  // stake is the tab's own report, from the account view it keeps holding, so a hidden tab is never closed without the question (rule 10).
  setUpEvents(desk, 2);
  await page.goto('/');
  await openAll(page, 2);
  await expect(tabOf(page, 1)).toHaveAttribute('aria-selected', 'false'); // hidden behind tab 2

  desk.core.account.addOrder({ orderId: 'o-hidden', ticker: market(1), side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  await desk.flush();

  await page.getByRole('button', { name: `Close ${event(1)}` }).click();
  const dialog = page.getByRole('alertdialog', { name: `Close ${event(1)}?` });
  await expect(dialog).toContainText(`${event(1)} has a resting order`);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(tabOf(page, 1)).toBeVisible();

  // Gone from Kalshi: the stake goes with it, still with the tab hidden, and the close is plain.
  desk.core.account.removeOrder('o-hidden');
  await desk.flush();
  await page.getByRole('button', { name: `Close ${event(1)}` }).click();
  await expect(tabOf(page, 1)).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('Ctrl+1 goes to the Account tab, Ctrl+2 and up to the event tabs in order, Ctrl+9 to the last, and Ctrl+Tab steps through them', async ({ page, desk }) => {
  setUpEvents(desk, 3);
  await page.goto('/');
  await openAll(page, 3);

  await page.keyboard.press('Control+1');
  await expect(stripTab(page, 'Account')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Control+2');
  await expect(tabOf(page, 1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Control+9');
  await expect(tabOf(page, 3)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Control+Tab');
  await expect(stripTab(page, 'Account')).toHaveAttribute('aria-selected', 'true'); // wraps
  await page.keyboard.press('Control+Shift+Tab');
  await expect(tabOf(page, 3)).toHaveAttribute('aria-selected', 'true');
});

test('the open tabs, the market selected in each and the one in view are restored after a reload', async ({ page, desk }) => {
  setUpEvents(desk, 2);
  await page.goto('/');
  await openEvent(page, market(1).replace('-A', '-B'));
  await openEvent(page, market(2), undefined, { override: true });
  await stripTab(page, new RegExp(`^${event(1)}`)).click();
  // The page saves a moment after the last change.
  await expect.poll(() => desk.core.pageData.saved?.tabs.length).toBe(2);
  await expect.poll(() => desk.core.pageData.saved?.active).toBe(0);

  await page.reload();
  await expect(tabOf(page, 1)).toHaveAttribute('aria-selected', 'true');
  await expect(tabOf(page, 2)).toBeVisible();
  await expect(tabPart(page, event(1), 'outcomes').locator('[data-testid="event-row"][data-selected]')).toContainText('Outcome B'); // the selected row (the candles have no heading since decision 54)
});
