// The Form 8949 export (the records phase's step 5, Kenning's decision 65): a button in the Records section's year block opens the ledger export's dialog for the
// year shown; the core builds the file (`records-8949`) and the dialog writes it through the fake `ledgerExport` bridge. Scripts against the fake core and
// the shim's fake bridge; every figure and name is synthetic. The page's own words and test ids; no sleeps.
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import type { Form8949File, RecordsYear } from '@improvedbroccoli/protocol';
import { accountTab, expect, test } from './fixtures';

const FOLDER = 'C:\\Users\\owner\\Documents';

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

/** A small synthetic file for a year: a short CSV text and a sheet of a header, a row, a blank line and a total. */
const file = (y: number, over: Partial<Form8949File> = {}): Form8949File => ({
  year: y,
  rows: 12,
  leftOut: 0,
  problems: 0,
  csv: `\ufeff(a) Description of property,(b) Date acquired\r\nSynthetic ${y} contract,01/02/${y}\r\n`,
  sheet: {
    sheet: `Form 8949 ${y}`,
    data: [
      [{ value: '(a) Description of property', type: 'text', bold: true }, { value: '(d) Proceeds', type: 'text', bold: true }],
      [{ value: `Synthetic ${y} contract`, type: 'text' }, { value: 1.5, type: 'number', format: '0.00' }],
      [],
      [{ value: 'Total: 1 lot', type: 'text', bold: true }, { value: 1.5, type: 'number', format: '0.00', bold: true }],
    ],
    columnWidths: [36, 12],
    stickyRows: 1,
  },
  ...over,
});

const open = (page: Page) => accountTab(page).getByTestId('records-8949-open');
const dialog = (page: Page) => page.getByTestId('ledger-export-dialog');
const count = (page: Page) => page.getByTestId('ledger-export-count');
/** The years the core was asked for: under the dev server's StrictMode a dialog's opening read can run twice, so a script checks the years, not how often. */
const asked = (desk: FakeDesk): number[] => [...new Set(desk.core.form8949Calls)];

/** Loads the page on the Account tab with the years' figures and a file for each year, and waits for the year block. */
async function load(page: Page, desk: FakeDesk, files: Form8949File[] = [file(2026), file(2025, { rows: 3 })]): Promise<void> {
  desk.core.recordsYears = [year(), year({ year: 2025 })];
  desk.core.form8949Files = files;
  await page.goto('/');
  await desk.flush();
  await expect(open(page)).toBeVisible();
}

test('without the bridge the button is greyed and says the desktop app is needed', async ({ page, desk }) => {
  await load(page, desk);
  await expect(open(page)).toBeDisabled();
  await expect(open(page)).toHaveAttribute('title', 'Exporting needs the desktop app.');
});

test.describe('with the bridge', () => {
  test.use({ deskOptions: { ledgerExport: { folder: FOLDER, existing: [] } } });

  test('the dialog is headed for the year, names the file, counts the rows and writes the CSV and the sheet', async ({ page, desk }) => {
    const f = file(2026);
    await load(page, desk, [f]);
    await open(page).click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByText('Export Form 8949 for 2026', { exact: true })).toBeVisible();
    await expect(page.getByTestId('ledger-export-name')).toHaveValue('form-8949-2026');
    await expect(page.getByTestId('ledger-export-csv')).toBeChecked();
    await expect(page.getByTestId('ledger-export-xlsx')).toBeChecked();
    await expect(count(page)).toHaveText('12 rows for 2026');
    expect(asked(desk)).toEqual([2026]);
    const reads = desk.core.form8949Calls.length;

    // The file changes after the dialog opened: Export reads it afresh and writes the new one.
    const newer = file(2026, { csv: `${f.csv}Synthetic second line
` });
    desk.core.form8949Files = [newer];
    await page.getByTestId('ledger-export-go').click();
    const result = page.getByTestId('ledger-export-result');
    await expect(result).toContainText('form-8949-2026.csv');
    await expect(result).toContainText('form-8949-2026.xlsx');
    const writes = (await desk.ledgerExportCalls()).filter((c) => c.name === 'write');
    expect(writes).toEqual([
      {
        name: 'write',
        request: { folder: FOLDER, name: 'form-8949-2026', csv: true, xlsx: true, replace: false, form8949: { csvLength: newer.csv.length, sheetRows: newer.sheet.data.length } },
        rowCount: 0,
      },
    ]);
    // The export reads the file afresh before it writes.
    expect(desk.core.form8949Calls.length).toBe(reads + 1);
    expect(asked(desk)).toEqual([2026]);
  });

  test('lots that couldn’t be rows are counted in the reading line and pointed to the year’s problems', async ({ page, desk }) => {
    await load(page, desk, [file(2026, { leftOut: 2 })]);
    await open(page).click();
    await expect(count(page)).toHaveText("12 rows for 2026 · 2 lots couldn't be rows; they're listed under the year's problems");
    await page.getByTestId('ledger-export-cancel').click();
    await expect(dialog(page)).toBeHidden();

    desk.core.form8949Files = [file(2026, { rows: 1, leftOut: 1 })];
    await open(page).click();
    await expect(count(page)).toHaveText("1 row for 2026 · 1 lot couldn't be a row; it's listed under the year's problems");
  });

  test('lots left out and things the lots couldn’t square are both counted and pointed to the year’s problems', async ({ page, desk }) => {
    await load(page, desk, [file(2026, { leftOut: 1, problems: 2 })]);
    await open(page).click();
    await expect(count(page)).toHaveText("12 rows for 2026 · 1 lot couldn't be a row · 2 other things the lots couldn't square; they're listed under the year's problems");
  });

  test('a failed read at Export says the ledger can’t be read, and nothing is written', async ({ page, desk }) => {
    await load(page, desk);
    await open(page).click();
    await expect(count(page)).toHaveText('12 rows for 2026');

    // Export reads afresh first; when that read fails, nothing is written.
    desk.core.failForm8949Next = 'the ledger is busy';
    await page.getByTestId('ledger-export-go').click();
    await expect(count(page)).toContainText("The ledger can't be read now:");
    await expect(count(page)).toContainText('the ledger is busy');
    expect((await desk.ledgerExportCalls()).filter((c) => c.name === 'write')).toHaveLength(0);
  });

  test('choosing 2025 in the year block exports 2025', async ({ page, desk }) => {
    await load(page, desk);
    await accountTab(page).getByTestId('records-year-select').click();
    await page.getByTestId('records-year-select-list').locator('[data-value="2025"]').click();
    await expect(accountTab(page).getByTestId('records-year-select')).toHaveText('2025');
    await open(page).click();
    await expect(dialog(page).getByText('Export Form 8949 for 2025', { exact: true })).toBeVisible();
    await expect(page.getByTestId('ledger-export-name')).toHaveValue('form-8949-2025');
    await expect(count(page)).toHaveText('3 rows for 2025');
    expect(asked(desk)).toEqual([2025]);
  });
});
