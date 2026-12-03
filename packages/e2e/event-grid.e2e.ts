// The Outcomes section of an event tab when the event is a grid (packages/ui/src/EventGridPanel.tsx, docs/pricing.md and
// docs/screen.md, "Event types"), against the fake core (KaDesk's decision 62): an event opened through the toolbar field gets its tab, whose
// Outcomes section shows the grid with the market picked selected, its default columns fitting the side panel, a refused subscription and
// its retry, a live change, the owner's probability ("Mine"), the owner's position and "P&L if it wins" (both chosen in Settings first),
// and an event of one market in its one-row table. Synthetic tickers only; no sleeps (waiting assertions and `desk.flush()`).
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import type { Page } from '@playwright/test';
import { eventTab, expect, openEvent, panelAccount, tabPart, test } from './fixtures';

const EVENT = 'KXFAKEGRID-26NOV22';
const M_A = 'KXFAKEGRID-26NOV22-A';
const M_B = 'KXFAKEGRID-26NOV22-B';

/** The page's wait before it asks again after a refusal (EVENT_RETRY_MS in packages/ui/src/use-event-live.ts). */
const EVENT_RETRY_MS = 5000;

const MINUS = '−';
const NONE = '–';

/** The event's two named outcomes in the fake core's catalog (what the toolbar field finds) and the view its subscription gets: no strikes, so a grid. */
function setUpEvent(desk: FakeDesk, bidA = 4700): void {
  desk.core.addMarket({ ticker: M_A, title: 'Fake grid alpha', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_B, title: 'Fake grid beta', eventTicker: EVENT });
  desk.core.events.set(
    EVENT,
    eventView(EVENT, [
      { ticker: M_A, label: 'Alpha', yesBid: bidA, yesAsk: bidA + 400 },
      { ticker: M_B, label: 'Beta', yesBid: 2100, yesAsk: 2500 },
    ]),
  );
}

/** Saves a choice of columns in the fake core before the page loads (as ticking them in Settings would): the default four and `extra`. */
function chooseColumns(desk: FakeDesk, ...extra: string[]): void {
  desk.core.settings = { ...desk.core.settings, gridColumns: ['outcome', 'bid', 'ask', 'last', ...extra] };
}

const eventSubscribes = (desk: FakeDesk) => desk.core.received.filter((m) => m.type === 'event-subscribe' && (m as { eventTicker?: unknown }).eventTicker === EVENT);

/** The candles asked of the core for `ticker`: the chart follows the selection (the candles have no heading of their own since decision 54). */
const candlesFor = (desk: FakeDesk, ticker: string) => desk.core.received.filter((m) => m.type === 'candles' && (m as { ticker?: unknown }).ticker === ticker);

const outcomes = (page: Page) => tabPart(page, EVENT, 'outcomes');
const row = (page: Page, ticker: string) => outcomes(page).locator(`[data-testid="event-row"][data-ticker="${ticker}"]`);
const cell = (page: Page, ticker: string, column: string) => row(page, ticker).locator(`[data-column="${column}"]`);

/** Loads the page and opens the event through the toolbar field with market A picked: the event's tab comes forward. */
async function open(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT, M_A);
  await expect(eventTab(page, EVENT)).toBeVisible();
}

test('opening a market of the event gives it a tab: the grid shows each market with its bid and ask in percent, the market opened selected', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk);

  await expect(row(page, M_A)).toContainText('Alpha');
  await expect(cell(page, M_A, 'bid')).toHaveText('47%');
  await expect(cell(page, M_A, 'ask')).toHaveText('51%');
  await expect(row(page, M_B)).toContainText('Beta');
  await expect(cell(page, M_B, 'bid')).toHaveText('21%');
  await expect(cell(page, M_B, 'ask')).toHaveText('25%');
  await expect(tabPart(page, EVENT, 'header')).toContainText(`Fake event ${EVENT}`);

  // The market picked is the tab's selected one; the grid is the only place the event is read for it.
  await expect(row(page, M_A)).toHaveAttribute('data-selected', '');
  await expect(row(page, M_B)).not.toHaveAttribute('data-selected');
  await expect.poll(() => candlesFor(desk, M_A).length).toBeGreaterThan(0);
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('by default the grid shows the outcome, the bid, the ask and the last price, and fits the side panel without scrolling sideways', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk);

  await expect(cell(page, M_A, 'bid')).toHaveText('47%');
  await expect(outcomes(page).getByTestId('event-head')).toHaveText(['Outcome', 'Bid', 'Ask', 'Last']);
  const body = outcomes(page).getByTestId('event-grid-body');
  await expect.poll(() => body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  // No value column, so no value line ("Value against", the account's reads, Refresh): its room is the rows' (the owner, 2026-12-03).
  await expect(outcomes(page).getByTestId('event-value-line')).toHaveCount(0);
});

