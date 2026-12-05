import { describe, expect, it } from 'vitest';
import type { FavoriteStatus, Workspace } from '@improvedbroccoli/protocol';
import { alsoAnnounced, byIndex, close, deleteLayout, deleteTemplate, duplicateTab, freeName, replacedName, saveTemplate, enterLabel, layoutTabs, openLayout, saveLayout, setGridShape, setSync, twinIds, withGrid, initialWorkspace, isFavoritePerp, isSeriesFollowed, MAX_EVENT_TABS, pick, recordOpened, removeFavoritePerps, removeFavoritesByStatus, removeFollowedSeries, reopen, select, setFavoriteStatuses, setFavoritesOnly, setFavoritesSort, setSeriesSeen, setSeriesSort, setTabState, step, toggleFavorite, toggleFavoritePerp, toggleSeriesFollow, setPanel, toSaved } from './workspace-model';
import type { PickMode, WorkspaceState } from './workspace-model';
import { defaultPanel, setWidth, toggleCollapsed, toggleSection } from '../shell/side-panel-model';

const none = () => null;
const saved = (tickers: string[], active: number | null = null): Workspace => ({
  version: 1,
  tabs: tickers.map((eventTicker) => ({ eventTicker, selectedMarket: null, view: 'yes', interval: 15 })),
  active,
});
const open = (tickers: string[], active: number | null = null) => initialWorkspace(saved(tickers, active));
const activeTicker = (ws: WorkspaceState) => ws.tabs.find((t) => t.id === ws.activeId)?.eventTicker ?? null;
const tickers = (ws: WorkspaceState) => ws.tabs.map((t) => t.eventTicker);
const pickOf = (ws: WorkspaceState, eventTicker: string, mode: PickMode = 'replace', override = false, atStake: (id: string) => string | null = none) =>
  pick(ws, { eventTicker, market: `${eventTicker}-M` }, mode, override, atStake);

describe('the workspace: opening and picking', () => {
  it('starts with the Account tab, and the saved tabs after it', () => {
    const ws = open(['A', 'B']);
    expect(tickers(ws)).toEqual([null, 'A', 'B']);
    expect(ws.tabs[0]).toMatchObject({ id: 'account', kind: 'account' });
    expect(ws.activeId).toBe('account');
  });

  it('brings an open event forward, with the picked market, and the label says so', () => {
    const ws = open(['A', 'B'], 1);
    expect(enterLabel(ws, { eventTicker: 'A' }, 'replace', false, none)).toBe('↵ goes to open tab');
    const r = pickOf(ws, 'A');
    expect(r.outcome).toMatchObject({ kind: 'went-to' });
    expect(activeTicker(r.ws)).toBe('A');
    expect(r.ws.tabs).toHaveLength(3);
    expect(r.ws.tabs.find((t) => t.eventTicker === 'A')?.selectedMarket).toBe('A-M');
  });

  it('Replace replaces the active event tab, and the label says so', () => {
    const ws = open(['A', 'B'], 0);
    expect(enterLabel(ws, { eventTicker: 'C' }, 'replace', false, none)).toBe('↵ replaces tab');
    const r = pickOf(ws, 'C');
    expect(r.outcome).toMatchObject({ kind: 'replaced' });
    expect(tickers(r.ws)).toEqual([null, 'C', 'B']);
    expect(r.ws.tabs[1]!.selectedMarket).toBe('C-M');
  });

  it('a replaced tab gets a new id, in view, so nothing the old tab owned carries over', () => {
    const ws = open(['A', 'B'], 0);
    const r = pickOf(ws, 'C');
    expect(r.ws.tabs[1]!.id).not.toBe(ws.tabs[1]!.id);
    expect(r.outcome).toEqual({ kind: 'replaced', tabId: r.ws.tabs[1]!.id });
    expect(r.ws.activeId).toBe(r.ws.tabs[1]!.id);
    expect(new Set(r.ws.tabs.map((t) => t.id)).size).toBe(r.ws.tabs.length);
  });

  it('New mode opens a new tab', () => {
    const ws = open(['A'], 0);
    expect(enterLabel(ws, { eventTicker: 'C' }, 'new', false, none)).toBe('↵ new tab');
    const r = pickOf(ws, 'C', 'new');
    expect(r.outcome.kind).toBe('opened');
    expect(tickers(r.ws)).toEqual([null, 'A', 'C']);
    expect(activeTicker(r.ws)).toBe('C');
  });

  it('never replaces a tab with something at stake: a new tab opens and the label names the stake', () => {
    const ws = open(['A'], 0);
    const stake = (id: string) => (id === ws.activeId ? 'an order' : null);
    expect(enterLabel(ws, { eventTicker: 'C' }, 'replace', false, stake)).toBe('↵ new tab (this tab has an order)');
    const r = pickOf(ws, 'C', 'replace', false, stake);
    expect(r.outcome.kind).toBe('opened');
    expect(tickers(r.ws)).toEqual([null, 'A', 'C']);
  });

  it('the override inverts the mode for one pick, and a tab at stake still wins over it', () => {
    const ws = open(['A'], 0);
    expect(enterLabel(ws, { eventTicker: 'C' }, 'replace', true, none)).toBe('↵ new tab');
    expect(pickOf(ws, 'C', 'replace', true).outcome.kind).toBe('opened');
    expect(enterLabel(ws, { eventTicker: 'C' }, 'new', true, none)).toBe('↵ replaces tab');
    expect(pickOf(ws, 'C', 'new', true).outcome.kind).toBe('replaced');
    const stake = () => 'a position';
    expect(enterLabel(ws, { eventTicker: 'C' }, 'new', true, stake)).toBe('↵ new tab (this tab has a position)');
    expect(pickOf(ws, 'C', 'new', true, stake).outcome.kind).toBe('opened');
  });

  it('an open event still goes to its tab whatever the mode or override', () => {
    const ws = open(['A', 'B'], 1);
    expect(pickOf(ws, 'A', 'new', true, () => 'an order').outcome.kind).toBe('went-to');
    expect(enterLabel(ws, { eventTicker: 'A' }, 'new', true, none)).toBe('↵ goes to open tab');
  });

  it('a pick from the Account tab opens a new tab and leaves the Account tab', () => {
    const ws = open(['A']);
    expect(enterLabel(ws, { eventTicker: 'C' }, 'replace', false, none)).toBe('↵ new tab');
    const r = pickOf(ws, 'C');
    expect(r.outcome.kind).toBe('opened');
    expect(tickers(r.ws)).toEqual([null, 'A', 'C']);
  });
});

