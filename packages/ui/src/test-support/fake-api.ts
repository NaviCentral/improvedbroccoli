/**
 * The primitives a UI store's fake API is built from (today the followed series' store has one): a log of the calls, one failure to throw on
 * the next answer, and a gate to hold an answer back. A fake keeps its own state and its own replies; only these are common, for the next store to use.
 */
export interface FakeApiKit {
  /** The calls the fake answered, in order. */
  calls: string[];
  /** The next answer that checks for a failure throws this error, once. */
  failNext: (e: Error) => void;
  /** Throws the pending failure (and clears it), if there is one. */
  throwIfFailing: () => void;
}

export function fakeApiKit(): FakeApiKit {
  const calls: string[] = [];
  let failure: Error | undefined;
  return {
    calls,
    failNext: (e) => void (failure = e),
    throwIfFailing: () => {
      if (!failure) return;
      const e = failure;
      failure = undefined;
      throw e;
    },
  };
}

/** A promise held back until `open()` is called. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}
