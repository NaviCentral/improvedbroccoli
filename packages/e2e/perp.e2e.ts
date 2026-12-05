// The perp tab (packages/ui/src/perp/**, docs/plan.md, "The chart-first window, in detail", step 1), against the fake core's three
// invented perps (packages/fake-core/src/fake-perps.ts): the toolbar's search finds a perp and opens its tab; the chart draws candles,
// the top bar gives the intervals, the Bid/Ask chip, the marks, the index, funding and leverage, and the book, a section of the shell's
// side panel outside the tab's DOM, both sides with the spread; an interval switch reads and redraws, kept
// with the tab; scrolling back reads older candles once and draws them in place; a failed read says so and the next answer draws; the
// inactive perp shows its empty book without breaking; a hidden tab, then a closed one, reads nothing more; and the tab survives a reload
// next to an event tab. The chart is a canvas, so
// what is asserted of it is what its canvases hold (pixels in a colour: the greys of the grid and the text are not) and the reads the
// fake core saw (`desk.core.perps.count`). Synthetic tickers and numbers only; no sleeps (waiting assertions and polls).
import type { PerpBar } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView, FAKE_COIN_PERP, FAKE_FX_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { accountTab, eventTab, expect, openEvent, panelAccount, test } from './fixtures';

/** A new perp tab's interval, and the bars its first read asks for (the event chart's `lookback`: 400 of them). */
const DEFAULT_INTERVAL = 15;
const LOOKBACK_BARS = 400;
/**
 * The tab's reads while shown (BOOK_POLL_MS in perp-book-model.ts, CANDLES_POLL_MS and CANDLES_HIDDEN_POLL_MS in perp-chart-model.ts;
 * the market every 5 s): the latest candles every 5 s, and every 30 s while hidden with a detector on.
 */
const BOOK_POLL_MS = 2_000;
const CANDLES_POLL_MS = 5_000;
const CANDLES_HIDDEN_POLL_MS = 30_000;

/** The perp tab in view (a hidden one stays mounted in its own pane). */
const perpTab = (page: Page): Locator => page.locator('[data-tab-active] [data-testid="perp-tab"]');
/** The top bar: the title and ticker, the interval chips, the Bid/Ask chip and the figures. */
const header = (page: Page) => perpTab(page).getByTestId('perp-topbar');
/** The chart's plot; its chips are the top bar's. */
const chart = (page: Page) => perpTab(page).getByTestId('perp-chart');
/** The book: the active tab's section in the shell's side panel, which is outside the tab's DOM. */
const book = (page: Page) => page.getByTestId('side-panel').getByTestId('perp-book');
const stripPerp = (page: Page, ticker: string) => page.getByTestId(`tab-perp-${ticker}`);

/**
 * Opens a perp through the toolbar's search (its name's word, then the row whose text holds its ticker), loading the page first unless
 * `loaded`; `override` opens it in a new tab.
 */
async function openPerp(page: Page, desk: FakeDesk, ticker = FAKE_COIN_PERP, opts: { loaded?: boolean; override?: boolean } = {}): Promise<void> {
  if (!opts.loaded) {
    await page.goto('/');
    await desk.flush();
  }
  await openEvent(page, ticker.replace(/^KX/, '').replace(/PERP$/, ''), ticker, { override: opts.override === true });
  await expect(stripPerp(page, ticker)).toHaveAttribute('aria-selected', 'true');
  await expect(perpTab(page)).toBeVisible();
}

/** How many pixels of the chart's canvases are in a colour, and a number that changes whenever any pixel does. */
async function paint(root: Locator): Promise<{ colourful: number; hash: number }> {
  return root.evaluate((el) => {
    let colourful = 0;
    let hash = 0;
    for (const canvas of Array.from(el.querySelectorAll('canvas'))) {
      const ctx = canvas.getContext('2d');
      if (!ctx || canvas.width === 0 || canvas.height === 0) continue;
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b, a] = [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
        hash = (Math.imul(hash, 31) + ((r << 16) | (g << 8) | b) + a) | 0;
        if (a > 0 && Math.max(r, g, b) - Math.min(r, g, b) > 40) colourful++;
      }
    }
    return { colourful, hash };
  });
}

/** The candles are drawn once the canvases hold colour; returns what they then hold. */
async function drawn(root: Locator): Promise<{ colourful: number; hash: number }> {
  await expect.poll(async () => (await paint(root)).colourful, { message: 'the chart draws candles' }).toBeGreaterThan(100);
  return paint(root);
}

