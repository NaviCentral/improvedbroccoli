/**
 * The drawing tools (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1, step 1), against the fake core: the tools'
 * column down the chart's left edge, a horizontal line placed with one click and a trend line with two, Alt+H and Alt+T, Escape; each
 * instrument's drawings kept by the core, so they show at another interval and after a reload, and another instrument has its own; the
 * core's notice of a damaged or missing file in the chart's corner.
 *
 * The drawings are on the canvas: what is asserted is the chart's list of them in words (`chart-drawings`, for screen readers), and what
 * the fake core was asked to keep. Synthetic data only.
 */
import type { PerpBar } from '@improvedbroccoli/protocol';
import { FAKE_COIN_PERP, FAKE_SHARE_PERP } from '@improvedbroccoli/fake-core';
import type { Locator, Page } from '@playwright/test';
import { expect, openEvent, test } from './fixtures';

const MINUTE = 60_000;

/**
 * 300 one-minute bars ending now, rising from 100 to 130 in the coin's terms, in micro-dollars (a thousandth of a contract), whole: a
 * price that isn't a whole number of units draws no candle.
 */
function risingBars(nowMs: number): PerpBar[] {
  const first = Math.floor(nowMs / MINUTE) * MINUTE - 300 * MINUTE;
  const units = (p: number) => Math.round(p * 1000);
  return Array.from({ length: 300 }, (_, i) => {
    const open = 100 + i / 10;
    const close = open + 0.1;
    return { startMs: first + i * MINUTE, endMs: first + (i + 1) * MINUTE, price: { open: units(open), high: units(close + 0.5), low: units(open - 0.5), close: units(close) }, bid: null, ask: null, volume: 10 };
  });
}

const active = (page: Page) => page.locator('[data-tab-active]');
const tool = (page: Page, name: string): Locator => active(page).getByTestId(`drawing-tool-${name}`);
const drawings = (page: Page): Locator => active(page).locator('[data-testid="chart-drawings"] li');
const plot = (page: Page): Locator => active(page).locator('[data-testid="perp-chart"] canvas').first();

/** A click on the chart's plot at a share of its width and height (away from the price axis on the right). */
async function clickAt(page: Page, x: number, y: number): Promise<void> {
  const box = (await active(page).getByTestId('perp-chart').boundingBox())!;
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

async function openCoin(page: Page): Promise<void> {
  await openEvent(page, 'TOYCOIN', FAKE_COIN_PERP);
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await active(page).getByTestId('perp-interval-1m').click();
  await expect(plot(page)).toBeVisible();
}

test("draws a horizontal line with a click and a trend line with two, kept as the coin's: at another interval, after a reload, none on another perp", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');

  // The horizontal line: one click, at the price there; the tool goes back to the cursor, and the core keeps it.
  await tool(page, 'horizontalLine').click();
  await expect(tool(page, 'horizontalLine')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.6, 0.4);
  await expect(drawings(page)).toHaveCount(1);
  await expect(drawings(page).first()).toHaveText(/^Horizontal line \d+(\.\d+)?$/);
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => d.kind)).toEqual(['horizontalLine']);

  // The trend line (Alt+T): its first click holds an anchor and draws nothing yet; its second finishes it, anchored at bars' times.
  await page.keyboard.press('Alt+t');
  await expect(tool(page, 'trendLine')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.3, 0.7);
  await expect(drawings(page)).toHaveCount(1);
  await clickAt(page, 0.7, 0.3);
  await expect(drawings(page)).toHaveCount(2);
  const trend = drawings(page).nth(1);
  await expect(trend).toHaveText(/^Trend line \d+(\.\d+)? to \d+(\.\d+)?$/);
  const [from, to] = [Number(await trend.getAttribute('data-from')), Number(await trend.getAttribute('data-to'))];
  expect(to).toBeGreaterThan(from);
  expect([from % 60, to % 60]).toEqual([0, 0]);
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => d.kind)).toEqual(['horizontalLine', 'trendLine']);
  const words = await drawings(page).allTextContents();

  // Alt+H picks the horizontal line; Escape gives it up, and a click then draws nothing.
  await page.keyboard.press('Alt+h');
  await expect(tool(page, 'horizontalLine')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.5, 0.5);
  await expect(drawings(page)).toHaveCount(2);

  // The coin's drawings at another interval, and after a reload (the core kept them).
  await active(page).getByTestId('perp-interval-5m').click();
  await expect(drawings(page)).toHaveText(words);
  await expect.poll(() => desk.core.pageData.saved?.tabs.map((t) => ('ticker' in t ? [t.ticker, t.interval] : null))).toEqual([[FAKE_COIN_PERP, 5]]);
  await page.reload();
  await desk.flush();
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(drawings(page)).toHaveText(words);

  // Another perp has its own: none.
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(active(page).getByTestId('drawing-tools')).toBeVisible();
  await expect(drawings(page)).toHaveCount(0);
});

