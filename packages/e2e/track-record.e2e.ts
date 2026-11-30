// The Track record section (packages/ui/src/TrackRecordPanel.tsx, docs/track-record.md) of the pinned Account tab, against the fake
// core (KaDesk's decision 62): the section asking for a market, an event picked in its own search box (it reads its series' record once), the
// no-snapshots state and its follow toggle, a ready record at two horizons with its figures, Refresh and a refused refresh, a refused
// first read, and the outcomes not read or partly read. Synthetic tickers only; no sleeps (waiting assertions and
// `desk.flush()`). The figures are SVG: their data attributes and the section's words are asserted, not the drawing.
import type { Page } from '@playwright/test';
import type { TrackOutcome, TrackSnapshot, UiToCore } from '@improvedbroccoli/protocol';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import { eventView, TRACK_RECORD_UNAVAILABLE, TRACK_SETTLE_MARGIN_SEC, TRACK_STORAGE_DOWN, trackOutcome, trackSnapshot } from '@improvedbroccoli/fake-core';
import { accountTab, expect, stripTab, test } from './fixtures';

const SERIES = 'KXFAKETR';
/** The event picked in the search box (its live view names the series); the record is of the series, not of this event. */
const EVENT = `${SERIES}-26NOV22`;
const MARKET = `${EVENT}-B55`;

// The record's events: three settled long ago, and one closed only ten minutes ago, which the core doesn't ask Kalshi about yet.
const E1 = `${SERIES}-26NOV17`;
const E2 = `${SERIES}-26NOV18`;
const E3 = `${SERIES}-26NOV19`;
const E4 = `${SERIES}-26NOV21`;
/** Added by the second read in the Refresh test. */
const E5 = `${SERIES}-26NOV20`;

const HOUR = 3600;
const DAY = 86_400;

// The panel's words (TrackRecordPanel.tsx): curly apostrophes.
const NO_EVENT = 'Search for a market above to see its series’ track record.';
const NO_SNAPSHOTS = 'No snapshots yet: follow this series to start its record';
const NO_SNAPSHOTS_FOLLOWED = 'No snapshots yet: improvedbroccoli takes its first snapshot at the series’ next horizon';
/** The page's wait before it asks again after a refusal (EVENT_RETRY_MS in packages/ui/src/use-event-live.ts). */
const EVENT_RETRY_MS = 5000;
const OUTCOMES_FAILED = 'No settled events can be shown: Kalshi’s outcomes couldn’t be read. Try Refresh.';
const OUTCOMES_PARTIAL = 'Some of Kalshi’s settled outcomes couldn’t be read, so older outcomes may be missing from the figures. Try Refresh.';
const readFailed = (error: string) => `Couldn’t read the track record: ${error}. Try Refresh.`;
const readFailedRetrying = (error: string) => `Couldn’t read the track record: ${error}. improvedbroccoli is trying again.`;
const refreshFailed = (error: string) => `Couldn’t refresh the record (${error}); what is shown is from the last read.`;

// ---- the tests' synthetic record ---------------------------------------------------------------------------------------------
// Every event is a five-bracket event: below 40, 40 to 50, 50 to 60, 60 to 70, 70 and above. A snapshot gives each bracket its
// probability, and the fake builds the distribution from them; an outcome names the one bracket that settled yes.
const BRACKETS = [
  { suffix: 'T40', strikeLo: null, strikeHi: 40 },
  { suffix: 'B45', strikeLo: 40, strikeHi: 50 },
  { suffix: 'B55', strikeLo: 50, strikeHi: 60 },
  { suffix: 'B65', strikeLo: 60, strikeHi: 70 },
  { suffix: 'T70', strikeLo: 70, strikeHi: null },
] as const;
type Bracket = (typeof BRACKETS)[number]['suffix'];

/**
 * An hour before the close: cumulative 5%, 35%, 75%, 95%, so the middle 68% runs from 43.667 (16%, in 40 to 50) to 64.5 (84%, in 60 to
 * 70), with its median at 53.75. A day before: flatter (cumulative 10%, 30%, 70%, 90%), 43 to 67 with its median at 55.
 */
