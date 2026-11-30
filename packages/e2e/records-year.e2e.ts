// The year's figures in the Account tab's Records section (the records phase's step 3): the fake core answers `records-year` and
// `records-interest` from the entries a test sets. Synthetic figures only.
import type { RecordsBackfillState, RecordsYear } from '@improvedbroccoli/protocol';
import { accountTab, expect, test } from './fixtures';

const year = (over: Partial<RecordsYear>): RecordsYear => ({
  year: 2026, years: [2026, 2025],
  lots: 5, proceeds: '3500.00', cost: '3103.50', gain: '396.50', gainWithoutFees: '410.84', fees: '14.34',
  byBox: { C: { lots: 3, proceeds: '1500.00', cost: '1100.504567', gain: '399.50' }, F: { lots: 2, proceeds: '2000.00', cost: '2003.00', gain: '-3.00' } },
  openLots: 3,
  credits: { total: '5.00', applied: 2, notApplied: 1, unreadable: 0 },
  interest: null,
  problems: { count: 3, lines: ['A fill of KXFAKE-1 could not be read.', 'A settlement of KXFAKE-2 disagrees with the lots.'] },
  ...over,
});
const year2025 = (): RecordsYear => year({
  year: 2025, lots: 1, proceeds: '10.00', cost: '13.00', gain: '-3.00', gainWithoutFees: '-3.00', fees: '0.00', openLots: 1,
  byBox: { C: { lots: 1, proceeds: '10.00', cost: '13.00', gain: '-3.00' }, F: { lots: 0, proceeds: '0.00', cost: '0.00', gain: '0.00' } },
  credits: { total: '0.00', applied: 0, notApplied: 0, unreadable: 0 },
});
const block = (page: Parameters<typeof accountTab>[0]) => accountTab(page).getByTestId('records-year');

test('the year’s figures show: the boxes, the lines under them and what the lots couldn’t square', async ({ page, desk }) => {
  desk.core.recordsYears = [year({}), year2025()];
  await page.goto('/');
  await desk.flush();
  const b = block(page);
  await expect(b.getByTestId('records-year-select')).toHaveText('2026');
  await expect(b.getByTestId('records-year-C-lots')).toHaveText('3');
  await expect(b.getByTestId('records-year-C-proceeds')).toHaveText('1,500.00');
  await expect(b.getByTestId('records-year-C-cost')).toHaveText('1,100.50'); // cents on the page, the exact figure on hover
  await expect(b.getByTestId('records-year-C-cost')).toHaveAttribute('title', '1,100.504567');
  await expect(b.getByTestId('records-year-C-gain')).toHaveText('399.50');
  await expect(b.getByTestId('records-year-F-lots')).toHaveText('2');
  await expect(b.getByTestId('records-year-F-gain')).toHaveText('-3.00');
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('5');
  await expect(b.getByTestId('records-year-total-proceeds')).toHaveText('3,500.00');
  await expect(b.getByTestId('records-year-total-gain')).toHaveText('396.50');
  await expect(b.getByTestId('records-year-before-fees')).toHaveText('Gain or loss before fees: $410.84');
  await expect(b.getByTestId('records-year-fees')).toHaveText('Fees: $14.34');
  await expect(b.getByTestId('records-year-credits')).toHaveText('Credits and rewards: $5.00 (2 applied) · 1 not applied, so not counted');
  await expect(b.getByTestId('records-year-open')).toHaveText('Still open: 3 lots (not in the report until they close).');
  await expect(b.getByTestId('records-year-left-out')).toHaveText("Deposits, withdrawals and transfers aren't gains or losses and aren't counted.");
  await expect(b.getByTestId('records-interest-line')).toHaveText('Not typed in yet.');
  await expect(b.getByTestId('records-year-problems-none')).toHaveCount(0);
  const problems = b.getByTestId('records-year-problems');
  await expect(problems.locator('summary')).toHaveText("3 things the lots couldn't square");
  await problems.locator('summary').click();
  await expect(b.getByTestId('records-year-problem')).toHaveText(['A fill of KXFAKE-1 could not be read.', 'A settlement of KXFAKE-2 disagrees with the lots.']);
  await expect(b.getByTestId('records-year-problems-more')).toHaveText('and 1 more');
  expect(desk.core.recordsYearCalls).toEqual([null]);
});

test('choosing an earlier year asks for it and words the open lots for the year’s end', async ({ page, desk }) => {
  desk.core.recordsYears = [year({}), year2025()];
  await page.goto('/');
  await desk.flush();
  const b = block(page);
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('5');
  await b.getByTestId('records-year-select').click(); // the page's own select: its list carries each year as a value
  await page.getByTestId('records-year-select-list').locator('[data-value="2025"]').click();
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('1');
  await expect(b.getByTestId('records-year-select')).toHaveText('2025');
  await expect(b.getByTestId('records-year-open')).toHaveText("Still open at the year's end: 1 lot (in the year-end values, not the report).");
  await expect(b.getByTestId('records-year-before-fees')).toHaveText('Gain or loss before fees: -$3.00');
  await expect(b.getByTestId('records-year-credits')).toHaveText('Credits and rewards: $0.00 (0 applied)');
  expect(desk.core.recordsYearCalls).toEqual([null, 2025]);
});

