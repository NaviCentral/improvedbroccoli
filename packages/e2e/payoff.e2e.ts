// The Strategy section of an event tab (packages/ui/src/PayoffPanel.tsx in tab mode, docs/screen.md), against the fake core
// (KaDesk's decision 62): the section of an event opened through the toolbar field has no search box and subscribes to the tab's event with no
// legs, a leg added, edited and removed through it (what the page sends, and what it shows of the fake's answer), and a refused
// subscription and its retry by itself. The fake core never prices anything: the tests' own `priced` answers from the legs the page
// sent, with round synthetic figures. Synthetic tickers only; no sleeps (waiting assertions, `desk.flush()`, and Playwright's clock
// for the 5 s retry).
import type { Page } from '@playwright/test';
import type { PayoffLeg, PayoffPresetSpec, PayoffView, UiToCore } from '@improvedbroccoli/protocol';
import type { FakeDesk, PayoffFields } from '@improvedbroccoli/fake-core';
import { payoffFigures, payoffPresets, payoffView } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, tabPart, test } from './fixtures';

const EVENT = 'KXFAKEPAY-26NOV22';
// The builders' two markets (fake-payoff.ts): A resolves YES below 50, B at 50 or above; their row labels are "Outcome <ticker>".
const M_A = `${EVENT}-A`;
const M_B = `${EVENT}-B`;
const LABEL_B = `Outcome ${M_B}`;

// The panel's words (PayoffPanel.tsx, payoff-model.ts): the minus sign is the typographic one.
const MINUS = '−';
const ADD_A_LEG = 'Add a leg to see the payoff.';
/** The real core's words for a core with no event service (events/event-live.ts `EVENTS_UNAVAILABLE`). */
const UNAVAILABLE = 'live data is not available';
/** The hook asks again this long after a refusal (use-event-live.ts `EVENT_RETRY_MS`). */
const RETRY_MS = 5_000;

// ---- the tests' synthetic pricing -------------------------------------------------------------------------------------------
// Every market's YES book is 47¢ bid, 51¢ ask (price units, $0.0001), so NO is 49¢ bid, 53¢ ask; a fee bound of 2¢ a contract; $1 a
// contract paid on the outcome a leg wins. Money in money units ($0.000001): a price unit per 0.01 contract is one money unit.
const YES_BID = 4700;
const YES_ASK = 5100;
const FEE_PER_UNIT = 200;
const PAYOUT_PER_UNIT = 10_000;
const askOf = (side: 'yes' | 'no'): number => (side === 'yes' ? YES_ASK : 10_000 - YES_BID);
const bidOf = (side: 'yes' | 'no'): number => (side === 'yes' ? YES_BID : 10_000 - YES_ASK);

/**
 * What the tests' core answers for the legs and the preset cards' settings the page sent: the builders' bracket (two markets, nothing
 * held), 'no-legs' without legs, else each leg as one order at its typed price or the live ask, the outcomes the legs pay, and closing
 * now at the live bids. The cards are the builders' own, one per setting sent.
 */
function priced(legs: PayoffLeg[], presets: PayoffPresetSpec[]): PayoffFields {
  const cards: PayoffView['presets'] = presets.length === 0 ? null : { kind: 'value', value: payoffPresets(EVENT, presets) };
  if (legs.length === 0) return payoffView(EVENT, { figures: { kind: 'withheld', reason: 'no-legs' }, presets: cards });
  const orders = legs.map((l) => {
    const price = l.quantity * (l.price ?? askOf(l.side));
    const feeBound = l.quantity * FEE_PER_UNIT;
    return { ticker: l.ticker, side: l.side, quantity: l.quantity, typedPrice: l.price, price, feeBound, cost: price + feeBound };
  });
  const cost = orders.reduce((n, o) => n + o.cost, 0);
  // A YES leg pays on its own market's outcome, a NO leg on the other's.
  const pays = (market: string): number => legs.reduce((n, l) => n + ((l.ticker === market) === (l.side === 'yes') ? l.quantity * PAYOUT_PER_UNIT : 0), 0);
  const settleA = pays(M_A) - cost;
  const settleB = pays(M_B) - cost;
  const proceeds = legs.reduce((n, l) => n + l.quantity * bidOf(l.side), 0);
  const feeBound = orders.reduce((n, o) => n + o.feeBound, 0);
  const base = payoffFigures(EVENT);
  const figures = payoffFigures(EVENT, {
    outcomes: [
      { ...base.outcomes[0]!, payout: pays(M_A), settle: settleA },
      { ...base.outcomes[1]!, payout: pays(M_B), settle: settleB },
    ],
    orders,
    cost,
    closeNow: { kind: 'value', value: { proceeds, feeBound, value: proceeds - feeBound, pnl: proceeds - feeBound - cost } },
    maxProfit: Math.max(settleA, settleB),
    maxLoss: Math.min(settleA, settleB),
  });
  return payoffView(EVENT, { figures: { kind: 'value', value: figures }, presets: cards });
}