const P_HOUR = [0.05, 0.3, 0.4, 0.2, 0.05];
const P_DAY = [0.1, 0.2, 0.4, 0.2, 0.1];

function snapshot(eventTicker: string, closeTs: number, horizonSec: number, p: readonly number[]): TrackSnapshot {
  return trackSnapshot({
    eventTicker,
    closeTs,
    horizonSec,
    markets: BRACKETS.map((b, i) => ({ ticker: `${eventTicker}-${b.suffix}`, strikeLo: b.strikeLo, strikeHi: b.strikeHi, probability: p[i]! })),
  });
}

function outcome(eventTicker: string, settledValue: number, yes: Bracket): TrackOutcome {
  return trackOutcome({ eventTicker, settledValue, markets: BRACKETS.map((b) => ({ ticker: `${eventTicker}-${b.suffix}`, result: b.suffix === yes ? 'yes' : 'no' })) });
}

/**
 * The record: E1 settled at 55 (inside the band at both horizons), E2 at 75 (outside), E3 at 45 (inside at an hour; not observed a day
 * before, as improvedbroccoli was closed), and E4 closed ten minutes ago: its outcome is set, but the core asks Kalshi only once an hour has passed
 * since the close (the fake core's clock is the test process's `Date.now`), so it is observed and not settled yet.
 *
 * At an hour: 3 settled of 4. Brier (the mean over the five markets of (p - o) squared; the squares of P_HOUR add up to 0.295, so an
 * event whose yes bracket had p scores (1.295 - 2p) / 5): 0.099, 0.239, 0.139, mean 0.159. Log: -ln 0.4, -ln 0.05, -ln 0.3, mean
 * 1.705. Width ratio (distance from the median over half the band, 10.417): 0.12, 2.04, 0.84, mean 1.000 and median 0.840.
 * A day before: 2 settled of 3 (E3 not observed). Brier 0.092 and 0.212, mean 0.152; log -ln 0.4 and -ln 0.1, mean 1.609.
 */
function record(now: number, extra: { snapshots: TrackSnapshot[]; outcomes: TrackOutcome[] } = { snapshots: [], outcomes: [] }) {
  const close1 = now - 5 * DAY;
  const close2 = now - 4 * DAY;
  const close3 = now - 3 * DAY;
  const close4 = now - TRACK_SETTLE_MARGIN_SEC / 6; // ten minutes ago: inside the hour the core waits before asking Kalshi
  return {
    snapshots: [
      snapshot(E1, close1, HOUR, P_HOUR),
      snapshot(E2, close2, HOUR, P_HOUR),
      snapshot(E3, close3, HOUR, P_HOUR),
      snapshot(E4, close4, HOUR, P_HOUR),
      snapshot(E1, close1, DAY, P_DAY),
      snapshot(E2, close2, DAY, P_DAY),
      trackSnapshot({ eventTicker: E3, closeTs: close3, horizonSec: DAY, observed: false, notObservedReason: 'closed' }),
      ...extra.snapshots,
    ],
    outcomes: [outcome(E1, 55, 'B55'), outcome(E2, 75, 'T70'), outcome(E3, 45, 'B45'), outcome(E4, 65, 'B65'), ...extra.outcomes],
  };
}

const nowSec = () => Math.floor(Date.now() / 1000);

/** The picked event's market in the fake core's catalog (what the search box finds), and its live view, which names the series. */
function setUpEvent(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: MARKET, title: 'Fake track record 50 to 60', eventTicker: EVENT });
  desk.core.events.set(EVENT, eventView(EVENT, [{ ticker: MARKET, label: '50 to 60', strikeLo: 50, strikeHi: 60 }], { seriesTicker: SERIES }));
}

// ---- what the page sent -----------------------------------------------------------------------------------------------------

type TrackRecordRead = Extract<UiToCore, { type: 'track-record' }>;
type FollowedSet = Extract<UiToCore, { type: 'followed-set' }>;

