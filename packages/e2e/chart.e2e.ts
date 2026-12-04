// The Candles section of an event tab (packages/ui/src/chart/CandleChart.tsx, docs/screen.md, "The candle chart"), against the fake core
// (KaDesk's decision 62): candles on screen for the selected market, the chart following the selected market, a tab with none selected,
// an interval switch, the YES/NO switch redrawing every candle, and the owner's fills as markers. The chart is a canvas, so what is
// asserted is the section's words, the buttons, the bars the page asked the core for, and what the canvases hold: how many pixels are
// in the candle colours (the greys of the grid and the text are not) and where their middle is on the 0 to 100% scale. Bars are the
// tests' own (`pageData.setCandles`), flat and at known prices, so a price's place on the screen is known. Synthetic tickers only; no
// sleeps (waiting assertions and polls on the canvas).
import type { Bar, UiToCore, Workspace } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { eventTab, expect, openEvent, tabPart, test } from './fixtures';

const EVENT = 'KXFAKECHART-26NOV22';
const M_A = `${EVENT}-A`;
const M_B = `${EVENT}-B`;

/** The chart's default interval for a new tab, and the bars it asks for (CandleChart's `lookback`: 400 of them). */
const DEFAULT_INTERVAL = 15;
const LOOKBACK_BARS = 400;

/** Prices of the tests' bars, $0.0001 units: A's candles sit at 30 to 32% on the YES scale, B's at 60 to 62%. */
const A_OPEN = 3000;
const A_CLOSE = 3200;
const B_OPEN = 6000;
const B_CLOSE = 6200;

/** The page's wait until it reads the owner's fills again while the chart is live (FILLS_REFRESH_MS in CandleChart.tsx). */
const FILLS_REFRESH_MS = 20_000;

/** The event's two markets in the fake core's catalog (what the toolbar field finds) and the view its subscription gets: no strikes, so a grid. */
function setUpEvent(desk: FakeDesk): void {
  // Each market's live quote as its event view quotes it. The chart draws the live book's best bid and ask across it since plan step 6, so A's
  // quote (YES 28/34, NO 66/72) sits clear of every band the tests read (YES 20, 25, 31, 44, 60, 100; NO 56, 75, 80), and symmetric about
  // its bars' 31%, so the bars' paint's middle stays where it was.
  desk.core.addMarket({ ticker: M_A, title: 'Fake chart alpha', eventTicker: EVENT, yesBid: 2800, yesAsk: 3400 });
  desk.core.addMarket({ ticker: M_B, title: 'Fake chart beta', eventTicker: EVENT, yesBid: 6000, yesAsk: 6400 });
  desk.core.events.set(
    EVENT,
    eventView(EVENT, [
      { ticker: M_A, label: 'Alpha', yesBid: 2800, yesAsk: 3400 },
      { ticker: M_B, label: 'Beta', yesBid: 6000, yesAsk: 6400 },
    ]),
  );
}

/** `count` bars of the interval ending now, each opening at `open` and closing at `close` with a wick of 1% either way, as Kalshi's candles are. */
function flatBars(count: number, interval: number, open: number, close: number): Bar[] {
  const step = interval * 60;
  const last = Math.floor(Date.now() / 1000 / step) * step;
  const none = { open: null, high: null, low: null, close: null };
  return Array.from({ length: count }, (_, i) => ({
    time: last - (count - i) * step,
    open,
    high: Math.max(open, close) + 100,
    low: Math.min(open, close) - 100,
    close,
    previous: open,
    volume: 500,
    bid: none,
    ask: none,
    openInterest: 50_000,
  }));
}

/** The tests' bars for both markets at the default interval. */
function setUpBars(desk: FakeDesk): void {
  desk.core.pageData.setCandles(M_A, DEFAULT_INTERVAL, flatBars(300, DEFAULT_INTERVAL, A_OPEN, A_CLOSE));
  desk.core.pageData.setCandles(M_B, DEFAULT_INTERVAL, flatBars(300, DEFAULT_INTERVAL, B_OPEN, B_CLOSE));
}

type Candles = Extract<UiToCore, { type: 'candles' }>;
type Fills = Extract<UiToCore, { type: 'fills' }>;
const candlesFor = (desk: FakeDesk, ticker: string): Candles[] => desk.core.received.filter((m): m is Candles => m.type === 'candles' && m.ticker === ticker);
const fillsFor = (desk: FakeDesk, ticker: string): Fills[] => desk.core.received.filter((m): m is Fills => m.type === 'fills' && m.ticker === ticker);