/**
 * The plot's pixels (its largest canvases: not the axes') in each of the chart's colours, between two page x positions (CSS px). A pixel
 * is told by its hue, as in the event chart's script: with the default green and red (tokens.css), the candles' up is a teal (about
 * 170°) and down a red (about 355°), the bid line a blue (about 217°) and the ask line an amber (about 42°). `bidColumns` and
 * `askColumns` count the pixel columns holding any of the line's colour, as in the event chart's script.
 */
async function sides(root: Locator, x0: number, x1: number): Promise<{ up: number; down: number; bid: number; ask: number; bidColumns: number; askColumns: number }> {
  return root.evaluate(
    (el, [a, b]) => {
      const canvases = Array.from(el.querySelectorAll('canvas')).filter((c) => c.width > 0 && c.height > 0);
      const largest = Math.max(...canvases.map((c) => c.width * c.height));
      const n = { up: 0, down: 0, bid: 0, ask: 0 };
      const columns = { bid: new Set<number>(), ask: new Set<number>() };
      for (const canvas of canvases) {
        const r = canvas.getBoundingClientRect();
        const ctx = canvas.getContext('2d');
        if (!ctx || canvas.width * canvas.height !== largest || r.width === 0) continue;
        const left = Math.max(0, Math.floor(((a! - r.left) / r.width) * canvas.width));
        const right = Math.min(canvas.width, Math.ceil(((b! - r.left) / r.width) * canvas.width));
        if (right <= left) continue;
        const data = ctx.getImageData(left, 0, right - left, canvas.height).data;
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
            columns.bid.add((i / 4) % (right - left));
          } else if (hue >= 30 && hue < 55) {
            n.ask++;
            columns.ask.add((i / 4) % (right - left));
          }
        }
      }
      return { ...n, bidColumns: columns.bid.size, askColumns: columns.ask.size };
    },
    [x0, x1],
  );
}

test('the toolbar\'s search lists perps as their own group after the events, and a perp\'s row opens its tab, named by its title and ticker', async ({ page, desk }) => {
  // An event whose market holds the same word, so the perps' group has an event's before it.
  desk.core.addMarket({ ticker: 'KXTOYEVENT-26NOV27-A', title: 'Toy event alpha', eventTicker: 'KXTOYEVENT-26NOV27' });
  await page.goto('/');
  await desk.flush();
  const toolbar = page.getByTestId('page-toolbar');
  const field = toolbar.getByRole('combobox', { name: 'Search markets' });
  await field.click();
  await field.pressSequentially('toy');
  const options = toolbar.getByRole('listbox', { name: 'Markets found' }).getByRole('option');
  await expect(options).toHaveCount(5);
  await expect(toolbar.getByText('1 event, 1 market, 3 perps shown.')).toBeVisible();
  // The event and its market first, then the perps, active ones first; each perp's row is marked as one, with its asset class.
  await expect(options.nth(0)).not.toHaveAttribute('data-kind', 'perp');
  await expect(options.nth(1)).not.toHaveAttribute('data-kind', 'perp');
  const perps = toolbar.getByTestId('search-perp-row');
  await expect(perps).toHaveCount(3);
  await expect(options.nth(2)).toHaveAttribute('data-kind', 'perp');
  await expect(perps.nth(0)).toContainText('0.001 TOYCOIN');
  await expect(perps.nth(0)).toContainText(FAKE_COIN_PERP);
  await expect(perps.nth(0)).toContainText('perp · Crypto');
  await expect(perps.nth(2)).toContainText(FAKE_FX_PERP);
  await expect(perps.nth(2)).toContainText('paused');

  await perps.nth(0).click();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(stripPerp(page, FAKE_COIN_PERP)).toContainText(`0.001 TOYCOIN · ${FAKE_COIN_PERP}`);
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('title', `0.001 TOYCOIN · ${FAKE_COIN_PERP} · perp`);
  await expect(header(page)).toContainText('0.001 TOYCOIN');
  // A perp is not an event: nothing went to the search history.
  await expect.poll(() => desk.core.pageData.saved?.tabs).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: DEFAULT_INTERVAL }]);
  expect(desk.core.pageData.saved?.history ?? []).toEqual([]);
});