/** The event's two markets in the fake core's catalog (what the toolbar field finds), and the tests' pricing for its payoff. */
function setUpEvent(desk: FakeDesk): void {
  desk.core.addMarket({ ticker: M_A, title: 'Fake payoff A', eventTicker: EVENT });
  desk.core.addMarket({ ticker: M_B, title: 'Fake payoff B', eventTicker: EVENT });
  desk.core.payoff.set(EVENT, priced);
}

// ---- what the page sent -----------------------------------------------------------------------------------------------------

type PayoffSubscribe = Extract<UiToCore, { type: 'payoff-subscribe' }>;
type PayoffLegs = Extract<UiToCore, { type: 'payoff-legs' }>;

const subscribes = (desk: FakeDesk): PayoffSubscribe[] => desk.core.received.filter((m): m is PayoffSubscribe => m.type === 'payoff-subscribe');
const legsSent = (desk: FakeDesk, id: number): PayoffLegs[] => desk.core.received.filter((m): m is PayoffLegs => m.type === 'payoff-legs' && m.id === id);

// ---- the section ---------------------------------------------------------------------------------------------------------------

/** The tab's Strategy section: every locator below is scoped to it. */
const strategy = (page: Page) => tabPart(page, EVENT, 'strategy');
/** The view's own element, which carries the event it shows (`data-event`). */
const panel = (page: Page) => strategy(page).getByTestId('payoff');
const legRows = (page: Page) => strategy(page).getByTestId('payoff-leg');
const outcome = (page: Page, i: number) => strategy(page).getByTestId('payoff-outcome').nth(i);

/** Loads the page and opens the event's tab through the toolbar field (market A picked): its Strategy subscribes to the event. */
async function openTab(page: Page, desk: FakeDesk): Promise<void> {
  await page.goto('/');
  await desk.flush();
  await openEvent(page, EVENT, M_A);
  await expect(eventTab(page, EVENT)).toBeVisible();
  await expect(panel(page)).toHaveAttribute('data-event', EVENT);
}

/** Opens one of the add row's selects and chooses the option with this value. */
async function choose(page: Page, testId: string, value: string): Promise<void> {
  await strategy(page).getByTestId(testId).click();
  await page.getByTestId(`${testId}-list`).locator(`[data-value="${value}"]`).click();
}

/** The add row: market, side and size, then "Add leg". */
async function addLeg(page: Page, leg: { ticker: string; side: 'yes' | 'no'; size: string }): Promise<void> {
  const row = strategy(page).getByTestId('payoff-add-row');
  await expect(row).toBeVisible();
  await choose(page, 'payoff-add-market', leg.ticker);
  await choose(page, 'payoff-add-side', leg.side);
  await strategy(page).getByTestId('payoff-add-size').fill(leg.size);
  await strategy(page).getByTestId('payoff-add').click();
}

/** Opens the tab (one subscribe), and returns its id once the view with no legs is shown. */
async function openWithNoLegs(page: Page, desk: FakeDesk): Promise<number> {
  await openTab(page, desk);
  await expect(strategy(page).getByTestId('payoff-message')).toHaveText(ADD_A_LEG);
  await desk.flush();
  const sent = subscribes(desk);
  expect(sent).toHaveLength(1);
  return sent[0]!.id;
}

