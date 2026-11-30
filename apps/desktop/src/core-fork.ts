/**
 * Starts one core process and gets it ready, so a spawned core is never lost (docs/desktop.md, "Core supervision"): if anything after
 * the spawn throws, the new child is killed before the error goes on, because the supervisor never received it and would start a
 * second core beside it.
 */
import type { MainToCore } from '@improvedbroccoli/protocol';
import type { ChildLike } from './core-supervisor';

export interface CoreForkDeps<C extends ChildLike> {
  /** Spawns the process. A throw here means there is no process, so there is nothing to kill. */
  spawn: () => C;
  /** Posted to the child first, always. */
  init: Extract<MainToCore, { type: 'init' }>;
  /** Hands the child its data port. */
  attach: (child: C) => void;
  /** Says the core is starting. */
  started: () => void;
}

/** Spawns the core, then posts `init`, attaches the data port and reports the start, in that order. Returns the child. */
export function forkCore<C extends ChildLike>(deps: CoreForkDeps<C>): C {
  const child = deps.spawn();
  try {
    child.postMessage(deps.init);
    deps.attach(child);
    deps.started();
  } catch (err) {
    try {
      child.kill();
    } catch {
      // The original error is the one that matters; a failed kill adds nothing to it.
    }
    throw err;
  }
  return child;
}
