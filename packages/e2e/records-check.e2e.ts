// The check against Kalshi's file (the records phase's step 4, Kenning's decision 65): a button in the Records section's year block opens Windows' Open dialog
// (the fake `recordsFile` bridge), the file's text goes to the core (`records-check`), and the answer shows under the year's figures. Scripts against the
// fake core and the shim's fake bridge; every name, figure and ID is synthetic. The page's own words and test ids; no sleeps.
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import type { RecordsCheck, RecordsCheckOutcome, RecordsFileOutcome, RecordsYear } from '@improvedbroccoli/protocol';
import { accountTab, expect, test } from './fixtures';

const NAME = 'transactions-2026.csv';
const CSV = 'subtrader_id,type\nsynthetic,trade\n';
const FILE: RecordsFileOutcome = { name: NAME, text: CSV };

const year = (over: Partial<RecordsYear> = {}): RecordsYear => ({
  year: 2026, years: [2026, 2025],
  lots: 5, proceeds: '3500.00', cost: '3103.50', gain: '396.50', gainWithoutFees: '410.84', fees: '14.34',
  byBox: { C: { lots: 3, proceeds: '1500.00', cost: '1100.50', gain: '399.50' }, F: { lots: 2, proceeds: '2000.00', cost: '2003.00', gain: '-3.00' } },
  openLots: 3,
  credits: { total: '5.00', applied: 2, notApplied: 1, unreadable: 0 },
  interest: null,
  problems: { count: 0, lines: [] },
  ...over,
});
const years = (): RecordsYear[] => [year(), year({ year: 2025, lots: 1 })];

const check = (over: Partial<RecordsCheck> = {}): RecordsCheck => ({
  year: 2026,
  rows: 12, otherYears: 2, through: '2026-10-31', afterFile: 1,
  matched: 9, different: 1, onlyKalshi: 1, onlyImprovedbroccoli: 1,
  kalshi: { withFees: '1234.567', withoutFees: '1300.00', fees: '65.433' },
  improvedbroccoli: { withFees: '1229.50', withoutFees: '1300.00', fees: '70.50' },
  totalsAgree: false,
  credits: '5.00', kalshiWithCredits: '1239.567', creditsUnreadable: 0,
  subtraders: [{ id: '0a1b2c3d-1111-4222-8333-444455556666', rows: 12, subaccounts: [0] }],
  unreadable: { count: 3, lines: ["Line 14: the close time isn't a date.", 'Line 20: the type is "transfer", not trade.'] },
  lots: {
    count: 4,
    lines: [
      { status: 'different', market: 'KXFAKE-26OCT10-T50', side: 'yes', count: '3', opened: '2026-10-10 09:30:00', closed: '2026-10-11 11:00:05', what: 'close fee: Kalshi 0.0012, improvedbroccoli 0.0011' },
      { status: 'only-kalshi', market: 'KXFAKE-26SEP01-B10', side: 'no', count: '2.5', opened: '2026-09-01 10:00:00', closed: '2026-09-02 15:45:00', what: '' },
      { status: 'only-improvedbroccoli', market: 'KXFAKE-26AUG15-T20', side: 'yes', count: '1', opened: '2026-08-15 08:00:00', closed: '2026-08-16 12:00:00', what: '' },
    ],
  },
  ...over,
});
const ok = (c: RecordsCheck = check()): RecordsCheckOutcome => ({ ok: true, check: c });

const id = (testId: string) => (page: Page) => accountTab(page).getByTestId(testId);
const button = id('records-check-open');
const status = id('records-check-status');
const result = id('records-check-result');

/** Loads the page with the year's figures, then clicks the check's button (the fake dialog answers at once). */
async function run(page: Page, desk: FakeDesk): Promise<void> {
  desk.core.recordsYears = years();
  await page.goto('/');
  await desk.flush();
  await button(page).click();
  await desk.flush();
}

test('without the bridge the button is greyed and says the desktop app is needed', async ({ page, desk }) => {
  desk.core.recordsYears = years();
  await page.goto('/');
  await desk.flush();
  await expect(button(page)).toBeDisabled();
  await expect(button(page)).toHaveAttribute('title', 'Checking needs the desktop app.');
});