test('an event tab has a Strategy section with no search box of its own, subscribed to the tab event with no legs', async ({ page, desk }) => {
  setUpEvent(desk);
  const id = await openWithNoLegs(page, desk);

  await expect(panel(page)).toBeVisible();
  await expect(strategy(page).getByRole('combobox', { name: 'Search markets' })).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-event')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-state')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-add-row')).toBeVisible();
  await expect(strategy(page).getByTestId('payoff-summary')).toHaveCount(0);
  await desk.flush();
  expect(subscribes(desk)[0]).toMatchObject({ eventTicker: EVENT, legs: [] });
  expect(legsSent(desk, id)).toHaveLength(0);
});

test('a leg added through the add row is sent with the tab event and shown as the core prices it', async ({ page, desk }) => {
  setUpEvent(desk);
  const id = await openWithNoLegs(page, desk);

  // Two contracts of NO on B, at the live book.
  await addLeg(page, { ticker: M_B, side: 'no', size: '2' });
  await expect(legRows(page)).toHaveCount(1);
  await desk.flush();
  expect(legsSent(desk, id).map((m) => m.legs)).toEqual([[{ ticker: M_B, side: 'no', quantity: 200, price: null }]]);
  expect(desk.core.payoff.subscriptions()).toEqual([expect.objectContaining({ id, eventTicker: EVENT, legs: [{ ticker: M_B, side: 'no', quantity: 200, price: null }] })]);

  // The leg's row: NO at 53¢ plus the 2¢ fee bound, on 2 contracts.
  const leg = legRows(page).first();
  await expect(leg).toHaveAttribute('data-ticker', M_B);
  await expect(leg).toHaveAttribute('data-side', 'no');
  await expect(leg.getByTestId('payoff-leg-label')).toHaveText(LABEL_B);
  await expect(leg.getByTestId('payoff-leg-side')).toHaveText('NO');
  await expect(leg.getByTestId('payoff-leg-size')).toHaveValue('2');
  await expect(leg.getByTestId('payoff-leg-price')).toHaveValue('');
  await expect(leg.getByTestId('payoff-leg-live-price')).toHaveText('live · avg 53¢');
  await expect(leg.getByTestId('payoff-leg-cost')).toHaveText('$1.10');

  // The summary: NO on B pays $2 on A (below 50) and nothing on B; closing now sells at the NO bid, 49¢.
  await expect(strategy(page).getByTestId('payoff-message')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-updating')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-summary-cost')).toHaveText('$1.10');
  await expect(strategy(page).getByTestId('payoff-summary-max-profit')).toHaveText('+$0.90');
  await expect(strategy(page).getByTestId('payoff-summary-max-loss')).toHaveText(`${MINUS}$1.10`);
  await expect(strategy(page).getByTestId('payoff-summary-close-now')).toHaveText(`${MINUS}$0.16`);

  // The outcomes, in the line's order, and the close-now row.
  await expect(strategy(page).getByTestId('payoff-outcome')).toHaveCount(2);
  await expect(outcome(page, 0).getByTestId('payoff-outcome-range')).toHaveText('below 50');
  await expect(outcome(page, 0).getByTestId('payoff-outcome-settle')).toHaveText('+$0.90');
  await expect(outcome(page, 0)).toHaveAttribute('data-tone', 'up');
  await expect(outcome(page, 0).getByTestId('payoff-outcome-market')).toHaveText('50.0%');
  await expect(outcome(page, 1).getByTestId('payoff-outcome-range')).toHaveText('50 or above');
  await expect(outcome(page, 1).getByTestId('payoff-outcome-settle')).toHaveText(`${MINUS}$1.10`);
  await expect(outcome(page, 1)).toHaveAttribute('data-tone', 'down');
  await expect(strategy(page).getByTestId('payoff-close-now-settle')).toHaveText(`${MINUS}$0.16`);
});

