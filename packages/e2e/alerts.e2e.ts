/**
 * The page's alerts (docs/screen.md, rules 7 and 8; packages/ui/src/alerts/*, shell/TabStrip.tsx, shell/Toolbar.tsx): a fill, a refusal and a
 * feed gone stale raise an alert; each tab shows its marks in the strip (● activity, ! needs attention, ⚠ stale feed); looking at a tab clears
 * its ● and !; the toolbar's "alerts N" opens the history, newest first. Against the fake core: a fill is a change in the account view's
 * positions (the alerts watch the shared account view), the feed is `core.setFeed`. Synthetic tickers only; no sleeps.
 */
import type { Page } from '@playwright/test';
import { eventView, type FakeDesk } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, stripTab, tabPart, test } from './fixtures';

const EVENT_A = 'KXALERTA-26NOV23';
const EVENT_B = 'KXALERTB-26NOV23';
const M_A = `${EVENT_A}-X`;
const M_B = `${EVENT_B}-X`;
const BID = 4200;
const ASK = 4600;

/** The two one-market events in the fake core: found by the toolbar's field, and read by their tabs. `closeSecB` is the second event's close. */
function setUpEvents(desk: FakeDesk, closeSecB?: number): void {
  desk.core.addMarket({ ticker: M_A, title: 'Alert alpha', eventTicker: EVENT_A, yesBid: BID, yesAsk: ASK, last: 4400 });
  desk.core.addMarket({ ticker: M_B, title: 'Alert beta', eventTicker: EVENT_B, yesBid: BID, yesAsk: ASK, last: 4400 });
  desk.core.events.set(EVENT_A, eventView(EVENT_A, [{ ticker: M_A, label: 'Alpha', yesBid: BID, yesAsk: ASK }]));
  desk.core.events.set(EVENT_B, eventView(EVENT_B, [{ ticker: M_B, label: 'Beta', yesBid: BID, yesAsk: ASK, ...(closeSecB === undefined ? {} : { closeTs: closeSecB }) }]));
}

/** Opens the page and the first event's tab, and waits until its event has been read (the alerts learn the tab's markets from the read). */
async function openFirst(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT_A);
  await expect(tabPart(page, EVENT_A, 'header')).toContainText(`Fake event ${EVENT_A}`);
}

/** Two event tabs (the second opened as a new tab, Ctrl held), then the first brought back into view, so the second is the one not in view. */
async function openTwoViewingFirst(page: Page, desk: FakeDesk): Promise<void> {
  await openFirst(page, desk);
  await openEvent(page, EVENT_B, undefined, { override: true });
  await expect(tabPart(page, EVENT_B, 'header')).toContainText(`Fake event ${EVENT_B}`);
  await stripTab(page, new RegExp(EVENT_A)).click();
  await expect(stripTab(page, new RegExp(EVENT_A))).toHaveAttribute('aria-selected', 'true');
  await expect(eventTab(page, EVENT_A)).toBeVisible();
  await desk.flush();
}

const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });
const historyList = (page: Page) => page.getByRole('region', { name: 'Alert history' }).getByRole('listitem');
const mark = (page: Page, tab: string | RegExp, name: 'activity' | 'needs attention' | 'stale feed') => stripTab(page, tab).getByRole('img', { name, exact: true });
const anyMark = (page: Page, tab: string | RegExp) => stripTab(page, tab).getByRole('img');

test("the gate's check: two event tabs, a fill on the second while the first is in view, and the second tab shows its mark", async ({ page, desk }) => {
  setUpEvents(desk);
  await openTwoViewingFirst(page, desk);
  await expect(anyMark(page, new RegExp(EVENT_B))).toHaveCount(0);

  // A fill on the second tab's market, as the account view reports it: an order resting there (placed on Kalshi's site, say) fills in
  // part, so the position moves while it rests. A position that moves with no order resting and none filled is a settlement, a quiet mark.
  desk.core.trading.addElsewhere({ ticker: M_B, side: 'yes', action: 'buy', price: 4000, count: 200, state: 'resting' });
  desk.core.trading.setPosition(M_B, 100);

  const second = new RegExp(EVENT_B);
  await expect(mark(page, second, 'activity')).toBeVisible();
  await expect(mark(page, second, 'needs attention')).toBeVisible();
  // The tab in view shows nothing, and the toolbar counts the alert.
  await expect(anyMark(page, new RegExp(EVENT_A))).toHaveCount(0);
  await expect(alertsButton(page)).toHaveText('alerts 1');
});

test('looking at the tab clears its marks; the history keeps the alert', async ({ page, desk }) => {
  setUpEvents(desk);
  await openTwoViewingFirst(page, desk);
  desk.core.trading.setPosition(M_B, 100);
  await expect(mark(page, new RegExp(EVENT_B), 'activity')).toBeVisible();

  await stripTab(page, new RegExp(EVENT_B)).click();
  await expect(eventTab(page, EVENT_B)).toBeVisible();
  await expect(anyMark(page, new RegExp(EVENT_B))).toHaveCount(0);

  await alertsButton(page).click();
  await expect(historyList(page)).toHaveCount(1);
  await expect(historyList(page).first()).toContainText(M_B);
});

test('a fill on the tab in view leaves no mark on it, and is in the history', async ({ page, desk }) => {
  setUpEvents(desk);
  await openTwoViewingFirst(page, desk);
  desk.core.trading.setPosition(M_A, 100);

  await expect(alertsButton(page)).toHaveText('alerts 1');
  await expect(anyMark(page, new RegExp(EVENT_A))).toHaveCount(0);
  await expect(anyMark(page, new RegExp(EVENT_B))).toHaveCount(0);
  await alertsButton(page).click();
  await expect(historyList(page).first()).toContainText(M_A);
});