test.describe('a cancelled dialog', () => {
  test.use({ deskOptions: { recordsFile: { outcome: null } } });
  test('changes nothing: no ask, an empty status', async ({ page, desk }) => {
    await run(page, desk);
    expect(await desk.recordsFileOpens()).toBe(1);
    expect(desk.core.recordsCheckCalls).toEqual([]);
    await expect(status(page)).toHaveText('');
    await expect(result(page)).toHaveCount(0);
  });
});

test.describe('a file main refuses', () => {
  test.use({ deskOptions: { recordsFile: { outcome: { refused: "That file is over 20 MB; Kalshi's yearly transactions file is far smaller." } } } });
  test('shows main’s words and asks nothing', async ({ page, desk }) => {
    await run(page, desk);
    await expect(status(page)).toHaveText("That file is over 20 MB; Kalshi's yearly transactions file is far smaller.");
    expect(desk.core.recordsCheckCalls).toEqual([]);
    await expect(result(page)).toHaveCount(0);
  });
});

test.describe('a full result', () => {
  test.use({ deskOptions: { recordsFile: { outcome: FILE } } });
  test('shows the file line, the counts, the totals, the verdict, the credits, the subtrader, the unreadable rows and the lots', async ({ page, desk }) => {
    desk.core.recordsCheckOutcome = ok(check({ creditsUnreadable: 1 }));
    await run(page, desk);
    const r = result(page);
    await expect(r).toBeVisible();
    await expect(r).toHaveAttribute('role', 'region');
    await expect(r).toHaveAttribute('aria-label', "The check against Kalshi's file");
    await expect(status(page)).toHaveText('');
    expect(desk.core.recordsCheckCalls).toEqual([{ year: 2026, length: CSV.length }]);

    await expect(r.getByTestId('records-check-file')).toHaveText(
      `${NAME}: 12 rows for 2026, through 2026-10-31. 2 rows of other years aren't compared. 1 of improvedbroccoli's lots closed after 2026-10-31 isn't compared.`,
    );
    await expect(r.getByTestId('records-check-counts')).toHaveText("Matched 9 · different 1 · only Kalshi's 1 · only improvedbroccoli's 1");

    // Cents on the page, the exact figure on hover (a figure with more than cents).
    await expect(r.getByTestId('records-check-kalshi-withFees')).toHaveText('1,234.57');
    await expect(r.getByTestId('records-check-kalshi-withFees')).toHaveAttribute('title', '1,234.567');
    await expect(r.getByTestId('records-check-kalshi-withoutFees')).toHaveText('1,300.00');
    await expect(r.getByTestId('records-check-kalshi-fees')).toHaveText('65.43');
    await expect(r.getByTestId('records-check-kalshi-fees')).toHaveAttribute('title', '65.433');
    await expect(r.getByTestId('records-check-improvedbroccoli-withFees')).toHaveText('1,229.50');
    await expect(r.getByTestId('records-check-improvedbroccoli-withoutFees')).toHaveText('1,300.00');
    await expect(r.getByTestId('records-check-improvedbroccoli-fees')).toHaveText('70.50');
    await expect(r.getByTestId('records-check-verdict')).toHaveText('The totals differ by more than $0.01.');
    await expect(r.getByTestId('records-check-credits')).toHaveText(
      "With 2026's credits to 2026-10-31 ($5.00), Kalshi's Tax Info page should show $1,239.57 with fees. 1 credit record couldn't be read, so this may be short.",
    );
    await expect(r.getByTestId('records-check-subtrader')).toHaveText(["Kalshi's subtrader 0a1b2c3d…6666: 12 rows, matched to subaccount 0."]);
    await expect(r.getByTestId('records-check-subtrader')).toHaveAttribute('title', '0a1b2c3d-1111-4222-8333-444455556666');

    const unreadable = r.getByTestId('records-check-unreadable');
    await expect(unreadable.locator('summary')).toHaveText("3 rows couldn't be compared");
    await unreadable.locator('summary').click();
    await expect(r.getByTestId('records-check-unreadable-line')).toHaveText(["Line 14: the close time isn't a date.", 'Line 20: the type is "transfer", not trade.']);
    await expect(r.getByTestId('records-check-unreadable-more')).toHaveText('and 1 more');

    const lots = r.getByTestId('records-check-lots');
    await expect(lots.locator('summary')).toHaveText('4 lots need a look');
    await lots.locator('summary').click();
    await expect(r.getByTestId('records-check-lot')).toHaveText([
      'Different · KXFAKE-26OCT10-T50 YES 3 · opened 2026-10-10 09:30:00 · closed 2026-10-11 11:00:05: close fee: Kalshi 0.0012, improvedbroccoli 0.0011',
      "Only Kalshi's · KXFAKE-26SEP01-B10 NO 2.5 · opened 2026-09-01 10:00:00 · closed 2026-09-02 15:45:00",
      "Only improvedbroccoli's · KXFAKE-26AUG15-T20 YES 1 · opened 2026-08-15 08:00:00 · closed 2026-08-16 12:00:00",
    ]);
    await expect(r.getByTestId('records-check-lots-more')).toHaveText('and 1 more');
    await expect(r.getByTestId('records-check-lots-none')).toHaveCount(0);
  });

  test('a core that refuses the file shows its reason and no result', async ({ page, desk }) => {
    desk.core.recordsCheckOutcome = { ok: false, reason: "This isn't Kalshi's transactions file: it has no quantity_fp column." };
    await run(page, desk);
    await expect(status(page)).toHaveText("This isn't Kalshi's transactions file: it has no quantity_fp column.");
    await expect(result(page)).toHaveCount(0);
    expect(desk.core.recordsCheckCalls).toEqual([{ year: 2026, length: CSV.length }]);
  });

  test('a check that fails to run says so and shows no result', async ({ page, desk }) => {
    desk.core.recordsCheckOutcome = ok();
    desk.core.failRecordsCheckNext = 'the ledger is busy';
    await run(page, desk);
    await expect(status(page)).toHaveText("The check couldn't run: the ledger is busy");
    await expect(result(page)).toHaveCount(0);
  });

  test('every lot matched and the totals agreeing say so, with no lots list', async ({ page, desk }) => {
    desk.core.recordsCheckOutcome = ok(check({ totalsAgree: true, matched: 11, different: 0, onlyKalshi: 0, onlyImprovedbroccoli: 0, lots: { count: 0, lines: [] } }));
    await run(page, desk);
    await expect(result(page).getByTestId('records-check-lots-none')).toHaveText('Every lot matched.');
    await expect(result(page).getByTestId('records-check-lots')).toHaveCount(0);
    await expect(result(page).getByTestId('records-check-verdict')).toHaveText('The totals agree within $0.01.');
  });

  test('a file with no rows in the year says nothing was compared and shows no counts, verdict or lots', async ({ page, desk }) => {
    desk.core.recordsCheckOutcome = ok(check({
      rows: 0, otherYears: 0, through: null, afterFile: 0, matched: 0, different: 0, onlyKalshi: 0, onlyImprovedbroccoli: 0, subtraders: [], lots: { count: 0, lines: [] },
      unreadable: { count: 2, lines: ["Line 2: the close time isn't a date.",'Line 3: the type is "transfer", not trade.'] },
    }));
    await run(page, desk);
    const r = result(page);
    await expect(r.getByTestId('records-check-file')).toHaveText(`${NAME}: no rows for 2026.`);
    await expect(r.getByTestId('records-check-nothing')).toHaveText('Nothing was compared.');
    await expect(r.getByTestId('records-check-unreadable').locator('summary')).toHaveText("2 rows couldn't be compared");
    for (const gone of ['counts', 'totals', 'verdict', 'credits', 'subtrader', 'lots', 'lots-none']) await expect(r.getByTestId(`records-check-${gone}`)).toHaveCount(0);
    await expect(r).not.toContainText('Every lot matched.');
  });

  test('choosing another year clears the result', async ({ page, desk }) => {
    desk.core.recordsCheckOutcome = ok();
    await run(page, desk);
    await expect(result(page)).toBeVisible();
    await accountTab(page).getByTestId('records-year-select').click();
    await page.getByTestId('records-year-select-list').locator('[data-value="2025"]').click();
    await expect(accountTab(page).getByTestId('records-year-select')).toHaveText('2025');
    await expect(result(page)).toHaveCount(0);
  });
});
