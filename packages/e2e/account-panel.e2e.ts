// The account panel (step 14's checkpoint, "the account-wide orders and positions panel") on the pinned Account tab, and its cut to one event in an
// event tab's "This event" section, as a script against the fake core (KaDesk's decision 62). One test per behaviour; each sets up its own market.
// The page's own words and roles; no sleeps (waiting assertions and `desk.flush()`).
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { accountTab, expect, stripTab, tabPart, test } from './fixtures';
import { addSingleMarketEvent, openSingleMarket, ticketOf, typePrice } from './trade-setup';

const TICKER = 'KXFAKE-26NOV22-T50';
const EVENT = 'KXFAKE-26NOV22';
/** A market of another event. */
const OTHER = 'KXFAKEO-26NOV22-T60';
const OTHER_EVENT = 'KXFAKEO-26NOV22';

const ORDERS = 'improvedbroccoli’s orders';
const ELSEWHERE = 'Orders placed elsewhere (cancel them on Kalshi’s site)';
const BUY_42 = 'Buy YES 42¢ × 1';

/** The page, loaded on the Account tab (the first tab), with its account panel on screen. */
async function load(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await expect(account(page).getByText(/^As of /)).toBeVisible();
}

/** Buy 1 YES at 42¢ through the event tab's ticket and Send (Send waits, enabled by the preview). */
async function placeBuy42(page: Page, desk: FakeDesk, eventTicker: string): Promise<void> {
  const ticket = ticketOf(page, eventTicker);
  const price = ticket.getByRole('textbox', { name: 'Price in cents' });
  // One step, not `fill`: Playwright's fill is two steps (select, then insert), and the ticket's follow of the market's price can land
  // between them, giving "4742" (the page followed correctly; no keystroke had happened yet). Setting the value and firing `input` can't be split.
  await typePrice(ticket, '42');
  await expect(price).toHaveValue('42');
  await ticket.getByRole('textbox', { name: 'Contracts' }).fill('1');
  await expect(ticket.getByRole('textbox', { name: 'Contracts' })).toHaveValue('1');
  await ticket.getByRole('button', { name: 'Send', exact: true }).click();
  await desk.flush();
}

/** Opens the market's event tab, places the 42¢ buy there, and goes back to the Account tab, where the order is listed. */
async function placeThenShowAccount(page: Page, desk: FakeDesk, ticker: string): Promise<string> {
  const eventTicker = await openSingleMarket(page, desk, ticker);
  await placeBuy42(page, desk, eventTicker);
  await stripTab(page, 'Account').click();
  await expect(account(page).getByText(/^As of /)).toBeVisible();
  return eventTicker;
}

/** The Account tab's panel (the tab's other part is its status and track record). */
const account = (page: Page): Locator => accountTab(page).getByRole('region', { name: 'Account: orders and positions' });
const list = (scope: Locator, title: string) => scope.getByRole('list', { name: title, exact: true });
const group = (scope: Locator, title: string) => scope.getByRole('group', { name: title, exact: true });
/** The Account tab's positions, a table (Kenning's decision 53, item 9): one row each, and a market is named in words, so its ticker is the title. */
const positionRows = (scope: Locator): Locator => scope.getByRole('table', { name: 'Positions', exact: true }).locator('tbody tr');
const byTicker = (scope: Locator, ticker: string): Locator => scope.locator(`[title="${ticker}"]`);

test('a 1-contract YES buy at 42 cents placed through the ticket shows under improvedbroccoli’s orders on the Account tab with Cancel', async ({ page, desk }) => {
  await placeThenShowAccount(page, desk, TICKER);

  const row = list(account(page), ORDERS).getByRole('listitem');
  await expect(row).toHaveCount(1);
  await expect(byTicker(row, TICKER)).toBeVisible();
  await expect(row).toContainText(BUY_42);
  await expect(row.getByRole('button', { name: `Cancel: ${TICKER} ${BUY_42}` })).toBeEnabled();
  await expect(row.getByRole('button', { name: 'Cancel' })).toBeVisible();
  expect(desk.core.trading.openOrders).toHaveLength(1);
});

