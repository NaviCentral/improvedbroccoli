/**
 * The side panel's pop-out (decision 54's 167a; shell/side-panel.tsx, shell/window-link.ts), against the fake core, whose shim stands in
 * for main's side of it (`panel` in the desk's options; `desk.setPanelOut` says what main did): the main window's pop-out button asks main
 * to pop the panel out, and while it is out the main window keeps the tab's chart and a thin strip whose Dock button asks it back; the
 * pop-out, a second page of the same browser context with a fake core of its own (each window has its own data channel), draws the side
 * panel alone for the tab in view in the main window, perp or event, and follows the main window's workspace; a market picked in the
 * pop-out's Outcomes reaches the main window, which saves it, and the pop-out's own Dock button asks main to close it. Synthetic tickers
 * only; no sleeps (waiting assertions and polls).
 */
import { CANDLESTICK_RECORDING } from '@improvedbroccoli/detect';
import type { Locator, Page } from '@playwright/test';
import { eventView, FAKE_COIN_PERP, startFakeDesk, type FakeDesk } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, test } from './fixtures';

test.use({ deskOptions: { panel: { window: 'main' } } });

const EVENT = 'KXFAKEPOP-26DEC03';
const M_A = `${EVENT}-A`;
const M_B = `${EVENT}-B`;
const ALL_SECTIONS_PERP = ['book', 'alerts', 'account', 'favorites', 'detections'];
/** The pop-out's: no Alerts, which is the chart's (its drawings' hook), and the pop-out draws no chart. */
const POPOUT_SECTIONS_PERP = ['book', 'account', 'favorites', 'detections'];

const panel = (page: Page): Locator => page.getByTestId('side-panel');
/** The ids of the panel's sections, top to bottom (for `expect.poll`). */
const sectionIds = (page: Page) => () => panel(page).locator('section[data-section-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-section-id')));
const perpChart = (page: Page): Locator => page.locator('[data-tab-active] [data-testid="perp-chart"]');
const row = (page: Page, ticker: string): Locator => panel(page).getByTestId('tab-outcomes').locator(`[data-testid="event-row"][data-ticker="${ticker}"]`);

/** An event of two named outcomes (a grid), in a core's catalog and with its view: each window's core needs it for what its page shows. */
function setUpEvent(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: M_A, title: 'Fake pop alpha', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_B, title: 'Fake pop beta', eventTicker: EVENT });
  desk.core.events.set(
    EVENT,
    eventView(EVENT, [
      { ticker: M_A, label: 'Alpha', yesBid: 4700, yesAsk: 5100 },
      { ticker: M_B, label: 'Beta', yesBid: 2100, yesAsk: 2500 },
    ]),
  );
}

/** Loads the main window's page and opens the fake coin perp through the toolbar's search, as side-panel.e2e.ts does. */
async function openPerp(page: Page): Promise<void> {
  await page.goto('/');
  await openEvent(page, FAKE_COIN_PERP.replace(/^KX/, '').replace(/PERP$/, ''), FAKE_COIN_PERP);
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
}

/**
 * The pop-out's page: a second page in the main page's browser context (the BroadcastChannel between the two windows is the context's), with
 * a fake core of its own, set up by `setUp` before it loads. Its desk is closed when `body` ends.
 */
async function withPopOut(page: Page, setUp: (desk: FakeDesk) => void, body: (popOut: Page, desk: FakeDesk) => Promise<void>): Promise<void> {
  const popOut = await page.context().newPage();
  const desk = await startFakeDesk(popOut, { panel: { window: 'panel' } });
  try {
    setUp(desk);
    await popOut.goto('/');
    await body(popOut, desk);
  } finally {
    await desk.close();
  }
}

test("the pop-out button asks main to pop the panel out; while it is out the main window keeps the perp's chart and a strip that docks it back", async ({ page, desk }) => {
  await openPerp(page);
  await expect.poll(sectionIds(page)).toEqual(ALL_SECTIONS_PERP);
  const docked = (await perpChart(page).boundingBox())!.width;

  await page.getByTestId('side-panel-popout').click();
  await expect.poll(() => desk.bridgeCalls()).toEqual(['panel.open']);
  // Main opened the pop-out and tells the page so: no section draws here, and the chart takes the room.
  await desk.setPanelOut(true);
  await expect(page.getByTestId('side-panel-out')).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(perpChart(page)).toBeVisible();
  await expect.poll(async () => (await perpChart(page).boundingBox())!.width).toBeGreaterThan(docked);

  await page.getByTestId('side-panel-dock').click();
  await expect.poll(() => desk.bridgeCalls()).toEqual(['panel.open', 'panel.close']);
  await desk.setPanelOut(false);
  await expect(page.getByTestId('side-panel-out')).toHaveCount(0);
  await expect.poll(sectionIds(page)).toEqual(ALL_SECTIONS_PERP);
  await expect(panel(page).getByTestId('perp-book')).toBeVisible();
});