test('the perp tab draws candles, its header gives the marks, the index, funding with the time to the next and leverage, and its book both sides best first with the spread', async ({ page, desk }) => {
  const now = Date.now();
  desk.core.perps.setMarket(
    FAKE_COIN_PERP,
    {
      settlementMark: { price: 62_500_000, tsMs: now },
      referencePrice: { price: 62_499_800, tsMs: now },
      leverageEstimate: '5.25',
      leverageEstimates: [
        { notionalDollars: 1000, leverage: '5.25' },
        { notionalDollars: 1_000_000, leverage: '3.9' },
      ],
    },
    { rate: '0.000125', nextFundingTimeMs: now + (3 * 3600 + 12 * 60 + 30) * 1000, markPrice: 62_500_000 },
  );
  // Sizes in 0.01 contracts; prices per contract in micro-dollars: a contract is 0.001 of the underlying, so $62.4999 is 62,499.90.
  desk.core.perps.setBook(FAKE_COIN_PERP, {
    bids: [
      [62_499_900, 500],
      [62_499_000, 1200],
    ],
    asks: [
      [62_500_100, 300],
      [62_501_000, 800],
    ],
  });
  await openPerp(page, desk);

  await expect(header(page).getByTestId('perp-interval-15m')).toHaveAttribute('aria-pressed', 'true');
  await drawn(chart(page));
  await expect(chart(page).getByText('loading')).toHaveCount(0);
  await expect(chart(page).getByText("couldn't read the bars")).toHaveCount(0);
  await desk.flush();
  const reads = desk.core.perps.reads.filter((r) => r.kind === 'candles');
  expect(reads[0]).toMatchObject({ ticker: FAKE_COIN_PERP, periodMinutes: DEFAULT_INTERVAL });
  expect(reads[0]!.toTs! - reads[0]!.fromTs!).toBe(LOOKBACK_BARS * DEFAULT_INTERVAL * 60);

  await expect(header(page).getByTestId('perp-mark')).toHaveText('Mark 62,500.00 $62.5000');
  await expect(header(page).getByTestId('perp-index')).toHaveText('Index 62,499.80 $62.4998');
  await expect(header(page).getByTestId('perp-funding')).toHaveText('Funding 0.0125% in 3h 12m');
  await expect(header(page).getByTestId('perp-leverage')).toHaveText('Leverage 5.25× $1K 5.25× $1M 3.9×');
  await expect(header(page)).toContainText('trades around the clock');

  // The asks above, the best at the bottom next to the spread; the bids below, the best at the top.
  const asks = book(page).getByTestId('perp-book-ask');
  const bids = book(page).getByTestId('perp-book-bid');
  await expect(asks).toHaveCount(2);
  await expect(bids).toHaveCount(2);
  await expect(asks.nth(1)).toContainText('62,500.10');
  await expect(asks.nth(1)).toContainText('$62.5001');
  await expect(asks.nth(0)).toContainText('62,501.00');
  await expect(bids.nth(0)).toContainText('62,499.90');
  await expect(bids.nth(1)).toContainText('62,499.00');
  await expect(book(page).getByTestId('perp-spread')).toHaveText('spread 0.20 ($0.0002)');
  await expect(book(page).getByText('no orders on the book')).toHaveCount(0);
});

test('an interval switch reads that interval\'s candles and redraws, and the interval is kept with the tab through a close and Ctrl+Shift+T', async ({ page, desk }) => {
  await openPerp(page, desk);
  const before = await drawn(chart(page));

  await header(page).getByTestId('perp-interval-1h').click();
  await expect(header(page).getByTestId('perp-interval-1h')).toHaveAttribute('aria-pressed', 'true');
  await expect(header(page).getByTestId('perp-interval-15m')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await paint(chart(page))).hash).not.toBe(before.hash);
  await drawn(chart(page));
  await desk.flush();
  const hourly = desk.core.perps.reads.filter((r) => r.kind === 'candles' && r.periodMinutes === 60);
  expect(hourly.length).toBeGreaterThanOrEqual(1);
  expect(hourly[0]!.toTs! - hourly[0]!.fromTs!).toBe(LOOKBACK_BARS * 60 * 60);
  await expect.poll(() => desk.core.pageData.saved?.tabs.find((t) => t.kind === 'perp')?.interval).toBe(60);

  await page.getByRole('button', { name: `Close ${FAKE_COIN_PERP}` }).click();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+T');
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(header(page).getByTestId('perp-interval-1h')).toHaveAttribute('aria-pressed', 'true');
  await drawn(chart(page));
});

