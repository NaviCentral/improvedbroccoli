// The account panel (step 14's checkpoint, "the account-wide orders and positions panel") on the pinned Account tab, and its cut to one event in an
// event tab's "This event" section, as a script against the fake core (KaDesk's decision 62). One test per behaviour; each sets up its own market.
// The page's own words and roles; no sleeps (waiting assertions and `desk.flush()`). improvedbroccoli places no orders (decision 53): what the
// panel lists is the account's positions and the orders placed on Kalshi's site, and it offers no Cancel.
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { accountTab, expect, stripTab, tabPart, test } from './fixtures';
import { addSingleMarketEvent, openSingleMarket } from './trade-setup';

const TICKER = 'KXFAKE-26NOV22-T50';
const EVENT = 'KXFAKE-26NOV22';
/** A market of another event. */
const OTHER = 'KXFAKEO-26NOV22-T60';
const OTHER_EVENT = 'KXFAKEO-26NOV22';

const ELSEWHERE = 'Orders placed elsewhere (cancel them on Kalshi’s site)';

/** The page, loaded on the Account tab (the first tab), with its account panel on screen. */
async function load(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await expect(account(page).getByText(/^As of /)).toBeVisible();
}

/** The Account tab's panel (the tab's other part is its status and track record). */
const account = (page: Page): Locator => accountTab(page).getByRole('region', { name: 'Account: orders and positions' });
const list = (scope: Locator, title: string) => scope.getByRole('list', { name: title, exact: true });
const group = (scope: Locator, title: string) => scope.getByRole('group', { name: title, exact: true });
/** The positions, a table (Kenning's decision 53, item 9): one row each, and a market is named in words, so its ticker is the title. */
const positionRows = (scope: Locator): Locator => scope.getByRole('table', { name: 'Positions', exact: true }).locator('tbody tr');
const byTicker = (scope: Locator, ticker: string): Locator => scope.locator(`[title="${ticker}"]`);

test('an order added elsewhere shows under "Orders placed elsewhere" with no button, and goes when it is gone from Kalshi’s site', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: TICKER });
  await load(page, desk);

  desk.core.account.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  await desk.flush();

  const elsewhere = list(account(page), ELSEWHERE).getByRole('listitem');
  await expect(elsewhere).toHaveCount(1);
  await expect(byTicker(elsewhere, TICKER)).toBeVisible();
  await expect(elsewhere).toContainText('Buy YES 40¢ × 1');
  await expect(elsewhere.getByRole('button')).toHaveCount(0);
  // No Cancel is offered anywhere in the panel: the order is cancelled on Kalshi's site.
  await expect(account(page).getByRole('button', { name: /^Cancel/ })).toHaveCount(0);

  // Gone from Kalshi's site: gone from the list.
  desk.core.account.removeElsewhere(TICKER, 4000);
  await desk.flush();
  await expect(group(account(page), ELSEWHERE)).toContainText('None placed elsewhere.');
});

test('a position shows in the Positions table, and Open on it shows that market\'s event tab with the market selected', async ({ page, desk }) => {
  addSingleMarketEvent(desk, OTHER);
  await load(page, desk);
  await expect(stripTab(page, OTHER_EVENT)).toHaveCount(0);

  desk.core.account.setPosition(OTHER, 200, 840_000);
  await desk.flush();

  const position = positionRows(account(page));
  await expect(position).toHaveCount(1);
  await expect(byTicker(position, OTHER)).toBeVisible();
  await expect(position).toContainText(/YES 2(?!\d)/);
  await expect(position).toContainText('$0.84');
  await position.getByRole('button', { name: `Open ${OTHER}` }).click();

  // The event has a tab of its own, in view, with the market selected.
  await expect(stripTab(page, OTHER_EVENT)).toHaveAttribute('aria-selected', 'true');
  await expect(tabPart(page, OTHER_EVENT, 'header')).toContainText(`Fake event ${OTHER_EVENT}`);
  await expect(tabPart(page, OTHER_EVENT, 'outcomes').getByTestId(`outcome-row-${OTHER}`)).toHaveAttribute('data-selected', 'true');
  await desk.flush();
  expect(desk.core.received.some((m) => m.type === 'live-subscribe' && m.ticker === OTHER)).toBe(true);
});

