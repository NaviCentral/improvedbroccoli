// Orders from the chart (plan step 6, fluffyfiesta's decision 29 point 2; packages/ui/src/ticket/chart-intent.ts, packages/ui/src/chart/CandleChart.tsx), in an
// event tab against the fake core (KaDesk's decision 62). Unarmed, a click on the plot only fills the ticket; armed (the chart's One-click
// chip), a click below the bid buys YES there and one above the ask buys NO, previewed and then placed at once; inside the spread it is
// refused with a note; a double click places once; a drag of an own order's line moves it (one ticket-amend, at the YES price a click at that
// height gives), and one released over the price axis moves nothing; its cross cancels it on the release, never the press (a press that strays
// does nothing, and a double click cancels once), and two crosses that overlap act on neither; armed, a press within reach of a line placed
// elsewhere or the position, or one that wanders and comes back, places nothing; the status line's ONE-CLICK marker disarms, and a reload
// starts disarmed; an armed ladder price cell places once. The chart is a canvas and
// exposes no price hook, so a price's height is measured from the axis as drawn: the scale is the whole 0 to 100% (as chart.e2e.ts sets it),
// and the bars' wicks end at two known prices, so their topmost and bottommost rows fix the scale. Clicks land mid-cent, so the rounding the
// rule does is what is asserted, with half a cent of room either way. Synthetic tickers only; no sleeps (waiting assertions and polls).
import type { Bar, KillSwitchState, UiToCore } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import type { Page } from '@playwright/test';
import { expect, openEvent, tabPart, test } from './fixtures';
import { addSingleMarketEvent, eventOf, ticketOf } from './trade-setup';

/** YES 40¢ / 60¢: a click below 40% is a YES bid, above 60% a NO bid, between them refused. */
const MARKET = 'KXFAKECO-26NOV22-T50';
const EVENT = eventOf(MARKET);
const BID = 4000;
const ASK = 6000;

/** Every stop clear (one-click.ts, `oneClickStopsFromStatus`): the kill switch armed, no order group tripped, unlocked, production orders on, the core ready. */
const ARMED_KS: KillSwitchState = { latched: false, saving: false, triggerPending: false, rearming: false };
test.use({
  deskOptions: {
    environment: 'production',
    killSwitch: ARMED_KS,
    tradingLock: { locked: false, saving: false },
    orderGroups: { shards: [{ exchangeIndex: 0, state: 'live' }] },
    productionOrders: { on: true, saving: false },
  },
});

/** The page's key for the price axis choice (chart-scale.ts): 'full' is 0 to 100%. */
const SCALE_KEY = 'improvedbroccoli.chart.scale';
const INTERVAL = 15;
/** The bars' open and close ($0.0001): their wicks reach 1% beyond, to 9% and 91%, so every price clicked lies between two measured ones. */
const LOW_BAR = 1000;
const HIGH_BAR = 9000;

/** Bars from 10% to 90%, wicks 9% to 91%: the scale has data to map, and the wicks' ends are two known prices to measure the axis by. */
function bars(count: number): Bar[] {
  const step = INTERVAL * 60;
  const last = Math.floor(Date.now() / 1000 / step) * step;
  const none = { open: null, high: null, low: null, close: null };
  return Array.from({ length: count }, (_, i) => ({
    time: last - (count - i) * step,
    open: LOW_BAR,
    high: HIGH_BAR + 100,
    low: LOW_BAR - 100,
    close: HIGH_BAR,
    previous: LOW_BAR,
    volume: 500,
    bid: none,
    ask: none,
    openInterest: 50_000,
  }));
}

type Sent<T extends UiToCore['type']> = Extract<UiToCore, { type: T }>;
const sent = <T extends UiToCore['type']>(desk: FakeDesk, type: T): Sent<T>[] => desk.core.received.filter((m): m is Sent<T> => m.type === type);