const section = (page: Page) => tabPart(page, EVENT, 'candles');
const chart = (page: Page) => section(page).getByTestId('candle-chart');
/** The tab's top bar (decision 54): the interval chips, the YES/NO switch and the Bid/Ask chip are its, as the perp tab's are its header's. */
const header = (page: Page) => tabPart(page, EVENT, 'header');
const row = (page: Page, ticker: string) => tabPart(page, EVENT, 'outcomes').locator(`[data-testid="event-row"][data-ticker="${ticker}"]`);

/** The page's own keys for the price axis choice and the Bid/Ask choice (chart-scale.ts and chart-quotes.ts). */
const SCALE_KEY = 'improvedbroccoli.chart.scale';
const QUOTES_KEY = 'improvedbroccoli.chart.quotes';

/**
 * Loads the page and opens the event through the toolbar field with the market `pick` picked. The chart's axis is the whole 0 to 100%
 * unless `scale` is 'fit' (the page's own default), so the tests below can know where a price sits.
 */
async function open(page: Page, desk: FakeDesk, pick = M_A, scale: 'fit' | 'full' = 'full'): Promise<void> {
  if (scale === 'full') await page.addInitScript((key) => window.localStorage.setItem(key, 'full'), SCALE_KEY);
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT, pick);
  await expect(eventTab(page, EVENT)).toBeVisible();
}

interface Paint {
  /** How many pixels of the chart's canvases are in a colour (the candles', the volume's, the markers'): grey is not. */
  colourful: number;
  /** Where the middle of the coloured pixels above the volume bars is, from the top of the canvas (0) to its bottom (1); null with none. */
  middle: number | null;
  /** A number that changes whenever any pixel of any canvas does. */
  hash: number;
}

/**
 * What the chart's canvases hold now. With the axis at 0 to 100% (as `open` sets it), the price scale is 0 to 100% inside a margin of 5% above and 20% below, so a price of p% is at
 * 0.05 + 0.75 × (1 − p / 100) of the canvas's height: 31% is at 0.57, 69% at 0.28. The volume bars are in the bottom 18%, left out of `middle`.
 */
async function paint(root: Locator): Promise<Paint> {
  return root.evaluate((el) => {
    let colourful = 0;
    let sum = 0;
    let counted = 0;
    let hash = 0;
    for (const canvas of Array.from(el.querySelectorAll('canvas'))) {
      const w = canvas.width;
      const h = canvas.height;
      const ctx = canvas.getContext('2d');
      if (!ctx || w === 0 || h === 0) continue;
      const data = ctx.getImageData(0, 0, w, h).data;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i]!;
        const g = data[i + 1]!;
        const b = data[i + 2]!;
        hash = (Math.imul(hash, 31) + ((r << 16) | (g << 8) | b) + data[i + 3]!) | 0;
        if (data[i + 3]! > 0 && Math.max(r, g, b) - Math.min(r, g, b) > 40) {
          colourful++;
          const y = Math.floor(i / 4 / w) / h;
          if (y < 0.78) {
            sum += y;
            counted++;
          }
        }
      }
    }
    return { colourful, middle: counted > 0 ? sum / counted : null, hash };
  });
}

/** The candles are drawn once the canvases hold colour; returns what they then hold. */
async function drawn(root: Locator): Promise<Paint> {
  await expect.poll(async () => (await paint(root)).colourful, { message: 'the chart draws candles' }).toBeGreaterThan(100);
  return paint(root);
}

const pressed = (root: Locator, testId: string) => root.getByTestId(testId);

