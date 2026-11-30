// The Strategy section of an event tab (packages/ui/src/PayoffPanel.tsx in tab mode) with the Outcomes section beside it and its preset
// cards, against the fake core (KaDesk's decision 62): a Shift+click on a Bid or Ask in the tab's ladder or grid adds a leg to that tab's
// Strategy and to no other tab's (payoff-clicks.ts; a plain click fills the tab's ticket instead), and the five preset cards
// (PayoffCards.tsx): a card opened, its steppers and its size sent, and "Use these legs" replacing the Strategy's legs. The fake core
// never prices anything: the tests' own answers carry the markets' labels, round synthetic figures and the builders' cards. Synthetic
// tickers only; no sleeps (waiting assertions and `desk.flush()`).
import type { Page } from '@playwright/test';
import type { PayoffLeg, PayoffPresetKind, PayoffPresetSpec, PayoffView } from '@improvedbroccoli/protocol';
import type { FakeDesk, PayoffFields } from '@improvedbroccoli/fake-core';
import { eventView, payoffFigures, payoffPresets, payoffView } from '@improvedbroccoli/fake-core';
import { eventTab, expect, openEvent, stripTab, tabPart, test } from './fixtures';

const SERIES = 'KXFAKEPL';
const EVENT = `${SERIES}-26NOV22`;
const M_LOW = `${EVENT}-LOW`;
const M_MID = `${EVENT}-MID`;

const ADD_A_LEG = 'Add a leg to see the payoff.';

/** One contract in 0.01-contract units: the reference size the fake core's settings carry (protocol `DEFAULT_SETTINGS.referenceSize`). */
const REFERENCE = 100;

type Sent = { type: string; id?: number; eventTicker?: string; legs?: PayoffLeg[]; presets?: PayoffPresetSpec[] };

const sent = (desk: FakeDesk, type: string): Sent[] => desk.core.received.filter((m) => m.type === type) as unknown as Sent[];
const subscribes = (desk: FakeDesk, event: string) => sent(desk, 'payoff-subscribe').filter((m) => m.eventTicker === event);
/** The legs of the latest message about this event's Strategy that carries them: its subscribe or a later `payoff-legs` of the same subscription. */
const lastLegs = (desk: FakeDesk, event: string) => {
  const ids = new Set(subscribes(desk, event).map((m) => m.id));
  const own = desk.core.received.filter((m) => (m.type === 'payoff-subscribe' && (m as Sent).eventTicker === event) || (m.type === 'payoff-legs' && ids.has((m as Sent).id)));
  return (own.at(-1) as unknown as Sent | undefined)?.legs;
};
const lastPresets = (desk: FakeDesk, event: string) => {
  const ids = new Set(subscribes(desk, event).map((m) => m.id));
  return sent(desk, 'payoff-presets').filter((m) => ids.has(m.id)).at(-1)?.presets;
};
const leg = (ticker: string, side: 'yes' | 'no', quantity = REFERENCE): PayoffLeg => ({ ticker, side, quantity, price: null });

/**
 * One bracket event of three markets (strikes, so the tab shows a ladder) in the fake core's catalog (what the toolbar field finds), the
 * live view its subscription gets (YES 47/51, 32/36 and 15/19), and the payoff answer: the event's markets with their labels, 'no-legs'
 * without legs, else the builders' figures (the fake never prices: the figures are not the legs', and nothing here reads them).
 * `named` makes the same three markets named outcomes with no strikes, so the tab shows a grid.
 */
