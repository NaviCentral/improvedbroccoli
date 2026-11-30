import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import type { TicketPreview } from '@improvedbroccoli/protocol';
import { expect, test } from './fixtures';
import { openSingleMarket, ticketOf, typePrice } from './trade-setup';

// The Take button (Kenning's decision 46; docs/order-entry.md): an immediate-or-cancel order at the best opposite price, sent by one press (fluffyfiesta's decision 15, cut 1), as a
// limit 3 ticks through it (fluffyfiesta's decision 28). Against the fake core, in an event's tab. Each test sets up its own made-up market: a YES bid of 42¢ and an ask of
// 46¢ on a 1¢ grid, so a take shows 46¢, at most 49¢ (buy YES), 42¢, at least 39¢ (sell YES), 58¢, at most 61¢ (buy NO: 100¢ less the bid) or 54¢, at
// least 51¢ (sell NO: 100¢ less the ask). The fake core answers a take as `nextTake` says, else it fills in full.

const BID = 4200;
const ASK = 4600;
const EVENT = 'KXFAKE-26NOV22';

/** Opens the market's tab and waits for its first full state (the position is known: Take is offered only for a known state, as the Close is). */
async function watchMarket(page: Page, desk: FakeDesk, ticker: string): Promise<Locator> {
  await openSingleMarket(page, desk, ticker, { yesBid: BID, yesAsk: ASK, last: 4400 });
  const ticket = ticketOf(page, EVENT);
  await expect(ticket.getByRole('group', { name: 'Market position and orders' }).getByText('Position: flat')).toBeVisible();
  return ticket;
}

/** The Take button, by its words (it names the side, the price and the direction). */
const takeButton = (ticket: Locator, name: string | RegExp = /^Take: /): Locator => ticket.getByRole('button', { name });
const summaryOf = (ticket: Locator): Locator => ticket.getByTestId('take-summary');
const taken = (desk: FakeDesk) => desk.core.received.filter((m) => m.type === 'ticket-take');
const count = (desk: FakeDesk, type: string): number => desk.core.received.filter((m) => m.type === type).length;

/** Presses Take once (the button needs a fresh ok take preview first, so it is awaited enabled): the one press sends it. */
async function pressTake(ticket: Locator): Promise<void> {
  const button = takeButton(ticket);
  await expect(button).toBeEnabled();
  await button.click();
}

test('the Take button sits beside Send with the price it takes at, for a buy and a sell of YES and NO, from the book and not from the price field', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T60');
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeVisible();
  await expect(takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢')).toBeEnabled();
  // Beside Send: the same row, Take after it.
  const sendBox = (await send.boundingBox())!;
  const takeBox = (await takeButton(ticket).boundingBox())!;
  expect(Math.abs(sendBox.y - takeBox.y)).toBeLessThan(12);
  expect(takeBox.x).toBeGreaterThan(sendBox.x);

  // The price field is Send's: typing in it does not change the take's price.
  await typePrice(ticket, '40');
  await expect(ticket.getByLabel('Price in cents')).toHaveValue('40');
  await expect(takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢')).toBeEnabled();

  const side = ticket.getByRole('group', { name: 'Side' });
  const action = ticket.getByRole('group', { name: 'Action' });
  await action.getByRole('button', { name: 'Sell' }).click();
  await expect(takeButton(ticket, 'Take: sell YES at 42¢, at least 39¢')).toBeEnabled();
  await side.getByRole('button', { name: 'NO' }).click();
  await expect(takeButton(ticket, 'Take: sell NO at 54¢, at least 51¢')).toBeEnabled();
  await action.getByRole('button', { name: 'Buy' }).click();
  await expect(takeButton(ticket, 'Take: buy NO at 58¢, at most 61¢')).toBeEnabled();
  await typePrice(ticket, '12');
  await expect(takeButton(ticket, 'Take: buy NO at 58¢, at most 61¢')).toBeEnabled();

  await desk.flush();
  expect(taken(desk)).toHaveLength(0);
  expect(count(desk, 'ticket-place')).toBe(0);
});

test('the take shows its limit and what it costs at that limit before the press, under the buttons, and nothing goes until Take is pressed', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T61');
  await expect(takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢')).toBeEnabled();
  const summary = summaryOf(ticket);
  await expect(summary.getByText('Take: Buy YES, 1 contract, paying at most 49¢ a contract')).toBeVisible();
  await expect(summary.getByText('Cost: up to $0.49 for 1 contract')).toBeVisible();
  await expect(summary.getByText('Fee: up to $0.00')).toBeVisible();
  await expect(summary.getByText('Fills now or not at all. Nothing is left resting.')).toBeVisible();
  // There is no second step any more: no question, no Take now, no Keep.
  await expect(ticket.getByRole('button', { name: 'Take now' })).toHaveCount(0);
  await expect(ticket.getByRole('button', { name: 'Keep' })).toHaveCount(0);
  await desk.flush();
  expect(taken(desk)).toHaveLength(0);
  expect(count(desk, 'ticket-place')).toBe(0);
});

test('one press of Take sends exactly one ticket-take, with no press field, at the best price, and says the fill in words', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T62');
  await pressTake(ticket);

  await expect(ticket.getByText('Filled: took 1 contract at 49¢ or better. Nothing is resting.')).toBeVisible();
  await desk.flush();
  const takes = taken(desk);
  expect(takes).toHaveLength(1);
  expect(takes[0]).toMatchObject({ intent: { ticker: 'KXFAKE-26NOV22-T62', side: 'yes', action: 'buy', price: ASK, count: 100 } });
  expect(takes[0]).not.toHaveProperty('press');
  expect(count(desk, 'ticket-place')).toBe(0);
  expect(desk.core.trading.openOrders).toHaveLength(0); // an at-once order leaves nothing resting
});