test("the core's notice that the drawings came from a backup shows in the chart's corner, until a drawing saved puts a file back", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  desk.core.pageData.drawingsNotice = 'restored-from-backup';
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const chart = active(page).getByTestId('perp-chart');
  await expect(chart).toContainText('drawings from a backup: the latest may be missing');
  await page.keyboard.press('Alt+h');
  await clickAt(page, 0.6, 0.4);
  await expect(drawings(page)).toHaveCount(1);
  await expect(chart).not.toContainText('drawings from a backup');
});

/** A drag on the chart's plot from one place to another (shares of its width and height). */
async function dragFrom(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = (await active(page).getByTestId('perp-chart').boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 6 });
  await page.mouse.up();
}

test('edits with the cursor: a click selects a drawing, a drag moves it or an anchor, Delete removes it, Ctrl+Z and Ctrl+Y undo and redo', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const saved = () => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => d.points.map((p) => p.price));

  // A horizontal line at 40% down; a click on it elsewhere along it selects it, and Remove can be used.
  await page.keyboard.press('Alt+h');
  await clickAt(page, 0.6, 0.4);
  await expect(drawings(page)).toHaveCount(1);
  const placed = (await drawings(page).first().textContent())!;
  await expect(drawings(page).first()).not.toHaveAttribute('data-selected');
  await expect(active(page).getByTestId('drawing-remove')).toBeDisabled();
  await clickAt(page, 0.3, 0.4);
  await expect(drawings(page).first()).toHaveAttribute('data-selected', '');
  await expect(active(page).getByTestId('drawing-remove')).toBeEnabled();

  // Dragged down and right by its line: a lower price and a later time, saved, the drawing under the pointer where it was let go.
  const time = Number(await drawings(page).first().getAttribute('data-from'));
  await dragFrom(page, [0.3, 0.4], [0.4, 0.55]);
  await expect(drawings(page).first()).not.toHaveText(placed);
  expect(Number(await drawings(page).first().getAttribute('data-from'))).toBeGreaterThan(time);
  const moved = (await drawings(page).first().textContent())!;
  expect(Number(moved.split(' ').pop())).toBeLessThan(Number(placed.split(' ').pop()));
  await expect.poll(saved).toHaveLength(1);
  await expect.poll(() => saved()?.[0]?.[0]).toBeCloseTo(Number(moved.split(' ').pop()), 3);
  await page.keyboard.press('Escape');
  await expect(drawings(page).first()).not.toHaveAttribute('data-selected');
  await clickAt(page, 0.2, 0.55);
  await expect(drawings(page).first()).toHaveAttribute('data-selected', '');

  // Ctrl+Z puts it back where it was placed, Ctrl+Y moves it again; each saved.
  await page.keyboard.press('Control+z');
  await expect(drawings(page).first()).toHaveText(placed);
  await page.keyboard.press('Control+y');
  await expect(drawings(page).first()).toHaveText(moved);

  // Delete removes it (the core drops the coin's list), and Ctrl+Z brings it back.
  await page.keyboard.press('Delete');
  await expect(drawings(page)).toHaveCount(0);
  await expect.poll(saved).toBeUndefined();
  await page.keyboard.press('Control+z');
  await expect(drawings(page)).toHaveText([moved]);
  await expect.poll(saved).toHaveLength(1);

  // A trend line's second anchor dragged right: that anchor moves, the first stays.
  await page.keyboard.press('Alt+t');
  await clickAt(page, 0.3, 0.75);
  await clickAt(page, 0.7, 0.25);
  const trend = drawings(page).nth(1);
  await expect(trend).toHaveText(/^Trend line/);
  const [from, to] = [await trend.getAttribute('data-from'), Number(await trend.getAttribute('data-to'))];
  await dragFrom(page, [0.7, 0.25], [0.8, 0.25]);
  await expect(trend).toHaveAttribute('data-from', from!);
  await expect.poll(async () => Number(await trend.getAttribute('data-to'))).toBeGreaterThan(to);
  await expect(trend).toHaveAttribute('data-selected', '');
  // The chart didn't scroll with the drag: the first anchor is still where it was placed, and a click there takes the line.
  await page.keyboard.press('Escape');
  await expect(trend).not.toHaveAttribute('data-selected');
  await clickAt(page, 0.3, 0.75);
  await expect(trend).toHaveAttribute('data-selected', '');
});