function setUpEvent(desk: FakeDesk, event = EVENT, opts: { named?: boolean } = {}): { low: string; mid: string; high: string } {
  const low = `${event}-LOW`;
  const mid = `${event}-MID`;
  const high = `${event}-HIGH`;
  const strikes = (lo: number, hi: number) => (opts.named ? {} : { strikeLo: lo, strikeHi: hi });
  desk.core.addMarket({ ticker: low, title: 'Fake payoff link low', eventTicker: event });
  desk.core.addMarket({ ticker: mid, title: 'Fake payoff link mid', eventTicker: event });
  desk.core.addMarket({ ticker: high, title: 'Fake payoff link high', eventTicker: event });
  desk.core.events.set(
    event,
    eventView(
      event,
      [
        { ticker: low, label: 'Low', yesBid: 4700, yesAsk: 5100, ...strikes(10, 20) },
        { ticker: mid, label: 'Mid', yesBid: 3200, yesAsk: 3600, ...strikes(20, 30) },
        { ticker: high, label: 'High', yesBid: 1500, yesAsk: 1900, ...strikes(30, 40) },
      ],
      { seriesTicker: SERIES },
    ),
  );
  desk.core.payoff.set(
    event,
    (legs): PayoffFields =>
      payoffView(event, {
        markets: [
          { ticker: low, label: 'Low' },
          { ticker: mid, label: 'Mid' },
          { ticker: high, label: 'High' },
        ],
        figures: legs.length === 0 ? { kind: 'withheld', reason: 'no-legs' } : { kind: 'value', value: payoffFigures(event) },
      }),
  );
  return { low, mid, high };
}

const strategy = (page: Page, event = EVENT) => tabPart(page, event, 'strategy');
/** The Strategy's own element, which carries the event it shows (`data-event`). */
const payoffEl = (page: Page, event = EVENT) => strategy(page, event).getByTestId('payoff');
const ladderCell = (page: Page, event: string, ticker: string, column: string) =>
  tabPart(page, event, 'outcomes').locator(`[data-testid="ladder-row"][data-ticker="${ticker}"] [data-column="${column}"]`);
const gridCell = (page: Page, event: string, ticker: string, column: string) =>
  tabPart(page, event, 'outcomes').locator(`[data-testid="event-row"][data-ticker="${ticker}"] [data-column="${column}"]`);
const legRow = (page: Page, ticker: string, side: 'yes' | 'no', event = EVENT) => strategy(page, event).locator(`[data-testid="payoff-leg"][data-ticker="${ticker}"][data-side="${side}"]`);

/** Loads the page; opens an event's tab through the toolbar field with the market `pick` picked, or (no `pick`) the first found. */
async function open(page: Page, desk: FakeDesk, event: string, pick?: string): Promise<void> {
  if (page.url() === 'about:blank') {
    await page.goto('/');
    await desk.flush();
  }
  await openEvent(page, event, pick);
  await expect(eventTab(page, event)).toBeVisible();
}

/** A tab's Strategy starts with no legs: the add row, the nudge and one subscribe on its event with the five cards. */
async function expectStrategyEmpty(page: Page, desk: FakeDesk, event = EVENT): Promise<void> {
  await expect(payoffEl(page, event)).toHaveAttribute('data-event', event);
  await expect(strategy(page, event).getByTestId('payoff-add-row')).toBeVisible();
  await expect(strategy(page, event).getByTestId('payoff-message')).toHaveText(ADD_A_LEG);
  await expect(strategy(page, event).getByTestId('payoff-leg')).toHaveCount(0);
  await desk.flush();
  const subs = subscribes(desk, event);
  expect(subs).toHaveLength(1);
  expect(subs[0]!.legs).toEqual([]);
  expect(subs[0]!.presets?.map((p) => p.kind)).toEqual(['above', 'below', 'inside', 'outside', 'not']);
}

