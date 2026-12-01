import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { expect, openEvent, stripTab, tabPart, test } from './fixtures';
import { addSingleMarketEvent, openSingleMarket, ticketOf, typePrice } from './trade-setup';

// The ticket's behaviours (docs/order-entry.md, "What the ticket and its summary show"), against the fake core (KaDesk's decision 62), in an event's
// tab (docs/screen.md rule 5: each tab has its own ticket). Each test sets up its own made-up market and event: a YES bid of 42¢ and an ask of 46¢, so a
// YES buy follows the bid and rests at 42¢, at the best bid and not crossing. A resting order has no price band (fluffyfiesta's decision 28). Post-only is a toggle,
// off in every new ticket (fluffyfiesta's decision 15, cut 4), so a Send goes without it unless a test ticks it.

const BID = 4200;
const ASK = 4600;

const EVENT = 'KXFAKE-26NOV22';

/** Adds the market and its event, opens the event's tab and waits for its ticket and its first state. Returns the tab's ticket. */
async function watchMarket(page: Page, desk: FakeDesk, ticker: string) {
  await openSingleMarket(page, desk, ticker, { yesBid: BID, yesAsk: ASK, last: 4400 });
  const ticket = ticketOf(page, EVENT);
  // The ticket's second state has come (the first carries `position: null`, "position unknown", and this one comes 300 ms later): "flat" and no
  // orders (never "not known yet").
  await expect(ticket.getByRole('group', { name: 'Market position and orders' }).getByText('Position: flat')).toBeVisible();
  return ticket;
}

/** The ticket's messages the page sent so far, by type. */
function sent(desk: FakeDesk, type: string): number {
  return desk.core.received.filter((m) => m.type === type).length;
}