/** `count` bars of 15 minutes ending with the one open now, on the clock's grid; the oldest `up` rise (open below close), the rest fall. */
function bars(count: number, up: number): PerpBar[] {
  const step = DEFAULT_INTERVAL * 60;
  const last = Math.floor(Date.now() / 1000 / step) * step;
  const [lo, hi] = [62_400_000, 62_600_000];
  return Array.from({ length: count }, (_, i) => {
    const start = last - (count - 1 - i) * step;
    const rising = i < up;
    return {
      startMs: start * 1000,
      endMs: (start + step) * 1000,
      price: { open: rising ? lo : hi, high: hi + 50_000, low: lo - 50_000, close: rising ? hi : lo },
      bid: null,
      ask: null,
      volume: 500,
    };
  });
}

// History on scroll (chart/chart-history.ts, as the event chart's): the first read holds the newest 400 bars, and nothing older is read
// until the owner scrolls. Dragging the chart back reads the 400 before them, once, and draws them where the drag left blank, the view
// staying put. The older bars rise (the up colour) and the newer fall (the down colour), so the colour in each part of the plot tells
// which bars are drawn there, whatever the price axis's fit (a perp's axis fits the visible bars).
test('scrolling the perp chart back reads the candles before the oldest held, once, and draws them in place', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, DEFAULT_INTERVAL, bars(700, 300));
  await openPerp(page, desk);
  await drawn(chart(page));
  await desk.flush();
  const first = desk.core.perps.reads.filter((r) => r.kind === 'candles').at(0)!;
  expect(first.toTs! - first.fromTs!).toBe(LOOKBACK_BARS * DEFAULT_INTERVAL * 60);
  const older = () => desk.core.perps.count('candles', (r) => r.toTs! <= first.fromTs!);
  expect(older()).toBe(0);

  const plot = (await chart(page).locator('table').first().boundingBox())!;
  // Every bar held falls: no up colour anywhere yet.
  expect((await sides(chart(page), plot.x, plot.x + plot.width)).up).toBeLessThan(20);
  const y = plot.y + plot.height * 0.4;
  await page.mouse.move(plot.x + plot.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(plot.x + plot.width * 0.7, y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(older).toBe(1);
  const read = desk.core.perps.reads.find((r) => r.kind === 'candles' && r.toTs! <= first.fromTs!)!;
  expect(read).toMatchObject({ ticker: FAKE_COIN_PERP, periodMinutes: DEFAULT_INTERVAL, fromTs: first.fromTs! - LOOKBACK_BARS * DEFAULT_INTERVAL * 60, toTs: first.fromTs });

  // The older bars are drawn on the left; the right still holds the newer ones, so the view did not jump.
  await expect.poll(async () => (await sides(chart(page), plot.x, plot.x + plot.width * 0.4)).up, { message: 'the older bars are drawn' }).toBeGreaterThan(300);
  const right = await sides(chart(page), plot.x + plot.width * 0.6, plot.x + plot.width * 0.8);
  expect(right.down).toBeGreaterThan(300);
  expect(right.up).toBeLessThan(right.down / 10);
  await desk.flush();
  expect(older()).toBe(1);
});

// The owner, at the chart's gate (2026-11-27): a perp's spread is tiny, so lines under the candles hid on their edges. They are drawn over
// them now, in the bid's blue and the ask's amber: here the bid sits inside every rising candle's body and the ask in the wicks above it,
// and the bid shows in as many pixel columns as the ask. The Bid/Ask chip hides both, and the choice (one for every chart) is kept
// through a reload of the page.
test('the perp chart draws the bid and ask over the candles in their own colours, and the Bid/Ask chip hides them through a reload', async ({ page, desk }) => {
  const quote = (price: number) => ({ open: price, high: price, low: price, close: price });
  // Rising bodies from 62,400,000 to 62,600,000 with wicks 50,000 beyond: the bid in the bodies, the ask in the upper wicks.
  desk.core.perps.setBars(FAKE_COIN_PERP, DEFAULT_INTERVAL, bars(LOOKBACK_BARS, LOOKBACK_BARS).map((b) => ({ ...b, bid: quote(62_500_000), ask: quote(62_625_000) })));
  await openPerp(page, desk);
  await drawn(chart(page));
  const quotes = header(page).getByTestId('perp-quotes');
  await expect(quotes).toHaveAttribute('aria-pressed', 'true');
  const plot = (await chart(page).locator('table').first().boundingBox())!;
  const across = () => sides(chart(page), plot.x + plot.width * 0.1, plot.x + plot.width * 0.8);
  await expect.poll(async () => (await across()).ask, { message: 'the ask is drawn' }).toBeGreaterThan(200);
  const shown = await across();
  expect(shown.bidColumns).toBeGreaterThan(shown.askColumns * 0.95);
  expect(shown.up).toBeGreaterThan(300); // the candles under them

  await quotes.click();
  await expect(quotes).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await across()).bid, { message: 'the bid is hidden' }).toBe(0);
  expect((await across()).ask).toBe(0);

  await expect.poll(() => desk.core.pageData.saved?.tabs).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: DEFAULT_INTERVAL }]);
  await page.reload();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(header(page).getByTestId('perp-quotes')).toHaveAttribute('aria-pressed', 'false');
  await drawn(chart(page));
  const reloaded = await across();
  expect(reloaded.up).toBeGreaterThan(300);
  expect(reloaded.bid + reloaded.ask).toBe(0);

  await header(page).getByTestId('perp-quotes').click();
  await expect(header(page).getByTestId('perp-quotes')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await across()).bid, { message: 'the bid is shown again' }).toBeGreaterThan(200);
});