test('a Shift+click on a Bid or Ask in the tab\'s ladder adds a leg to its Strategy, with no search or move between sections', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk, EVENT, M_LOW);
  await expectStrategyEmpty(page, desk);
  await expect(tabPart(page, EVENT, 'outcomes').locator('[data-testid="ladder-row"]')).toHaveCount(3);

  // The price cells take a Shift+click: an ask buys its own side, a bid the other. A plain click is the ticket's (its line comes first in
  // the title: the YES ask at 51¢ buys NO at 49¢, the YES bid at 32¢ buys YES at 32¢).
  const ask = ladderCell(page, EVENT, M_LOW, 'yesAsk');
  await expect(ask).toHaveAttribute('data-adds', 'yes');
  await expect(ask).toHaveAttribute('title', /^Click: set this tab's ticket to buy NO at 49¢ \(sends nothing\)\nShift\+click: add buy YES to the Payoff/);
  await expect(ladderCell(page, EVENT, M_MID, 'yesBid')).toHaveAttribute('data-adds', 'no');
  await expect(ladderCell(page, EVENT, M_MID, 'yesBid')).toHaveAttribute('title', /^Click: set this tab's ticket to buy YES at 32¢ \(sends nothing\)\nShift\+click: add buy NO to the Payoff/);

  await ask.click({ modifiers: ['Shift'] });
  await expect(legRow(page, M_LOW, 'yes')).toBeVisible();
  await desk.flush();
  expect(lastLegs(desk, EVENT)).toEqual([leg(M_LOW, 'yes')]);
  await expect(legRow(page, M_LOW, 'yes').getByTestId('payoff-leg-label')).toHaveText('Low');
  await expect(legRow(page, M_LOW, 'yes').getByTestId('payoff-leg-side')).toHaveText('YES');
  await expect(legRow(page, M_LOW, 'yes').getByTestId('payoff-leg-size')).toHaveValue('1');

  // The YES bid adds a NO leg; the same ask again grows its leg by the reference size rather than adding a row.
  await ladderCell(page, EVENT, M_MID, 'yesBid').click({ modifiers: ['Shift'] });
  await expect(legRow(page, M_MID, 'no')).toBeVisible();
  await ask.click({ modifiers: ['Shift'] });
  await expect(legRow(page, M_LOW, 'yes').getByTestId('payoff-leg-size')).toHaveValue('2');
  await expect(strategy(page).getByTestId('payoff-leg')).toHaveCount(2);
  await desk.flush();
  expect(lastLegs(desk, EVENT)).toEqual([leg(M_LOW, 'yes', 2 * REFERENCE), leg(M_MID, 'no')]);
  await expect(legRow(page, M_MID, 'no').getByTestId('payoff-leg-label')).toHaveText('Mid');
  expect(desk.core.payoff.subscriptions()).toEqual([expect.objectContaining({ eventTicker: EVENT, legs: [leg(M_LOW, 'yes', 2 * REFERENCE), leg(M_MID, 'no')] })]);
  // The Strategy kept its one subscription through the clicks.
  expect(subscribes(desk, EVENT)).toHaveLength(1);
});

