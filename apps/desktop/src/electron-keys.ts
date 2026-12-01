/**
 * The Electron side of the keys (docs/desktop.md, "Keys"): `safeStorage` as the secret box, the native dialogs, the
 * notification, and the wiring of the IPC handlers behind `window.improvedbroccoli.keys`. Thin on purpose: the logic is in
 * `key-ipc.ts`, `key-paths.ts`, `key-service.ts` and `@improvedbroccoli/kalshi-keys`, which are tested without Electron.
 *
 * Every IPC handler checks the sender first (the main frame of the main window, at the app's origin) and checks its
 * argument; none returns a secret, and failures are fixed phrases.
 */
import { app, dialog, ipcMain, net, Notification, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { KeyStore, SyntheticKeysApi, type FetchLike, type SecretBox } from '@improvedbroccoli/kalshi-keys';
import type { Environment, MainToCore } from '@improvedbroccoli/protocol';
import { createKeyFiles } from './key-files';
import { chooseKeyFile, registerKeyHandlers, showSafetyNotice } from './key-ipc';
import { confirmationText, delayPosts, emptySyntheticKeys, guardedFetch, keyHttp, keyWiring, SYNTHETIC_KEYS_DELAY_VARIABLE, syntheticKeysDelayMs } from './key-paths';
import { KeyService, type KeyConfirm } from './key-service';
import { isTrustedMainEvent, type Origins } from './url-guard';

/**
 * The secret box on `safeStorage`'s async API (the synchronous one is only deprecated in Electron 45's typings; the async
 * one is the one to build on, and it can say whether the keystore is ready before anything is encrypted).
 */
function createSecretBox(): SecretBox {
  return {
    available: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: async (text) => new Uint8Array(await safeStorage.encryptStringAsync(text)),
    decrypt: async (data) => {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(data));
      return { text: result, shouldReEncrypt };
    },
  };
}

/** Shows the native file dialog and reads the chosen private-key file (small text files only). Null if cancelled. */
export async function pickKeyFileWithDialog(parent: BrowserWindow | undefined): Promise<string | null> {
  const options = {
    title: 'Choose the private-key file of your full-access Kalshi key',
    properties: ['openFile' as const],
    filters: [{ name: 'Key files', extensions: ['pem', 'key', 'txt'] }, { name: 'All files', extensions: ['*'] }],
  };
  return chooseKeyFile({
    showDialog: () => (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)),
    stat,
    readFile: (file) => readFile(file, 'utf8'),
  });
}

