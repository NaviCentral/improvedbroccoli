/**
 * The tab's indicators (decision 55, 170b; docs/plan.md, "The detection phase, in detail", step 1), against the fake core: the top bar's
 * Indicators button or `/` opens the dialog, which adds an SMA to the tab's chart, drawn with its legend line and its value at the last
 * bar; the legend's buttons open its settings (a bad input refused), hide and show it, and remove it, each change saved with the tab and
 * kept across a reload; a new tab starts with the indicators of the tab it was opened from; an event tab's chart takes them as a perp's
 * does. The chart is a canvas: what is asserted of it is the legend's values and its counts of what the layer draws. Synthetic tickers
 * and numbers only; no sleeps.
 */
import type { PerpBar } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { FAKE_COIN_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, tabPart, test, toolbarField } from './fixtures';
import { openSingleMarket } from './trade-setup';

const INTERVAL = 15;

/**
 * 400 flat bars at 62,500,000 (62,500.00 in the underlying's terms: the toy coin's contract is a thousandth of one), the last closing 90
 * higher; all closed, the last ending where the slot now in progress starts (bars set by the test, so none is served in progress).
 */
function bars(): PerpBar[] {
  const step = INTERVAL * 60;
  const last = Math.floor(Date.now() / 1000 / step) * step - step;
  return Array.from({ length: 400 }, (_, i) => {
    const start = last - (399 - i) * step;
    const close = i === 399 ? 62_590_000 : 62_500_000;
    return { startMs: start * 1000, endMs: (start + step) * 1000, price: { open: 62_500_000, high: close, low: 62_500_000, close }, bid: null, ask: null, volume: 10 };
  });
}

const tabInView = (page: Page): Locator => page.locator('[data-tab-active]');
const legend = (page: Page): Locator => tabInView(page).getByTestId('indicator-legend');
const row = (page: Page, id: number): Locator => tabInView(page).getByTestId(`indicator-legend-${id}`);

async function openPerp(page: Page, desk: FakeDesk, ticker: string, opts: { loaded?: boolean; override?: boolean } = {}): Promise<void> {
  if (!opts.loaded) {
    await page.goto('/');
    await desk.flush();
  }
  await openEvent(page, ticker.replace(/^KX/, '').replace(/PERP$/, ''), ticker, { override: opts.override === true });
  await expect(page.getByTestId(`tab-perp-${ticker}`)).toHaveAttribute('aria-selected', 'true');
}

