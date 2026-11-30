// The ledger export (Kenning's decision 66): the Account tab's Records section opens a dialog that writes the ledger as CSV, Excel or both. A script against
// the fake core and the shim's fake `ledgerExport` bridge; synthetic rows only. The page's own words and test ids; no sleeps.
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import type { LedgerExportRow } from '@improvedbroccoli/protocol';
import { accountTab, expect, test } from './fixtures';

const FOLDER = 'C:\\Users\\owner\\Documents';
const CHOSEN = 'D:\\Records';
/** The page's clock: a fixed local date, so the prefilled name is known. */
const TODAY = new Date(2026, 10, 25, 12, 0, 0);

const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 12, 0, 0).getTime();
const row = (id: string, tsMs: number, kind: LedgerExportRow['kind'] = 'fill'): LedgerExportRow => ({
  tsMs,
  kind,
  market: 'KXFAKE-26NOV22-T50',
  side: 'yes',
  action: 'buy',
  count: '1',
  price: '0.42',
  amount: '0.42',
  fee: '0.02',
  liquidity: 'taker',
  result: null,
  subaccount: 0,
  orderId: null,
  id,
  note: null,
});
const ROWS = [row('a', at(2026, 1, 3)), row('b', at(2026, 6, 10), 'settlement'), row('c', at(2026, 11, 20))];

const dialog = (page: Page) => page.getByTestId('ledger-export-dialog');

/** Loads the page on the Account tab, with the clock fixed and three rows in the ledger, and opens the export dialog. */
async function openDialog(page: Page, desk: FakeDesk): Promise<void> {
  await page.clock.setFixedTime(TODAY);
  desk.core.ledgerRows = ROWS;
  await page.goto('/');
  await desk.flush();
  await accountTab(page).getByTestId('ledger-export-open').click();
  await expect(dialog(page)).toBeVisible();
}

test.describe('with the bridge', () => {
  test.use({ deskOptions: { ledgerExport: { folder: FOLDER, chosen: CHOSEN, existing: [] } } });

  test('the dialog opens ready (both formats, the folder, today’s name, the count); Browse, one format, Export and Show in folder', async ({ page, desk }) => {
    await openDialog(page, desk);
    await expect(page.getByTestId('ledger-export-csv')).toBeChecked();
    await expect(page.getByTestId('ledger-export-xlsx')).toBeChecked();
    await expect(page.getByTestId('ledger-export-folder')).toHaveValue(FOLDER);
    await expect(page.getByTestId('ledger-export-name')).toHaveValue('2026-11-25');
    await expect(page.getByTestId('ledger-export-files')).toHaveText('→ 2026-11-25.csv, 2026-11-25.xlsx');
    await expect(page.getByTestId('ledger-export-count')).toHaveText('3 rows, from 2026-01-03 to 2026-11-20');

    // The last ticked format can't be unticked.
    await page.getByTestId('ledger-export-csv').uncheck();
    await expect(page.getByTestId('ledger-export-xlsx')).toBeDisabled();
    await expect(page.getByTestId('ledger-export-files')).toHaveText('→ 2026-11-25.xlsx');
    await page.getByTestId('ledger-export-csv').check();
    await expect(page.getByTestId('ledger-export-xlsx')).toBeEnabled();

    await page.getByTestId('ledger-export-browse').click();
    await expect(page.getByTestId('ledger-export-folder')).toHaveValue(CHOSEN);

    await page.getByTestId('ledger-export-go').click();
    await expect(page.getByTestId('ledger-export-result')).toHaveText('Exported 3 rows: 2026-11-25.csv, 2026-11-25.xlsx');
    const calls = await desk.ledgerExportCalls();
    expect(calls.filter((c) => c.name === 'write')).toEqual([
      { name: 'write', request: { folder: CHOSEN, name: '2026-11-25', csv: true, xlsx: true, replace: false }, rowCount: 3 },
    ]);
    expect(calls.find((c) => c.name === 'chooseFolder')).toEqual({ name: 'chooseFolder', from: FOLDER });

    await page.getByTestId('ledger-export-show').click();
    await expect.poll(async () => (await desk.ledgerExportCalls()).find((c) => c.name === 'showInFolder')).toEqual({ name: 'showInFolder', path: `${CHOSEN}\\2026-11-25.csv` });
    await page.getByTestId('ledger-export-close').click();
    await expect(dialog(page)).toBeHidden();
  });

  test.describe('a file that exists', () => {
    test.use({ deskOptions: { ledgerExport: { folder: FOLDER, existing: ['2026-11-25.csv'] } } });

    test('the question names it; Back returns to the form; Replace writes with replace', async ({ page, desk }) => {
      await openDialog(page, desk);
      await page.getByTestId('ledger-export-go').click();
      await expect(page.getByTestId('ledger-export-replace')).toHaveText('Replace 2026-11-25.csv?');

      await page.getByTestId('ledger-export-replace-no').click();
      await expect(page.getByTestId('ledger-export-name')).toHaveValue('2026-11-25');
      await expect(page.getByTestId('ledger-export-replace')).toBeHidden();

      await page.getByTestId('ledger-export-go').click();
      await page.getByTestId('ledger-export-replace-yes').click();
      await expect(page.getByTestId('ledger-export-result')).toHaveText('Exported 3 rows: 2026-11-25.csv, 2026-11-25.xlsx');
      const writes = (await desk.ledgerExportCalls()).filter((c) => c.name === 'write');
      expect(writes.map((c) => (c.name === 'write' ? c.request.replace : null))).toEqual([false, false, true]);
    });
  });

  test('a bad name disables Export and says why; a failed read says the ledger can’t be read', async ({ page, desk }) => {
    await openDialog(page, desk);
    await page.getByTestId('ledger-export-name').fill('bad:name');
    await expect(page.getByTestId('ledger-export-go')).toBeDisabled();
    await expect(page.getByTestId('ledger-export-problem')).toContainText('A name can\'t have');
    await page.getByTestId('ledger-export-name').fill('good-name');
    await expect(page.getByTestId('ledger-export-go')).toBeEnabled();
    await expect(page.getByTestId('ledger-export-problem')).toHaveText('');

    // The read before the write fails once: nothing is written.
    desk.core.failLedgerExportNext = 'the ledger is busy';
    await page.getByTestId('ledger-export-go').click();
    await expect(page.getByTestId('ledger-export-problem')).toHaveText(''); // said once, by the count line
    await expect(page.getByTestId('ledger-export-count')).toContainText("The ledger can't be read now:");
    expect((await desk.ledgerExportCalls()).filter((c) => c.name === 'write')).toHaveLength(0);
  });
});

test('without the bridge the button is greyed and says the desktop app is needed', async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();
  const button = accountTab(page).getByTestId('ledger-export-open');
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute('title', 'Exporting the ledger needs the desktop app.');
});