test('the rest of the first set: a ray, a horizontal ray (Alt+J), a vertical line (Alt+V), a parallel channel in three clicks, a Fibonacci retracement (Alt+F) and a rectangle', async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const price = String.raw`\d+(\.\d+)?`;

  await tool(page, 'ray').click();
  await clickAt(page, 0.3, 0.7);
  await clickAt(page, 0.45, 0.55);
  await page.keyboard.press('Alt+j');
  await clickAt(page, 0.4, 0.3);
  await page.keyboard.press('Alt+v');
  await clickAt(page, 0.5, 0.5);
  await tool(page, 'parallelChannel').click();
  await clickAt(page, 0.2, 0.85);
  await clickAt(page, 0.5, 0.65);
  await expect(drawings(page)).toHaveCount(3); // two clicks of three: nothing yet
  await clickAt(page, 0.35, 0.6);
  await page.keyboard.press('Alt+f');
  await clickAt(page, 0.6, 0.8);
  await clickAt(page, 0.7, 0.3);
  await tool(page, 'rectangle').click();
  await clickAt(page, 0.75, 0.7);
  await clickAt(page, 0.85, 0.6);

  await expect(drawings(page)).toHaveCount(6);
  const words = await drawings(page).allTextContents();
  const expected = [`^Ray ${price} to ${price}$`, `^Horizontal ray ${price}$`, '^Vertical line$', `^Parallel channel ${price} to ${price}$`, `^Fib retracement ${price} to ${price}$`, `^Rectangle ${price} to ${price}$`];
  words.forEach((w, i) => expect(w).toMatch(new RegExp(expected[i]!)));
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => [d.kind, d.points.length])).toEqual([
    ['ray', 2],
    ['horizontalRay', 1],
    ['verticalLine', 1],
    ['parallelChannel', 3],
    ['fibRetracement', 2],
    ['rectangle', 2],
  ]);
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
});

test("text: a click places it and asks for its words, a double-click asks again; the measure shows the change, the bars and the time until the next click, and isn't kept", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const dialog = page.getByTestId('drawing-text-dialog');
  const words = page.getByTestId('drawing-text-words');
  const saved = () => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => [d.kind, d.text]);

  // A text: no words, no OK; its words kept.
  await tool(page, 'text').click();
  await clickAt(page, 0.4, 0.4);
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('drawing-text-ok')).toBeDisabled();
  await words.fill('Support');
  await page.getByTestId('drawing-text-ok').click();
  await expect(drawings(page)).toHaveText(['Text: Support']);
  await expect.poll(saved).toEqual([['text', 'Support']]);

  // A double-click on its words asks again; Enter keeps the new words; Ctrl+Z gives the old ones back.
  const box = (await active(page).getByTestId('perp-chart').boundingBox())!;
  await page.mouse.dblclick(box.x + box.width * 0.4 + 12, box.y + box.height * 0.4 - 6);
  await expect(words).toHaveValue('Support');
  await words.fill('Resistance');
  await words.press('Enter');
  await expect(drawings(page)).toHaveText(['Text: Resistance']);
  await page.keyboard.press('Control+z');
  await expect(drawings(page)).toHaveText(['Text: Support']);

  // A new text cancelled draws nothing.
  await tool(page, 'text').click();
  await clickAt(page, 0.6, 0.6);
  await page.getByTestId('drawing-text-cancel').click();
  await expect(dialog).toHaveCount(0);
  await expect(drawings(page)).toHaveCount(1);

  // The measure, from low left to high right on the rising bars: a rise, its bars and time; gone at the next click; never kept.
  await tool(page, 'measure').click();
  await clickAt(page, 0.3, 0.7);
  await clickAt(page, 0.6, 0.4);
  const measured = active(page).getByTestId('chart-measure');
  await expect(measured).toHaveText(/^Measure: \+[\d.,]+ \(\+[\d.]+%\), \d+ bars, \d+(m|h)/);
  // On 1-minute bars with none missing, its bars are its minutes.
  const [, bars, h, m] = /(\d+) bars, (?:(\d+)h ?)?(?:(\d+)m)?/.exec((await measured.textContent())!)!;
  expect(Number(bars)).toBeGreaterThan(0);
  expect(Number(bars)).toBe(Number(h ?? 0) * 60 + Number(m ?? 0));
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.5, 0.9);
  await expect(active(page).getByTestId('chart-measure')).toHaveCount(0);
  await expect.poll(saved).toEqual([['text', 'Support']]);
});

