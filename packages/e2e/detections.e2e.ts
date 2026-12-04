/**
 * The tab's detectors (decision 55; docs/plan.md, "The detection phase, in detail", steps 3 to 8), against the fake core: the hand-marked
 * recordings (`@improvedbroccoli/detect`'s, of candlestick patterns, swing structure, support and resistance, trendlines and channels,
 * divergences, and squeezes and breakouts) served as the toy coin perp's 1-minute bars, on the page's clock.
 *
 * - **Manual (Show):** every hit of the detector in the chart's bars is marked; switching Auto on announces nothing from that history.
 * - **Automatic (Auto):** with the tab hidden, the bars go on being read, and a pattern is announced when its bar closes: in the
 *   Detections section's list and as a quiet alert; a click on it brings the tab forward with the hit marked. A pattern later bars prove
 *   (a double top, by its close under the valley) is announced when that bar closes, and marked at the bar where it formed. A bar is
 *   judged closed only by a read asked 3 s or more after its end, so what a read just after the end brings is never announced.
 * - **Each tab's own switches:** a new tab starts with none on, at the interval of the tab viewed last, and a switch on one tab leaves
 *   another's as it was.
 * - **Lines:** a shown detector of support and resistance, or of trendlines, draws its lines, those still counting reaching on as bars
 *   close. A trendline's break, three closes beyond it, is announced at the third and marked at the first. A divergence's line, from
 *   pivot to pivot, is drawn once it is known, 5 bars after the pivot it marks. A range breakout's box, its top and its bottom, is drawn
 *   once the close through it comes.
 *
 * The marks and lines are on the canvas: what is asserted is the chart's lists of them in words (`chart-marks`, `chart-lines`, for screen
 * readers). Synthetic data only; no sleeps (the page's clock is Playwright's).
 */
import {
  BREAKOUT_RECORDING,
  CANDLESTICK_RECORDING,
  DIVERGENCE_RECORDING,
  LEVEL_RECORDING,
  SWING_RECORDING,
  TRENDLINE_RECORDING,
  type Recording,
} from '@improvedbroccoli/detect';
import type { PerpBar } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { FAKE_COIN_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, stripTab, test } from './fixtures';

const MINUTE = 60_000;

/**
 * A recording as the toy coin perp's 1-minute bars, its bar `closedThrough` ending at `nowMs` (later bars start at `nowMs` and after):
 * the coin's contract is a thousandth of one, so a price of 190.5 in the recording is 190,500 micro-dollars.
 */
function recordingBars(nowMs: number, closedThrough: number, rec: Recording = CANDLESTICK_RECORDING): PerpBar[] {
  const first = nowMs - (closedThrough + 1) * MINUTE;
  return rec.bars.map((b, i) => ({
    startMs: first + i * MINUTE,
    endMs: first + (i + 1) * MINUTE,
    price: { open: b.open * 1000, high: b.high * 1000, low: b.low * 1000, close: b.close * 1000 },
    bid: null,
    ask: null,
    volume: b.volume,
  }));
}

const detections = (page: Page): Locator => page.getByTestId('panel-detections');
const switchOf = (page: Page, kind: string, name: 'on' | 'interrupt' | 'shown'): Locator => detections(page).getByTestId(`detector-${kind}-${name}`);
const marks = (page: Page): Locator => page.locator('[data-tab-active] [data-testid="chart-marks"] li');
const lines = (page: Page): Locator => page.locator('[data-tab-active] [data-testid="chart-lines"] li');
const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });

/**
 * Loads the page on the clock 5 s after `nowMs`, opens the coin perp and shows its 1-minute bars: past the grace after a bar's end before
 * a read judges it closed (perp-chart-model.ts's `CLOSE_GRACE_SEC`, 3 s), so the first read has the bar ending at `nowMs` closed.
 */
async function openCoinAt1m(page: Page, desk: FakeDesk, nowMs: number): Promise<void> {
  await page.clock.install({ time: nowMs + 5_000 });
  await page.goto('/');
  await desk.flush();
  await openEvent(page, FAKE_COIN_PERP.replace(/^KX/, '').replace(/PERP$/, ''), FAKE_COIN_PERP);
  await page.locator('[data-tab-active]').getByTestId('perp-interval-1m').click();
}