test('opening a market draws its candles, named for it, and a click on another market draws that one\'s', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);

  // The tab starts on the YES view at the default interval (the candles have no heading of their own since decision 54: the selection is the row's).
  await expect(row(page, M_A)).toHaveAttribute('data-selected', '');
  await expect(pressed(header(page), 'chart-interval-15m')).toHaveAttribute('aria-pressed', 'true');
  await expect(pressed(header(page), 'chart-view-yes')).toHaveAttribute('aria-pressed', 'true');
  await expect(pressed(header(page), 'chart-view-no')).toHaveAttribute('aria-pressed', 'false');

  const first = await drawn(chart(page));
  await expect(chart(page).getByText('loading')).toHaveCount(0);
  await expect(chart(page).getByText("couldn't read the bars")).toHaveCount(0);
  // A's candles are at 30 to 32%: in the lower half of the scale.
  expect(first.middle).toBeGreaterThan(0.45);
  await desk.flush();
  const asked = candlesFor(desk, M_A);
  expect(asked.length).toBeGreaterThanOrEqual(1);
  expect(asked[0]).toMatchObject({ ticker: M_A, periodMinutes: DEFAULT_INTERVAL });
  expect(asked[0]!.toTs - asked[0]!.fromTs).toBe(LOOKBACK_BARS * DEFAULT_INTERVAL * 60);
  expect(candlesFor(desk, M_B)).toHaveLength(0);

  // The grid's row for Beta selects it: the row is the selected one, the chart reads its bars and draws them at 60 to 62%: the upper half.
  await row(page, M_B).getByText('Beta', { exact: true }).click();
  await expect(row(page, M_B)).toHaveAttribute('data-selected', '');
  await expect.poll(async () => (await paint(chart(page))).middle).toBeLessThan(0.45);
  await desk.flush();
  expect(candlesFor(desk, M_B).length).toBeGreaterThanOrEqual(1);
  expect(candlesFor(desk, M_B)[0]).toMatchObject({ periodMinutes: DEFAULT_INTERVAL });
});

test('a tab with no market selected says so, reads no bars and draws nothing, until a market is selected', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  // The workspace restored at the page's start: one tab on the event, no market chosen (two markets, so the tab picks none itself).
  const saved: Workspace = { version: 1, tabs: [{ eventTicker: EVENT, selectedMarket: null, view: 'yes', interval: DEFAULT_INTERVAL }], active: 0 };
  desk.core.pageData.saved = saved;
  await page.goto('/');
  await desk.flush();
  await expect(eventTab(page, EVENT)).toBeVisible();

  await expect(row(page, M_A)).toBeVisible();
  await expect(chart(page).getByText('no market selected')).toBeVisible();
  expect((await paint(chart(page))).colourful).toBe(0);
  await desk.flush();
  expect(desk.core.received.filter((m) => m.type === 'candles')).toHaveLength(0);

  await row(page, M_A).getByText('Alpha', { exact: true }).click();
  await expect(chart(page).getByText('no market selected')).toHaveCount(0);
  await drawn(chart(page));
  await expect(row(page, M_A)).toHaveAttribute('data-selected', '');
  expect(candlesFor(desk, M_A).length).toBeGreaterThanOrEqual(1);
});

test('an interval switch reads that interval\'s bars and redraws, and the interval is kept with the tab', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);
  const before = await drawn(chart(page));

  await pressed(header(page), 'chart-interval-1h').click();
  await expect(pressed(header(page), 'chart-interval-1h')).toHaveAttribute('aria-pressed', 'true');
  await expect(pressed(header(page), 'chart-interval-15m')).toHaveAttribute('aria-pressed', 'false');
  // The fake core answers an hour with its own synthetic bars: the picture is another one, still with candles.
  await expect.poll(async () => (await paint(chart(page))).hash).not.toBe(before.hash);
  await drawn(chart(page));
  await desk.flush();
  const hourly = candlesFor(desk, M_A).filter((m) => m.periodMinutes === 60);
  expect(hourly.length).toBeGreaterThanOrEqual(1);
  expect(hourly[0]!.toTs - hourly[0]!.fromTs).toBe(LOOKBACK_BARS * 60 * 60);

  // The tab's interval is part of what the page keeps of the workspace.
  await expect.poll(() => desk.core.pageData.saved?.tabs.find((t) => t.eventTicker === EVENT)?.interval).toBe(60);
});

test('the YES/NO switch redraws every candle at 100% less its price, from the bars already read', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);
  const yes = await drawn(chart(page));
  expect(yes.middle).toBeGreaterThan(0.45); // 30 to 32%
  await desk.flush();
  const readBefore = candlesFor(desk, M_A).length;

  // The same candles at 68 to 70%: the upper half of the scale, every one of them, so the middle of the coloured pixels moves up with them.
  await pressed(header(page), 'chart-view-no').click();
  await expect(pressed(header(page), 'chart-view-no')).toHaveAttribute('aria-pressed', 'true');
  await expect(pressed(header(page), 'chart-view-yes')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await paint(chart(page))).middle).toBeLessThan(0.4);
  const no = await paint(chart(page));
  expect(no.hash).not.toBe(yes.hash);
  expect(no.colourful).toBeGreaterThan(100);
  await desk.flush();
  expect(candlesFor(desk, M_A)).toHaveLength(readBefore);
  await expect.poll(() => desk.core.pageData.saved?.tabs.find((t) => t.eventTicker === EVENT)?.view).toBe('no');

  await pressed(header(page), 'chart-view-yes').click();
  await expect.poll(async () => (await paint(chart(page))).middle).toBeGreaterThan(0.45);
});

