/**
 * The tab strip (docs/screen.md, rule 7): the pinned Account tab, then one tab per event named in words (the event shortened, then the
 * selected market's own label: "High temp New York City, Nov 25 · 49° to 50°"; the ticker until the words are known), with its position in contracts and its P&L and the marks (● activity, ! an interrupting alert, ⚠ a stale feed), and a ▾ at the end that lists every tab, searchable.
 * A perp's tab is named by its title, then its ticker ("Bitcoin · KXBTCPERP"; the ticker alone until the title is read), and closes as any tab does.
 * The page decides what a click or a close does; this shows the strip.
 */
import type { GridShape } from '@improvedbroccoli/protocol';
import { IconChevronDown, IconLayoutGrid, IconX } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { marksOf, useAlerts } from '../alerts/alerts-store';
import { intervalLabel } from '../chart/candle-model';
import { ContextMenu, Icon, Menu } from '../controls';
import { Signed, SideWords } from '../theme/semantic';
import { twinIds, type Tab } from '../workspace/workspace-model';
import { summaryOf, tabNameOf, useTabRegistry } from './tab-registry';
import { contractsWords, eventWords, pnlWords } from './toolbar-model';
import s from './TabStrip.module.css';

export interface TabStripProps {
  tabs: Tab[];
  activeId: string;
  onSelect(tabId: string): void;
  onClose(tabId: string): void;
  /** A right-click on a tab offers it duplicated (decision 60, 193a): a tab of the same instrument, beside it. */
  onDuplicate(tabId: string): void;
  /** The layout's grid (decision 60, 194a): how many tabs show at once, and how; its change. */
  shape: GridShape;
  onShape(shape: GridShape): void;
  /** The grid's sync switches (decision 60, 195a), in the layout menu under its shapes. */
  sync: { crosshair: boolean; range: boolean };
  onSync(which: 'crosshair' | 'range', on: boolean): void;
  /** The saved layouts' names (decision 60, 196a), the latest saved first: each opened from the layout menu, or deleted from its submenu. */
  layouts: readonly string[];
  /** A layout can be saved: a tab is in view (not the Account tab alone). */
  canSaveLayout: boolean;
  onSaveLayout(): void;
  onOpenLayout(name: string): void;
  onDeleteLayout(name: string): void;
}

/** The selected market's ticker (the event's until a market is selected): what the tab is, and what the accessible name starts with. */
const tickerOf = (t: Tab): string => (t.kind === 'account' ? 'Account' : t.kind === 'perp' ? (t.perpTicker ?? '') : (t.selectedMarket ?? t.eventTicker ?? ''));

/**
 * A tab's name in words: `head` is the event shortened (it is clipped with an ellipsis when the strip is crowded), `tail` the selected
 * market's own label (never clipped but at a long one). Until the event's title is known, `head` is the ticker, as before (the owner's
 * note of 2026-11-24: the market's suffix, "-T3.6", is never the part cut off), and `title` is the tooltip: the full title, the market's label and the ticker.
 */
const wordsIn = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Whether every word of `label` is already a word of `title`. */
const echoes = (label: string, title: string): boolean => {
  const inTitle = new Set(wordsIn(title));
  const own = wordsIn(label);
  return own.length > 0 && own.every((w) => inTitle.has(w));
};

function nameOf(t: Tab): { head: string; tail: string; title: string | undefined } {
  if (t.kind === 'account') return { head: 'Account', tail: '', title: undefined };
  if (t.kind === 'perp') {
    // The title may be clipped when the strip is crowded; the ticker, after it, never is.
    const ticker = t.perpTicker ?? '';
    const perpTitle = tabNameOf(t.id)?.title ?? '';
    return perpTitle !== '' ? { head: perpTitle, tail: ` · ${ticker}`, title: `${perpTitle} · ${ticker} · perp` } : { head: ticker, tail: '', title: `${ticker} · perp` };
  }
  const event = t.eventTicker ?? '';
  const market = t.selectedMarket;
  const known = tabNameOf(t.id);
  const words = eventWords(known?.title);
  const label = market ? known?.labels[market] : undefined;
  const ticker = tickerOf(t);
  const title = [known?.title, label, ticker].filter((x) => x).join(' · ');
  // A market label whose words are all in the event's title adds nothing, as the header drops such a sub-title (review, 2026-11-24).
  if (words !== '') return { head: words, tail: label && !echoes(label, known?.title ?? '') ? ` · ${label}` : '', title };
  if (!market) return { head: event, tail: '', title };
  return event !== '' && market.startsWith(event) ? { head: event, tail: market.slice(event.length), title } : { head: market, tail: '', title };
}