describe('the workspace: the cap of ten', () => {
  const names = Array.from({ length: MAX_EVENT_TABS }, (_, i) => `E${i}`);

  it('offers to close the least recently viewed tab with nothing at stake', () => {
    let ws = open(names, 0);
    ws = select(ws, ws.tabs[1]!.id); // E0 viewed last of the first; E1 is now the oldest after the rest
    const e1 = ws.tabs[2]!;
    const stakeOnE0 = (id: string) => (id === ws.tabs[1]!.id ? 'a position' : null);
    const r = pickOf(ws, 'NEW', 'new', false, stakeOnE0);
    expect(r.outcome).toEqual({ kind: 'offer-close', closeId: e1.id });
    expect(r.ws).toBe(ws);
    // the oldest one has a stake: the next oldest is offered
    const stakeOnE1 = (id: string) => (id === e1.id ? 'an order' : null);
    expect(pickOf(ws, 'NEW', 'new', false, stakeOnE1).outcome).toEqual({ kind: 'offer-close', closeId: ws.tabs[3]!.id });
  });

  it('opens nothing when every tab has something at stake', () => {
    const ws = open(names, 0);
    const r = pickOf(ws, 'NEW', 'new', false, () => 'an order');
    expect(r.outcome).toEqual({ kind: 'full' });
    expect(tickers(r.ws)).toHaveLength(MAX_EVENT_TABS + 1);
  });
});

describe('the workspace: closing and reopening', () => {
  it('close pushes the tab to the reopen stack, and reopen restores its market, view and interval', () => {
    let ws = open(['A', 'B'], 0);
    const a = ws.tabs[1]!.id;
    ws = setTabState(ws, a, { selectedMarket: 'A-7', view: 'no', interval: 240 });
    ws = close(ws, a);
    expect(tickers(ws)).toEqual([null, 'B']);
    expect(ws.closed).toHaveLength(1);
    expect(activeTicker(ws)).toBe('B');
    ws = reopen(ws);
    expect(tickers(ws)).toEqual([null, 'B', 'A']);
    expect(ws.closed).toHaveLength(0);
    expect(ws.tabs[2]).toMatchObject({ eventTicker: 'A', selectedMarket: 'A-7', view: 'no', interval: 240 });
    expect(ws.activeId).toBe(ws.tabs[2]!.id);
  });

  it('reopens the newest closed first', () => {
    let ws = open(['A', 'B', 'C']);
    const [idA, idC] = [ws.tabs[1]!.id, ws.tabs[3]!.id];
    ws = close(close(ws, idA), idC);
    expect(ws.closed.map((t) => t.eventTicker)).toEqual(['A', 'C']);
    expect(tickers(reopen(ws))).toEqual([null, 'B', 'C']);
  });

  it('closing and reopening the same event twice keeps one entry for it on the stack', () => {
    let ws = open(['A', 'B']);
    ws = close(ws, ws.tabs[1]!.id);
    ws = reopen(ws);
    ws = close(ws, ws.tabs.find((t) => t.eventTicker === 'A')!.id);
    expect(ws.closed.map((t) => t.eventTicker)).toEqual(['A']);
    // an event closed again after a replacement of its twin on the stack moves to the newest place
    let w2 = open(['A', 'B', 'C']);
    w2 = close(w2, w2.tabs[1]!.id);
    w2 = close(w2, w2.tabs[1]!.id);
    w2 = { ...w2, tabs: [...w2.tabs, { ...w2.closed[0]!, id: 'x' }] };
    w2 = close(w2, 'x');
    expect(w2.closed.map((t) => t.eventTicker)).toEqual(['B', 'A']);
  });

  it('reopen at the cap changes nothing and leaves the tab on the stack', () => {
    const names = Array.from({ length: MAX_EVENT_TABS }, (_, i) => `E${i}`);
    let ws = open([...names, 'Z'].slice(0, MAX_EVENT_TABS));
    ws = close(ws, ws.tabs[1]!.id);
    ws = pick(ws, { eventTicker: 'NEW', market: null }, 'new', false, none).ws;
    expect(tickers(ws)).toHaveLength(MAX_EVENT_TABS + 1);
    expect(reopen(ws)).toBe(ws);
    expect(ws.closed).toHaveLength(1);
  });

  it('the Account tab never closes', () => {
    const ws = open(['A']);
    expect(close(ws, 'account')).toBe(ws);
  });
});

describe('the workspace: the keyboard', () => {
  it('Ctrl+Tab goes in order and wraps, and Ctrl+Shift+Tab goes back and wraps', () => {
    let ws = open(['A', 'B'], 0);
    ws = step(ws, 1);
    expect(activeTicker(ws)).toBe('B');
    ws = step(ws, 1);
    expect(ws.activeId).toBe('account');
    ws = step(ws, -1);
    expect(activeTicker(ws)).toBe('B');
    ws = step(step(ws, -1), -1);
    expect(ws.activeId).toBe('account');
  });

  it('Ctrl+1 is the Account tab, Ctrl+2 to 8 the event tabs, Ctrl+9 the last', () => {
    const ws = open(['A', 'B', 'C'], 0);
    expect(byIndex(ws, 1).activeId).toBe('account');
    expect(activeTicker(byIndex(ws, 2))).toBe('A');
    expect(activeTicker(byIndex(ws, 4))).toBe('C');
    expect(byIndex(ws, 6)).toBe(ws); // no sixth tab: nothing happens
    expect(activeTicker(byIndex(ws, 9))).toBe('C');
  });
});

describe('the workspace: saving and loading', () => {
  it('round-trips the tabs, their state and the active tab', () => {
    let ws = open(['A', 'B'], 1);
    ws = setTabState(ws, ws.tabs[2]!.id, { selectedMarket: 'B-3', view: 'no', interval: 60 });
    const out = toSaved(ws);
    expect(out).toEqual({
      version: 1,
      tabs: [
        { eventTicker: 'A', selectedMarket: null, view: 'yes', interval: 15 },
        { eventTicker: 'B', selectedMarket: 'B-3', view: 'no', interval: 60 },
      ],
      active: 1,
    });
    expect(toSaved(initialWorkspace(out))).toEqual(out);
  });

  it('saves the Account tab in view as a null active', () => {
    expect(toSaved(open(['A'])).active).toBeNull();
  });

  it('loads a saved workspace with a bad active index on the Account tab', () => {
    expect(open(['A', 'B'], 5).activeId).toBe('account');
    expect(open(['A', 'B'], -1).activeId).toBe('account');
    expect(open([], 0).activeId).toBe('account');
  });

  it('loads nothing saved as the Account tab alone', () => {
    const ws = initialWorkspace(null);
    expect(tickers(ws)).toEqual([null]);
    expect(ws.activeId).toBe('account');
  });

  it("carries the side panel's state (decision 54): absent for the defaults, saved and read back otherwise, a bad one read as the defaults", () => {
    const ws = initialWorkspace(null);
    expect(ws.panel).toEqual(defaultPanel());
    expect(toSaved(ws)).not.toHaveProperty('panel');
    const chosen = setPanel(ws, toggleSection(setWidth(toggleCollapsed(ws.panel), 420), 'book'));
    expect(toSaved(chosen).panel).toEqual({ collapsed: true, width: 420, closed: ['book'] });
    expect(initialWorkspace(toSaved(chosen)).panel).toEqual(chosen.panel);
    expect(setPanel(chosen, chosen.panel)).toBe(chosen);
    expect(initialWorkspace({ ...toSaved(ws), panel: { width: 'wide' } } as unknown as Workspace).panel).toEqual(defaultPanel());
  });
});