/**
 * The pixels of the plot's canvases (the largest: not the axes') in each of the chart's colours, in a band of 2.4% of the height around
 * `y` (0 at the top, 1 at the bottom) and between `x0` and `x1` of the width. On the 0 to 100% axis p% is at `atPercent(p)`, as in
 * `paint`. A pixel is told by its hue, which a soft edge on black keeps: with the default green and red (tokens.css), the candles' up
 * is a teal (about 170°) and down a red (about 355°), the bid line a blue (about 217°) and the ask line an amber (about 42°). `bidColumns`
 * and `askColumns` count the pixel columns holding any of the line's colour: a line drawn over the candles holds every column it
 * crosses, one under them only those between the bodies.
 */
async function band(root: Locator, y: number, x0 = 0, x1 = 1): Promise<{ up: number; down: number; bid: number; ask: number; bidColumns: number; askColumns: number }> {
  return root.evaluate(
    (el, [at, a, b]) => {
      const canvases = Array.from(el.querySelectorAll('canvas')).filter((c) => c.width > 0 && c.height > 0);
      const largest = Math.max(...canvases.map((c) => c.width * c.height));
      const n = { up: 0, down: 0, bid: 0, ask: 0 };
      const columns = { bid: new Set<number>(), ask: new Set<number>() };
      for (const canvas of canvases) {
        const ctx = canvas.getContext('2d');
        if (!ctx || canvas.width * canvas.height !== largest) continue;
        const [left, top] = [Math.floor(a! * canvas.width), Math.floor((at! - 0.012) * canvas.height)];
        const width = Math.ceil((b! - a!) * canvas.width);
        const data = ctx.getImageData(left, top, width, Math.ceil(0.024 * canvas.height)).data;
        for (let i = 0; i < data.length; i += 4) {
          const [red, green, blue] = [data[i]!, data[i + 1]!, data[i + 2]!];
          const [max, min] = [Math.max(red, green, blue), Math.min(red, green, blue)];
          if (data[i + 3]! === 0 || max - min <= 40) continue;
          const d = max - min;
          const hue = 60 * (max === red ? ((green - blue) / d + 6) % 6 : max === green ? (blue - red) / d + 2 : (red - green) / d + 4);
          if (hue >= 140 && hue < 190) n.up++;
          else if (hue >= 330 || hue < 15) n.down++;
          else if (hue >= 205 && hue < 235) {
            n.bid++;
            columns.bid.add((i / 4) % width);
          } else if (hue >= 30 && hue < 55) {
            n.ask++;
            columns.ask.add((i / 4) % width);
          }
        }
      }
      return { ...n, bidColumns: columns.bid.size, askColumns: columns.ask.size };
    },
    [y, x0, x1],
  );
}
const atPercent = (p: number): number => 0.05 + 0.75 * (1 - p / 100);

// The bid and the ask with the trades (packages/ui/src/chart/quote-lines.ts): each bar's closing bid and ask as lines in the bid's blue and
// the ask's amber, never the candles' colours, on the candles' scale. A's bars bid 20% and ask 44%, but the middle hundred's ask is Kalshi's $1 placeholder: an empty side,
// so the ask's line has a gap there and is never drawn at 100%. The 300 bars fill the right three quarters of the 400 slots read, so the
// middle hundred sit at about 0.5 to 0.74 of the plot's width. The NO view mirrors them: its bid is 56%, its ask 80%.
test('the chart draws each bar\'s closing bid and ask as lines, with a gap for an empty side, mirrored for NO', async ({ page, desk }) => {
  setUpEvent(desk);
  const side = (close: number) => ({ open: close, high: close, low: close, close });
  const bars = flatBars(300, DEFAULT_INTERVAL, A_OPEN, A_CLOSE).map((b, i) => ({ ...b, bid: side(2000), ask: side(i >= 100 && i < 200 ? 10_000 : 4400) }));
  desk.core.pageData.setCandles(M_A, DEFAULT_INTERVAL, bars);
  await open(page, desk);
  await drawn(chart(page));
  await expect.poll(async () => (await band(chart(page), atPercent(20))).bid, { message: 'the bid is drawn' }).toBeGreaterThan(50);
  const bidBand = await band(chart(page), atPercent(20));
  expect(bidBand.up + bidBand.down + bidBand.ask).toBe(0); // in the bid's own colour, not the candles'
  expect((await band(chart(page), atPercent(44), 0.3, 0.45)).ask).toBeGreaterThan(20);
  expect((await band(chart(page), atPercent(44), 0.8, 0.95)).ask).toBeGreaterThan(20);
  expect((await band(chart(page), atPercent(44), 0.55, 0.7)).ask).toBe(0); // the gap
  expect((await band(chart(page), atPercent(100))).ask).toBe(0); // never the placeholder

  await pressed(header(page), 'chart-view-no').click();
  await expect.poll(async () => (await band(chart(page), atPercent(80))).ask, { message: 'the NO ask is drawn' }).toBeGreaterThan(50);
  expect((await band(chart(page), atPercent(56), 0.3, 0.45)).bid).toBeGreaterThan(20);
  expect((await band(chart(page), atPercent(56), 0.55, 0.7)).bid).toBe(0);
});

