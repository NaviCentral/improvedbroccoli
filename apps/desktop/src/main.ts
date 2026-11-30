/**
 * improvedbroccoli's main process: the first runnable app (docs/desktop.md). It starts nothing until the start-up gates pass, serves the page,
 * opens the main window, keeps the core (a utility process) alive, hands the core the owner's read key (the key service, built when the
 * app is ready, in electron-keys.ts), and ends everything cleanly: a quit during a key setup asks first. The kill switch is built after the latch
 * loads and answers the page's button and re-arm (kill-switch-ipc.ts); the tray, hotkeys, menus, pop-outs, window bounds and start switches come later.
 */
import { writeSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  MessageChannelMain,
  dialog,
  globalShortcut,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  shell,
  Tray,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import type { CoreToMain, Environment, KillSwitchState } from '@improvedbroccoli/protocol';
import { coreForkOptions } from './core-env';
import { CoreStateTracker } from './core-state';
import { forkCore } from './core-fork';
import { CoreSupervisor, type ChildLike } from './core-supervisor';
import { startDesktopKeys } from './electron-keys';
import { createLatchStore } from './latch';
import { createRecordsFile, nodeRecordsFileFs, registerRecordsFileHandlers } from './records-file';
import { createLedgerExport, nodeLedgerExportFs, registerLedgerExportHandlers, writeXlsxWithLibrary } from './ledger-export';
import { createLogFile, improvedbroccoliLogDir, teeConsole } from './log-file';
import { createLatchHolder, type LatchHolder } from './latch-holder';
import { registerKillSwitchHotkey, type HotkeyStatus, type KillSwitchHotkey } from './hotkey';
import { createKillSwitch, type KillSwitch } from './kill-switch';
import { createRestCheck, type RestCheck } from './kill-switch-rest-check';
import { createOrderGroupCalls } from './order-group-calls';
import { createOrderGroupReports, type OrderGroupReports } from './order-group-reports';
import { createOrderGroupStartReset, type OrderGroupStartReset } from './order-group-start-reset';
import { createOrderGroupStatus, ORDER_GROUP_BROADCAST_CHANNEL, registerOrderGroupHandlers } from './order-group-status';
import { KILL_SWITCH_BROADCAST_CHANNEL, registerKillSwitchHandlers } from './kill-switch-ipc';
import { createAlerter, registerAlertHandler } from './alert';
import { createTradingLockStore } from './trading-lock';
import { createTradingLockHolder, type TradingLockHolder } from './trading-lock-holder';
import { registerTradingLockHandlers, TRADING_LOCK_BROADCAST_CHANNEL } from './trading-lock-ipc';
import { showEditMenu } from './edit-menu';
import { createProductionOrdersStore } from './production-orders';
import { createProductionOrdersHolder, type ProductionOrdersHolder } from './production-orders-holder';
import { PRODUCTION_ORDERS_BROADCAST_CHANNEL, registerProductionOrdersHandlers } from './production-orders-ipc';
import { createCapsLiftHolder, type CapsLiftHolder } from './caps-lift-holder';
import { CAPS_LIFT_BROADCAST_CHANNEL, registerCapsLiftHandlers } from './caps-lift-ipc';
import { createPauseState, PAUSE_BROADCAST_CHANNEL, registerPauseHandlers } from './pause-state';
import { createAuditOutbox } from './audit-outbox';
import { createLatchAudit, createLockAudit, createProductionOrdersAudit } from './main-audit';
import { createNodeLatchFileIo } from './latch-node-io';
import { createMainRawRecorder, type MainRawRecorder } from './main-raw-recorder';
import type { KeyService } from './key-service';
import { ENVIRONMENT_SWITCH, SYNTHETIC_SWITCH } from './preload-args';
import { waitForFlush } from './quit-flush';
import { createQuitGate } from './quit-gate';
import { RestartPolicy } from './restart-policy';
import { ShutdownCoordinator, type ShutdownReason } from './shutdown';
import { snapshotHorizonsArgs } from './snapshot-horizons-switch';
import { createKillSwitchTray, type KillSwitchTray } from './tray';
import { TRAY_ICON_DATA_URL } from './tray-icon';
import { isAllowedNavigation, isExternalLink, isTrustedMainEvent, resolveAppFile, type Origins } from './url-guard';
import { mainWindowClose, REFUSED_DEBUG_TEXT, REFUSED_TLS_TEXT, startDecision } from './window-lifecycle';

/** The Kalshi environment of this run: production always (Kenning's decision 24), even in development. It goes to the core in `init` and to the preload on the window's command line. */
const environment: Environment = 'production';
/**
 * improvedbroccoli's offset from Kalshi's clock, as the core last measured it (step 9c-i): main signs its own requests with the PC's clock plus it. Any
 * finite figure is taken (a PC clock hours off is when main needs it most); it stays when the core dies or restarts, until the next core tells one.
 */
let kalshiOffsetMs = 0;

const APP_SCHEME = 'improvedbroccoli';
const APP_HOST = 'app';
const WINDOW_BACKGROUND = '#222222';
/** The most a quit waits for the page to flush what it holds (docs/desktop.md, "Shutting down"). */
const FLUSH_CAP_MS = 1000;

const origins: Origins = {
  scheme: APP_SCHEME,
  host: APP_HOST,
  devServerUrl: typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === 'string' ? MAIN_WINDOW_VITE_DEV_SERVER_URL : undefined,
};

// Before `ready`, so the packaged page can be served from its own origin.
protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }]);

// The log file the owner follows with CMTrace (log-file.ts; docs/desktop.md, "The log file"): every line main prints to its terminal also goes to it. The terminal keeps its own copy of the
// console (the core's own lines reach it as diagnostics, core-log.ts); nothing here waits on the file.
const logFile = createLogFile({ dir: improvedbroccoliLogDir(process.env), synthetic: process.env.IMPROVEDBROCCOLI_SYNTHETIC === '1', log: (line) => console.log(`[main] ${line}`) });
teeConsole(console, logFile);
/** Ends the process after the log file's last lines have had at most 1 s to be written (a start that stops here has nothing else running). */
function exitAfterLog(code: number): void {
  void logFile.flush(1000).then(() => app.exit(code));
}

