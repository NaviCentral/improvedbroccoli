/**
 * The core's state as main sees it (docs/desktop.md, "Core supervision"): one place that says when it changed, so main sends the page
 * each change once. `stopping` is final: once a shutdown has begun, nothing else (a late `ready`, an exit) changes it.
 */
import type { CoreState } from '@improvedbroccoli/protocol';

export class CoreStateTracker {
  private current: CoreState = 'starting';

  constructor(private readonly onChange: (state: CoreState) => void) {}

  get state(): CoreState {
    return this.current;
  }

  /** Moves to `next`; says so (once) only if that is a change. Returns whether it changed. */
  set(next: CoreState): boolean {
    if (this.current === 'stopping' || next === this.current) return false;
    this.current = next;
    this.onChange(next);
    return true;
  }
}