test("Show marks every hit of a detector in the chart's bars; Auto announces none of that history", async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, CANDLESTICK_RECORDING.bars.length - 1));
  await openCoinAt1m(page, desk, nowMs);

  await expect(switchOf(page, 'engulfing', 'interrupt')).toBeDisabled();
  await switchOf(page, 'engulfing', 'shown').click();
  await expect(switchOf(page, 'engulfing', 'shown')).toHaveAttribute('aria-pressed', 'true');
  // The recording's two engulfings, marked by hand.
  await expect(marks(page)).toHaveText(['Bullish Engulfing', 'Bearish Engulfing']);
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.detectors).toEqual([{ kind: 'engulfing', shown: true }]);

  await switchOf(page, 'doji', 'shown').click();
  await expect(marks(page)).toHaveText(['Bullish Engulfing', 'Bearish Engulfing', 'Doji', 'Dragonfly Doji', 'Gravestone Doji']);

  // Auto on: the history is not announced.
  await switchOf(page, 'engulfing', 'on').click();
  await expect(switchOf(page, 'engulfing', 'interrupt')).toBeEnabled();
  await expect(detections(page)).toContainText('None yet.');
  await expect(alertsButton(page)).toHaveText('alerts 0');
});

test("each tab's switches are its own: a new tab starts with none on, at the last tab's interval; a switch on one leaves another's", async ({ page, desk }) => {
  const tab = (ticker: string) => page.getByTestId(`tab-perp-${ticker}`);
  const oneMinute = () => page.locator('[data-tab-active]').getByTestId('perp-interval-1m');
  await page.goto('/');
  await desk.flush();
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await expect(tab(FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await oneMinute().click();
  await switchOf(page, 'engulfing', 'on').click();
  await switchOf(page, 'engulfing', 'shown').click();

  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await expect(tab(FAKE_SHARE_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(oneMinute()).toHaveAttribute('aria-pressed', 'true');
  await expect(switchOf(page, 'engulfing', 'on')).toHaveAttribute('aria-pressed', 'false');
  await expect(switchOf(page, 'engulfing', 'shown')).toHaveAttribute('aria-pressed', 'false');
  await switchOf(page, 'hammer', 'on').click();

  await tab(FAKE_COIN_PERP).click();
  await expect(switchOf(page, 'engulfing', 'on')).toHaveAttribute('aria-pressed', 'true');
  await expect(switchOf(page, 'engulfing', 'shown')).toHaveAttribute('aria-pressed', 'true');
  await expect(switchOf(page, 'hammer', 'on')).toHaveAttribute('aria-pressed', 'false');
});

test('Auto announces a pattern when its bar closes, with the tab hidden, as a quiet alert; a click brings the tab forward with it marked', async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // Closed through the bar before the bearish engulfing (bar 144, marked by hand); it closes a minute after `nowMs`.
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, 143));
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'engulfing', 'on').click();
  await expect(marks(page)).toHaveCount(0); // only on: nothing marked until announced
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.detectors).toEqual([{ kind: 'engulfing', on: true }]);

  // The Account tab in view: the coin's tab is hidden, and has no detectors in the section.
  await stripTab(page, 'Account').click();
  await expect(switchOf(page, 'engulfing', 'on')).toHaveCount(0);

  // A minute and a half on, the hidden tab's poll every 30 s has read the engulfing's bar, closed.
  await page.clock.fastForward(90_000);
  const hit = detections(page).getByTestId('announced-1');
  await expect(hit).toContainText('Bearish Engulfing');
  await expect(hit).toContainText(`${FAKE_COIN_PERP} 1m`);
  await expect(alertsButton(page)).toHaveText('alerts 1');

  await hit.click();
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(marks(page)).toHaveText(['Bearish Engulfing']);
});