test('a double click on Take sends one take', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T72');
  const button = takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢');
  await expect(button).toBeEnabled();
  await button.dblclick();
  await expect(ticket.getByText('Filled: took 1 contract at 49¢ or better. Nothing is resting.')).toBeVisible();
  await desk.flush();
  expect(taken(desk)).toHaveLength(1);
});

test('a book that moves changes the take: the button follows the new price, the move sends nothing, and a press takes at the new price', async ({ page, desk }) => {
  const ticker = 'KXFAKE-26NOV22-T63';
  const ticket = await watchMarket(page, desk, ticker);
  await expect(takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢')).toBeEnabled();

  // The best ask moves to 47¢: the take is for another price now.
  const book = { bids: [{ price: 4300, qty: 1000 }], asks: [{ price: 4700, qty: 1000 }], synced: true, reliable: true, unavailable: false };
  desk.core.setQuote(ticker, { yesBid: 4300, yesAsk: 4700, last: 4500, book });
  await expect(takeButton(ticket, 'Take: buy YES at 47¢, at most 50¢')).toBeEnabled();
  await expect(summaryOf(ticket).getByText('Cost: up to $0.50 for 1 contract')).toBeVisible();
  await desk.flush();
  expect(taken(desk)).toHaveLength(0);

  await pressTake(ticket);
  await expect(ticket.getByText('Filled: took 1 contract at 50¢ or better. Nothing is resting.')).toBeVisible();
  await desk.flush();
  expect(taken(desk)).toHaveLength(1);
  expect(taken(desk)[0]).toMatchObject({ intent: { price: 4700 } });
});

test.describe('a take that would not cross', () => {
  // Every preview answers a book on which the take would fill nothing (a figure-complete ok preview, so only `wouldCross` is off).
  const preview: TicketPreview = {
    kind: 'ok',
    maxCost: 490_000,
    maxFee: 0,
    dayCostBefore: 0,
    dayCostAfter: 490_000,
    dayCap: 10_000_000,
    wouldCross: false,
    overCap: false,
    slippage: { kind: 'limit', price: 4900 },
    payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 510_000, maxLoss: 490_000 },
  };

  test('is disabled, with a short warning beside it, and cannot be pressed', async ({ page, desk }) => {
    desk.core.trading.previewOverride = preview;
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T64');
    const button = takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢');
    await expect(button).toBeDisabled();
    await expect(ticket.getByTestId('take-warning').getByText('The price is no longer the best on the book, so Take is off.')).toBeVisible();
    await expect(ticket.getByText('Nothing was sent')).toHaveCount(0); // the long words are for a refused take
    await expect(summaryOf(ticket)).toHaveCount(0); // a take that can't go shows no costs, only why
    await button.click({ force: true });
    await desk.flush();
    expect(taken(desk)).toHaveLength(0);
  });
});