test('the preview of a 1-contract YES buy at 42¢ shows its cost, the day\'s cost and cap and the payoff, and no band', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T50');
  await expect(ticket.getByLabel('Price in cents')).toHaveValue('42');
  await expect(ticket.getByLabel('Contracts')).toHaveValue('1');

  const summary = ticket.getByRole('group', { name: 'Order summary' });
  await expect(summary.getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
  await expect(summary.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
  await expect(summary.getByText('Fee: up to $0.00')).toBeVisible();
  // The day cap is $10 (the fake core's day starts at $0.00).
  await expect(summary.getByText('Today’s cost: $0.00 → $0.42 (cap $10.00)')).toBeVisible();
  await expect(summary.getByText('As an order that opens a position: pays $1.00 if right, profit if right $0.58, most you can lose $0.42')).toBeVisible();
  await expect(summary.getByRole('alert')).toHaveCount(0);
  await expect(summary.getByText(/band/i)).toHaveCount(0); // a resting order has no band line (fluffyfiesta's decision 28)
  await expect(ticket.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  // A preview sends nothing to Kalshi, and nothing is placed: the page asked for a preview, and sent no place.
  await desk.flush();
  expect(sent(desk, 'ticket-preview')).toBeGreaterThan(0);
  expect(sent(desk, 'ticket-place')).toBe(0);
});

test('a resting order has no band (fluffyfiesta\'s decision 28): far below the best bid, or inside the spread far from the middle, Send stays on and asks nothing', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T55');
  const summary = ticket.getByRole('group', { name: 'Order summary' });
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await typePrice(ticket, '10');
  await expect(summary.getByText('Buy YES: 1 contract at 10¢')).toBeVisible();
  await expect(summary.getByText('Cost: up to $0.10 for 1 contract')).toBeVisible();
  await expect(summary.getByText(/band/i)).toHaveCount(0);
  await expect(summary.getByRole('alert')).toHaveCount(0);
  await expect(send).toBeEnabled();

  // A wide market (bid 20¢, ask 80¢, last 50¢): 70¢ improves on the bid and is 20 cents from the middle; the old 10-cent band would have asked.
  const wide = await openSingleMarket(page, desk, 'KXFAKE-26DEC03-T55', { yesBid: 2000, yesAsk: 8000, last: 5000 });
  const wideTicket = ticketOf(page, wide);
  await typePrice(wideTicket, '70');
  const wideSummary = wideTicket.getByRole('group', { name: 'Order summary' });
  await expect(wideSummary.getByText('Cost: up to $0.70 for 1 contract')).toBeVisible();
  await expect(wideSummary.getByText(/band|confirm/i)).toHaveCount(0);
  await expect(wideSummary.getByRole('alert')).toHaveCount(0);
  await expect(wideTicket.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toBe(0);
});

test('Send places the order: "Placed", the order in the ticket\'s list as accepted, and one ticket-place sent', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T51');
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();

  // Post-only is off (fluffyfiesta's decision 15, cut 4): the words don't say it rests whole.
  await expect(ticket.getByText('Placed: any part that did not fill at once rests until it fills or you cancel it.')).toBeVisible();
  const orders = ticket.getByRole('list', { name: 'improvedbroccoli\'s orders in this market' });
  await expect(orders.getByRole('listitem')).toHaveCount(1);
  await expect(orders.getByText('Buy YES 1 @ 42¢ · accepted')).toBeVisible();
  await expect(orders.getByRole('button', { name: 'Cancel: Buy YES 1 @ 42¢ · accepted' })).toBeEnabled();

  await desk.flush();
  const places = desk.core.received.filter((m) => m.type === 'ticket-place');
  expect(places).toHaveLength(1);
  expect(places[0]).toMatchObject({ intent: { ticker: 'KXFAKE-26NOV22-T51', side: 'yes', action: 'buy', price: BID, count: 100 }, postOnly: false });
  expect(desk.core.trading.openOrders).toHaveLength(1);
});

// Post-only as a toggle (fluffyfiesta's decision 15, cut 4; fluffyfiesta's decision 28 point 4): a checkbox just before Send, off in each new ticket, kept through a market switch in
// its tab and never saved. Off, a crossing order says it would fill at once and Send stays on; on, it is refused before Send (Send off).
test.describe('post-only, a toggle that starts off', () => {
  const postOnly = (ticket: Locator) => ticket.getByRole('checkbox', { name: 'Post-only' });
  const summaryOf = (ticket: Locator) => ticket.getByRole('group', { name: 'Order summary' });
  const sendOf = (ticket: Locator) => ticket.getByRole('button', { name: 'Send', exact: true });
  const FILLS = 'This order would fill at once, all or part, at your price or better, paying the taker’s fee; any part not filled rests at your price.';
  const REFUSED = 'This order would fill at once, and post-only is on, so it would be refused. Turn post-only off or change the price.';
  type Place = Extract<FakeDesk['core']['received'][number], { type: 'ticket-place' }>;
  const places = (desk: FakeDesk): Place[] => desk.core.received.filter((m): m is Place => m.type === 'ticket-place');

  test('Post-only shows off; a buy above the ask says it would fill at once, Send stays on, and one press sends one ticket-place without post-only', async ({ page, desk }) => {
    const ticker = 'KXFAKE-26NOV22-T93';
    const ticket = await watchMarket(page, desk, ticker);
    await expect(postOnly(ticket)).toBeVisible();
    await expect(postOnly(ticket)).not.toBeChecked();
    // At the bid it rests: no such line.
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
    await expect(summaryOf(ticket).getByText(FILLS)).toHaveCount(0);

    await typePrice(ticket, '50');
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 50¢')).toBeVisible();
    await expect(summaryOf(ticket).getByText(FILLS)).toBeVisible();
    await expect(summaryOf(ticket).getByRole('alert')).toHaveCount(0); // a line, not a warning
    await expect(sendOf(ticket)).toBeEnabled();
    await sendOf(ticket).click();

    await expect(ticket.getByText('Placed: any part that did not fill at once rests until it fills or you cancel it.')).toBeVisible();
    // It crossed, so it filled at once (the fake fills it in full): a position, and no order resting.
    const state = ticket.getByRole('group', { name: 'Market position and orders' });
    await expect(state.getByText('Position: +1 YES')).toBeVisible();
    await expect(state.getByText('None of improvedbroccoli\'s orders rest in this market.')).toBeVisible();
    await desk.flush();
    expect(places(desk)).toHaveLength(1);
    expect(places(desk)[0]).toMatchObject({ intent: { ticker, side: 'yes', action: 'buy', price: 5000, count: 100 }, postOnly: false });
    expect(desk.core.trading.openOrders).toHaveLength(0);
  });

  test('ticked, a crossing price shows the warning and Send is off; at a price that rests, Send sends it post-only', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T94');
    await typePrice(ticket, '50');
    await expect(summaryOf(ticket).getByText(FILLS)).toBeVisible();
    await postOnly(ticket).check();
    await expect(summaryOf(ticket).getByText(REFUSED)).toBeVisible();
    await expect(summaryOf(ticket).getByText(FILLS)).toHaveCount(0);
    await expect(sendOf(ticket)).toBeDisabled();
    await sendOf(ticket).click({ force: true });
    await desk.flush();
    expect(places(desk)).toHaveLength(0);

    // Unticked again, Send is back on: the toggle alone decides.
    await postOnly(ticket).uncheck();
    await expect(summaryOf(ticket).getByText(FILLS)).toBeVisible();
    await expect(sendOf(ticket)).toBeEnabled();

    await postOnly(ticket).check();
    await typePrice(ticket, '42');
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
    await expect(summaryOf(ticket).getByText(REFUSED)).toHaveCount(0);
    await expect(sendOf(ticket)).toBeEnabled();
    await sendOf(ticket).click();
    await expect(ticket.getByText('Placed: it rests on the book until it fills or you cancel it.')).toBeVisible();
    await desk.flush();
    expect(places(desk)).toHaveLength(1);
    expect(places(desk)[0]).toMatchObject({ intent: { price: BID }, postOnly: true });
  });

  test('the toggle stays as set when the market changes in the tab, and a new tab starts with it off', async ({ page, desk }) => {
    const event = 'KXFAKEP-26NOV29';
    const [alpha, beta] = [`${event}-T40`, `${event}-T60`];
    desk.core.addMarket({ ticker: alpha, title: 'Fake post-only alpha', eventTicker: event, yesBid: BID, yesAsk: ASK, last: 4400 });
    desk.core.addMarket({ ticker: beta, title: 'Fake post-only beta', eventTicker: event, yesBid: 3000, yesAsk: 3400, last: 3200 });
    desk.core.events.set(
      event,
      eventView(event, [
        { ticker: alpha, label: 'Alpha', yesBid: BID, yesAsk: ASK },
        { ticker: beta, label: 'Beta', yesBid: 3000, yesAsk: 3400 },
      ]),
    );
    const other = 'KXFAKEQ-26NOV29-T50';
    const otherEvent = addSingleMarketEvent(desk, other, { yesBid: 4200, yesAsk: 4600, last: 4400 });
    await page.goto('/');
    await openEvent(page, event, alpha);
    const ticket = ticketOf(page, event);
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
    await postOnly(ticket).check();

    // Beta selected in the same tab: the ticket is on Beta, still post-only, and a crossing price there is refused before Send.
    await tabPart(page, event, 'outcomes').locator(`[data-testid="event-row"][data-ticker="${beta}"]`).getByText('Beta', { exact: true }).click();
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 30¢')).toBeVisible();
    await expect(postOnly(ticket)).toBeChecked();
    await typePrice(ticket, '40');
    await expect(summaryOf(ticket).getByText(REFUSED)).toBeVisible();
    await expect(sendOf(ticket)).toBeDisabled();

    // Another event in a tab of its own: its ticket starts with post-only off, and the first tab's is still on.
    await openEvent(page, other, undefined, { override: true });
    await expect(stripTab(page, otherEvent)).toBeVisible();
    await stripTab(page, otherEvent).click();
    const otherTicket = ticketOf(page, otherEvent);
    await expect(summaryOf(otherTicket).getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
    await expect(postOnly(otherTicket)).not.toBeChecked();
    await stripTab(page, event).click();
    await expect(postOnly(ticket)).toBeChecked();
    await desk.flush();
    expect(places(desk)).toHaveLength(0);
  });

  test('the toggle is never saved: a tab closed with it on comes back with Ctrl+Shift+T with it off, and so does the page after a reload', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T95');
    await postOnly(ticket).check();
    await expect(postOnly(ticket)).toBeChecked();

    // Nothing at stake: the tab just closes, and Ctrl+Shift+T brings it back, its ticket with post-only off.
    await page.getByRole('button', { name: `Close ${EVENT}` }).click();
    await expect(stripTab(page, new RegExp(`^${EVENT}`))).toHaveCount(0);
    await page.keyboard.press('Control+Shift+T');
    await expect(stripTab(page, new RegExp(`^${EVENT}`))).toHaveAttribute('aria-selected', 'true');
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
    await expect(postOnly(ticket)).not.toBeChecked();

    // Ticked again, then the page reloaded from the workspace it saved (which has no word of it): off again.
    await postOnly(ticket).check();
    await expect.poll(() => desk.core.pageData.saved?.tabs.length).toBe(1);
    expect(JSON.stringify(desk.core.pageData.saved)).not.toMatch(/post.?only/i);
    await page.reload();
    await expect(summaryOf(ticket).getByText('Buy YES: 1 contract at 42¢')).toBeVisible();
    await expect(postOnly(ticket)).not.toBeChecked();
    await desk.flush();
    expect(places(desk)).toHaveLength(0);
  });
});