// The owner, at the chart's gate (2026-11-27): the lines were hard to see under the candles. They are drawn over them now: a bid inside
// the candles' bodies (31%, in A's 30 to 32%) shows in as many pixel columns as an ask clear of them (44%). The Bid/Ask chip hides both
// and shows them again, and the choice is kept in the page's storage (the perp tab's test checks it through a reload).
test('the bid and ask lines are drawn over the candles, and the Bid/Ask chip hides and shows them', async ({ page, desk }) => {
  setUpEvent(desk);
  const side = (close: number) => ({ open: close, high: close, low: close, close });
  desk.core.pageData.setCandles(M_A, DEFAULT_INTERVAL, flatBars(300, DEFAULT_INTERVAL, A_OPEN, A_CLOSE).map((b) => ({ ...b, bid: side(3100), ask: side(4400) })));
  await open(page, desk);
  await drawn(chart(page));
  const quotes = pressed(header(page), 'chart-quotes');
  await expect(quotes).toHaveAttribute('aria-pressed', 'true');
  await expect(quotes).toHaveText('Bid/Ask');
  await expect.poll(async () => (await band(chart(page), atPercent(44), 0.3, 0.95)).ask, { message: 'the ask is drawn' }).toBeGreaterThan(50);
  const clear = await band(chart(page), atPercent(44), 0.3, 0.95);
  const inCandles = await band(chart(page), atPercent(31), 0.3, 0.95);
  expect(inCandles.bidColumns).toBeGreaterThan(clear.askColumns * 0.95);
  expect(inCandles.up).toBeGreaterThan(50); // the candles are there under it

  await quotes.click();
  await expect(quotes).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await band(chart(page), atPercent(31), 0.3, 0.95)).bid, { message: 'the bid is hidden' }).toBe(0);
  expect((await band(chart(page), atPercent(44), 0.3, 0.95)).ask).toBe(0);
  expect((await band(chart(page), atPercent(31), 0.3, 0.95)).up).toBeGreaterThan(50); // the candles stay
  expect(await page.evaluate((key) => window.localStorage.getItem(key), QUOTES_KEY)).toBe('off');

  await quotes.click();
  await expect(quotes).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await band(chart(page), atPercent(44), 0.3, 0.95)).ask, { message: 'the ask is shown again' }).toBeGreaterThan(50);
  expect((await band(chart(page), atPercent(31), 0.3, 0.95)).bid).toBeGreaterThan(50);
  expect(await page.evaluate((key) => window.localStorage.getItem(key), QUOTES_KEY)).toBe('on');
});

test('the owner\'s fills in the market are drawn as markers on the candles', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  // The page's own timers on Playwright's clock, installed before the page loads: the chart's next read of the fills is run by the test.
  await page.clock.install();
  await open(page, desk);
  const bare = await drawn(chart(page));
  await desk.flush();
  expect(fillsFor(desk, M_A).length).toBeGreaterThanOrEqual(1);
  const read = fillsFor(desk, M_A).length;

  // A fill half an hour ago: buying one contract of YES at 31¢, an arrow up at 31% with its words. Nothing pushes fills, so the chart finds it at its next read.
  const nowSec = Math.floor(Date.now() / 1000);
  desk.core.pageData.setFills(M_A, [{ ts: nowSec - 1800, side: 'yes', action: 'buy', price: 3100, count: 100 }]);
  await page.clock.fastForward(FILLS_REFRESH_MS + 500);
  await expect.poll(async () => (await paint(chart(page))).colourful).toBeGreaterThan(bare.colourful + 30);
  await desk.flush();
  expect(fillsFor(desk, M_A).length).toBeGreaterThan(read);
});