describe('the search history and the favorites (Kenning\'s decision 58)', () => {
  const ref = (eventTicker: string, title = '') => ({ eventTicker, title });
  const starred = (...ts: string[]) => ts.reduce((ws, t) => toggleFavorite(ws, ref(t, `T${t}`)).ws, initialWorkspace(null));
  const look = (status: FavoriteStatus, title = '') => ({ status, title });

  it('moves an opened event to the top, keeps 20, and keeps an earlier title for a blank one', () => {
    let ws = recordOpened(initialWorkspace(null), ref('A', 'Alpha'));
    ws = recordOpened(recordOpened(ws, ref('B', 'Beta')), ref('A', ''));
    expect(ws.history).toEqual([ref('A', 'Alpha'), ref('B', 'Beta')]);
    for (let i = 0; i < 25; i++) ws = recordOpened(ws, ref(`E${i}`));
    expect(ws.history).toHaveLength(20);
    expect(ws.history[0]!.eventTicker).toBe('E24');
  });

  it('saves and restores both lists, and leaves them out when empty', () => {
    expect(toSaved(initialWorkspace(null))).not.toHaveProperty('history');
    expect(toSaved(initialWorkspace(null))).not.toHaveProperty('favorites');
    const ws = recordOpened(starred('A'), ref('B', 'Beta'));
    const back = initialWorkspace(toSaved(ws));
    expect(back.history).toEqual(ws.history);
    expect(back.favorites).toEqual([{ eventTicker: 'A', title: 'TA', status: null }]);
  });

  it('stars at the top with no status, unstars, and refuses the 51st', () => {
    let ws = starred('A', 'B');
    expect(ws.favorites.map((f) => f.eventTicker)).toEqual(['B', 'A']);
    expect(ws.favorites[0]!.status).toBeNull();
    const off = toggleFavorite(ws, ref('A'));
    expect(off.outcome).toBe('removed');
    expect(off.ws.favorites.map((f) => f.eventTicker)).toEqual(['B']);
    for (let i = 0; i < 48; i++) ws = toggleFavorite(ws, ref(`F${i}`)).ws;
    expect(ws.favorites).toHaveLength(50);
    const full = toggleFavorite(ws, ref('NEW'));
    expect(full.outcome).toBe('full');
    expect(full.ws).toBe(ws);
  });

  it('removes favorites by status, and a favorite not yet looked at stays', () => {
    const seen = new Map([['A', look('closed')], ['B', look('settled')], ['C', look('open')]]);
    const ws = setFavoriteStatuses(starred('A', 'B', 'C', 'D'), seen).ws;
    expect(removeFavoritesByStatus(ws, ['settled']).favorites.map((f) => f.eventTicker)).toEqual(['D', 'C', 'A']);
    expect(removeFavoritesByStatus(ws, ['closed', 'settled']).favorites.map((f) => f.eventTicker)).toEqual(['D', 'C']);
  });

  it('reports a change only from a status already seen, fills a blank title, and skips an unstarred event', () => {
    const blank = toggleFavorite(initialWorkspace(null), ref('A')).ws;
    const first = setFavoriteStatuses(blank, new Map([['A', look('open', 'Alpha')], ['GONE', look('open', 'x')]]));
    expect(first.changes).toEqual([]);
    expect(first.ws.favorites).toEqual([{ eventTicker: 'A', title: 'Alpha', status: 'open' }]);
    const next = setFavoriteStatuses(first.ws, new Map([['A', look('closed', 'Other')]]));
    expect(next.changes).toEqual([{ eventTicker: 'A', title: 'Alpha', from: 'open', to: 'closed' }]);
    expect(setFavoriteStatuses(next.ws, new Map([['A', look('closed', 'Alpha')]])).ws).toBe(next.ws);
    // A look that finds none of its markets keeps the status seen, and says nothing.
    expect(setFavoriteStatuses(next.ws, new Map([['A', look('unknown', 'Alpha')]]))).toEqual({ ws: next.ws, changes: [] });
  });
});

describe('the perps starred (the owner, 2026-12-03)', () => {
  const perp = (n: number) => ({ ticker: `KXP${n}PERP`, title: `0.00${n} P` });

  it('stars newest first, unstars, refuses a 51st, removes by ticker and saves only when not empty', () => {
    let ws = initialWorkspace(null);
    expect(toSaved(ws).favoritePerps).toBeUndefined();
    for (let n = 1; n <= 50; n += 1) ws = toggleFavoritePerp(ws, perp(n)).ws;
    expect(ws.favoritePerps[0]).toEqual(perp(50));
    expect(toggleFavoritePerp(ws, perp(51))).toEqual({ ws, outcome: 'full' });
    expect(isFavoritePerp(ws, 'KXP3PERP')).toBe(true);
    const off = toggleFavoritePerp(ws, perp(3));
    expect(off.outcome).toBe('removed');
    expect(isFavoritePerp(off.ws, 'KXP3PERP')).toBe(false);
    expect(removeFavoritePerps(off.ws, ['KXP1PERP', 'KXP2PERP']).favoritePerps).toHaveLength(47);
    expect(removeFavoritePerps(off.ws, ['NOPE'])).toBe(off.ws);
    expect(initialWorkspace(toSaved(ws)).favoritePerps).toEqual(ws.favoritePerps);
  });

  it('keeps a title as the workspace keeps one: printable and at most 200 long', () => {
    const { ws } = toggleFavoritePerp(initialWorkspace(null), { ticker: 'KXP1PERP', title: `a\nb${'x'.repeat(300)}` });
    expect(ws.favoritePerps[0]!.title).toBe(`a b${'x'.repeat(197)}`);
  });
});