test('a Shift+click on a Bid or Ask in the tab\'s grid adds a leg to its Strategy', async ({ page, desk }) => {
  const GRID_EVENT = `${SERIES}-26NOV25`;
  const g = setUpEvent(desk, GRID_EVENT, { named: true });
  await open(page, desk, GRID_EVENT, g.low);
  await expect(tabPart(page, GRID_EVENT, 'outcomes').getByTestId('event-grid-body')).toBeVisible();
  await expect(tabPart(page, GRID_EVENT, 'outcomes').locator('[data-testid="event-row"]')).toHaveCount(3);
  await expectStrategyEmpty(page, desk, GRID_EVENT);

  // The grid's Ask is the YES ask (buys YES) and its Bid the YES bid (buys NO).
  const ask = gridCell(page, GRID_EVENT, g.high, 'ask');
  await expect(ask).toHaveAttribute('data-adds', 'yes');
  await expect(ask).toHaveAttribute('title', /^Click: set this tab's ticket to buy NO at 81¢ \(sends nothing\)\nShift\+click: add buy YES to the Payoff/);
  await expect(gridCell(page, GRID_EVENT, g.low, 'bid')).toHaveAttribute('data-adds', 'no');

  await ask.click({ modifiers: ['Shift'] });
  await expect(legRow(page, g.high, 'yes', GRID_EVENT)).toBeVisible();
  await desk.flush();
  expect(lastLegs(desk, GRID_EVENT)).toEqual([leg(g.high, 'yes')]);
  await gridCell(page, GRID_EVENT, g.low, 'bid').click({ modifiers: ['Shift'] });
  await expect(legRow(page, g.low, 'no', GRID_EVENT)).toBeVisible();
  await desk.flush();
  expect(lastLegs(desk, GRID_EVENT)).toEqual([leg(g.high, 'yes'), leg(g.low, 'no')]);
  await expect(legRow(page, g.high, 'yes', GRID_EVENT).getByTestId('payoff-leg-label')).toHaveText('High');
  await expect(legRow(page, g.low, 'no', GRID_EVENT).getByTestId('payoff-leg-side')).toHaveText('NO');
  await expect(legRow(page, g.low, 'no', GRID_EVENT).getByTestId('payoff-leg-size')).toHaveValue('1');
  expect(subscribes(desk, GRID_EVENT)).toHaveLength(1);
});

test('a plain click on a ladder price adds no leg: it fills the ticket of the tab', async ({ page, desk }) => {
  setUpEvent(desk);
  await open(page, desk, EVENT, M_LOW);
  await expectStrategyEmpty(page, desk);

  // The cell both fills the ticket (buy NO, the other side of the YES ask) and adds a leg on a Shift+click.
  const ask = ladderCell(page, EVENT, M_LOW, 'yesAsk');
  await expect(ask).toHaveAttribute('data-fills', 'no');
  await expect(ask).toHaveAttribute('data-adds', 'yes');
  await ask.click();

  // The tab's ticket shows the order the click asked for: buy NO at 49¢, nothing sent to place it.
  const ticket = tabPart(page, EVENT, 'ticket').getByRole('region', { name: 'Order ticket' });
  await expect(ticket).toBeVisible();
  await expect(ticket.getByLabel('Price in cents')).toHaveValue('49');
  await expect(ticket.getByRole('group', { name: 'Order summary' }).getByText(/^Buy NO: /)).toBeVisible();
  await desk.flush();
  expect(sent(desk, 'ticket-place')).toHaveLength(0);

  // No leg: the Strategy is still empty and nothing was sent for it.
  await expect(strategy(page).getByTestId('payoff-leg')).toHaveCount(0);
  expect(sent(desk, 'payoff-legs')).toHaveLength(0);
});

test('a leg added in one tab is in that tab\'s Strategy only: a second event opens in its own tab with none, and the first tab keeps its leg', async ({ page, desk }) => {
  const eventB = `${SERIES}-26NOV24`;
  const b = setUpEvent(desk, eventB);
  setUpEvent(desk);
  await open(page, desk, EVENT, M_LOW);
  await expectStrategyEmpty(page, desk);

  await ladderCell(page, EVENT, M_LOW, 'yesAsk').click({ modifiers: ['Shift'] });
  await expect(legRow(page, M_LOW, 'yes')).toBeVisible();
  await desk.flush();
  expect(lastLegs(desk, EVENT)).toEqual([leg(M_LOW, 'yes')]);

  // The first tab holds payoff legs, so it is not replaced: the second event gets a tab of its own, with no legs.
  await open(page, desk, eventB, b.low);
  await expect(stripTab(page, new RegExp(EVENT))).toBeVisible();
  await expect(stripTab(page, new RegExp(eventB))).toBeVisible();
  await expectStrategyEmpty(page, desk, eventB);

  // A Shift+click in the second tab's ladder adds its leg there, and the first tab's legs are as they were.
  await ladderCell(page, eventB, b.high, 'yesAsk').click({ modifiers: ['Shift'] });
  await expect(legRow(page, b.high, 'yes', eventB)).toBeVisible();
  await expect(strategy(page, eventB).getByTestId('payoff-leg')).toHaveCount(1);
  await desk.flush();
  expect(lastLegs(desk, eventB)).toEqual([leg(b.high, 'yes')]);
  expect(lastLegs(desk, EVENT)).toEqual([leg(M_LOW, 'yes')]);
  expect(subscribes(desk, eventB)).toHaveLength(1);

  // Back on the first tab its one leg is shown, and the second tab's is not.
  await stripTab(page, new RegExp(EVENT)).click();
  await expect(legRow(page, M_LOW, 'yes')).toBeVisible();
  await expect(strategy(page).getByTestId('payoff-leg')).toHaveCount(1);
  await expect(legRow(page, b.high, 'yes')).toHaveCount(0);
});

// ---- the preset cards ----------------------------------------------------------------------------------------------------------

const CARD_EVENT = `${SERIES}-26NOV23`;
const C = ['A', 'B', 'C', 'D'].map((s) => `${CARD_EVENT}-${s}`);
const CARD_MARKETS = C.map((ticker, i) => ({ ticker, label: `Band ${i + 1}` }));
/** The event's line: four outcomes (below 10, 10–20, 20–30, 30 or above), the market's odds 10%, 40%, 30% and 20%. */
const LINE: Extract<PayoffView['presets'], { kind: 'value' }>['value']['line'] = [
  { lower: null, upper: { value: '10', inclusive: false }, market: 0.1 },
  { lower: { value: '10', inclusive: true }, upper: { value: '20', inclusive: false }, market: 0.4 },
  { lower: { value: '20', inclusive: true }, upper: { value: '30', inclusive: false }, market: 0.3 },
  { lower: { value: '30', inclusive: true }, upper: null, market: 0.2 },
];
/**
 * The ends this test's answer gives a card's null ends, a target on the four-outcome line for each kind, chosen so each card's
 * steppers have room both ways. They are the test's own, not the real core's defaults (those come from the line's probabilities:
 * 'inside' and 'outside' would be 0 to 2 here), and the builder's cards have one build and no "Fewer legs" table whatever the target.
 */
const DEFAULT_ENDS: Record<PayoffPresetKind, { from: number; to: number }> = {
  above: { from: 2, to: 3 },
  below: { from: 0, to: 1 },
  inside: { from: 1, to: 1 },
  outside: { from: 1, to: 2 },
  not: { from: 1, to: 1 },
};

/** The cards' answer: the builders' cards (each one build, YES on the A market at the card's size) on the four-outcome line. */
function cardsAnswer(legs: PayoffLeg[], presets: PayoffPresetSpec[]): PayoffFields {
  const resolved = presets.map((p) => ({ ...p, from: p.from ?? DEFAULT_ENDS[p.kind].from, to: p.to ?? DEFAULT_ENDS[p.kind].to }));
  const cards: PayoffView['presets'] = presets.length === 0 ? null : { kind: 'value', value: payoffPresets(CARD_EVENT, resolved, LINE) };
  return payoffView(CARD_EVENT, {
    markets: CARD_MARKETS,
    figures: legs.length === 0 ? { kind: 'withheld', reason: 'no-legs' } : { kind: 'value', value: payoffFigures(CARD_EVENT) },
    presets: cards,
  });
}

const card = (page: Page, kind: PayoffPresetKind) => strategy(page, CARD_EVENT).locator(`[data-testid="payoff-card"][data-kind="${kind}"]`);
const step = (page: Page, move: string) => strategy(page, CARD_EVENT).locator(`[data-testid="payoff-card-detail"] [data-testid="payoff-card-step"][data-move="${move}"]`);
/** What the page sends for the five cards with the inside card's settings changed: the others as the defaults (null ends, the reference size). */
const specsWith = (inside: Partial<PayoffPresetSpec>): PayoffPresetSpec[] =>
  (['above', 'below', 'inside', 'outside', 'not'] as const).map((kind) => ({ kind, from: null, to: null, quantity: REFERENCE, ...(kind === 'inside' ? inside : {}) }));

test('the five preset cards: one opened, its steppers and its size sent, and "Use these legs" replacing the Strategy\'s legs', async ({ page, desk }) => {
  for (const m of CARD_MARKETS) desk.core.addMarket({ ticker: m.ticker, title: `Fake payoff card ${m.label}`, eventTicker: CARD_EVENT });
  desk.core.payoff.set(CARD_EVENT, cardsAnswer);
  await open(page, desk, CARD_EVENT, C[0]);
  const payoff = strategy(page, CARD_EVENT);
  await expect(payoffEl(page, CARD_EVENT)).toHaveAttribute('data-event', CARD_EVENT);

  // The section is open by default and shows the five cards in the kinds' order, each with its outlook, its target and its numbers.
  await expect(payoff.getByTestId('payoff-cards-toggle')).toHaveAttribute('aria-expanded', 'true');
  const cards = payoff.getByTestId('payoff-card');
  await expect(cards).toHaveCount(5);
  expect(await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))).toEqual(['above', 'below', 'inside', 'outside', 'not']);
  await expect(card(page, 'above')).toContainText('Bullish · Above a level');
  await expect(card(page, 'below')).toContainText('Bearish · Below a level');
  await expect(card(page, 'inside')).toContainText('Neutral · In a range');
  await expect(card(page, 'outside')).toContainText('Volatile · Outside a range');
  await expect(card(page, 'not')).toContainText('Against one · Not this outcome');
  await expect(card(page, 'above').getByTestId('payoff-card-target')).toHaveText('20–30 and up');
  await expect(card(page, 'below').getByTestId('payoff-card-target')).toHaveText('up to 10–20');
  await expect(card(page, 'outside').getByTestId('payoff-card-target')).toHaveText('outside 10–30');
  await expect(card(page, 'not').getByTestId('payoff-card-target')).toHaveText('not 10–20');
  // A build of one contract of YES at 51¢ with a 2¢ fee bound: $0.53 at risk, $0.47 to win.
  await expect(card(page, 'inside').getByTestId('payoff-card-profit')).toHaveText('+$0.47');
  await expect(card(page, 'inside').getByTestId('payoff-card-loss')).toHaveText('−$0.53');
  await desk.flush();
  expect(subscribes(desk, CARD_EVENT)[0]!.presets).toEqual(specsWith({}));

  // A leg of the owner's own, for "Use these legs" to replace: NO on the second market, from the add row.
  await payoff.getByTestId('payoff-add-market').click();
  await page.getByTestId('payoff-add-market-list').locator(`[data-value="${C[1]}"]`).click();
  await payoff.getByTestId('payoff-add-side').click();
  await page.getByTestId('payoff-add-side-list').locator('[data-value="no"]').click();
  await payoff.getByTestId('payoff-add').click();
  await expect(legRow(page, C[1]!, 'no', CARD_EVENT)).toBeVisible();
  await desk.flush();
  expect(lastLegs(desk, CARD_EVENT)).toEqual([leg(C[1]!, 'no')]);

  // Opening the inside card shows its detail, its range at 10–20.
  await card(page, 'inside').click();
  await expect(card(page, 'inside')).toHaveAttribute('data-open', 'true');
  await expect(payoff.getByTestId('payoff-card-detail')).toHaveAttribute('data-kind', 'inside');
  await expect(card(page, 'inside').getByTestId('payoff-card-target')).toHaveText('10–20');
  // A one-outcome range can't be narrower; it can move either way and widen.
  await expect(step(page, 'narrower')).toBeDisabled();
  await expect(step(page, 'left')).toBeEnabled();

  // ▶ moves the range up one outcome: the page sends the moved ends, the others as they were.
  await step(page, 'right').click();
  await expect(card(page, 'inside').getByTestId('payoff-card-target')).toHaveText('20–30');
  await desk.flush();
  expect(lastPresets(desk, CARD_EVENT)).toEqual(specsWith({ from: 2, to: 2 }));
  // + widens on the more likely side: 10–20 (40%) beats 30 or above (20%), so the lower end moves down.
  await step(page, 'wider').click();
  await expect(card(page, 'inside').getByTestId('payoff-card-target')).toHaveText('10–30');
  await expect(card(page, 'inside')).toHaveAttribute('data-updating', 'false');
  await desk.flush();
  expect(lastPresets(desk, CARD_EVENT)).toEqual(specsWith({ from: 1, to: 2 }));

  // The card's size: 3 contracts, sent with the card's settings; its build comes back at that size.
  await payoff.getByTestId('payoff-card-size').fill('3');
  await expect(card(page, 'inside').getByTestId('payoff-card-loss')).toHaveText('−$1.59');
  await desk.flush();
  expect(lastPresets(desk, CARD_EVENT)).toEqual(specsWith({ from: 1, to: 2, quantity: 3 * REFERENCE }));

  // "Use these legs" puts the build's legs in place of the Strategy's: YES on the A market at the card's size, the NO leg gone.
  const build = payoff.getByTestId('payoff-build');
  await expect(build).toHaveCount(1);
  await expect(build.getByTestId('payoff-build-legs')).toContainText('YES on Band 1');
  await build.getByTestId('payoff-build-use').click();
  await expect(legRow(page, C[0]!, 'yes', CARD_EVENT)).toBeVisible();
  await expect(legRow(page, C[1]!, 'no', CARD_EVENT)).toHaveCount(0);
  await expect(payoff.getByTestId('payoff-leg')).toHaveCount(1);
  await expect(legRow(page, C[0]!, 'yes', CARD_EVENT).getByTestId('payoff-leg-size')).toHaveValue('3');
  await expect(legRow(page, C[0]!, 'yes', CARD_EVENT).getByTestId('payoff-leg-label')).toHaveText('Band 1');
  await desk.flush();
  expect(lastLegs(desk, CARD_EVENT)).toEqual([leg(C[0]!, 'yes', 3 * REFERENCE)]);
  expect(subscribes(desk, CARD_EVENT)).toHaveLength(1);
});
