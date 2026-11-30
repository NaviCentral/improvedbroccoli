/**
 * The status stream: what the status bar shows, pushed to the pages that asked, at most once a second and only when it has
 * changed. It holds no state of its own: it asks `read` for the status now and compares it with what each page was last sent.
 */
import type { CoreToUi, RecordingStatus, SyncStatus } from '@improvedbroccoli/protocol';

export interface StatusHubOptions {
  /** The status now. */
  read: () => { sync: SyncStatus; recording: RecordingStatus };
  /** How often to look (ms). Default 1000. */
  intervalMs?: number;
}

type StatusMessage = Extract<CoreToUi, { type: 'status' }>;

interface Sub {
  push: (message: CoreToUi) => void;
  last: string | undefined;
}

export class StatusHub {
  private readonly subs = new Map<number, Sub>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Pushes that failed (a closed port), for the diagnostics. */
  pushFailures = 0;

  constructor(private readonly o: StatusHubOptions) {}

  /** Starts pushing the status to `push`, the first at once. Returns the way to stop. */
  subscribe(id: number, push: (message: CoreToUi) => void): () => void {
    const sub: Sub = { push, last: undefined };
    this.subs.set(id, sub);
    this.send(id, sub);
    this.timer ??= setInterval(() => this.tick(), this.o.intervalMs ?? 1000);
    this.timer.unref?.();
    return () => {
      if (this.subs.get(id) !== sub) return;
      this.subs.delete(id);
      if (this.subs.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  }

  /** Ends every subscription and the timer (the core is stopping). */
  stop(): void {
    this.subs.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    for (const [id, sub] of this.subs) this.send(id, sub);
  }

  private send(id: number, sub: Sub): void {
    let status: ReturnType<StatusHubOptions['read']>;
    try {
      status = this.o.read();
    } catch {
      return; // the sources are not ready; the next look tries again
    }
    const text = JSON.stringify(status);
    if (text === sub.last) return;
    sub.last = text;
    const message: StatusMessage = { type: 'status', id, sync: status.sync, recording: status.recording };
    try {
      sub.push(message);
    } catch {
      this.pushFailures += 1;
    }
  }
}