describe('the series followed (Kenning\'s decision 63)', () => {
  const sref = (n: number) => ({ seriesTicker: `S${n}`, title: `Series ${n}` });
  const evs = (...t: string[]) => t.map((eventTicker) => ({ eventTicker, title: eventTicker }));

  it('follows newest first, unfollows, refuses a 21st, removes by ticker and saves only when not empty', () => {
    let ws = initialWorkspace(null);
    expect(toSaved(ws).favoriteSeries).toBeUndefined();
    for (let n = 1; n <= 20; n += 1) ws = toggleSeriesFollow(ws, sref(n)).ws;
    expect(ws.favoriteSeries[0]).toEqual({ seriesTicker: 'S20', title: 'Series 20', seen: null });
    expect(toggleSeriesFollow(ws, sref(21))).toEqual({ ws, outcome: 'full' });
    expect(isSeriesFollowed(ws, 'S3')).toBe(true);
    const off = toggleSeriesFollow(ws, sref(3));
    expect(off.outcome).toBe('removed');
    expect(isSeriesFollowed(off.ws, 'S3')).toBe(false);
    expect(removeFollowedSeries(off.ws, ['S1', 'S2']).favoriteSeries).toHaveLength(17);
    expect(removeFollowedSeries(off.ws, ['NOPE'])).toBe(off.ws);
    expect(initialWorkspace(toSaved(ws)).favoriteSeries).toEqual(ws.favoriteSeries);
  });

  it('records a first look without a change, reports a new open event, skips an unfollowed series and keeps the object when nothing changed', () => {
    const ws = toggleSeriesFollow(toggleSeriesFollow(initialWorkspace(null), sref(1)).ws, sref(2)).ws;
    const first = setSeriesSeen(ws, new Map([['S1', evs('A', 'B')], ['GONE', evs('X')]]));
    expect(first.changes).toEqual([]);
    expect(first.ws.favoriteSeries.find((f) => f.seriesTicker === 'S1')?.seen).toEqual(['A', 'B']);
    expect(first.ws.favoriteSeries.find((f) => f.seriesTicker === 'S2')?.seen).toBeNull();
    const next = setSeriesSeen(first.ws, new Map([['S1', evs('A', 'B', 'C')]]));
    expect(next.changes).toEqual([{ seriesTicker: 'S1', seriesTitle: 'Series 1', events: [{ eventTicker: 'C', title: 'C' }] }]);
    expect(setSeriesSeen(next.ws, new Map([['S1', evs('A', 'B', 'C')]])).ws).toBe(next.ws);
    expect(setSeriesSeen(next.ws, new Map())).toEqual({ ws: next.ws, changes: [] });
    // Several new events of one series in a round are one change, in the look's order.
    const several = setSeriesSeen(next.ws, new Map([['S1', evs('A', 'B', 'C', 'D', 'E')]]));
    expect(several.changes).toEqual([{ seriesTicker: 'S1', seriesTitle: 'Series 1', events: evs('D', 'E') }]);
    // A look at the cap (200 events) was cut by ticker: recorded, but no alert.
    const cap = Array.from({ length: 200 }, (_, i) => `T${String(i).padStart(3, '0')}`);
    const capped = setSeriesSeen(next.ws, new Map([['S1', evs(...cap)]]));
    expect(capped.changes).toEqual([]);
    expect(capped.ws.favoriteSeries.find((f) => f.seriesTicker === 'S1')?.seen).toEqual(cap);
  });
});

describe("the lists' sorts (Kenning's decision 63, point 5)", () => {
  it('start at the defaults, keep the object when unchanged, and save only a choice', () => {
    const ws = initialWorkspace(null);
    expect([ws.favoritesSort, ws.seriesSort]).toEqual(['added', 'kalshi']);
    expect(toSaved(ws)).not.toHaveProperty('favoritesSort');
    expect(toSaved(ws)).not.toHaveProperty('seriesSort');
    expect(setFavoritesSort(ws, 'added')).toBe(ws);
    expect(setSeriesSort(ws, 'kalshi')).toBe(ws);
    const chosen = setSeriesSort(setFavoritesSort(ws, 'closes'), 'held');
    expect(toSaved(chosen)).toMatchObject({ favoritesSort: 'closes', seriesSort: 'held' });
    const back = initialWorkspace(toSaved(chosen));
    expect([back.favoritesSort, back.seriesSort]).toEqual(['closes', 'held']);
    expect(toSaved(setFavoritesSort(chosen, 'added'))).not.toHaveProperty('favoritesSort');
    // The favorites' one group shown (point 6): null (both) not written; a group written and read back.
    expect(ws.favoritesOnly).toBeNull();
    expect(setFavoritesOnly(ws, null)).toBe(ws);
    expect(initialWorkspace(toSaved(setFavoritesOnly(ws, 'events'))).favoritesOnly).toBe('events');
    expect(toSaved(ws)).not.toHaveProperty('favoritesOnly');
  });
});

