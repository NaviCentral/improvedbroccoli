import type { RestCheckOutcome } from '@improvedbroccoli/protocol';

/**
 * Main's end of the re-arm's check that none of improvedbroccoli's orders rests (GUARDED: the kill switch; step 8b-ii, KaDesk's decisions 30 point 4, 32 point 3 and 33;
 * docs/stopping.md, "As built (step 8b-ii)"). The kill switch calls `check` after the owner's confirmation and before the resets; this module asks
 * the core (`rest-check`, with an ID of its own and the groups main holds) and waits for its `rest-check-result` with the same ID.
 *
 * - **`unchecked` whenever the core can't answer** (KaDesk's decision 32 point 3: the core is hung, dead, or can't reach Kalshi): a core that isn't ready,
 *   a send that throws, the caller's signal aborted (the kill switch bounds the wait with it: 30 s, and at its stop), the core gone before it
 *   answered (`onCoreGone`), or an answer that is neither `none` nor `rests`.
 * - **The answers are matched by ID.** IDs count up for main's whole run, so an answer from an earlier core, or one to a check already given up, is
 *   dropped. Each check is answered once.
 *
 * The messages come from another process: only a pending ID is believed, and only `none` and `rests` are read as such. Lines are fixed phrases.
 * Nothing here throws, and a throwing logger or send harms nothing.
 */
export interface RestCheckOptions {
  send: (msg: { type: 'rest-check'; id: number; groups: string[] }) => void;
  /** Whether a core is running and has said `ready`. */
  coreReady: () => boolean;
  log: (line: string) => void;
}

export interface RestCheck {
  /** Never rejects. `signal` ends the wait as `unchecked`. */
  check(groups: readonly string[], signal: AbortSignal): Promise<RestCheckOutcome>;
  onCoreMessage(msg: { type: 'rest-check-result'; id: unknown; outcome: unknown }): void;
  /** The core exited (or was killed): every check still waiting is `unchecked`. */
  onCoreGone(): void;
}

export function createRestCheck(o: RestCheckOptions): RestCheck {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a logger that throws harms nothing
    }
  };
  let nextId = 0;
  const pending = new Map<number, (outcome: RestCheckOutcome) => void>();

  const check = (groups: readonly string[], signal: AbortSignal): Promise<RestCheckOutcome> =>
    new Promise((resolve) => {
      let done = false;
      let id = 0;
      const finish = (outcome: RestCheckOutcome, line?: string): void => {
        if (done) return;
        done = true;
        if (id !== 0) pending.delete(id);
        if (line !== undefined) log(line);
        resolve(outcome);
      };
      try {
        if (signal.aborted) return finish('unchecked', 're-arm check: given up before it was asked');
        let ready = false;
        try {
          ready = o.coreReady() === true;
        } catch {
          ready = false;
        }
        if (!ready) return finish('unchecked', 're-arm check: the core is not ready');
        id = ++nextId;
        pending.set(id, (outcome) => finish(outcome));
        signal.addEventListener('abort', () => finish('unchecked', 're-arm check: the core did not answer in time'), { once: true });
        o.send({ type: 'rest-check', id, groups: [...groups] });
      } catch {
        finish('unchecked', 're-arm check: the core could not be asked');
      }
    });

  return {
    check,
    onCoreMessage(msg) {
      try {
        const id = msg.id;
        const settle = typeof id === 'number' ? pending.get(id) : undefined;
        if (settle === undefined) {
          log('re-arm check: an answer came for no check that is waiting; dropped');
          return;
        }
        const outcome = msg.outcome === 'none' || msg.outcome === 'rests' ? msg.outcome : 'unchecked';
        if (outcome === 'unchecked' && msg.outcome !== 'unchecked') log('re-arm check: an answer that could not be read counts as not checked');
        settle(outcome);
      } catch {
        log('re-arm check: an answer could not be handled');
      }
    },
    onCoreGone() {
      if (pending.size === 0) return;
      log('re-arm check: the core is gone; the check was not made');
      for (const settle of [...pending.values()]) settle('unchecked');
      pending.clear();
    },
  };
}
