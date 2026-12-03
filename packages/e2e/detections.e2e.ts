/**
 * The tab's detectors (decision 55; docs/plan.md, "The detection phase, in detail", step 3), against the fake core: the hand-marked
 * candlestick recording (`@improvedbroccoli/detect`'s) served as the toy coin perp's 1-minute bars, on the page's clock.
 *
 * - **Manual (Show):** every hit of the detector in the chart's bars is marked; switching Auto on announces nothing from that history.
 * - **Automatic (Auto):** with the tab hidden, the bars go on being read, and a pattern is announced when its bar closes: in the
 *   Detections section's list and as a quiet alert; a click on it brings the tab forward with the hit marked.
 *
 * The marks are on the canvas: what is asserted is the chart's list of them in words (`chart-marks`, for screen readers). Synthetic data
 * only; no sleeps (the page's clock is Playwright's).
 */
import { CANDLESTICK_RECORDING } from '@improvedbroccoli/detect';
import type { PerpBar } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { FAKE_COIN_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, stripTab, test } from './fixtures';

const MINUTE = 60_000;

/**
 * The recording as the toy coin perp's 1-minute bars, its bar `closedThrough` ending at `nowMs` (later bars start at `nowMs` and after):
 * the coin's contract is a thousandth of one, so a price of 190.5 in the recording is 190,500 micro-dollars.
 */
function recordingBars(nowMs: number, closedThrough: number): PerpBar[] {
  const first = nowMs - (closedThrough + 1) * MINUTE;
  return CANDLESTICK_RECORDING.bars.map((b, i) => ({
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
const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });

/** Loads the page on the clock at `nowMs`, opens the coin perp and shows its 1-minute bars. */
async function openCoinAt1m(page: Page, desk: FakeDesk, nowMs: number): Promise<void> {
  await page.clock.install({ time: nowMs });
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