test('the value line shows with a value column chosen in Settings', async ({ page, desk }) => {
  setUpEvent(desk);
  chooseColumns(desk, 'valueEv');
  await open(page, desk);
  await expect(outcomes(page).getByTestId('event-value-line')).toBeVisible();
  await expect(outcomes(page).getByTestId('event-value-basis')).toContainText('Fair');
});

test('a click on another row selects that market: the highlight and the candles follow, and nothing is subscribed again', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk);
  await expect(row(page, M_A)).toHaveAttribute('data-selected', '');

  await row(page, M_B).getByText('Beta', { exact: true }).click();
  await expect(row(page, M_B)).toHaveAttribute('data-selected', '');
  await expect(row(page, M_A)).not.toHaveAttribute('data-selected');
  await expect.poll(() => candlesFor(desk, M_B).length).toBeGreaterThan(0);
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('a refused subscription says the event could not be read and is asked again after the retry', async ({ page, desk }) => {
  setUpEvent(desk);
  // The page's own timers on Playwright's clock, installed before the page loads: the retry is run by the test, not waited for.
  await page.clock.install();
  desk.core.refuseEvents = 'live data is not available';
  await open(page, desk);

  await expect(tabPart(page, EVENT, 'outcomes').getByTestId('outcomes-note')).toHaveText("This event couldn't be read (live data is not available); improvedbroccoli asks again.");
  await expect(row(page, M_A)).toHaveCount(0);
  await desk.flush();
  // A refusal holds nothing in the fake core.
  expect(desk.core.events.subscriptions()).toEqual([]);
  const before = eventSubscribes(desk).length;
  expect(before).toBeGreaterThanOrEqual(1);

  // The core can answer now; the page asks again once the retry's time has passed, on a fresh subscription.
  desk.core.refuseEvents = null;
  await page.clock.fastForward(EVENT_RETRY_MS + 500);
  await expect(cell(page, M_A, 'bid')).toHaveText('47%');
  await expect(outcomes(page).getByTestId('outcomes-note')).toHaveCount(0);
  await desk.flush();
  expect(eventSubscribes(desk).length).toBe(before + 1);
});

test('a new view from the core changes the rows at once', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk);
  await expect(cell(page, M_A, 'bid')).toHaveText('47%');

  desk.core.events.set(
    EVENT,
    eventView(EVENT, [
      { ticker: M_A, label: 'Alpha', yesBid: 5200, yesAsk: 5600 },
      { ticker: M_B, label: 'Beta', yesBid: 2100, yesAsk: 2500 },
    ]),
  );
  await expect(cell(page, M_A, 'bid')).toHaveText('52%');
  await expect(cell(page, M_A, 'ask')).toHaveText('56%');
  // The other row is as it was, and no second subscription was made for the change.
  await expect(cell(page, M_B, 'bid')).toHaveText('21%');
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('a probability typed in the Mine cell is saved by the core in tenths of a percent', async ({ page, desk }) => {
  setUpEvent(desk);
  chooseColumns(desk, 'mine');
  await open(page, desk);

  const mine = row(page, M_A).getByTestId('event-mine-input');
  await expect(mine).toHaveValue('');
  await mine.fill('45.5');
  await mine.press('Enter');
  await desk.flush();

  expect(desk.core.events.probabilitySets).toEqual([{ eventTicker: EVENT, values: [{ marketTicker: M_A, value: 455 }] }]);
  // The cell keeps what was typed (the core's push brings it, or the page holds it meanwhile).
  await expect(mine).toHaveValue('45.5');
  await expect(mine).toHaveAttribute('data-state', 'idle');
  // The other market's cell is untouched.
  await expect(row(page, M_B).getByTestId('event-mine-input')).toHaveValue('');
});

test('the grid\'s two owner columns, once chosen, show what is held in each market and what it pays if that market wins, less its cost', async ({ page, desk }) => {
  setUpEvent(desk);
  // 3 contracts of YES that cost $1.20 pay $3.00 if A wins: +$1.80. 1 contract of NO that cost $0.49 pays nothing if B wins: −$0.49.
  desk.core.account.setPosition(M_A, 300, 1_200_000);
  desk.core.account.setPosition(M_B, -100, 490_000);
  chooseColumns(desk, 'ownerPosition', 'ownerIfWins');
  await open(page, desk);

  await expect(outcomes(page).locator('[data-testid="event-head"][data-column="ownerPosition"]')).toHaveText('Position');
  await expect(outcomes(page).locator('[data-testid="event-head"][data-column="ownerIfWins"]')).toHaveText('P&L if it wins');
  await expect(cell(page, M_A, 'ownerPosition')).toHaveText('YES 3');
  await expect(cell(page, M_A, 'ownerIfWins')).toHaveText('+$1.80');
  await expect(cell(page, M_B, 'ownerPosition')).toHaveText('NO 1');
  await expect(cell(page, M_B, 'ownerIfWins')).toHaveText(`${MINUS}$0.49`);

  // A market the owner holds nothing in shows the dash, once the position is gone.
  desk.core.account.setPosition(M_B, 0);
  await expect(cell(page, M_B, 'ownerPosition')).toHaveText(NONE);
  await expect(cell(page, M_B, 'ownerIfWins')).toHaveText(NONE);
});

