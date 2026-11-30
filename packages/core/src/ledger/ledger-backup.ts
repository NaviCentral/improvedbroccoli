/**
 * The ledger's daily backup schedule (step 6c; docs/ledger.md; KaDesk's decision 21 point 4): a check a while after start and then every hour,
 * each asking the ledger's worker for the daily backup. The store makes one only when no daily backup was made in the 24 hours before
 * (it decides from the backups' names; ledger-store.ts), and keeps the newest 3 (and any older one holding a row the ledger lacks). So a
 * backup is made about once a day while improvedbroccoli runs,
 * and soon after a start when the last one is more than a day old.
 *
 * A check while the ledger isn't ready does nothing and says nothing (the ledger's own lines say why); the next hour tries again. A
 * backup that fails says so in one fixed line and is tried again the next hour. A backup made while an older one is kept because the
 * ledger may lack some of its rows (KaDesk's decision 24 point 1) says so in its own line, at each one made, until the ledger holds them or the
 * owner deals with the older ones by hand. One check at a time. After `stop` nothing more is asked
 * (until `start` again), and a check already in flight finishes in the worker but says nothing. The lines are fixed phrases: no path,
 * file name or error text.
 */
import type { DailyBackupResult } from './types';

/** The part of the ledger service the schedule uses. */
export type BackupLedger = {
  backUpDaily(nowMs: number): Promise<DailyBackupResult>;
  isReady(): boolean;
};

export interface LedgerBackupsOptions {
  ledger: BackupLedger;
  log: (line: string) => void;
  now?: () => number;
  /** Hourly. */
  everyMs?: number;
  /** After start: after the account records' first read (1 minute) and the year-end check (a minute and a half). */
  firstDelayMs?: number;
}

export const DEFAULT_BACKUP_EVERY_MS = 3_600_000;
export const DEFAULT_BACKUP_FIRST_DELAY_MS = 120_000;

const NOT_READY = 'the ledger is not ready';
const MADE = 'ledger: the daily backup is made';
const MADE_KEPT = 'ledger: the daily backup is made; older backups were kept, since the ledger may lack some of their rows';
const FAILED = 'ledger: the daily backup could not be made; trying again next hour';

export class LedgerBackups {
  private readonly o: LedgerBackupsOptions;
  private readonly now: () => number;
  private readonly everyMs: number;
  private readonly firstDelayMs: number;
  private first: ReturnType<typeof setTimeout> | undefined;
  private every: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  /** Bumped by `stop()`: a check of an earlier generation says nothing more. */
  private generation = 0;
  /** Set by `stop()`, cleared by `start()`: no check is asked for meanwhile. */
  private stopped = false;

  constructor(o: LedgerBackupsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.everyMs = o.everyMs ?? DEFAULT_BACKUP_EVERY_MS;
    this.firstDelayMs = o.firstDelayMs ?? DEFAULT_BACKUP_FIRST_DELAY_MS;
  }

  start(): void {
    this.clearTimers();
    this.stopped = false;
    this.first = setTimeout(() => {
      this.first = undefined;
      if (this.stopped) return;
      // The hourly timer first, so a `stop()` from inside the check below clears it too.
      this.every = setInterval(() => void this.runNow(), this.everyMs);
      this.every.unref?.();
      void this.runNow();
    }, this.firstDelayMs);
    this.first.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.generation++;
  }

  /** Runs a check, or returns the one in flight; after `stop`, nothing. Never rejects. */
  runNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const p = this.check(this.generation).catch(() => undefined);
    const done = p.finally(() => {
      if (this.inFlight === done) this.inFlight = undefined;
    });
    this.inFlight = done;
    return done;
  }

  private clearTimers(): void {
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    this.first = undefined;
    this.every = undefined;
  }

  private say(gen: number, line: string): void {
    if (gen !== this.generation) return;
    try {
      this.o.log(line);
    } catch {
      /* a failing log never ends a check */
    }
  }

  private async check(gen: number): Promise<void> {
    let nowMs: number;
    try {
      if (!this.o.ledger.isReady()) return;
      nowMs = this.now();
    } catch {
      return;
    }
    let result: DailyBackupResult;
    try {
      result = await this.o.ledger.backUpDaily(nowMs);
    } catch (e) {
      // A guard: the service refuses this way only when not ready, and `isReady()` was true just above. A worker that goes away
      // during the backup rejects otherwise ('the ledger is unavailable'), which is a backup not made, and says so.
      if (e instanceof Error && e.message === NOT_READY) return;
      this.say(gen, FAILED);
      return;
    }
    if (result === 'made') this.say(gen, MADE);
    else if (result === 'made-kept') this.say(gen, MADE_KEPT);
  }
}
