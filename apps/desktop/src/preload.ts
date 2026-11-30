/**
 * Preload: a narrow bridge (docs/desktop.md, "Windows and pages"). It forwards the data channel's MessagePort to the page (the only way
 * to get a port across the isolated world) and exposes `window.improvedbroccoli`: the environment, the core's state, the keys
 * (status, setup, removal, the attestation page; main answers only the main window), the kill switch (its state, the top-bar button's press and
 * the re-arm; main answers only the main window, docs/stopping.md), the trading lock, the production-orders setting and the caps' lift (their states, and the page's requests to change them after its own confirmation, Kenning's decision 55), the quit handshake, `alert` (the page's alert call: the kind only, answered by main for the main window's top frame alone) and `zoom` (this window's zoom factor, read and set; display only). The page never gets
 * `ipcRenderer` itself.
 */
import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from 'electron';
import type { CapsLiftApi, CapsLiftState, CoreApi, CoreState, ImprovedbroccoliBridge, KeysApi, LedgerExportApi, LedgerExportOutcome, LedgerExportRequest, KeyStatus, KeysOutcome, KillSwitchApi, KillSwitchState, OrderGroupStatus, OrderGroupStatusApi, PauseApi, PauseStatus, ProductionOrdersApi, ProductionOrdersState, QuitApi, RearmOutcome, RecordsFileApi, RecordsFileOutcome, TradingLockApi, TradingLockState } from '@improvedbroccoli/protocol'; // types only: nothing of protocol is bundled into the preload
import { readEnvironment, readSynthetic } from './preload-args';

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

  // The kill switch (docs/stopping.md): the page only asks; main latches, and answers null or false to anyone but the main window's page.
  const killSwitch: KillSwitchApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:kill-switch:state') as Promise<KillSwitchState | null>,
    onState: (listener) => subscribe<KillSwitchState>('improvedbroccoli:kill-switch-state', listener),
    press: () => ipcRenderer.invoke('improvedbroccoli:kill-switch:press') as Promise<boolean>,
    rearm: () => ipcRenderer.invoke('improvedbroccoli:kill-switch:rearm') as Promise<RearmOutcome | null>,
  };

  // The trading lock (docs/stopping.md; Kenning's decision 55): the page shows it and asks to lock or unlock after its own confirmation; main acts (the tray works too), and answers null or false to anyone but the main window's page.
  const tradingLock: TradingLockApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:trading-lock:state') as Promise<TradingLockState | null>,
    onState: (listener) => subscribe<TradingLockState>('improvedbroccoli:trading-lock-state', listener),
    lock: () => ipcRenderer.invoke('improvedbroccoli:trading-lock:lock') as Promise<boolean>,
    unlock: () => ipcRenderer.invoke('improvedbroccoli:trading-lock:unlock') as Promise<boolean>,
  };

  // The owner's production-orders setting (KaDesk's decision 51 point 3; Kenning's decision 55): the page shows it and asks to turn it on or off after its own confirmation; main acts (the tray works too), and answers null to anyone but the main window's page.
  const productionOrders: ProductionOrdersApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:production-orders:state') as Promise<ProductionOrdersState | null>,
    onState: (listener) => subscribe<ProductionOrdersState>('improvedbroccoli:production-orders-state', listener),
    turnOn: () => ipcRenderer.invoke('improvedbroccoli:production-orders:turn-on') as Promise<'on' | 'not-allowed' | 'not-saved' | 'busy' | null>,
    turnOff: () => ipcRenderer.invoke('improvedbroccoli:production-orders:turn-off') as Promise<'off' | 'not-saved' | null>,
  };

  // The caps' 24-hour lift (KaDesk's decision 59 points 5 to 7; Kenning's decision 55): the page shows it (the band) and asks to lift or restore after its own confirmation; main acts (the tray works too), and answers null, 'refused' or false to anyone but the main window's page.
  const capsLift: CapsLiftApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:caps-lift:state') as Promise<CapsLiftState | null>,
    onState: (listener) => subscribe<CapsLiftState>('improvedbroccoli:caps-lift-state', listener),
    lift: () => ipcRenderer.invoke('improvedbroccoli:caps-lift:lift') as Promise<'lifted' | 'refused'>,
    restore: () => ipcRenderer.invoke('improvedbroccoli:caps-lift:restore') as Promise<boolean>,
  };

  // Which of Kalshi's pauses the exchange is in (docs/stopping.md): the page only shows it; main reads it from the core and answers null to anyone but the main window's page.
  const pause: PauseApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:pause:state') as Promise<PauseStatus | null>,
    onState: (listener) => subscribe<PauseStatus>('improvedbroccoli:pause-state', listener),
  };

  // Each shard's order group as the status line shows it (Kenning's decision 62): the page only shows it; main reads it from the core and answers null to anyone but the main window's page.
  const orderGroups: OrderGroupStatusApi = {
    state: () => ipcRenderer.invoke('improvedbroccoli:order-groups:state') as Promise<OrderGroupStatus | null>,
    onState: (listener) => subscribe<OrderGroupStatus>('improvedbroccoli:order-groups-state', listener),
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

  const bridge: ImprovedbroccoliBridge = { core, keys, quit, killSwitch, tradingLock, pause, orderGroups, productionOrders, capsLift, ledgerExport, recordsFile };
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
