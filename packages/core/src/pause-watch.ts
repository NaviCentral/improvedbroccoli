/**
 * The pause marker's source (KaDesk's D43 point 5; GUARDED: the gateway's status reads pass through it): which pause Kalshi is in,
 * told to main whenever it changes. The whole exchange's two flags only; the gateway judges the shards per order, so a pause of one shard alone
 * shows nothing here. Statuses come from this watch's own read every 60 seconds and from every read the gateway makes at an order.
 *
 * - **Every read takes a sequence first** (`begin`), and its answer is handed in with it (`observe`): an answer older than one already applied
 *   is ignored, so a slow read can't overwrite a newer one.
 * - **A failed read** (undefined, or a status that isn't an object) doesn't erase a pause already known: `unknown` is told only once
 *   `FAILS_TO_UNKNOWN` reads in a row have failed, or at once when nothing is known yet (amending KaDesk's D43 point 5, under the owner's approval of step
 *   9's decisions as recommended).
 * - **What was told is remembered only once the tell returns,** so a tell that throws is tried again at the next answer.
 * - Logs are fixed phrases, and the failed reads are said only when the status goes from known to unknown. Never throws.
 */
import type { PauseStatus } from '@improvedbroccoli/protocol';
import type { ExchangeStatus } from './kalshi/client';

export const PAUSE_READ_EVERY_MS = 60_000;
/** A known pause is kept through this many failed reads less one; this many in a row make it unknown. */
export const FAILS_TO_UNKNOWN = 3;

export interface PauseWatch {
  /** The start of a status read anywhere (the gateway's at each order, or this watch's own): its sequence, to hand in with its answer. */
  begin(): number;
  /** A read's answer, with the sequence `begin` gave it: undefined for a read that failed. Tells the listener when the pause changes. Never throws. */
  observe(status: ExchangeStatus | undefined, seq: number): void;
  /** Reads at once, then every `everyMs`; one read at a time (a tick while a read is out is skipped). Idempotent. */
  start(): void;
  /** No more reads or tells. Idempotent. */
  stop(): void;
}

export interface PauseWatchOptions {
  read: () => Promise<ExchangeStatus>;
  tell: (status: PauseStatus) => void;
  everyMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  log?: (line: string) => void;
}

/** The pause a status means. Anything that is not exactly `true` counts as paused; a missing or malformed status is unknown. */
function pauseOf(status: unknown): PauseStatus {
  if (typeof status !== 'object' || status === null) return 'unknown';
  const s = status as { exchangeActive?: unknown; tradingActive?: unknown };
  if (s.exchangeActive !== true) return 'exchange';
  if (s.tradingActive !== true) return 'trading';
  return 'none';
}

export function createPauseWatch(o: PauseWatchOptions): PauseWatch {
  const everyMs = o.everyMs ?? PAUSE_READ_EVERY_MS;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  const log = (line: string): void => {
    try {
      o.log?.(line);
    } catch {
      // a failing log harms nothing
    }
  };

  let running = false;
  let stopped = false;
  let timer: unknown;
  let hasTimer = false;
  let reading = false;
  /** Changes at every start and stop, so the watch's own read that answers after a stop (or across a restart) is ignored. */
  let generation = 0;
  /** The next read's sequence, and the latest one whose answer was applied. */
  let nextSeq = 0;
  let appliedSeq = -1;
  /** Failed reads in a row since the last good one. */
  let failStreak = 0;
  /** What the listener was last told (once the tell returned); undefined before the first. */
  let told: PauseStatus | undefined;

  function tellIfNew(next: PauseStatus): void {
    if (next === told) return;
    try {
      o.tell(next);
    } catch {
      log('pause watch: the listener failed');
      return; // not remembered: the next answer tells it again
    }
    if (next === 'unknown' && told !== undefined && told !== 'unknown') log("pause watch: Kalshi's status can't be read; the marker shows nothing");
    told = next;
  }

  function observe(status: ExchangeStatus | undefined, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= appliedSeq) return; // an answer older than one already applied
    appliedSeq = seq;
    const next = pauseOf(status);
    if (next === 'unknown') {
      failStreak += 1;
      // A pause already known stands through a failed read or two: a pause is when Kalshi's reads are likeliest to fail.
      if (told !== undefined && told !== 'unknown' && failStreak < FAILS_TO_UNKNOWN) return;
    } else {
      failStreak = 0;
    }
    tellIfNew(next);
  }

  function schedule(): void {
    timer = setTimer(tick, everyMs);
    hasTimer = true;
  }

  function tick(): void {
    hasTimer = false;
    if (!running) return;
    schedule();
    void readOnce();
  }

  async function readOnce(): Promise<void> {
    if (reading) return;
    reading = true;
    const mine = generation;
    const seq = nextSeq++;
    let status: ExchangeStatus | undefined;
    try {
      status = await o.read();
    } catch {
      status = undefined;
    }
    if (generation === mine) {
      reading = false;
      observe(status, seq);
    }
  }

  return {
    begin() {
      return nextSeq++;
    },
    observe(status, seq) {
      // Statuses from the gateway count before start; after stop nothing is told.
      if (stopped) return;
      try {
        observe(status, seq);
      } catch {
        log('pause watch: a status could not be taken');
      }
    },
    start() {
      if (running) return;
      running = true;
      stopped = false;
      generation += 1;
      reading = false;
      schedule();
      void readOnce();
    },
    stop() {
      stopped = true;
      running = false;
      generation += 1;
      reading = false;
      if (hasTimer) {
        try {
          clearTimer(timer);
        } catch {
          // a failing clear harms nothing
        }
        hasTimer = false;
      }
    },
  };
}