test('the interest typed in is saved as the form shows it, refused when it is not dollars and cents, and cleared by an empty box', async ({ page, desk }) => {
  desk.core.recordsYears = [year({}), year2025()];
  await page.goto('/');
  await desk.flush();
  const b = block(page);
  const input = b.getByTestId('records-interest-input');
  const line = b.getByTestId('records-interest-line');
  await expect(line).toHaveText('Not typed in yet.');

  await input.fill('1,234.5');
  await b.getByTestId('records-interest-save').click();
  await expect(input).toHaveValue('1234.50');
  await expect(line).toHaveText(/^Typed in on \d{4}-\d{2}-\d{2}\.$/);
  expect(desk.core.interestCalls).toEqual([{ year: 2026, amount: '1234.5' }]);

  await input.fill('12.345');
  await b.getByTestId('records-interest-save').click();
  await expect(line).toHaveText('Type dollars and cents as on the form, like 12.34.');
  await desk.flush();
  expect(desk.core.interestCalls).toHaveLength(1); // nothing was sent

  await input.fill('');
  await b.getByTestId('records-interest-save').click();
  await expect(line).toHaveText('Not typed in yet.');
  await expect(input).toHaveValue('');
  expect(desk.core.interestCalls).toEqual([{ year: 2026, amount: '1234.5' }, { year: 2026, amount: null }]);
});

test('a figures ask that fails says so, and Refresh shows them again', async ({ page, desk }) => {
  desk.core.recordsYears = [year({}), year2025()];
  await page.goto('/');
  await desk.flush();
  const b = block(page);
  const status = b.getByTestId('records-year-status');
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('5');
  desk.core.failRecordsYearNext = 'the ledger is busy';
  await b.getByTestId('records-year-refresh').click();
  await expect(status).toHaveText("The year's figures can't be read now: the ledger is busy");
  await b.getByTestId('records-year-refresh').click();
  await expect(status).toHaveText('');
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('5');
  expect(desk.core.recordsYearCalls).toEqual([null, 2026, 2026]);
});

test('a finished backfill makes the page ask again for the year it shows', async ({ page, desk }) => {
  const idle: RecordsBackfillState = { status: 'idle', step: '', fillsRead: 0, fillsAdded: 0, marketsToRead: 0, marketsRead: 0, resultsAdded: 0, marketsSkipped: 0, marketsFailed: 0, fillsUnreadable: 0, resultsFromClose: 0, startedAtMs: null, endedAtMs: null, error: null };
  desk.core.recordsYears = [year({}), year2025()];
  desk.core.backfillStates = [idle, { ...idle, status: 'running', step: 'Reading fills from Kalshi’s older records…' }, { ...idle, status: 'done', fillsRead: 10, endedAtMs: new Date(2026, 10, 25, 14, 5).getTime() }];
  await page.goto('/');
  await desk.flush();
  const tab = accountTab(page);
  await expect(block(page).getByTestId('records-year-total-lots')).toHaveText('5');
  await expect.poll(() => desk.core.backfillCalls).toEqual(['status']);
  expect(desk.core.recordsYearCalls).toEqual([null]);
  await tab.getByTestId('backfill-start').click(); // running now; the page polls each second, and the next answer is done
  await expect.poll(() => desk.core.recordsYearCalls, { timeout: 10_000 }).toEqual([null, 2026]);
  await expect(tab.getByTestId('backfill-status')).toContainText('Read 10 fills');
});

test('with nothing the lots couldn’t square, the block says so and has no list', async ({ page, desk }) => {
  desk.core.recordsYears = [year({ problems: { count: 0, lines: [] } })];
  await page.goto('/');
  await desk.flush();
  const b = block(page);
  await expect(b.getByTestId('records-year-problems-none')).toHaveText('Every fill and settlement squared with the lots.');
  await expect(b.getByTestId('records-year-problems')).toHaveCount(0);
  await expect(b.locator('details')).toHaveCount(0);
});

test('a core that refuses at first is asked again, and the figures show after the retry', async ({ page, desk }) => {
  desk.core.recordsYears = [year({}), year2025()];
  desk.core.failRecordsYearNext = 'the ledger is not available';
  await page.goto('/');
  const b = block(page);
  await expect(b.getByTestId('records-year-status')).toHaveText("The year's figures can't be read now: the ledger is not available");
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('5', { timeout: 8000 });
  expect(desk.core.recordsYearCalls).toEqual([null, null]);
});

test('a save that fails says the interest may not have been saved, and Save works again', async ({ page, desk }) => {
  desk.core.recordsYears = [year({}), year2025()];
  await page.goto('/');
  await desk.flush();
  const b = block(page);
  await expect(b.getByTestId('records-year-total-lots')).toHaveText('5');
  await b.getByTestId('records-interest-input').fill('12.34');
  desk.core.failRecordsYearNext = 'the ledger is busy';
  await b.getByTestId('records-interest-save').click();
  await expect(b.getByTestId('records-interest-line')).toHaveText('The interest may not have been saved: the ledger is busy. Refresh to see.');
  await expect(b.getByTestId('records-interest-save')).toBeEnabled();
  await expect(b.getByTestId('records-interest-input')).toHaveValue('12.34');
});
