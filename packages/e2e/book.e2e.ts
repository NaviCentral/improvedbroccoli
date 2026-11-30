import type { Locator, Page } from '@playwright/test';
import type { LiveBook } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, tabPart, test } from './fixtures';
import { openSingleMarket, ticketOf } from './trade-setup';

// The Book section of an event's tab (OrderBook.tsx, order-book-model.ts, book-format.ts, ladder.ts), against the fake core (KaDesk's decision 62). Prices
// are dollars as the quote's are ($0.42), sizes are contracts (a qty of 1000 is 10), the totals run from the best price outwards, asks sit above
// the spread (the highest first) and bids below it (the best first). The NO switch shows $1 minus each YES price with the sides swapped.
// Each test adds its own made-up market. Rows are read cell by cell (the price, the size, the total), as the page lays them out.

/** A level: the price in $0.0001 units, the size in 0.01-contract units. */
const level = (price: number, qty: number) => ({ price, qty });

/** A sound book: synced, reliable, available. */
function book(bids: Array<{ price: number; qty: number }>, asks: Array<{ price: number; qty: number }>, flags: Partial<Pick<LiveBook, 'synced' | 'reliable' | 'unavailable'>> = {}): LiveBook {
  return { bids, asks, synced: true, reliable: true, unavailable: false, ...flags };
}

// Bids 42¢ (10), 41¢ (25), 40¢ (5); asks 46¢ (8), 47¢ (15), 50¢ (3).
const YES_BIDS = [level(4200, 1000), level(4100, 2500), level(4000, 500)];
const YES_ASKS = [level(4600, 800), level(4700, 1500), level(5000, 300)];

/** Every market here is the only one of this event: the tab selects it, and its Book and Ticket sections follow it. */
const EVENT = 'KXFAKE-26NOV22';

/** Adds the market (a book of its own) and its event, opens the event's tab and waits for its Book section's order book. */
async function watchMarket(page: Page, desk: FakeDesk, ticker: string, spec: { book?: LiveBook | null; yesBid?: number | null; yesAsk?: number | null; heard?: boolean } = {}): Promise<void> {
  await openSingleMarket(page, desk, ticker, { yesBid: 4200, yesAsk: 4600, last: 4400, book: book(YES_BIDS, YES_ASKS), ...spec });
  await expect(orderBook(page)).toBeVisible();
}

const bookPart = (page: Page): Locator => tabPart(page, EVENT, 'book');
const orderBook = (page: Page): Locator => bookPart(page).getByRole('region', { name: 'Order book' });
const ladder = (page: Page): Locator => orderBook(page).getByTestId('ladder');
/** The book's own status line under a drawn book. */
const bookStatus = (page: Page): Locator => bookPart(page).getByTestId('book-status');

/** The rows of a side as the page shows them, top to bottom: [price, size, total]. */
function rows(page: Page, side: 'ask' | 'bid'): Promise<string[][]> {
  return bookPart(page).getByTestId(`ladder-${side}`).evaluateAll((els) => els.map((el) => Array.from(el.querySelectorAll(':scope > span')).map((s) => s.textContent ?? '')));
}