// The page says "couldn't read the bars" when the first read of a market's bars fails and it holds none; a later read (here the interval's switch)
// that answers draws the chart. The fake core refuses every read while told to (`pageData.failCandles`), in the real core's words: the page's
// development build mounts the chart twice, so a single refusal could be spent on a read that was then cancelled.
test('a refused read of the bars says so in the chart, and the chart draws once a later read answers', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  desk.core.pageData.failCandles = 'Kalshi returned an error (500)';
  await open(page, desk);
  await expect(chart(page).getByText("couldn't read the bars")).toBeVisible();
  expect((await paint(chart(page))).colourful).toBeLessThan(100);
  desk.core.pageData.failCandles = null;

  await pressed(header(page), 'chart-interval-1h').click();
  await expect(chart(page).getByText("couldn't read the bars")).toHaveCount(0);
  await drawn(chart(page));
});

test('a read of the bars that fails while the chart is live is tried again by itself, and the chart draws (the owner, 2026-11-25)', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);
  await drawn(chart(page));
  // Live already, so nothing else reads again: the next read fails (as the core answers while its storage isn't up at a start).
  desk.core.pageData.failCandlesNext = 'the request failed';
  await pressed(header(page), 'chart-interval-1h').click();
  await expect(chart(page).getByText("couldn't read the bars")).toBeVisible();
  // No other click: the chart reads again after its first wait (2 s) and draws.
  await expect(chart(page).getByText("couldn't read the bars")).toHaveCount(0, { timeout: 6_000 });
  await drawn(chart(page));
});

test('the price axis fits its own range by default, 0–100% is one click away, and the choice is kept', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk, M_A, 'fit');
  await expect(pressed(header(page), 'chart-scale-fit')).toHaveAttribute('aria-pressed', 'true');
  await expect(pressed(header(page), 'chart-scale-full')).toHaveAttribute('aria-pressed', 'false');
  // A's candles are at 30 to 32%: fitted, they sit in the middle of the axis; on 0 to 100% they sit in its lower half.
  await drawn(chart(page));
  await expect.poll(async () => (await paint(chart(page))).middle).toBeLessThan(0.5);

  await pressed(header(page), 'chart-scale-full').click();
  await expect(pressed(header(page), 'chart-scale-full')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await paint(chart(page))).middle).toBeGreaterThan(0.5);
  expect(await page.evaluate((key) => window.localStorage.getItem(key), SCALE_KEY)).toBe('full');
});

// Seen 2026-11-24: the axis took the width of its widest label, the crosshair's among them, so moving the mouse shifted every bar sideways.
test('the price axis keeps one width as the mouse moves over the chart', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk, M_A, 'fit');
  await drawn(chart(page));
  const plot = (await chart(page).locator('table').first().boundingBox())!;
  const axis = chart(page).locator('table tr').first().locator('td').last();
  const widths: number[] = [];
  for (const y of [0.1, 0.45, 0.75]) {
    await page.mouse.move(plot.x + plot.width * 0.4, plot.y + plot.height * y);
    widths.push(Math.round((await axis.boundingBox())!.width));
  }
  expect(widths).toEqual([64, 64, 64]); // the axis's least width (CandleChart's PRICE_AXIS_MIN_PX), whatever the crosshair says
});

/**
 * The coloured pixels of the chart's canvases between two page x positions (CSS px) and above the volume bars, and where their middle is
 * from the top (0) to the bottom (1) of the canvas; null with none. On the 0 to 100% axis 31% is at 0.57 and 91% at 0.12, as in `paint`.
 */
async function paintBetween(root: Locator, x0: number, x1: number): Promise<{ colourful: number; middle: number | null }> {
  return root.evaluate(
    (el, [a, b]) => {
      let colourful = 0;
      let sum = 0;
      for (const canvas of Array.from(el.querySelectorAll('canvas'))) {
        const r = canvas.getBoundingClientRect();
        const ctx = canvas.getContext('2d');
        if (!ctx || canvas.width === 0 || canvas.height === 0 || r.width === 0) continue;
        const left = Math.max(0, Math.floor(((a! - r.left) / r.width) * canvas.width));
        const right = Math.min(canvas.width, Math.ceil(((b! - r.left) / r.width) * canvas.width));
        if (right <= left) continue;
        const data = ctx.getImageData(left, 0, right - left, canvas.height).data;
        for (let i = 0; i < data.length; i += 4) {
          const y = Math.floor(i / 4 / (right - left)) / canvas.height;
          const [red, green, blue] = [data[i]!, data[i + 1]!, data[i + 2]!];
          if (y < 0.78 && data[i + 3]! > 0 && Math.max(red, green, blue) - Math.min(red, green, blue) > 40) {
            colourful++;
            sum += y;
          }
        }
      }
      return { colourful, middle: colourful > 0 ? sum / colourful : null };
    },
    [x0, x1],
  );
}