describe('the perp tabs', () => {
  const eventTab = (eventTicker: string) => ({ eventTicker, selectedMarket: null, view: 'yes' as const, interval: 15 as const });
  const perpTab = (ticker: string, interval: 60 | 240 = 60) => ({ kind: 'perp' as const, ticker, interval });
  const mixed = (active: number | null): Workspace => ({ version: 1, tabs: [eventTab('A'), perpTab('KXBTCPERP'), eventTab('B')], active });
  const keys = (ws: WorkspaceState) => ws.tabs.map((t) => (t.kind === 'perp' ? `perp:${t.perpTicker}` : t.eventTicker));
  const inView = (ws: WorkspaceState) => {
    const t = ws.tabs.find((x) => x.id === ws.activeId)!;
    return t.kind === 'perp' ? `perp:${t.perpTicker}` : t.eventTicker;
  };
  const pickPerp = (ws: WorkspaceState, perpTicker: string, mode: PickMode = 'replace', override = false, atStake: (id: string) => string | null = none) =>
    pick(ws, { perpTicker }, mode, override, atStake);

  it.each([
    [0, 'A'],
    [1, 'perp:KXBTCPERP'],
    [2, 'B'],
    [null, null],
  ] as const)('reads [eventA, perp, eventB] back in order with active %s in view, and saves it as it was', (active, shown) => {
    const ws = initialWorkspace(mixed(active));
    expect(keys(ws)).toEqual([null, 'A', 'perp:KXBTCPERP', 'B']);
    expect(ws.tabs[2]).toMatchObject({ kind: 'perp', perpTicker: 'KXBTCPERP', eventTicker: null, interval: 60 });
    expect(inView(ws)).toBe(shown);
    expect(toSaved(ws)).toEqual(mixed(active));
  });

  it.each([0, 1, 2])('saves [eventA, perp, eventB] with the tab in view at %s, and reads it back the same', (i) => {
    let ws = initialWorkspace(null);
    ws = pick(ws, { eventTicker: 'A', market: null }, 'new', false, none).ws;
    ws = pickPerp(ws, 'KXBTCPERP', 'new').ws;
    const perp = ws.activeId;
    ws = pick(ws, { eventTicker: 'B', market: null }, 'new', false, none).ws;
    ws = setTabState(ws, perp, { interval: 60, selectedMarket: 'X', view: 'no' });
    ws = select(ws, ws.tabs[i + 1]!.id);
    const out = toSaved(ws);
    expect(out).toEqual(mixed(i));
    expect(toSaved(initialWorkspace(out))).toEqual(out);
  });

  it('opens a saved tab of each, two of one perp both (decision 60, 193a), and counts perps in the cap', () => {
    const twice = initialWorkspace({ version: 1, tabs: [perpTab('P'), eventTab('P'), perpTab('P', 240)], active: 2 });
    expect(keys(twice)).toEqual([null, 'perp:P', 'P', 'perp:P']);
    expect(inView(twice)).toBe('perp:P');
    expect(twice.activeId).toBe(twice.tabs[3]!.id);
    const ten = initialWorkspace({ version: 1, tabs: [...Array.from({ length: 9 }, (_, i) => eventTab(`E${i}`)), perpTab('P1'), perpTab('P2')], active: 10 });
    expect(keys(ten)).toHaveLength(MAX_EVENT_TABS + 1);
    expect(keys(ten).at(-1)).toBe('perp:P1');
    expect(ten.activeId).toBe('account');
    expect(pickPerp(ten, 'P3', 'new').outcome).toMatchObject({ kind: 'offer-close' });
    expect(pick(ten, { eventTicker: 'E9', market: null }, 'new', false, () => 'an order').outcome).toEqual({ kind: 'full' });
  });

  it('a perp pick goes to its open tab, replaces the tab in view, or opens a new one, with the label saying which', () => {
    const ws = initialWorkspace(mixed(0));
    expect(enterLabel(ws, { perpTicker: 'KXBTCPERP' }, 'replace', false, none)).toBe('↵ goes to open tab');
    const went = pickPerp(ws, 'KXBTCPERP');
    expect(went.outcome).toEqual({ kind: 'went-to', tabId: ws.tabs[2]!.id });
    expect(keys(went.ws)).toEqual(keys(ws));
    expect(enterLabel(ws, { perpTicker: 'KXETHPERP' }, 'replace', false, none)).toBe('↵ replaces tab');
    const replaced = pickPerp(ws, 'KXETHPERP');
    expect(replaced.outcome.kind).toBe('replaced');
    expect(keys(replaced.ws)).toEqual([null, 'perp:KXETHPERP', 'perp:KXBTCPERP', 'B']);
    expect(replaced.ws.tabs[1]!.interval).toBe(15); // the replaced tab's interval
    expect(enterLabel(ws, { perpTicker: 'KXETHPERP' }, 'new', false, none)).toBe('↵ new tab');
    expect(keys(pickPerp(ws, 'KXETHPERP', 'new').ws)).toEqual([null, 'A', 'perp:KXBTCPERP', 'B', 'perp:KXETHPERP']);
    expect(pickPerp(ws, 'KXETHPERP', 'replace', false, () => 'an order').outcome.kind).toBe('opened');
    // An event pick replaces a perp tab in view, and an event and a perp with the same ticker are different tabs.
    const onPerp = select(ws, ws.tabs[2]!.id);
    expect(keys(pick(onPerp, { eventTicker: 'C', market: null }, 'replace', false, none).ws)).toEqual([null, 'A', 'C', 'B']);
    expect(enterLabel(onPerp, { eventTicker: 'KXBTCPERP' }, 'new', false, none)).toBe('↵ new tab');
  });

  it("keeps each tab's chart type (decision 59, 190a): saved but for candles, read back, carried to a new tab from the one viewed last, reopened", () => {
    let ws = initialWorkspace({ ...mixed(1), tabs: [eventTab('A'), { ...perpTab('KXBTCPERP'), chartType: 'line' as const }, { ...eventTab('B'), chartType: 'bars' as const }] });
    expect(ws.tabs.map((t) => t.chartType)).toEqual(['candles', 'candles', 'line', 'bars']);
    expect(toSaved(ws).tabs.map((t) => t.chartType)).toEqual([undefined, 'line', 'bars']);
    ws = setTabState(ws, ws.tabs[2]!.id, { chartType: 'area' });
    expect(ws.tabs[2]!.chartType).toBe('area');
    // A new tab takes the type of the tab viewed last (the perp, in view).
    const opened = pickPerp(ws, 'KXETHPERP', 'new').ws;
    expect(opened.tabs.at(-1)).toMatchObject({ perpTicker: 'KXETHPERP', chartType: 'area' });
    // Closed and reopened, a tab keeps its own.
    const back = reopen(close(ws, ws.tabs[3]!.id));
    expect(back.tabs.at(-1)).toMatchObject({ eventTicker: 'B', chartType: 'bars' });
  });

  it('duplicates a tab (decision 60, 193a): beside it and in view, its instrument, interval, type and indicators, not its detectors; a pick still goes to the first', () => {
    let ws = initialWorkspace(mixed(1));
    const perpId = ws.tabs[2]!.id;
    ws = setTabState(ws, perpId, { interval: 5, chartType: 'line', indicators: [{ id: 1, kind: 'sma', params: { length: 9 } }], detectors: [{ kind: 'engulfing', on: true }] });
    ws = duplicateTab(ws, perpId);
    expect(keys(ws)).toEqual([null, 'A', 'perp:KXBTCPERP', 'perp:KXBTCPERP', 'B']);
    expect(ws.activeId).toBe(ws.tabs[3]!.id);
    expect(ws.tabs[3]).toMatchObject({ kind: 'perp', interval: 5, chartType: 'line', indicators: [{ id: 1, kind: 'sma', params: { length: 9 } }], detectors: [] });
    expect([...twinIds(ws.tabs)]).toEqual([perpId, ws.tabs[3]!.id]);
    // Saved and read back, both stay.
    expect(keys(initialWorkspace(toSaved(ws)))).toEqual(keys(ws));
    // A pick of the perp goes to its first tab.
    expect(pickPerp(ws, 'KXBTCPERP').outcome).toEqual({ kind: 'went-to', tabId: perpId });
    // Each tab announces its own: the first's Auto is told to the second at the same interval, not at another.
    expect([...alsoAnnounced(ws, ws.tabs[3]!.id)]).toEqual(['engulfing']);
    expect([...alsoAnnounced(setTabState(ws, ws.tabs[3]!.id, { interval: 60 }), ws.tabs[3]!.id)]).toEqual([]);
    expect([...alsoAnnounced(ws, perpId)]).toEqual([]);
    // An event market's YES tab and its NO tab announce mirrored hits, not the same ones: neither is told of the other's.
    const a = ws.tabs[1]!.id;
    let ev = setTabState(ws, a, { selectedMarket: 'A-1', detectors: [{ kind: 'engulfing', on: true }] });
    ev = duplicateTab(ev, a);
    const copy = ev.activeId;
    expect([...alsoAnnounced(ev, copy)]).toEqual(['engulfing']);
    expect([...alsoAnnounced(setTabState(ev, copy, { view: 'no' }), copy)]).toEqual([]);
    // The Account tab isn't duplicated; at the cap nothing is.
    expect(duplicateTab(ws, ws.tabs[0]!.id)).toBe(ws);
  });

  it("lays tabs in a grid (decision 60, 194a): the one in view and the most recent in its cells; a tab picked takes the cell of the one in view; a closed one's cell filled; saved and read back", () => {
    // A, the perp (in view), B: the perp last viewed, then B (opened last), then A.
    let ws = initialWorkspace(mixed(1));
    ws = setGridShape(ws, 'twoSide');
    const [a, perp, b] = [ws.tabs[1]!.id, ws.tabs[2]!.id, ws.tabs[3]!.id];
    expect(ws.grid.cells).toEqual([perp, b]);
    // A picked: it takes the cell of the perp, the tab in view before.
    ws = withGrid(ws, select(ws, a));
    expect(ws.grid.cells).toEqual([a, b]);
    // Picking a tab already in a cell changes no cell.
    expect(withGrid(ws, select(ws, b)).grid.cells).toEqual([a, b]);
    // B closed: its cell takes the most recent tab not shown, the perp.
    ws = withGrid(ws, close(ws, b));
    expect(ws.grid.cells).toEqual([a, perp]);
    // Saved and read back; one tab in view keeps no cells.
    const back = initialWorkspace(toSaved(ws));
    expect([back.grid.shape, back.grid.cells.map((id) => back.tabs.find((t) => t.id === id)!.kind)]).toEqual(['twoSide', ['event', 'perp']]);
    expect(setGridShape(ws, 'one').grid).toEqual({ shape: 'one', cells: [] });
    expect(toSaved(setGridShape(ws, 'one')).grid).toBeUndefined();
    // The Account tab in view takes no cell.
    expect(withGrid(ws, select(ws, ws.tabs[0]!.id)).grid.cells).toEqual([a, perp]);
    // Four cells and two tabs (B closed above): each shown, two cells empty; a tab opened takes one, the others staying where they are.
    ws = setGridShape(ws, 'four');
    expect(ws.grid.cells).toEqual([a, perp]);
    const opened = withGrid(ws, pickPerp(ws, 'KXNEWPERP', 'new').ws);
    expect(opened.grid.cells).toEqual([a, perp, opened.activeId]);
  });

  it("saves the layout in view under a name (decision 60, 196a): its shape and its cells' tabs without their detectors, first; the same name replaced; at most 20", () => {
    let ws = setGridShape(initialWorkspace(mixed(1)), 'twoSide');
    const perp = ws.tabs[2]!.id;
    ws = setTabState(ws, perp, { chartType: 'line', indicators: [{ id: 3, kind: 'sma', params: { length: 9 } }], detectors: [{ kind: 'engulfing', on: true }] } as never);
    expect(layoutTabs(ws).map((t) => t.id)).toEqual([perp, ws.tabs[3]!.id]);
    ws = saveLayout(ws, 'Coin and B');
    expect(ws.layouts).toEqual([{ name: 'Coin and B', shape: 'twoSide', tabs: [{ kind: 'perp', ticker: 'KXBTCPERP', interval: 60, chartType: 'line', indicators: [{ id: 3, kind: 'sma', params: { length: 9 } }] }, eventTab('B')] }]);
    // One tab in view saves it alone; the same name (case aside) replaces the one before, which goes first.
    ws = saveLayout(setGridShape(ws, 'one'), 'Just one');
    ws = saveLayout(ws, 'coin AND b');
    expect(ws.layouts.map((l) => [l.name, l.shape, l.tabs.length])).toEqual([['coin AND b', 'one', 1], ['Just one', 'one', 1]]);
    // Kept through a save and a read; deleted by its name.
    expect(initialWorkspace(toSaved(ws)).layouts).toEqual(ws.layouts);
    expect(deleteLayout(ws, 'Just one').layouts.map((l) => l.name)).toEqual(['coin AND b']);
    // The Account tab in view: nothing to save. At 20, a new name saves nothing, a name kept still replaces.
    expect(saveLayout(select(ws, ws.tabs[0]!.id), 'Account')).toEqual(select(ws, ws.tabs[0]!.id));
    let full = ws;
    for (let i = 0; i < 18; i++) full = saveLayout(full, `L${i}`);
    expect(full.layouts).toHaveLength(20);
    expect(saveLayout(full, 'One more')).toBe(full);
    expect(saveLayout(full, 'L0').layouts[0]!.name).toBe('L0');
  });

  it('opens a saved layout (decision 60, 196a): an open tab of the same chart reused, the others opened, the open tabs staying, none past the cap', () => {
    // The perp at 5m and B, side by side, saved; then the perp set to 1h.
    let ws = setGridShape(initialWorkspace(mixed(1)), 'twoSide');
    const [a, perp, b] = [ws.tabs[1]!.id, ws.tabs[2]!.id, ws.tabs[3]!.id];
    ws = setTabState(ws, perp, { interval: 5 });
    ws = saveLayout(ws, 'Five and B');
    ws = setGridShape(setTabState(ws, perp, { interval: 60 }), 'one');
    ws = select(ws, a);

    const r = openLayout(ws, ws.layouts[0]!);
    expect(r.outcome).toEqual({ kind: 'opened' });
    // B reused; the perp at 5m opened anew, after the others; every tab kept.
    const opened = r.ws.tabs.at(-1)!;
    expect([opened.kind, opened.perpTicker, opened.interval, opened.detectors]).toEqual(['perp', 'KXBTCPERP', 5, []]);
    expect(r.ws.tabs.map((t) => t.id)).toEqual([...ws.tabs.map((t) => t.id), opened.id]);
    expect(r.ws.grid).toEqual({ shape: 'twoSide', cells: [opened.id, b] });
    expect(r.ws.activeId).toBe(opened.id);
    // Opened again: nothing new.
    expect(openLayout(r.ws, r.ws.layouts[0]!).ws.tabs).toHaveLength(r.ws.tabs.length);

    // Nine open tabs, a layout of two new ones: no room for one of them, nothing changes.
    let crowded = ws;
    for (const t of ['C', 'D', 'E', 'F', 'G', 'H']) crowded = pick(crowded, { eventTicker: t, market: null }, 'new', false, none).ws;
    const twoNew = { name: 'Two new', shape: 'twoStacked' as const, tabs: [perpTab('KXETHPERP'), perpTab('KXSOLPERP')] };
    expect(openLayout(crowded, twoNew)).toEqual({ ws: crowded, outcome: { kind: 'no-room', opens: 2, fit: 1 } });
  });

  it('saves indicator templates by name (decision 60, 197a): first, the same name replaced, none without indicators, at most 20; kept and deleted', () => {
    const sma = [{ id: 4, kind: 'sma', params: { length: 9 } }];
    let ws = saveTemplate(initialWorkspace(mixed(1)), 'Trend', sma);
    ws = saveTemplate(ws, 'Momentum', [{ id: 1, kind: 'rsi', params: { length: 14 } }]);
    ws = saveTemplate(ws, 'TREND', [{ id: 2, kind: 'ema', params: { length: 21 } }]);
    expect(ws.templates.map((t) => [t.name, t.indicators[0]!.kind])).toEqual([['TREND', 'ema'], ['Momentum', 'rsi']]);
    expect(saveTemplate(ws, 'Empty', [])).toBe(ws);
    expect(initialWorkspace(toSaved(ws)).templates).toEqual(ws.templates);
    expect(deleteTemplate(ws, 'Momentum').templates.map((t) => t.name)).toEqual(['TREND']);
    expect(toSaved(deleteTemplate(deleteTemplate(ws, 'Momentum'), 'TREND')).templates).toBeUndefined();
    let full = ws;
    for (let i = 0; i < 18; i++) full = saveTemplate(full, `T${i}`, sma);
    expect(saveTemplate(full, 'One more', sma)).toBe(full);
    // Its own copy: a change to the tab's list later changes no template.
    const list = [{ id: 1, kind: 'sma', params: { length: 9 } }];
    const kept = saveTemplate(ws, 'Copy', list);
    list[0]!.params.length = 50;
    expect(kept.templates[0]!.indicators[0]!.params.length).toBe(9);
  });

  // The batched review of slice 4 (2026-12-05): a tab gone from a cell closed the cells up, moving every chart after it.
  it('fills a cell freed in its own place (decision 60, 194a): a tab replaced by a pick, or the tab in view closed, the other charts staying put', () => {
    const five: Workspace = { version: 1, tabs: ['A', 'B', 'C', 'D', 'E'].map(eventTab), active: 1, grid: { shape: 'four', cells: [0, 1, 2, 3] } };
    const ws = initialWorkspace(five);
    const ids = ws.tabs.slice(1).map((t) => t.id);
    expect(ws.grid.cells).toEqual(ids.slice(0, 4));
    // B, in view, replaced by X: X in B's cell.
    const replaced = pick(ws, { eventTicker: 'X', market: null }, 'replace', false, none).ws;
    const x = replaced.activeId;
    expect(withGrid(ws, replaced).grid.cells).toEqual([ids[0], x, ids[2], ids[3]]);
    // B closed: C (to its right) in view in its own cell, and E, hidden, in B's.
    expect(withGrid(ws, close(ws, ids[1]!)).grid.cells).toEqual([ids[0], ids[4], ids[2], ids[3]]);
    // With nothing left to fill it, a freed cell goes and the cells after it move up.
    const four = initialWorkspace({ ...five, tabs: five.tabs.slice(0, 4) });
    const f = four.tabs.slice(1).map((t) => t.id);
    expect(withGrid(four, close(four, f[1]!)).grid.cells).toEqual([f[0], f[2], f[3]]);
    // With the Account tab in view, there is no layout to save: the grid behind it is unseen.
    expect(layoutTabs(select(ws, ws.tabs[0]!.id))).toEqual([]);
  });

  // The batched review of slice 4 (2026-12-05): "Layout N" from the count, or the indicators' names, could be a saved one's, replaced unsaid.
  it('suggests a name no saved one has (case aside), cut to fit, and tells which a name would replace', () => {
    expect(freeName('Layout', ['Layout 2'])).toBe('Layout');
    expect(freeName('Layout', ['layout', 'Layout 2'])).toBe('Layout 3');
    expect(freeName('x'.repeat(70), ['x'.repeat(60)])).toBe(`${'x'.repeat(58)} 2`);
    expect([replacedName(' sma, rsi ', ['SMA, RSI', 'Trend']), replacedName('New', ['Trend'])]).toEqual(['SMA, RSI', undefined]);
  });

  it('keeps the sync switches (decision 60, 195a), off to start, each saved only when on, whatever the shape', () => {
    let ws = initialWorkspace(mixed(1));
    expect(ws.sync).toEqual({ crosshair: false, range: false });
    expect(toSaved(ws).sync).toBeUndefined();
    ws = setSync(ws, 'range', true);
    expect(setSync(ws, 'range', true)).toBe(ws);
    expect(toSaved(ws).sync).toEqual({ range: true });
    expect(initialWorkspace(toSaved(setSync(ws, 'crosshair', true))).sync).toEqual({ crosshair: true, range: true });
    expect(toSaved(setSync(ws, 'range', false)).sync).toBeUndefined();
  });

  it('closes a perp tab like any tab and reopens it with its interval; its interval is kept with the tab', () => {
    let ws = initialWorkspace(mixed(1));
    const perpId = ws.activeId;
    ws = setTabState(ws, perpId, { interval: 1440, view: 'no' });
    expect(ws.tabs[2]).toMatchObject({ interval: 1440, view: 'yes', selectedMarket: null });
    ws = close(ws, perpId);
    expect(keys(ws)).toEqual([null, 'A', 'B']);
    expect(inView(ws)).toBe('B');
    ws = reopen(ws);
    expect(keys(ws)).toEqual([null, 'A', 'B', 'perp:KXBTCPERP']);
    expect(ws.tabs[3]).toMatchObject({ kind: 'perp', interval: 1440 });
    expect(inView(ws)).toBe('perp:KXBTCPERP');
    expect(byIndex(ws, 9).activeId).toBe(ws.tabs[3]!.id);
  });
});

