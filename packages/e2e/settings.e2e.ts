/**
 * The settings dialog (docs/screen.md, "Settings"; packages/ui/src/settings/SettingsDialog.tsx), opened from the toolbar's gear: kept few and
 * global. The dialog opens with the settings as the core holds them, and each change is sent to the core as the new settings. The fake core
 * keeps a saved set in memory (`desk.core.settings`, the defaults until a save; a test may set it) and answers `settings-load` with it, as the
 * real core does, so a change is kept across a reload and the grid and the toolbar follow it.
 */
import type { Page } from '@playwright/test';
import type { AppSettings } from '@improvedbroccoli/protocol';
import { eventView, type FakeDesk } from '@improvedbroccoli/fake-core';
import { accountTab, eventTab, expect, openEvent, stripTab, tabPart, test, toolbarField } from './fixtures';

const EVENT = 'KXSETTINGS-26NOV23';
const M_A = `${EVENT}-A`;
const M_B = `${EVENT}-B`;

/** A two-outcome event with no strikes, which the page shows as the grid. */
function setUpGridEvent(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: M_A, title: 'Settings alpha', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_B, title: 'Settings beta', eventTicker: EVENT });
  desk.core.events.set(
    EVENT,
    eventView(EVENT, [
      { ticker: M_A, label: 'Alpha', yesBid: 4700, yesAsk: 5100 },
      { ticker: M_B, label: 'Beta', yesBid: 2100, yesAsk: 2500 },
    ]),
  );
}

const gear = (page: Page) => page.getByTestId('settings-button');
const dialog = (page: Page) => page.getByTestId('settings-dialog');
/** The settings the page has sent the core to save, in order. */
const saves = (desk: FakeDesk): AppSettings[] => desk.core.received.flatMap((m) => (m.type === 'settings-save' ? [m.settings] : []));

/** Opens the page and the dialog, and waits for the settings to be read (the dialog's fields are off until they are). */
async function openDialog(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await gear(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByTestId('settings-value-against')).toBeEnabled();
}

/** Picks an option of one of the dialog's selects (each option carries its value). */
async function choose(page: Page, select: string, value: string): Promise<void> {
  await page.getByTestId(select).click();
  await page.getByTestId(`${select}-list`).locator(`[data-value="${value}"]`).click();
}

test('the gear opens the dialog, with the settings as the core holds them', async ({ page, desk }) => {
  await openDialog(page, desk);
  await expect(dialog(page).getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByTestId('settings-value-against')).toContainText('Fair');
  await expect(page.getByTestId('settings-replace-default')).toContainText('Replace the tab in view');
  await expect(dialog(page).getByRole('checkbox', { name: 'Sound and flash the taskbar for stale feeds' })).toBeChecked();
  // The default four grid columns are on and the rest are off, the owner's two included; the outcome column cannot be turned off.
  const columns = page.getByTestId('settings-grid-columns');
  await expect(columns.getByRole('checkbox', { checked: true })).toHaveCount(4);
  for (const name of ['Outcome', 'Bid', 'Ask', 'Last']) await expect(columns.getByRole('checkbox', { name, exact: true })).toBeChecked();
  await expect(columns.getByRole('checkbox', { name: 'Position', exact: true })).not.toBeChecked();
  await expect(columns.getByRole('checkbox', { name: 'P&L if it wins', exact: true })).not.toBeChecked();
  await expect(columns.getByRole('checkbox', { name: 'Outcome', exact: true })).toBeDisabled();
  await expect(page.getByTestId('settings-columns-reset')).toBeDisabled();
});

test('Close and Escape close the dialog', async ({ page, desk }) => {
  await openDialog(page, desk);
  await page.getByTestId('settings-close').click();
  await expect(dialog(page)).toHaveCount(0);

  await gear(page).click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
});

test('the Keys line takes the owner to the Account tab', async ({ page, desk }) => {
  await openDialog(page, desk);
  await page.getByTestId('settings-show-keys').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(stripTab(page, /^Account/)).toHaveAttribute('aria-selected', 'true');
  await expect(accountTab(page)).toBeVisible();
});