// History on scroll (packages/ui/src/chart/chart-history.ts): the first read holds the newest 400 bars, and nothing older is read until the
// owner scrolls. Dragging the chart back reads the 400 bars before them, once, and draws them where the drag left blank, the view staying
// where the drag put it. The older bars sit at 90 to 92% and the newer at 30 to 32%, so the height of the coloured pixels in each part of
// the plot tells which bars are drawn there.
test('scrolling the chart back reads the bars before the oldest held and draws them in place', async ({ page, desk }) => {
  setUpEvent(desk);
  const older = (b: Bar): Bar => ({ ...b, open: 9000, high: 9300, low: 8900, close: 9200 });
  desk.core.pageData.setCandles(M_A, DEFAULT_INTERVAL, flatBars(700, DEFAULT_INTERVAL, A_OPEN, A_CLOSE).map((b, i) => (i < 300 ? older(b) : b)));
  await open(page, desk);
  expect((await drawn(chart(page))).middle).toBeGreaterThan(0.45);
  await desk.flush();
  const step = DEFAULT_INTERVAL * 60;
  const first = candlesFor(desk, M_A).at(-1)!;
  expect(first.toTs - first.fromTs).toBe(LOOKBACK_BARS * step);
  const before = () => candlesFor(desk, M_A).filter((m) => m.toTs <= first.fromTs);
  expect(before()).toHaveLength(0);

  // Half the chart's width to the right: about 200 bars before the oldest held come into view (the left part of the plot), blank until
  // the older read answers, and the oldest held bars move to the right part.
  const plot = (await chart(page).locator('table').first().boundingBox())!;
  const y = plot.y + plot.height * 0.4;
  await page.mouse.move(plot.x + plot.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(plot.x + plot.width * 0.7, y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => before().length).toBe(1);
  expect(before()[0]).toMatchObject({ ticker: M_A, periodMinutes: DEFAULT_INTERVAL, fromTs: first.fromTs - LOOKBACK_BARS * step, toTs: first.fromTs });

  // The older bars are drawn on the left, high on the scale; the right still holds the newer ones, so the view did not jump.
  const leftPart = () => paintBetween(chart(page), plot.x, plot.x + plot.width * 0.4);
  // (Before they are, the left part holds only the dashed last-price line, at 32%, and the market's two lines, at 28% and 34%.)
  await expect.poll(async () => (await leftPart()).middle ?? 1, { message: 'the older bars are drawn' }).toBeLessThan(0.3);
  expect((await leftPart()).colourful).toBeGreaterThan(300);
  expect((await paintBetween(chart(page), plot.x + plot.width * 0.6, plot.x + plot.width * 0.8)).middle).toBeGreaterThan(0.45);
  await desk.flush();
  expect(before()).toHaveLength(1);
});

// The market a click is judged against (plan step 6; chart/market-lines.ts): the live book's best bid and ask now, two dashed lines across the
// chart in the bid's blue and the ask's amber. A's bars carry no bid or ask, so those hues at those heights, left of the bars, are the market's;
// the NO view mirrors them (YES 28/34 is NO 66/72).
test('the market now, the live best bid and ask, is drawn across the chart, and the NO view mirrors it', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);
  await drawn(chart(page));
  await expect.poll(async () => (await band(chart(page), atPercent(28), 0.05, 0.6)).bidColumns, { message: 'the bid now is drawn' }).toBeGreaterThan(100);
  await expect.poll(async () => (await band(chart(page), atPercent(34), 0.05, 0.6)).askColumns, { message: 'the ask now is drawn' }).toBeGreaterThan(100);

  await pressed(header(page), 'chart-view-no').click();
  await expect.poll(async () => (await band(chart(page), atPercent(66), 0.05, 0.6)).bidColumns, { message: 'the NO bid now is drawn' }).toBeGreaterThan(100);
  await expect.poll(async () => (await band(chart(page), atPercent(72), 0.05, 0.6)).askColumns, { message: 'the NO ask now is drawn' }).toBeGreaterThan(100);
  expect((await band(chart(page), atPercent(28), 0.05, 0.6)).bid).toBe(0);
});