test('a refused place shows its words and puts no order in the list', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T52');
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
  await expect(send).toBeEnabled();

  desk.core.trading.nextPlace = { kind: 'refused', reason: 'daily-cap' };
  await send.click();

  await expect(ticket.getByText('Not placed: the order is over today’s cost cap.')).toBeVisible();
  await expect(ticket.getByText('None of improvedbroccoli\'s orders rest in this market.')).toBeVisible();
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toBe(1);
  expect(desk.core.trading.openOrders).toHaveLength(0);
});

test('more than 1 contract shows the per-order cap\'s words and Send is off', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T53');
  await ticket.getByLabel('Contracts').fill('2');

  // The summary's own line (the Take button's warning repeats the words under it).
  await expect(ticket.getByTestId('ticket-summary').getByText('No cost can be shown: the order is over the per-order cap (1 contract; 100 while the caps are lifted).')).toBeVisible();
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeDisabled();
  // No figures are shown for a preview that is unavailable.
  await expect(ticket.getByText(/^Cost: up to/)).toHaveCount(0);
  // Press the disabled button anyway: nothing is placed.
  await send.click({ force: true });
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toBe(0);
});

test('Cancel in the ticket cancels the order: "Cancelled." and the order is gone from the list', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T54');
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();
  const cancel = ticket.getByRole('button', { name: 'Cancel: Buy YES 1 @ 42¢ · accepted' });
  await expect(cancel).toBeEnabled();
  await cancel.click();

  await expect(ticket.getByText('Cancelled.', { exact: true })).toBeVisible();
  await expect(ticket.getByRole('list', { name: 'improvedbroccoli\'s orders in this market' })).toHaveCount(0);
  await expect(ticket.getByText('None of improvedbroccoli\'s orders rest in this market.')).toBeVisible();

  await desk.flush();
  const cancels = desk.core.received.filter((m) => m.type === 'ticket-cancel');
  expect(cancels).toHaveLength(1);
  expect(desk.core.trading.openOrders).toHaveLength(0);
});