test('the book of a market shows its levels in YES terms: prices, sizes, running totals, the spread and the mid', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B10');
  await expect(ladder(page)).toBeVisible();
  await expect(ladder(page)).toHaveAttribute('data-side', 'yes');
  await expect(orderBook(page).getByText('Price (yes)')).toBeVisible();

  // Asks above the spread, the highest first, the best (46¢) next to it; the total of a row counts it and every row nearer the spread.
  await expect.poll(() => rows(page, 'ask')).toEqual([
    ['$0.50', '3', '26'],
    ['$0.47', '15', '23'],
    ['$0.46', '8', '8'],
  ]);
  // Bids below it, the best (42¢) first.
  await expect.poll(() => rows(page, 'bid')).toEqual([
    ['$0.42', '10', '10'],
    ['$0.41', '25', '35'],
    ['$0.40', '5', '40'],
  ]);
  // Each side's label carries the side's total as shown.
  await expect(bookPart(page).getByTestId('ladder-label-ask')).toHaveText('Asks · 26');
  await expect(bookPart(page).getByTestId('ladder-label-bid')).toHaveText('Bids · 40');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Spread $0.04');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Mid $0.44');
  // A sound book on a live feed says nothing under it and is not greyed.
  await expect(bookStatus(page)).toHaveCount(0);
  await expect(ladder(page)).toHaveAttribute('data-soft', 'false');
  await expect(ladder(page)).toHaveAttribute('data-stale', 'false');
  // The YES chip is pressed.
  const switchGroup = orderBook(page).getByRole('group', { name: 'Order book prices' });
  await expect(switchGroup.getByRole('button', { name: 'YES', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(switchGroup.getByRole('button', { name: 'NO', exact: true })).toHaveAttribute('aria-pressed', 'false');
});

test('the book fills its section, shows whole contracts and keeps the exact size in the cell\'s title', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B23', { book: book([level(4200, 1411748), level(4100, 50)], [level(4600, 3370)]) });
  await expect.poll(() => rows(page, 'bid')).toEqual([
    ['$0.42', '14,117', '14,117'],
    ['$0.41', '<1', '14,117'],
  ]);
  await expect(bookPart(page).getByTestId('ladder-bid').first().locator('span').nth(1)).toHaveAttribute('title', '14,117.48');
  await expect(bookPart(page).getByTestId('ladder-ask').first().locator('span').nth(1)).toHaveAttribute('title', '33.7');
  const widths = await Promise.all([ladder(page).boundingBox(), bookPart(page).boundingBox()]);
  expect(widths[0]!.width).toBeGreaterThan(widths[1]!.width * 0.8);
});

test('the NO switch shows NO terms: $1 minus each YES price, the bids and asks swapped, and YES brings the book back', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B11');
  await expect.poll(() => rows(page, 'bid')).toHaveLength(3);
  const switchGroup = orderBook(page).getByRole('group', { name: 'Order book prices' });
  await switchGroup.getByRole('button', { name: 'NO', exact: true }).click();

  await expect(ladder(page)).toHaveAttribute('data-side', 'no');
  await expect(orderBook(page).getByText('Price (no)')).toBeVisible();
  await expect(switchGroup.getByRole('button', { name: 'NO', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(switchGroup.getByRole('button', { name: 'YES', exact: true })).toHaveAttribute('aria-pressed', 'false');
  // NO asks are the YES bids at $1 minus their price (58¢ best, then 59¢ and 60¢); NO bids are the YES asks (54¢ best, then 53¢ and 50¢).
  await expect.poll(() => rows(page, 'ask')).toEqual([
    ['$0.60', '5', '40'],
    ['$0.59', '25', '35'],
    ['$0.58', '10', '10'],
  ]);
  await expect.poll(() => rows(page, 'bid')).toEqual([
    ['$0.54', '8', '8'],
    ['$0.53', '15', '23'],
    ['$0.50', '3', '26'],
  ]);
  await expect(bookPart(page).getByTestId('ladder-label-ask')).toHaveText('Asks · 40');
  await expect(bookPart(page).getByTestId('ladder-label-bid')).toHaveText('Bids · 26');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Spread $0.04');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Mid $0.56');

  await switchGroup.getByRole('button', { name: 'YES', exact: true }).click();
  await expect(ladder(page)).toHaveAttribute('data-side', 'yes');
  await expect.poll(() => rows(page, 'ask')).toEqual([
    ['$0.50', '3', '26'],
    ['$0.47', '15', '23'],
    ['$0.46', '8', '8'],
  ]);
});

test('a push that changes the book updates the ladder: new levels, a new spread, the old levels gone', async ({ page, desk }) => {
  const ticker = 'KXFAKE-26NOV22-B12';
  await watchMarket(page, desk, ticker);
  await expect.poll(() => rows(page, 'bid')).toHaveLength(3);

  desk.core.setQuote(ticker, { yesBid: 4300, yesAsk: 4500, book: book([level(4300, 700)], [level(4500, 900), level(4800, 100)]) });

  await expect.poll(() => rows(page, 'bid')).toEqual([['$0.43', '7', '7']]);
  await expect.poll(() => rows(page, 'ask')).toEqual([
    ['$0.48', '1', '10'],
    ['$0.45', '9', '9'],
  ]);
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Spread $0.02');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Mid $0.44');
  await expect(bookPart(page).getByTestId('ladder-label-ask')).toHaveText('Asks · 10');
  await expect(bookPart(page).getByTestId('ladder-label-bid')).toHaveText('Bids · 7');
});

