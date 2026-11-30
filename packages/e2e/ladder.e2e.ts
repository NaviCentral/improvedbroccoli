// The Outcomes section of an event tab when the event is a bracket or a threshold (packages/ui/src/LadderPanel.tsx in tab mode,
// docs/pricing.md and docs/screen.md, "Event types"), against the fake core (KaDesk's decision 62): the rows in strike order with the NO
// side, the market opened selected and a click moving the selection, the owner's position and "P&L if it wins", and what the tab leaves
// out of the ladder (its probability-history chart, which the candle chart replaces, and its next events). Synthetic tickers only; no
// sleeps (waiting assertions and `desk.flush()`).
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

  await expect(outcomes(page).getByTestId('ladder-title')).toHaveCount(0); // the tab's header gives the title once
  await expect(tabPart(page, EVENT, 'header')).toContainText(`Fake event ${EVENT}`);
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('the market opened is the selected row, and a click on another row moves the selection and the candles with it', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk, M_MID);

  await expect(row(page, M_MID)).toHaveAttribute('data-selected', '');
  await expect(tabPart(page, EVENT, 'candles').getByRole('heading', { name: 'Candles · Mid' })).toBeVisible();

  await row(page, M_HIGH).getByText('High', { exact: true }).click();
  await expect(row(page, M_HIGH)).toHaveAttribute('data-selected', '');
  await expect(row(page, M_MID)).not.toHaveAttribute('data-selected');
  await expect(tabPart(page, EVENT, 'candles').getByRole('heading', { name: 'Candles · High' })).toBeVisible();
  await desk.flush();
  expect(eventSubscribes(desk)).toHaveLength(1);
});

test('the ladder\'s two owner columns show what is held in each market and what it pays if that market wins, less its cost', async ({ page, desk }) => {
  setUpEvent(desk);
  // 2 contracts of YES that cost $0.84 pay $2.00 if Low wins: +$1.16. 1 contract of NO that cost $0.81 pays nothing if High wins: −$0.81.
  desk.core.trading.setPosition(M_LOW, 200, 840_000);
  desk.core.trading.setPosition(M_HIGH, -100, 810_000);
  await open(page, desk);

  await expect(cell(page, M_LOW, 'ownerPosition')).toHaveText('YES 2');
  await expect(cell(page, M_LOW, 'ownerIfWins')).toHaveText('+$1.16');
  await expect(cell(page, M_HIGH, 'ownerPosition')).toHaveText('NO 1');
  await expect(cell(page, M_HIGH, 'ownerIfWins')).toHaveText(`${MINUS}$0.81`);
  // Nothing held in Mid: the dash in both.
  await expect(cell(page, M_MID, 'ownerPosition')).toHaveText('–');
  await expect(cell(page, M_MID, 'ownerIfWins')).toHaveText('–');
});

test('the tab\'s ladder has no probability chart and no next events, and reads no history: the candle chart is the chart', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk);
  await expect(rows(page)).toHaveCount(3);

  await expect(outcomes(page).getByRole('region', { name: 'Probability chart' })).toHaveCount(0);
  await expect(outcomes(page).getByTestId('ladder-next')).toHaveCount(0);
  await expect(outcomes(page).getByTestId('ladder-next-note')).toHaveCount(0);
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'event-history' || m.type === 'next-events')).toHaveLength(0);
  // The Candles section is there, with the market opened.
  await expect(tabPart(page, EVENT, 'candles').getByTestId('candle-chart')).toBeVisible();
});
