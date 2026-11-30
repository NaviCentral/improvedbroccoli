/**
 * A series' panel and following a series (Kenning's decision 63; packages/ui/src/series/SeriesPanel.tsx, favorites/series-watch.ts, the search's series row), against the fake
 * core: a field holding a series' ticker shows the series first and Enter lists its open and upcoming events; a row opens its event on the busiest market; following
 * the series lists it under Favorites with how many of its events are open, and a new open event is a quiet alert and a mark; a row's star makes the event a favorite;
 * a failed read shows its words and "Try again" reads again. Synthetic tickers only; no sleeps.
 */
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import type { SeriesEventRow } from '@improvedbroccoli/protocol';
import { expect, openEvent, stripTab, tabPart, test, toolbarField } from './fixtures';

const SERIES = 'KXFAVS';
const OPEN_EV = 'KXFAVS-26NOV30';
const UPCOMING_EV = 'KXFAVS-26DEC05';
const NEW_EV = 'KXFAVS-26DEC12';

const seriesPanel = (page: Page) => page.getByTestId('series-panel');
const favoritesButton = (page: Page) => page.getByTestId('favorites-button');
const favoritesPanel = (page: Page) => page.getByTestId('favorites-panel');
const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });

/** Now, in Unix seconds, when the file is loaded. Every time below is set from it, never fixed: a fixed close goes by and the test fails on a later day. */
const NOW_S = Math.floor(Date.now() / 1000);
const DAY_S = 86_400;
/** `n` days from now (Unix seconds); negative for days before. */
const daysFromNow = (n: number): number => NOW_S + n * DAY_S;

/** A row as Kalshi lists it, with times far enough from now to be on another day: opened two days ago, closing in ten. */
function row(eventTicker: string, title: string, status: 'open' | 'upcoming', markets: number, busiestTicker: string | null): SeriesEventRow {
  return { eventTicker, title, subTitle: '', status, openTs: daysFromNow(-2), closeTs: daysFromNow(10), markets, busiestTicker };
}

/** The series, with an open event of two markets (the second the busier) and an upcoming one the catalog does not hold. */
function setUp(desk: FakeDesk): void {
  desk.core.series.set(SERIES, { title: 'Fake favorites series' });
  desk.core.addMarket({ ticker: `${OPEN_EV}-QUIET`, title: 'Series quiet', eventTicker: OPEN_EV, volume24h: 10 });
  desk.core.addMarket({ ticker: `${OPEN_EV}-BUSY`, title: 'Series busy', eventTicker: OPEN_EV, volume24h: 500 });
  desk.core.events.set(OPEN_EV, eventView(OPEN_EV, [{ ticker: `${OPEN_EV}-QUIET`, label: 'Quiet' }, { ticker: `${OPEN_EV}-BUSY`, label: 'Busy' }]));
  desk.core.seriesEvents.set(SERIES, [
    row(OPEN_EV, 'Fake series open event', 'open', 2, `${OPEN_EV}-BUSY`),
    row(UPCOMING_EV, 'Fake series upcoming event', 'upcoming', 1, null),
  ]);
}

/** Types the series' ticker (lower case, as typed) and shows the panel with Enter. */
async function showSeries(page: Page, series = SERIES): Promise<void> {
  const field = toolbarField(page);
  await field.click();
  await field.fill('');
  await field.pressSequentially(series.toLowerCase());
  const seriesRow = page.getByTestId('search-series-row');
  await expect(seriesRow).toBeVisible();
  await field.press('Enter');
  await expect(seriesPanel(page)).toBeVisible();
}