describe("each tab's indicators (decision 55, 170b)", () => {
  const sma = (id: number, length: number) => ({ id, kind: 'sma', params: { length } });
  const withSma = (ws: WorkspaceState, tabId: string, length: number) => setTabState(ws, tabId, { indicators: [sma(1, length)] });
  const tabOf = (ws: WorkspaceState, key: string) => ws.tabs.find((t) => t.eventTicker === key || t.perpTicker === key)!;

  it('are saved with their tab, absent when it has none, and read back as copies', () => {
    const ws0 = initialWorkspace({
      version: 1,
      tabs: [
        { eventTicker: 'KXA-1', selectedMarket: null, view: 'yes', interval: 15, indicators: [{ ...sma(1, 20), colors: { ma: '#ff0000' } }] },
        { kind: 'perp', ticker: 'KXBTCPERP', interval: 60 },
      ],
      active: 0,
    });
    expect(tabOf(ws0, 'KXA-1').indicators).toEqual([{ ...sma(1, 20), colors: { ma: '#ff0000' } }]);
    expect(tabOf(ws0, 'KXBTCPERP').indicators).toEqual([]);
    const out = toSaved(ws0);
    expect(out.tabs[0]).toEqual({ eventTicker: 'KXA-1', selectedMarket: null, view: 'yes', interval: 15, indicators: [{ ...sma(1, 20), colors: { ma: '#ff0000' } }] });
    expect(out.tabs[1]).toEqual({ kind: 'perp', ticker: 'KXBTCPERP', interval: 60 });
    // The saved copy shares nothing with the state.
    out.tabs[0]!.indicators![0]!.params.length = 99;
    out.tabs[0]!.indicators![0]!.colors!.ma = '#000000';
    expect(tabOf(ws0, 'KXA-1').indicators[0]).toEqual({ ...sma(1, 20), colors: { ma: '#ff0000' } });
  });

  it('are set by the tab, a perp tab included, and a new tab starts with those of the tab viewed last, in either mode', () => {
    let ws = open(['KXA-1', 'KXB-1'], 0);
    const a = tabOf(ws, 'KXA-1').id;
    ws = withSma(ws, a, 20);
    expect(tabOf(ws, 'KXA-1').indicators).toEqual([sma(1, 20)]);
    expect(tabOf(ws, 'KXB-1').indicators).toEqual([]);
    // A new tab from KXA-1 in view.
    ws = pick(ws, { perpTicker: 'KXBTCPERP' }, 'new', false, none).ws;
    expect(tabOf(ws, 'KXBTCPERP').indicators).toEqual([sma(1, 20)]);
    // The perp tab changes its own; KXA-1 keeps its.
    ws = withSma(ws, tabOf(ws, 'KXBTCPERP').id, 50);
    expect(tabOf(ws, 'KXA-1').indicators).toEqual([sma(1, 20)]);
    // A replace takes the replaced tab's.
    ws = pick(ws, { eventTicker: 'KXC-1', market: null }, 'replace', false, none).ws;
    expect(tabOf(ws, 'KXC-1').indicators).toEqual([sma(1, 50)]);
    // From the Account tab, the chart tab viewed last.
    ws = select(ws, 'account');
    ws = pick(ws, { eventTicker: 'KXD-1', market: null }, 'new', false, none).ws;
    expect(tabOf(ws, 'KXD-1').indicators).toEqual([sma(1, 50)]);
  });

  it('come back with a reopened tab', () => {
    let ws = open(['KXA-1', 'KXB-1'], 0);
    ws = withSma(ws, tabOf(ws, 'KXA-1').id, 30);
    ws = close(ws, tabOf(ws, 'KXA-1').id);
    ws = reopen(ws);
    expect(tabOf(ws, 'KXA-1').indicators).toEqual([sma(1, 30)]);
  });

  it('are none on a fresh start', () => {
    const ws = pick(initialWorkspace(null), { perpTicker: 'KXBTCPERP' }, 'new', false, none).ws;
    expect(tabOf(ws, 'KXBTCPERP').indicators).toEqual([]);
  });
});