test('the chart type (decision 59): Line draws the closes over see-through candles, kept with the tab through a reload, and a new tab starts with it', async ({ page, desk }) => {
  // Rising bodies, so the candles are drawn in the rising colour.
  desk.core.perps.setBars(FAKE_COIN_PERP, DEFAULT_INTERVAL, bars(LOOKBACK_BARS, LOOKBACK_BARS));
  await openPerp(page, desk);
  await drawn(chart(page));
  const type = header(page).getByTestId('perp-chart-type');
  await expect(type).toContainText('Candles');
  const plot = (await chart(page).locator('table').first().boundingBox())!;
  const across = () => sides(chart(page), plot.x + plot.width * 0.1, plot.x + plot.width * 0.8);
  await expect.poll(async () => (await across()).up, { message: 'the candles are drawn' }).toBeGreaterThan(300);
  const candlesUp = (await across()).up;

  await type.click();
  await page.getByTestId('perp-chart-type-list').locator('[data-value="line"]').click();
  await expect(type).toContainText('Line');
  // The candles go see-through (the volume's columns keep their colour).
  await expect.poll(async () => (await across()).up, { message: 'the candles are see-through' }).toBeLessThan(candlesUp / 2);

  // Every type draws without an error (the HLC area is a series of the app's own), then Line again.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const [value, name] of [['bars', 'Bars'], ['hollowCandles', 'Hollow candles'], ['volumeCandles', 'Volume candles'], ['lineMarkers', 'Line with markers'], ['stepLine', 'Step line'], ['area', 'Area'], ['hlcArea', 'HLC area'], ['baseline', 'Baseline'], ['columns', 'Columns'], ['highLow', 'High-low'], ['heikinAshi', 'Heikin Ashi'], ['line', 'Line']] as const) {
    await type.click();
    await page.getByTestId('perp-chart-type-list').locator(`[data-value="${value}"]`).click();
    await expect(type).toContainText(name);
    await drawn(chart(page));
  }
  expect(errors).toEqual([]);
  await expect.poll(() => desk.core.pageData.saved?.tabs).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: DEFAULT_INTERVAL, chartType: 'line' }]);

  await page.reload();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(header(page).getByTestId('perp-chart-type')).toContainText('Line');
  await openPerp(page, desk, FAKE_SHARE_PERP, { loaded: true, override: true });
  await expect(header(page).getByTestId('perp-chart-type')).toContainText('Line');
});

test("the marks' and the index's chips draw their lines at the header's values, kept through a reload (decision 58, 185a)", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, DEFAULT_INTERVAL, bars(LOOKBACK_BARS, LOOKBACK_BARS));
  await openPerp(page, desk);
  await drawn(chart(page));
  const lines = chart(page).getByTestId('perp-mark-line');
  await expect(lines).toHaveCount(0);
  for (const kind of ['mark', 'liquidation', 'index']) await expect(header(page).getByTestId(`perp-marks-${kind}`)).toHaveAttribute('aria-pressed', 'false');

  await header(page).getByTestId('perp-marks-mark').click();
  await header(page).getByTestId('perp-marks-index').click();
  await expect(lines).toHaveText([/^Settlement mark [\d,]+\.\d{2}$/, /^Index [\d,]+\.\d{2}$/]);
  // Each at the header's value.
  const at = async (i: number) => (await lines.nth(i).textContent())!.split(' ').at(-1)!;
  await expect(header(page).getByTestId('perp-mark')).toContainText(await at(0));
  await expect(header(page).getByTestId('perp-index')).toContainText(await at(1));

  await expect.poll(() => desk.core.pageData.saved?.tabs).toEqual([{ kind: 'perp', ticker: FAKE_COIN_PERP, interval: DEFAULT_INTERVAL }]);
  await page.reload();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(header(page).getByTestId('perp-marks-mark')).toHaveAttribute('aria-pressed', 'true');
  await expect(chart(page).getByTestId('perp-mark-line')).toHaveCount(2);
  await header(page).getByTestId('perp-marks-mark').click();
  await expect(chart(page).getByTestId('perp-mark-line')).toHaveText([/^Index /]);
});

