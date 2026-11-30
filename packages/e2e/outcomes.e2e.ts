// An event's outcomes together in the tab's Candles section (docs/plan.md, "The chart, read-only, in detail", step 3;
// packages/ui/src/event-tab/OutcomesChart.tsx), against the fake core: the section's heading offers the selected market's candles or
// all the outcomes, "All outcomes" draws every market's mid from the fake core's event history at the slots that follow the candle
// chart's interval (1-minute under an hour, hourly from an hour up), the ladder still has no chart of its own, and a single-market
// event offers no choice. Synthetic tickers only; no sleeps (waiting assertions and `desk.flush()`). Reads are counted as "at least one":
// the dev page's StrictMode mounts each effect twice, and the first read is cancelled.
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView, historyMarket } from '@improvedbroccoli/fake-core';
import type { Page } from '@playwright/test';
import { eventTab, expect, openEvent, tabPart, test } from './fixtures';

const SERIES = 'KXFAKEOUT';
const EVENT = `${SERIES}-26NOV27`;
const M_LOW = `${EVENT}-LOW`;
const M_MID = `${EVENT}-MID`;
const M_HIGH = `${EVENT}-HIGH`;

/**
 * A bracket event of three markets (its outcomes exclude one another, so the chart is stacked) and its history at both slot sizes, a
 * few bars in the last hours. The live mids are 49%, 34% and 17%: the stack's top, the legend's total, is 100%.
 */
function setUpEvent(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: M_LOW, title: 'Fake outcomes low', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_MID, title: 'Fake outcomes mid', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_HIGH, title: 'Fake outcomes high', eventTicker: EVENT });
  desk.core.events.set(
    EVENT,
    eventView(
      EVENT,
      [
        { ticker: M_LOW, label: 'Low', yesBid: 4700, yesAsk: 5100, strikeLo: 10, strikeHi: 20 },
        { ticker: M_MID, label: 'Mid', yesBid: 3200, yesAsk: 3600, strikeLo: 20, strikeHi: 30 },
        { ticker: M_HIGH, label: 'High', yesBid: 1500, yesAsk: 1900, strikeLo: 30, strikeHi: 40 },
      ],
      { seriesTicker: SERIES, mutuallyExclusive: true },
    ),
  );
  const now = Math.floor(Date.now() / 1000);
  const bars = (mids: [number, number]) => (ago: [number, number]) => [
    { ts: now - ago[0], mid: mids[0] },
    { ts: now - ago[1], mid: mids[1] },
  ];
  const markets = (ago: [number, number]) => [
    historyMarket(M_LOW, bars([0.4, 0.45])(ago)),
    historyMarket(M_MID, bars([0.35, 0.35])(ago)),
    historyMarket(M_HIGH, bars([0.25, 0.2])(ago)),
  ];
  desk.core.ladder.setHistory(EVENT, 1, markets([20 * 60, 5 * 60]));
  desk.core.ladder.setHistory(EVENT, 60, markets([5 * 3600, 2 * 3600]));
}

const candles = (page: Page) => tabPart(page, EVENT, 'candles');
const outcomesChart = (page: Page) => candles(page).getByTestId('outcomes-chart');
const historyReads = (desk: FakeDesk) =>
  desk.core.received.filter((m) => m.type === 'event-history') as { type: 'event-history'; seriesTicker: string; eventTicker: string; periodMinutes: number }[];

test('the Candles section shows all the outcomes from the event history at the candle chart\'s interval, and the market\'s candles again', async ({ page, desk }) => {
  setUpEvent(desk);
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT, M_MID);
  await expect(eventTab(page, EVENT)).toBeVisible();

  // The market's candles first (the tab's interval is 15m), and nothing read for the outcomes until they are asked for.
  await expect(candles(page).getByRole('heading', { name: 'Candles · Mid' })).toBeVisible();
  await expect(candles(page).getByTestId('candles-show-market')).toHaveAttribute('aria-pressed', 'true');
  await expect(candles(page).getByTestId('candle-chart')).toBeVisible();
  await desk.flush();
  expect(historyReads(desk)).toHaveLength(0);

  // All outcomes: the event's chart, one series per market in strike order, the stack's total the live mids' sum; 1-minute slots for 15m.
  await candles(page).getByTestId('candles-show-outcomes').click();
  await expect(candles(page).getByTestId('candles-show-outcomes')).toHaveAttribute('aria-pressed', 'true');
  await expect(candles(page).getByRole('heading', { name: 'Candles · All outcomes · 1m' })).toBeVisible();
  await expect(outcomesChart(page).getByRole('listitem')).toHaveText(['Low', 'Mid', 'High', 'total 100%']);
  await expect(outcomesChart(page).getByText('loading')).toHaveCount(0);
  await expect(outcomesChart(page).getByText('no history')).toHaveCount(0);
  await expect(candles(page).getByTestId('candle-chart')).toBeHidden();
  await desk.flush();
  const minuteReads = historyReads(desk);
  expect(minuteReads.length).toBeGreaterThanOrEqual(1);
  for (const m of minuteReads) expect([m.seriesTicker, m.eventTicker, m.periodMinutes]).toEqual([SERIES, EVENT, 1]);
  // The ladder still has no chart of its own: the Candles section is the chart.
  await expect(tabPart(page, EVENT, 'outcomes').getByTestId('ladder-chart')).toHaveCount(0);
  await expect(tabPart(page, EVENT, 'outcomes').getByRole('region', { name: 'Probability chart' })).toHaveCount(0);

  // Back to the market, at 1h: then All outcomes reads hourly slots.
  await candles(page).getByTestId('candles-show-market').click();
  await expect(candles(page).getByTestId('candle-chart')).toBeVisible();
  await expect(outcomesChart(page)).toHaveCount(0);
  await candles(page).getByTestId('chart-interval-1h').click();
  await expect(candles(page).getByTestId('chart-interval-1h')).toHaveAttribute('aria-pressed', 'true');
  await candles(page).getByTestId('candles-show-outcomes').click();
  await expect(candles(page).getByRole('heading', { name: 'Candles · All outcomes · 1h' })).toBeVisible();
  await expect(outcomesChart(page).getByRole('listitem')).toHaveText(['Low', 'Mid', 'High', 'total 100%']);
  await desk.flush();
  const hourlyReads = historyReads(desk).slice(minuteReads.length);
  expect(hourlyReads.length).toBeGreaterThanOrEqual(1);
  for (const m of hourlyReads) expect([m.seriesTicker, m.eventTicker, m.periodMinutes]).toEqual([SERIES, EVENT, 60]);
});

test('a single-market event offers no choice: its Candles section is the market\'s candles', async ({ page, desk }) => {
  const single = 'KXFAKEOUTSOLO-26NOV27';
  const market = `${single}-X`;
  desk.core.addMarket({ ticker: market, title: 'Fake outcomes solo', eventTicker: single });
  desk.core.events.set(single, eventView(single, [{ ticker: market, label: 'Solo', yesBid: 4700, yesAsk: 5100 }], { seriesTicker: 'KXFAKEOUTSOLO' }));
  await page.goto('/');
  await desk.flush();
  await openEvent(page, single, market);

  const section = tabPart(page, single, 'candles');
  await expect(section.getByRole('heading', { name: 'Candles · Solo' })).toBeVisible();
  await expect(section.getByTestId('candle-chart')).toBeVisible();
  await expect(section.getByTestId('candles-show-outcomes')).toHaveCount(0);
  await expect(section.getByTestId('candles-show-market')).toHaveCount(0);
  await desk.flush();
  expect(historyReads(desk)).toHaveLength(0);
});