// The owner's orders and position as price lines (packages/ui/src/chart/owner-lines.ts), from the account view the tab holds: a YES bid at
// 25¢ and a YES sell at 60¢ resting, and 2 YES that cost 40¢ each. A's candles sit at 30 to 32% and its bars carry no bid
// or ask, so the bid's blue and the ask's amber at those heights are the order lines'; the position's grey isn't told by hue, so the
// chart's list in words says it. A change in the account moves, relabels or removes them, and the NO view mirrors them.
test('the owner\'s resting orders and position are drawn as labelled lines that follow the account and the NO view', async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);
  await drawn(chart(page));
  desk.core.account.addOrder({ orderId: 'o-bid', ticker: M_A, side: 'yes', action: 'buy', price: 2500, count: 100, state: 'resting' });
  desk.core.account.addOrder({ orderId: 'o-ask', ticker: M_A, side: 'yes', action: 'sell', price: 6000, count: 200, state: 'resting' });
  desk.core.account.setPosition(M_A, 200, 800_000);

  const words = chart(page).getByTestId('chart-owner-lines').getByRole('listitem');
  await expect(words).toHaveText(['Ask 2 at 60%', 'Position 2 YES @ 40¢ at 40%', 'Bid 1 at 25%']);
  // Left of the labels: the bid's and ask's lines cross the plot in part.
  await expect.poll(async () => (await band(chart(page), atPercent(25), 0.05, 0.6)).bid, { message: 'the bid line is drawn' }).toBeGreaterThan(20);
  expect((await band(chart(page), atPercent(60), 0.05, 0.6)).ask).toBeGreaterThan(20);

  desk.core.account.removeOrder('o-ask');
  desk.core.account.setPosition(M_A, -100, 300_000);
  await expect(words).toHaveText(['Position 1 NO @ 30¢ at 70%', 'Bid 1 at 25%']);
  await expect.poll(async () => (await band(chart(page), atPercent(60), 0.05, 0.6)).ask, { message: 'the ask line is removed' }).toBe(0);

  await pressed(header(page), 'chart-view-no').click();
  await expect(words).toHaveText(['Ask 1 at 75%', 'Position 1 NO @ 30¢ at 30%']);
  await expect.poll(async () => (await band(chart(page), atPercent(75), 0.05, 0.6)).ask, { message: 'the order is a NO ask' }).toBeGreaterThan(20);
  expect((await band(chart(page), atPercent(25), 0.05, 0.6)).bid).toBe(0);
});

test("a horizontal line drawn on a market's chart is kept in the YES view's terms: the NO view shows it at 100 less (decision 57, 177a)", async ({ page, desk }) => {
  setUpEvent(desk);
  setUpBars(desk);
  await open(page, desk);
  await drawn(chart(page));
  await chart(page).getByTestId('drawing-tool-horizontalLine').click();
  const box = (await chart(page).boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.3);
  const item = chart(page).locator('[data-testid="chart-drawings"] li');
  await expect(item).toHaveCount(1);
  await expect.poll(() => desk.core.pageData.drawings.get(M_A)?.length).toBe(1);
  const kept = desk.core.pageData.drawings.get(M_A)![0]!.points[0]!.price;
  const words = (p: number) => `Horizontal line ${Math.round(p * 1e4) / 1e4}`;
  expect(kept).toBeGreaterThan(50); // high on the 0 to 100% scale
  await expect(item).toHaveText(words(kept));
  await header(page).getByTestId('chart-view-no').click();
  await expect(item).toHaveText(words(100 - kept));
  expect(desk.core.pageData.drawings.get(M_A)![0]!.points[0]!.price).toBe(kept);

  // One drawn in the NO view is kept in the YES view's terms too: at 100 less the price it was drawn at.
  await chart(page).getByTestId('drawing-tool-horizontalLine').click();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.6);
  await expect(item).toHaveCount(2);
  await expect.poll(() => desk.core.pageData.drawings.get(M_A)?.length).toBe(2);
  const keptNo = desk.core.pageData.drawings.get(M_A)![1]!.points[0]!.price;
  const shownNo = Number((await item.nth(1).textContent())!.split(' ').pop());
  expect(shownNo).toBeLessThan(50); // low on the NO view's scale
  expect(keptNo).toBeCloseTo(100 - shownNo, 3);
});