test('a side with no levels says "no bids" or "no asks", never a price', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B13', { yesBid: null, book: book([], [level(4600, 800)]) });
  await expect.poll(() => rows(page, 'ask')).toEqual([['$0.46', '8', '8']]);
  await expect(bookPart(page).getByTestId('ladder-bid')).toHaveCount(0);
  await expect(orderBook(page).getByText('no bids', { exact: true })).toBeVisible();
  await expect(bookPart(page).getByTestId('ladder-label-bid')).toHaveText('Bids · none');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('Spread –');
});

test('a placeholder level at $0 or $1 is not shown as an order', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B14', { book: book([level(4200, 1000), level(0, 500)], [level(4600, 800), level(10000, 500)]) });
  await expect.poll(() => rows(page, 'bid')).toEqual([['$0.42', '10', '10']]);
  await expect.poll(() => rows(page, 'ask')).toEqual([['$0.46', '8', '8']]);
});

test('a book that is not in sync shows "book resyncing" and the ladder greyed', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B15', { book: book(YES_BIDS, YES_ASKS, { synced: false }) });
  await expect(bookStatus(page)).toHaveText('book resyncing');
  await expect(ladder(page)).toHaveAttribute('data-soft', 'true');
  // The old levels are still shown, plainly not to be trusted.
  await expect.poll(() => rows(page, 'bid')).toHaveLength(3);
});

test('an unreliable book shows "book unreliable: do not trade on it"', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B16', { book: book(YES_BIDS, YES_ASKS, { reliable: false }) });
  await expect(bookStatus(page)).toHaveText('book unreliable: do not trade on it');
  await expect(ladder(page)).toHaveAttribute('data-soft', 'true');
});

test('a crossed book shows "crossed book" in the spread and "book crossed: do not trade on it"', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B17', { book: book([level(4800, 1000)], [level(4600, 800)]) });
  await expect(bookStatus(page)).toHaveText('book crossed: do not trade on it');
  await expect(bookPart(page).getByTestId('ladder-spread')).toContainText('crossed book');
  await expect(bookPart(page).getByTestId('ladder-spread')).not.toContainText('Mid');
});

test('a book Kalshi sent none for shows its words and no ladder', async ({ page, desk }) => {
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B18', { book: book([], [], { unavailable: true, synced: false }) });
  await expect(bookStatus(page)).toHaveText('Kalshi sent no order book for this market.');
  await expect(bookPart(page).getByTestId('ladder')).toHaveCount(0);
});

test('a book that has not come is "waiting", never empty', async ({ page, desk }) => {
  // The market has a quote (so the order book's section shows) but no book yet.
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B19', { book: null });
  await expect(bookStatus(page)).toHaveText('Waiting for the order book.');
  await expect(bookPart(page).getByTestId('ladder')).toHaveCount(0);
  await expect(orderBook(page).getByText('no bids')).toHaveCount(0);
  await expect(orderBook(page).getByText('no asks')).toHaveCount(0);
});

test('a book that is created but not filled is "waiting" too, then the first snapshot fills it', async ({ page, desk }) => {
  const ticker = 'KXFAKE-26NOV22-B20';
  await watchMarket(page, desk, ticker, { book: book([], [], { synced: false }) });
  await expect(bookStatus(page)).toHaveText('Waiting for the order book.');
  await expect(bookPart(page).getByTestId('ladder')).toHaveCount(0);

  desk.core.setQuote(ticker, { book: book(YES_BIDS, YES_ASKS) });
  await expect.poll(() => rows(page, 'bid')).toHaveLength(3);
  await expect(bookStatus(page)).toHaveCount(0);
});