const reads = (desk: FakeDesk): TrackRecordRead[] => desk.core.received.filter((m): m is TrackRecordRead => m.type === 'track-record');
const follows = (desk: FakeDesk): FollowedSet[] => desk.core.received.filter((m): m is FollowedSet => m.type === 'followed-set');

// ---- the panel ---------------------------------------------------------------------------------------------------------------

/** The Track record section of the Account tab: the toolbar's field has the same name as its own search box, so every locator is scoped to it. */
const recordSection = (page: Page) => accountTab(page).locator('[data-section="track-record"]');
/** The view's own element, which carries the series it shows (`data-series`). */
const panel = (page: Page) => recordSection(page).getByTestId('track-record');
const state = (page: Page) => page.getByTestId('track-record-state');
const rangeRow = (page: Page, event: string) => page.locator(`[data-testid="track-record-range-row"][data-event="${event}"]`);

/** Types the event's ticker in the section's search box and chooses the first market found: the panel opens that market's event. */
async function pickEvent(page: Page): Promise<void> {
  const field = recordSection(page).getByRole('combobox', { name: 'Search markets' });
  await field.click();
  await field.pressSequentially(EVENT);
  await recordSection(page).getByRole('listbox', { name: 'Markets found' }).getByRole('option').first().click();
  await expect(panel(page)).toHaveAttribute('data-series', SERIES);
}

/** Loads the page and brings the Account tab forward (the track record is its third section). */
async function openAccount(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await stripTab(page, 'Account').click();
  await expect(accountTab(page)).toBeVisible();
}

/** The PIT histogram's events, summed over its bars. */
async function pitTotal(page: Page): Promise<number> {
  const counts = await page.getByTestId('track-record-pit-bar').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-count'))));
  return counts.reduce((a, b) => a + b, 0);
}

/** The ready record at an hour, as `record` sets it. */
async function expectReadyAtAnHour(page: Page): Promise<void> {
  await expect(state(page)).toHaveAttribute('data-state', 'ready');
  await expect(state(page)).toHaveText('3 events settled at 1 h');
  await expect(page.getByTestId('track-record-range')).toHaveAttribute('data-events', '3');
  await expect(page.getByTestId('track-record-counts')).toHaveAttribute('data-total', '4');
  await expect(page.getByTestId('track-record-counts')).toHaveAttribute('data-settled', '3');
}

test('the Account tab shows the Track record section asking for a market, and nothing is read', async ({ page, desk }) => {
  await openAccount(page, desk);
  await expect(panel(page)).toBeVisible();

  await expect(state(page)).toHaveAttribute('data-state', 'no-event');
  await expect(state(page)).toHaveText(NO_EVENT);
  await expect(recordSection(page).getByRole('combobox', { name: 'Search markets' })).toBeVisible();
  // No series yet: no series name, toggle, horizon or Refresh.
  await expect(page.getByTestId('track-record-series')).toHaveCount(0);
  await expect(recordSection(page).getByTestId('follow-toggle')).toHaveCount(0);
  await expect(page.getByTestId('track-record-refresh')).toHaveCount(0);
  await desk.flush();
  expect(reads(desk)).toHaveLength(0);
});