/** Adds an indicator through the dialog, already open, by its kind, and closes it. A kind added is marked and can't be added again in the same opening. */
async function addFromDialog(page: Page, kind: string): Promise<void> {
  const dialog = page.getByTestId('indicators-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('indicators-search').fill('simple');
  const add = dialog.getByTestId(`indicator-add-${kind}`);
  await add.click();
  await expect(add).toBeDisabled();
  await expect(add).toContainText('Added');
  await dialog.getByTestId('indicators-close').click();
  await expect(dialog).toHaveCount(0);
}

const savedTabs = (desk: FakeDesk) => () => desk.core.pageData.saved?.tabs;

/** The mouse off the chart (to the window's top left corner): the legend gives the last bar's values, not those under the crosshair. */
const offChart = (page: Page): Promise<void> => page.mouse.move(0, 0);

test("an SMA added to a perp's chart is drawn with its legend; its settings, hide and remove change it, each saved with the tab", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, INTERVAL, bars());
  await openPerp(page, desk, FAKE_COIN_PERP);
  await expect(legend(page)).toHaveAttribute('data-series', '0');

  await tabInView(page).getByTestId('perp-indicators').click();
  await addFromDialog(page, 'sma');
  await expect(row(page, 1)).toContainText('SMA 9');
  // The last nine closes: eight at 62,500.00 and one at 62,590.00.
  await offChart(page);
  await expect(row(page, 1).getByTestId('indicator-value-1-ma')).toHaveText('62,510.00');
  await expect(legend(page)).toHaveAttribute('data-series', '1');
  await expect(legend(page)).toHaveAttribute('data-panes', '1');
  await expect.poll(savedTabs(desk)).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: INTERVAL, indicators: [{ id: 1, kind: 'sma', params: { length: 9 } }] }]);

  // Its settings: a length out of bounds is refused; 20 is applied.
  await row(page, 1).hover();
  await row(page, 1).getByTestId('indicator-settings-1').click();
  const settings = page.getByTestId('indicator-settings-dialog');
  await settings.getByTestId('indicator-param-length').fill('0');
  await expect(settings.getByTestId('indicator-settings-ok')).toBeDisabled();
  await settings.getByTestId('indicator-param-length').fill('20');
  await settings.getByTestId('indicator-settings-ok').click();
  await expect(settings).toHaveCount(0);
  await expect(row(page, 1)).toContainText('SMA 20');
  await offChart(page);
  await expect(row(page, 1).getByTestId('indicator-value-1-ma')).toHaveText('62,504.50');
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.indicators).toEqual([{ id: 1, kind: 'sma', params: { length: 20 } }]);

  // Hidden: its line keeps its legend, greyed and without a value; shown again.
  await row(page, 1).hover();
  await row(page, 1).getByTestId('indicator-hide-1').click();
  await expect(row(page, 1)).toHaveAttribute('data-hidden', '');
  await expect(row(page, 1).getByTestId('indicator-value-1-ma')).toHaveCount(0);
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.indicators).toEqual([{ id: 1, kind: 'sma', params: { length: 20 }, hidden: true }]);
  await row(page, 1).getByTestId('indicator-hide-1').click();
  await expect(row(page, 1)).not.toHaveAttribute('data-hidden', '');
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.indicators).toEqual([{ id: 1, kind: 'sma', params: { length: 20 } }]);

  // Kept across a reload.
  await page.reload();
  await expect(row(page, 1)).toContainText('SMA 20');
  await expect(row(page, 1).getByTestId('indicator-value-1-ma')).toHaveText('62,504.50');

  // Removed: no legend line, no series, and the saved tab has none.
  await row(page, 1).hover();
  await row(page, 1).getByTestId('indicator-remove-1').click();
  await expect(row(page, 1)).toHaveCount(0);
  await expect(legend(page)).toHaveAttribute('data-series', '0');
  await expect.poll(savedTabs(desk)).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: INTERVAL }]);
});

test('`/` opens Indicators, but not in the search field; a new tab starts with the indicators of the tab it was opened from', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, INTERVAL, bars());
  await openPerp(page, desk, FAKE_COIN_PERP);
  await tabInView(page).getByTestId('perp-chart').click();
  await page.keyboard.press('/');
  await addFromDialog(page, 'sma');
  await expect(row(page, 1)).toContainText('SMA 9');

  // Typed into the search field, `/` is a character.
  const field = toolbarField(page);
  await field.click();
  await page.keyboard.type('/');
  await expect(page.getByTestId('indicators-dialog')).toHaveCount(0);
  await field.fill('');

  // A second SMA is a second opening of the dialog (the focus off the field first).
  await tabInView(page).getByTestId('perp-chart').click();
  await page.keyboard.press('/');
  await addFromDialog(page, 'sma');
  await expect(row(page, 2)).toContainText('SMA 9');
  await row(page, 2).hover();
  await row(page, 2).getByTestId('indicator-remove-2').click();
  await expect(row(page, 2)).toHaveCount(0);

  await openPerp(page, desk, FAKE_SHARE_PERP, { loaded: true, override: true });
  await expect(row(page, 1)).toContainText('SMA 9');
  await expect.poll(() => desk.core.pageData.saved?.tabs?.map((t) => t.indicators)).toEqual([
    [{ id: 1, kind: 'sma', params: { length: 9 } }],
    [{ id: 1, kind: 'sma', params: { length: 9 } }],
  ]);
});

