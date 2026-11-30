/**
 * The Payoff section's draft legs: one draft per tab (keyed by the tab's id), in memory only. The store holds the legs, not the
 * section's React state, so a click in the grid or the ladder can add a leg from outside the Payoff section and the legs survive a
 * remount (a mounting section starts under the draft's event). Nothing is saved, so a restart starts with none. A tab's draft goes with
 * `dropPayoffDraft(tabId)` when the tab closes; one tab's legs are never seen by another.
 *
 * The calls from before the tabs (one draft for the window, no tab id) still work: they are the draft of the tab 'window' (`WINDOW_TAB`).
 * Each call that takes a tab id also takes the older form without it.
 *
 * A draft belongs to its event: legs kept under another event read as none, and `dropOtherEvent` clears them when the section's event
 * changes. A Shift+click on a bid or an ask adds its leg here (`addClickedLeg`), moving the draft to the clicked event.
 *
 * The draft also holds the preset cards' settings, which belong to the event as the legs do: under another event they read as the
 * defaults, and they go with the legs.
 */
import type { PayoffPresetKind } from '@improvedbroccoli/protocol';
import { useSyncExternalStore } from 'react';
import { addLeg, type DraftLeg } from './payoff-model';

/**
 * One preset card's settings: its ends as outcome indexes (null asks the core for its default) and its size in 0.01-contract units
 * (null for the reference size setting).
 */
export interface CardSetting {
  readonly from: number | null;
  readonly to: number | null;
  readonly quantity: number | null;
}
export type CardSettings = Readonly<Record<PayoffPresetKind, CardSetting>>;

const NO_SETTING: CardSetting = Object.freeze({ from: null, to: null, quantity: null });
/** Every card at its defaults. */
export const DEFAULT_CARDS: CardSettings = Object.freeze({ above: NO_SETTING, below: NO_SETTING, inside: NO_SETTING, outside: NO_SETTING, not: NO_SETTING });

export interface PayoffDraft {
  /** The event the legs and the cards' settings belong to; undefined when there are none. */
  readonly event: string | undefined;
  readonly legs: readonly DraftLeg[];
  readonly cards: CardSettings;
}

const NO_LEGS: readonly DraftLeg[] = Object.freeze([]);
export const EMPTY_DRAFT: PayoffDraft = Object.freeze({ event: undefined, legs: NO_LEGS, cards: DEFAULT_CARDS });

/** The draft of the calls that name no tab: the whole window's one draft, as before the tabs. */
export const WINDOW_TAB = 'window';

/** The drafts by tab id; a tab with no entry has the empty draft. */
const drafts = new Map<string, PayoffDraft>();
const listeners = new Set<() => void>();
const notify = (): void => {
  for (const l of [...listeners]) l();
};

const draftOf = (event: string | undefined, legs: readonly DraftLeg[], cards: CardSettings): PayoffDraft =>
  legs.length === 0 && cards === DEFAULT_CARDS ? EMPTY_DRAFT : { event, legs, cards };

/** Stores `next` as the tab's draft (the empty draft is stored as no entry) and tells the listeners; false when nothing changed. */
function put(tabId: string, next: PayoffDraft): boolean {
  const before = drafts.get(tabId) ?? EMPTY_DRAFT;
  if (next === before) return false;
  if (next === EMPTY_DRAFT) drafts.delete(tabId);
  else drafts.set(tabId, next);
  notify();
  return true;
}

/** The legs of a draft that belong to `event`: none when the draft is another event's. */
export function legsFor(draft: PayoffDraft, event: string | undefined): readonly DraftLeg[] {
  return draft.event === event ? draft.legs : NO_LEGS;
}

/** The cards' settings of a draft that belong to `event`: the defaults when the draft is another event's. */
export function cardsFor(draft: PayoffDraft, event: string | undefined): CardSettings {
  return draft.event === event ? draft.cards : DEFAULT_CARDS;
}

/** Empties one tab's draft, or with no tab every draft (tests). */
export function clearPayoffDraft(tabId?: string): void {
  if (tabId !== undefined) {
    put(tabId, EMPTY_DRAFT);
    return;
  }
  if (drafts.size === 0) return;
  drafts.clear();
  notify();
}