describe("each tab's detectors' switches (decision 55)", () => {
  const tabOf = (ws: WorkspaceState, key: string) => ws.tabs.find((t) => t.eventTicker === key || t.perpTicker === key)!;
  const on = [{ kind: 'engulfing', on: true as const }];

  it('are saved with their tab and read back, set by the tab, and kept by a reopened one', () => {
    let ws = initialWorkspace({ version: 1, tabs: [{ kind: 'perp', ticker: 'KXBTCPERP', interval: 15, detectors: on }], active: 0 });
    expect(tabOf(ws, 'KXBTCPERP').detectors).toEqual(on);
    expect(toSaved(ws).tabs[0]).toEqual({ kind: 'perp', ticker: 'KXBTCPERP', interval: 15, detectors: on });
    ws = setTabState(ws, tabOf(ws, 'KXBTCPERP').id, { detectors: [{ kind: 'doji', shown: true }] });
    expect(tabOf(ws, 'KXBTCPERP').detectors).toEqual([{ kind: 'doji', shown: true }]);
    ws = pick(ws, { eventTicker: 'KXA-1', market: null }, 'new', false, none).ws;
    ws = close(ws, tabOf(ws, 'KXBTCPERP').id);
    ws = reopen(ws);
    expect(tabOf(ws, 'KXBTCPERP').detectors).toEqual([{ kind: 'doji', shown: true }]);
  });

  it('are none on a new tab, or one a pick replaces, which take the interval and indicators of the tab viewed last (the owner, 2026-12-03)', () => {
    const sma = [{ id: 1, kind: 'sma', params: { length: 20 } }];
    let ws = initialWorkspace({ version: 1, tabs: [{ kind: 'perp', ticker: 'KXBTCPERP', interval: 1, indicators: sma, detectors: on }], active: 0 });
    ws = pick(ws, { eventTicker: 'KXA-1', market: null }, 'new', false, none).ws;
    expect([tabOf(ws, 'KXA-1').interval, tabOf(ws, 'KXA-1').indicators, tabOf(ws, 'KXA-1').detectors]).toEqual([1, sma, []]);
    expect(toSaved(ws).tabs.find((t) => t.kind !== 'perp')).toEqual({ eventTicker: 'KXA-1', selectedMarket: null, view: 'yes', interval: 1, indicators: sma });
    ws = select(ws, tabOf(ws, 'KXBTCPERP').id);
    ws = pick(ws, { perpTicker: 'KXETHPERP' }, 'replace', false, none).ws;
    expect([tabOf(ws, 'KXETHPERP').interval, tabOf(ws, 'KXETHPERP').indicators, tabOf(ws, 'KXETHPERP').detectors]).toEqual([1, sma, []]);
    // With no chart tab open, a new tab starts at 15m.
    expect(pick(initialWorkspace(null), { perpTicker: 'KXETHPERP' }, 'new', false, none).ws.tabs.find((t) => t.kind === 'perp')!.interval).toBe(15);
  });
});
