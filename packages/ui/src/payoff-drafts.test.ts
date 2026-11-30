import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addClickedLeg,
  cardsFor,
  changePayoffCards,
  changePayoffDraft,
  clearPayoffDraft,
  DEFAULT_CARDS,
  dropOtherEvent,
  dropPayoffDraft,
  EMPTY_DRAFT,
  getPayoffDraft,
  legsFor,
  subscribePayoffDrafts,
  type CardSettings,
} from './payoff-drafts';
import { addLeg } from './payoff-model';

const leg = (ticker: string, side: 'yes' | 'no' = 'yes', quantity = 100) => ({ ticker, side, quantity });
const tickers = () => getPayoffDraft().legs.map((l) => l.ticker);

afterEach(() => {
  clearPayoffDraft();
});

describe('the draft', () => {
  it('starts from none when the change is under another event', () => {
    changePayoffDraft('EV-A', (legs) => addLeg(legs, leg('M-1')));
    let seen: readonly unknown[] | undefined;
    changePayoffDraft('EV-B', (legs) => {
      seen = legs;
      return addLeg(legs, leg('M-2'));
    });
    expect(seen).toEqual([]);
    expect(tickers()).toEqual(['M-2']);
    expect(getPayoffDraft().event).toBe('EV-B');
  });

  it('reads the legs of another event as none', () => {
    changePayoffDraft('EV-A', (legs) => addLeg(legs, leg('M-1')));
    const draft = getPayoffDraft();
    expect(legsFor(draft, 'EV-A')).toHaveLength(1);
    expect(legsFor(draft, 'EV-B')).toEqual([]);
  });

  it('drops the legs of another event with dropOtherEvent, and only those', () => {
    changePayoffDraft('EV-A', (legs) => addLeg(legs, leg('M-1')));
    dropOtherEvent('EV-A');
    expect(tickers()).toEqual(['M-1']);
    dropOtherEvent('EV-B');
    expect(getPayoffDraft().legs).toEqual([]);
  });
});

describe('a click on a bid or an ask', () => {
  it('adds the leg to the draft under the clicked event', () => {
    addClickedLeg('EV-A', leg('M-1', 'no', 300));
    expect(tickers()).toEqual(['M-1']);
    expect(getPayoffDraft().legs[0]).toMatchObject({ side: 'no', quantity: 300, priceText: '' });
    expect(getPayoffDraft().event).toBe('EV-A');
  });

  it('merges a repeat click into the same live leg', () => {
    addClickedLeg('EV-A', leg('M-1', 'yes', 100));
    addClickedLeg('EV-A', leg('M-1', 'yes', 100));
    expect(getPayoffDraft().legs).toHaveLength(1);
    expect(getPayoffDraft().legs[0]?.quantity).toBe(200);
    addClickedLeg('EV-A', leg('M-1', 'no', 100)); // the other side is another leg
    expect(getPayoffDraft().legs).toHaveLength(2);
  });

  it('replaces the legs of another event', () => {
    addClickedLeg('EV-A', leg('M-1'));
    addClickedLeg('EV-B', leg('M-2'));
    expect(tickers()).toEqual(['M-2']);
    expect(getPayoffDraft().event).toBe('EV-B');
  });
});

const withInside = (cards: CardSettings): CardSettings => ({ ...cards, inside: { from: 1, to: 3, quantity: 500 } });

describe("the cards' settings", () => {
  it('reads the defaults under another event and the stored settings under the same', () => {
    changePayoffCards('EV-A', withInside);
    const draft = getPayoffDraft();
    expect(cardsFor(draft, 'EV-A').inside).toEqual({ from: 1, to: 3, quantity: 500 });
    expect(cardsFor(draft, 'EV-B')).toBe(DEFAULT_CARDS);
  });

  it('keeps the legs when the cards change, and the cards when the legs change', () => {
    changePayoffDraft('EV-A', (legs) => addLeg(legs, leg('M-1')));
    changePayoffCards('EV-A', withInside);
    expect(tickers()).toEqual(['M-1']);
    changePayoffDraft('EV-A', (legs) => addLeg(legs, leg('M-2')));
    expect(tickers()).toEqual(['M-1', 'M-2']);
    expect(cardsFor(getPayoffDraft(), 'EV-A').inside).toEqual({ from: 1, to: 3, quantity: 500 });
  });

  it('starts from the defaults and no legs when the change is under another event', () => {
    changePayoffDraft('EV-A', (legs) => addLeg(legs, leg('M-1')));
    changePayoffCards('EV-A', withInside);
    let seen: CardSettings | undefined;
    changePayoffCards('EV-B', (cards) => {
      seen = cards;
      return { ...cards, above: { from: 2, to: null, quantity: null } };
    });
    expect(seen).toBe(DEFAULT_CARDS);
    expect(getPayoffDraft().event).toBe('EV-B');
    expect(getPayoffDraft().legs).toEqual([]);
    expect(cardsFor(getPayoffDraft(), 'EV-B').inside).toEqual(DEFAULT_CARDS.inside);
    expect(cardsFor(getPayoffDraft(), 'EV-B').above.from).toBe(2);

    // and the other way: legs changed under another event start from the defaults
    changePayoffDraft('EV-C', (legs) => addLeg(legs, leg('M-3')));
    expect(getPayoffDraft().event).toBe('EV-C');
    expect(tickers()).toEqual(['M-3']);
    expect(cardsFor(getPayoffDraft(), 'EV-C')).toBe(DEFAULT_CARDS);
  });

  it('is not the empty draft with only cards, and dropOtherEvent drops it under another event', () => {
    changePayoffCards('EV-A', withInside);
    expect(getPayoffDraft().legs).toEqual([]);
    expect(getPayoffDraft()).not.toBe(EMPTY_DRAFT);
    dropOtherEvent('EV-A');
    expect(getPayoffDraft()).not.toBe(EMPTY_DRAFT);
    dropOtherEvent('EV-B');
    expect(getPayoffDraft()).toBe(EMPTY_DRAFT);
  });

  it('keeps the cards for a click under the same event and resets them under another', () => {
    changePayoffCards('EV-A', withInside);
    addClickedLeg('EV-A', leg('M-1'));
    expect(tickers()).toEqual(['M-1']);
    expect(cardsFor(getPayoffDraft(), 'EV-A').inside).toEqual({ from: 1, to: 3, quantity: 500 });
    addClickedLeg('EV-B', leg('M-2'));
    expect(tickers()).toEqual(['M-2']);
    expect(getPayoffDraft().cards).toBe(DEFAULT_CARDS);
  });

  it('neither notifies nor replaces the draft when the change returns the same object', () => {
    changePayoffCards('EV-A', withInside);
    const before = getPayoffDraft();
    const heard = vi.fn();
    const stop = subscribePayoffDrafts(heard);
    changePayoffCards('EV-A', (cards) => cards);
    changePayoffCards('EV-B', (cards) => cards); // the defaults handed back, under another event
    expect(heard).not.toHaveBeenCalled();
    expect(getPayoffDraft()).toBe(before);
    stop();
  });
});

