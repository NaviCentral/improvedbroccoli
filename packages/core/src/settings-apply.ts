/**
 * How the owner's saved settings reach the recorder, as two small pieces that can be tested without a running core.
 *
 * The recorder's daily clean-up DELETES recordings, so it must never run on numbers the owner did not choose: it waits until it has
 * been given the saved settings (`Recorder`'s `retentionUntilConfigured`), and these pieces make sure it is given them when they can
 * be read, and not given what the file lost.
 */
import { DEFAULT_SETTINGS, type AppSettings } from '@improvedbroccoli/protocol';
import type { RetentionPolicy } from './storage/recorder-store';
import type { SettingsSnapshot } from './settings-store';

export interface RecorderSettings {
  snapshotEveryMs: number;
  retention: RetentionPolicy;
}

/**
 * What the recorder is told for these settings, or undefined for none. Settings that the file lost (`started-empty`: it was damaged
 * and no backup could be read) are the defaults and not the owner's choice; settings restored from a backup (`restored-from-backup`)
 * are the version before the owner's last save, which may keep less than the last one did. Neither is applied: the clean-up, which
 * deletes recordings, keeps waiting until the owner saves settings (improvedbroccoli's settings dialog, when it's built, is to offer "Keep
 * these settings"; until then the clean-up stays held, which is the safe way round).
 */
export function recorderSettings(settings: AppSettings, notice?: SettingsSnapshot['notice']): RecorderSettings | undefined {
  if (notice !== undefined) return undefined;
  return {
    snapshotEveryMs: settings.snapshotIntervalSec * 1000,
    retention: { tradesDays: settings.tradesDays, snapshotFullDays: settings.snapshotFullDays, snapshotThinDays: settings.snapshotThinDays },
  };
}

/** The pause before the next try after `failures` failed ones: 1 s, 2 s, 4 s ... up to 30 s. */
export const retryDelayMs = (failures: number): number => Math.min(30_000, 1000 * 2 ** failures);

/**
 * Reads the settings and hands them to `apply`, asking again until a read works (the file may be in use for a while: a scanner, a
 * backup). Stops after the first success or when `stop()` is called. A failing `apply` is not asked again (the read worked).
 */
export function readUntilRead(get: () => Promise<SettingsSnapshot>, apply: (snapshot: SettingsSnapshot) => void, delay: (failures: number) => number = retryDelayMs): { stop(): void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (failures: number): void => {
    get().then(
      (snapshot) => {
        if (stopped) return;
        try {
          apply(snapshot);
        } catch {
          /* the settings were read; a failing apply is the caller's to report */
        }
      },
      () => {
        if (stopped) return;
        timer = setTimeout(() => attempt(failures + 1), delay(failures));
        timer.unref?.();
      },
    );
  };
  attempt(0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** The five settings the event views price and size with. */
export type ValueSettings = Pick<AppSettings, 'bankroll' | 'kellyFraction' | 'spreadThreshold' | 'referenceSize' | 'interestRate'>;

/** Just the value settings out of a whole set. */
export function valueSettings(settings: AppSettings): ValueSettings {
  return { bankroll: settings.bankroll, kellyFraction: settings.kellyFraction, spreadThreshold: settings.spreadThreshold, referenceSize: settings.referenceSize, interestRate: settings.interestRate };
}

/**
 * Where the event views get the value settings from. It starts with the defaults (what a first start has, and what is right until the
 * file has been read), is given every settings set the core loads or saves, and tells its listeners only when one of the five numbers
 * really changed, so a save of an unrelated setting does not make every open event view price again.
 *
 * It also says whether the file has been read yet (`isRead`): until the first `apply`, the numbers are the defaults and not
 * the owner's, so the event views withhold the figures that depend on them. The first `apply` therefore always tells the listeners, even
 * when the numbers equal the defaults, because the read state changed.
 *
 * Unlike the recorder's numbers these are applied whatever the notice says: nothing is deleted on them, and the settings dialog shows the
 * same set (lost or restored from a backup), so the grid should agree with what the dialog shows.
 */
export class ValueSettingsHolder {
  private value: ValueSettings = valueSettings(DEFAULT_SETTINGS);
  private readonly listeners = new Set<(settings: ValueSettings) => void>();
  private read = false;

  /** The settings now in force (a copy: callers cannot change what the others see). */
  current(): ValueSettings {
    return { ...this.value };
  }

  /** Whether a settings set has been given yet: false until the first `apply`. */
  isRead(): boolean {
    return this.read;
  }

  /**
   * Takes the value settings of `settings`; returns whether anything changed (the listeners were told then): one of the five numbers,
   * or, for the first set given, that the settings are now read.
   */
  apply(settings: AppSettings): boolean {
    const next = valueSettings(settings);
    const same = (Object.keys(next) as (keyof ValueSettings)[]).every((k) => next[k] === this.value[k]);
    const firstRead = !this.read;
    this.read = true;
    if (same && !firstRead) return false;
    this.value = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(this.current());
      } catch {
        /* one view's failure must not stop the others from hearing of the change */
      }
    }
    return true;
  }

  /** Calls `listener` after every change (not for the current value); returns the function that stops it. */
  onChange(listener: (settings: ValueSettings) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
}