const labelOf = (t: Tab): string => {
  const n = nameOf(t);
  return n.head + n.tail;
};

/** Which tabs the ▾ list shows for what was typed: every tab whose label, market, event ticker or title holds the text (case aside). */
export function filterTabs(tabs: Tab[], text: string): Tab[] {
  const q = text.trim().toLowerCase();
  return q === '' ? tabs : tabs.filter((t) => `${labelOf(t)} ${tickerOf(t)} ${t.eventTicker ?? ''} ${nameOf(t).title ?? ''}`.toLowerCase().includes(q));
}

function Marks({ tabId }: { tabId: string }) {
  const m = marksOf(tabId);
  return (
    <>
      {m.interrupt ? (
        <span className={s.markBad} role="img" aria-label="needs attention" title="An alert that needs attention">
          !
        </span>
      ) : null}
      {m.activity ? (
        <span className={s.mark} role="img" aria-label="activity" title="Something happened since you last looked">
          ●
        </span>
      ) : null}
      {m.stale ? (
        <span className={s.markWarn} role="img" aria-label="stale feed" title="The feed is stale">
          ⚠
        </span>
      ) : null}
    </>
  );
}

/** The layout's shapes, in the menu's order. */
const SHAPES: readonly { shape: GridShape; name: string }[] = [
  { shape: 'one', name: 'One tab' },
  { shape: 'twoSide', name: 'Two, side by side' },
  { shape: 'twoStacked', name: 'Two, stacked' },
  { shape: 'three', name: 'Three' },
  { shape: 'four', name: 'Four' },
];