test('an order added elsewhere shows under "Orders placed elsewhere" with no button, and not under improvedbroccoli’s orders', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: TICKER });
  await load(page, desk);

  desk.core.trading.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  await desk.flush();

  const elsewhere = list(account(page), ELSEWHERE).getByRole('listitem');
  await expect(elsewhere).toHaveCount(1);
  await expect(byTicker(elsewhere, TICKER)).toBeVisible();
  await expect(elsewhere).toContainText('Buy YES 40¢ × 1');
  await expect(elsewhere.getByRole('button')).toHaveCount(0);

  // Not among improvedbroccoli's orders: that group says it has none, and no Cancel is offered anywhere in the panel.
  await expect(group(account(page), ORDERS)).toContainText('No open orders from improvedbroccoli.');
  await expect(group(account(page), ORDERS).getByText(TICKER)).toHaveCount(0);
  await expect(account(page).getByRole('button', { name: /^Cancel/ })).toHaveCount(0);

  // Gone from Kalshi's site: gone from the list.
  desk.core.trading.removeElsewhere(TICKER, 4000);
  await desk.flush();
  await expect(group(account(page), ELSEWHERE)).toContainText('None placed elsewhere.');
});

// The success note goes as soon as a view no longer lists its order (account-cancels.ts `observe`): it shows for the time the core takes to
// read the account again after a cancel (the desk's refreshMs; the real core's ACCOUNT_REFRESH_MS is 300 ms). Here 2 s, so a slow run
// does not miss it.
test.describe('the success note', () => {
  test.use({ deskOptions: { refreshMs: 2000 } });

  test('Cancel gives "<ticker>: Cancelled." on its row', async ({ page, desk }) => {
    await placeThenShowAccount(page, desk, TICKER);

    const row = list(account(page), ORDERS).getByRole('listitem');
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: `Cancel: ${TICKER} ${BUY_42}` }).click();
    await expect(account(page).getByText(`${TICKER}: Cancelled.`, { exact: true })).toBeVisible();
  });
});

test('after Cancel the order is gone from improvedbroccoli’s orders and Ended today shows "Cancelled by improvedbroccoli"', async ({ page, desk }) => {
  await placeThenShowAccount(page, desk, TICKER);

  const row = list(account(page), ORDERS).getByRole('listitem');
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: `Cancel: ${TICKER} ${BUY_42}` }).click();
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'ticket-cancel')).toHaveLength(1);

  await expect(group(account(page), ORDERS)).toContainText('No open orders from improvedbroccoli.');
  const ended = list(account(page), 'Ended today').getByRole('listitem');
  await expect(ended).toHaveCount(1);
  await expect(ended).toContainText(TICKER);
  await expect(ended).toContainText(BUY_42);
  await expect(ended).toContainText('Cancelled by improvedbroccoli');
  await expect(ended).toContainText(/\d\d:\d\d/);
});

test('a fill shows Filled under Ended today and a position with Open', async ({ page, desk }) => {
  await placeThenShowAccount(page, desk, TICKER);
  await expect(list(account(page), ORDERS).getByRole('listitem')).toHaveCount(1);

  const first = desk.core.trading.openOrders[0];
  expect(first).toBeDefined();
  expect(desk.core.trading.fill(first!.orderKey)).toBe(true);
  await desk.flush();

  await expect(group(account(page), ORDERS)).toContainText('No open orders from improvedbroccoli.');
  const ended = list(account(page), 'Ended today').getByRole('listitem');
  await expect(ended).toHaveCount(1);
  await expect(ended).toContainText(TICKER);
  await expect(ended).toContainText(BUY_42);
  await expect(ended).toContainText('Filled');

  const position = positionRows(account(page));
  await expect(position).toHaveCount(1);
  await expect(byTicker(position, TICKER)).toBeVisible();
  await expect(position).toContainText(/YES 1(?!\d)/);
  await expect(position.getByRole('button', { name: `Open ${TICKER}` })).toBeVisible();
});