/** A tab closed: its draft goes. */
export function dropPayoffDraft(tabId: string): void {
  put(tabId, EMPTY_DRAFT);
}

/** The tab's draft (the window's when no tab is named). */
export function getPayoffDraft(tabId: string = WINDOW_TAB): PayoffDraft {
  return drafts.get(tabId) ?? EMPTY_DRAFT;
}

type LegsChange = (legs: readonly DraftLeg[]) => DraftLeg[];

/** Changes the legs of the tab's draft under `event` (`change` gets the legs that belong to it, none if the draft is another event's). */
export function changePayoffDraft(tabId: string, event: string | undefined, change: LegsChange): void;
export function changePayoffDraft(event: string | undefined, change: LegsChange): void;
export function changePayoffDraft(...args: [string, string | undefined, LegsChange] | [string | undefined, LegsChange]): void {
  const [tabId, event, change] = args.length === 3 ? args : [WINDOW_TAB, args[0], args[1]];
  const draft = getPayoffDraft(tabId);
  put(tabId, draftOf(event, change(legsFor(draft, event)), cardsFor(draft, event)));
}

type CardsChange = (cards: CardSettings) => CardSettings;

/**
 * Changes the cards' settings of the tab's draft under `event` (`change` gets the settings that belong to it, the defaults if the draft
 * is another event's, whose legs then go too). A change that hands back the same settings changes nothing, not even another event's
 * draft (it goes with `dropOtherEvent`).
 */
export function changePayoffCards(tabId: string, event: string | undefined, change: CardsChange): void;
export function changePayoffCards(event: string | undefined, change: CardsChange): void;
export function changePayoffCards(...args: [string, string | undefined, CardsChange] | [string | undefined, CardsChange]): void {
  const [tabId, event, change] = args.length === 3 ? args : [WINDOW_TAB, args[0], args[1]];
  const draft = getPayoffDraft(tabId);
  const current = cardsFor(draft, event);
  const next = change(current);
  if (next === current) return; // a change that changes nothing: no new draft, no notice
  put(tabId, draftOf(event, legsFor(draft, event), next));
}

/** Drops the legs and cards' settings if they belong to another event than `event`: a change of event starts afresh. */
export function dropOtherEvent(tabId: string, event: string | undefined): void;
export function dropOtherEvent(event: string | undefined): void;
export function dropOtherEvent(...args: [string, string | undefined] | [string | undefined]): void {
  const [tabId, event] = args.length === 2 ? args : [WINDOW_TAB, args[0]];
  const draft = getPayoffDraft(tabId);
  if (draft === EMPTY_DRAFT || draft.event === event) return;
  put(tabId, EMPTY_DRAFT);
}

type ClickedLeg = { ticker: string; side: 'yes' | 'no'; quantity: number };

/**
 * A Shift+click on a bid or an ask in the grid or the ladder, showing `event`: adds the leg to the tab's draft, under that event
 * (legs of another event go first).
 */
export function addClickedLeg(tabId: string, event: string, leg: ClickedLeg): void;
export function addClickedLeg(event: string, leg: ClickedLeg): void;
export function addClickedLeg(...args: [string, string, ClickedLeg] | [string, ClickedLeg]): void {
  const [tabId, event, leg] = args.length === 3 ? args : [WINDOW_TAB, args[0], args[1]];
  const draft = getPayoffDraft(tabId);
  // Always a new draft, so the listeners hear the click (a merged repeat click is a change too).
  drafts.set(tabId, draftOf(event, addLeg(legsFor(draft, event), leg), cardsFor(draft, event)));
  notify();
}

export function subscribePayoffDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The tab's draft, now and at every change (any tab's change re-checks it; the draft's identity changes only when it changed). */
export function usePayoffDraft(tabId: string = WINDOW_TAB): PayoffDraft {
  return useSyncExternalStore(subscribePayoffDrafts, () => getPayoffDraft(tabId));
}