test('a fill moves the ticket\'s position and takes the order from its list', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T55');
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();
  await expect(ticket.getByText('Buy YES 1 @ 42¢ · accepted')).toBeVisible();

  const open = desk.core.trading.openOrders;
  expect(open).toHaveLength(1);
  expect(desk.core.trading.fill((open[0] as { orderKey: string }).orderKey)).toBe(true);

  const state = ticket.getByRole('group', { name: 'Market position and orders' });
  await expect(state.getByText('Position: +1 YES')).toBeVisible();
  await expect(state.getByText('Buy YES 1 @ 42¢ · accepted')).toHaveCount(0);
  await expect(state.getByText('None of improvedbroccoli\'s orders rest in this market.')).toBeVisible();
  // A whole contract held can be closed: Close is on (its press is tried below; the fake core refuses every Close, `not-in-fake-core`).
  await expect(ticket.getByRole('button', { name: 'Close the whole position', exact: true })).toBeEnabled();
});

// The Close (fluffyfiesta's decision 15, cut 1): one press sends it. The fake core refuses every Close with `not-in-fake-core`, so the press is followed from the
// button to the message the page sends and to the refusal's words; what the core does with a Close is the core's own tests'.
test.describe('the Close, one press', () => {
  const closeButton = (ticket: ReturnType<typeof ticketOf>) => ticket.getByRole('button', { name: 'Close the whole position', exact: true });
  const refusal = 'Not closed: refused (not-in-fake-core).';
  const closesSent = (desk: FakeDesk) => desk.core.received.filter((m) => m.type === 'ticket-close');

  /** Holds 1 YES contract: a Send at the bid, which the fake core then fills. Close is then on. */
  async function holdOne(ticket: ReturnType<typeof ticketOf>, desk: FakeDesk): Promise<void> {
    const send = ticket.getByRole('button', { name: 'Send', exact: true });
    await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(ticket.getByText('Buy YES 1 @ 42¢ · accepted')).toBeVisible();
    const open = desk.core.trading.openOrders;
    expect(open).toHaveLength(1);
    expect(desk.core.trading.fill((open[0] as { orderKey: string }).orderKey)).toBe(true);
    await expect(ticket.getByRole('group', { name: 'Market position and orders' }).getByText('Position: +1 YES')).toBeVisible();
    await expect(closeButton(ticket)).toBeEnabled();
  }

  test('one press of Close sends exactly one ticket-close, with the ticker and no press field, and shows the refusal', async ({ page, desk }) => {
    const ticker = 'KXFAKE-26NOV22-T90';
    const ticket = await watchMarket(page, desk, ticker);
    await holdOne(ticket, desk);
    await desk.flush();
    expect(closesSent(desk)).toHaveLength(0);

    await closeButton(ticket).click();
    await expect(ticket.getByText(refusal)).toBeVisible();
    await desk.flush();
    const closes = closesSent(desk);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ ticker });
    expect(closes[0]).not.toHaveProperty('press');
    expect(sent(desk, 'ticket-place')).toBe(1); // only the Send that made the position
    // A refused Close holds nothing: Close is on again.
    await expect(closeButton(ticket)).toBeEnabled();
  });

  test('a double click on Close sends one', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T91');
    await holdOne(ticket, desk);
    await closeButton(ticket).dblclick();
    await expect(ticket.getByText(refusal)).toBeVisible();
    await desk.flush();
    expect(closesSent(desk)).toHaveLength(1);
  });

  test('after a Close is answered, Enter and then Space send nothing more', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T92');
    await holdOne(ticket, desk);
    await closeButton(ticket).click();
    await expect(ticket.getByText(refusal)).toBeVisible();
    await expect(closeButton(ticket)).toBeEnabled();
    // The keys go wherever the mouse press left the focus (seen in Chromium: the press focuses the button, and the focus leaves it while it is
    // disabled in flight, so the keys reach no button).
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await desk.flush();
    expect(closesSent(desk)).toHaveLength(1);
  });
});