const candles = (page: Page) => tabPart(page, EVENT, 'candles');
const chip = (page: Page) => candles(page).getByTestId('one-click-chip');
const marker = (page: Page) => page.getByTestId('one-click-marker');
const ownerLines = (page: Page) => candles(page).getByTestId('chart-owner-lines').locator('li');

/** The market and its event (a quote, a book, the bars), the axis at 0 to 100%, the page loaded and the event open with its ticket shown. */
async function open(page: Page, desk: FakeDesk): Promise<Pane> {
  addSingleMarketEvent(desk, MARKET, { yesBid: BID, yesAsk: ASK });
  desk.core.pageData.setCandles(MARKET, INTERVAL, bars(300));
  await page.addInitScript((key) => window.localStorage.setItem(key, 'full'), SCALE_KEY);
  await page.goto('/');
  await openEvent(page, MARKET);
  await expect(ticketOf(page, EVENT)).toBeVisible();
  await expect(candles(page).getByTestId('candle-chart')).toBeVisible();
  // The candles are drawn once the plot's canvas holds colour, so the scale is set.
  await expect.poll(() => plotColour(page), { message: 'the chart draws its candles' }).toBeGreaterThan(100);
  return pane(page);
}

/** How many pixels of the chart's canvases are coloured (the candles'). */
async function plotColour(page: Page): Promise<number> {
  return candles(page)
    .getByTestId('candle-chart')
    .evaluate((el) => {
      let n = 0;
      for (const c of Array.from(el.querySelectorAll('canvas'))) {
        const ctx = c.getContext('2d');
        if (!ctx || c.width === 0 || c.height === 0) continue;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 0; i < d.length; i += 4) if (d[i + 3]! > 0 && Math.max(d[i]!, d[i + 1]!, d[i + 2]!) - Math.min(d[i]!, d[i + 1]!, d[i + 2]!) > 40) n++;
      }
      return n;
    });
}

/** The pane on the page: its box (CSS px; the largest canvas in the chart, the axes' being narrower or shorter) and the page y of a view price. */
interface Pane {
  left: number;
  top: number;
  width: number;
  y: (p: number) => number;
  /** The same scale on the pane's box as it is now. */
  again: () => Promise<Pane>;
}

/**
 * Measures the pane: the topmost and bottommost coloured rows above the volume bars are the wicks' ends, 91% and 9% (before any order's line is
 * drawn), and the price scale is linear between them, so a price's height is read from the axis as drawn rather than from the library's margins.
 */
async function pane(page: Page): Promise<Pane> {
  const m = await candles(page)
    .getByTestId('candle-chart')
    .evaluate((el) => {
      const canvases = Array.from(el.querySelectorAll('canvas'));
      let box = { left: 0, top: 0, width: 0, height: 0 };
      for (const c of canvases) {
        const r = c.getBoundingClientRect();
        if (r.width * r.height > box.width * box.height) box = { left: r.left, top: r.top, width: r.width, height: r.height };
      }
      let first = Infinity;
      let last = -Infinity;
      for (const c of canvases) {
        const r = c.getBoundingClientRect();
        if (r.width !== box.width || r.height !== box.height) continue;
        const ctx = c.getContext('2d');
        if (!ctx || c.width === 0 || c.height === 0) continue;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        const scale = c.height / r.height;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3]! === 0 || Math.max(d[i]!, d[i + 1]!, d[i + 2]!) - Math.min(d[i]!, d[i + 1]!, d[i + 2]!) <= 40) continue;
          const row = Math.floor(i / 4 / c.width) / scale;
          if (row > 0.78 * r.height) continue;
          first = Math.min(first, row);
          last = Math.max(last, row);
        }
      }
      return { ...box, first, last };
    });
  expect(Number.isFinite(m.first) && Number.isFinite(m.last) && m.last - m.first > 20, 'the wicks are drawn and measurable').toBe(true);
  const hi = (HIGH_BAR + 100) / 100;
  const lo = (LOW_BAR - 100) / 100;
  // A row's pixel covers [row, row + 1): the wick's ends are measured to the middle of their pixels.
  const fHi = (m.first + 0.5) / m.height;
  const fLo = (m.last + 0.5) / m.height;
  const at = (b: Box): Pane => ({ left: b.left, top: b.top, width: b.width, y: (p) => b.top + b.height * (fHi + ((hi - p) / (hi - lo)) * (fLo - fHi)), again: () => paneBox(page).then(at) });
  return at(m);
}

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The pane's box now (the page's layout may have moved it since it was measured, as an order's rows appear). */
async function paneBox(page: Page): Promise<Box> {
  return candles(page)
    .getByTestId('candle-chart')
    .evaluate((el) => {
      let box = { left: 0, top: 0, width: 0, height: 0 };
      for (const c of Array.from(el.querySelectorAll('canvas'))) {
        const r = c.getBoundingClientRect();
        if (r.width * r.height > box.width * box.height) box = { left: r.left, top: r.top, width: r.width, height: r.height };
      }
      return box;
    });
}