test('Open on a position shows that market\'s event tab, with the market\'s ticket', async ({ page, desk }) => {
  addSingleMarketEvent(desk, OTHER);
  await load(page, desk);
  await expect(stripTab(page, OTHER_EVENT)).toHaveCount(0);

  desk.core.trading.setPosition(OTHER, 200, 840_000);
  await desk.flush();

  const position = positionRows(account(page));
  await expect(position).toHaveCount(1);
  await expect(byTicker(position, OTHER)).toBeVisible();
  await expect(position).toContainText(/YES 2(?!\d)/);
  await expect(position).toContainText('$0.84');
  await position.getByRole('button', { name: `Open ${OTHER}` }).click();

  // The event has a tab of its own, in view, with the market selected and its ticket on it.
  await expect(stripTab(page, OTHER_EVENT)).toHaveAttribute('aria-selected', 'true');
  await expect(ticketOf(page, OTHER_EVENT)).toBeVisible();
  await expect(tabPart(page, OTHER_EVENT, 'outcomes').getByTestId(`outcome-row-${OTHER}`)).toHaveAttribute('data-selected', 'true');
  await desk.flush();
  expect(desk.core.received.some((m) => m.type === 'live-subscribe' && m.ticker === OTHER)).toBe(true);
});

test('a list that can’t be read says so, and the other lists are still shown', async ({ page, desk }) => {
  desk.core.addMarket({ ticker: TICKER });
  desk.core.addMarket({ ticker: OTHER });
  await load(page, desk);

  desk.core.trading.setPosition(OTHER, 100, 420_000);
  desk.core.trading.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  desk.core.trading.unreadable = { positions: true };
  desk.core.trading.pushAccount();
  await desk.flush();

  await expect(group(account(page), 'Positions')).toContainText('can’t be read right now');
  await expect(positionRows(account(page))).toHaveCount(0);
  // The others are still there.
  await expect(group(account(page), ORDERS)).toContainText('No open orders from improvedbroccoli.');
  await expect(list(account(page), ELSEWHERE).getByRole('listitem')).toHaveCount(1);
  await expect(group(account(page), 'Ended today')).toContainText('None ended today.');

  // The list comes back: its rows are shown again.
  desk.core.trading.unreadable = {};
  desk.core.trading.pushAccount();
  await desk.flush();
  await expect(positionRows(account(page))).toHaveCount(1);
  await expect(group(account(page), 'Positions')).not.toContainText('can’t be read right now');
});

// The real core leaves an order whose cancel was not confirmed `cancel-asked`, and the panel keeps Cancel off by that state.
test('a cancel answered "not confirmed" leaves the order cancel-asked with Cancel off, and keeps its note until Dismiss', async ({ page, desk }) => {
  await placeThenShowAccount(page, desk, TICKER);

  const row = list(account(page), ORDERS).getByRole('listitem');
  await expect(row).toHaveCount(1);
  const cancel = row.getByRole('button', { name: `Cancel: ${TICKER} ${BUY_42}` });
  desk.core.trading.nextCancel = { kind: 'not-confirmed' };
  await cancel.click();

  const note = `${TICKER}: Kalshi did not confirm the cancel: the order may still rest. Look at the orders list.`;
  const noteLine = account(page).getByText(note, { exact: true });
  await expect(noteLine).toBeVisible();
  const dismiss = account(page).getByRole('button', { name: `Dismiss: ${note}` });
  await expect(dismiss).toBeVisible();

  // The order still rests, now asked to cancel, and a newer view does not take the note away or turn Cancel on.
  await desk.flush();
  desk.core.trading.pushAccount();
  await desk.flush();
  await expect(list(account(page), ORDERS).getByRole('listitem')).toHaveCount(1);
  await expect(row).toContainText('cancel-asked');
  await expect(cancel).toBeDisabled();
  await expect(noteLine).toBeVisible();
  await expect(dismiss).toBeVisible();

  await dismiss.click();
  await expect(noteLine).toHaveCount(0);
  await expect(dismiss).toHaveCount(0);
  await expect(list(account(page), ORDERS).getByRole('listitem')).toHaveCount(1);
  await expect(row).toContainText('cancel-asked');
  await expect(cancel).toBeDisabled();
});

