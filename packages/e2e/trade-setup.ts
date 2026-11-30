// What the trading scripts (ticket, book, ladder-trade, chart-orders, account-panel) share: a made-up market with an event of its own (the page's
// tab reads the event, so a market with no event view has no outcome to select), opened in the page's toolbar field as the owner would.
import type { Locator, Page } from '@playwright/test';
import type { FakeDesk, FakeMarketSpec } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { expect, openEvent, tabPart } from './fixtures';

/** The event a made-up market `SERIES-DATE-SUFFIX` belongs to: `SERIES-DATE`. */
export const eventOf = (ticker: string): string => ticker.slice(0, ticker.lastIndexOf('-'));

/**
 * Adds the market (a catalog entry, with its quote and book) and an event view of that one market, and returns the event's ticker. The
 * view carries the same bid and ask as the catalog entry unless `spec` says otherwise, so the page's one-row Outcomes and the ticket agree.
 */
export function addSingleMarketEvent(desk: FakeDesk, ticker: string, spec: Omit<FakeMarketSpec, 'ticker' | 'eventTicker'> = {}): string {
  const eventTicker = eventOf(ticker);
  desk.core.addMarket({ ticker, eventTicker, ...spec });
  const prices = { ...(spec.yesBid !== undefined ? { yesBid: spec.yesBid } : {}), ...(spec.yesAsk !== undefined ? { yesAsk: spec.yesAsk } : {}) };
  desk.core.events.set(eventTicker, eventView(eventTicker, [{ ticker, label: 'Outcome', ...prices }]));
  return eventTicker;
}

/** One event tab's ticket (the region the ticket's own words sit in). */
export const ticketOf = (page: Page, eventTicker: string): Locator => tabPart(page, eventTicker, 'ticket').getByRole('region', { name: 'Order ticket' });

/** Adds the market and its event, loads the page, opens the event from the toolbar field and waits for the tab's ticket. Returns the event's ticker. */
export async function openSingleMarket(page: Page, desk: FakeDesk, ticker: string, spec: Omit<FakeMarketSpec, 'ticker' | 'eventTicker'> = {}): Promise<string> {
  const eventTicker = addSingleMarketEvent(desk, ticker, spec);
  await page.goto('/');
  await openEvent(page, ticker);
  await expect(ticketOf(page, eventTicker)).toBeVisible();
  return eventTicker;
}

/** Types a price into a ticket's price box in one step (the value set and one input event, as a keystroke is): `fill()` is two, and a price following the book may land between them. */
export async function typePrice(ticket: Locator, value: string): Promise<void> {
  await ticket.getByLabel('Price in cents').evaluate((el, v) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}