test("an event tab's chart takes an indicator as a perp's does", async ({ page, desk }) => {
  const ticker = 'KXFAKE-26NOV22-P10';
  const eventTicker = await openSingleMarket(page, desk, ticker, { yesBid: 4200, yesAsk: 4600 });
  await tabInView(page).getByTestId('chart-indicators').click();
  await addFromDialog(page, 'sma');
  const candles = tabPart(page, eventTicker, 'candles');
  await expect(candles.getByTestId('indicator-legend-1')).toContainText('SMA 9');
  await expect(candles.getByTestId('indicator-legend')).toHaveAttribute('data-series', '1');
  await offChart(page);
  await expect(candles.getByTestId('indicator-value-1-ma')).toHaveText(/^\d+(\.\d+)?%$/);
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.indicators).toEqual([{ id: 1, kind: 'sma', params: { length: 9 } }]);
});

// VWAP (the parity phase's slice 2, step 2; decision 58, 182a): over the price, its line and its pair of bands, its legend "VWAP 1".
test('VWAP is drawn over the price with its pair of bands, its legend with its multiplier', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, INTERVAL, bars());
  await openPerp(page, desk, FAKE_COIN_PERP);
  await tabInView(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  await dialog.getByTestId('indicators-search').fill('volume weighted');
  await dialog.getByTestId('indicator-add-vwap').click();
  await dialog.getByTestId('indicators-close').click();
  await expect(row(page, 1)).toContainText('VWAP 1');
  await expect(legend(page)).toHaveAttribute('data-series', '3');
  await expect(legend(page)).toHaveAttribute('data-panes', '1');
  await offChart(page);
  // Flat at 62,500.00 but for the last bar (typical price 62,560.00): the VWAP of the New York day so far, between the two.
  const value = Number((await row(page, 1).getByTestId('indicator-value-1-vwap').textContent())!.replace(/,/g, ''));
  expect(value).toBeGreaterThan(62_500);
  expect(value).toBeLessThanOrEqual(62_560);
});

// Open Interest (the parity phase's slice 2, step 4; decision 58): each bar's at its end, in a pane of its own.
test("Open Interest is drawn in a pane of its own, the legend giving the last bar's", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, INTERVAL, bars().map((b, i) => ({ ...b, openInterest: 500_000 + i * 100 })));
  await openPerp(page, desk, FAKE_COIN_PERP);
  await tabInView(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  await dialog.getByTestId('indicators-search').fill('open interest');
  await dialog.getByTestId('indicator-add-oi').click();
  await dialog.getByTestId('indicators-close').click();
  await expect(legend(page)).toHaveAttribute('data-panes', '2');
  await offChart(page);
  // The last of the 400 bars: 500,000 + 399 × 100 hundredths of a contract.
  await expect(tabInView(page).getByTestId('indicator-pane-legend-1').getByTestId('indicator-value-1-oi')).toHaveText('5399.00');
});

// The Funding Rate (the parity phase's slice 2, step 5; decision 58): a perp's own, in a pane, in percent with four decimals.
test("the Funding Rate is drawn in a pane of its own, the legend giving the rate in percent", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, INTERVAL, bars());
  await openPerp(page, desk, FAKE_COIN_PERP);
  await tabInView(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  await dialog.getByTestId('indicators-search').fill('funding');
  await dialog.getByTestId('indicator-add-funding').click();
  await dialog.getByTestId('indicators-close').click();
  await expect(legend(page)).toHaveAttribute('data-panes', '2');
  await offChart(page);
  // The fake coin's rate is 0.0125% a funding, half to one and a half times it by the hour.
  const value = tabInView(page).getByTestId('indicator-pane-legend-1').getByTestId('indicator-value-1-funding');
  await expect(value).toHaveText(/^0\.0\d{3}$/);
  const rate = Number(await value.textContent());
  expect(rate >= 0.0062 && rate <= 0.0188).toBe(true);
  expect(desk.core.perps.reads.some((r) => r.kind === 'funding' && r.ticker === FAKE_COIN_PERP)).toBe(true);
});

