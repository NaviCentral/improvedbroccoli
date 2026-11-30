import { IconHistory, IconX } from '@tabler/icons-react';
import type { FavoriteStatus, WorkspaceEventRef } from '@improvedbroccoli/protocol';
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Button } from '../controls/Button';
import { StatusWord } from '../theme/semantic';
import { FAVORITE_STATUS_WORDS } from '../favorites/event-status';
import styles from './HistoryButton.module.css';

/** The history keeps 20 events; the list looks up no more than this many. */
const LOOK_AT_MOST = 20;
/** How many lookups run at once. */
const LOOK_PARALLEL = 3;

export interface HistoryButtonProps {
  /** The events opened, newest first. */
  entries: readonly WorkspaceEventRef[];
  /** Looks up an event's status from the local catalog when the list opens (null: can't tell now). */
  look: (eventTicker: string) => Promise<{ status: FavoriteStatus; title: string } | null>;
  /** Opens the event as a search pick would; `override` true for a Ctrl+click or a middle-click (the opposite of the replace/new mode). */
  onOpen: (eventTicker: string, override: boolean) => void;
  onForget: (eventTicker: string) => void;
  onClear: () => void;
  disabled?: boolean;
}

/**
 * The clock button left of the toolbar's search field and the list it opens (Kenning's decision 58): the events opened, newest first, each with its
 * status from the local catalog, looked up when the list opens. A click opens the event as a search pick does; Ctrl+click or a middle-click
 * does the opposite of the mode.
 */
export function HistoryButton({ entries, look, onOpen, onForget, onClear, disabled }: HistoryButtonProps) {
  const [open, setOpen] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, FavoriteStatus>>({});
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // The lookups read the current entries and `look` when the list opens, and are not restarted while it stays open.
  const latest = useRef({ entries, look });
  latest.current = { entries, look };

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setStatuses({});
    const queue = latest.current.entries.slice(0, LOOK_AT_MOST).map((e) => e.eventTicker);
    const run = async (): Promise<void> => {
      for (let ticker = queue.shift(); alive && ticker !== undefined; ticker = queue.shift()) {
        let found: { status: FavoriteStatus } | null = null;
        try {
          found = await latest.current.look(ticker);
        } catch {
          found = null;
        }
        const still = ticker;
        if (!alive || !found || !latest.current.entries.some((e) => e.eventTicker === still)) continue;
        const status = found.status;
        setStatuses((prev) => ({ ...prev, [still]: status }));
      }
    };
    for (let i = 0; i < LOOK_PARALLEL; i += 1) void run();
    return () => {
      alive = false;
    };
  }, [open]);

  // A click outside closes the list.
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: globalThis.MouseEvent): void => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation();
    setOpen(false);
    button.current?.focus();
  };

  const pick = (ticker: string, override: boolean): void => {
    setOpen(false);
    button.current?.focus();
    onOpen(ticker, override);
  };
  const aux = (e: MouseEvent<HTMLButtonElement>, ticker: string): void => {
    if (e.button !== 1) return;
    e.preventDefault();
    pick(ticker, true);
  };

  return (
    <div className={styles.root} ref={root} onKeyDown={onKeyDown}>
      <Button
        ref={button}
        variant="icon"
        aria-label="Search history"
        title="Search history"
        data-testid="history-button"
        aria-expanded={open}
        aria-haspopup="true"
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <IconHistory size={16} aria-hidden="true" />
      </Button>
      {open ? (
        <div className={styles.panel} role="region" aria-label="Search history" data-testid="history-panel">
          {entries.length === 0 ? (
            <div className={styles.empty}>No events opened yet.</div>
          ) : (
            <>
              <ol className={styles.list}>
                {entries.map((entry) => {
                  const ticker = entry.eventTicker;
                  const status = statuses[ticker];
                  return (
                    <li key={ticker} className={styles.row} data-testid={`history-row-${ticker}`}>
                      <button
                        type="button"
                        className={styles.open}
                        data-testid={`history-open-${ticker}`}
                        onClick={(e) => pick(ticker, e.ctrlKey)}
                        onMouseDown={(e) => {
                          if (e.button === 1) e.preventDefault();
                        }}
                        onAuxClick={(e) => aux(e, ticker)}
                      >
                        <span className={styles.title}>{entry.title === '' ? ticker : entry.title}</span>
                        {entry.title === '' ? null : <span className={styles.ticker}>{ticker}</span>}
                        <span className={styles.status} data-testid={`history-status-${ticker}`}>
                          {status ? <StatusWord word={FAVORITE_STATUS_WORDS[status]} /> : ''}
                        </span>
                      </button>
                      <Button
                        variant="icon"
                        small
                        aria-label={`Remove ${ticker} from the history`}
                        title="Remove from the history"
                        data-testid={`history-forget-${ticker}`}
                        onClick={() => onForget(ticker)}
                      >
                        <IconX size={14} aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ol>
              <div className={styles.footer}>
                <Button variant="chip" data-testid="history-clear" onClick={onClear}>
                  Clear history
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
