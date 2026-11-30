// Trading from the ladder and the event grid (packages/ui/src/ticket/ticket-fill.ts, docs/order-entry.md "Filled from the ladder or the
// grid"; docs/screen.md rule 5), in an event's tab against the fake core (KaDesk's decision 62): a plain click on a price cell of the tab's
// Outcomes section (the ladder, LadderPanel.tsx, or for an event of named outcomes the grid, EventGridPanel.tsx) selects that market and fills
// THE SAME TAB's ticket with a resting buy (a YES bid or NO ask: buy YES at the YES bid; a NO bid or YES ask: buy NO at 100% less the YES ask).
// The click sends nothing; Send places exactly what it set; and another tab's ticket is never touched. Synthetic tickers only; no sleeps
// (waiting assertions and `desk.flush()`).
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { expect, openEvent, stripTab, tabPart, test } from './fixtures';
import { ticketOf, typePrice } from './trade-setup';

const SERIES = 'KXFAKELT';
const EVENT = `${SERIES}-26NOV22`;
/** YES 47¢ / 51¢: the NO bid is 49%, the NO ask 53%. */
const M_LOW = `${EVENT}-LOW`;
/** YES 32¢ / 36¢: the NO bid is 64%, the NO ask 68%. */
const M_MID = `${EVENT}-MID`;
/** A one-sided book: a YES bid of 15¢ and no YES ask, so its YES ask and NO bid cells have no price. */
const M_ONE = `${EVENT}-ONE`;

/** An event of named outcomes (no strikes), which the tab draws as the event grid. */
const GRID_EVENT = 'KXFAKEGRID-26NOV22';
const G_LOW = `${GRID_EVENT}-LOW`;
const G_MID = `${GRID_EVENT}-MID`;
const G_ONE = `${GRID_EVENT}-ONE`;

type Cell = 'yesBid' | 'yesAsk' | 'noBid' | 'noAsk';

/**
 * An event's markets, twice: in the fake core's catalog (what the toolbar finds, and the quote and book the tab's ticket is judged on) and in the
 * event view the tab's Outcomes get (what the price cells show). They differ on purpose, a cent each side for the markets a ticket is filled from: a
 * fresh ticket (YES, Buy, 1) follows the catalog's YES bid (46¢ for LOW, 31¢ for MID, 14¢ for ONE), so a price the cell's click set (47¢, 32¢, 15¢)
 * shows only if the fill was taken. `strikes` makes it a ladder; without them the tab draws the grid.
 */
function setUpEvent(desk: FakeDesk, event: string, markets: { low: string; mid: string; one: string }, strikes: boolean): void {
  const strike = (lo: number, hi: number) => (strikes ? { strikeLo: lo, strikeHi: hi } : {});
  desk.core.addMarket({ ticker: markets.low, title: 'Fake trade low', eventTicker: event, yesBid: 4600, yesAsk: 5000, last: 4800 });
  desk.core.addMarket({ ticker: markets.mid, title: 'Fake trade mid', eventTicker: event, yesBid: 3100, yesAsk: 3500, last: 3300 });
  desk.core.addMarket({ ticker: markets.one, title: 'Fake trade one-sided', eventTicker: event, yesBid: 1400, yesAsk: null, last: 1400 });
  desk.core.events.set(
    event,
    eventView(
      event,
      [
        { ticker: markets.low, label: 'Low', yesBid: 4700, yesAsk: 5100, ...strike(10, 20) },
        { ticker: markets.mid, label: 'Mid', yesBid: 3200, yesAsk: 3600, ...strike(20, 30) },
        { ticker: markets.one, label: 'One', yesBid: 1500, yesAsk: null, ...strike(30, 40) },
      ],
      strikes ? { seriesTicker: SERIES } : {},
    ),
  );
}

const sent = (desk: FakeDesk, type: string) => desk.core.received.filter((m) => m.type === type);

const outcomes = (page: Page, event: string) => tabPart(page, event, 'outcomes');
const ladderCell = (page: Page, ticker: string, column: Cell) => outcomes(page, EVENT).locator(`[data-testid="ladder-row"][data-ticker="${ticker}"] [data-column="${column}"]`);
const gridCell = (page: Page, ticker: string, column: 'bid' | 'ask') => outcomes(page, GRID_EVENT).locator(`[data-testid="event-row"][data-ticker="${ticker}"] [data-column="${column}"]`);