// The Premium Index (the parity phase's slice 2, step 6; decision 58, 184a): a perp's own, on 1m and 5m, its last 6 hours.
test('the Premium Index is drawn on the 1m chart in a pane of its own, read an hour at a time', async ({ page, desk }) => {
  const minute = 60;
  const last = Math.floor(Date.now() / 1000 / minute) * minute - minute;
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, Array.from({ length: 400 }, (_, i) => {
    const start = last - (399 - i) * minute;
    return { startMs: start * 1000, endMs: (start + minute) * 1000, price: { open: 62_500_000, high: 62_500_000, low: 62_500_000, close: 62_500_000 }, bid: null, ask: null, volume: 10 };
  }));
  await openPerp(page, desk, FAKE_COIN_PERP);
  await tabInView(page).getByTestId('perp-interval-1m').click();
  await tabInView(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  await dialog.getByTestId('indicators-search').fill('premium');
  await dialog.getByTestId('indicator-add-premium').click();
  await dialog.getByTestId('indicators-close').click();
  await expect(legend(page)).toHaveAttribute('data-panes', '2');
  await offChart(page);
  const value = tabInView(page).getByTestId('indicator-pane-legend-1').getByTestId('indicator-value-1-premium');
  await expect(value).toHaveText(/^-?0\.0\d{3}$/);
  expect(Math.abs(Number(await value.textContent()))).toBeLessThanOrEqual(0.02);
  // Six reads of an hour each, the last ending now.
  await expect.poll(() => desk.core.perps.reads.filter((r) => r.kind === 'premium').length).toBeGreaterThanOrEqual(6);
  expect(desk.core.perps.reads.filter((r) => r.kind === 'premium').every((r) => r.toTs! - r.fromTs! <= 3600)).toBe(true);
});

// The panes (step 2, and step 1's review): RSI and MACD each in a pane of their own below the price, in the order added, each legend at
// its pane's top; RSI removed, its pane goes and MACD's moves up, its legend with it.
test('RSI and MACD each take a pane below the price, their legends at their panes; removing the first moves the second up', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, INTERVAL, bars());
  await openPerp(page, desk, FAKE_COIN_PERP);
  await tabInView(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  await dialog.getByTestId('indicator-add-rsi').click();
  await dialog.getByTestId('indicator-add-macd').click();
  await dialog.getByTestId('indicators-close').click();
  await offChart(page);
  await expect(legend(page)).toHaveAttribute('data-panes', '3');
  await expect(legend(page)).toHaveAttribute('data-series', '4'); // RSI's line; MACD's histogram, line and signal
  const paneLegend = (n: number) => tabInView(page).getByTestId(`indicator-pane-legend-${n}`);
  await expect(paneLegend(1)).toContainText('RSI 14');
  await expect(paneLegend(2)).toContainText('MACD 12 26 9');
  // Flat closes and one rise: every change a gain, so RSI is 100.
  await expect(row(page, 1).getByTestId('indicator-value-1-rsi')).toHaveText('100.00');
  await expect(row(page, 2).getByTestId('indicator-value-2-macd')).toHaveText(/^\d+\.\d{2}$/);

  // Where each legend sits in the plot: the price pane weighs 2 and each of the others a third of that, so RSI's pane starts at about
  // three fifths of the plot's height and MACD's at about four fifths.
  const plot = (await tabInView(page).getByTestId('perp-chart').boundingBox())!;
  const share = async (n: number) => ((await paneLegend(n).boundingBox())!.y - plot.y) / plot.height;
  await expect.poll(() => share(1)).toBeGreaterThan(0.5);
  expect(await share(1)).toBeLessThan(0.68);
  await expect.poll(() => share(2)).toBeGreaterThan(0.72);
  expect(await share(2)).toBeLessThan(0.88);

  await row(page, 1).hover();
  await row(page, 1).getByTestId('indicator-remove-1').click();
  await offChart(page);
  await expect(legend(page)).toHaveAttribute('data-panes', '2');
  await expect(paneLegend(1)).toContainText('MACD 12 26 9');
  await expect(paneLegend(2)).toHaveCount(0);
  // MACD's pane now starts at about three quarters of the plot.
  await expect.poll(() => share(1)).toBeGreaterThan(0.65);
  expect(await share(1)).toBeLessThan(0.82);
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.indicators).toEqual([{ id: 2, kind: 'macd', params: { fast: 12, slow: 26, signal: 9 } }]);
});