test('Show marks the swings; Auto announces a double top when the close under its valley comes, eleven bars after the top it marks', async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // The swing recording closed through bar 86; bar 87, whose close (100) is the first under the double top's valley (100.5), closes a
  // minute after `nowMs`. The second top is bar 76 (marked by hand).
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, 86, SWING_RECORDING));
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'swings', 'shown').click();
  // The swings known by bar 86: each 10 bars after its turn.
  await expect(marks(page)).toHaveText(['Swing Low', 'Swing High', 'Higher Low', 'Higher High', 'Higher Low', 'Equal High']);
  await switchOf(page, 'doubleTop', 'on').click();
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.detectors).toEqual([{ kind: 'swings', shown: true }, { kind: 'doubleTop', on: true }]);

  await stripTab(page, 'Account').click();
  await page.clock.fastForward(90_000);
  const hit = detections(page).getByTestId('announced-1');
  await expect(hit).toContainText('Double Top');
  await expect(hit).toContainText(`${FAKE_COIN_PERP} 1m`);

  await hit.click();
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(marks(page)).toHaveText(['Swing Low', 'Swing High', 'Higher Low', 'Higher High', 'Higher Low', 'Equal High', 'Double Top']);
});

test('Show draws the levels and marks their breaks; Auto announces a support break when the close under it comes, the level ending there', async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // The levels recording closed through bar 105; bar 106, whose close (106) is the first under the support of bar 81 (106.5), closes a
  // minute after `nowMs` (marked by hand).
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, 105, LEVEL_RECORDING));
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'levels', 'shown').click();
  await switchOf(page, 'levels', 'on').click();
  // The section is no wider than the panel, which was scrolled sideways by the click on a switch at its right edge (seen at step 5).
  expect(await detections(page).evaluate((e) => [e.scrollWidth <= e.clientWidth, e.parentElement!.scrollLeft])).toEqual([true, 0]);
  await expect(marks(page)).toHaveText(['Resistance Break']);
  // The levels known by bar 105, each 10 bars after its swing: the last two still standing, reaching bar 105.
  await expect(lines(page)).toHaveText(['Support 87.5', 'Resistance 108.5', 'Support 97.5', 'Resistance 117.5', 'Support 106.5', 'Resistance 115.5']);
  const at = (i: number) => String((nowMs - (105 - i + 1) * MINUTE) / 1000);
  await expect(lines(page).nth(4)).toHaveAttribute('data-to', at(105));

  await page.clock.fastForward(90_000);
  const hit = detections(page).getByTestId('announced-1');
  await expect(hit).toContainText('Support Break');
  await expect(marks(page)).toHaveText(['Resistance Break', 'Support Break']);
  await expect(lines(page).nth(4)).toHaveAttribute('data-to', at(106));
  await expect(lines(page).nth(5)).toHaveAttribute('data-to', at(106));
});

test('Show draws the trendlines; Auto announces a break at its third close beyond the line, marked at the first', async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // The trendline recording closed through bar 205: its closes at 204 and 205 are over the falling line through 135 and 159; the third,
  // at 206, closes a minute after `nowMs` (marked by hand).
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, 205, TRENDLINE_RECORDING));
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'trendlines', 'shown').click();
  await switchOf(page, 'trendlines', 'on').click();
  await expect(marks(page)).toHaveText(['Rising Trendline Break']);
  const at = (i: number) => String((nowMs - (205 - i + 1) * MINUTE) / 1000);
  await expect(lines(page)).toHaveText([
    'Rising Trendline 87.5 to 97.1667',
    'Rising Trendline 91.5 to 102.1667',
    'Rising Trendline 95.5 to 113.8333',
    'Falling Trendline 118.5 to 101.5',
    'Falling Trendline 110 to 92.5',
  ]);
  await expect(lines(page).nth(4)).toHaveAttribute('data-to', at(205));

  await page.clock.fastForward(90_000);
  await expect(detections(page).getByTestId('announced-1')).toContainText('Falling Trendline Break');
  await expect(marks(page)).toHaveText(['Rising Trendline Break', 'Falling Trendline Break']);
  await expect(marks(page).nth(1)).toHaveAttribute('data-time', at(204));
  await expect(lines(page).nth(4)).toHaveText('Falling Trendline 110 to 92.25');
  await expect(lines(page).nth(4)).toHaveAttribute('data-to', at(206));
});

