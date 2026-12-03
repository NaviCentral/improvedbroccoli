/**
 * improvedbroccoli's main process (docs/desktop.md). It starts nothing until the start-up gates pass, serves the page, opens the main window
 * and, when the page asks, the side panel's pop-out (decision 54: the same page in its panel mode, with its own data channel), keeps the core
 * (a utility process) alive, hands the core the owner's read key (the key service, built when the app is ready, in
 * electron-keys.ts), writes the log file, answers the page's ledger export, records file and alerts, and ends everything cleanly: a quit
 * during a key setup asks first. The app places no orders (decision 53): the owner trades on Kalshi's own site.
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
  net,
  powerMonitor,
  protocol,
  screen,
  shell,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import type { CoreToMain, DataPage, Environment } from '@improvedbroccoli/protocol';
import { coreForkOptions } from './core-env';
import { CoreStateTracker } from './core-state';
import { forkCore } from './core-fork';
import { CoreSupervisor, type ChildLike } from './core-supervisor';
import { startDesktopKeys } from './electron-keys';
import { createRecordsFile, nodeRecordsFileFs, registerRecordsFileHandlers } from './records-file';
import { createLedgerExport, nodeLedgerExportFs, registerLedgerExportHandlers, writeXlsxWithLibrary } from './ledger-export';
import { createLogFile, improvedbroccoliLogDir, teeConsole } from './log-file';
import { createAlerter, registerAlertHandler } from './alert';
import { nodeRemoveFile, removeLegacyOrderFiles } from './legacy-order-files';
import { showEditMenu } from './edit-menu';
import { createPauseState, PAUSE_BROADCAST_CHANNEL, registerPauseHandlers } from './pause-state';
import type { KeyService } from './key-service';
import { PANEL_WINDOW_FILE, PANEL_WINDOW_MIN, placePanel, readPanelWindowState, writePanelWindowState, type PanelWindowState } from './panel-window';
import { ENVIRONMENT_SWITCH, PANEL_WINDOW_SWITCH, SYNTHETIC_SWITCH } from './preload-args';
import { waitForFlush } from './quit-flush';
import { createQuitGate } from './quit-gate';
import { RestartPolicy } from './restart-policy';
import { ShutdownCoordinator, type ShutdownReason } from './shutdown';
import { isAllowedNavigation, isExternalLink, isTrustedMainEvent, resolveAppFile, type Origins } from './url-guard';
import { mainWindowClose, REFUSED_DEBUG_TEXT, REFUSED_TLS_TEXT, startDecision } from './window-lifecycle';

/** The Kalshi environment of this run: production always (Kenning's decision 24), even in development. It goes to the core in `init` and to the preload on the window's command line. */
const environment: Environment = 'production';

