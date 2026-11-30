/**
 * Reads something now and again every `everyMs` while `enabled` (the tab is shown), one read at a time: the next is timed from the end
 * of the last, so a slow read is never queued behind. A new `key` (a ticker) starts again with nothing held. What was last read stays
 * held while a read fails (`failed` says so) and while the tab is hidden.
 */
import { useEffect, useRef, useState } from 'react';
import type { Pending } from '../data';

export interface Polled<T> {
  value: T | undefined;
  failed: boolean;
}

export function usePerpPoll<T>(key: string, read: () => Pending<T>, everyMs: number, enabled: boolean): Polled<T> {
  const [state, setState] = useState<{ key: string } & Polled<T>>({ key, value: undefined, failed: false });
  const readNow = useRef(read);
  readNow.current = read;
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Pending<T> | undefined;
    const run = () => {
      pending = readNow.current();
      pending.promise.then(
        (value) => {
          if (stale) return;
          setState({ key, value, failed: false });
          timer = setTimeout(run, everyMs);
        },
        () => {
          if (stale) return;
          setState((s) => (s.key === key ? { ...s, failed: true } : { key, value: undefined, failed: true }));
          timer = setTimeout(run, everyMs);
        },
      );
    };
    run();
    return () => {
      stale = true;
      clearTimeout(timer);
      pending?.cancel();
    };
  }, [key, everyMs, enabled]);
  return state.key === key ? state : { value: undefined, failed: false };
}
