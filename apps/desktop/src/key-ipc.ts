/**
 * The logic of the key IPC handlers, the file picker's checks and the safety notice, with Electron's parts passed in, so
 * it is tested in Node (`electron-keys.ts` wires the real ones). Every handler checks its sender first and its argument
 * next; none returns a secret; and anything unexpected (a dialog on a destroyed window, `openExternal` rejecting) answers
 * a fixed phrase or nothing, never the error's own text, which may name a path.
 */
import { isPlausibleKeyId } from '@improvedbroccoli/kalshi-keys';
import type { KeysOutcome, KeyStatus, PerpsSubaccountOutcome } from '@improvedbroccoli/protocol';
import { KeyInputError, type KeyService } from './key-service';

/** A refusal, which answers both a key change and the perps subaccount's action. */
type Refusal = { ok: false; message: string };

export const MAX_KEY_FILE_BYTES = 16 * 1024;
/**
 * Kalshi's page with the "Verify location" section: the account's profile page since 2026-11-09, the API keys page before.
 * Carried over from the older project; not verified in improvedbroccoli yet.
 */
export const ATTESTATION_PAGE = 'https://kalshi.com/account/profile';

export const NOT_ALLOWED: Refusal = { ok: false, message: 'that request was not allowed' };
export const NOT_A_KEY_ID: Refusal = { ok: false, message: 'that does not look like a Kalshi key ID' };
export const SETUP_FAILED: Refusal = { ok: false, message: 'the key setup failed unexpectedly' };
export const REMOVE_FAILED: Refusal = { ok: false, message: 'the keys could not be removed' };
/**
 * The perps subaccount's action threw (decision 50): nothing says whether Kalshi made one. Kalshi lists no perps subaccounts, so there is
 * nothing to check; one made holds no cash (cash goes in only through the app, to the recorded number), so trying again is safe.
 */
export const SUBACCOUNT_FAILED: Refusal = {
  ok: false,
  message: 'making the perps subaccount failed unexpectedly; one may have been made on Kalshi, holding no cash: trying again is safe',
};

// ---- The handlers -----------------------------------------------------------------------------------

export interface KeyHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  service: Pick<KeyService, 'status' | 'bootstrap' | 'remove' | 'makePerpsSubaccount' | 'loaded'>;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** `shell.openExternal`. */
  openExternal: (url: string) => Promise<void>;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
}

/** Registers the five handlers behind `window.improvedbroccoli.keys`. */
export function registerKeyHandlers<E>({ handle, service, isTrusted, openExternal, log }: KeyHandlerDeps<E>): void {
  /** Registers a handler; an unexpected throw answers `fallback`, and only the channel is logged. */
  const guarded = <T>(channel: string, fallback: T, run: (e: E, ...args: unknown[]) => T | Promise<T>): void =>
    handle(channel, async (e, ...args) => {
      try {
        return await run(e, ...args);
      } catch {
        try {
          log?.(`${channel} failed unexpectedly`);
        } catch {
          // a logger that throws must not change the answer
        }
        return fallback;
      }
    });

  // Until the first read of the saved keys has finished, `status()` is only the empty default: answering it would show "No keys
  // on this computer" while keys may exist. `null` makes the page show KEY STATUS UNKNOWN; the broadcast after the first read
  // updates it (docs/desktop.md, "Keys").
  guarded<KeyStatus | null>('improvedbroccoli:keys:status', null, (e) => (isTrusted(e) && service.loaded ? service.status() : null));

  guarded<KeysOutcome>('improvedbroccoli:keys:bootstrap', SETUP_FAILED, async (e, keyId) => {
    if (!isTrusted(e)) return NOT_ALLOWED;
    if (typeof keyId !== 'string' || !isPlausibleKeyId(keyId.trim())) return NOT_A_KEY_ID; // before any file dialog opens
    return service.bootstrap(keyId);
  });

  guarded<KeysOutcome>('improvedbroccoli:keys:remove', REMOVE_FAILED, async (e) => (isTrusted(e) ? service.remove() : NOT_ALLOWED));

  // The perps subaccount's one-off action (decision 50, 117a): the key ID is checked here, the process boundary (decision 48), before any dialog opens.
  guarded<PerpsSubaccountOutcome>('improvedbroccoli:keys:make-perps-subaccount', SUBACCOUNT_FAILED, async (e, keyId) => {
    if (!isTrusted(e)) return NOT_ALLOWED;
    if (typeof keyId !== 'string' || !isPlausibleKeyId(keyId.trim())) return NOT_A_KEY_ID;
    return service.makePerpsSubaccount(keyId);
  });

  guarded<void>('improvedbroccoli:keys:open-attestation', undefined, async (e) => {
    if (isTrusted(e)) await openExternal(ATTESTATION_PAGE); // a fixed https address, never one the page chose
  });
}

// ---- The file picker --------------------------------------------------------------------------------

export interface PickerDeps {
  /** Shows the native dialog. */
  showDialog: () => Promise<{ canceled: boolean; filePaths: string[] }>;
  stat: (file: string) => Promise<{ isFile(): boolean; size: number }>;
  readFile: (file: string) => Promise<string>;
}

/**
 * Asks for a file and reads it (small text files only). Null if cancelled. Failures are `KeyInputError`s with fixed
 * phrases: the system's own message names the path, so it is never shown.
 */
export async function chooseKeyFile({ showDialog, stat, readFile }: PickerDeps): Promise<string | null> {
  const result = await showDialog();
  const chosen = result.filePaths[0];
  if (result.canceled || !chosen) return null;
  try {
    const info = await stat(chosen);
    if (!info.isFile() || info.size > MAX_KEY_FILE_BYTES) throw new KeyInputError('that is not a private-key file');
    const text = await readFile(chosen);
    if (Buffer.byteLength(text, 'utf8') > MAX_KEY_FILE_BYTES) throw new KeyInputError('that is not a private-key file'); // grew after the check
    return text;
  } catch (err) {
    if (err instanceof KeyInputError) throw err;
    throw new KeyInputError('that file could not be read');
  }
}

// ---- The safety notice ------------------------------------------------------------------------------

export interface NotificationLike {
  isSupported(): boolean;
  create(options: { title: string; body: string }): { show(): void };
}

/** Shows a notification and says whether it did. When none can be shown, logs one fixed line (no title or body). */
export function showSafetyNotice(n: NotificationLike, log: (line: string) => void, title: string, body: string): boolean {
  if (!n.isSupported()) {
    log('a safety notification could not be shown (notifications are not supported here)');
    return false;
  }
  n.create({ title, body }).show();
  return true;
}