test('a failed read of the candles says so in the chart, and the next answer draws', async ({ page, desk }) => {
  // The first candles read waits for the market's numbers, so it is made once (after React's double mount): this failure is the one shown.
  desk.core.perps.failNext('candles');
  await openPerp(page, desk);
  await expect(chart(page).getByText("couldn't read the bars")).toBeVisible();
  expect((await paint(chart(page))).colourful).toBeLessThan(100);
  // No click: the chart reads again after its first wait (2 s) and draws.
  await expect(chart(page).getByText("couldn't read the bars")).toHaveCount(0, { timeout: 6_000 });
  await drawn(chart(page));
  expect(desk.core.perps.count('candles')).toBeGreaterThanOrEqual(2);
  await expect(header(page).getByTestId('perp-mark')).not.toContainText('—');
});

test('the inactive perp shows its empty book, no quote and no candles, without breaking', async ({ page, desk }) => {
  await openPerp(page, desk, FAKE_FX_PERP);
  await expect(header(page)).toContainText('1 TOYFX');
  await expect(header(page)).toContainText('Status paused');
  await expect(header(page).getByTestId('perp-last')).toHaveText('Last — —'); // the underlying's price, then the price per contract
  await expect(header(page).getByTestId('perp-mark')).toHaveText('Mark — —');
  await expect(header(page).getByTestId('perp-index')).toHaveText('Index — —');
  await expect(header(page).getByTestId('perp-leverage')).toHaveText('Leverage —');
  await expect(header(page).getByTestId('perp-funding')).toContainText('Funding —');
  // Before its first read the book says it is loading, not that it is empty.
  await expect.poll(() => desk.core.perps.count('book')).toBeGreaterThanOrEqual(1);
  await expect(book(page).getByText('no orders on the book')).toBeVisible();
  await expect(book(page).getByTestId('perp-spread')).toHaveText('spread —');
  await expect(book(page).getByTestId('perp-book-bid')).toHaveCount(0);
  await expect(book(page).getByTestId('perp-book-ask')).toHaveCount(0);
  // The candles were read and none came: the chart is empty, not loading and not failed.
  await expect.poll(() => desk.core.perps.count('candles')).toBeGreaterThanOrEqual(1);
  await expect(chart(page).getByText('loading')).toHaveCount(0);
  await expect(chart(page).getByText("couldn't read the bars")).toHaveCount(0);
  await expect(header(page).getByText("couldn't read the perp")).toHaveCount(0);
  expect((await paint(chart(page))).colourful).toBeLessThan(100);
});

// A hidden tab reads nothing and keeps what it holds; a closed one reads nothing either. The page's timers run on Playwright's clock,
// installed before the page loads, so a minute passes in one step: past every poll (the book's 2 s, the market's and the candles' 5 s)
// and every retry's wait. While shown, the same step makes the book read again, so the clock does drive the reads.
test('a hidden perp tab, then a closed one, makes no more perp reads', async ({ page, desk }) => {
  const EVENT = 'KXFAKEPERPHIDE-26NOV27';
  desk.core.addMarket({ ticker: `${EVENT}-A`, title: 'Fake hider alpha', eventTicker: EVENT });
  desk.core.events.set(EVENT, eventView(EVENT, [{ ticker: `${EVENT}-A`, label: 'Alpha', yesBid: 3000, yesAsk: 3400 }]));
  await page.clock.install();
  await page.goto('/');
  await desk.flush();
  await openEvent(page, `${EVENT}-A`);
  await expect(eventTab(page, EVENT)).toBeVisible();
  await openPerp(page, desk, FAKE_COIN_PERP, { loaded: true, override: true });
  await drawn(chart(page));
  await expect(book(page).getByTestId('perp-book-bid').first()).toBeVisible();
  await desk.flush();
  const shownBook = desk.core.perps.count('book');
  await page.clock.fastForward(BOOK_POLL_MS + 500);
  await expect.poll(() => desk.core.perps.count('book')).toBeGreaterThan(shownBook);

  const reads = () => (['market', 'candles', 'book'] as const).map((kind) => desk.core.perps.count(kind));
  await page.getByTestId(`tab-${EVENT}`).click();
  await expect(perpTab(page)).toHaveCount(0);
  await desk.flush();
  const hidden = reads();
  await page.clock.fastForward(60_000);
  await desk.flush();
  expect(reads()).toEqual(hidden);

  await page.getByRole('button', { name: `Close ${FAKE_COIN_PERP}` }).click();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveCount(0);
  await page.clock.fastForward(60_000);
  await desk.flush();
  expect(reads()).toEqual(hidden);
});

