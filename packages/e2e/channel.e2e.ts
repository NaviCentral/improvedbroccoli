/**
 * What a lost or silent channel does to the page (docs/positions.md, "The account-wide orders and positions panel"; KaDesk's decision 62):
 * a core that goes silent, a new port (the core restarted), the core's state, and a core that refuses the account subscription.
 * The page's own words and roles; the page's timers run on Playwright's clock where a test needs 30 s of silence.
 * page.clock moves only the page's timers: the fake core's 10 s account poll and 300 ms refresh run on Node's real clock,
 * so `fastForward` never triggers a core poll.
 */
import type { Page } from '@playwright/test';
import type { UiToCore } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { expect, test } from './fixtures';

const TICKER = 'KXCHANNEL-26NOV21-T1';
// The panel's words (account-model.ts, AccountPanel.tsx): the apostrophe is the typographic one.
const NOT_AVAILABLE = 'the account’s state is not available';
const ACCOUNT_SILENCE_MS = 30_000;
const ACCOUNT_RETRY_MS = 5_000;
/** The panel's lists and figures, greyed while the account's state is not available (AccountPanel.tsx). */
const GREYED = '0.45';

type AccountSubscribe = Extract<UiToCore, { type: 'account-subscribe' }>;

// The dev server's page runs in React's StrictMode, which mounts the panel twice (subscribe, unsubscribe, subscribe): the tests count the
// subscriptions sent after the page has loaded, and name the live one (the last) by its id.

/** The account subscriptions the page sent so far, in order. */
const subscribes = (desk: FakeDesk): AccountSubscribe[] => desk.core.received.filter((m): m is AccountSubscribe => m.type === 'account-subscribe');

/** A market, and a 1-contract YES buy at 42¢ resting in it, placed on Kalshi's site before the page loads: an order for the panel to list. */
function seedOrder(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: TICKER });
  desk.core.account.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 4200, count: 100, state: 'resting' });
}

const account = (page: Page) => page.getByRole('region', { name: 'Account: orders and positions' });
/** The seeded order's row under "Orders placed elsewhere". */
const elsewhereRow = (page: Page) => account(page).getByRole('list', { name: /^Orders placed elsewhere/ }).getByRole('listitem').filter({ hasText: 'Buy YES 42¢ × 1' });
const figures = (page: Page) => account(page).getByTestId('balance');

test('a core that goes silent: after 30 s the account panel greys, its last view stays, and the page asks again on a new id', async ({ page, desk }) => {
  // The clock is installed before the page loads, so the page's own timers (the watchdog) run on it.
  await page.clock.install();
  seedOrder(desk);
  await page.goto('/');
  await desk.flush();

  await expect(account(page).getByText(/^As of /)).toBeVisible();
  await expect(elsewhereRow(page)).toBeVisible();
  await expect(figures(page)).toHaveCSS('opacity', '1');
  await expect(account(page).getByText(NOT_AVAILABLE)).toHaveCount(0);
  const loaded = subscribes(desk);
  const live = loaded.at(-1);

  // The core stops answering (it still records what it is sent), and 30 s pass.
  desk.core.silent = true;
  await page.clock.fastForward(ACCOUNT_SILENCE_MS + 1_000);
  await desk.flush();

  await expect(account(page).getByText(NOT_AVAILABLE)).toBeVisible();
  // The last view stays on screen, greyed.
  await expect(elsewhereRow(page)).toBeVisible();
  await expect(figures(page)).toHaveCSS('opacity', GREYED);
  await expect(account(page).getByText(/^As of /)).toBeVisible();

  // The watchdog stopped the silent subscription and asked again on a new id.
  const asked = subscribes(desk);
  expect(asked).toHaveLength(loaded.length + 1);
  expect(asked.at(-1)?.id).not.toBe(live?.id);
  expect(desk.core.received.filter((m) => m.type === 'account-unsubscribe' && m.id === live?.id)).toHaveLength(1);
});

test('a silent core that answers again: the panel is back, no longer greyed', async ({ page, desk }) => {
  await page.clock.install();
  seedOrder(desk);
  await page.goto('/');
  await desk.flush();
  await expect(elsewhereRow(page)).toBeVisible();
  await expect(figures(page)).toHaveCSS('opacity', '1');
  const loaded = subscribes(desk).length;

  desk.core.silent = true;
  await page.clock.fastForward(ACCOUNT_SILENCE_MS + 1_000);
  await desk.flush();
  await expect(account(page).getByText(NOT_AVAILABLE)).toBeVisible();
  await expect(figures(page)).toHaveCSS('opacity', GREYED);

  // The core is back: the next 30 s of the page's watching ask again, and the new subscription's first view comes at once.
  desk.core.silent = false;
  await page.clock.fastForward(ACCOUNT_SILENCE_MS + 1_000);
  await desk.flush();

  await expect(account(page).getByText(NOT_AVAILABLE)).toHaveCount(0);
  await expect(elsewhereRow(page)).toBeVisible();
  await expect(figures(page)).toHaveCSS('opacity', '1');
  expect(subscribes(desk)).toHaveLength(loaded + 2);
});

