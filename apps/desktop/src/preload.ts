/**
 * Preload: a narrow bridge (docs/desktop.md, "Windows and pages"). It forwards the data channel's MessagePort to the page (the only way
 * to get a port across the isolated world) and exposes `window.improvedbroccoli`: the environment, the core's state, the keys
 * (status, setup, removal, the attestation page; main answers only the main window), Kalshi's pause, the ledger export, the records file,
 * the quit handshake, `alert` (the page's alert call: the kind only, answered by main for the main window's top frame alone), `zoom` (this
 * window's zoom factor, read and set; display only) and `panel` (the side panel's pop-out, decision 54: which window this page is in, from
 * main's command line, and the main window's page's open, close and state). The page never gets `ipcRenderer` itself.
 */
import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from 'electron';
import type { CoreApi, CoreState, ImprovedbroccoliBridge, KeysApi, LedgerExportApi, LedgerExportOutcome, LedgerExportRequest, KeyStatus, KeysOutcome, PanelApi, PauseApi, PauseStatus, QuitApi, RecordsFileApi, RecordsFileOutcome } from '@improvedbroccoli/protocol'; // types only: nothing of protocol is bundled into the preload
import { readEnvironment, readSynthetic, readWindowKind } from './preload-args';

// Main puts the run's environment, and whether it is synthetic, on the window's command line; preload-args.ts reads them.
const environment = readEnvironment(process.argv);
const synthetic = readSynthetic(process.argv);

// Fail closed: a page that cannot tell which Kalshi it is on must not show a PRODUCTION marker at all, so with no valid
// switch there is no bridge (and no data port either).
if (environment) {
  ipcRenderer.on('improvedbroccoli:data-port', (event) => {
    // The port goes to the page's main world; the page picks it up there.
    window.postMessage('improvedbroccoli-data-port', '*', [...event.ports]);
  });

  const subscribe = <T>(channel: string, listener: (value: T) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, value: T) => listener(value);
    ipcRenderer.on(channel, handler);
    return () => void ipcRenderer.removeListener(channel, handler);
  };

  const core: CoreApi = {
    environment,
    synthetic,
    state: () => ipcRenderer.invoke('improvedbroccoli:core-state-get') as Promise<CoreState>,
    onState: (listener) => subscribe<CoreState>('improvedbroccoli:core-state', listener),
  };

  const keys: KeysApi = {
    status: () => ipcRenderer.invoke('improvedbroccoli:keys:status') as Promise<KeyStatus | null>,
    bootstrap: (keyId) => ipcRenderer.invoke('improvedbroccoli:keys:bootstrap', keyId) as Promise<KeysOutcome>,
    remove: () => ipcRenderer.invoke('improvedbroccoli:keys:remove') as Promise<KeysOutcome>,
    openAttestationPage: () => ipcRenderer.invoke('improvedbroccoli:keys:open-attestation') as Promise<void>,
    onChange: (listener) => subscribe<KeyStatus>('improvedbroccoli:keys-changed', listener),
    onProgress: (listener) => subscribe<string>('improvedbroccoli:keys-progress', listener),
  };

  // Which of Kalshi's pauses the exchange is in (docs/stopping.md): the page only shows it; main reads it from the core and answers null to anyone but the main window's page.
  const pause: PauseApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:pause:state') as Promise<PauseStatus | null>,
    onState: (listener) => subscribe<PauseStatus>('improvedbroccoli:pause-state', listener),
  };

  // The ledger export (Kenning's decision 66): the page sends the rows and main writes the files; main answers only the main window's page, and showInFolder acts only on a file this session wrote.
  const ledgerExport: LedgerExportApi = {
    defaults: () => ipcRenderer.invoke('improvedbroccoli:ledger-export:defaults') as Promise<{ folder: string } | null>,
    chooseFolder: (from) => ipcRenderer.invoke('improvedbroccoli:ledger-export:choose-folder', from) as Promise<string | null>,
    write: (request: LedgerExportRequest) => ipcRenderer.invoke('improvedbroccoli:ledger-export:write', request) as Promise<LedgerExportOutcome>,
    showInFolder: (path) => ipcRenderer.invoke('improvedbroccoli:ledger-export:show', path) as Promise<void>,
  };

  // The records check's file (step 4): the page asks, main shows the Open dialog and returns the file's text; main answers only the main window's page.
  const recordsFile: RecordsFileApi = { open: () => ipcRenderer.invoke('improvedbroccoli:records-file:open') as Promise<RecordsFileOutcome | null> };

  // Before a quit the owner started, main asks the page to flush what it holds (today nothing, so it answers at once) and waits for the answer.
  const quit: QuitApi = {
    onPending: (listener) => subscribe<void>('improvedbroccoli:quit-pending', () => listener()),
    flushed: () => ipcRenderer.send('improvedbroccoli:quit-flushed'),
    request: () => ipcRenderer.send('improvedbroccoli:quit-request'),
  };

  // The side panel's pop-out (decision 54): main believes the open and the state only from the main window's page, and the close from either.
  const panel: PanelApi = {
    window: readWindowKind(process.argv),
    open: () => ipcRenderer.send('improvedbroccoli:panel:open'),
    close: () => ipcRenderer.send('improvedbroccoli:panel:close'),
    state: async () => ((await ipcRenderer.invoke('improvedbroccoli:panel:state')) as boolean | undefined) ?? null,
    onState: (listener) => subscribe<boolean>('improvedbroccoli:panel-state', (out) => listener(out === true)),
  };

  const bridge: ImprovedbroccoliBridge = { core, keys, quit, pause, ledgerExport, recordsFile, panel };
  // An alert from the page (docs/screen.md, rule 8): the kind only; main plays the sound and flashes the taskbar for 'interrupt', and ignores anyone but the main window's page.
  const alert = (kind: 'interrupt' | 'quiet'): void => ipcRenderer.send('improvedbroccoli:alert', kind === 'interrupt' ? 'interrupt' : 'quiet');

  // The window's zoom (docs/screen.md): the page scales its 1920x1000 layout to the window with it. Only a finite factor in a sane range is applied.
  const zoom = {
    get: (): number => webFrame.getZoomFactor(),
    set: (factor: number): void => {
      if (typeof factor === 'number' && Number.isFinite(factor) && factor >= 0.5 && factor <= 3) webFrame.setZoomFactor(factor);
    },
  };

  contextBridge.exposeInMainWorld('improvedbroccoli', { ...bridge, alert, zoom });
}
