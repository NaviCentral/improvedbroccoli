// The small perps ticket in the perp tab (decision 46's 99a and 100a: takes only until step 6; packages/ui/src/perp/PerpsTicket.tsx), against
// the fake core (packages/fake-core/src/fake-perps-ticket.ts): every field starts empty and Take is disabled until the form makes an intent;
// a take sends exactly the five fields in the protocol's units and shows its result and the position; a stop on the wrong side keeps Take
// disabled and says why; Close sends one close and the position goes; each `perps-alert` push raises an interrupting alert; a refusal says
// "Not sent: <reason>". `KXETHPERP` is one of the real core's two perps markets, added to the fake's perps for the search and the tab.
// Synthetic numbers only; no sleeps (waiting assertions and polls).
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { FAKE_COIN_PERP } from '@improvedbroccoli/fake-core';
import type { PerpsAlertKind, UiToCore } from '@improvedbroccoli/protocol';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, test } from './fixtures';

const ETH = 'KXETHPERP';

const perpTab = (page: Page): Locator => page.locator('[data-tab-active] [data-testid="perp-tab"]');
const ticketOf = (page: Page): Locator => perpTab(page).getByRole('region', { name: 'Perps ticket' });
const quantity = (t: Locator) => t.getByRole('textbox', { name: 'Quantity (contracts)' });
const limit = (t: Locator) => t.getByRole('textbox', { name: 'Limit price ($)' });
const stop = (t: Locator) => t.getByRole('textbox', { name: 'Stop-loss price ($)' });
const takeButton = (t: Locator) => t.getByRole('button', { name: 'Take', exact: true });
const closeButton = (t: Locator) => t.getByRole('button', { name: 'Close', exact: true });
const result = (t: Locator) => t.getByTestId('perps-result');
const positions = (t: Locator) => t.getByTestId('perps-positions');
const sentOf = <T extends UiToCore['type']>(desk: FakeDesk, type: T) => desk.core.received.filter((m): m is Extract<UiToCore, { type: T }> => m.type === type);

const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });
const historyList = (page: Page) => page.getByRole('region', { name: 'Alert history' }).getByRole('listitem');

/** Opens a perp's tab through the toolbar's search and waits for its ticket's first positions read. `KXETHPERP` is added to the fake's perps first. */
async function openTicket(page: Page, desk: FakeDesk, ticker = ETH): Promise<Locator> {
  if (ticker === ETH) desk.core.perps.setMarket(ETH, { title: '0.01 ETH' });
  await page.goto('/');
  await desk.flush();
  await openEvent(page, ticker.replace(/^KX/, '').replace(/PERP$/, ''), ticker);
  await expect(page.getByTestId(`tab-perp-${ticker}`)).toHaveAttribute('aria-selected', 'true');
  const t = ticketOf(page);
  await expect(t).toBeVisible();
  await expect(positions(t)).not.toContainText('Reading the position…');
  return t;
}

