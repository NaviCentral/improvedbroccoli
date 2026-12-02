/**
 * The read key the core holds for its signed REST reads of the account (orders, fills; decision 53: the app places no orders, so the core
 * holds no trading key).
 *
 * Main sends `{ type: 'keys', read, ... }` when the core is ready and again whenever the key changes or is removed. The live feed takes the
 * read key on its own path (`live.setReadKey`); this holder takes it for the order client's reads. Only `read` is looked at: every other
 * field of the message is ignored. Each `set` replaces the key, and `null` clears it.
 *
 * Memory only: the key lives in one closure's worth of state here, is never logged, never written and never handed on except as a signer
 * (`Signer` keeps the private key inside its own closure and offers only `kind` and `sign`). The message is not kept either. A key that is
 * malformed or cannot be loaded is dropped, and a fixed phrase says so: never the key, its ID or the error's text. The shape check and the
 * signing probe are `loadReadKey`'s (`read-signer.ts`).
 */
import type { Environment } from '@improvedbroccoli/protocol';
import { loadReadKey, type ReadKey } from './read-signer';

/** A key as the order client signs its reads with it: the same shape as the read key's (`ReadKey`). */
export interface ReadKeyHandle {
  signer: ReadKey['signer'];
  keyId: string;
}

/** Fixed phrases for a read key this holder could not take. (The live feed logs its own, `READ_KEY_PROBLEM_TEXT`, for the same key.) */
export const ACCOUNT_READ_KEY_PROBLEM_TEXT: { malformed: string; unusable: string } = {
  malformed: 'the read key from main has the wrong shape; order reads have no read key',
  unusable: 'the read key from main cannot be loaded; order reads have no read key',
};

export interface AccountKeys {
  /** The `keys` message's read key. Never throws; a key that is malformed or unusable is dropped, with a fixed phrase logged. The other fields are ignored. */
  set(msg: { read: unknown }): void;
  /** For REST reads (orders, fills): the read key as a signer, or undefined. */
  read(): ReadKeyHandle | undefined;
}

export function createAccountKeys(o: { environment: Environment; log: (line: string) => void }): AccountKeys {
  // A failing logger must not stop a key from being taken or dropped.
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // the line is only a note
    }
  };
  let readKey: ReadKeyHandle | undefined;

  return {
    set(msg) {
      let next: ReadKeyHandle | undefined;
      try {
        // Read as a plain field once: a message that throws when read (a Proxy with a throwing trap) drops the key.
        const result = loadReadKey(msg.read);
        if (!result.ok) {
          log(ACCOUNT_READ_KEY_PROBLEM_TEXT[result.problem]);
        } else if (result.key !== null) {
          next = { signer: result.key.signer, keyId: result.key.keyId };
        }
      } catch {
        next = undefined;
        log('the keys message could not be read; the core holds no keys');
      }
      readKey = next;
    },
    read: () => readKey,
  };
}
