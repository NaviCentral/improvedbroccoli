/**
 * A quit the owner started (docs/desktop.md, "Shutting down"): before the core is told to stop, main asks the page to flush what it holds now (today nothing, so it answers at once), and waits for
 * the page's answer, for at most `capMs`. The wait is only for a page that is alive: a page that cannot answer (crashed, not
 * loaded) costs the cap and no more, and a quit is never held up beyond it.
 */
export interface FlushGate {
  /** Asks the page to save (sends the request). */
  ask: () => void;
  /** Calls `answered` when the page says it has saved; returns the way to stop listening. */
  onAnswer: (answered: () => void) => () => void;
  capMs: number;
}

export function waitForFlush(gate: FlushGate): Promise<'answered' | 'timeout'> {
  return new Promise((resolve) => {
    let settled = false;
    let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: 'answered' | 'timeout') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stop?.();
      resolve(result);
    };
    stop = gate.onAnswer(() => finish('answered'));
    timer = setTimeout(() => finish('timeout'), gate.capMs);
    try {
      gate.ask();
    } catch {
      finish('timeout'); // the window is gone: nothing to wait for
    }
  });
}