test('the history lists the alerts newest first, and opening it reads them', async ({ page, desk }) => {
  setUpEvents(desk);
  await openTwoViewingFirst(page, desk);
  await expect(alertsButton(page)).toHaveText('alerts 0');

  // One at a time: the fake core sends changes made close together as one account view.
  desk.core.trading.setPosition(M_B, 100);
  await expect(alertsButton(page)).toHaveText('alerts 1');
  desk.core.trading.setPosition(M_A, 100);
  await expect(alertsButton(page)).toHaveText('alerts 2');

  await alertsButton(page).click();
  await expect(historyList(page)).toHaveCount(2);
  await expect(historyList(page).nth(0)).toContainText(M_A);
  await expect(historyList(page).nth(1)).toContainText(M_B);
  await expect(alertsButton(page)).toHaveText('alerts 0');
});

test('the history says so when there are no alerts', async ({ page, desk }) => {
  setUpEvents(desk);
  await openFirst(page, desk);
  await alertsButton(page).click();
  await expect(page.getByRole('region', { name: 'Alert history' })).toHaveText('No alerts yet.');
});

test('a stale feed shows ⚠ on every tab, and goes with the feed coming back', async ({ page, desk }) => {
  setUpEvents(desk);
  await openTwoViewingFirst(page, desk);
  await expect(anyMark(page, /^Account/)).toHaveCount(0);

  desk.core.setFeed('reconnecting', 'the socket closed');
  for (const tab of [/^Account/, new RegExp(EVENT_A), new RegExp(EVENT_B)]) await expect(mark(page, tab, 'stale feed')).toBeVisible();
  // A tab out of view also has something to look at; the one in view does not (it has seen it).
  await expect(mark(page, new RegExp(EVENT_B), 'needs attention')).toBeVisible();
  await expect(mark(page, new RegExp(EVENT_A), 'needs attention')).toHaveCount(0);
  await alertsButton(page).click();
  await expect(historyList(page).first()).toContainText('The live feed went stale');

  desk.core.setFeed('live');
  for (const tab of [/^Account/, new RegExp(EVENT_A), new RegExp(EVENT_B)]) await expect(mark(page, tab, 'stale feed')).toHaveCount(0);
});

test('an event closing within 15 minutes with a position at stake: a quiet ● on its tab, never !', async ({ page, desk }) => {
  setUpEvents(desk);
  // Held from the start, so it is the baseline and raises no fill.
  desk.core.trading.setPosition(M_B, 100);
  await openTwoViewingFirst(page, desk);
  await expect(anyMark(page, new RegExp(EVENT_B))).toHaveCount(0);

  // The event's read now says it closes in 10 minutes.
  const soon = Math.floor(Date.now() / 1000) + 10 * 60;
  desk.core.events.set(EVENT_B, eventView(EVENT_B, [{ ticker: M_B, label: 'Beta', yesBid: BID, yesAsk: ASK, closeTs: soon }]));

  await expect(mark(page, new RegExp(EVENT_B), 'activity')).toBeVisible();
  await expect(mark(page, new RegExp(EVENT_B), 'needs attention')).toHaveCount(0);
  await alertsButton(page).click();
  await expect(historyList(page).first()).toContainText(/closes in \d+ min with .*position/);
});

test('a refused order shows in the history, and leaves no mark on the tab in view', async ({ page, desk }) => {
  setUpEvents(desk);
  await openFirst(page, desk);
  const ticket = tabPart(page, EVENT_A, 'ticket').getByRole('region', { name: 'Order ticket' });
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();

  desk.core.trading.nextPlace = { kind: 'refused', reason: 'daily-cap' };
  await ticket.getByRole('button', { name: 'Send', exact: true }).click();

  await expect(alertsButton(page)).toHaveText('alerts 1');
  await expect(anyMark(page, new RegExp(EVENT_A))).toHaveCount(0);
  await alertsButton(page).click();
  await expect(historyList(page).first()).toContainText(/cost cap/);
});

// A refusal marks the tab it came from with ! only when that tab is out of view: the fake core holds the place's answer (`trading.holdNextPlace`) until
// the test releases it (`trading.releasePlace()`), so the tab can be left first.
test('a refusal on a tab not in view marks it with !', async ({ page, desk }) => {
  setUpEvents(desk);
  await openFirst(page, desk);
  const ticket = tabPart(page, EVENT_A, 'ticket').getByRole('region', { name: 'Order ticket' });
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();

  desk.core.trading.holdNextPlace = true;
  desk.core.trading.nextPlace = { kind: 'refused', reason: 'daily-cap' };
  await ticket.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => desk.core.received.some((m) => m.type === 'ticket-place')).toBe(true);

  // The second tab is opened and in view, so the first is out of view when the refusal comes.
  await openEvent(page, EVENT_B, undefined, { override: true });
  await expect(tabPart(page, EVENT_B, 'header')).toContainText(`Fake event ${EVENT_B}`);
  await expect(stripTab(page, new RegExp(EVENT_B))).toHaveAttribute('aria-selected', 'true');
  await expect(anyMark(page, new RegExp(EVENT_A))).toHaveCount(0);

  expect(desk.core.trading.releasePlace()).toBe(true);
  await expect(mark(page, new RegExp(EVENT_A), 'needs attention')).toBeVisible();
  await expect(anyMark(page, new RegExp(EVENT_B))).toHaveCount(0);
  await expect(alertsButton(page)).toHaveText('alerts 1');
});