test('a series ticker in the search shows the series first; Enter lists its open and upcoming events, and a click opens one on its busiest market', async ({ page, desk }) => {
  setUp(desk);
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  const field = toolbarField(page);
  await field.click();
  await field.pressSequentially(SERIES.toLowerCase());

  const listbox = page.getByTestId('page-toolbar').getByRole('listbox', { name: 'Markets found' });
  const seriesRow = page.getByTestId('search-series-row');
  await expect(seriesRow).toBeVisible();
  await expect(seriesRow).toHaveAttribute('data-kind', 'series');
  await expect(listbox.getByRole('option').first()).toHaveAttribute('data-testid', 'search-series-row');
  await expect(page.getByTestId('page-toolbar')).toContainText("Enter shows the series' events");

  await field.press('Enter');
  await expect(seriesPanel(page)).toBeVisible();
  await expect(seriesPanel(page)).toContainText('Fake favorites series');
  const rows = seriesPanel(page).locator('[data-testid^="series-row-"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-testid', `series-row-${OPEN_EV}`);
  await expect(rows.nth(0)).toHaveAttribute('data-status', 'open');
  await expect(rows.nth(0)).toContainText('Fake series open event');
  await expect(rows.nth(0)).toContainText(/closes /);
  await expect(rows.nth(0)).toContainText('2 markets');
  await expect(rows.nth(1)).toHaveAttribute('data-testid', `series-row-${UPCOMING_EV}`);
  await expect(rows.nth(1)).toHaveAttribute('data-status', 'upcoming');
  await expect(rows.nth(1)).toContainText(/opens /);
  await expect(rows.nth(1)).toContainText('1 market');

  await seriesPanel(page).getByTestId(`series-open-${OPEN_EV}`).click();
  await expect(seriesPanel(page)).toBeHidden();
  await expect(stripTab(page, new RegExp(`^${OPEN_EV}`))).toHaveAttribute('aria-selected', 'true');
  const busy = tabPart(page, OPEN_EV, 'outcomes').locator(`[data-testid="event-row"][data-ticker="${OPEN_EV}-BUSY"]`);
  await expect(busy).toHaveAttribute('data-selected', '');
});

test('Follow the series lists it under Favorites with its open count; a new open event is a quiet alert and a mark; its name reopens the panel and ✕ unfollows it', async ({ page, desk }) => {
  setUp(desk);
  desk.core.seriesOpen.set(SERIES, [{ eventTicker: OPEN_EV, title: 'Fake series open event' }]);
  // The page's clock is Playwright's, so the minute between looks passes when the test says so.
  await page.clock.install({ time: new Date('2026-11-22T10:00:00Z') });
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  await showSeries(page);

  const follow = seriesPanel(page).getByTestId('series-follow');
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await follow.click();
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await seriesPanel(page).getByTestId('series-close').click();
  await expect(seriesPanel(page)).toBeHidden();

  // The first look has been made: one open event, so no alert and no mark.
  await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeVisible();
  await expect(favoritesPanel(page).getByTestId(`favorite-series-row-${SERIES}`)).toBeVisible();
  await expect(favoritesPanel(page).getByTestId(`favorite-series-count-${SERIES}`)).toHaveText('1 open');
  await page.keyboard.press('Escape');
  if (await favoritesPanel(page).isVisible()) await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeHidden();
  await expect(page.getByTestId('favorites-mark')).toHaveCount(0);

  desk.core.seriesOpen.set(SERIES, [
    { eventTicker: OPEN_EV, title: 'Fake series open event' },
    { eventTicker: NEW_EV, title: 'Fake series new event' },
  ]);
  await page.clock.runFor(61_000);
  await expect(page.getByTestId('favorites-mark')).toBeVisible();
  await alertsButton(page).click();
  await expect(page.getByRole('region', { name: 'Alert history' }).getByRole('listitem').first()).toContainText('Fake series new event is open, new in Fake favorites series');

  await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeVisible();
  await expect(page.getByTestId('favorites-mark')).toHaveCount(0);
  await expect(favoritesPanel(page).getByTestId(`favorite-series-count-${SERIES}`)).toHaveText('2 open');

  // The series' name reopens its panel, with the follow button pressed.
  await favoritesPanel(page).getByTestId(`favorite-series-open-${SERIES}`).click();
  await expect(seriesPanel(page)).toBeVisible();
  await expect(seriesPanel(page).getByTestId('series-follow')).toHaveAttribute('aria-pressed', 'true');
  await seriesPanel(page).getByTestId('series-close').click();
  await expect(seriesPanel(page)).toBeHidden();

  // The ✕ unfollows it.
  if (!(await favoritesPanel(page).isVisible())) await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeVisible();
  await favoritesPanel(page).getByTestId(`favorite-series-remove-${SERIES}`).click();
  await expect(favoritesPanel(page).getByTestId(`favorite-series-row-${SERIES}`)).toHaveCount(0);
});