test("Show draws the divergences pivot to pivot; Auto announces an RSI divergence 5 bars after the pivot it marks", async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // The divergence recording closed through bar 111: RSI's bullish divergence, a lower low at 107 (99.5 under 89's 101.5) with a higher
  // RSI low, is known at 112, which closes a minute after `nowMs`; MACD's, at 108, at 113 (marked by hand).
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, 111, DIVERGENCE_RECORDING));
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'rsiDivergence', 'shown').click();
  await switchOf(page, 'rsiDivergence', 'on').click();
  await switchOf(page, 'macdDivergence', 'shown').click();
  await expect(marks(page)).toHaveText(['RSI Bearish Divergence', 'MACD Bearish Divergence']);
  await expect(lines(page)).toHaveText(['RSI Bearish Divergence 126.5 to 128.5', 'MACD Bearish Divergence 126.5 to 128.5']);

  await page.clock.fastForward(90_000);
  await expect(detections(page).getByTestId('announced-1')).toContainText('RSI Bullish Divergence');
  await expect(marks(page)).toHaveText(['RSI Bearish Divergence', 'MACD Bearish Divergence', 'RSI Bullish Divergence']);
  const at = (i: number) => String((nowMs - (111 - i + 1) * MINUTE) / 1000);
  await expect(marks(page).nth(2)).toHaveAttribute('data-time', at(107));
  await expect(lines(page)).toHaveText(['RSI Bearish Divergence 126.5 to 128.5', 'RSI Bullish Divergence 101.5 to 99.5', 'MACD Bearish Divergence 126.5 to 128.5']);
  await expect(lines(page).nth(1)).toHaveAttribute('data-from', at(89));
});

test("Show marks the squeezes and their breaks; Auto announces a range breakout when its close over the box comes, the box drawn then", async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // The breakout recording closed through bar 258: the squeeze of 197 broken upward at 257; the close over the box (130 over 129.5, the
  // high of 258), at 259, closes a minute after `nowMs` (marked by hand).
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, recordingBars(nowMs, 258, BREAKOUT_RECORDING));
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'squeeze', 'shown').click();
  await switchOf(page, 'rangeBreakout', 'shown').click();
  await switchOf(page, 'rangeBreakout', 'on').click();
  await expect(marks(page)).toHaveText(['Squeeze', 'Squeeze Breakout']);
  await expect(lines(page)).toHaveCount(0);

  await page.clock.fastForward(90_000);
  await expect(detections(page).getByTestId('announced-1')).toContainText('Range Breakout');
  await expect(marks(page)).toHaveText(['Squeeze', 'Squeeze Breakout', 'Range Breakout']);
  const at = (i: number) => String((nowMs - (258 - i + 1) * MINUTE) / 1000);
  await expect(marks(page).nth(2)).toHaveAttribute('data-time', at(259));
  await expect(lines(page)).toHaveText(['Range Top 129.5', 'Range Bottom 124.5']);
  await expect(lines(page).nth(0)).toHaveAttribute('data-from', at(239));
  await expect(lines(page).nth(0)).toHaveAttribute('data-to', at(259));
});

test('Auto judges a bar closed only by a read asked 3 s after its end: the bar a read 1 s after brings, as it formed, is never announced', async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  // Bar 144 forms from `nowMs`, served as the bearish engulfing (marked by hand) while it forms.
  const bars = recordingBars(nowMs, 143);
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars);
  await openCoinAt1m(page, desk, nowMs);
  await switchOf(page, 'engulfing', 'on').click();
  await switchOf(page, 'doji', 'on').click();
  await expect.poll(() => desk.core.pageData.saved?.tabs?.[0]?.detectors).toEqual([{ kind: 'engulfing', on: true }, { kind: 'doji', on: true }]);
  await stripTab(page, 'Account').click();
  await desk.flush();

  // A second after the bar's end, the hidden tab's read brings it still as the engulfing: within the grace, it isn't judged.
  const candleReads = () => desk.core.perps.reads.filter((r) => r.kind === 'candles').length;
  const before = candleReads();
  await page.clock.pauseAt(nowMs + MINUTE + 1_000);
  await expect.poll(candleReads).toBe(before + 1);
  await desk.flush();

  // The bar as it closed: a doji. The next read, 30 s on, judges it: the doji is announced, the engulfing never was.
  const open = bars[144]!.price!.open;
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars.map((b, i) => (i === 144 ? { ...b, price: { open, high: open + 1000, low: open - 1000, close: open } } : b)));
  await page.clock.fastForward(30_000);
  await expect(detections(page).getByTestId('announced-1')).toContainText('Doji');
  await expect(detections(page).getByTestId('announced-2')).toHaveCount(0);
});