test("the pop-out draws the side panel alone for the main window's tab: the perp's Book and the page's sections, then an event's Outcomes", async ({ page, desk }) => {
  setUpEvent(desk);
  await openPerp(page);
  await desk.setPanelOut(true);
  await withPopOut(page, setUpEvent, async (popOut) => {
    await expect(popOut.getByTestId('page-shell')).toHaveAttribute('data-window', 'panel');
    await expect(panel(popOut).getByTestId('perp-book')).toBeVisible();
    await expect.poll(sectionIds(popOut)).toEqual(POPOUT_SECTIONS_PERP);
    await expect(popOut.getByTestId('page-toolbar')).toHaveCount(0);
    await expect(popOut.getByTestId('tab-strip')).toHaveCount(0);
    await expect(popOut.getByText('Waiting for the main window…')).toHaveCount(0);
    // The panel fills the window.
    expect(Math.round((await panel(popOut).boundingBox())!.width)).toBeGreaterThan(1000);

    await openEvent(page, EVENT, M_A);
    await expect(eventTab(page, EVENT)).toBeVisible();
    await expect(row(popOut, M_A)).toHaveAttribute('data-selected', '');
    await expect.poll(sectionIds(popOut)).toEqual(['outcomes', 'book', 'account', 'favorites', 'detections']);
    await expect(panel(popOut).getByTestId('perp-book')).toHaveCount(0);
  });
});

test("a market picked in the pop-out's Outcomes reaches the main window, which saves it; the pop-out's Dock button asks main to close it", async ({ page, desk }) => {
  setUpEvent(desk);
  await page.goto('/');
  await openEvent(page, EVENT, M_A);
  await expect(eventTab(page, EVENT)).toBeVisible();
  await desk.setPanelOut(true);
  await withPopOut(page, setUpEvent, async (popOut, popOutDesk) => {
    await expect(row(popOut, M_A)).toHaveAttribute('data-selected', '');
    await row(popOut, M_B).getByText('Beta', { exact: true }).click();
    await expect(row(popOut, M_B)).toHaveAttribute('data-selected', '');
    const selected = () => desk.core.pageData.saved?.tabs.find((t) => t.eventTicker === EVENT)?.selectedMarket;
    await expect.poll(selected).toBe(M_B);
    // The main window's chart follows the pick: it asks its own core for the market's candles.
    await expect.poll(() => desk.core.received.some((m) => m.type === 'candles' && (m as { ticker?: unknown }).ticker === M_B)).toBe(true);

    await panel(popOut).getByTestId('side-panel-dock').click();
    await expect.poll(() => popOutDesk.bridgeCalls()).toEqual(['panel.close']);
    expect(await desk.bridgeCalls()).toEqual([]);
  });
});

test("Open on a position in the pop-out's Account section opens it in the main window, which picks it as its own", async ({ page, desk }) => {
  setUpEvent(desk);
  await page.goto('/');
  await openEvent(page, 'Fake pop alpha', M_A);
  await expect(eventTab(page, EVENT)).toBeVisible();
  await desk.setPanelOut(true);
  await withPopOut(
    page,
    (popDesk) => {
      setUpEvent(popDesk);
      // The pop-out's Account section reads the account on its own channel.
      popDesk.core.account.setPerpPosition(FAKE_COIN_PERP, 5, 59_512_340);
    },
    async (popOut, popDesk) => {
      const perps = panel(popOut).getByTestId('panel-account').getByRole('table', { name: 'Perps', exact: true });
      await perps.getByRole('button', { name: `Open ${FAKE_COIN_PERP}` }).click();
      // The main window opened it: its tab is in view there, and the pop-out follows with the perp's Book.
      await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
      await expect(panel(popOut).getByTestId('perp-book')).toBeVisible();
      expect(await popDesk.bridgeCalls()).toEqual([]);
    },
  );
});

// Detections (decision 55): the main window's charts announce the hits, and it posts the list to the pop-out, which shows it; a hit
// clicked in the pop-out is asked of the main window, which brings its tab forward.
test("the pop-out lists the hits the main window's charts announce, and a click there brings the hit's tab forward in the main window", async ({ page, desk }) => {
  const MINUTE = 60_000;
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  const first = nowMs - 144 * MINUTE; // closed through bar 143; bar 144, a bearish engulfing marked by hand, closes a minute on
  desk.core.perps.setBars(
    FAKE_COIN_PERP,
    1,
    CANDLESTICK_RECORDING.bars.map((b, i) => ({
      startMs: first + i * MINUTE,
      endMs: first + (i + 1) * MINUTE,
      price: { open: b.open * 1000, high: b.high * 1000, low: b.low * 1000, close: b.close * 1000 },
      bid: null,
      ask: null,
      volume: b.volume,
    })),
  );
  await page.clock.install({ time: nowMs });
  await openPerp(page);
  await page.locator('[data-tab-active]').getByTestId('perp-interval-1m').click();
  await page.getByTestId('panel-detections').getByTestId('detector-engulfing-on').click();
  await page.getByTestId('tab-strip').getByRole('tab', { name: 'Account' }).click();

  await withPopOut(
    page,
    () => undefined,
    async (popOut) => {
      await expect(popOut.getByTestId('panel-detections')).toContainText('None yet.');
      await page.clock.fastForward(90_000);
      const hit = popOut.getByTestId('panel-detections').getByTestId('announced-1');
      await expect(hit).toContainText('Bearish Engulfing');
      await hit.click();
      await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
    },
  );
});