// The latest candles reach now, so the candle in progress, which the fake core serves through now as Kalshi does, is read again with them.
test('a shown perp tab reads its latest candles up to now every 5 s; hidden with a detector on, every 30 s', async ({ page, desk }) => {
  await page.clock.install();
  await openPerp(page, desk);
  await drawn(chart(page));
  await desk.flush();
  const candleReads = () => desk.core.perps.reads.filter((r) => r.kind === 'candles');
  const shown = candleReads().length;
  await page.clock.fastForward(CANDLES_POLL_MS + 500);
  await expect.poll(() => candleReads().length).toBeGreaterThan(shown);
  const nowSec = (await page.evaluate(() => Date.now())) / 1000;
  expect(nowSec - candleReads().at(-1)!.toTs!).toBeLessThan(2);

  // Hidden with a detector on: the read the hide brings, then the next only after 30 s.
  await page.getByTestId('panel-detections').getByTestId('detector-engulfing-on').click();
  await page.getByTestId('tab-strip').getByRole('tab', { name: 'Account' }).click();
  await expect(perpTab(page)).toHaveCount(0);
  await desk.flush();
  const hidden = candleReads().length;
  await page.clock.fastForward(CANDLES_HIDDEN_POLL_MS - 5_000);
  await desk.flush();
  expect(candleReads().length).toBe(hidden);
  await page.clock.fastForward(5_500);
  await expect.poll(() => candleReads().length).toBeGreaterThan(hidden);
});

test("a perp's star lists it under Favorites, saved with the workspace; its row brings its tab, and the ✕ takes it away", async ({ page, desk }) => {
  const favorites = page.getByTestId('side-panel').locator('section[data-section-id="favorites"]');
  const row = favorites.getByTestId(`favorite-perp-row-${FAKE_COIN_PERP}`);
  const star = () => header(page).getByTestId('perp-star');
  await openPerp(page, desk);
  await expect(star()).toHaveAttribute('aria-pressed', 'false');
  await expect(favorites.getByTestId('favorites-list')).toContainText('No favorites yet. Star a perp or an event');

  await star().click();
  await expect(star()).toHaveAttribute('aria-pressed', 'true');
  await expect(row).toContainText('0.001 TOYCOIN');
  await expect(row).toContainText(FAKE_COIN_PERP);
  await expect(favorites.getByTestId('favorites-list')).toContainText('1 perp');
  await expect.poll(() => desk.core.pageData.saved?.favoritePerps).toEqual([{ ticker: FAKE_COIN_PERP, title: '0.001 TOYCOIN' }]);

  // From another perp's tab, the row brings the starred perp's tab forward; the other tab's star is its own.
  await openPerp(page, desk, FAKE_SHARE_PERP, { loaded: true, override: true });
  await expect(star()).toHaveAttribute('aria-pressed', 'false');
  await favorites.getByTestId(`favorite-perp-open-${FAKE_COIN_PERP}`).click();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(stripPerp(page, FAKE_SHARE_PERP)).toBeVisible();

  // A reload keeps it.
  await page.reload();
  await expect(star()).toHaveAttribute('aria-pressed', 'true');
  await expect(row).toBeVisible();

  await favorites.getByTestId(`favorite-perp-remove-${FAKE_COIN_PERP}`).click();
  await expect(row).toHaveCount(0);
  await expect(star()).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => desk.core.pageData.saved?.favoritePerps).toBeUndefined();
});

