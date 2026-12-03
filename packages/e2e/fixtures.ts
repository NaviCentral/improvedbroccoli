import { test as base } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { startFakeDesk } from '@improvedbroccoli/fake-core';
import type { FakeDesk, FakeDeskOptions } from '@improvedbroccoli/fake-core';

/** `desk` is started before the test's `page.goto`; set `deskOptions` (test.use) to change its environment, state or opt-in APIs. */
export const test = base.extend<{ deskOptions: FakeDeskOptions; desk: FakeDesk }>({
  deskOptions: [{}, { option: true }],
  desk: async ({ page, deskOptions }, use) => {
    const desk = await startFakeDesk(page, deskOptions);
    try {
      await use(desk);
    } finally {
      // Stops the fake core and throws the first delivery or binding error a test didn't see (one that wasn't the page closing).
      await desk.close();
    }
  },
});

/** The toolbar's search combobox (the page's only field for finding a market). */
export const toolbarField = (page: Page): Locator => page.getByTestId('page-toolbar').getByRole('combobox', { name: 'Search markets' });

/** Types `query` in the toolbar field and picks the result whose text contains `pick` (default: the first); `override` holds Ctrl (a middle-click on the result). */
export async function openEvent(page: Page, query: string, pick?: string, opts?: { override?: boolean }): Promise<void> {
  const field = toolbarField(page);
  await field.click();
  await field.fill('');
  await field.pressSequentially(query);
  const options = page.getByTestId('page-toolbar').getByRole('listbox', { name: 'Markets found' }).getByRole('option');
  const row = pick === undefined ? options.first() : options.filter({ hasText: pick }).first();
  await row.click(opts?.override ? { button: 'middle' } : {});
}

/** An event's tab: the page of one event. */
export const eventTab = (page: Page, eventTicker: string): Locator => page.locator(`[data-testid="event-tab-${eventTicker}"]`);

export type TabPart = 'header' | 'outcomes' | 'candles' | 'book';

/** The event tab's parts that are drawn in the shell's side panel, not in the tab (decision 54): the panel shows the active tab's sections. */
const PANEL_PARTS: ReadonlySet<TabPart> = new Set<TabPart>(['outcomes', 'book']);

/**
 * One part of an event's tab (its `tab-<part>` test id): the one place that knows where a part lives. The top bar ('header') and the
 * candles are in the tab; Outcomes and Book are sections of the side panel, so they are found only while that event's tab is the active
 * one (the panel shows the active tab's sections).
 */
export const tabPart = (page: Page, eventTicker: string, part: TabPart): Locator =>
  PANEL_PARTS.has(part) ? page.getByTestId('side-panel').getByTestId(`tab-${part}`) : eventTab(page, eventTicker).getByTestId(`tab-${part}`);

/**
 * The side panel's Account section's body (the page's own section, decision 54; the chart-first window's step 3): the whole account with
 * the active tab's markets first, on every tab but the Account tab. It replaced the event tab's "This event".
 */
export const panelAccount = (page: Page): Locator => page.getByTestId('side-panel').getByTestId('panel-account');

/** The pinned Account tab's page (the account, the status and the track record). */
export const accountTab = (page: Page): Locator => page.locator('[data-testid="account-tab"]');

/** A tab in the strip, by its accessible name (an event tab's name holds its ticker, its position and its marks). */
export const stripTab = (page: Page, name: string | RegExp): Locator => page.getByTestId('tab-strip').getByRole('tab', { name });

export { expect } from '@playwright/test';