test('picking a market reads its series\' record once; with no snapshots the panel asks to follow the series, and following it from there sends the change', async ({ page, desk }) => {
  setUpEvent(desk);
  await openAccount(page, desk);
  await pickEvent(page);

  await expect(page.getByTestId('track-record-series')).toHaveText(SERIES);
  // The ticker has no tooltip (it would be the event's title, not the series').
  await expect(page.getByTestId('track-record-series')).not.toHaveAttribute('title', /.+/);
  await expect(state(page)).toHaveAttribute('data-state', 'no-snapshots');
  await expect(state(page)).toContainText(NO_SNAPSHOTS);
  // No horizons without snapshots, so no horizon select.
  await expect(page.getByTestId('track-record-horizon')).toHaveCount(0);
  await desk.flush();
  // Read once, for the series (not the event).
  expect(reads(desk).map((m) => m.seriesTicker)).toEqual([SERIES]);

  const empty = recordSection(page).getByTestId('follow-toggle-empty');
  await expect(empty).toHaveAttribute('data-followed', 'false');
  await expect(empty).toHaveText('Follow');
  await expect(empty).toBeEnabled();
  await empty.click();
  await expect(empty).toHaveAttribute('data-followed', 'true');
  await expect(empty).toHaveText('Following');
  // Both toggles read the one list, so the toolbar's shows it too.
  await expect(recordSection(page).getByTestId('follow-toggle')).toHaveAttribute('data-followed', 'true');
  await desk.flush();
  expect(follows(desk).map((m) => ({ seriesTicker: m.seriesTicker, follow: m.follow }))).toEqual([{ seriesTicker: SERIES, follow: true }]);
  expect(desk.core.events.followed.map((s) => s.seriesTicker)).toEqual([SERIES]);
  // Followed, the line no longer asks to follow: it says when the first snapshot comes (the toggle stays).
  await expect(state(page)).toContainText(NO_SNAPSHOTS_FOLLOWED);
  await expect(state(page)).not.toContainText(NO_SNAPSHOTS);
  await expect(empty).toBeVisible();
  // Following doesn't read the record again: it changes only as snapshots are taken.
  expect(reads(desk)).toHaveLength(1);
});

test('a ready record shows the settled events at the smallest horizon with its figures, and the other horizon shows its own', async ({ page, desk }) => {
  setUpEvent(desk);
  desk.core.trackRecord.set(SERIES, record(nowSec()));
  await openAccount(page, desk);
  await pickEvent(page);

  await expectReadyAtAnHour(page);
  // E4 closed less than an hour ago, so it is observed and not settled: it has no row.
  await expect(page.getByTestId('track-record-range-row')).toHaveCount(3);
  expect(await page.getByTestId('track-record-range-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-event')))).toEqual([E3, E2, E1]);
  await expect(rangeRow(page, E1)).toHaveAttribute('data-inside', 'true');
  await expect(rangeRow(page, E2)).toHaveAttribute('data-inside', 'false');
  await expect(rangeRow(page, E3)).toHaveAttribute('data-inside', 'true');
  await expect(rangeRow(page, E4)).toHaveCount(0);
  await expect(page.getByTestId('track-record-range-summary')).toContainText('inside 2');
  await expect(page.getByTestId('track-record-range-summary')).toContainText('outside 1');
  await expect(page.getByTestId('track-record-range-summary')).toContainText('not told 0');
  await expect(page.getByTestId('track-record-pit')).toHaveAttribute('data-events', '3');
  expect(await pitTotal(page)).toBe(3);
  await expect(page.getByTestId('track-record-reliability')).toHaveAttribute('data-events', '3');
  await expect(page.getByTestId('track-record-reliability')).toHaveAttribute('data-markets', '15');
  await expect(page.getByTestId('track-record-width-mean')).toHaveText('1.000');
  await expect(page.getByTestId('track-record-width-median')).toHaveText('0.840');
  await expect(page.getByTestId('track-record-brier')).toHaveText('0.159');
  await expect(page.getByTestId('track-record-log')).toHaveText('1.705');
  await expect(page.getByTestId('track-record-scores')).toHaveAttribute('data-brier-events', '3');
  await expect(page.getByTestId('track-record-scores')).toHaveAttribute('data-log-events', '3');
  for (const id of ['track-record-note-refresh-failed', 'track-record-note-truncated', 'track-record-note-outcomes-partial']) await expect(page.getByTestId(id)).toHaveCount(0);

  // The select lists the two horizons, the largest first, and shows the one in view.
  const select = page.getByTestId('track-record-horizon');
  await expect(select).toHaveAttribute('aria-label', 'Horizon: how long before the close');
  await expect(select).toContainText('1 h');
  await select.click();
  const options = page.getByTestId('track-record-horizon-list').locator('[data-value]');
  await expect(options).toHaveCount(2);
  expect(await options.evaluateAll((els) => els.map((e) => e.getAttribute('data-value')))).toEqual([String(DAY), String(HOUR)]);
  await page.getByTestId('track-record-horizon-list').locator(`[data-value="${DAY}"]`).click();
  await expect(select).toContainText('1 day');
  await expect(state(page)).toHaveAttribute('data-state', 'ready');
  await expect(state(page)).toHaveText('2 events settled at 1 day');
  // E3 was not observed a day before (improvedbroccoli was closed), so it is counted and has no row.
  await expect(page.getByTestId('track-record-counts')).toHaveAttribute('data-total', '3');
  await expect(page.getByTestId('track-record-counts')).toHaveAttribute('data-settled', '2');
  await expect(page.getByTestId('track-record-counts')).toContainText('1 while improvedbroccoli was closed');
  await expect(page.getByTestId('track-record-range-row')).toHaveCount(2);
  await expect(rangeRow(page, E1)).toHaveAttribute('data-inside', 'true');
  await expect(rangeRow(page, E2)).toHaveAttribute('data-inside', 'false');
  await expect(rangeRow(page, E3)).toHaveCount(0);
  expect(await pitTotal(page)).toBe(2);
  await expect(page.getByTestId('track-record-brier')).toHaveText('0.152');
  await expect(page.getByTestId('track-record-log')).toHaveText('1.609');
  // A horizon is chosen from what was read: no new read.
  await desk.flush();
  expect(reads(desk)).toHaveLength(1);
});