const APP_SCHEME = 'improvedbroccoli';
const APP_HOST = 'app';
const WINDOW_BACKGROUND = '#222222';
/** The most a quit waits for the page to flush what it holds (docs/desktop.md, "Shutting down"). */
const FLUSH_CAP_MS = 1000;
/** How long the pop-out's place waits after its last move or resize before it is saved. */
const PANEL_SAVE_MS = 500;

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
  /** The key service (docs/desktop.md, "Keys"): built when the app is ready, before the window and the core start. */
  let keyService: KeyService | undefined;
  /** Whether the main window's page has finished loading: a data port goes only to a loaded page. */
  let pageLoaded = false;
  let sessionEnding = false;
  let flushing = false;
  /** Resolves the core's side of the shutdown question: confirmed, or gone. */
  let coreShutdownDone: (() => void) | undefined;

  /** The side panel's pop-out (decision 54's 167a): at most one, opened and closed at the main window's page's asking, or closed by the owner. */
  let panelWindow: BrowserWindow | undefined;
  /** Whether the pop-out's page has finished loading: a data port goes only to a loaded page. */
  let panelLoaded = false;
  /** Whether the pop-out is open and where it was last: what `panel-window.json` holds. */
  let panelState: PanelWindowState = { open: false, bounds: null };
  const panelFile = path.join(dataDir, PANEL_WINDOW_FILE);

  const liveWindow = (): BrowserWindow | undefined => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);
  const livePanel = (): BrowserWindow | undefined => (panelWindow && !panelWindow.isDestroyed() ? panelWindow : undefined);

  /**
   * Whether an IPC message came from the main window's own page (docs/desktop.md, "Windows and pages"): the same tested check the key
   * handlers use (a main frame is one with no parent; a destroyed window is never trusted).
   */
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => isTrustedMainEvent(event, liveWindow(), origins);
  /** The same check for the pop-out's page, which may ask only for the core's state and to close itself. */
  const trustedPanel = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => isTrustedMainEvent(event, livePanel(), origins);

  // ---- The core's state, for the page ----------------------------------------------------------

  // Both windows' pages show the core's state (each has its own data channel, and its row waits on the core).
  const coreState = new CoreStateTracker((state) => {
    console.log(`[main] core ${state}`);
    liveWindow()?.webContents.send('improvedbroccoli:core-state', state);
    livePanel()?.webContents.send('improvedbroccoli:core-state', state);
  });
  ipcMain.handle('improvedbroccoli:core-state-get', (event) => (trusted(event) || trustedPanel(event) ? coreState.state : undefined));

  // Kalshi's pause as the core last read it, for the page's marker (KaDesk's decision 43 point 5): unknown until a core says, and again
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

  // ---- The core (docs/desktop.md, "Core supervision") ---------------------------------------------

  /**
   * Hands the core and a window's page the two ends of a new data channel, if both are there and no shutdown has begun. Each window has its
   * own (decision 54): the core replaces only that window's.
   */
  function attachDataPort(page: DataPage, core: ChildLike | undefined): void {
    const [win, loaded] = page === 'main' ? [liveWindow(), pageLoaded] : [livePanel(), panelLoaded];
    if (coordinator.started || !core || !win || !loaded) return;
    const { port1, port2 } = new MessageChannelMain();
    core.postMessage({ type: 'attach-data-port', page }, [port2]);
    win.webContents.postMessage('improvedbroccoli:data-port', null, [port1]);
  }

  const supervisor = new CoreSupervisor({
    // `init` is the first message at every core start, then the data port, then the state; a child that any of them fails on is killed.
    fork: () =>
      forkCore({
        // A packaged core gets the parent's environment with the variables that weaken or reroute TLS emptied (core-env.ts); a development run keeps process.env.
        // The core takes no arguments.
        spawn: () =>
          utilityProcess.fork(path.join(__dirname, 'core.cjs'), [], coreForkOptions(app.isPackaged, process.env)) as unknown as ChildLike,
        init: { type: 'init', environment, dataDir, synthetic },
        // A core that starts (or restarts) gets a channel to each window's loaded page.
        attach: (core) => {
          attachDataPort('main', core);
          attachDataPort('panel', core);
        },
        started: () => coreState.set('starting'),
      }),
    policy: new RestartPolicy(),
    log: (line) => console.log(`[main] ${line}`),
    onMessage: handleCoreMessage,
    onExit: (_code, next) => {
      coreShutdownDone?.(); // a core that exits during a shutdown has nothing more to confirm
      keyService?.onCoreGone();
      pauseState.reset(); // the next core says the pause afresh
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
      case 'pause-status':
        pauseState.set(msg.status); // anything but one of the four words is taken as unknown
        break;
      default:
        break; // `pong` is the supervisor's
    }
  }

  // ---- Shutting down (docs/desktop.md, "Shutting down") ---------------------------------------------

  const coordinator = new ShutdownCoordinator({
    askCore: () =>
      new Promise<void>((resolve) => {
        coreShutdownDone = resolve;
        if (!supervisor.current) return resolve(); // no core to ask
        supervisor.send({ type: 'shutdown' });
      }).finally(() => logFile.flush()), // the log file's queued lines, after the core has confirmed its shutdown (even if that failed); bounded, never rejects
    exit: () => {
      console.log('[main] exiting');
      // Every quit ends here, a session end included.
      supervisor.kill();
      app.exit(0);
    },
  });

  function beginShutdown(reason: ShutdownReason): void {
    if (!coordinator.started || reason === 'session-end') console.log(`[main] shutdown requested (${reason})`);
    if (!quitBegun()) flushPanelState(); // a session end: the user's quit wrote it as it began
    if (reason === 'session-end') sessionEnding = true;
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
    flushPanelState();
    flushing = true;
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
   * Guards every page improvedbroccoli opens (the main window and the side panel's pop-out), not just the first: it may navigate only to its one page
   * (a sub-frame included), a redirect is held to the same rule, and a new window is never opened, except that an https link goes to
   * the system browser. Registered before any window exists.
   */
  app.on('web-contents-created', (_event, contents) => {
    const guard = (event: { preventDefault(): void; url: string }) => {
      if (!isAllowedNavigation(event.url, origins)) event.preventDefault();
    };
    contents.on('will-navigate', guard);
    contents.on('will-frame-navigate', guard);
    contents.on('will-redirect', guard);
    contents.setWindowOpenHandler(({ url }) => {
      if (isExternalLink(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
  });

  /**
   * A window's page settings, the same for both windows but for the window switch. The preload reads the switches: it exposes the
   * environment to the page and, without exactly `production`, exposes nothing; the synthetic switch only in a synthetic run, so the page
   * says SIMULATED KALSHI even while the key status is unknown; the window switch only on the pop-out, so its page draws the side panel alone.
   */
  function webPreferences(page: DataPage): Electron.WebPreferences {
    return {
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: [`${ENVIRONMENT_SWITCH}${environment}`, ...(synthetic ? [SYNTHETIC_SWITCH] : []), ...(page === 'panel' ? [PANEL_WINDOW_SWITCH] : [])],
      devTools: !app.isPackaged,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    };
  }

  /** The page's address, the same for both windows. */
  const pageUrl = (): string => (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === 'string' ? MAIN_WINDOW_VITE_DEV_SERVER_URL : `${APP_SCHEME}://${APP_HOST}/index.html`);

  function createWindow(): void {
    // A packaged build has no menu, so no development tools through it (the window's `devTools` is off too).
    if (app.isPackaged) Menu.setApplicationMenu(null);
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      title: 'improvedbroccoli',
      backgroundColor: WINDOW_BACKGROUND,
      show: false, // shown below, maximized, so the page gets the whole screen at once
      webPreferences: webPreferences('main'),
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
      attachDataPort('main', supervisor.current);
    });
    // Failures are logged as fixed lines: never the address or a path.
    contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
      if (isMainFrame) console.log(`[main] the page did not load (code ${errorCode})`);
    });
    contents.on('render-process-gone', (_event, details) => {
      pageLoaded = false;
      console.log(`[main] the page's process ended (${details.reason})`);
    });

    win.loadURL(pageUrl()).catch(() => console.log('[main] the page could not be loaded'));
  }

  // ---- The side panel's pop-out (decision 54's 167a; docs/desktop.md, "Windows and pages") -----------------------------------------

  /** Tells the main window's page whether the panel is popped out, so it draws the panel docked or leaves it to the pop-out. */
  const tellPanelState = (): void => liveWindow()?.webContents.send('improvedbroccoli:panel-state', livePanel() !== undefined);

  let panelSaveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Saves whether the pop-out is open and where it is, after `delayMs`. Not once a quit has begun: it is left as it was, open, for the next start. */
  const savePanelState = (delayMs: number): void => {
    if (panelSaveTimer !== undefined) clearTimeout(panelSaveTimer);
    panelSaveTimer = setTimeout(() => {
      panelSaveTimer = undefined;
      if (!quitBegun()) void writePanelWindowState(panelFile, panelState, (line) => console.log(`[main] ${line}`));
    }, delayMs);
  };
  /** A quit begins: a save still waiting (a move or resize just before) is written now, so the pop-out opens where it was left. */
  const flushPanelState = (): void => {
    if (panelSaveTimer === undefined) return;
    clearTimeout(panelSaveTimer);
    panelSaveTimer = undefined;
    void writePanelWindowState(panelFile, panelState, (line) => console.log(`[main] ${line}`));
  };

  /**
   * Opens the pop-out, or brings it forward when it is open (minimized included): where it was last when that is still on a screen, else on
   * the screen the main window isn't on. Its page is the main window's, in its panel mode, with a data channel of its own. Not while quitting.
   */
  function openPanel(): void {
    if (quitBegun()) return;
    const open = livePanel();
    if (open) {
      if (open.isMinimized()) open.restore();
      open.show();
      open.focus();
      return;
    }
    const main = liveWindow();
    const mainScreen = (main ? screen.getDisplayMatching(main.getBounds()) : screen.getPrimaryDisplay()).workArea;
    const bounds = placePanel(panelState.bounds, screen.getAllDisplays().map((d) => d.workArea), mainScreen);
    const win = new BrowserWindow({
      ...bounds,
      minWidth: PANEL_WINDOW_MIN.width,
      minHeight: PANEL_WINDOW_MIN.height,
      title: 'improvedbroccoli panel',
      backgroundColor: WINDOW_BACKGROUND,
      show: false,
      webPreferences: webPreferences('panel'),
    });
    panelWindow = win;
    panelState = { open: true, bounds };
    savePanelState(0);
    const contents = win.webContents;
    win.once('ready-to-show', () => win.show());
    // Its own title, not the page's: the same page names both windows, and the owner tells them apart by it (the taskbar, Alt+Tab).
    win.on('page-title-updated', (event) => event.preventDefault());
    // Where it is, after each move or resize; a minimized or maximized window's bounds aren't its place.
    const remember = (): void => {
      if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
      panelState = { open: true, bounds: win.getBounds() };
      savePanelState(PANEL_SAVE_MS);
    };
    win.on('moved', remember);
    win.on('resized', remember);
    // Closing the pop-out docks the panel back in the main window. A quit closes it with the main window and leaves it marked open, so it
    // opens again at the next start.
    win.on('closed', () => {
      panelWindow = undefined;
      panelLoaded = false;
      if (quitBegun()) return;
      panelState = { ...panelState, open: false };
      savePanelState(0);
      tellPanelState();
    });
    contents.on('context-menu', (_event, params) =>
      showEditMenu(params, (items) => Menu.buildFromTemplate(items).popup({ window: win }), (line) => console.log(`[main] ${line}`)),
    );
    contents.on('did-start-loading', () => {
      panelLoaded = false;
    });
    contents.on('did-finish-load', () => {
      panelLoaded = true;
      attachDataPort('panel', supervisor.current);
    });
    contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
      if (isMainFrame) console.log(`[main] the pop-out's page did not load (code ${errorCode})`);
    });
    contents.on('render-process-gone', (_event, details) => {
      panelLoaded = false;
      console.log(`[main] the pop-out's process ended (${details.reason})`);
    });
    win.loadURL(pageUrl()).catch(() => console.log("[main] the pop-out's page could not be loaded"));
    tellPanelState();
  }

  // The main window's page pops the panel out, docks it back, and asks whether it is out; the pop-out's page may only dock itself.
  ipcMain.on('improvedbroccoli:panel:open', (event) => {
    if (trusted(event)) openPanel();
  });
  ipcMain.on('improvedbroccoli:panel:close', (event) => {
    if (trusted(event) || trustedPanel(event)) livePanel()?.close();
  });
  ipcMain.handle('improvedbroccoli:panel:state', (event) => (trusted(event) ? livePanel() !== undefined : undefined));


  // ---- App lifecycle --------------------------------------------------------------------------

  /** Shows, restores and focuses the main window (a second start). Not while quitting. */
  function showMainWindow(): void {
    const win = liveWindow();
    if (coordinator.started || !win) return; // not while quitting
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  app.on('second-instance', showMainWindow);

  app.whenReady().then(() => {
    // A quit (or a session end) that began before start-up: start nothing, so no key handling, window or core is left to stop.
    if (quitBegun()) {
      console.log('[main] a quit began before start-up finished; starting nothing');
      return;
    }
    console.log(`[main] environment ${environment}`);
    // The keys: for this run's environment, before the window and the core start (the core's `ready` hands it the read key).
    try {
      keyService = startDesktopKeys({
        environment,
        synthetic,
        origins,
        getMainWindow: liveWindow,
        sendToCore: (message) => supervisor.send(message),
        log: (line) => console.log(`[main] ${line}`),
      });
    } catch {
      // The keys are then unavailable, but the window and the core still start.
      console.log('[main] the key service could not start; keys are unavailable this run');
    }
    // The order path's files from before decision 53 (legacy-order-files.ts): deleted at each start, a best effort that never holds the start up.
    void removeLegacyOrderFiles(app.getPath('userData'), nodeRemoveFile, (line) => console.log(`[main] ${line}`));
    if (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'string') registerAppProtocol();
    createWindow();
    supervisor.start();
    // The pop-out opens again if it was open when improvedbroccoli last quit.
    // A pop-out the page opened before the file was read keeps its own state.
    void readPanelWindowState(panelFile).then((saved) => {
      if (livePanel()) return;
      panelState = saved;
      if (saved.open) openPanel();
    });
    // The computer woke from sleep: the live feed reconnects at once.
    powerMonitor.on('resume', () => supervisor.send({ type: 'resume' }));
  }).catch(async () => {
    console.log('[main] start-up failed');
    await logFile.flush(1000); // bounded
    app.exit(1);
  });
}