describe('listeners', () => {
  it('hear a change, and not a no-op', () => {
    const heard = vi.fn();
    const stop = subscribePayoffDrafts(heard);
    dropOtherEvent('EV-A'); // no legs: nothing
    changePayoffDraft('EV-A', () => []); // empty to empty: nothing
    expect(heard).not.toHaveBeenCalled();
    addClickedLeg('EV-A', leg('M-1'));
    expect(heard).toHaveBeenCalledTimes(1);
    changePayoffDraft('EV-A', () => []);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    addClickedLeg('EV-A', leg('M-1'));
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe('a draft per tab', () => {
  const tabTickers = (tabId: string) => getPayoffDraft(tabId).legs.map((l) => l.ticker);

  it('keeps each tab its own legs and cards', () => {
    addClickedLeg('tab-1', 'EV-A', leg('A-1'));
    addClickedLeg('tab-2', 'EV-B', leg('B-1', 'no'));
    changePayoffCards('tab-2', 'EV-B', withInside);
    expect(tabTickers('tab-1')).toEqual(['A-1']);
    expect(tabTickers('tab-2')).toEqual(['B-1']);
    expect(getPayoffDraft('tab-1').event).toBe('EV-A');
    expect(cardsFor(getPayoffDraft('tab-1'), 'EV-A')).toBe(DEFAULT_CARDS);
    expect(cardsFor(getPayoffDraft('tab-2'), 'EV-B').inside.quantity).toBe(500);
    changePayoffDraft('tab-1', 'EV-A', (legs) => addLeg(legs, leg('A-2')));
    expect(tabTickers('tab-1')).toEqual(['A-1', 'A-2']);
    expect(tabTickers('tab-2')).toEqual(['B-1']);
  });

  it('drops one tab and leaves the other', () => {
    addClickedLeg('tab-1', 'EV-A', leg('A-1'));
    addClickedLeg('tab-2', 'EV-B', leg('B-1'));
    const kept = getPayoffDraft('tab-2');
    dropPayoffDraft('tab-1');
    expect(getPayoffDraft('tab-1')).toBe(EMPTY_DRAFT);
    expect(getPayoffDraft('tab-2')).toBe(kept);
  });

  it('moves one tab to another event without touching the others', () => {
    addClickedLeg('tab-1', 'EV-A', leg('A-1'));
    addClickedLeg('tab-2', 'EV-A', leg('A-1'));
    addClickedLeg('tab-1', 'EV-B', leg('B-1'));
    expect(tabTickers('tab-1')).toEqual(['B-1']);
    expect(tabTickers('tab-2')).toEqual(['A-1']);
    dropOtherEvent('tab-2', 'EV-C');
    expect(getPayoffDraft('tab-2')).toBe(EMPTY_DRAFT);
    expect(tabTickers('tab-1')).toEqual(['B-1']);
  });

  it('keeps the old single draft working beside the tabs, as the tab "window"', () => {
    addClickedLeg('EV-A', leg('M-1'));
    addClickedLeg('tab-1', 'EV-A', leg('A-1'));
    expect(tickers()).toEqual(['M-1']);
    expect(getPayoffDraft('window')).toBe(getPayoffDraft());
    expect(tabTickers('tab-1')).toEqual(['A-1']);
    clearPayoffDraft(); // no tab: every draft goes
    expect(getPayoffDraft()).toBe(EMPTY_DRAFT);
    expect(getPayoffDraft('tab-1')).toBe(EMPTY_DRAFT);
  });

  it('tells the listeners of a change, and not of dropping a tab with no draft', () => {
    const heard = vi.fn();
    const stop = subscribePayoffDrafts(heard);
    dropPayoffDraft('tab-9');
    expect(heard).not.toHaveBeenCalled();
    addClickedLeg('tab-9', 'EV-A', leg('A-1'));
    dropPayoffDraft('tab-9');
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });
});