// ---- Start-up gates (docs/desktop.md, "Windows and pages") ------------------------------------
// Nothing below runs unless the app may start: a packaged build started with a debugging switch, or a second instance, stops here.

const start = startDecision({ isPackaged: app.isPackaged, argv: process.argv, env: process.env, hasSwitch: (n) => app.commandLine.hasSwitch(n) });
if (start === 'debug') {
  console.log('[main] refusing to start: a debugging switch is set');
  dialog.showErrorBox('improvedbroccoli', REFUSED_DEBUG_TEXT); // safe before `ready`
  exitAfterLog(1);
} else if (start === 'tls') {
  console.log('[main] refusing to start: a setting that weakens the connection to Kalshi is set');
  dialog.showErrorBox('improvedbroccoli', REFUSED_TLS_TEXT);
  exitAfterLog(1);
} else if (!app.requestSingleInstanceLock()) {
  // Written synchronously: on Windows a terminal's output is written asynchronously, and `app.exit` ends the process at once, so a
  // console line could be lost and the start would end with no word (a run still shutting down holds the lock for a few seconds).
  try {
    writeSync(1, '[main] another improvedbroccoli is running; quitting\n');
    logFile.write('[main] another improvedbroccoli is running; quitting');
  } catch {
    console.log('[main] another improvedbroccoli is running; quitting'); // no usable standard output (a packaged start): best effort
  }
  exitAfterLog(0);
} else {
  run();
}