test("a row's star makes the event a favorite, and Escape closes the panel", async ({ page, desk }) => {
  setUp(desk);
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  await showSeries(page);

  const star = seriesPanel(page).getByTestId(`series-star-${UPCOMING_EV}`);
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');

  await page.keyboard.press('Escape');
  await expect(seriesPanel(page)).toBeHidden();

  await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeVisible();
  await expect(favoritesPanel(page).getByTestId(`favorite-row-${UPCOMING_EV}`)).toBeVisible();
  await expect.poll(() => desk.core.pageData.saved?.favorites?.map((f) => f.eventTicker)).toEqual([UPCOMING_EV]);
});

test('a failed read shows the error, and Try again reads the series again and lists its events', async ({ page, desk }) => {
  setUp(desk);
  // The dev page runs React's StrictMode, which reads twice on opening (the first read's reply is dropped), so a failure that is given once would be
  // used up by the dropped read. The failure is held until the test lets it go.
  let failing = true;
  Object.defineProperty(desk.core, 'failSeriesEventsNext', {
    configurable: true,
    get: () => (failing ? 'Kalshi did not answer' : null),
    set: () => undefined,
  });
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  await showSeries(page);

  await expect(seriesPanel(page).getByTestId('series-note').first()).toContainText('Kalshi did not answer');
  await expect(seriesPanel(page).locator('[data-testid^="series-row-"]')).toHaveCount(0);
  failing = false;
  await seriesPanel(page).getByTestId('series-retry').click();
  await expect(seriesPanel(page).locator('[data-testid^="series-row-"]')).toHaveCount(2);
  await expect(seriesPanel(page).getByTestId(`series-row-${OPEN_EV}`)).toBeVisible();
  await expect(seriesPanel(page).getByTestId('series-retry')).toHaveCount(0);
});

// ---- sorting (Kenning's decision 63, point 5) ---------------------------------------------------------------------------------------------------------------------------

/** The test ids of the rows under `list` whose ids start with `prefix`, in the order shown. */
const rowIds = (list: Locator, prefix: string) => list.locator(`[data-testid^="${prefix}"]`).evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));