/** What a plain click on a cell says it does (its tooltip's first line); the Shift+click line that follows is the Strategy's, not this script's. */
const clickLine = (buys: 'YES' | 'NO', price: number) => new RegExp(`^Click: set this tab's ticket to buy ${buys} at ${price}¢ \\(sends nothing\\)(\\n|$)`);

/** The tab's ticket reads `side`, `action`, the price box `price` and the count `count`, and the tab has `ticker` selected. */
async function expectTicket(page: Page, event: string, f: { ticker: string; side: 'YES' | 'NO'; action?: 'Buy' | 'Sell'; price: string; count?: string }): Promise<void> {
  const ticket = ticketOf(page, event);
  await expect(ticket).toBeVisible();
  await expect(tabPart(page, event, 'outcomes').locator(`[data-ticker="${f.ticker}"][data-selected]`)).toHaveCount(1);
  const other = f.side === 'YES' ? 'NO' : 'YES';
  await expect(ticket.getByRole('group', { name: 'Side' }).getByRole('button', { name: f.side, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(ticket.getByRole('group', { name: 'Side' }).getByRole('button', { name: other, exact: true })).toHaveAttribute('aria-pressed', 'false');
  const action = f.action ?? 'Buy';
  await expect(ticket.getByRole('group', { name: 'Action' }).getByRole('button', { name: action, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(ticket.getByLabel('Price in cents')).toHaveValue(f.price);
  await expect(ticket.getByLabel('Contracts')).toHaveValue(f.count ?? '1');
}

/** The page, the ladder's event open in its tab with LOW selected (the ticket's form follows the catalog's book: 46¢), its rows shown. */
async function openLadder(page: Page, desk: FakeDesk): Promise<void> {
  setUpEvent(desk, EVENT, { low: M_LOW, mid: M_MID, one: M_ONE }, true);
  await page.goto('/');
  await openEvent(page, EVENT, M_LOW);
  await expect(outcomes(page, EVENT).locator('[data-testid="ladder-row"]')).toHaveCount(3);
  await expect(ladderCell(page, M_LOW, 'yesBid')).toHaveText('47%');
  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'YES', price: '46' });
}

/** The page, the grid's event open in its tab with LOW selected, its rows shown. */
async function openGrid(page: Page, desk: FakeDesk): Promise<void> {
  setUpEvent(desk, GRID_EVENT, { low: G_LOW, mid: G_MID, one: G_ONE }, false);
  await page.goto('/');
  await openEvent(page, GRID_EVENT, G_LOW);
  await expect(gridCell(page, G_LOW, 'bid')).toHaveText('47%');
  await expectTicket(page, GRID_EVENT, { ticker: G_LOW, side: 'YES', price: '46' });
}

/** Lets the page finish what a click set going (React's commit, its effects and a re-render), so a check that nothing changed is not early. */
async function settle(page: Page, desk: FakeDesk): Promise<void> {
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  await desk.flush();
}

/** Nothing was placed: the page sent no `ticket-place`, and the fake core holds no order. */
function expectNothingPlaced(desk: FakeDesk): void {
  expect(sent(desk, 'ticket-place')).toHaveLength(0);
  expect(desk.core.trading.openOrders).toHaveLength(0);
}

test('a click on a ladder\'s YES bid fills the tab\'s ticket with buy YES at the bid, which stays when the book moves; nothing is placed', async ({ page, desk }) => {
  await openLadder(page, desk);
  const cell = ladderCell(page, M_LOW, 'yesBid');
  await expect(cell).toHaveAttribute('data-fills', 'yes');
  await expect(cell).toHaveAttribute('title', clickLine('YES', 47));
  await cell.click();

  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'YES', price: '47' });
  // The ladder stays in view beside the ticket.
  await expect(tabPart(page, EVENT, 'outcomes').getByTestId('ladder-table')).toBeVisible();
  const summary = ticketOf(page, EVENT).getByRole('group', { name: 'Order summary' });
  await expect(summary.getByText('Buy YES: 1 contract at 47¢')).toBeVisible();
  await desk.flush();
  expectNothingPlaced(desk);

  // The book moves to 48¢ / 52¢ (the ticket's book was 46¢ / 50¢). The ticket's price stays where the click put it (47¢, the ladder's cell; a
  // price following the book would read 46¢ before and 48¢ after).
  await expect(ticketOf(page, EVENT).getByRole('button', { name: 'Take: buy YES at 50¢, at most 53¢' })).toBeVisible();
  desk.core.setQuote(M_LOW, { yesBid: 4800, yesAsk: 5200, last: 5000 });
  // The ticket has seen the move: its Take is priced on the new best ask (52¢, at most 3 ticks through it on the 1¢ grid).
  await expect(ticketOf(page, EVENT).getByRole('button', { name: 'Take: buy YES at 52¢, at most 55¢' })).toBeVisible();
  await expect(ticketOf(page, EVENT).getByLabel('Price in cents')).toHaveValue('47');
  await expect(summary.getByText('Buy YES: 1 contract at 47¢')).toBeVisible();
  await desk.flush();
  expectNothingPlaced(desk);
});

// Each price cell's mapping: a bid buys that side at the bid; an ask buys the other side at what 100% less it leaves (the NO bid for a YES
// ask, the YES bid for a NO ask). M_LOW is YES 47¢ / 51¢, so its NO side is 49% / 53%.
const MAPPING: { cell: Cell; text: string; side: 'YES' | 'NO'; price: string }[] = [
  { cell: 'yesBid', text: '47%', side: 'YES', price: '47' },
  { cell: 'yesAsk', text: '51%', side: 'NO', price: '49' },
  { cell: 'noBid', text: '49%', side: 'NO', price: '49' },
  { cell: 'noAsk', text: '53%', side: 'YES', price: '47' },
];

for (const m of MAPPING) {
  test(`a click on a ladder's ${m.cell} (${m.text}) fills the ticket with buy ${m.side} at ${m.price}¢`, async ({ page, desk }) => {
    await openLadder(page, desk);
    const cell = ladderCell(page, M_LOW, m.cell);
    await expect(cell).toHaveText(m.text);
    await expect(cell).toHaveAttribute('data-fills', m.side.toLowerCase());
    await expect(cell).toHaveAttribute('title', clickLine(m.side, Number(m.price)));
    await cell.click();

    await expectTicket(page, EVENT, { ticker: M_LOW, side: m.side, price: m.price });
    await expect(ticketOf(page, EVENT).getByRole('group', { name: 'Order summary' }).getByText(`Buy ${m.side}: 1 contract at ${m.price}¢`)).toBeVisible();
    await desk.flush();
    expectNothingPlaced(desk);
  });
}

test('after a click on a YES ask the owner sets the size and presses Send: the preview shows, and exactly the order the click set is placed', async ({ page, desk }) => {
  await openLadder(page, desk);
  // The click selects M_MID as well as filling: the tab's ticket moves to it.
  await ladderCell(page, M_MID, 'yesAsk').click();
  // M_MID's YES ask is 36¢: buy NO at 64¢ (the NO bid).
  await expectTicket(page, EVENT, { ticker: M_MID, side: 'NO', price: '64' });
  const ticket = ticketOf(page, EVENT);
  await ticket.getByLabel('Contracts').fill('1');

  const summary = ticket.getByRole('group', { name: 'Order summary' });
  await expect(summary.getByText('Buy NO: 1 contract at 64¢')).toBeVisible();
  await expect(summary.getByText('Cost: up to $0.64 for 1 contract')).toBeVisible();
  // A resting order has no band line (fluffyfiesta's decision 28).
  await expect(summary.getByText(/band/i)).toHaveCount(0);
  await expect(summary.getByRole('alert')).toHaveCount(0);
  await desk.flush();
  expect(sent(desk, 'ticket-preview').length).toBeGreaterThan(0);
  expectNothingPlaced(desk);

  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  // Post-only is off in a new ticket (fluffyfiesta's decision 15, cut 4): the words don't say it rests whole.
  await expect(ticket.getByText('Placed: any part that did not fill at once rests until it fills or you cancel it.')).toBeVisible();
  const orders = ticket.getByRole('list', { name: 'improvedbroccoli\'s orders in this market' });
  await expect(orders.getByRole('listitem')).toHaveCount(1);
  // The order rests on the YES book, as Kalshi keeps it and the core reports it (ticket-service.ts): a YES sell at 36¢, the same as the NO buy at 64¢.
  await expect(orders.getByText('Sell YES 1 @ 36¢ (same as buy NO @ 64¢) · accepted')).toBeVisible();

  await desk.flush();
  const places = sent(desk, 'ticket-place');
  expect(places).toHaveLength(1);
  expect(places[0]).toMatchObject({ intent: { ticker: M_MID, side: 'no', action: 'buy', price: 6400, count: 100 }, postOnly: false });
  expect(desk.core.trading.openOrders).toHaveLength(1);
});

test('in the event grid, a click on a market\'s bid fills buy YES at the bid, and on its ask buy NO at 100% less the ask', async ({ page, desk }) => {
  await openGrid(page, desk);
  const bid = gridCell(page, G_LOW, 'bid');
  await expect(bid).toHaveAttribute('data-fills', 'yes');
  await expect(bid).toHaveAttribute('title', clickLine('YES', 47));
  await bid.click();
  await expectTicket(page, GRID_EVENT, { ticker: G_LOW, side: 'YES', price: '47' });
  await expect(tabPart(page, GRID_EVENT, 'outcomes').getByTestId('event-grid-body')).toBeVisible();

  const ask = gridCell(page, G_LOW, 'ask');
  await expect(ask).toHaveText('51%');
  await expect(ask).toHaveAttribute('data-fills', 'no');
  await expect(ask).toHaveAttribute('title', clickLine('NO', 49));
  await ask.click();
  await expectTicket(page, GRID_EVENT, { ticker: G_LOW, side: 'NO', price: '49' });
  await expect(ticketOf(page, GRID_EVENT).getByRole('group', { name: 'Order summary' }).getByText('Buy NO: 1 contract at 49¢')).toBeVisible();

  // Another market's bid from the grid: the tab's ticket moves to it.
  await gridCell(page, G_MID, 'bid').click();
  await expectTicket(page, GRID_EVENT, { ticker: G_MID, side: 'YES', price: '32' });
  await desk.flush();
  expectNothingPlaced(desk);
});

test('a ladder cell with no price (a one-sided book) fills nothing: no data-fills, and the click only selects the market, whose ticket follows its book', async ({ page, desk }) => {
  await openLadder(page, desk);
  const noAsk = ladderCell(page, M_ONE, 'yesAsk');
  const noNoBid = ladderCell(page, M_ONE, 'noBid');
  await expect(noAsk).not.toHaveAttribute('data-fills');
  await expect(noNoBid).not.toHaveAttribute('data-fills');
  await expect(noAsk).not.toHaveAttribute('title');
  // The side that has a price still fills: the YES bid and the NO ask (100% less the YES bid).
  await expect(ladderCell(page, M_ONE, 'yesBid')).toHaveAttribute('data-fills', 'yes');
  await expect(ladderCell(page, M_ONE, 'noAsk')).toHaveAttribute('data-fills', 'yes');

  // The click selects the row, so the ticket moves to ONE; with nothing to fill it holds the book's 14¢, not the ladder's 15¢.
  await noAsk.click();
  await expectTicket(page, EVENT, { ticker: M_ONE, side: 'YES', price: '14' });
  await noNoBid.click();
  await settle(page, desk);
  await expectTicket(page, EVENT, { ticker: M_ONE, side: 'YES', price: '14' });

  // A cell with a price fills it.
  await ladderCell(page, M_ONE, 'yesBid').click();
  await expectTicket(page, EVENT, { ticker: M_ONE, side: 'YES', price: '15' });
  await desk.flush();
  expectNothingPlaced(desk);
});

test('an event grid cell with no price (a one-sided book) fills nothing: no data-fills, and the ticket keeps the book\'s price', async ({ page, desk }) => {
  await openGrid(page, desk);
  const ask = gridCell(page, G_ONE, 'ask');
  await expect(ask).not.toHaveAttribute('data-fills');
  await expect(gridCell(page, G_ONE, 'bid')).toHaveAttribute('data-fills', 'yes');
  await ask.click();
  await settle(page, desk);
  await expectTicket(page, GRID_EVENT, { ticker: G_ONE, side: 'YES', price: '14' });
  await desk.flush();
  expectNothingPlaced(desk);
});

test('a click on another market replaces the market and the whole form; a click on the same market\'s other side replaces the side, the action and the price, and keeps the count', async ({ page, desk }) => {
  await openLadder(page, desk);
  await ladderCell(page, M_LOW, 'yesBid').click();
  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'YES', price: '47' });
  // The owner changes the form: Sell, another price, 2 contracts.
  const ticket = ticketOf(page, EVENT);
  await ticket.getByRole('group', { name: 'Action' }).getByRole('button', { name: 'Sell', exact: true }).click();
  await typePrice(ticket, '45');
  await ticket.getByLabel('Contracts').fill('2');
  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'YES', action: 'Sell', price: '45', count: '2' });

  // Another market: the ticket moves to it, with a fresh form holding the click's order (the count back to 1).
  await ladderCell(page, M_MID, 'yesAsk').click();
  await expectTicket(page, EVENT, { ticker: M_MID, side: 'NO', price: '64', count: '1' });

  // The owner changes this form too, then clicks the same market's YES bid: YES, Buy and 32¢ replace them; the count typed stays.
  await ticket.getByRole('group', { name: 'Action' }).getByRole('button', { name: 'Sell', exact: true }).click();
  await typePrice(ticket, '60');
  await ticket.getByLabel('Contracts').fill('2');
  await expectTicket(page, EVENT, { ticker: M_MID, side: 'NO', action: 'Sell', price: '60', count: '2' });
  await ladderCell(page, M_MID, 'yesBid').click();
  await expectTicket(page, EVENT, { ticker: M_MID, side: 'YES', action: 'Buy', price: '32', count: '2' });
  // And the same market's NO bid (64%): buy NO at 64¢ again, the count still kept.
  await ladderCell(page, M_MID, 'noBid').click();
  await expectTicket(page, EVENT, { ticker: M_MID, side: 'NO', action: 'Buy', price: '64', count: '2' });
  await desk.flush();
  expectNothingPlaced(desk);
});