function run(): void {
  // Windows shows an app's notifications (the location-verification notice) only when the app has an app user model ID. Before any
  // notification. Unverified: Electron's typings only say this "changes the Application User Model ID"; the values follow Electron's
  // notification guide as recalled (the executable's path for a development run, a reverse-domain app ID once packaged), and the
  // packaged value must match the installer's shortcut once an installer is chosen.
  app.setAppUserModelId(app.isPackaged ? 'com.improvedbroccoli.app' : process.execPath);

  const synthetic = process.env.IMPROVEDBROCCOLI_SYNTHETIC === '1';
  const dataDir = path.join(app.getPath('userData'), synthetic ? 'data-synthetic' : 'data');
  let mainWindow: BrowserWindow | undefined;
  /**
   * Main's one latch, in memory (latch-holder.ts; docs/stopping.md, "The kill switch and the latch"): built when the app is ready.
   * Until then it is read as latched, the safe side.
   */
  let latchHolder: LatchHolder | undefined;
  /** The trading lock (step 9c-iii, KaDesk's decision 43 point 4): built after the latch's load, before the core starts. */
  let tradingLockHolder: TradingLockHolder | undefined;
  /** The audit rows for the trading lock (main-audit.ts), built with the lock's holder; the page's unlock request reports a refused unlock to it. */
  let lockAudit: ReturnType<typeof createLockAudit> | undefined;
  /**
   * The owner's production-orders setting (step 11b, KaDesk's decision 51 point 3): built after the trading lock's load, before the core starts. Off until then.
   */
  let productionOrdersHolder: ProductionOrdersHolder | undefined;
  /**
   * The owner's 24-hour lift of the caps (step 13b, KaDesk's decision 59 points 5 to 7): in memory only, never saved, so every run starts with the caps on. Built after the
   * production-orders load, before the kill switch; undefined until then. The page's widget lifts and restores it, after the page's own confirmation (Kenning's decision 55).
   */
  let capsLiftHolder: CapsLiftHolder | undefined;
  /** The kill switch (kill-switch.ts; docs/stopping.md): built right after the holder's load, so undefined until then, and the page's requests are not accepted. */
  let killSwitch: KillSwitch | undefined;
  /** What main does with the core's order-group reports (order-group-reports.ts): built right after the kill switch, so undefined until then. */
  let orderGroupReports: OrderGroupReports | undefined;
  /** The start-up reset of the order groups (order-group-start-reset.ts; Kenning's decision 62): built with the group calls, so undefined until then. */
  let orderGroupStartReset: OrderGroupStartReset | undefined;
  /** The re-arm's check that none of improvedbroccoli's orders rests (kill-switch-rest-check.ts; step 8b-ii): built with the kill switch, so undefined until then. */
  let restCheck: RestCheck | undefined;
  /** The global hotkey (hotkey.ts) and the tray (tray.ts): built right after the kill switch. The tray is kept here so it is not garbage-collected. */
  let hotkey: KillSwitchHotkey | undefined;
  let tray: KillSwitchTray | undefined;
  /** The re-arm confirmation box that is open, if any: a quit aborts it (the box then behaves as cancelled), so a quit never waits on it nor re-arms through it. */
  let rearmDialog: AbortController | undefined;
  /** The key service (docs/desktop.md, "Keys"): built when the app is ready, before the window and the core start. */
  let keyService: KeyService | undefined;
  /**
   * Main's raw recorder (main-raw-recorder.ts; KaDesk's decision 65 point 2): writes the kill switch's order-group trigger and reset calls to `<data>/<environment>/raw/YYYY-MM-DD.main.jsonl`,
   * each after its call has returned. Built with the key service (its calls go through the key service's fetch); undefined until then. It writes nothing in a simulated run.
   */
  let mainRawRecorder: MainRawRecorder | undefined;
  /** Whether the main window's page has finished loading: a data port goes only to a loaded page. */
  let pageLoaded = false;
  let sessionEnding = false;
  let flushing = false;
  /** Resolves the core's side of the shutdown question: confirmed, or gone. */
  let coreShutdownDone: (() => void) | undefined;

  const liveWindow = (): BrowserWindow | undefined => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);

  /** The hotkey's status; 'unavailable' when it could not be set up at all. */
  const hotkeyStatus = (): HotkeyStatus => hotkey?.status() ?? 'unavailable';
  /** What main adds to the kill switch's state, for the answer to the page and for every broadcast: the hotkey's status. */
  const extraKillSwitchState = (): Pick<KillSwitchState, 'hotkey'> => ({ hotkey: hotkeyStatus() });

  /**
   * Whether an IPC message came from the main window's own page (docs/desktop.md, "Windows and pages"): the same tested check the key
   * handlers use (a main frame is one with no parent; a destroyed window is never trusted).
   */
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => isTrustedMainEvent(event, liveWindow(), origins);

  // ---- The core's state, for the page ----------------------------------------------------------

  const coreState = new CoreStateTracker((state) => {
    console.log(`[main] core ${state}`);
    liveWindow()?.webContents.send('improvedbroccoli:core-state', state);
  });
  ipcMain.handle('improvedbroccoli:core-state-get', (event) => (trusted(event) ? coreState.state : undefined));

  // ---- The kill switch's requests from the page (docs/stopping.md, "The kill switch and the latch") ----------
  // Registered once; each handler checks its sender, and answers "not accepted" until the kill switch is built.
  registerKillSwitchHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    killSwitch: () => killSwitch,
    extraState: extraKillSwitchState,
    log: (line) => console.log(`[main] ${line}`),
  });
  // The trading lock's state for the page and its requests: the page's status-line widget sets and clears it, after the page's own confirmation (Kenning's decision 55); main acts on the
  // request, and none once a quit has begun. Null until the lock is built. A refused unlock (it could not be saved) goes to the audit log.
  registerTradingLockHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    holder: () => tradingLockHolder,
    quitting: () => quitBegun(),
    onUnlockRefused: () => lockAudit?.unlockRefused(),
    log: (line) => console.log(`[main] ${line}`),
  });
  // The production-orders setting's state for the page and its requests: the page's widget turns it on and off, after the page's own confirmation (Kenning's decision 55). Null until the holder is built.
  registerProductionOrdersHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    holder: () => productionOrdersHolder,
    quitting: () => quitBegun(),
    log: (line) => console.log(`[main] ${line}`),
  });
  // The caps lift's state for the page and its requests: the page's widget lifts and restores, after the page's own confirmation (Kenning's decision 55). Null until the holder is built.
  registerCapsLiftHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    holder: () => capsLiftHolder,
    quitting: () => quitBegun(),
    log: (line) => console.log(`[main] ${line}`),
  });
  // Kalshi's pause as the core last read it, for the page's marker (step 9c-iii, KaDesk's decision 43 point 5): unknown until a core says, and again
  // whenever the core goes. Display only.
  const pauseState = createPauseState({ log: (line) => console.log(`[main] ${line}`) });
  pauseState.onChange((status) => {
    try {
      liveWindow()?.webContents.send(PAUSE_BROADCAST_CHANNEL, status);
    } catch {
      console.log('[main] the pause status could not be sent to the page');
    }
  });
  registerPauseHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    pause: () => pauseState,
    log: (line) => console.log(`[main] ${line}`),
  });
  // The order groups' state as the core last reported it, for the page (Kenning's decision 62): unknown until a core says, and again whenever the core goes. Display only.
  const orderGroupStatus = createOrderGroupStatus({ log: (line) => console.log(`[main] ${line}`) });
  orderGroupStatus.onChange((status) => {
    try {
      liveWindow()?.webContents.send(ORDER_GROUP_BROADCAST_CHANNEL, status);
    } catch {
      console.log('[main] the order group status could not be sent to the page');
    }
  });
  registerOrderGroupHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    holder: () => orderGroupStatus,
    log: (line) => console.log(`[main] ${line}`),
  });
  // The ledger export's files (Kenning's decision 66): the page sends the rows and main writes them; its four handlers answer only the main window's page.
  registerLedgerExportHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    ledgerExport: createLedgerExport({
      userDataDir: app.getPath('userData'),
      documentsDir: () => app.getPath('documents'),
      pickFolder: async (from) => {
        const win = liveWindow();
        const options = { defaultPath: from, properties: ['openDirectory' as const] };
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      showItem: (p) => shell.showItemInFolder(p),
      fs: nodeLedgerExportFs,
      writeXlsx: writeXlsxWithLibrary,
      now: () => Date.now(),
      log: (line) => console.log(`[main] ${line}`),
    }),
  });
  // Kalshi's yearly transactions CSV for the records check (the records phase's step 4): the page asks, main shows the Open dialog and returns the text; answers only the main window's page.
  registerRecordsFileHandlers({
    handle: (channel, listener) => ipcMain.handle(channel, listener),
    isTrusted: trusted,
    recordsFile: createRecordsFile({
      pickFile: async () => {
        const win = liveWindow();
        const options = { properties: ['openFile' as const], filters: [{ name: 'CSV files', extensions: ['csv'] }] };
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      fs: nodeRecordsFileFs,
    }),
  });
  // Main's rows for the audit log (step 9c-iii, KaDesk's decision 43 point 6): the trading lock set or cleared, the latch, a re-arm. Sent to the core as
  // they happen; kept (up to 100) while no core is ready, and sent at the next core's `ready`.
  const auditOutbox = createAuditOutbox({ send: (m) => supervisor.send(m), log: (line) => console.log(`[main] ${line}`) });

  // ---- The core (docs/desktop.md, "Core supervision") ---------------------------------------------

  /** Hands the core and the page the two ends of a new data channel, if both are there and no shutdown has begun. */
  function attachDataPort(core: ChildLike | undefined): void {
    const win = liveWindow();
    if (coordinator.started || !core || !win || !pageLoaded) return;
    const { port1, port2 } = new MessageChannelMain();
    core.postMessage({ type: 'attach-data-port' }, [port2]);
    win.webContents.postMessage('improvedbroccoli:data-port', null, [port1]);
  }

  const supervisor = new CoreSupervisor({
    // `init` is the first message at every core start, then the data port, then the state; a child that any of them fails on is killed.
    fork: () =>
      forkCore({
        // A packaged core gets the parent's environment with the variables that weaken or reroute TLS emptied (core-env.ts); a development run keeps process.env.
        // Its only arguments are the snapshot horizons' test switch, against the simulated Kalshi only (snapshot-horizons-switch.ts).
        spawn: () =>
          utilityProcess.fork(path.join(__dirname, 'core.cjs'), snapshotHorizonsArgs(process.env, synthetic), coreForkOptions(app.isPackaged, process.env)) as unknown as ChildLike,
        // `latched` and `groups` are main's latch and the order groups the latch file is known to hold (latch-holder.ts), worked out at every fork, so a restarted core never gets stale ones or ones main holds only in memory.
        init: {
          type: 'init',
          environment,
          latched: latchHolder?.isLatched() ?? true,
          dataDir,
          synthetic,
          groups: latchHolder?.savedGroups() ?? [],
          groupIndexes: latchHolder?.savedGroupIndexes() ?? {},
        },
        attach: attachDataPort,
        started: () => coreState.set('starting'),
      }),
    policy: new RestartPolicy(),
    log: (line) => console.log(`[main] ${line}`),
    onMessage: handleCoreMessage,
    onExit: (_code, next) => {
      restCheck?.onCoreGone(); // first, so a re-arm waiting on the core's check is refused at once whatever follows
      coreShutdownDone?.(); // a core that exits during a shutdown has nothing more to confirm
      keyService?.onCoreGone();
      pauseState.reset(); // the next core says the pause afresh
      orderGroupStatus.reset(); // likewise the order groups' state
      auditOutbox.coreGone(); // main's audit rows are kept until the next core is ready
      if (next.action === 'restart') coreState.set('restarting');
    },
    onGaveUp: () => coreState.set('gave-up'),
  });

  function handleCoreMessage(msg: CoreToMain): void {
    switch (msg.type) {
      case 'ready':
        // The core's process ID, so the owner can find it (Task Manager names every child process "Electron" in a development run).
        console.log(`[main] core process ${Number.isSafeInteger(msg.pid) ? msg.pid : '?'}`);
        coreState.set('ready');
        // After the core's `init`, which went first at launch: the core knows which Kalshi it is talking to before it gets a key.
        void keyService?.onCoreReady().catch(() => console.log('[main] could not hand the keys to the core'));
        // The latch as main holds it now, for a core that started before a change.
        supervisor.send({ type: 'latch', latched: latchHolder?.isLatched() ?? true });
        // The trading lock likewise (locked while main has none built: the core counts it as set until told anyway).
        supervisor.send({ type: 'trading-lock', locked: tradingLockHolder?.state().locked ?? true });
        // The owner's production-orders setting likewise (off while main has none built, and only an exact true is on; the core counts it as off until told anyway).
        supervisor.send({ type: 'production-orders', on: productionOrdersHolder?.state().on === true });
        // The caps' lift likewise (never saved, so a core that started before a change is told again; the caps hold while main has none built).
        if (capsLiftHolder) capsLiftHolder.resend();
        else supervisor.send({ type: 'caps-lift', until: null });
        // Main's audit rows kept while no core was ready, oldest first, then straight through.
        auditOutbox.coreReady();
        break;
      case 'storage':
        // The detail is one of the core's fixed phrases (storage-wiring.ts: a role, an event, an error code; never a path). `ok` is
        // whether the writer and the reader are both up, so the first worker's "ready" is not all up yet.
        console.log(`[main] ${typeof msg.detail === 'string' ? msg.detail.slice(0, 120) : 'storage'} (${msg.ok ? 'all up' : 'not all up'})`);
        break;
      case 'catalog':
        console.log(`[main] ${msg.type} ${msg.ok ? 'ok' : 'PROBLEM'}`); // the detail stays in the core's own log
        break;
      case 'diagnostic':
        console.log(`[core] ${msg.detail}`);
        break;
      case 'shutdown-complete':
        coreShutdownDone?.();
        break;
      case 'attestation':
        keyService?.onAttestation(msg.report);
        break;
      case 'order-group':
      case 'order-group-tripped':
        // Step 8b-i (KaDesk's decisions 30 and 32). One that comes before the reports module is built is dropped: the core repeats both.
        if (orderGroupReports) orderGroupReports.onCoreMessage(msg);
        else console.log('[main] an order group report came before it could be handled; dropped');
        break;
      case 'pause-status':
        pauseState.set(msg.status); // anything but one of the four words is taken as unknown
        break;
      case 'order-group-status':
        orderGroupStatus.set(msg.status); // a malformed status is ignored by the holder, which keeps the last one
        break;
      case 'order-groups-clean':
        // Kenning's decision 62: the core's start-up check found nothing tripped while improvedbroccoli was closed; main resets the groups it holds, unless it is latched.
        if (orderGroupStartReset) orderGroupStartReset.onClean();
        else console.log('[main] order group: the start-up reset is skipped: it came before it could be handled');
        break;
      case 'clock-offset':
        // Step 9c-i: the core's measure of improvedbroccoli's offset from Kalshi's clock, for main's own signatures. A figure that isn't one is ignored.
        if (typeof msg.offsetMs === 'number' && Number.isFinite(msg.offsetMs)) kalshiOffsetMs = msg.offsetMs;
        break;
      case 'rest-check-result':
        // Step 8b-ii: the core's answer to the re-arm's check. One for no check that is waiting is dropped.
        restCheck?.onCoreMessage(msg);
        break;
      default:
        break; // `pong` is the supervisor's
    }
  }

  // ---- Shutting down (docs/desktop.md, "Shutting down") ---------------------------------------------

  /**
   * Releases what the start holds, for the exit and for a failed start: the hotkey, the tray, the kill switch's retries, then the latch's last save (a latch that is
   * held but not yet saved; synchronous and cheap, it never throws). Each step in its own try, in this order, and no await: the caller exits at once after it.
   */
  function releaseWhatIsHeld(): void {
    try {
      hotkey?.dispose();
    } catch {
      console.log('[main] could not release the kill switch hotkey');
    }
    try {
      tray?.destroy();
    } catch {
      console.log('[main] could not remove the tray icon');
    }
    try {
      killSwitch?.stop(); // no more retries of a trigger: the latch's last save is next
    } catch {
      console.log('[main] could not stop the kill switch'); // never in the way of the save, the core's kill or the exit
    }
    try {
      tradingLockHolder?.stop(); // no more retries of the trading lock's save
      tradingLockHolder?.flushOnQuit(); // a lock not saved yet is written now, so the next start reads it locked
    } catch {
      console.log('[main] could not stop or save the trading lock');
    }
    try {
      productionOrdersHolder?.stop(); // no more retries of the production orders off's save
      productionOrdersHolder?.flushOnQuit(); // an off not saved yet is written now, so the next start reads it off
    } catch {
      console.log('[main] could not stop or save the production orders setting');
    }
    try {
      capsLiftHolder?.stop(); // the lift is never saved: nothing to write, and no timer left
    } catch {
      console.log('[main] could not stop the caps lift');
    }
    latchHolder?.flushOnQuit();
  }

  const coordinator = new ShutdownCoordinator({
    askCore: (reason) =>
      new Promise<void>((resolve) => {
        coreShutdownDone = resolve;
        if (!supervisor.current) return resolve(); // no core to ask
        supervisor.send({ type: 'shutdown', reason }); // the core waits for the kill switch's sweep only for the owner's own quit
      }).finally(() => mainRawRecorder?.stop()).finally(() => logFile.flush()), // main's raw file's `stop` line, after the core has confirmed its shutdown (even if that failed); bounded, never rejects; then the log file's queued lines, for at most 1 s
    // A session end during the owner's quit: the core is told again, so it stops waiting for the sweep (docs/stopping.md).
    tellCoreSessionEnd: () => {
      if (supervisor.current) supervisor.send({ type: 'shutdown', reason: 'session-end' });
    },
    exit: () => {
      console.log('[main] exiting');
      // Every quit ends here, a session end included. releaseWhatIsHeld ends with the latch's last save, which must stay immediately followed by the exit,
      // with no await between: nothing may latch or re-arm after the last save.
      releaseWhatIsHeld();
      supervisor.kill();
      app.exit(0);
    },
  });

  /** Closes the re-arm confirmation box if one is open (it answers as cancelled). Never throws. */
  function abortRearmDialog(): void {
    try {
      rearmDialog?.abort();
    } catch {
      console.log('[main] could not close the re-arm confirmation for the quit');
    }
  }

  function beginShutdown(reason: ShutdownReason): void {
    if (!coordinator.started || reason === 'session-end') console.log(`[main] shutdown requested (${reason})`);
    if (reason === 'session-end') sessionEnding = true;
    abortRearmDialog(); // a re-arm box open during a quit must not stay, nor re-arm
    capsLiftHolder?.restore('quit'); // before the core's shutdown message: the core is told the caps hold again, so it can lower the order group's limit during the quit's wait (never throws)
    // Each pre-step has its own guard, so one that fails never stops the shutdown below from running.
    try {
      keyService?.beginClosing(); // no key setup once a quit has begun (a session end included)
    } catch {
      console.log('[main] could not close the key service for the shutdown');
    }
    try {
      supervisor.stop(); // no more pings or restarts; the running core is being shut down, not killed
    } catch {
      console.log('[main] could not stop the core supervisor for the shutdown');
    }
    try {
      coreState.set('stopping');
    } catch {
      console.log('[main] could not announce the shutdown to the page');
    }
    void coordinator.request(reason);
  }

  /**
   * The quit gate (quit-gate.ts): while a key setup is between the first key made on Kalshi and both stored, a quit the owner starts
   * asks first, in a native box that defaults to staying (docs/desktop.md, "Keys"). A session end never comes through it.
   */
  const quitGate = createQuitGate({
    setupInProgress: () => keyService?.setupInProgress === true,
    showBox: async (options) => {
      const win = liveWindow();
      const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
      return response;
    },
    sessionEnding: () => sessionEnding,
    started: () => coordinator.started,
    flushing: () => flushing,
    startQuit: () => startUserQuit(),
    log: (line) => console.log(`[main] ${line}`),
  });
  const requestUserQuit = (): void => quitGate.requestUserQuit();

  /** Whether a quit or a session end has begun (the shutdown, the page's flush, or a log off). */
  const quitBegun = (): boolean => coordinator.started || sessionEnding || flushing;

  /**
   * The ordinary quit: the page flushes what it holds (today nothing, so it answers at once; for at most the cap), then the shutdown begins. Returns whether it started the
   * quit: false when a quit or a session end had already begun.
   */
  function startUserQuit(): boolean {
    if (quitBegun()) return false;
    flushing = true;
    abortRearmDialog(); // the owner's quit has begun: no re-arm box stays open through the page's flush
    try {
      keyService?.beginClosing(); // the owner's quit has begun: no key setup from here
    } catch {
      console.log('[main] could not close the key service for the quit');
    }
    void waitForFlush({
      ask: () => {
        const win = liveWindow();
        if (!win) throw new Error('no window');
        win.webContents.send('improvedbroccoli:quit-pending');
      },
      onAnswer: (answered) => {
        const handler = (event: IpcMainEvent) => {
          if (trusted(event)) answered();
        };
        ipcMain.on('improvedbroccoli:quit-flushed', handler);
        return () => void ipcMain.removeListener('improvedbroccoli:quit-flushed', handler);
      },
      capMs: FLUSH_CAP_MS,
    }).then(() => beginShutdown('user'));
    return true;
  }

  ipcMain.on('improvedbroccoli:quit-request', (event) => {
    if (trusted(event)) requestUserQuit();
  });

  // The page's alerts (docs/screen.md, rule 8): an interrupt flashes the taskbar until the window is focused and plays Windows' default beep.
  const alerter = createAlerter({
    beep: () => shell.beep(),
    flash: (on) => liveWindow()?.flashFrame(on),
    isFocused: () => liveWindow()?.isFocused() ?? false,
    now: () => performance.now(),
  });
  registerAlertHandler({
    on: (channel, listener) => ipcMain.on(channel, listener),
    isTrusted: trusted,
    alerter,
    log: (line) => console.log(`[main] ${line}`),
  });

  // Every way of quitting (app.quit(), the last window closing) comes through here: it is held, and the shutdown above ends the process.
  app.on('before-quit', (event) => {
    event.preventDefault();
    requestUserQuit();
  });

  // ---- The page ---------------------------------------------------------------------------------

  function registerAppProtocol(): void {
    const root = path.resolve(__dirname, '../renderer', MAIN_WINDOW_VITE_NAME);
    protocol.handle(APP_SCHEME, async (request) => {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return new Response('bad request', { status: 400 });
      }
      if (url.host !== APP_HOST) return new Response('not found', { status: 404 });
      const resolved = resolveAppFile(root, url.pathname);
      if (!resolved.ok) return new Response(resolved.status === 400 ? 'bad request' : 'forbidden', { status: resolved.status });
      try {
        if (!(await stat(resolved.file)).isFile()) return new Response('not found', { status: 404 });
      } catch {
        return new Response('not found', { status: 404 });
      }
      return net.fetch(pathToFileURL(resolved.file).toString());
    });
  }

  /**
   * Guards every page improvedbroccoli opens (the main window now, pop-outs later), not just the first: it may navigate only to its own pages
   * (a sub-frame included), a redirect is held to the same rule, and a new window is never opened, except that an https link goes to
   * the system browser. Registered before any window exists.
   */
  app.on('web-contents-created', (_event, contents) => {
    const guard = (event: { preventDefault(): void; url: string }) => {
      const kind = contents === liveWindow()?.webContents ? 'main' : 'popout'; // read when the event fires, once the window is known
      if (!isAllowedNavigation(event.url, kind, origins)) event.preventDefault();
    };
    contents.on('will-navigate', guard);
    contents.on('will-frame-navigate', guard);
    contents.on('will-redirect', guard);
    contents.setWindowOpenHandler(({ url }) => {
      if (isExternalLink(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
  });

  function createWindow(): void {
    // A packaged build has no menu, so no development tools through it (the window's `devTools` is off too).
    if (app.isPackaged) Menu.setApplicationMenu(null);
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      title: 'improvedbroccoli',
      backgroundColor: WINDOW_BACKGROUND,
      show: false, // shown below, maximized, so the page gets the whole screen at once
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        // Read by the preload, which exposes the environment to the page and, without exactly `production`, exposes nothing.
        // The synthetic switch only in a synthetic run, so the page says SIMULATED KALSHI even while the key status is unknown.
        additionalArguments: [`${ENVIRONMENT_SWITCH}${environment}`, ...(synthetic ? [SYNTHETIC_SWITCH] : [])],
        devTools: !app.isPackaged,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    mainWindow = win;
    const contents = win.webContents;
    win.maximize();
    win.show();
    win.on('focus', () => alerter.onFocus()); // the taskbar flashing of an alert ends when the window is focused

    // Closing the main window quits improvedbroccoli; a session end, or a quit already under way, is never held up.
    win.on('close', (event) => {
      if (mainWindowClose({ sessionEnding, quitting: coordinator.started || flushing }) === 'allow') return;
      event.preventDefault();
      requestUserQuit();
    });
    // A log off, restart or shutdown: never delayed or vetoed (`query-session-end` is not handled), and no flush.
    win.on('session-end', () => beginShutdown('session-end'));
    win.on('closed', () => {
      mainWindow = undefined;
      pageLoaded = false;
    });

    // The navigation and new-window guards are on every page (`web-contents-created` above); the permission handlers are session-wide.
    contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    contents.session.setPermissionCheckHandler(() => false);

    // The right-click menu (edit-menu.ts; the owner's request, 2026-11-24): Cut, Copy, Paste and Select all in a text box, Copy on selected
    // text, as Electron's own edit roles (no clipboard permission is needed, and none is granted).
    contents.on('context-menu', (_event, params) =>
      showEditMenu(params, (items) => Menu.buildFromTemplate(items).popup({ window: win }), (line) => console.log(`[main] ${line}`)),
    );

    // A page that loads (or reloads) gets a fresh data channel to the running core; a core that starts later gets one in `fork`.
    contents.on('did-start-loading', () => {
      pageLoaded = false;
    });
    contents.on('did-finish-load', () => {
      pageLoaded = true;
      attachDataPort(supervisor.current);
    });
    // Failures are logged as fixed lines: never the address or a path.
    contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
      if (isMainFrame) console.log(`[main] the page did not load (code ${errorCode})`);
    });
    contents.on('render-process-gone', (_event, details) => {
      pageLoaded = false;
      console.log(`[main] the page's process ended (${details.reason})`);
    });

    const target = typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === 'string' ? MAIN_WINDOW_VITE_DEV_SERVER_URL : `${APP_SCHEME}://${APP_HOST}/index.html`;
    win.loadURL(target).catch(() => console.log('[main] the page could not be loaded'));
  }

  // ---- App lifecycle --------------------------------------------------------------------------

  /** Shows, restores and focuses the main window (a second start, the tray). Not while quitting. */
  function showMainWindow(): void {
    const win = liveWindow();
    if (coordinator.started || !win) return; // not while quitting
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  app.on('second-instance', showMainWindow);

  app.whenReady().then(async () => {
    // A quit (or a session end) that began before start-up: start nothing, so no key handling, window or core is left to stop.
    if (quitBegun()) {
      console.log('[main] a quit began before start-up finished; starting nothing');
      return;
    }
    console.log(`[main] environment ${environment}`);
    // The latch: loaded before the core starts, so its `init` says whether the latch is set. Latched until the load says otherwise.
    // The store lives only inside the holder's construction and is reachable from nowhere else in main: step 2 changes the latch only through the holder.
    const holder = createLatchHolder({
      store: createLatchStore({ dir: app.getPath('userData'), fs: createNodeLatchFileIo(), environment, synthetic }),
      log: (line) => console.log(`[main] ${line}`),
    });
    latchHolder = holder;
    holder.onChange((latched) => {
      supervisor.send({ type: 'latch', latched });
    });
    // The kill switch ends the caps' lift, a press or a trip alike (never throws). A listener of its own, added after the one above: the holder
    // tells its listeners in the order they were added, so the core hears the latch first and its keeper sees it before the caps' restore.
    holder.onChange((nowLatched) => {
      if (nowLatched) capsLiftHolder?.onLatched();
    });
    try {
      await holder.loadAtStart();
    } catch {
      console.log('[main] the saved latch could not be loaded; starting latched');
    }
    // A quit (or a session end) that began during the load: start nothing, as above.
    if (quitBegun()) {
      console.log('[main] a quit began during the latch load; starting nothing');
      return;
    }
    // The trading lock (step 9c-iii, KaDesk's decision 43 point 4): loaded here, before the core starts, as the latch is. Locked until the load says otherwise;
    // every change goes to the core and the page.
    const lockHolder = createTradingLockHolder({
      store: createTradingLockStore({ io: createNodeLatchFileIo(), dir: app.getPath('userData'), environment, synthetic }),
      log: (line) => console.log(`[main] ${line}`),
    });
    tradingLockHolder = lockHolder;
    // The core is told when locked or unlocked changes (a change of `saving` alone tells it nothing); the audit log gets the owner's changes
    // after the load (the load itself is not one).
    let lockToldCore: boolean | undefined;
    const audit = createLockAudit((r) => auditOutbox.add(r), lockHolder.state().locked);
    lockAudit = audit; // the page's unlock request reports a refused unlock to it (the handler registered above)
    lockHolder.onChange((state) => {
      if (state.locked !== lockToldCore) {
        lockToldCore = state.locked;
        try {
          supervisor.send({ type: 'trading-lock', locked: state.locked });
        } catch {
          console.log('[main] the trading lock could not be sent to the core');
        }
      }
      audit.onState(state.locked);
      try {
        liveWindow()?.webContents.send(TRADING_LOCK_BROADCAST_CHANNEL, state);
      } catch {
        console.log('[main] the trading lock could not be sent to the page');
      }
    });
    await lockHolder.loadAtStart();
    audit.loaded(lockHolder.state().locked);
    if (quitBegun()) {
      console.log('[main] a quit began during the trading lock load; starting nothing');
      return;
    }
    // The owner's production-orders setting (step 11b, KaDesk's decision 51 point 3): loaded here, before the core starts. The saved setting is read back: a clean saved on starts on, anything else off (fluffyfiesta's decision 15, cut 6); the latch, loaded above, stops every order whatever it says.
    // Every change goes to the core and the page; the holder makes its own audit rows (main-audit.ts keeps to the three fixed ones).
    const ordersHolder = createProductionOrdersHolder({
      environment,
      synthetic,
      store: createProductionOrdersStore({ io: createNodeLatchFileIo(), dir: app.getPath('userData'), synthetic }),
      // The page asks its own confirmation before it asks main (Kenning's decision 55), so the holder's confirmation is a yes; the request handler (production-orders-ipc.ts) is its only caller.
      confirm: () => Promise.resolve(true),
      log: (line) => console.log(line), // the holder's lines carry the "[main]" prefix themselves
      audit: createProductionOrdersAudit((r) => auditOutbox.add(r)),
    });
    productionOrdersHolder = ordersHolder;
    let ordersToldCore: boolean | undefined;
    ordersHolder.onChange((state) => {
      if (state.on !== ordersToldCore) {
        ordersToldCore = state.on;
        try {
          supervisor.send({ type: 'production-orders', on: state.on === true });
        } catch {
          console.log('[main] the production orders setting could not be sent to the core');
        }
      }
      try {
        liveWindow()?.webContents.send(PRODUCTION_ORDERS_BROADCAST_CHANNEL, state);
      } catch {
        console.log('[main] the production orders setting could not be sent to the page');
      }
    });
    await ordersHolder.load();
    if (quitBegun()) {
      console.log('[main] a quit began during the production orders load; starting nothing');
      return;
    }
    // The caps' 24-hour lift (step 13b, KaDesk's decision 59 points 5 to 7): never saved, so there is nothing to load and every run starts with the caps on. Each change goes to
    // the core and the page (caps-lift-holder.ts); the latch's listener above ends it (`onLatched`), and the core's `ready` sends it again.
    capsLiftHolder = createCapsLiftHolder({
      tellCore: (until) => supervisor.send({ type: 'caps-lift', until }),
      tellWindow: (state) => liveWindow()?.webContents.send(CAPS_LIFT_BROADCAST_CHANNEL, state),
      tellTray: () => undefined, // the tray no longer shows the lift (Kenning's decision 55); the holder's dep stays until it is dropped there
      isLatched: () => latchHolder?.isLatched() ?? true,
      log: (line) => console.log(line), // the holder's lines carry the "[main]" prefix themselves
    });
    // The kill switch (docs/stopping.md): on the holder, after the load and the quit check, so a start-up a quit overtook builds none.
    // Its order-group trigger and reset (step 8a, KaDesk's decision 30 point 5) sign with the trading key through the key service, looked up at each call:
    // the key service is built after the kill switch, and `resumeAtStart()` may trigger before it exists (a call then counts as a retry).
    const groupCalls = createOrderGroupCalls({ caller: () => keyService, indexOf: (id) => latchHolder?.groupIndex(id), log: (line) => console.log(`[main] ${line}`) });
    // The start-up reset of the groups main holds (Kenning's decision 62), on a clean report from the core: the latch and the groups are looked up at each call.
    orderGroupStartReset = createOrderGroupStartReset({
      latched: () => latchHolder?.isLatched() ?? true,
      groups: () => latchHolder?.groups() ?? [],
      reset: groupCalls.reset,
      log: (line) => console.log(`[main] ${line}`),
    });
    // Main's raw recorder (KaDesk's decision 65 point 2): the calls above go through the key service's fetch, which is wrapped by it once the key service is built, so each trigger
    // and reset is written to main's own raw file after it has returned. Built on its own: one that can't be built never stands in the way of the kill switch or the keys.
    try {
      mainRawRecorder = createMainRawRecorder({
        dataRoot: dataDir,
        environment,
        synthetic,
        log: (line) => console.log(`[main] ${line}`), // fixed phrases only
      });
    } catch {
      mainRawRecorder = undefined;
      console.log('[main] the raw recorder could not be built; the order-group calls are not recorded');
    }
    // The re-arm's check that none of improvedbroccoli's orders rests (step 8b-ii, KaDesk's decision 33): main asks the core, which reads Kalshi. A core that isn't ready
    // answers nothing, so the check is then not made and the re-arm is refused (KaDesk's decision 32 point 3).
    const rests = createRestCheck({
      send: (m) => supervisor.send(m),
      coreReady: () => coreState.state === 'ready' && supervisor.current !== undefined,
      log: (line) => console.log(`[main] ${line}`),
    });
    restCheck = rests;
    const built = createKillSwitch({
      holder,
      triggerGroup: groupCalls.trigger,
      resetGroup: groupCalls.reset,
      // A quit that began during the check ends the re-arm before any reset: the kill switch's own `stop()` comes only at the exit, after the core's
      // shutdown, so the quit is looked at here once the core has answered.
      checkNothingRests: async (groups, signal) => {
        const answer = await rests.check(groups, signal);
        if (quitBegun()) {
          console.log('[main] re-arm check: a quit began during the check; not re-armed');
          return 'unchecked';
        }
        return answer;
      },
      confirmRearm: async () => {
        if (quitBegun()) return 'unavailable'; // a quit has begun: no box, no re-arm
        const win = liveWindow();
        // The page's Re-arm... button focuses the window, so a request that finds it unfocused is not one the owner just made.
        if (!win || !win.isFocused()) return 'unavailable';
        const controller = new AbortController();
        rearmDialog = controller;
        try {
          const { response } = await dialog.showMessageBox(win, {
            type: 'warning',
            title: 'improvedbroccoli',
            message: `Re-arm trading in ${synthetic ? 'SIMULATED ' : ''}PRODUCTION?`,
            detail: 'The kill switch has latched improvedbroccoli: no new order goes until you re-arm. Re-arm only after you have looked at the account and at every order that rests.',
            buttons: ['Cancel', 'Re-arm trading'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            signal: controller.signal, // a quit aborts the box: it then answers as cancelled
          });
          return response === 1 && !quitBegun() ? 'confirmed' : 'cancelled';
        } catch {
          return 'unavailable'; // the box couldn't be shown: not re-armed
        } finally {
          if (rearmDialog === controller) rearmDialog = undefined;
        }
      },
      log: (line) => console.log(`[main] ${line}`),
    });
    killSwitch = built;
    // The core's order-group reports (order-group-reports.ts; step 8b-i): built right after the kill switch, which a trip presses. Looked up at each message.
    orderGroupReports = createOrderGroupReports({
      holder: () => latchHolder,
      send: (m) => supervisor.send(m),
      press: (s, why) => void killSwitch?.press(s, why), // a trip found at start-up carries its reason (Kenning's decision 62)
      log: (line) => console.log(`[main] ${line}`),
    });
    // The audit log gets the latch and the re-arm as the kill switch's state changes (not its first look at start).
    const latchAudit = createLatchAudit((r) => auditOutbox.add(r), built.state().latched);
    // Every change of the state, and every change of the hotkey's status, goes to the main window, as the core's state does, and to the tray.
    const publish = (state: KillSwitchState): void => {
      let composed: KillSwitchState = state; // the kill switch's own state alone if what main adds cannot be read
      try {
        composed = { ...extraKillSwitchState(), ...state }; // the kill switch's own fields last: what main adds never hides or overrides them
      } catch {
        console.log('[main] the hotkey status could not be added to the kill switch state');
      }
      try {
        liveWindow()?.webContents.send(KILL_SWITCH_BROADCAST_CHANNEL, composed);
      } catch {
        console.log('[main] the kill switch state could not be sent to the page');
      }
      try {
        tray?.update(composed, hotkeyStatus());
      } catch {
        console.log('[main] the tray could not be updated');
      }
      try {
        latchAudit.onState(state);
      } catch {
        console.log('[main] the latch could not be given to the audit log');
      }
    };
    built.onState(publish);
    built.resumeAtStart();
    // The global hotkey, then the tray: other ways to press, from outside the window. A failure to build either is logged and never stops the start (the button still works).
    try {
      hotkey = registerKillSwitchHotkey({
        register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
        unregister: (accelerator) => globalShortcut.unregister(accelerator),
        isRegistered: (accelerator) => globalShortcut.isRegistered(accelerator),
        onPress: () => void built.press('hotkey'),
        log: (line) => console.log(`[main] ${line}`),
      });
      hotkey.onStatus(() => publish(built.state()));
    } catch {
      console.log('[main] the kill switch hotkey could not be set up; the button and the tray still work');
    }
    // The tray's first look: the state as it is now (null if it cannot be read) and the hotkey's status.
    let initial: { state: KillSwitchState | null; hotkey: HotkeyStatus } = { state: null, hotkey: 'unavailable' };
    try {
      initial = { state: { ...extraKillSwitchState(), ...built.state() }, hotkey: hotkey?.status() ?? 'unavailable' };
    } catch {
      console.log('[main] the tray could not be given its first look');
    }
    try {
      tray = createKillSwitchTray({
        makeTray: () => new Tray(nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)),
        buildMenu: (template) => Menu.buildFromTemplate(template),
        press: () => void built.press('tray'),
        showWindow: showMainWindow,
        quit: () => app.quit(),
        synthetic,
        initial,
        log: (line) => console.log(`[main] ${line}`),
      });
    } catch {
      console.log('[main] the tray could not be set up; the button and the hotkey still work');
    }
    try {
      publish(built.state()); // the tray's state now that it is built (the page has no window yet); never in the way of the start
    } catch {
      console.log('[main] the kill switch state could not be published at start');
    }
    // The keys: for this run's environment, before the window and the core start (the core's `ready` hands it the read key).
    try {
      keyService = startDesktopKeys({
        environment,
        synthetic,
        ...(mainRawRecorder?.enabled ? { wrapGroupFetch: mainRawRecorder.wrapFetch } : {}),
        origins,
        getMainWindow: liveWindow,
        sendToCore: (message) => supervisor.send(message),
        log: (line) => console.log(`[main] ${line}`),
        // Kalshi's time, by the core's measured offset (0 until it is told one), in whole milliseconds.
        signNow: () => Math.round(Date.now() + kalshiOffsetMs),
      });
    } catch {
      // The keys are then unavailable, but the window and the core still start.
      console.log('[main] the key service could not start; keys are unavailable this run');
    }
    if (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'string') registerAppProtocol();
    createWindow();
    supervisor.start();
    // The computer woke from sleep: the live feed reconnects at once.
    // A lift of the caps whose 24 hours ran out during the sleep ends now: the holder's state looks at the clock (its timer may not count the sleep).
    powerMonitor.on('resume', () => {
      supervisor.send({ type: 'resume' });
      capsLiftHolder?.state();
    });
  }).catch(async () => {
    console.log('[main] start-up failed');
    await logFile.flush(1000); // bounded; the latch's last save and the exit stay adjacent below
    releaseWhatIsHeld(); // the hotkey, the tray, the kill switch's retries and the latch's last save, then the exit at once
    app.exit(1);
  });
}