test('the favorites sort as added, by name, by close and by contracts held, and the choice is kept after a reload', async ({ page, desk }) => {
  // Three events, starred in this order. Added (newest first): C, B, A. Name: C (Alpha), A (Mike), B (Zulu). Closes: B, A, C. Held (A has 3 contracts), then by close: A, B, C.
  const A = 'KXSRTA-26NOV30';
  const B = 'KXSRTB-26NOV30';
  const C = 'KXSRTC-26NOV30';
  const titles: Record<string, string> = { [A]: 'Mike sort event', [B]: 'Zulu sort event', [C]: 'Alpha sort event' };
  // Each event closes at its own time, as the catalog's look reads it, days from now (B first, then A, then C) so none has closed by the day the test runs.
  const closes: Record<string, number> = { [A]: daysFromNow(4), [B]: daysFromNow(3), [C]: daysFromNow(5) };
  for (const ev of [A, B, C]) {
    desk.core.addMarket({ ticker: `${ev}-A`, title: `${titles[ev]} market`, eventTicker: ev, eventTitle: titles[ev], closeTs: closes[ev]! });
    desk.core.events.set(ev, eventView(ev, [{ ticker: `${ev}-A`, label: 'A' }], { title: titles[ev] })); // the title the tab's star keeps
  }
  desk.core.trading.setPosition(`${A}-A`, 300);
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  for (const [i, ev] of [A, B, C].entries()) {
    await openEvent(page, ev.split('-')[0]!, undefined, i === 0 ? {} : { override: true });
    await expect(stripTab(page, new RegExp(`^${ev}`))).toHaveAttribute('aria-selected', 'true');
    const star = tabPart(page, ev, 'header').getByTestId('tab-star');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
  }

  await favoritesButton(page).click();
  const panel = favoritesPanel(page);
  await expect(panel).toBeVisible();
  for (const ev of [A, B, C]) await expect(panel.getByTestId(`favorite-closes-${ev}`)).toContainText(/^closes /);
  await expect(panel.getByTestId(`favorite-held-${A}`)).toHaveText('YES 3');
  await expect(panel.getByTestId(`favorite-held-${B}`)).toHaveCount(0);
  const order = () => rowIds(panel, 'favorite-row-');
  const ids = (evs: string[]) => evs.map((e) => `favorite-row-${e}`);
  const sortButton = (name: string) => panel.getByTestId(`favorites-sort-${name}`);

  await expect(sortButton('added')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(order).toEqual(ids([C, B, A]));

  await sortButton('closes').click();
  await expect(sortButton('closes')).toHaveAttribute('aria-pressed', 'true');
  await expect(sortButton('added')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(order).toEqual(ids([B, A, C]));

  await sortButton('name').click();
  await expect.poll(order).toEqual(ids([C, A, B]));

  await sortButton('held').click();
  await expect.poll(order).toEqual(ids([A, B, C]));
  await expect.poll(() => desk.core.pageData.saved?.favoritesSort).toBe('held');

  await page.reload();
  await expect(toolbarField(page)).toBeEnabled();
  await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeVisible();
  await expect(sortButton('held')).toHaveAttribute('aria-pressed', 'true');
  await expect(favoritesPanel(page).getByTestId(`favorite-held-${A}`)).toHaveText('YES 3');
  await expect.poll(order).toEqual(ids([A, B, C]));
});

test("the series panel sorts as Kalshi lists, by name, by close and by contracts held, and Kalshi's order comes back", async ({ page, desk }) => {
  // Kalshi's order: Q1 (Mango), Q2 (Apple), Q3 (Zebra). Name: Q2, Q1, Q3. Closes: Q2, Q3, Q1. Held (Q3 has 2 contracts), then by close: Q3, Q2, Q1.
  const S = 'KXSRTS';
  const Q1 = `${S}-26DEC01`;
  const Q2 = `${S}-26DEC02`;
  const Q3 = `${S}-26DEC03`;
  desk.core.series.set(S, { title: 'Fake sort series' });
  desk.core.addMarket({ ticker: `${Q3}-A`, title: 'Series sort held', eventTicker: Q3 });
  desk.core.trading.setPosition(`${Q3}-A`, 200);
  desk.core.seriesEvents.set(S, [
    { ...row(Q1, 'Mango event', 'open', 1, null), closeTs: daysFromNow(5) },
    { ...row(Q2, 'Apple event', 'open', 1, null), closeTs: daysFromNow(3) },
    { ...row(Q3, 'Zebra event', 'open', 1, `${Q3}-A`), closeTs: daysFromNow(4) },
  ]);
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  await showSeries(page, S);

  const panel = seriesPanel(page);
  const order = () => rowIds(panel, 'series-row-');
  const ids = (evs: string[]) => evs.map((e) => `series-row-${e}`);
  const sortButton = (name: string) => panel.getByTestId(`series-sort-${name}`);

  await expect(sortButton('kalshi')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(order).toEqual(ids([Q1, Q2, Q3]));
  await sortButton('name').click();
  await expect(sortButton('name')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(order).toEqual(ids([Q2, Q1, Q3]));
  await sortButton('closes').click();
  await expect.poll(order).toEqual(ids([Q2, Q3, Q1]));
  await sortButton('held').click();
  await expect(panel.getByTestId(`series-held-${Q3}`)).toHaveText('YES 2');
  await expect(panel.getByTestId(`series-held-${Q1}`)).toHaveCount(0);
  await expect.poll(order).toEqual(ids([Q3, Q2, Q1]));
  await sortButton('kalshi').click();
  await expect(sortButton('kalshi')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(order).toEqual(ids([Q1, Q2, Q3]));
});

// ---- showing the events, the series or both (Kenning's decision 63, point 6) ---------------------------------------------------------------------------------------------

test('the favorites list the events first; the Show chips hide a group, never the last one shown, and the choice is kept after a reload', async ({ page, desk }) => {
  setUp(desk);
  desk.core.seriesOpen.set(SERIES, [{ eventTicker: OPEN_EV, title: 'Fake series open event' }]);
  await page.goto('/');
  await expect(toolbarField(page)).toBeEnabled();
  await showSeries(page);
  // One followed series and one starred event.
  await seriesPanel(page).getByTestId('series-follow').click();
  await expect(seriesPanel(page).getByTestId('series-follow')).toHaveAttribute('aria-pressed', 'true');
  const star = seriesPanel(page).getByTestId(`series-star-${UPCOMING_EV}`);
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await seriesPanel(page).getByTestId('series-close').click();
  await expect(seriesPanel(page)).toBeHidden();

  await favoritesButton(page).click();
  const panel = favoritesPanel(page);
  await expect(panel).toBeVisible();
  const eventRow = panel.getByTestId(`favorite-row-${UPCOMING_EV}`);
  const seriesRow = panel.getByTestId(`favorite-series-row-${SERIES}`);
  const chip = (g: 'series' | 'events') => panel.getByTestId(`favorites-show-${g}`);
  await expect(eventRow).toBeVisible();
  await expect(seriesRow).toBeVisible();
  // The events come first.
  const y = async (l: Locator) => (await l.boundingBox())!.y;
  expect(await y(eventRow)).toBeLessThan(await y(seriesRow));
  await expect(panel.getByTestId('favorites-show')).toBeVisible();
  await expect(chip('series')).toHaveAttribute('aria-pressed', 'true');
  await expect(chip('events')).toHaveAttribute('aria-pressed', 'true');

  // Events off: only the series.
  await chip('events').click();
  await expect(eventRow).toHaveCount(0);
  await expect(seriesRow).toBeVisible();
  await expect(chip('series')).toHaveAttribute('aria-pressed', 'true');
  await expect(chip('events')).toHaveAttribute('aria-pressed', 'false');

  // The last group shown can't be turned off: its chip says so, and a click (forced past aria-disabled) changes nothing.
  await expect(chip('series')).toHaveAttribute('aria-disabled', 'true');
  await chip('series').click({ force: true });
  await expect(seriesRow).toBeVisible();
  await expect(chip('series')).toHaveAttribute('aria-pressed', 'true');
  await expect(chip('events')).toHaveAttribute('aria-pressed', 'false');

  // Events on: both again.
  await chip('events').click();
  await expect(eventRow).toBeVisible();
  await expect(seriesRow).toBeVisible();
  await expect(chip('events')).toHaveAttribute('aria-pressed', 'true');

  // Series off, then a reload: only the events, and Series still off.
  await chip('series').click();
  await expect(seriesRow).toHaveCount(0);
  await expect(eventRow).toBeVisible();
  await expect.poll(() => desk.core.pageData.saved?.favoritesOnly).toBe('events');
  await page.reload();
  await expect(toolbarField(page)).toBeEnabled();
  await favoritesButton(page).click();
  await expect(favoritesPanel(page)).toBeVisible();
  await expect(favoritesPanel(page).getByTestId(`favorite-row-${UPCOMING_EV}`)).toBeVisible();
  await expect(favoritesPanel(page).getByTestId(`favorite-series-row-${SERIES}`)).toHaveCount(0);
  await expect(chip('series')).toHaveAttribute('aria-pressed', 'false');
  await expect(chip('events')).toHaveAttribute('aria-pressed', 'true');
});
