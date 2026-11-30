import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { expect, openEvent, stripTab, test } from './fixtures';
import { addSingleMarketEvent, ticketOf } from './trade-setup';

// A hidden tab's ticket asks the core for nothing (docs/screen.md rule 5; TicketPanel's `active`): no state subscription, no preview (the resting one
// or the take's), and it asks again when the tab is shown. Against the fake core, with two event tabs.

/** What the page has asked the core for about one market so far: state subscriptions, resting previews and take previews. */
function asked(desk: FakeDesk, ticker: string): { subscribe: number; preview: number; takePreview: number } {
  const r = desk.core.received;
  return {
    subscribe: r.filter((m) => m.type === 'ticket-subscribe' && m.ticker === ticker).length,
    preview: r.filter((m) => m.type === 'ticket-preview' && m.take !== true && m.intent.ticker === ticker).length,
    takePreview: r.filter((m) => m.type === 'ticket-preview' && m.take === true && m.intent.ticker === ticker).length,
  };
}

test('a hidden tab’s ticket sends no ticket-subscribe, no ticket-preview and no take preview, and asks again when the tab is shown', async ({ page, desk }) => {
  const a = 'KXFAKEA-26NOV22-T50';
  const b = 'KXFAKEB-26NOV22-T50';
  const eventA = addSingleMarketEvent(desk, a, { yesBid: 4200, yesAsk: 4600, last: 4400 });
  const eventB = addSingleMarketEvent(desk, b, { yesBid: 3000, yesAsk: 3400, last: 3200 });
  await page.goto('/');
  await openEvent(page, a);
  const ticketA = ticketOf(page, eventA);
  await expect(ticketA.getByRole('group', { name: 'Market position and orders' }).getByText('Position: flat')).toBeVisible();
  await expect(ticketA.getByRole('button', { name: /^Take: / })).toBeEnabled();
  // The shown tab asks: its state, its resting preview and its take preview.
  await desk.flush();
  const shown = asked(desk, a);
  expect(shown.subscribe).toBeGreaterThan(0);
  expect(shown.preview).toBeGreaterThan(0);
  expect(shown.takePreview).toBeGreaterThan(0);

  // A second tab in front: the first is hidden.
  await openEvent(page, b, undefined, { override: true });
  await expect(stripTab(page, eventB)).toBeVisible();
  const ticketB = ticketOf(page, eventB);
  await expect(ticketB.getByRole('group', { name: 'Market position and orders' }).getByText('Position: flat')).toBeVisible();
  await expect(ticketB.getByRole('button', { name: /^Take: / })).toBeEnabled();

  // Whatever was in flight at the switch has landed; from here the hidden tab asks for nothing, over a time long enough for several ticks and previews.
  await page.waitForTimeout(500);
  await desk.flush();
  const hiddenAt = asked(desk, a);
  await page.waitForTimeout(2500);
  await desk.flush();
  expect(asked(desk, a)).toEqual(hiddenAt);
  // The shown tab keeps its own asking going (the hidden one's silence is not a quiet page).
  expect(asked(desk, b).subscribe).toBeGreaterThan(0);
  expect(asked(desk, b).preview).toBeGreaterThan(0);
  expect(asked(desk, b).takePreview).toBeGreaterThan(0);

  // Shown again: it subscribes again, and asks for both previews again.
  await stripTab(page, eventA).click();
  await expect(ticketA.getByRole('group', { name: 'Market position and orders' }).getByText('Position: flat')).toBeVisible();
  await expect(ticketA.getByRole('button', { name: /^Take: / })).toBeEnabled();
  await desk.flush();
  const again = asked(desk, a);
  expect(again.subscribe).toBeGreaterThan(hiddenAt.subscribe);
  expect(again.preview).toBeGreaterThan(hiddenAt.preview);
  expect(again.takePreview).toBeGreaterThan(hiddenAt.takePreview);
});
