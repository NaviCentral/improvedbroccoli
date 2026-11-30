/**
 * A core must not outlive the main process that started it (docs/desktop.md, "Core supervision"). If Chromium ends main outright (it does, right after a
 * Windows session end) or main crashes, nothing else tells the core, and an orphan would keep a database file open and
 * keep running its background work. This checks every few seconds that the parent is still there, and ends the core if it is not.
 *
 * It cannot help a core that is frozen: that one can't run the check. (A real log off ends the whole session anyway.)
 */
export interface ParentWatchOptions {
  parentPid: number;
  /** Called once, when the parent is gone. */
  onGone: () => void;
  intervalMs?: number;
  /** Sends signal 0: throws if the process does not exist. Injectable for tests. */
  probe?: (pid: number) => void;
}

export function watchParent(opts: ParentWatchOptions): () => void {
  const probe = opts.probe ?? ((pid: number) => void process.kill(pid, 0));
  let gone = false;
  const timer = setInterval(() => {
    if (gone) return;
    try {
      probe(opts.parentPid);
    } catch (err) {
      // EPERM means it exists but isn't ours to signal; only "no such process" means gone.
      if ((err as { code?: string }).code === 'ESRCH') {
        gone = true;
        clearInterval(timer);
        opts.onGone();
      }
    }
  }, opts.intervalMs ?? 2000);
  timer.unref?.();
  return () => clearInterval(timer);
}