test('a cancel that was not sent keeps its note until Dismiss, and Cancel is enabled again at the next view', async ({ page, desk }) => {
  await placeThenShowAccount(page, desk, TICKER);

  const row = list(account(page), ORDERS).getByRole('listitem');
  await expect(row).toHaveCount(1);
  const cancel = row.getByRole('button', { name: `Cancel: ${TICKER} ${BUY_42}` });
  desk.core.trading.nextCancel = { kind: 'not-sent', reason: 'no-such-order' };
  await cancel.click();

  const note = `${TICKER}: The cancel was not sent: improvedbroccoli has no such order.`;
  const noteLine = account(page).getByText(note, { exact: true });
  await expect(noteLine).toBeVisible();
  const dismiss = account(page).getByRole('button', { name: `Dismiss: ${note}` });
  await expect(dismiss).toBeVisible();

  // Nothing changed in the order, so the hold ends at the first newer view; the note stays.
  await desk.flush();
  desk.core.trading.pushAccount();
  await desk.flush();
  await expect(row).toHaveCount(1);
  await expect(row).not.toContainText('cancel-asked');
  await expect(cancel).toBeEnabled();
  await expect(noteLine).toBeVisible();

  await dismiss.click();
  await expect(noteLine).toHaveCount(0);
  await expect(dismiss).toHaveCount(0);
  await expect(cancel).toBeEnabled();
});

// "This event" is the account panel cut to the tab's event (docs/screen.md, "Where each section comes from"): its orders and positions, not the account's others.
test('"This event" in a tab lists that event\'s orders and positions only, and Cancel there cancels the order; the Account tab lists them all', async ({ page, desk }) => {
  addSingleMarketEvent(desk, OTHER);
  const eventTicker = await openSingleMarket(page, desk, TICKER);
  expect(eventTicker).toBe(EVENT);
  await placeBuy42(page, desk, EVENT);

  // Another event's position and an order placed elsewhere in it.
  desk.core.trading.setPosition(OTHER, 200, 840_000);
  desk.core.trading.addElsewhere({ ticker: OTHER, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' });
  await desk.flush();

  const thisEvent = tabPart(page, EVENT, 'event');
  const mine = list(thisEvent, ORDERS).getByRole('listitem');
  await expect(mine).toHaveCount(1);
  // Named in words as on the Account tab (the owner, 2026-11-25), the ticker its title.
  await expect(mine.locator(`[title="${TICKER}"]`)).toBeVisible();
  await expect(mine).toContainText(BUY_42);
  // Nothing of the other event is in it: not its position, not its order placed elsewhere.
  await expect(thisEvent.getByText(OTHER)).toHaveCount(0);
  await expect(thisEvent.getByRole('table', { name: 'Positions', exact: true })).toHaveCount(0);
  await expect(list(thisEvent, ELSEWHERE)).toHaveCount(0);

  await mine.getByRole('button', { name: `Cancel: ${TICKER} ${BUY_42}` }).click();
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'ticket-cancel')).toHaveLength(1);
  await expect(group(thisEvent, ORDERS)).toContainText('No open orders from improvedbroccoli.');

  // The Account tab has the other event's position and order too.
  await stripTab(page, 'Account').click();
  await expect(positionRows(account(page))).toHaveCount(1);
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
  desk.core.trading.setBalance({ cashMicro: 412_370_000, portfolioMicro: 1_083_150_000 });
  await expect(figures).toContainText('$412.37');
  await expect(figures).toContainText('$1,083.15');
  expect((await figures.boundingBox())!.y).toBeLessThan((await group(account(page), ORDERS).boundingBox())!.y);
});
