import type { KeyStatus } from '@improvedbroccoli/protocol';

/** Equal by content, for the plain values a status holds (strings, numbers, booleans, null and nested plain objects). */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * Whether a key change's result line, stored against the status that was current when the outcome came, still applies to the status
 * now shown. Compared by content, not identity: the service broadcasts a new status object just before most outcomes return, and
 * rebroadcasts an identical one periodically, and neither should hide a failure. A status that really changed hides it.
 */
export function resultStillApplies(resultFor: KeyStatus | null, current: KeyStatus | null): boolean {
  if (resultFor === null || current === null) return resultFor === current;
  return sameValue(resultFor, current);
}
