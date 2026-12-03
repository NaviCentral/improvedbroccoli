// The Outcomes section of an event tab when the event is a bracket or a threshold (packages/ui/src/LadderPanel.tsx, docs/pricing.md and
// docs/screen.md, "Event types"), against the fake core (KaDesk's decision 62): the rows in strike order with the NO side, the market
// opened selected and a click moving the selection, and the owner's position and "P&L if it wins". Synthetic tickers only; no sleeps
// (waiting assertions and `desk.flush()`).
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import type { Page } from '@playwright/test';
import { eventTab, expect, openEvent, tabPart, test } from './fixtures';

const SERIES = 'KXFAKELAD';
const EVENT = `${SERIES}-26NOV22`;
const M_LOW = `${EVENT}-LOW`;
const M_MID = `${EVENT}-MID`;
const M_HIGH = `${EVENT}-HIGH`;

const MINUS = '−';

/**
 * The event's three markets in the fake core's catalog (what the toolbar field finds) and the view its subscription gets. The view lists
 * the markets out of strike order (High, Low, Mid): the ladder shows them Low, Mid, High.
 */
function setUpEvent(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: M_LOW, title: 'Fake ladder low', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_MID, title: 'Fake ladder mid', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_HIGH, title: 'Fake ladder high', eventTicker: EVENT });
  desk.core.events.set(
    EVENT,
    eventView(
      EVENT,
      [
        { ticker: M_HIGH, label: 'High', yesBid: 1500, yesAsk: 1900, strikeLo: 30, strikeHi: 40 },
        { ticker: M_LOW, label: 'Low', yesBid: 4700, yesAsk: 5100, strikeLo: 10, strikeHi: 20 },
        { ticker: M_MID, label: 'Mid', yesBid: 3200, yesAsk: 3600, strikeLo: 20, strikeHi: 30 },
      ],
      { seriesTicker: SERIES },
    ),
  );
}

const eventSubscribes = (desk: FakeDesk) => desk.core.received.filter((m) => m.type === 'event-subscribe' && (m as { eventTicker?: unknown }).eventTicker === EVENT);

/** The candles asked of the core for `ticker`: the chart follows the selection (the candles have no heading of their own since decision 54). */
const candlesFor = (desk: FakeDesk, ticker: string) => desk.core.received.filter((m) => m.type === 'candles' && (m as { ticker?: unknown }).ticker === ticker);

const outcomes = (page: Page) => tabPart(page, EVENT, 'outcomes');
const rows = (page: Page) => outcomes(page).getByTestId('ladder-row');
const row = (page: Page, ticker: string) => outcomes(page).locator(`[data-testid="ladder-row"][data-ticker="${ticker}"]`);
const cell = (page: Page, ticker: string, column: string) => row(page, ticker).locator(`[data-column="${column}"]`);

/** Loads the page and opens the event through the toolbar field with the market `pick` picked: the event's tab comes forward. */
async function open(page: Page, desk: FakeDesk, pick = M_LOW): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT, pick);
  await expect(eventTab(page, EVENT)).toBeVisible();
}

test('opening a market of the event gives it a tab: a row per market in strike order, with the NO side as 100% less the YES side', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk);

  await expect(rows(page)).toHaveCount(3);
  // Strike order (10, 20, 30), not the view's order (High, Low, Mid).
  expect(await rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-ticker')))).toEqual([M_LOW, M_MID, M_HIGH]);

  await expect(row(page, M_LOW)).toContainText('Low');
  await expect(cell(page, M_LOW, 'yesBid')).toHaveText('47%');
  await expect(cell(page, M_LOW, 'yesAsk')).toHaveText('51%');
  // The NO bid is what the YES ask leaves of 100%; the NO ask, what the YES bid leaves.
  await expect(cell(page, M_LOW, 'noBid')).toHaveText('49%');
  await expect(cell(page, M_LOW, 'noAsk')).toHaveText('53%');
  await expect(cell(page, M_MID, 'yesBid')).toHaveText('32%');
  await expect(cell(page, M_MID, 'yesAsk')).toHaveText('36%');
  await expect(cell(page, M_MID, 'noBid')).toHaveText('64%');
  await expect(cell(page, M_MID, 'noAsk')).toHaveText('68%');
  await expect(cell(page, M_HIGH, 'yesBid')).toHaveText('15%');
  await expect(cell(page, M_HIGH, 'noBid')).toHaveText('81%');
  await expect(cell(page, M_HIGH, 'noAsk')).toHaveText('85%');

  await expect(tabPart(page, EVENT, 'header')).toContainText(`Fake event ${EVENT}`);
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('the market opened is the selected row, and a click on another row moves the selection and the candles with it', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk, M_MID);

  await expect(row(page, M_MID)).toHaveAttribute('data-selected', '');
  await expect.poll(() => candlesFor(desk, M_MID).length).toBeGreaterThan(0);

  await row(page, M_HIGH).getByText('High', { exact: true }).click();
  await expect(row(page, M_HIGH)).toHaveAttribute('data-selected', '');
  await expect(row(page, M_MID)).not.toHaveAttribute('data-selected');
  await expect.poll(() => candlesFor(desk, M_HIGH).length).toBeGreaterThan(0);
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('the ladder\'s two owner columns show what is held in each market and what it pays if that market wins, less its cost', async ({ page, desk }) => {
  setUpEvent(desk);
  // 2 contracts of YES that cost $0.84 pay $2.00 if Low wins: +$1.16. 1 contract of NO that cost $0.81 pays nothing if High wins: −$0.81.
  desk.core.account.setPosition(M_LOW, 200, 840_000);
  desk.core.account.setPosition(M_HIGH, -100, 810_000);
  await open(page, desk);

  await expect(cell(page, M_LOW, 'ownerPosition')).toHaveText('YES 2');
  await expect(cell(page, M_LOW, 'ownerIfWins')).toHaveText('+$1.16');
  await expect(cell(page, M_HIGH, 'ownerPosition')).toHaveText('NO 1');
  await expect(cell(page, M_HIGH, 'ownerIfWins')).toHaveText(`${MINUS}$0.81`);
  // Nothing held in Mid: the dash in both.
  await expect(cell(page, M_MID, 'ownerPosition')).toHaveText('–');
  await expect(cell(page, M_MID, 'ownerIfWins')).toHaveText('–');
});
