// The records backfill's button and line (the records phase's step 2): the Account tab's Records section asks the core for the read's state
// once on opening and every second while it runs. A script against the fake core, whose answers the test lists; synthetic counts only.
import type { RecordsBackfillState } from '@improvedbroccoli/protocol';
import { accountTab, expect, test } from './fixtures';

const state = (over: Partial<RecordsBackfillState>): RecordsBackfillState => ({
  status: 'idle', step: '', fillsRead: 0, fillsAdded: 0, marketsToRead: 0, marketsRead: 0, resultsAdded: 0, marketsSkipped: 0, marketsFailed: 0, fillsUnreadable: 0, resultsFromClose: 0, startedAtMs: null, endedAtMs: null, error: null, ...over,
});
const IDLE = 'Reads every fill from 1 January 2026 on, and the results of markets you traded, into the ledger. Only reads from Kalshi.';

test('the idle line shows on opening the Account tab; a failed start says the read can’t start', async ({ page, desk }) => {
  await page.goto('/');
  await desk.flush();
  const status = accountTab(page).getByTestId('backfill-status');
  await expect(status).toHaveText(IDLE);
  await expect(accountTab(page).getByTestId('backfill-start')).toBeEnabled();
  await expect(accountTab(page).getByTestId('backfill-cancel')).toHaveCount(0);
  await expect.poll(() => desk.core.backfillCalls).toEqual(['status']); // asked once the core was connected, and not again while idle

  desk.core.failBackfillNext = 'the core is busy';
  await accountTab(page).getByTestId('backfill-start').click();
  await expect(status).toHaveText("The read can't start now: the core is busy");
});

test('Read my history starts, shows the step and Cancel while it runs by polling, then the counts when done', async ({ page, desk }) => {
  const endedAtMs = new Date(2026, 10, 25, 14, 5).getTime();
  desk.core.backfillStates = [
    state({}), // the answer to the opening ask
    state({ status: 'running', step: 'Reading fills from Kalshi’s older records…' }),
    state({ status: 'running', step: 'Reading market results: 120 of 340' }),
    state({ status: 'done', fillsRead: 1234, fillsAdded: 56, resultsAdded: 78, marketsSkipped: 3, endedAtMs }),
  ];
  await page.goto('/');
  await desk.flush();
  const tab = accountTab(page);
  const status = tab.getByTestId('backfill-status');
  await expect(status).toHaveText(IDLE);
  await expect.poll(() => desk.core.backfillCalls).toEqual(['status']); // the opening ask is answered before the clock is taken over
  // The page's clock is Playwright's from here and stands still, so the second between polls passes only when the test says so.
  await page.clock.install({ time: new Date(2026, 10, 25, 14, 0) });
  await page.clock.pauseAt(new Date(2026, 10, 25, 14, 0, 1));
  await tab.getByTestId('backfill-start').click();
  await expect(status).toHaveText('Reading fills from Kalshi’s older records…');
  await expect(tab.getByTestId('backfill-start')).toBeDisabled();
  await expect(tab.getByTestId('backfill-cancel')).toBeVisible();

  await page.clock.runFor(1_000);
  await expect(status).toHaveText('Reading market results: 120 of 340');
  await page.clock.runFor(1_000);
  await expect(status).toHaveText('Read 1,234 fills (56 new) and 78 market results (3 not settled yet or not found), at 14:05.');
  await expect(tab.getByTestId('backfill-start')).toBeEnabled();
  await expect(tab.getByTestId('backfill-cancel')).toHaveCount(0);

  // Polling has stopped: no more status asks come with time.
  await desk.flush();
  const calls = desk.core.backfillCalls.length;
  await page.clock.runFor(3_000);
  await desk.flush();
  expect(desk.core.backfillCalls).toHaveLength(calls);
});

test('Cancel during a run stops it and says to read again', async ({ page, desk }) => {
  desk.core.backfillStates = [state({ status: 'running', step: 'Reading market results: 1 of 340' })];
  await page.goto('/');
  await desk.flush();
  const tab = accountTab(page);
  await expect(tab.getByTestId('backfill-status')).toHaveText('Reading market results: 1 of 340');
  await tab.getByTestId('backfill-cancel').click();
  await expect(tab.getByTestId('backfill-status')).toHaveText('Cancelled. Read again to continue.');
  await expect(tab.getByTestId('backfill-start')).toBeEnabled();
  expect(desk.core.backfillCalls).toContain('cancel');
});

test('a failed Cancel says the read couldn’t be cancelled', async ({ page, desk }) => {
  desk.core.backfillStates = [state({ status: 'running', step: 'Reading market results: 1 of 340' })];
  await page.goto('/');
  await desk.flush();
  const tab = accountTab(page);
  await expect(tab.getByTestId('backfill-cancel')).toBeVisible();
  desk.core.failBackfillNext = 'the core is busy';
  await tab.getByTestId('backfill-cancel').click();
  await expect(tab.getByTestId('backfill-status')).toHaveText("The read couldn't be cancelled: the core is busy");
});

test('a core that refuses the status ask is not asked again every second', async ({ page, desk }) => {
  desk.core.failBackfillNext = 'the records backfill is not available';
  await page.goto('/');
  await desk.flush();
  await expect.poll(() => desk.core.backfillCalls).toEqual(['status']);
  await page.waitForTimeout(2_500); // two poll periods
  await desk.flush();
  expect(desk.core.backfillCalls).toEqual(['status']);
  await expect(accountTab(page).getByTestId('backfill-status')).toHaveText(IDLE);
});