export function TabStrip({ tabs, activeId, onSelect, onClose, onDuplicate, shape, onShape, sync, onSync, layouts, canSaveLayout, onSaveLayout, onOpenLayout, onDeleteLayout }: TabStripProps) {
  const twins = twinIds(tabs);
  // Re-render when a tab reports a summary or a stake, and when an alert changes a mark.
  useTabRegistry();
  useAlerts();
  const [menu, setMenu] = useState(false);
  const [text, setText] = useState('');
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const away = (e: MouseEvent): void => {
      if (!root.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [menu]);

  const shown = filterTabs(tabs, text);
  return (
    <div className={s.strip} role="tablist" aria-label="Tabs" data-testid="tab-strip">
      {tabs.map((t) => {
        const sum = t.kind === 'event' ? summaryOf(t.id) : undefined;
        const position = contractsWords(sum?.yes ?? null, sum?.no ?? null);
        const pnl = pnlWords(sum?.pnlMicro ?? null);
        const active = t.id === activeId;
        const named = nameOf(t);
        // Two tabs of one instrument are told apart by their intervals.
        const name = twins.has(t.id) ? { ...named, tail: `${named.tail} · ${intervalLabel(t.interval)}` } : named;
        const tab = (
          <div key={t.id} className={`${s.tab} ${active ? s.active : ''}`} data-active={active ? '' : undefined}>
            <button
              type="button"
              role="tab"
              aria-selected={active}
              className={s.label}
              data-testid={t.kind === 'account' ? 'tab-account' : t.kind === 'perp' ? `tab-perp-${t.perpTicker}` : `tab-${t.eventTicker}`}
              title={name.title}
              onClick={() => onSelect(t.id)}
              onAuxClick={(e) => {
                if (e.button === 1 && t.kind !== 'account') onClose(t.id);
              }}
            >
              <span className={s.name}>
                {/* The accessible name starts with the ticker, whole; while the label is only the ticker (in two pieces), the pieces are hidden
                    from a reader, so it isn't read twice (review, 2026-11-24). */}
                {t.kind === 'event' ? <span className={s.srOnly}>{tickerOf(t)} </span> : null}
                <span className={s.ticker} aria-hidden={t.kind === 'event' && name.head + name.tail === tickerOf(t) ? true : undefined}>{name.head}</span>
                {name.tail ? <span className={s.tail} aria-hidden={t.kind === 'event' && name.head + name.tail === tickerOf(t) ? true : undefined}>{name.tail}</span> : null}
              </span>
              {position ? <span className={s.position}><SideWords text={position} /></span> : null}
              {pnl ? <span className={s.pnl}><Signed text={pnl} /></span> : null}
              <Marks tabId={t.id} />
            </button>
            {t.kind !== 'account' ? (
              <button type="button" className={s.close} aria-label={`Close ${t.kind === 'perp' ? t.perpTicker : t.eventTicker}`} title="Close tab (Ctrl+W)" onClick={() => onClose(t.id)}>
                <IconX size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
        return t.kind === 'account' ? (
          tab
        ) : (
          <ContextMenu
            key={t.id}
            ariaLabel="The tab's actions"
            testId={`tab-actions-${t.id}`}
            items={[
              { label: 'Duplicate tab', onSelect: () => onDuplicate(t.id), testId: 'tab-duplicate' },
              { label: 'Close tab', onSelect: () => onClose(t.id), testId: 'tab-close' },
            ]}
          >
            {tab}
          </ContextMenu>
        );
      })}
      <span className={s.spacer} />
      <Menu
        label={<Icon icon={IconLayoutGrid} size={16} />}
        ariaLabel="Layout"
        title="Layout: how many tabs show at once, and what their charts follow"
        testId="layout-menu"
        variant="chip"
        small
        align="end"
        items={[
          { kind: 'group', label: 'Tabs in view', items: SHAPES.map((m) => ({ label: m.name, checked: m.shape === shape, radio: true, testId: `layout-${m.shape}`, onSelect: () => onShape(m.shape) })) },
          {
            kind: 'group',
            label: 'Sync',
            items: [
              { label: 'Crosshair', checked: sync.crosshair, keepOpen: true, testId: 'layout-sync-crosshair', onSelect: () => onSync('crosshair', !sync.crosshair) },
              { label: 'Date range', checked: sync.range, keepOpen: true, testId: 'layout-sync-range', onSelect: () => onSync('range', !sync.range) },
            ],
          },
          {
            kind: 'group',
            label: 'Saved layouts',
            items: [
              ...layouts.map((name, i) => ({ label: name, testId: `layout-open-${i}`, onSelect: () => onOpenLayout(name) })),
              { label: 'Save layout…', disabled: !canSaveLayout, testId: 'layout-save', onSelect: onSaveLayout },
              ...(layouts.length > 0
                ? [{ kind: 'submenu' as const, label: 'Delete a layout', testId: 'layout-delete', items: layouts.map((name, i) => ({ label: name, testId: `layout-delete-${i}`, onSelect: () => onDeleteLayout(name) })) }]
                : []),
            ],
          },
        ]}
      />
      <div ref={root} className={s.menuRoot}>
        <button
          type="button"
          className={s.menuButton}
          aria-label="All tabs"
          aria-expanded={menu}
          title="All tabs"
          data-testid="tab-menu-button"
          onClick={() => {
            setMenu((m) => !m);
            setText('');
          }}
        >
          <IconChevronDown size={16} aria-hidden="true" />
        </button>
        {menu ? (
          <div className={s.menu} data-testid="tab-menu">
            <input
              autoFocus
              className={s.menuSearch}
              aria-label="Search tabs"
              placeholder="Search tabs"
              value={text}
              spellCheck={false}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setMenu(false);
                if (e.key === 'Enter' && shown[0]) {
                  onSelect(shown[0].id);
                  setMenu(false);
                }
              }}
            />
            {shown.length === 0 ? <div className={s.menuNone}>No tab matches.</div> : null}
            {shown.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`${s.menuItem} ${t.id === activeId ? s.active : ''}`}
                onClick={() => {
                  onSelect(t.id);
                  setMenu(false);
                }}
              >
                {labelOf(t)}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
