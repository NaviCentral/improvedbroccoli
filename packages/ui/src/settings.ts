/**
 * UI settings shared by every section of the page.
 *
 * The display time zone is the computer's own zone: nothing sets it until the page phase's settings (it is not saved, and the
 * browser's storage is not used).
 */
import { useSyncExternalStore } from 'react';
import type { TimeZoneSetting } from './time-format';

let current: TimeZoneSetting = 'local'; // until the page phase's settings set it
const listeners = new Set<() => void>();

export function getTimeZone(): TimeZoneSetting {
  return current;
}

export function setTimeZone(value: TimeZoneSetting): void {
  if (value === current) return;
  current = value;
  for (const l of listeners) l();
}

export function subscribeTimeZone(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useTimeZone(): TimeZoneSetting {
  return useSyncExternalStore(subscribeTimeZone, getTimeZone);
}