test('Refresh reads the record again and shows what changed, and a refused refresh keeps the record shown with a note', async ({ page, desk }) => {
  setUpEvent(desk);
  const now = nowSec();
  desk.core.trackRecord.set(SERIES, record(now));
  await openAccount(page, desk);
  await pickEvent(page);
  await expectReadyAtAnHour(page);
  await desk.flush();
  expect(reads(desk)).toHaveLength(1);

  // A fourth event settled since: the second read has it.
  desk.core.trackRecord.set(SERIES, record(now, { snapshots: [snapshot(E5, now - 2 * DAY, HOUR, P_HOUR)], outcomes: [outcome(E5, 55, 'B55')] }));
  await page.getByTestId('track-record-refresh').click();
  await expect(state(page)).toHaveText('4 events settled at 1 h');
  await expect(rangeRow(page, E5)).toHaveAttribute('data-inside', 'true');
  await expect(page.getByTestId('track-record-refresh')).toBeEnabled();
  await desk.flush();
  expect(reads(desk).map((m) => m.seriesTicker)).toEqual([SERIES, SERIES]);

  desk.core.trackRecord.failNext = TRACK_STORAGE_DOWN;
  await page.getByTestId('track-record-refresh').click();
  await expect(page.getByTestId('track-record-note-refresh-failed')).toHaveText(refreshFailed(TRACK_STORAGE_DOWN));
  // The record from the last read stays.
  await expect(state(page)).toHaveAttribute('data-state', 'ready');
  await expect(state(page)).toHaveText('4 events settled at 1 h');
  await expect(page.getByTestId('track-record-range-row')).toHaveCount(4);
  await expect(page.getByTestId('track-record-refresh')).toBeEnabled();
  await desk.flush();
  expect(reads(desk)).toHaveLength(3);
  expect(desk.core.trackRecord.failNext).toBeNull();

  // The next refresh that is answered clears the note.
  await page.getByTestId('track-record-refresh').click();
  await expect(page.getByTestId('track-record-note-refresh-failed')).toHaveCount(0);
  await expect(state(page)).toHaveText('4 events settled at 1 h');
  await desk.flush();
  expect(reads(desk)).toHaveLength(4);
});

