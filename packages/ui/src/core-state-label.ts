import type { CoreState } from '@improvedbroccoli/protocol';

/** How loudly the page shows a state: `ok` is calm, `wait` is in progress, `bad` needs the owner's attention. */
export type Tone = 'ok' | 'wait' | 'bad';

export interface Label {
  text: string;
  tone: Tone;
}

/** The core's state in plain words. `null` is "not known yet" (main hasn't answered). */
export function coreStateLabel(state: CoreState | null): Label {
  switch (state) {
    case null:
      return { text: 'Asking the core how it is', tone: 'wait' };
    case 'starting':
      return { text: 'Starting', tone: 'wait' };
    case 'ready':
      return { text: 'Ready', tone: 'ok' };
    case 'restarting':
      return { text: 'Restarting after a crash', tone: 'wait' };
    case 'gave-up':
      return { text: 'Stopped after repeated crashes; it will not restart', tone: 'bad' };
    case 'stopping':
      return { text: 'Stopping', tone: 'wait' };
    default:
      // A state this page doesn't know (main and page out of step): say so rather than guess.
      return { text: 'Unknown state', tone: 'bad' };
  }
}