test('magnet, lock and hide: an anchor on its bar\'s price, a locked drawing held still, all drawings hidden on every chart and shown again', async ({ page, desk }) => {
  const nowMs = Date.now();
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(nowMs));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const saved = () => desk.core.pageData.drawings.get(FAKE_COIN_PERP) ?? [];

  // The magnet: a horizontal line lands on its bar's open, high, low or close (the rising bars': open 100 + i/10, close 0.1 above,
  // high 0.5 over the close, low 0.5 under the open).
  await active(page).getByTestId('drawing-magnet').click();
  await expect(active(page).getByTestId('drawing-magnet')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Alt+h');
  await clickAt(page, 0.55, 0.45);
  await expect.poll(() => saved().length).toBe(1);
  const anchor = saved()[0]!.points[0]!;
  const first = (Math.floor(nowMs / MINUTE) * MINUTE - 300 * MINUTE) / 1000;
  const i = (anchor.time - first) / 60;
  const open = 100 + i / 10;
  expect([open, open + 0.1, open + 0.6, open - 0.5].some((p) => Math.abs(p - anchor.price) < 1e-9)).toBe(true);
  await active(page).getByTestId('drawing-magnet').click();

  // Lock: selected and locked, a drag leaves it where it was; it can still be removed; unlocked, it moves.
  await clickAt(page, 0.3, 0.45);
  await expect(drawings(page).first()).toHaveAttribute('data-selected', '');
  await active(page).getByTestId('drawing-lock').click();
  await expect(drawings(page).first()).toHaveText(/ \(locked\)$/);
  await expect.poll(() => saved()[0]?.locked).toBe(true);
  const locked = (await drawings(page).first().textContent())!;
  await dragFrom(page, [0.3, 0.45], [0.3, 0.6]);
  await expect(drawings(page).first()).toHaveText(locked);
  await active(page).getByTestId('drawing-lock').click();
  await expect(drawings(page).first()).not.toHaveText(/locked/);
  await dragFrom(page, [0.3, 0.45], [0.3, 0.6]);
  await expect(drawings(page).first()).not.toHaveText(locked.replace(' (locked)', ''));

  // Hide (Ctrl+Alt+H): hidden, a click on the line takes nothing; another perp's chart is hidden too; Ctrl+Alt+H shows them again.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Alt+h');
  const list = active(page).getByTestId('chart-drawings');
  await expect(list).toHaveAttribute('data-hidden', '');
  await expect(active(page).getByTestId('drawing-hide')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.3, 0.6);
  await expect(drawings(page).first()).not.toHaveAttribute('data-selected');
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');
  await expect(active(page).getByTestId('drawing-hide')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.5, 0.9); // the search field gives up the focus, which a key typed there keeps
  await page.keyboard.press('Control+Alt+h');
  await expect(active(page).getByTestId('drawing-hide')).toHaveAttribute('aria-pressed', 'false');

  // Hidden again, a drawing tool picked shows them, so a new drawing is never drawn unseen.
  await page.keyboard.press('Control+Alt+h');
  await page.keyboard.press('Alt+t');
  await expect(active(page).getByTestId('drawing-hide')).toHaveAttribute('aria-pressed', 'false');
  await expect(active(page).getByTestId('chart-drawings')).not.toHaveAttribute('data-hidden');
});