/** Types a whole form: the side's chip, then the three fields. */
async function fillForm(t: Locator, side: 'Long' | 'Short', qty: string, price: string, stopPrice: string): Promise<void> {
  await t.getByRole('button', { name: side, exact: true }).click();
  await expect(t.getByRole('button', { name: side, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await quantity(t).fill(qty);
  await limit(t).fill(price);
  await stop(t).fill(stopPrice);
}

test('the ticket starts empty with Take disabled; a long take sends the five fields in the protocol units, shows Placed and the position, and Close flattens it', async ({ page, desk }) => {
  const t = await openTicket(page, desk);
  await expect(t.getByRole('button', { name: 'Long', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(t.getByRole('button', { name: 'Short', exact: true })).toHaveAttribute('aria-pressed', 'false');
  for (const field of [quantity(t), limit(t), stop(t)]) await expect(field).toHaveValue('');
  await expect(takeButton(t)).toBeDisabled();
  await expect(result(t)).toHaveText('');
  await expect(positions(t)).toContainText('No position');
  await expect(closeButton(t)).toBeDisabled();

  await fillForm(t, 'Long', '1', '1.70', '1.60');
  await expect(takeButton(t)).toBeEnabled();
  await expect(t.getByRole('list', { name: "What's wrong" })).toHaveCount(0);

  await takeButton(t).click();
  await expect(result(t)).toHaveText('Placed: 1 filled, 0 resting');
  expect(sentOf(desk, 'ticket-perps-take').map((m) => m.intent)).toEqual([{ ticker: ETH, side: 'bid', count: 100, price: 1_700_000, stopLossPrice: 1_600_000 }]);
  await expect(positions(t).getByText(/contracts, /)).toHaveCount(1);
  await expect(positions(t)).toContainText('+1 contracts, cross');
  expect(desk.core.perpsTicket.position(ETH)).toBe(100);

  await expect(closeButton(t)).toBeEnabled();
  await closeButton(t).click();
  await expect(result(t)).toHaveText("Closed: improvedbroccoli's position is flat");
  expect(sentOf(desk, 'ticket-perps-close').map((m) => m.ticker)).toEqual([ETH]);
  await expect(positions(t)).toContainText('No position');
  await expect(positions(t).getByText(/contracts, /)).toHaveCount(0);
  await expect(closeButton(t)).toBeDisabled();
  expect(sentOf(desk, 'ticket-perps-take')).toHaveLength(1);
});

test("a short's stop below its limit keeps Take disabled and says why; moving it above enables Take", async ({ page, desk }) => {
  const t = await openTicket(page, desk);
  await fillForm(t, 'Short', '1', '1.70', '1.60');
  await expect(takeButton(t)).toBeDisabled();
  await expect(t.getByRole('list', { name: "What's wrong" })).toContainText("Stop-loss: a short's stop must be above its limit price.");
  await stop(t).fill('1.80');
  await expect(takeButton(t)).toBeEnabled();
  await expect(t.getByRole('list', { name: "What's wrong" })).toHaveCount(0);
  expect(sentOf(desk, 'ticket-perps-take')).toHaveLength(0);
});

test('each perps-alert push raises an interrupting alert with its words', async ({ page, desk }) => {
  await openTicket(page, desk);
  await expect(alertsButton(page)).toHaveText('alerts 0');
  const words: Record<PerpsAlertKind, string> = {
    'outside-subaccount': "A perps position of improvedbroccoli's is outside its subaccount: improvedbroccoli is closing it",
    'close-not-filling': "A close isn't filling: improvedbroccoli keeps trying",
  };
  desk.core.perpsTicket.alert('outside-subaccount');
  await desk.flush();
  await expect(alertsButton(page)).toHaveText('alerts 1');
  desk.core.perpsTicket.alert('close-not-filling');
  await desk.flush();
  await expect(alertsButton(page)).toHaveText('alerts 2');
  await alertsButton(page).click();
  await expect(historyList(page)).toHaveCount(2);
  // Newest first, each marked "!" (interrupting).
  await expect(historyList(page).nth(0)).toContainText(words['close-not-filling']);
  await expect(historyList(page).nth(1)).toContainText(words['outside-subaccount']);
  for (const i of [0, 1]) await expect(historyList(page).nth(i).getByText('!', { exact: true })).toBeVisible();
});

test('a refused take shows "Not sent: <reason>" and leaves the position; a perp that is no perps market is refused not-a-perps-market', async ({ page, desk }) => {
  const t = await openTicket(page, desk);
  desk.core.perpsTicket.nextTake = { kind: 'refused', reason: 'daily-cap' };
  await fillForm(t, 'Long', '1', '1.70', '1.60');
  await takeButton(t).click();
  await expect(result(t)).toHaveText('Not sent: daily-cap');
  await expect(positions(t)).toContainText('No position');
  expect(desk.core.perpsTicket.position(ETH)).toBe(0);

  // The fake's invented perp is no perps market of the real core's: its read and its take are refused, as the real core refuses them.
  const toy = await openTicket(page, desk, FAKE_COIN_PERP);
  await expect(positions(toy)).toContainText("Couldn't read the position: not-a-perps-market");
  await fillForm(toy, 'Long', '1', '1.70', '1.60');
  await takeButton(toy).click();
  await expect(result(toy)).toHaveText('Not sent: not-a-perps-market');
  expect(sentOf(desk, 'ticket-perps-take').map((m) => m.intent.ticker)).toEqual([ETH, FAKE_COIN_PERP]);
});
