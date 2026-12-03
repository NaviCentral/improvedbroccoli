// The account panel (step 14's checkpoint, "the account-wide orders and positions panel") on the pinned Account tab, and the side panel's Account
// section on every other tab (decision 54; the chart-first window's step 3, which replaced the event tab's "This event": the whole account,
// the tab's markets first), as a script against the fake core (KaDesk's decision 62). One test per behaviour; each sets up its own market.
// The page's own words and roles; no sleeps (waiting assertions and `desk.flush()`). improvedbroccoli places no orders (decision 53): what the
// panel lists is the account's positions and its resting orders (every order is the account's, decision 53), and it offers no Cancel.
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { accountTab, expect, panelAccount, stripTab, tabPart, test } from './fixtures';
import { addSingleMarketEvent, openSingleMarket } from './trade-setup';

const TICKER = 'KXFAKE-26NOV22-T50';
const EVENT = 'KXFAKE-26NOV22';
/** A market of another event. */
const OTHER = 'KXFAKEO-26NOV22-T60';
const OTHER_EVENT = 'KXFAKEO-26NOV22';

const ORDERS = 'Resting orders';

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

test('a resting order shows under "Resting orders" with no button, and goes when it is gone from Kalshi', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: TICKER });
  await load(page, desk);

  desk.core.account.addOrder({ orderId: 'o-1', ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  await desk.flush();

  const orders = list(account(page), ORDERS).getByRole('listitem');
  await expect(orders).toHaveCount(1);
  await expect(byTicker(orders, TICKER)).toBeVisible();
  await expect(orders).toContainText('Buy YES 40¢ × 1');
  await expect(orders.getByRole('button')).toHaveCount(0);
  // No Cancel is offered anywhere in the panel: the order is cancelled on Kalshi's site.
  await expect(account(page).getByRole('button', { name: /^Cancel/ })).toHaveCount(0);

  // Gone from Kalshi: gone from the list.
  desk.core.account.removeOrder('o-1');
  await desk.flush();
  await expect(group(account(page), ORDERS)).toContainText('No resting orders.');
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
  desk.core.account.addOrder({ orderId: 'o-1', ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  desk.core.account.unreadable = { positions: true };
  desk.core.account.pushAccount();
  await desk.flush();

  await expect(group(account(page), 'Positions')).toContainText('can’t be read right now');
  await expect(positionRows(account(page))).toHaveCount(0);
  // The other is still there.
  await expect(list(account(page), ORDERS).getByRole('listitem')).toHaveCount(1);

  // The list comes back: its rows are shown again.
  desk.core.account.unreadable = {};
  desk.core.account.pushAccount();
  await desk.flush();
  await expect(positionRows(account(page))).toHaveCount(1);
  await expect(group(account(page), 'Positions')).not.toContainText('can’t be read right now');
});

// The side panel's Account section (docs/screen.md, "The page"): the whole account on every tab but the Account tab, the tab's markets'
// rows first, each group in the account's own order (positions by ticker, orders newest first).
test('the side panel\'s Account section lists every position and order with the tab\'s market\'s rows first; the Account tab has no such section', async ({ page, desk }) => {
  addSingleMarketEvent(desk, TICKER);
  const eventTicker = await openSingleMarket(page, desk, OTHER);
  expect(eventTicker).toBe(OTHER_EVENT);

  // A position and a resting order in each event's market. The account lists TICKER's of each first (its ticker sorts first, its order
  // is the newer), so OTHER's lead only because OTHER's tab is in view.
  desk.core.account.setPosition(TICKER, 100, 420_000);
  desk.core.account.setPosition(OTHER, 200, 840_000);
  desk.core.account.addOrder({ orderId: 'o-other', ticker: OTHER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  desk.core.account.addOrder({ orderId: 'o-this', ticker: TICKER, side: 'no', action: 'buy', price: 3000, count: 100, state: 'resting' });
  await desk.flush();

  const section = panelAccount(page);
  const rows = positionRows(section);
  await expect(rows).toHaveCount(2);
  // Each market named in words (the catalog's, as on the Account tab), the ticker its title.
  await expect(byTicker(rows.nth(0), OTHER)).toBeVisible();
  await expect(rows.nth(0)).toContainText(/YES 2(?!\d)/);
  await expect(byTicker(rows.nth(1), TICKER)).toBeVisible();
  await expect(rows.nth(1)).toContainText(/YES 1(?!\d)/);
  const orders = list(section, ORDERS).getByRole('listitem');
  await expect(orders).toHaveCount(2);
  await expect(byTicker(orders.nth(0), OTHER)).toBeVisible();
  await expect(byTicker(orders.nth(1), TICKER)).toBeVisible();
  // The section has no figures of its own (they are the Account tab's) and no Cancel.
  await expect(section.getByTestId('balance')).toHaveCount(0);
  await expect(section.getByRole('button', { name: /^Cancel/ })).toHaveCount(0);

  // Open on TICKER's row shows its event's tab: TICKER's rows lead now, and the other's are still listed.
  await rows.nth(1).getByRole('button', { name: `Open ${TICKER}` }).click();
  await expect(stripTab(page, EVENT)).toHaveAttribute('aria-selected', 'true');
  await expect(byTicker(positionRows(section).nth(0), TICKER)).toBeVisible();
  await expect(byTicker(positionRows(section).nth(1), OTHER)).toBeVisible();
  await expect(byTicker(orders.nth(0), TICKER)).toBeVisible();
  await expect(byTicker(orders.nth(1), OTHER)).toBeVisible();

  // The Account tab is the account: the panel has no Account section there, and the tab's own panel lists both, in the account's order.
  await stripTab(page, 'Account').click();
  await expect(panelAccount(page)).toHaveCount(0);
  await expect(positionRows(account(page))).toHaveCount(2);
  await expect(byTicker(positionRows(account(page)).nth(0), TICKER)).toBeVisible();
  await expect(byTicker(positionRows(account(page)).nth(1), OTHER)).toBeVisible();
  await expect(byTicker(list(account(page), ORDERS), OTHER)).toBeVisible();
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