// The side panel's Account section replaced "This event" (decision 54; the chart-first window's step 3): the whole account, the tab's
// markets first, valued as the Account tab values it (each held market's own live quote, not the tab's event view).
test('the side panel\'s Account section shows the event\'s positions with bid, value and P&L, If YES, and a total row (the owner, 2026-11-25)', async ({ page, desk }) => {
  setUpEvent(desk);
  // B's live quote as its event view has it (A's is the catalog's 47¢ to 51¢ already), so both are valued as the grid shows them.
  desk.core.setQuote(M_B, { yesBid: 2100, yesAsk: 2500 });
  // 3 YES of A that cost $1.20, at A's YES bid of 47¢: $1.41, +$0.21. 1 NO of B that cost $0.49, at B's NO bid (1 less its 25¢ ask): $0.75,
  // +$0.26. The total: $1.69, $2.16, +$0.47.
  desk.core.account.setPosition(M_A, 300, 1_200_000);
  desk.core.account.setPosition(M_B, -100, 490_000);
  await open(page, desk);
  const accountSection = panelAccount(page);
  const rows = accountSection.getByRole('table', { name: 'Positions', exact: true }).locator('tbody tr');
  // A row is found by its market's ticker (its title): the section names markets in the catalog's words, not the event view's labels.
  const rowOf = (ticker: string) => rows.filter({ has: page.locator(`[title="${ticker}"]`) });
  await expect(rows).toHaveCount(2);
  await expect(rowOf(M_A)).toContainText(/YES 3.*\$1\.20.*\$0\.47.*\$1\.41.*\+\$0\.21/);
  await expect(rowOf(M_B)).toContainText(/NO 1.*\$0\.49.*\$0\.75.*\$0\.75.*\+\$0\.26/);
  await expect(accountSection.getByTestId('position-totals')).toContainText(/Total.*\$1\.69.*\$2\.16.*\+\$0\.47/);
  // If it wins (the owner, 2026-11-25): A's 3 YES pay $3.00 less $1.20, +$1.80; B's NO pays nothing, −$0.49 (the grid's own figures).
  // Two markets held: the total is blank, since only one can win.
  await expect(rowOf(M_A).getByTestId('if-wins')).toHaveText('+$1.80');
  await expect(rowOf(M_B).getByTestId('if-wins')).toHaveText('−$0.49');
  await expect(accountSection.getByTestId('if-wins-total')).toHaveText('');
});

test('an event of one market shows a one-row table with the owner\'s position and its P&L, and the market is selected without a click', async ({ page, desk }) => {
  const single = 'KXFAKESOLO-26NOV22';
  const market = `${single}-X`;
  desk.core.addMarket({ ticker: market, title: 'Fake solo', eventTicker: single });
  desk.core.events.set(single, eventView(single, [{ ticker: market, label: 'Solo', yesBid: 4700, yesAsk: 5100 }]));
  await page.goto('/');
  await desk.flush();
  await openEvent(page, single, market);
  const table = tabPart(page, single, 'outcomes').getByTestId('single-outcome');
  const solo = tabPart(page, single, 'outcomes').getByTestId(`outcome-row-${market}`);
  await expect(table).toBeVisible();
  await expect(solo).toContainText('Solo');
  await expect(solo).toHaveAttribute('data-selected', 'true');
  await expect(tabPart(page, single, 'outcomes').getByTestId('single-position')).toHaveText('none');
  await expect(tabPart(page, single, 'outcomes').getByTestId('single-pnl')).toHaveText('—');

  // 2 contracts of YES that cost $0.84, marked at the YES bid of 47¢: $0.94 less $0.84.
  desk.core.account.setPosition(market, 200, 840_000);
  await expect(tabPart(page, single, 'outcomes').getByTestId('single-position')).toHaveText('YES 2');
  await expect(tabPart(page, single, 'outcomes').getByTestId('single-pnl')).toHaveText('+$0.10');
});