// Rule 5 (docs/screen.md): a click on a price fills the same tab's ticket, and a ticket never carries a price or size to another market.
test('with two event tabs, a price click in the first tab\'s ladder fills only the first tab\'s ticket; the second tab\'s ticket is untouched', async ({ page, desk }) => {
  const otherSeries = 'KXFAKELU';
  const other = `${otherSeries}-26NOV22`;
  const o1 = `${other}-LOW`;
  const o2 = `${other}-MID`;
  setUpEvent(desk, EVENT, { low: M_LOW, mid: M_MID, one: M_ONE }, true);
  // The second event's markets: YES 20¢ / 24¢ in the catalog (the ticket's book), 21¢ / 25¢ in the ladder.
  desk.core.addMarket({ ticker: o1, title: 'Fake other low', eventTicker: other, yesBid: 2000, yesAsk: 2400, last: 2200 });
  desk.core.addMarket({ ticker: o2, title: 'Fake other mid', eventTicker: other, yesBid: 6000, yesAsk: 6400, last: 6200 });
  desk.core.events.set(
    other,
    eventView(
      other,
      [
        { ticker: o1, label: 'Low', yesBid: 2100, yesAsk: 2500, strikeLo: 10, strikeHi: 20 },
        { ticker: o2, label: 'Mid', yesBid: 6100, yesAsk: 6500, strikeLo: 20, strikeHi: 30 },
      ],
      { seriesTicker: otherSeries },
    ),
  );
  await page.goto('/');
  await openEvent(page, EVENT, M_LOW);
  // The opposite of the default (which replaces): the second event gets a tab of its own.
  await openEvent(page, other, o1, { override: true });
  await expect(stripTab(page, EVENT)).toContainText(M_LOW);
  await expectTicket(page, other, { ticker: o1, side: 'YES', price: '20' });

  // In the first tab a click on a price fills that tab's ticket.
  await stripTab(page, EVENT).click();
  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'YES', price: '46' });
  await ladderCell(page, M_LOW, 'yesAsk').click();
  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'NO', price: '49' });

  // The second tab's ticket still holds its own book's price, and the first tab's order isn't in it.
  await stripTab(page, other).click();
  await expectTicket(page, other, { ticker: o1, side: 'YES', price: '20' });
  await expect(ticketOf(page, other).getByRole('group', { name: 'Order summary' }).getByText('Buy YES: 1 contract at 20¢')).toBeVisible();
  await expect(tabPart(page, other, 'ticket').getByText('at 49¢')).toHaveCount(0);

  // A click in the second tab fills the second tab's ticket, and the first keeps what its own click set.
  await bidCell(page, other, o2).click();
  await expectTicket(page, other, { ticker: o2, side: 'YES', price: '61' });
  await expect(stripTab(page, other)).toContainText(o2); // the label follows the market selected
  await stripTab(page, EVENT).click();
  await expectTicket(page, EVENT, { ticker: M_LOW, side: 'NO', price: '49' });
  await desk.flush();
  expectNothingPlaced(desk);
});

/** The YES bid cell of a market in an event's ladder. */
function bidCell(page: Page, event: string, ticker: string): Locator {
  return tabPart(page, event, 'outcomes').locator(`[data-testid="ladder-row"][data-ticker="${ticker}"] [data-column="yesBid"]`);
}