test('a leg\'s new size and typed price are sent and priced, and removing the leg sends no legs', async ({ page, desk }) => {
  setUpEvent(desk);
  const id = await openWithNoLegs(page, desk);

  // One contract of YES on A, at the live book.
  await addLeg(page, { ticker: M_A, side: 'yes', size: '1' });
  const leg = legRows(page).first();
  await expect(leg.getByTestId('payoff-leg-cost')).toHaveText('$0.53');
  await desk.flush();
  expect(legsSent(desk, id).at(-1)?.legs).toEqual([{ ticker: M_A, side: 'yes', quantity: 100, price: null }]);
  const before = legsSent(desk, id).length;

  // Three contracts: 3 × (51¢ + 2¢).
  await leg.getByTestId('payoff-leg-size').fill('3');
  await expect(leg.getByTestId('payoff-leg-cost')).toHaveText('$1.59');
  await expect(strategy(page).getByTestId('payoff-summary-cost')).toHaveText('$1.59');
  await desk.flush();
  expect(legsSent(desk, id).slice(before).map((m) => m.legs)).toEqual([[{ ticker: M_A, side: 'yes', quantity: 300, price: null }]]);

  // A typed 42¢: 3 × (42¢ + 2¢), paying $3 on A. The live price is no longer shown.
  await leg.getByTestId('payoff-leg-price').fill('42');
  await expect(leg.getByTestId('payoff-leg-cost')).toHaveText('$1.32');
  await expect(leg.getByTestId('payoff-leg-live-price')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-summary-cost')).toHaveText('$1.32');
  await expect(strategy(page).getByTestId('payoff-summary-max-profit')).toHaveText('+$1.68');
  await expect(strategy(page).getByTestId('payoff-summary-max-loss')).toHaveText(`${MINUS}$1.32`);
  await expect(outcome(page, 0).getByTestId('payoff-outcome-settle')).toHaveText('+$1.68');
  await expect(outcome(page, 1).getByTestId('payoff-outcome-settle')).toHaveText(`${MINUS}$1.32`);
  await desk.flush();
  expect(legsSent(desk, id).slice(before).map((m) => m.legs)).toEqual([
    [{ ticker: M_A, side: 'yes', quantity: 300, price: null }],
    [{ ticker: M_A, side: 'yes', quantity: 300, price: 4200 }],
  ]);

  await leg.getByTestId('payoff-leg-remove').click();
  await expect(legRows(page)).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-legs')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-message')).toHaveText(ADD_A_LEG);
  await expect(strategy(page).getByTestId('payoff-summary')).toHaveCount(0);
  await desk.flush();
  const all = legsSent(desk, id);
  expect(all).toHaveLength(before + 3);
  expect(all.at(-1)?.legs).toEqual([]);
  expect(desk.core.payoff.subscriptions()).toEqual([expect.objectContaining({ id, legs: [] })]);
});

test('a refused subscription shows the core\'s words, and once the core can answer the panel asks again by itself and shows the view', async ({ page, desk }) => {
  // The clock is installed before the page loads, so the hook's retry runs on it (it also flows with real time).
  await page.clock.install();
  setUpEvent(desk);
  desk.core.refusePayoff = UNAVAILABLE;
  await openTab(page, desk);

  await expect(strategy(page).getByTestId('payoff-error')).toContainText(`${UNAVAILABLE}. improvedbroccoli is trying again.`);
  await expect(strategy(page).getByTestId('payoff-retry')).toBeVisible();
  await expect(strategy(page).getByTestId('payoff-state')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-add-row')).toHaveCount(0);
  await desk.flush();
  const refused = subscribes(desk).length;
  expect(refused).toBeGreaterThanOrEqual(1);
  expect(desk.core.payoff.size).toBe(0);

  // The core can answer now; the hook's next try is a fresh subscribe, which the view answers.
  desk.core.refusePayoff = null;
  await page.clock.fastForward(RETRY_MS + 500);
  await desk.flush();
  await expect(strategy(page).getByTestId('payoff-message')).toHaveText(ADD_A_LEG);
  await expect(strategy(page).getByTestId('payoff-error')).toHaveCount(0);
  await expect(strategy(page).getByTestId('payoff-add-row')).toBeVisible();
  const asked = subscribes(desk);
  expect(asked.length).toBeGreaterThan(refused);
  expect(asked.at(-1)).toMatchObject({ eventTicker: EVENT, legs: [] });
  expect(desk.core.payoff.size).toBe(1);
});
