// What the scripts of one event's tab (book, zoom, chart, account-panel, side-panel) share: a made-up market with an event of its own (the page's tab
// reads the event, so a market with no event view has no outcome to select), opened in the page's toolbar field as the owner would.
import type { Page } from '@playwright/test';
import type { FakeDesk, FakeMarketSpec } from '@improvedbroccoli/fake-core';
import { eventView } from '@improvedbroccoli/fake-core';
import { expect, openEvent, tabPart } from './fixtures';

/** The event a made-up market `SERIES-DATE-SUFFIX` belongs to: `SERIES-DATE`. */
export const eventOf = (ticker: string): string => ticker.slice(0, ticker.lastIndexOf('-'));

/**
 * Adds the market (a catalog entry, with its quote and book) and an event view of that one market, and returns the event's ticker. The
 * view carries the same bid and ask as the catalog entry unless `spec` says otherwise, so the page's one-row Outcomes and its quote agree.
 */
export function addSingleMarketEvent(desk: FakeDesk, ticker: string, spec: Omit<FakeMarketSpec, 'ticker' | 'eventTicker'> = {}): string {
  const eventTicker = eventOf(ticker);
  desk.core.addMarket({ ticker, eventTicker, ...spec });
  const prices = { ...(spec.yesBid !== undefined ? { yesBid: spec.yesBid } : {}), ...(spec.yesAsk !== undefined ? { yesAsk: spec.yesAsk } : {}) };
  desk.core.events.set(eventTicker, eventView(eventTicker, [{ ticker, label: 'Outcome', ...prices }]));
  return eventTicker;
}

/** Adds the market and its event, loads the page, opens the event from the toolbar field and waits for the tab's one outcome to be selected. Returns the event's ticker. */
export async function openSingleMarket(page: Page, desk: FakeDesk, ticker: string, spec: Omit<FakeMarketSpec, 'ticker' | 'eventTicker'> = {}): Promise<string> {
  const eventTicker = addSingleMarketEvent(desk, ticker, spec);
  await page.goto('/');
  await openEvent(page, ticker);
  await expect(tabPart(page, eventTicker, 'outcomes').getByTestId(`outcome-row-${ticker}`)).toHaveAttribute('data-selected', 'true');
  return eventTicker;
}