test('a first read refused says so with the core\'s words, and Refresh then shows the record', async ({ page, desk }) => {
  setUpEvent(desk);
  desk.core.trackRecord.set(SERIES, record(nowSec()));
  desk.core.trackRecord.failNext = TRACK_STORAGE_DOWN;
  await openAccount(page, desk);
  await pickEvent(page);

  await expect(state(page)).toHaveAttribute('data-state', 'read-failed');
  await expect(state(page)).toHaveText(readFailed(TRACK_STORAGE_DOWN));
  // Nothing was read, so there is no record to keep and no refresh note; no figures and no horizon.
  await expect(page.getByTestId('track-record-note-refresh-failed')).toHaveCount(0);
  await expect(page.getByTestId('track-record-range')).toHaveCount(0);
  await expect(page.getByTestId('track-record-counts')).toHaveCount(0);
  await expect(page.getByTestId('track-record-horizon')).toHaveCount(0);
  expect(desk.core.trackRecord.failNext).toBeNull();

  await page.getByTestId('track-record-refresh').click();
  await expectReadyAtAnHour(page);
  await expect(page.getByTestId('track-record-brier')).toHaveText('0.159');
  await desk.flush();
  expect(reads(desk).map((m) => m.seriesTicker)).toEqual([SERIES, SERIES]);
});

test('a read refused because the core has no track record yet is asked again by itself after the retry, and another refusal waits for Refresh', async ({ page, desk }) => {
  setUpEvent(desk);
  desk.core.trackRecord.set(SERIES, record(nowSec()));
  // The page's own timers on Playwright's clock, installed before the page loads: the retry is run by the test, not waited for.
  await page.clock.install();
  desk.core.trackRecord.failNext = TRACK_RECORD_UNAVAILABLE;
  await openAccount(page, desk);
  await pickEvent(page);

  await expect(state(page)).toHaveAttribute('data-state', 'read-failed');
  await expect(state(page)).toHaveText(readFailedRetrying(TRACK_RECORD_UNAVAILABLE));
  await desk.flush();
  expect(reads(desk)).toHaveLength(1);

  // The core is ready now: the page asks again once the retry's time has passed, without Refresh.
  await page.clock.fastForward(EVENT_RETRY_MS + 500);
  await expectReadyAtAnHour(page);
  await desk.flush();
  expect(reads(desk)).toHaveLength(2);

  // Another refusal is not asked again by itself.
  desk.core.trackRecord.failNext = TRACK_STORAGE_DOWN;
  await page.getByTestId('track-record-refresh').click();
  await expect(page.getByTestId('track-record-note-refresh-failed')).toHaveText(refreshFailed(TRACK_STORAGE_DOWN));
  await page.clock.fastForward(EVENT_RETRY_MS * 3);
  await desk.flush();
  expect(reads(desk)).toHaveLength(3);
});

test('outcomes Kalshi couldn\'t read: none read shows no settled event and says why; partly read shows the record with a note', async ({ page, desk }) => {
  setUpEvent(desk);
  const now = nowSec();
  desk.core.trackRecord.set(SERIES, { ...record(now), outcomesRead: 'failed' });
  await openAccount(page, desk);
  await pickEvent(page);

  await expect(state(page)).toHaveAttribute('data-state', 'outcomes-failed');
  await expect(state(page)).toHaveText(OUTCOMES_FAILED);
  // With no settled event the panel opens on the smallest horizon, and its counts say what the record holds.
  await expect(page.getByTestId('track-record-horizon')).toContainText('1 h');
  await expect(page.getByTestId('track-record-counts')).toHaveAttribute('data-total', '4');
  await expect(page.getByTestId('track-record-counts')).toHaveAttribute('data-settled', '0');
  await expect(page.getByTestId('track-record-counts')).toContainText('with no outcome read');
  await expect(page.getByTestId('track-record-range')).toHaveCount(0);
  await expect(page.getByTestId('track-record-scores')).toHaveCount(0);
  await expect(page.getByTestId('track-record-note-outcomes-partial')).toHaveCount(0);

  // A failed outcomes read isn't kept: Refresh asks again, and this time some outcomes were read.
  desk.core.trackRecord.set(SERIES, { ...record(now), outcomesRead: 'partial' });
  await page.getByTestId('track-record-refresh').click();
  await expectReadyAtAnHour(page);
  await expect(page.getByTestId('track-record-note-outcomes-partial')).toHaveText(OUTCOMES_PARTIAL);
  await expect(page.getByTestId('track-record-counts')).toContainText('not settled yet or not read');
  await desk.flush();
  expect(reads(desk)).toHaveLength(2);
});