test('a feed that is not live greys the book with its not-live words, and the ticket cannot send', async ({ page, desk }) => {
  const ticker = 'KXFAKE-26NOV22-B21';
  await watchMarket(page, desk, ticker);
  const ticket = ticketOf(page, EVENT);
  const send = ticket.getByRole('button', { name: 'Send', exact: true });
  // While the feed is live the ticket can send (a preview came back ok).
  await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
  await expect(send).toBeEnabled();
  await expect(bookStatus(page)).toHaveCount(0);

  desk.core.setFeed('reconnecting', 'the feed dropped');

  await expect(bookStatus(page)).toHaveText('The live feed is not live: this book may be old.');
  await expect(ladder(page)).toHaveAttribute('data-stale', 'true');
  // The old levels stay on screen (greyed): they are not dropped.
  await expect.poll(() => rows(page, 'bid')).toHaveLength(3);
  // The ticket cannot send while the feed is not live: Send goes off, and pressing it anyway places nothing.
  await expect(send).toBeDisabled();
  await send.click({ force: true });
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'ticket-place')).toHaveLength(0);
  expect(desk.core.trading.openOrders).toHaveLength(0);

  // The feed is back: the words go and the book is trusted again.
  desk.core.setFeed('live', 'connected');
  await expect(bookStatus(page)).toHaveCount(0);
  await expect(ladder(page)).toHaveAttribute('data-stale', 'false');
});

test('a feed that was never live when the market is watched shows the same words from the start', async ({ page, desk }) => {
  desk.core.setFeed('connecting', 'connecting');
  await watchMarket(page, desk, 'KXFAKE-26NOV22-B22');
  await expect(bookStatus(page)).toHaveText('The live feed is not live: this book may be old.');
  await expect(ladder(page)).toHaveAttribute('data-stale', 'true');
  await expect(ticketOf(page, EVENT).getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
});

// A market the core never answers for: the Book section says it is waiting, then, after the live subscription's silence (8 s), that the ticker may not be a
// market. The tab's second market is selected from its ladder under a clock the test holds still, so the silence is counted in exact page milliseconds, not
// against real time; the fake core's own timers are on Node's real clock (docs/screen.md, "Testing the window").
test('a market that stays silent says it may not exist after the live subscription\'s silence (8 s), not before', async ({ page, desk }) => {
  const series = 'KXFAKES';
  const event = `${series}-26NOV22`;
  const heard = `${event}-AAA`;
  const silent = `${event}-BBB`;
  desk.core.addMarket({ ticker: heard, eventTicker: event, yesBid: 4200, yesAsk: 4600, last: 4400 });
  desk.core.addMarket({ ticker: silent, eventTicker: event, yesBid: 3000, yesAsk: 3400, last: 3200 });
  desk.core.events.set(
    event,
    eventView(
      event,
      [
        { ticker: heard, label: 'First', yesBid: 4200, yesAsk: 4600, strikeLo: 10, strikeHi: 20 },
        { ticker: silent, label: 'Second', yesBid: 3000, yesAsk: 3400, strikeLo: 20, strikeHi: 30 },
      ],
      { seriesTicker: series },
    ),
  );
  await page.clock.install();
  await page.goto('/');
  await openEvent(page, heard);
  await expect(eventTab(page, event)).toBeVisible();
  await expect(tabPart(page, event, 'book').getByRole('region', { name: 'Order book' })).toBeVisible();
  await page.clock.pauseAt(new Date(Date.now() + 2_000));
  desk.core.silent = true;
  await tabPart(page, event, 'outcomes').locator(`[data-testid="ladder-row"][data-ticker="${silent}"]`).click();
  const note = tabPart(page, event, 'book').getByTestId('book-note');
  await expect(note).toHaveText('Waiting for the first update.');

  // One millisecond short of the silence (SILENCE_MS, 8000 in watch-market.ts): still waiting.
  await page.clock.runFor(7_999);
  await expect(note).toHaveText('Waiting for the first update.');

  // The last millisecond: the words come.
  await page.clock.runFor(1);
  await expect(note).toHaveText("No data came for this ticker. Check it is a market's ticker, not an event's: a market adds a suffix, such as -IND or -T50.");
});
