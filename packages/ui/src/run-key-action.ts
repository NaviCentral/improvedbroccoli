import type { KeysOutcome, KeyStatus } from '@improvedbroccoli/protocol';
import { outcomeResult, type KeyResult, type SuccessText } from './key-panel-text';

/** What the panel does as a key action starts, answers and settles. */
export interface KeyActionHooks {
  /** Called first: the panel goes busy and clears its progress and the previous result. */
  begin(): void;
  /** A successful outcome's new status. */
  onStatus(status: KeyStatus): void;
  /** A successful outcome: the panel clears what was typed. */
  onSucceeded(): void;
  setResult(result: KeyResult): void;
  /** Called last, always: the panel is free again and its progress is cleared. */
  end(): void;
}

/**
 * Runs one key action (`keys.bootstrap(...)` or `keys.remove()`) and always settles the panel: `end` runs whether `action` throws
 * synchronously (a missing bridge function), rejects, answers badly, or a hook throws. Never rejects.
 */
export function runKeyAction(action: () => Promise<KeysOutcome>, successText: SuccessText, hooks: KeyActionHooks): Promise<void> {
  try {
    hooks.begin();
  } catch {
    // The panel still gets settled below.
  }
  return Promise.resolve()
    .then(action)
    .then((o) => {
      if (o && o.ok) {
        hooks.onStatus(o.status);
        hooks.onSucceeded();
      }
      hooks.setResult(outcomeResult(o, successText));
    })
    .catch(() => {
      hooks.setResult({ text: 'Main did not answer.', failed: true });
    })
    .finally(() => {
      hooks.end();
    })
    .catch(() => undefined);
}