/** A native confirmation (the page cannot spoof it); the wording names the environment (see `confirmationText`). */
export async function confirmNatively(parent: BrowserWindow | undefined, what: KeyConfirm): Promise<boolean> {
  const { message, detail, buttons } = confirmationText(what);
  const options = {
    type: 'warning' as const,
    title: 'improvedbroccoli',
    message,
    detail,
    buttons,
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return response === 1;
}

/** Shows a safety notification; false (and one fixed log line) when notifications are not supported. */
export function notifySafety(title: string, body: string): boolean {
  return showSafetyNotice(
    { isSupported: () => Notification.isSupported(), create: (options) => new Notification(options) },
    (line) => console.log(`[main] ${line}`),
    title,
    body,
  );
}

export interface KeyIpcDeps {
  service: KeyService;
  origins: Origins;
  getMainWindow: () => BrowserWindow | undefined;
}

/** Registers the handlers behind `window.improvedbroccoli.keys`. Each refuses a sender that is not the main window's main frame. */
export function registerKeyIpc({ service, origins, getMainWindow }: KeyIpcDeps): void {
  registerKeyHandlers<IpcMainInvokeEvent>({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    service,
    isTrusted: (e) => isTrustedMainEvent(e, getMainWindow(), origins),
    openExternal: (url) => shell.openExternal(url),
    log: (line) => console.log(`[main] ${line}`),
  });
}

export interface DesktopKeysDeps {
  /** The run's environment (KaDesk's decision 19): the folder, the Kalshi calls and the service all come from it, so they can't disagree. */
  environment: Environment;
  /** The simulated Kalshi (IMPROVEDBROCCOLI_SYNTHETIC=1): a fake key API and a throwaway full-access key; its keys folder is emptied first. */
  synthetic: boolean;
  origins: Origins;
  /** The main window if it is still there (undefined once destroyed). */
  getMainWindow: () => BrowserWindow | undefined;
  /** Hands a message to the running core (the supervisor's `send`). */
  sendToCore: (message: MainToCore) => void;
  /** One fixed line per event; never data. */
  log: (line: string) => void;
  /** The time the key service's calls are signed with (step 9c-i: Kalshi's, by the core's measured offset). Default the PC's clock. */
  signNow?: () => number;
  /** Main's raw recorder's wrapper for the order-group calls' fetch (KaDesk's decision 65 point 2); absent when nothing is recorded (a simulated run, no data folder). */
  wrapGroupFetch?: (inner: FetchLike) => FetchLike;
}

/**
 * A throwaway full-access key on a fake key API (the simulated Kalshi): the fake's `fetch`, the key's ID (shown so it can be
 * typed) and its private-key file's text (handed to the service in place of a file dialog). Nothing here is Kalshi's or the owner's.
 */
function syntheticKalshi(): { fetch: FetchLike; keyId: string; pem: string } {
  const api = new SyntheticKeysApi();
  const pair = generateKeyPairSync('ed25519');
  const keyId = randomUUID();
  api.addKey({ keyId, publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), scopes: ['read', 'write'], name: 'website key' });
  return { fetch: api.fetch, keyId, pem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

/**
 * Builds the key handling for this run and starts reading the saved keys; main then tells the service about the core's life.
 *
 * One environment goes in, and the keys' folder, the Kalshi calls (`keyWiring`) and the service all come from it. In the simulated
 * Kalshi's mode (`synthetic`) nothing touches the network or the real keys: a fake key API, a throwaway key, and a folder that is
 * emptied first.
 */
export function startDesktopKeys(d: DesktopKeysDeps): KeyService {
  const { environment, synthetic, origins, getMainWindow, sendToCore, log } = d;

  // The one derivation: the folders and the Kalshi address all come from the one environment (`keyWiring`).
  const wiring = keyWiring(app.getPath('userData'), environment, synthetic);

  // Best effort (it empties nothing in a real run), and before anything reads the folder; the folder is checked again at the deletion.
  emptySyntheticKeys(wiring, app.getPath('userData'), rmSync, log);

  const fake = synthetic ? syntheticKalshi() : undefined;
  // The abort is enforced by `guardedFetch` itself. Redirect prevention is the network stack's own: `guardedFetch` passes
  // `redirect: 'error'` and `net.fetch` honours it (probed on Electron 45.2.3, 2026-11-17: the redirect is refused before the target is
  // reached; it honours an abort signal too), and `guardedFetch` also refuses an answer that reports a redirect, after the fact.
  // The slow-fake switch (IMPROVEDBROCCOLI_SYNTHETIC_KEYS_DELAY_MS) applies to the simulated Kalshi only.
  const http = keyHttp(
    wiring,
    guardedFetch(fake ? delayPosts(fake.fetch, syntheticKeysDelayMs(process.env[SYNTHETIC_KEYS_DELAY_VARIABLE], synthetic)) : (url, init) => net.fetch(url, init)),
    d.signNow,
  );

  const store = new KeyStore({ box: createSecretBox(), files: createKeyFiles(wiring.keysFolder) });

  /** Sends to the page only while the window and its contents exist (a send to a destroyed window throws). */
  const toPage = (channel: string, payload: unknown): void => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(channel, payload);
  };

  const service = new KeyService({
    environment,
    // KaDesk's decisions 20 and 51 point 5; Kenning's decision 38: production makes the trading key. The rule is part of the wiring (`keyWiring`, tested), and this
    // uses only its value. In production the orders are live (decision 41): there is no switch, in the keys or elsewhere.
    mayMakeTradingKey: () => wiring.makesTradingKey,
    // Decision 29: against Kalshi the setup deletes the full-access key it was given; the rule is the wiring's (`keyWiring`, tested).
    deleteSetupKey: () => wiring.deletesSetupKey,
    store,
    http,
    sendToCore,
    broadcast: (status) => toPage('improvedbroccoli:keys-changed', status),
    progress: (phrase) => toPage('improvedbroccoli:keys-progress', phrase),
    notify: (title, body) => {
      log(`safety notice: ${title}`);
      return notifySafety(title, body);
    },
    confirm: (what) => confirmNatively(getMainWindow(), what),
    pickKeyFile: fake ? async () => fake.pem : () => pickKeyFileWithDialog(getMainWindow()),
    now: () => Math.floor(Date.now() / 1000),
    log,
    ...(d.wrapGroupFetch === undefined ? {} : { wrapGroupFetch: d.wrapGroupFetch }),
    ...(fake ? { syntheticKeyId: fake.keyId } : {}),
  });

  registerKeyIpc({ service, origins, getMainWindow });
  void service.init().catch(() => log('could not read the saved keys'));
  return service;
}