// The band's time is worked out as the page works it out (local HH:MM, "tomorrow" on a later local date); the browser runs on this PC's clock and zone.
function untilText(ms: number): string {
  const d = new Date(ms);
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const now = new Date();
  const endDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return endDay > today ? `${clock} tomorrow` : clock;
}

const LIFTED_UNTIL = Date.now() + 2 * 60 * 60 * 1000;

/** No press of the kill switch under way, and one under way (cancelling the app's resting orders): a lift is offered only in the first. */
const NOT_STOPPING = { stopping: false };
const STOPPING = { stopping: true, waitingFor: 'cancels', cause: 'owner' } as const;
const capsChip = (page: Page, text: string) => page.getByRole('button', { name: new RegExp(`^Caps${text}`) });

test.describe('the caps\' lift', () => {
  test.use({ deskOptions: { capsLift: { liftedUntil: LIFTED_UNTIL } } });

  test('the chip reads "CAPS LIFTED until ..." while the desk says the caps are lifted, and a click restores them at once', async ({ page, desk }) => {
    await watchMarket(page, desk, 'KXFAKE-26NOV22-T56');
    const until = untilText(LIFTED_UNTIL);
    const chip = capsChip(page, ` lifted until ${until}`);
    await expect(chip).toHaveText(`CAPS LIFTED until ${until}`);
    await chip.click();
    await expect(capsChip(page, ' lifted')).toHaveCount(0);
    await expect(capsChip(page, ': holding')).toHaveText('CAPS');
    expect(await desk.bridgeCalls()).toEqual(['capsLift.restore']);
  });
});