// A change the core makes is pushed at once, so what it pushes while silent is dropped, deterministically.
test.describe('a new port', () => {
  test('a new port (the core restarted): the page subscribes to the account again and the panel recovers with what the core now holds', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await expect(account(page).getByText(/^As of /)).toBeVisible();
    await expect(account(page).getByText('None placed elsewhere.')).toBeVisible();
    const before = subscribes(desk);
    const settingsLoads = (): number => desk.core.received.filter((m) => m.type === 'settings-load').length;
    const loadsBefore = settingsLoads();

    // An order is placed on Kalshi's site while the channel is dark: the core pushes the new view at once, and it is dropped.
    desk.core.silent = true;
    desk.core.addMarket({ ticker: TICKER });
    desk.core.account.addElsewhere({ ticker: TICKER, side: 'yes', action: 'buy', price: 3300, count: 200, state: 'resting' });
    desk.core.silent = false;
    await desk.flush();
    // The drop really happened: the panel does not list the order.
    await expect(account(page).getByText('None placed elsewhere.')).toBeVisible();
    await expect(account(page).getByRole('list', { name: /^Orders placed elsewhere/ })).toHaveCount(0);

    // The core comes back on a new port.
    await desk.connect();
    await desk.flush();

    // The page asked the new port again: its settings twice (the data port's own `settings-load`, its check that the channel works, and the
    // settings store's reload for the new core, held until it answered) and the same wanted account subscription, under the same id.
    expect(settingsLoads()).toBe(loadsBefore + 2);
    const after = subscribes(desk);
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)?.id).toBe(before.at(-1)?.id);

    // The new port's first view holds the order placed elsewhere.
    await expect(account(page).getByText(NOT_AVAILABLE)).toHaveCount(0);
    await expect(account(page).getByRole('list', { name: /^Orders placed elsewhere/ }).getByText(`${TICKER}`)).toBeVisible();
    await expect(account(page).getByText('None placed elsewhere.')).toHaveCount(0);
    await expect(page.getByText('Connected: the core answered')).toBeVisible();
  });
});

test("the core's state 'restarting': the data channel row says it is waiting for the core", async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();
  await expect(page.getByText('Connected: the core answered')).toBeVisible();

  await desk.setCoreState('restarting');

  // The row is the label's next sibling: "Data channel" then its words.
  const row = page.getByText('Data channel', { exact: true }).locator('xpath=..');
  await expect(row).toContainText('Waiting for the core');
  await expect(row).not.toContainText('Connected');
  await expect(page.getByText('Restarting after a crash')).toBeVisible();

  // The core is ready again: the channel's own answer counts once more.
  await desk.setCoreState('ready');
  await expect(row).toContainText('Connected: the core answered');
});

test('a core that refuses the account subscription: the panel says the account’s state is not available, and shows no view', async ({ page, desk }) => {
  desk.core.account.refuse = 'the account view is not available';
  await page.goto('/');
  await desk.flush();

  await expect(account(page).getByText(NOT_AVAILABLE)).toBeVisible();
  // No view was ever heard: no "As of", no lists, and not the reading words either.
  await expect(account(page).getByText(/^As of /)).toHaveCount(0);
  await expect(account(page).getByText('Reading the account…')).toHaveCount(0);
  await expect(account(page).getByText('None placed elsewhere.')).toHaveCount(0);
  expect(subscribes(desk).length).toBeGreaterThanOrEqual(1);
  // The rest of the page is not affected.
  await expect(page.getByText('Connected: the core answered')).toBeVisible();
});

test('a refused account subscription is asked again after 5 s, on a new id, and the panel shows the view once the core serves it', async ({ page, desk }) => {
  await page.clock.install();
  desk.core.account.refuse = 'the account view is not available';
  await page.goto('/');
  await desk.flush();
  await expect(account(page).getByText(NOT_AVAILABLE)).toBeVisible();
  const loaded = subscribes(desk);

  desk.core.account.refuse = null;
  await page.clock.fastForward(ACCOUNT_RETRY_MS + 500);
  await desk.flush();

  const asked = subscribes(desk);
  expect(asked).toHaveLength(loaded.length + 1);
  expect(asked.at(-1)?.id).not.toBe(loaded.at(-1)?.id);
  await expect(account(page).getByText(/^As of /)).toBeVisible();
  await expect(account(page).getByText(NOT_AVAILABLE)).toHaveCount(0);
});