test('a perp tab survives a reload of the saved workspace next to an event tab, with its interval and in view', async ({ page, desk }) => {
  const EVENT = 'KXFAKEPERPNEXT-26NOV27';
  desk.core.addMarket({ ticker: `${EVENT}-A`, title: 'Fake neighbour alpha', eventTicker: EVENT });
  desk.core.events.set(EVENT, eventView(EVENT, [{ ticker: `${EVENT}-A`, label: 'Alpha', yesBid: 3000, yesAsk: 3400 }]));
  await page.goto('/');
  await desk.flush();
  await openEvent(page, `${EVENT}-A`);
  await expect(eventTab(page, EVENT)).toBeVisible();
  await openPerp(page, desk, FAKE_COIN_PERP, { loaded: true, override: true });
  await header(page).getByTestId('perp-interval-1h').click();
  // The page saves a moment after the last change.
  await expect.poll(() => desk.core.pageData.saved?.tabs.map((t) => (t.kind === 'perp' ? `${t.ticker}@${t.interval}` : t.eventTicker))).toEqual([EVENT, `${FAKE_COIN_PERP}@60`]);
  await expect.poll(() => desk.core.pageData.saved?.active).toBe(1);

  await page.reload();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(stripPerp(page, FAKE_COIN_PERP)).toContainText(`0.001 TOYCOIN · ${FAKE_COIN_PERP}`);
  await expect(page.getByTestId(`tab-${EVENT}`)).toBeVisible();
  await expect(header(page).getByTestId('perp-interval-1h')).toHaveAttribute('aria-pressed', 'true');
  await drawn(chart(page));

  await page.getByTestId(`tab-${EVENT}`).click();
  await expect(eventTab(page, EVENT)).toBeVisible();
  await expect(perpTab(page)).toHaveCount(0);
  await stripPerp(page, FAKE_COIN_PERP).click();
  await expect(perpTab(page)).toBeVisible();
  await drawn(chart(page));
});

test("the owner's perps position is on its chart and in the Account section with the perps equity and a resting perps order, and Open on the Account tab brings its tab", async ({ page, desk }) => {
  // A long in the primary account and a short in a market's isolated subaccount; the fake perp is 0.001 TOYCOIN a contract, so a contract's
  // $59.51234 is 59,512.34 for the coin.
  desk.core.account.setPerpPosition(FAKE_COIN_PERP, 5, 59_512_340, -1_250_000);
  desk.core.account.setPerpPosition(FAKE_COIN_PERP, -200, 60_000_000, 3_000_000, 70);
  desk.core.account.setPerpEquity(512_340_000);
  desk.core.account.addPerpOrder({ orderId: 'p-1', ticker: FAKE_COIN_PERP, action: 'buy', price: 58_000_000, count: 5 });
  await openPerp(page, desk);
  await drawn(chart(page));
  await expect(chart(page).getByTestId('perp-position')).toHaveText(['Long 0.05 at 59,512.34', 'Short 2 at 60,000.00']);

  const perps = panelAccount(page).getByRole('table', { name: 'Perps', exact: true }).locator('tbody tr');
  await expect(perps).toHaveCount(2);
  await expect(perps.nth(0)).toContainText('Long 0.05');
  await expect(perps.nth(0)).toContainText('$59.51234');
  await expect(perps.nth(0)).toContainText('−$1.25');
  await expect(perps.nth(1)).toContainText('Short 2');
  await expect(perps.nth(1)).toContainText('+$3.00');
  await expect(panelAccount(page).getByTestId('balance-line')).toHaveText('Cash — · Portfolio — · Perps $512.34');
  // The resting perps order, in the one resting orders list, and in the toolbar's count.
  await expect(panelAccount(page).getByRole('list', { name: 'Resting orders', exact: true }).getByRole('listitem')).toHaveText([/Buy 0\.05 at \$58\.00/]);
  await expect(page.getByTestId('toolbar-summary')).toHaveText('orders 1');

  // Flat again: the line and its words go.
  desk.core.account.setPerpPosition(FAKE_COIN_PERP, 0, 0, 0, 70);
  await expect(chart(page).getByTestId('perp-position')).toHaveText(['Long 0.05 at 59,512.34']);

  await page.getByTestId('tab-account').click();
  await expect(accountTab(page).getByText('Perps equity')).toBeVisible();
  await accountTab(page).getByRole('table', { name: 'Perps', exact: true }).getByRole('button', { name: `Open ${FAKE_COIN_PERP}` }).click();
  await expect(stripPerp(page, FAKE_COIN_PERP)).toHaveAttribute('aria-selected', 'true');
  await expect(perpTab(page)).toBeVisible();
});