/** Clicks the plot at view price `p`, in the middle of the pane's width (clear of the crosses at its left edge). */
async function clickAt(page: Page, box: Pane, p: number, clickCount = 1): Promise<void> {
  await page.mouse.click(box.left + box.width / 2, box.y(p), { clickCount });
}

async function arm(page: Page): Promise<void> {
  await expect(chip(page)).toBeEnabled();
  await chip(page).click();
  await expect(chip(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(marker(page)).toBeVisible();
  await expect(marker(page)).toHaveText('ONE-CLICK');
}

/** The ticket reads side `side` (YES or NO), Buy and the price box `price`. */
async function expectTicket(page: Page, side: 'YES' | 'NO', price: string): Promise<void> {
  const ticket = ticketOf(page, EVENT);
  await expect(ticket.getByRole('group', { name: 'Side' }).getByRole('button', { name: side, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(ticket.getByRole('group', { name: 'Action' }).getByRole('button', { name: 'Buy', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(ticket.getByLabel('Price in cents')).toHaveValue(price);
}

test('unarmed, a click below the market fills the ticket (YES at the rounded-down price) and one above fills NO; neither sends a ticket-place', async ({ page, desk }) => {
  const box = await open(page, desk);
  await expect(chip(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(marker(page)).toHaveCount(0);

  await clickAt(page, box, 20.5);
  await expectTicket(page, 'YES', '20');
  // The chart says what the click did (the owner's checkpoint: a fill was otherwise unseen on the chart).
  await expect(candles(page).getByTestId('chart-order-note')).toHaveText('Ticket set: buy YES at 20¢; nothing sent.');
  await clickAt(page, box, 80.5);
  await expectTicket(page, 'NO', '19');
  await expect(candles(page).getByTestId('chart-order-note')).toHaveText('Ticket set: buy NO at 19¢; nothing sent.');
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(0);
});

test('armed, a click below the bid places one buy of YES at the rounded-down price, with the ticket\'s count and post-only off; one above the ask places one buy of NO', async ({ page, desk }) => {
  const box = await open(page, desk);
  await arm(page);

  await clickAt(page, box, 20.5);
  await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
  expect(sent(desk, 'ticket-place')[0]).toMatchObject({ intent: { ticker: MARKET, side: 'yes', action: 'buy', price: 2000, count: 100 }, postOnly: false });
  await expect.poll(() => desk.core.trading.openOrders.length).toBe(1);

  await clickAt(page, box, 80.5);
  await expect.poll(() => sent(desk, 'ticket-place').length).toBe(2);
  expect(sent(desk, 'ticket-place')[1]).toMatchObject({ intent: { ticker: MARKET, side: 'no', action: 'buy', price: 1900, count: 100 }, postOnly: false });
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(2);
});

test('armed with post-only on, the click\'s place carries post-only', async ({ page, desk }) => {
  const box = await open(page, desk);
  await ticketOf(page, EVENT).getByRole('checkbox', { name: 'Post-only' }).check();
  await arm(page);
  await clickAt(page, box, 30.5);
  await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
  expect(sent(desk, 'ticket-place')[0]).toMatchObject({ intent: { ticker: MARKET, side: 'yes', action: 'buy', price: 3000, count: 100 }, postOnly: true });
});

test('armed, a click inside the spread shows the note and sends no ticket-place', async ({ page, desk }) => {
  const box = await open(page, desk);
  await arm(page);
  await clickAt(page, box, 50.5);
  const note = candles(page).getByTestId('chart-order-note');
  await expect(note).toHaveText('Inside the spread: click below the bid or above the ask.');
  // Seen, not only there: the element on top at the note's centre is the note (it was once painted under the chart's canvases, unseen).
  // `elementFromPoint` passes over an element with `pointer-events: none` (the status box has it, so clicks reach the chart), so the box takes
  // pointer events for the moment of the look, and gives them back.
  const onTop = await note.evaluate((el) => {
    const box = el.parentElement as HTMLElement;
    const was = box.style.pointerEvents;
    box.style.pointerEvents = 'auto';
    try {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && (hit === el || el.contains(hit));
    } finally {
      box.style.pointerEvents = was;
    }
  });
  expect(onTop).toBe(true);
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(0);
});

test('armed, a double click places one order, not two', async ({ page, desk }) => {
  const box = await open(page, desk);
  await arm(page);
  await clickAt(page, box, 20.5, 2);
  await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
  await expect.poll(() => desk.core.trading.openOrders.length).toBe(1);
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(1);
});

test('armed, a drag of an own order\'s line sends one ticket-amend at the new YES price, and its cross sends a ticket-cancel', async ({ page, desk }) => {
  let box = await open(page, desk);
  await arm(page);
  await clickAt(page, box, 20.5);
  await expect.poll(() => desk.core.trading.openOrders.length).toBe(1);
  const orderKey = (desk.core.trading.openOrders[0] as { orderKey: string }).orderKey;
  // The order's line is drawn (the screen reader's list of the chart's lines repeats it).
  await expect(ownerLines(page)).toHaveCount(1);

  // Press on the line (20%), drag down to 15.5% in steps, release: a YES bid's move rounds down.
  box = await box.again();
  const x = box.left + box.width / 2;
  await page.mouse.move(x, box.y(20));
  await page.mouse.down();
  await page.mouse.move(x, box.y(18), { steps: 4 });
  await page.mouse.move(x, box.y(15.5), { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => sent(desk, 'ticket-amend').length).toBe(1);
  // One amend of this order, its count kept, at the YES price a click at that height gives: 15.5% rounds down to 15¢. The pointer is read in
  // whole pixels, as a click is, so a drag's release no longer reads a cent below a click's (it moved the order to 14¢ before).
  const amend = sent(desk, 'ticket-amend')[0]!;
  expect(amend).toMatchObject({ orderKey, count: 100, price: 1500 });
  expect(sent(desk, 'ticket-place')).toHaveLength(1);

  // The cross: a 14 px box 2 px in from the pane's left edge, centred on the line, now at the amended price. Wait for the line to have moved there
  // (the fake moves the order on 'amended', and the account view's next push redraws the line).
  const cents = amend.price / 100;
  await expect.poll(async () => (await ownerLines(page).allTextContents()).join(' ')).toMatch(new RegExp(`\\b${cents}`));
  box = await box.again();
  await page.mouse.click(box.left + 2 + 7, box.y(cents));
  await expect.poll(() => sent(desk, 'ticket-cancel').length).toBe(1);
  expect(sent(desk, 'ticket-cancel')[0]).toMatchObject({ orderKey });
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(1);
  expect(sent(desk, 'ticket-amend')).toHaveLength(1);

  // A click at the drag's release height, disarmed (it fills the ticket), reads the same whole-cent YES price the move went to.
  await expect(ownerLines(page)).toHaveCount(0);
  await marker(page).click();
  await expect(marker(page)).toHaveCount(0);
  box = await steady(page, desk, box);
  await page.mouse.click(box.left + box.width / 2, box.y(15.5));
  await expectTicket(page, 'YES', String(amend.price / 100));
});

/** The cursor the page shows at (x, y): the computed cursor of the element under that point (the library sets it on the chart's root element, and the canvas inherits it). */
const cursorAt = (page: Page, x: number, y: number): Promise<string> =>
  page.evaluate(([cx, cy]) => {
    const el = document.elementFromPoint(cx, cy);
    return el ? getComputedStyle(el).cursor : '';
  }, [x, y] as [number, number]);

// The owner's note on the gate's run (2026-11-29): an order's line was hard to grab at a 4 px reach, and a press that missed it was a click.
test('armed, the cursor shows up and down arrows within 8 px of an own order\'s line, and a press 6 px off it drags it: one ticket-amend, nothing placed', async ({ page, desk }) => {
  const opened = await open(page, desk);
  await arm(page);
  const placed = await bidAt(page, desk, opened, 20);
  const box = placed.box;
  const x = box.left + box.width / 2;
  const y = box.y(20);

  await page.mouse.move(x, y + 12);
  await expect.poll(() => cursorAt(page, x, y + 12), { message: 'out of reach, no arrows' }).not.toBe('ns-resize');
  await page.mouse.move(x, y + 6);
  await expect.poll(() => cursorAt(page, x, y + 6), { message: 'within reach, up and down arrows' }).toBe('ns-resize');

  await page.mouse.down();
  await page.mouse.move(x, box.y(18), { steps: 4 });
  await page.mouse.move(x, box.y(15.5), { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => sent(desk, 'ticket-amend').length).toBe(1);
  expect(sent(desk, 'ticket-amend')[0]).toMatchObject({ orderKey: placed.orderKey, count: 100, price: 1500 });
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(1); // the bid's own place, and no other
});

/** The page x of a handle's centre: each box is 14 px square, its left side 2 px in from the pane's left edge (order-handles.ts). */
const handleX = (box: Pane): number => box.left + 2 + 7;

/** The pane once the page's layout holds still (an order's rows appearing or going move it): the messages delivered, then two reads alike. */
async function steady(page: Page, desk: FakeDesk, box: Pane): Promise<Pane> {
  await desk.flush();
  let last = '';
  await expect
    .poll(
      async () => {
        const now = JSON.stringify(await paneBox(page));
        const same = now === last;
        last = now;
        return same;
      },
      { message: 'the pane holds still', intervals: [50, 100, 250] },
    )
    .toBe(true);
  return box.again();
}

/** Armed: a click mid-cent places a YES bid at `cents`; waits for it to rest and its line to be drawn, and returns its key and the pane as it is then. */
async function bidAt(page: Page, desk: FakeDesk, box: Pane, cents: number): Promise<{ orderKey: string; box: Pane }> {
  const before = desk.core.trading.openOrders.length;
  await clickAt(page, box, cents + 0.5);
  await expect.poll(() => desk.core.trading.openOrders.length).toBe(before + 1);
  const orderKey = (desk.core.trading.openOrders[before] as { orderKey: string }).orderKey;
  await expect(ownerLines(page).filter({ hasText: new RegExp(`at ${cents}%$`) })).toHaveCount(1);
  return { orderKey, box: await steady(page, desk, box) };
}

test('a line\'s cross acts on its release: a press that moves off and is released elsewhere, or wanders back, cancels nothing; a press and release in place cancels', async ({ page, desk }) => {
  let box = await open(page, desk);
  await arm(page);
  const placed = await bidAt(page, desk, box, 20);
  box = placed.box;
  const x = handleX(box);
  const y = box.y(20);

  // The press alone sends nothing; moved 20 px down and released there, nothing either.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(0);
  await page.mouse.move(x, y + 20, { steps: 4 });
  await page.mouse.up();
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(0);

  // Pressed, moved 20 px down and back onto the cross, released there: it strayed, so nothing.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 20, { steps: 4 });
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.up();
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(0);
  await expect(ownerLines(page)).toHaveText(['Bid 1 at 20%']);

  // Pressed and released in place: one cancel of the order.
  await page.mouse.click(x, y);
  await expect.poll(() => sent(desk, 'ticket-cancel').length).toBe(1);
  expect(sent(desk, 'ticket-cancel')[0]).toMatchObject({ orderKey: placed.orderKey });
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(1);
});

test('two own orders\' crosses that overlap act on neither: a press and release in the shared band gives the note and sends no cancel', async ({ page, desk }) => {
  let box = await open(page, desk);
  await arm(page);
  const low = await bidAt(page, desk, box, 20);
  box = low.box;
  // The second bid a few cents up, its line close enough that the two 14 px boxes share a band at least 3 px tall. It is placed from the ticket,
  // not by an armed click (armed, a press within the 8 px reach of the 20¢ line grabs it): disarmed, a click fills the ticket, Send places it.
  const y20 = box.y(20);
  let cents = 21;
  while (y20 - box.y(cents) < 6) cents++;
  const gap = y20 - box.y(cents);
  expect(gap, `the ${cents}¢ line is ${gap.toFixed(1)} px from the 20¢ line, so their boxes overlap`).toBeLessThanOrEqual(11);
  await marker(page).click();
  await expect(marker(page)).toHaveCount(0);
  await clickAt(page, box, cents + 0.5);
  await expectTicket(page, 'YES', String(cents));
  await ticketOf(page, EVENT).getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => desk.core.trading.openOrders.length).toBe(2);
  // The lines alone (the list repeats the chart's note too, here the fill's "Ticket set: …").
  await expect(ownerLines(page).filter({ hasText: /^Bid / })).toHaveText([`Bid 1 at ${cents}%`, 'Bid 1 at 20%']);
  box = await steady(page, desk, box);
  await arm(page);

  // Midway between the two lines: inside both boxes.
  const x = handleX(box);
  const mid = (box.y(20) + box.y(cents)) / 2;
  await page.mouse.click(x, mid);
  await expect(candles(page).getByTestId('chart-order-note')).toHaveText('Two handles overlap here: zoom in or use the ticket.');
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(0);

  // Below the shared band, inside the 20¢ box alone: that order's cancel only.
  await page.mouse.click(x, box.y(20) + 7 - gap / 2);
  await expect.poll(() => sent(desk, 'ticket-cancel').length).toBe(1);
  expect(sent(desk, 'ticket-cancel')[0]).toMatchObject({ orderKey: low.orderKey });
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(1);
});

test('armed, a press and release within reach of a line that isn\'t the owner\'s own (an order placed elsewhere, the position) places nothing', async ({ page, desk }) => {
  let box = await open(page, desk);
  await arm(page);
  // A YES bid at 25¢ placed on Kalshi's site, and 1 YES bought at 30¢: both lines below the bid, where a click would buy YES.
  desk.core.trading.addElsewhere({ ticker: MARKET, side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' });
  desk.core.trading.setPosition(MARKET, 100, 300_000);
  await expect(ownerLines(page)).toHaveText(['Position 1 YES @ 30¢ at 30%', 'Bid 1 · elsewhere at 25%']);
  box = await steady(page, desk, box);

  // 6 px below each line (within the 8 px reach, past the old 4 px), in the middle of the pane's width (clear of the handles).
  const x = box.left + box.width / 2;
  await page.mouse.click(x, box.y(25) + 6);
  await page.mouse.click(x, box.y(30) + 6);
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(0);

  // Out of every line's reach (more than 8 px above the position's line, below the 40¢ bid), the same click places: One-click was armed
  // throughout.
  expect(box.y(30) - box.y(39.5), 'the click is out of the position line\'s reach').toBeGreaterThan(8);
  await clickAt(page, box, 39.5);
  await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
  expect(sent(desk, 'ticket-place')[0]).toMatchObject({ intent: { ticker: MARKET, side: 'yes', action: 'buy', price: 3900 } });
});

test('armed, a press that wanders past 3 px and comes back before its release is no click: nothing is placed', async ({ page, desk }) => {
  const box = await open(page, desk);
  await arm(page);
  const x = box.left + box.width / 2;
  const y = box.y(30.5);
  // Straight down and back, so the time scale never pans: only the stray itself rules the click out.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 10, { steps: 4 });
  await page.mouse.move(x, y + 1, { steps: 4 });
  await page.mouse.up();
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(0);

  // A press and release in place there places.
  await clickAt(page, box, 30.5);
  await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
  expect(sent(desk, 'ticket-place')[0]).toMatchObject({ intent: { side: 'yes', action: 'buy', price: 3000 } });
});

test('armed, a drag of an own order\'s line released over the price axis moves nothing', async ({ page, desk }) => {
  let box = await open(page, desk);
  await arm(page);
  const placed = await bidAt(page, desk, box, 20);
  box = placed.box;
  const x = box.left + box.width / 2;
  await page.mouse.move(x, box.y(20));
  await page.mouse.down();
  await page.mouse.move(x, box.y(18), { steps: 4 });
  // Over the price axis, right of the plot (the axis is at least 64 px wide), at a height a release on the plot would move the order to.
  await page.mouse.move(box.left + box.width + 20, box.y(15.5), { steps: 4 });
  await page.mouse.up();
  await desk.flush();
  expect(sent(desk, 'ticket-amend')).toHaveLength(0);
  await expect(ownerLines(page)).toHaveText(['Bid 1 at 20%']);
});

test('armed, a double click on a line\'s cross sends one cancel', async ({ page, desk }) => {
  let box = await open(page, desk);
  await arm(page);
  const placed = await bidAt(page, desk, box, 20);
  box = placed.box;
  await page.mouse.click(handleX(box), box.y(20), { clickCount: 2 });
  await expect.poll(() => sent(desk, 'ticket-cancel').length).toBe(1);
  expect(sent(desk, 'ticket-cancel')[0]).toMatchObject({ orderKey: placed.orderKey });
  await expect.poll(() => desk.core.trading.openOrders.length).toBe(0);
  await desk.flush();
  expect(sent(desk, 'ticket-cancel')).toHaveLength(1);
  expect(sent(desk, 'ticket-place')).toHaveLength(1);
});

test('the ONE-CLICK marker\'s click disarms, and a reload starts disarmed', async ({ page, desk }) => {
  const box = await open(page, desk);
  await arm(page);
  await marker(page).click();
  await expect(marker(page)).toHaveCount(0);
  await expect(chip(page)).toHaveAttribute('aria-pressed', 'false');
  // Disarmed again, a click fills the ticket and places nothing.
  await clickAt(page, box, 20.5);
  await expectTicket(page, 'YES', '20');

  await arm(page);
  await page.reload();
  await openEvent(page, MARKET);
  await expect(chip(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(marker(page)).toHaveCount(0);
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(0);
});

test.describe('the ladder', () => {
  const SERIES = 'KXFAKECOL';
  const LADDER = `${SERIES}-26NOV22`;
  const LOW = `${LADDER}-LOW`;
  const MID = `${LADDER}-MID`;

  test('armed, a click on a ladder\'s YES bid cell places one buy of YES at that bid, at the ticket\'s count', async ({ page, desk }) => {
    desk.core.addMarket({ ticker: LOW, title: 'Fake one-click low', eventTicker: LADDER, yesBid: 4700, yesAsk: 5100, last: 4900 });
    desk.core.addMarket({ ticker: MID, title: 'Fake one-click mid', eventTicker: LADDER, yesBid: 3200, yesAsk: 3600, last: 3400 });
    desk.core.events.set(
      LADDER,
      eventView(
        LADDER,
        [
          { ticker: LOW, label: 'Low', yesBid: 4700, yesAsk: 5100, strikeLo: 10, strikeHi: 20 },
          { ticker: MID, label: 'Mid', yesBid: 3200, yesAsk: 3600, strikeLo: 20, strikeHi: 30 },
        ],
        { seriesTicker: SERIES },
      ),
    );
    await page.goto('/');
    await openEvent(page, LADDER, LOW);
    const cell = tabPart(page, LADDER, 'outcomes').locator(`[data-testid="ladder-row"][data-ticker="${LOW}"] [data-column="yesBid"]`);
    await expect(cell).toHaveText('47%');
    await expect(ticketOf(page, LADDER)).toBeVisible();
    const ladderChip = tabPart(page, LADDER, 'candles').getByTestId('one-click-chip');
    await expect(ladderChip).toBeEnabled();
    await ladderChip.click();
    await expect(marker(page)).toBeVisible();

    await cell.click();
    await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
    expect(sent(desk, 'ticket-place')[0]).toMatchObject({ intent: { ticker: LOW, side: 'yes', action: 'buy', price: 4700, count: 100 }, postOnly: false });
    await desk.flush();
    expect(sent(desk, 'ticket-place')).toHaveLength(1);
  });
  // The owner's 1a (2026-11-30): a Shift+click on a price cell used to add a payoff leg and never an order. With the Strategy section cut
  // (decision 19) it does nothing, so the cut opens no new way to place. A plain click afterwards places, so the cell was live and armed.
  for (const strikes of [true, false]) {
    const kind = strikes ? 'ladder' : 'grid';
    test(`armed, a Shift+click on the ${kind}'s YES bid places nothing; a plain click then places one`, async ({ page, desk }) => {
      desk.core.addMarket({ ticker: LOW, title: 'Fake one-click low', eventTicker: LADDER, yesBid: 4700, yesAsk: 5100, last: 4900 });
      desk.core.addMarket({ ticker: MID, title: 'Fake one-click mid', eventTicker: LADDER, yesBid: 3200, yesAsk: 3600, last: 3400 });
      const strike = (lo: number, hi: number) => (strikes ? { strikeLo: lo, strikeHi: hi } : {});
      desk.core.events.set(
        LADDER,
        eventView(
          LADDER,
          [
            { ticker: LOW, label: 'Low', yesBid: 4700, yesAsk: 5100, ...strike(10, 20) },
            { ticker: MID, label: 'Mid', yesBid: 3200, yesAsk: 3600, ...strike(20, 30) },
          ],
          strikes ? { seriesTicker: SERIES } : {},
        ),
      );
      await page.goto('/');
      await openEvent(page, LADDER, LOW);
      const row = strikes ? `[data-testid="ladder-row"][data-ticker="${LOW}"] [data-column="yesBid"]` : `[data-testid="event-row"][data-ticker="${LOW}"] [data-column="bid"]`;
      const cell = tabPart(page, LADDER, 'outcomes').locator(row);
      await expect(cell).toHaveText('47%');
      await expect(cell).toHaveAttribute('data-fills', 'yes');
      await expect(ticketOf(page, LADDER)).toBeVisible();
      await tabPart(page, LADDER, 'candles').getByTestId('one-click-chip').click();
      await expect(marker(page)).toBeVisible();

      await cell.click({ modifiers: ['Shift'] });
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      await desk.flush();
      expect(sent(desk, 'ticket-place')).toHaveLength(0);

      await cell.click();
      await expect.poll(() => sent(desk, 'ticket-place').length).toBe(1);
      expect(sent(desk, 'ticket-place')[0]).toMatchObject({ intent: { ticker: LOW, side: 'yes', action: 'buy', price: 4700, count: 100 } });
    });
  }
});