test('the CAPS chip is there when the desk gives the page no lift, and cannot be clicked', async ({ page, desk }) => {
  // The desk gives the page no caps' lift api until a test sets one (docs/screen.md, "Testing the window"): CAPS shows, disabled.
  await watchMarket(page, desk, 'KXFAKE-26NOV22-T57');
  await expect(capsChip(page, ': holding')).toBeDisabled();
});

test.describe('the caps\' lift, set while the caps hold', () => {
  test.use({ deskOptions: { capsLift: { liftedUntil: null }, killSwitch: STOPPING } });

  test('CAPS follows the desk, waits for a press of the kill switch to end, and lifts only after a confirmation', async ({ page, desk }) => {
    await watchMarket(page, desk, 'KXFAKE-26NOV22-T58');
    await expect(capsChip(page, ': holding')).toBeDisabled();
    await desk.setKillSwitch(NOT_STOPPING);
    await capsChip(page, ': holding').click();
    await expect(page.getByTestId('confirm-dialog-box')).toContainText('Lift the caps for 24 hours?');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await desk.bridgeCalls()).toEqual([]);
    await capsChip(page, ': holding').click();
    await page.getByTestId('confirm-ok').click();
    await expect(page.getByText(/^CAPS LIFTED until/)).toBeVisible();
    expect(await desk.bridgeCalls()).toEqual(['capsLift.lift']);

    const until = Date.now() + 3 * 60 * 60 * 1000;
    await desk.setCapsLift({ liftedUntil: until });
    await expect(capsChip(page, ` lifted until ${untilText(until)}`)).toHaveText(`CAPS LIFTED until ${untilText(until)}`);
    await desk.setCapsLift({ liftedUntil: null });
    await expect(capsChip(page, ': holding')).toHaveText('CAPS');
  });
});

// The price-follow race: the price field follows the book until the user types, and a price typed just as the book's first arrival lands must
// be kept, not put back to the book's price (the follow is a functional update in TicketPanel.tsx). The race window is a few milliseconds, so
// against the old code this was probabilistic (it caught the bug in 1 of 12 runs); with the fix it is deterministic (12 of 12 pass).
test.describe('a price typed as the book moves is kept', () => {
  for (let run = 0; run < 12; run++) {
    test(`the book's first push and the typing at once (${run})`, async ({ page, desk }) => {
      const ticker = `KXFAKE-26NOV22-T${70 + run}`;
      await openSingleMarket(page, desk, ticker, { yesBid: 4700, yesAsk: 5100, last: 4900, heard: false });
      const ticket = ticketOf(page, EVENT);
      const price = ticket.getByLabel('Price in cents');
      await expect(price).toHaveValue('');

      // The book's first push and the typing go at once, with a varying 0 to 3 ms head start for the push.
      const book = { bids: [{ price: 4700, qty: 1000 }], asks: [{ price: 5100, qty: 1000 }], synced: true, reliable: true, unavailable: false };
      desk.core.setQuote(ticker, { yesBid: 4700, yesAsk: 5100, last: 4900, book });
      await new Promise((r) => setTimeout(r, run % 4));
      // The typing is one step in the page (the value set and one input event), as a keystroke is: `fill` is two (select, then insert), and a follow
      // landing between them is the tool's own race (the field then reads "4742"), not a keystroke the page could know of.
      await typePrice(ticket, '42');

      // The field reads 42 throughout the time the follow would have taken to land (about 300 ms), not only at the end.
      const seen = new Set<string>();
      const until = Date.now() + 300;
      while (Date.now() < until) {
        seen.add(await price.inputValue());
        await page.waitForTimeout(20);
      }
      expect([...seen]).toEqual(['42']);

      // And the order that goes is at 42¢.
      const send = ticket.getByRole('button', { name: 'Send', exact: true });
      await expect(send).toBeEnabled();
      await send.click();
      await desk.flush();
      const places = desk.core.received.filter((m) => m.type === 'ticket-place');
      expect(places).toHaveLength(1);
      expect(places[0]).toMatchObject({ intent: { ticker, price: 4200 } });
    });
  }
});