test('each change is sent to the core as the whole new settings', async ({ page, desk }) => {
  await openDialog(page, desk);

  await choose(page, 'settings-value-against', 'mine');
  await expect.poll(() => saves(desk).at(-1)?.valueAgainst).toBe('mine');

  await choose(page, 'settings-replace-default', 'new');
  await expect.poll(() => saves(desk).at(-1)?.replaceDefault).toBe('new');

  await page.getByTestId('settings-alert-sounds').click();
  await expect.poll(() => saves(desk).at(-1)?.alertSounds).toBe(false);

  // A column ticked off is saved as the list of the others shown (the outcome always stays); "Back to the default columns" puts back
  // the default (null).
  await page.getByTestId('settings-column-bid').click();
  await expect.poll(() => saves(desk).at(-1)?.gridColumns).toEqual(['outcome', 'ask', 'last']);
});

test('a bankroll that is not dollars is not sent, and says so', async ({ page, desk }) => {
  await openDialog(page, desk);
  const before = saves(desk).length;
  const bankroll = page.getByTestId('settings-bankroll');
  await bankroll.fill('lots');
  await bankroll.press('Enter');
  await expect(dialog(page).getByText('Type dollars, like 2500, or leave it empty.')).toBeVisible();
  await desk.flush();
  expect(saves(desk)).toHaveLength(before);
});

// ---- what needs a saved setting to be kept ---------------------------------------------------------------------------------

/** Opens the dialog on a page already open, and waits for its fields to be on. */
async function openGear(page: Page): Promise<void> {
  await gear(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByTestId('settings-value-against')).toBeEnabled();
}

test('a change is kept after a reload', async ({ page, desk }) => {
  await openDialog(page, desk);
  await choose(page, 'settings-value-against', 'mine');
  await expect(page.getByTestId('settings-value-against')).toContainText('Mine');
  await page.getByTestId('settings-close').click();

  await page.reload();
  await desk.flush();
  await openGear(page);
  await expect(page.getByTestId('settings-value-against')).toContainText('Mine');
});

test("the grid's columns follow the setting", async ({ page, desk }) => {
  setUpGridEvent(desk);
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT);
  const heads = (column: string) => tabPart(page, EVENT, 'outcomes').locator(`[data-testid="event-head"][data-column="${column}"]`);
  await expect(heads('bid')).toBeVisible();
  await expect(heads('ask')).toBeVisible();
  await expect(heads('volume')).toHaveCount(0); // off by default

  // Bid off and Volume on; each tick is saved before the next (a tick saves the list as the dialog last had it).
  await openGear(page);
  await page.getByTestId('settings-column-bid').click();
  await expect(dialog(page).getByRole('checkbox', { name: 'Bid', exact: true })).not.toBeChecked();
  await page.getByTestId('settings-column-volume').click();
  await expect(dialog(page).getByRole('checkbox', { name: 'Volume', exact: true })).toBeChecked();
  await page.getByTestId('settings-close').click();
  await expect(heads('bid')).toHaveCount(0);
  await expect(heads('ask')).toBeVisible();
  await expect(heads('volume')).toBeVisible();

  await openGear(page);
  await page.getByTestId('settings-columns-reset').click();
  await page.getByTestId('settings-close').click();
  await expect(heads('bid')).toBeVisible();
  await expect(heads('volume')).toHaveCount(0);
});

test('"Value against" in the dialog and in the grid are one setting', async ({ page, desk }) => {
  setUpGridEvent(desk);
  // The grid's own "Value against" shows only with a value column chosen (none is by default).
  desk.core.settings = { ...desk.core.settings, gridColumns: ['outcome', 'bid', 'ask', 'last', 'valueEv'] };
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT);
  const inGrid = tabPart(page, EVENT, 'outcomes').getByTestId('event-value-basis'); // the grid is the side panel's Outcomes
  await expect(inGrid).toContainText('Fair');

  await openGear(page);
  await choose(page, 'settings-value-against', 'mine');
  await page.getByTestId('settings-close').click();
  await expect(inGrid).toContainText('Mine');

  // And the other way: the grid's own choice shows in the dialog.
  await choose(page, 'event-value-basis', 'fair');
  await openGear(page);
  await expect(page.getByTestId('settings-value-against')).toContainText('Fair');
});

test("the replace/new default changes the toolbar field's Enter label", async ({ page, desk }) => {
  setUpGridEvent(desk);
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT);
  await toolbarField(page).click();
  await expect(page.getByTestId('enter-label')).toHaveText('↵ replaces tab');

  await openGear(page);
  await choose(page, 'settings-replace-default', 'new');
  await page.getByTestId('settings-close').click();
  await toolbarField(page).click();
  await expect(page.getByTestId('enter-label')).toHaveText('↵ new tab');
});