test('alerts: the bell sets one on a price (or on the drawing selected), the Alerts section lists it, and it fires when the price crosses, an only-once one then stopped', async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  const bars = risingBars(nowMs); // the last closes at 130, a minute before `nowMs`
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars);
  await page.clock.install({ time: nowMs + 5_000 });
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  const alerts = page.getByTestId('panel-alerts');
  await expect(alerts).toContainText('No alerts.');

  // On a price: the dialog starts at the last close, interrupting; crossing 131, only once, made quiet.
  await active(page).getByTestId('drawing-alert').click();
  await expect(page.getByTestId('drawing-alert-price')).toHaveValue('130');
  await expect(page.getByTestId('drawing-alert-interrupt')).toHaveAttribute('data-state', 'checked');
  await page.getByTestId('drawing-alert-price').fill('131');
  await page.getByTestId('drawing-alert-interrupt').click();
  await page.getByTestId('drawing-alert-ok').click();
  const first = alerts.getByTestId('alert-a1');
  await expect(first).toContainText('Crossing Price 131');
  await expect(first).toContainText('Only once, quiet');
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)).toEqual([{ id: 'a1', price: 131, condition: 'crossing', trigger: 'once' }]);

  // The price moves to 132 in the minute now forming: the next read of the latest candles (every 5 s) fires it, on the tab, quiet;
  // only once, it is stopped and the stop kept.
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, [...bars, { ...bars.at(-1)!, startMs: nowMs, endMs: nowMs + MINUTE, price: { open: 130_000, high: 132_500, low: 129_500, close: 132_000 } }]);
  await page.clock.fastForward(6_000);
  await expect(page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ })).toHaveText('alerts 1');
  await expect(first).toHaveAttribute('data-stopped', '');
  await expect(first).toContainText('fired: stopped');
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)?.[0]?.stopped).toBe(true);

  // On the drawing selected: a horizontal line, selected, the bell offers it as the alert's target.
  await page.keyboard.press('Alt+h');
  await clickAt(page, 0.6, 0.4);
  await clickAt(page, 0.3, 0.4);
  await expect(drawings(page).first()).toHaveAttribute('data-selected', '');
  await active(page).getByTestId('drawing-alert').click();
  await expect(page.getByTestId('drawing-alert-target')).toHaveText(/^Horizontal line \d/);
  await page.getByTestId('drawing-alert-ok').click();
  await expect(alerts.getByTestId('alert-a2')).toContainText(/^Crossing Horizontal line \d/);

  // Removed, it goes from the list and from what is kept.
  await alerts.getByTestId('alert-a1-remove').click();
  await expect(alerts.getByTestId('alert-a1')).toHaveCount(0);
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)?.map((a) => a.id)).toEqual(['a2']);
});

test("a hidden tab reads on while its instrument has an alert that can still fire: the coin's tab out of view, its price crossing fires the alert", async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  const bars = risingBars(nowMs); // the last closes at 130, a minute before `nowMs`
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars);
  await page.clock.install({ time: nowMs + 5_000 });
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  await active(page).getByTestId('drawing-alert').click();
  await page.getByTestId('drawing-alert-price').fill('131');
  await page.getByTestId('drawing-alert-ok').click();
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)?.length).toBe(1);

  // Another perp's tab in view: the coin's is hidden, its latest candles read every 30 s while its alert can still fire. The alert
  // interrupts (the dialog's start), so the hidden tab is marked as needing attention.
  await openEvent(page, 'TOYSHARE', FAKE_SHARE_PERP, { override: true });
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, [...bars, { ...bars.at(-1)!, startMs: nowMs, endMs: nowMs + MINUTE, price: { open: 130_000, high: 132_500, low: 129_500, close: 132_000 } }]);
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ })).toHaveText('alerts 1');
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)?.[0]).toMatchObject({ interrupt: true, stopped: true });
  await expect(page.getByTestId(`tab-perp-${FAKE_COIN_PERP}`).getByRole('img', { name: 'needs attention', exact: true })).toBeVisible();
  await expect(page.getByTestId(`tab-perp-${FAKE_SHARE_PERP}`)).toHaveAttribute('aria-selected', 'true');
});