test.describe('the take’s results, in words', () => {
  const cases: { name: string; ticker: string; result: Parameters<typeof scripted>[1]; words: RegExp }[] = [
    { name: 'filled in full', ticker: 'KXFAKE-26NOV22-T65', result: { kind: 'filled', filled: 100, left: 0, limit: 4900 }, words: /Filled: took 1 contract at 49¢ or better\. Nothing is resting\./ },
    {
      // Previewed at a 49¢ limit, sent at 48¢ (the core works the limit out again at the press, on the book then): the words state the limit sent.
      name: "filled in full, at the limit the core sent rather than the preview's",
      ticker: 'KXFAKE-26NOV22-T75',
      result: { kind: 'filled', filled: 100, left: 0, limit: 4800 },
      words: /Filled: took 1 contract at 48¢ or better\. Nothing is resting\./,
    },
    {
      name: 'filled in part',
      ticker: 'KXFAKE-26NOV22-T66',
      result: { kind: 'partial', filled: 100, left: 100, limit: 4900 },
      words: /Partly filled: took 1 of 2 contracts at 49¢ or better\. The other 1 could not be filled at that price and has been cancelled\. Nothing is resting\./,
    },
    { name: 'refused', ticker: 'KXFAKE-26NOV22-T68', result: { kind: 'refused', reason: 'not-crossing' }, words: /Not taken: the price is no longer the best price on the book, so nothing would fill\. Nothing was sent\./ },
    { name: 'refused for slippage', ticker: 'KXFAKE-26NOV22-T74', result: { kind: 'refused', reason: 'slippage' }, words: /Not taken: the price moved more than 3 ticks before the order went/ },
  ];
  for (const c of cases) {
    test(c.name, async ({ page, desk }) => {
      const ticket = await watchMarket(page, desk, c.ticker);
      scripted(desk, c.result);
      await pressTake(ticket);
      await expect(ticket.getByText(c.words)).toBeVisible();
      await desk.flush();
      expect(taken(desk)).toHaveLength(1);
      // Only an unknown outcome holds Take: after any of these it can be pressed again.
      await expect(takeButton(ticket)).toBeEnabled();
    });
  }

  test('nothing filled says so, and names the own resting order as a cause', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T67');
    scripted(desk, { kind: 'none', limit: 4900 });
    await pressTake(ticket);
    const note = ticket.getByText(/^Nothing filled:/);
    await expect(note).toBeVisible();
    await expect(note).toContainText('your own resting order');
    await expect(note).toContainText('Nothing is resting.');
    await expect(takeButton(ticket)).toBeEnabled();
  });

  test('an unknown outcome says it may have gone and holds Take: the button is off, and nothing is ever resent', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T69');
    scripted(desk, { kind: 'unknown' });
    await pressTake(ticket);

    await expect(ticket.getByText('The take may have gone, and may have filled. Check the position before taking again.')).toBeVisible();
    await expect(ticket.getByText('Take is held until the position changes or a few seconds pass: the last take may have gone.')).toBeVisible();
    const button = takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢');
    await expect(button).toBeDisabled();
    // A press during the hold sends nothing: an unknown take is never resent blind.
    await button.click({ force: true });
    await desk.flush();
    expect(taken(desk)).toHaveLength(1);
  });

  test('a take placed whose fill cannot be read holds Take as an unknown one does', async ({ page, desk }) => {
    const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T70');
    scripted(desk, { kind: 'unreadable', placed: true, limit: 4900 });
    await pressTake(ticket);
    await expect(ticket.getByText('The take was placed, but improvedbroccoli could not read how much filled. Check the position.')).toBeVisible();
    await expect(takeButton(ticket)).toBeDisabled();
    await expect(ticket.getByText(/^Take is held until/)).toBeVisible();
    await desk.flush();
    expect(taken(desk)).toHaveLength(1);
  });
});

/** The fake core's next ticket-take answers `result` (then it fills in full again). */
function scripted(desk: FakeDesk, result: NonNullable<FakeDesk['core']['trading']['nextTake']>): void {
  desk.core.trading.nextTake = result;
}

test('no keyboard key places a take: with Take on, Enter and its chords send nothing', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T71');
  await expect(takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢')).toBeEnabled();

  // Focus is in a field (not on a button, whose Enter or Space is its own click), and the keys that place in other apps are pressed.
  await ticket.getByLabel('Price in cents').focus();
  for (const key of ['Enter', 'Control+Enter', 'Shift+Enter', 'Alt+Enter', 'Control+Shift+Enter', 'Alt+t']) await page.keyboard.press(key);
  await page.locator('body').press('Enter');
  await desk.flush();
  expect(taken(desk)).toHaveLength(0);
  expect(count(desk, 'ticket-place')).toBe(0);
  await expect(takeButton(ticket, 'Take: buy YES at 46¢, at most 49¢')).toBeEnabled(); // Take is still on: no key pressed it
});

test('after a take is answered, Enter and then Space send nothing more', async ({ page, desk }) => {
  const ticket = await watchMarket(page, desk, 'KXFAKE-26NOV22-T73');
  await pressTake(ticket);
  await expect(ticket.getByText('Filled: took 1 contract at 49¢ or better. Nothing is resting.')).toBeVisible();
  await expect(takeButton(ticket)).toBeEnabled(); // Take is on again: a key that pressed it would send
  // The keys go wherever the mouse press left the focus (seen in Chromium: the press focuses the button, and the focus leaves it while it is
  // disabled in flight, so the keys reach no button).
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await desk.flush();
  expect(taken(desk)).toHaveLength(1);
  expect(count(desk, 'ticket-place')).toBe(0);
});