// Rule 5 (docs/screen.md): each tab has its own ticket, bound to the tab's selected market, and a hidden tab keeps its draft.
test('each tab has its own ticket: a price typed in one tab is not in the other, a Send in one places only that tab’s market, and the draft is still there when the tab is shown again', async ({ page, desk }) => {
  const a = 'KXFAKEA-26NOV22-T50';
  const b = 'KXFAKEB-26NOV22-T50';
  const eventA = addSingleMarketEvent(desk, a, { yesBid: 4200, yesAsk: 4600, last: 4400 });
  const eventB = addSingleMarketEvent(desk, b, { yesBid: 3000, yesAsk: 3400, last: 3200 });
  await page.goto('/');
  await openEvent(page, a);
  // Ctrl+Enter (a middle-click) does the opposite of the default, which replaces: the second event gets a tab of its own.
  await openEvent(page, b, undefined, { override: true });
  await expect(stripTab(page, eventA)).toBeVisible();
  await expect(stripTab(page, eventB)).toBeVisible();

  // The second tab is in view: its ticket follows its own book.
  const ticketB = ticketOf(page, eventB);
  await expect(ticketB.getByLabel('Price in cents')).toHaveValue('30');
  await expect(ticketB.getByRole('group', { name: 'Order summary' }).getByText('Buy YES: 1 contract at 30¢')).toBeVisible();

  // The first tab's ticket takes a price of the owner's own.
  await stripTab(page, eventA).click();
  const ticketA = ticketOf(page, eventA);
  await expect(ticketA.getByLabel('Price in cents')).toHaveValue('42');
  await typePrice(ticketA, '40');
  await expect(ticketA.getByRole('group', { name: 'Order summary' }).getByText('Buy YES: 1 contract at 40¢')).toBeVisible();

  // The second tab's ticket is as it was, and Send there places the second market at its own price, nothing of the first's.
  await stripTab(page, eventB).click();
  await expect(ticketB.getByLabel('Price in cents')).toHaveValue('30');
  const send = ticketB.getByRole('button', { name: 'Send', exact: true });
  await expect(ticketB.getByText('Cost: up to $0.30 for 1 contract')).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();
  await expect(ticketB.getByText('Buy YES 1 @ 30¢ · accepted')).toBeVisible();
  await desk.flush();
  const places = desk.core.received.filter((m) => m.type === 'ticket-place');
  expect(places).toHaveLength(1);
  expect(places[0]).toMatchObject({ intent: { ticker: b, side: 'yes', action: 'buy', price: 3000, count: 100 } });

  // Back in the first tab the draft is where it was left, and its ticket shows none of the second market's order.
  await stripTab(page, eventA).click();
  await expect(ticketA.getByLabel('Price in cents')).toHaveValue('40');
  await expect(ticketA.getByText("None of improvedbroccoli's orders rest in this market.")).toBeVisible();
  await expect(tabPart(page, eventA, 'ticket').getByText('Buy YES 1 @ 30¢')).toHaveCount(0);
});
