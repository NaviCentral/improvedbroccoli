import { useEffect, useRef, useState } from 'react';
import { appSettings } from '../app-settings';
import { readBridge, sendAlert } from '../bridge';
import { feedSnapshot, subscribeChannel } from '../channel';
import { usableKillSwitch } from '../kill-switch-model';
import { sharedAccountClient } from '../shell/shared-account';
import { stakeOf, subscribeTabs } from '../shell/tab-registry';
import { alertsLabel } from './alerts-model';
import styles from './AlertsButton.module.css';
import { markAlertsRead, startAlerts, useAlerts } from './alerts-store';

/** The alert-sounds setting; true while it is absent (the settings not loaded, or a core that doesn't send it yet). */
function soundsOn(): boolean {
  return (appSettings.getSnapshot().settings as { alertSounds?: boolean }).alertSounds !== false;
}

const win = window as unknown as { improvedbroccoli?: unknown };

const clock = (ms: number): string => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
};

/**
 * "alerts N" in the toolbar (N: raised since the history was last opened) and the history behind it, the last 100, newest first. Mounted
 * once by the toolbar: it also starts the page's alert sources (the shared account view, the feed, the kill switch and the tab registry).
 */
export function AlertsButton() {
  const { history, unread } = useAlerts();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    appSettings.ensureLoaded();
    return startAlerts({
      account: sharedAccountClient,
      feed: { get: feedSnapshot, subscribe: subscribeChannel },
      killSwitch: usableKillSwitch(readBridge(win)?.killSwitch),
      subscribeTabs,
      stakeOf,
      soundsOn,
      interrupt: () => sendAlert(win, 'interrupt'),
    });
  }, []);

  // While the history is open, what arrives is read; a click outside closes it.
  useEffect(() => {
    if (open && unread > 0) markAlertsRead();
  }, [open, unread]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: MouseEvent): void => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  return (
    <div className={styles.root} ref={root}>
      <button type="button" className={`${styles.button} ${unread > 0 ? styles.unread : ''}`} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(!open)}>
        {alertsLabel(unread)}
      </button>
      {open ? (
        <div className={styles.panel} role="region" aria-label="Alert history">
          {history.length === 0 ? (
            <div className={styles.empty}>No alerts yet.</div>
          ) : (
            <ol className={styles.list}>
              {history.map((a) => (
                <li key={a.id} className={styles.row}>
                  <span className={styles.time}>{clock(a.atMs)}</span>
                  <span className={a.interrupt ? styles.interrupt : undefined}>{a.interrupt ? '!' : '●'}</span>
                  <span>{a.text}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : null}
    </div>
  );
}