test("an alert on an indicator (decision 58, 186a): set from its legend line at 1m, it fires from that interval's bars with the chart at 5m", async ({ page, desk }) => {
  const nowMs = Math.floor(Date.now() / MINUTE) * MINUTE;
  const bars = risingBars(nowMs); // closes rising to 130, above their average; the last a minute before `nowMs`
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, bars);
  await page.clock.install({ time: nowMs + 5_000 });
  await page.goto('/');
  await desk.flush();
  await openCoin(page);

  // SMA 9 from the Indicators dialog; the bell on its legend line opens the alert on it: the price crossing its line, to start.
  await active(page).getByTestId('perp-indicators').click();
  const dialog = page.getByTestId('indicators-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('indicators-search').fill('simple');
  await dialog.getByTestId('indicator-add-sma').click();
  await dialog.getByTestId('indicators-close').click();
  const legendLine = active(page).getByTestId('indicator-legend-1');
  await expect(legendLine).toContainText('SMA 9');
  await legendLine.hover(); // the line's buttons show on hover, as TradingView's
  await legendLine.getByTestId('indicator-alert-1').click();
  await expect(page.getByTestId('drawing-alert-target')).toHaveText('SMA 9 (1m)');
  await page.getByTestId('drawing-alert-ok').click();
  const alert = page.getByTestId('panel-alerts').getByTestId('alert-a1');
  await expect(alert).toContainText('SMA 9: Price crossing MA (1m)');
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)?.[0]).toMatchObject({ indicator: { kind: 'sma', params: { length: 9 }, interval: 1, view: 'yes', subject: { price: true }, against: { line: 'ma' } }, condition: 'crossing' });

  // The chart at 5m: the alert reads the 1m bars itself, starting afresh (its first read is where the price is). The minute now forming
  // then falls to 120, under the average: the next read fires it.
  await active(page).getByTestId('perp-interval-5m').click();
  // Its first read answered before its second is asked: once the fake core has seen two 1m reads since, a reading is held.
  const reads1m = () => desk.core.perps.reads.filter((r) => r.kind === 'candles' && r.periodMinutes === 1).length;
  const before = reads1m();
  await expect.poll(async () => (await page.clock.fastForward(6_000), reads1m())).toBeGreaterThanOrEqual(before + 2);
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, [...bars, { ...bars.at(-1)!, startMs: nowMs, endMs: nowMs + MINUTE, price: { open: 130_000, high: 130_000, low: 120_000, close: 120_000 } }]);
  const alertsButton = page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });
  await expect.poll(async () => (await page.clock.fastForward(6_000), alertsButton.textContent())).toBe('alerts 1');
  await expect(alert).toContainText('fired: stopped');

  // Edited from the list, with the chart at 5m: the dialog is on the alert's own indicator and interval; OK restarts it.
  await alert.getByTestId('alert-a1-edit').click();
  await expect(page.getByTestId('drawing-alert-target')).toHaveText('SMA 9 (1m)');
  await page.getByTestId('drawing-alert-ok').click();
  await expect(alert).not.toContainText('fired: stopped');
  await expect.poll(() => desk.core.pageData.alerts.get(FAKE_COIN_PERP)?.[0]?.stopped).toBeUndefined();
});

test("an anchored VWAP (decision 58, 183a): one click on a bar, its line from there on, kept as the coin's", async ({ page, desk }) => {
  desk.core.perps.setBars(FAKE_COIN_PERP, 1, risingBars(Date.now()));
  await page.goto('/');
  await desk.flush();
  await openCoin(page);
  await tool(page, 'anchoredVwap').click();
  await expect(tool(page, 'anchoredVwap')).toHaveAttribute('aria-pressed', 'true');
  await clickAt(page, 0.5, 0.5);
  await expect(drawings(page)).toHaveText(['Anchored VWAP']);
  await expect(tool(page, 'cursor')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => desk.core.pageData.drawings.get(FAKE_COIN_PERP)?.map((d) => d.kind)).toEqual(['anchoredVwap']);
});

