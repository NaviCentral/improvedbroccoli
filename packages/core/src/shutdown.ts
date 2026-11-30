/**
 * The core's side of a clean shutdown (docs/desktop.md, "Shutting down"): stop taking work, stop the background
 * work (aborting any that is running), and close the storage worker so the WAL is checkpointed. Each step is attempted whatever the others do,
 * the whole is bounded in time, and it can be asked for any number of times: every caller gets the same answer.
 */
export interface ShutdownParts {
  /** Stops taking work: cancels requests in flight and ignores later ones. */
  stopChannel(): void;
  /** Stops the background work (such as a scheduled sync) and aborts any that is running. */
  stopScheduler(): void;
  /** Closes the storage worker cleanly (a no-op if there is none). */
  stopStorage(): Promise<void>;
  /** How long to wait for storage before giving up on it. Default 4000 ms (main waits 7 s in all for the owner's quit, 1.5 s for a session end). */
  timeoutMs?: number;
}

export function createShutdown(parts: ShutdownParts): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () =>
    (done ??= (async () => {
      for (const step of [parts.stopChannel, parts.stopScheduler]) {
        try {
          step();
        } catch {
          /* the others must still run */
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, parts.timeoutMs ?? 4000);
      });
      try {
        await Promise.race([parts.stopStorage().catch(() => undefined), gaveUp]);
      } catch {
        /* a synchronous failure from stopStorage */
      } finally {
        clearTimeout(timer);
      }
    })());
}