test('a list that can’t be read says so, and the other lists are still shown', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: TICKER });
  desk.core.addMarket({ ticker: OTHER });
  await load(page, desk);

  desk.core.account.setPosition(OTHER, 100, 420_000);
  desk.core.account.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  desk.core.account.unreadable = { positions: true };
  desk.core.account.pushAccount();
  await desk.flush();

  await expect(group(account(page), 'Positions')).toContainText('can’t be read right now');
  await expect(positionRows(account(page))).toHaveCount(0);
  // The others are still there.
  await expect(list(account(page), ELSEWHERE).getByRole('listitem')).toHaveCount(1);
  await expect(group(account(page), 'Ended today')).toContainText('None ended today.');

  // The list comes back: its rows are shown again.
  desk.core.account.unreadable = {};
  desk.core.account.pushAccount();
  await desk.flush();
  await expect(positionRows(account(page))).toHaveCount(1);
  await expect(group(account(page), 'Positions')).not.toContainText('can’t be read right now');
});

// "This event" is the account panel cut to the tab's event (docs/screen.md, "Where each section comes from"): its positions and orders, not the account's others.
test('"This event" in a tab lists that event\'s position only; the Account tab lists them all', async ({ page, desk }) => {
  addSingleMarketEvent(desk, OTHER);
  const eventTicker = await openSingleMarket(page, desk, TICKER);
  expect(eventTicker).toBe(EVENT);

  // This event's position, another event's position and an order placed elsewhere in the other event.
  desk.core.account.setPosition(TICKER, 100, 420_000);
  desk.core.account.setPosition(OTHER, 200, 840_000);
  desk.core.account.addElsewhere({ ticker: OTHER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  await desk.flush();

  const thisEvent = tabPart(page, EVENT, 'event');
  const mine = positionRows(thisEvent);
  await expect(mine).toHaveCount(1);
  // Named in words as on the Account tab (the owner, 2026-11-25), the ticker its title.
  await expect(byTicker(mine, TICKER)).toBeVisible();
  await expect(mine).toContainText(/YES 1(?!\d)/);
  // Nothing of the other event is in it: not its position, not its order placed elsewhere.
  await expect(thisEvent.getByText(OTHER)).toHaveCount(0);
  await expect(byTicker(thisEvent, OTHER)).toHaveCount(0);
  await expect(list(thisEvent, ELSEWHERE)).toHaveCount(0);

  // The Account tab has both positions and the other event's order.
  await stripTab(page, 'Account').click();
  await expect(positionRows(account(page))).toHaveCount(2);
  await expect(byTicker(positionRows(account(page)), TICKER)).toBeVisible();
  await expect(byTicker(positionRows(account(page)), OTHER)).toBeVisible();
  await expect(byTicker(list(account(page), ELSEWHERE), OTHER)).toBeVisible();
});

// The figures lead the panel (Kenning's decision 53, item 9): Cash and Portfolio value, above the lists.
test('the Account tab leads with Cash and Portfolio value, above the lists', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: TICKER });
  await load(page, desk);
  const figures = account(page).getByTestId('balance');
  await expect(figures).toContainText('Cash');
  await expect(figures).toContainText('Portfolio value');
  desk.core.account.setBalance({ cashMicro: 412_370_000, portfolioMicro: 1_083_150_000 });
  await expect(figures).toContainText('$412.37');
  await expect(figures).toContainText('$1,083.15');
  expect((await figures.boundingBox())!.y).toBeLessThan((await group(account(page), 'Positions').boundingBox())!.y);
});
