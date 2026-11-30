import { describe, expect, it } from 'vitest';
import { REFUSED_DEBUG_TEXT, REFUSED_TLS_TEXT, TLS_SWITCH_NAMES, debugPolicy, mainWindowClose, startDecision, tlsPolicy } from './window-lifecycle';

describe('closing the main window', () => {
  it('starts the quit, which closes any pop-outs with it (the main window is never just hidden)', () => {
    expect(mainWindowClose({ sessionEnding: false, quitting: false })).toBe('quit');
  });

  it('never holds up a session end: log off must not be blocked', () => {
    expect(mainWindowClose({ sessionEnding: true, quitting: false })).toBe('allow');
    expect(mainWindowClose({ sessionEnding: true, quitting: true })).toBe('allow');
  });

  it('lets the window close once a quit is under way (the shutdown is already in hand)', () => {
    expect(mainWindowClose({ sessionEnding: false, quitting: true })).toBe('allow');
  });
});

describe('debugPolicy', () => {
  const env = {} as Record<string, string | undefined>;
  it('refuses a packaged build started with a debugging switch', () => {
    for (const arg of ['--remote-debugging-port=9333', '--remote-debugging-port', '--remote-debugging-pipe', '--inspect', '--inspect=9229', '--inspect-brk=9229', '--remote-allow-origins=*']) {
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', arg], env })).toBe('refuse');
    }
  });

  it('allows it with the explicit override, and always in development', () => {
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', '--remote-debugging-port=9333'], env: { IMPROVEDBROCCOLI_ALLOW_DEBUG: '1' } })).toBe('allow');
    expect(debugPolicy({ isPackaged: false, argv: ['electron', '--remote-debugging-port=9333'], env })).toBe('allow');
  });

  it('refuses every spelling Chromium accepts on Windows: single dash, slash, any case (found by trying them)', () => {
    for (const arg of ['-remote-debugging-port=9333', '/remote-debugging-port=9333', '--Remote-Debugging-Port=9333', '-REMOTE-DEBUGGING-PIPE', '/Inspect=9229', '--INSPECT-BRK', '-inspect', '--debug=5858', '/debug-brk']) {
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', arg], env }), arg).toBe('refuse');
    }
  });

  it('refuses siblings of the listed switches by prefix, since Chromium has more than the list names', () => {
    for (const arg of ['--remote-debugging-io-pipes=3,4', '-remote-debugging-something', '/inspect-wait', '--inspect-publish-uid=http', '--debugger-agent=transport=dt_socket', '--debug-port=5858', '--inspector-theme']) {
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', arg], env }), arg).toBe('refuse');
    }
  });

  it('refuses a switch handed over through ELECTRON_EXTRA_LAUNCH_ARGS, which never appears in argv', () => {
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env: { ELECTRON_EXTRA_LAUNCH_ARGS: '--remote-debugging-port=9333' } })).toBe('refuse');
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env: { ELECTRON_EXTRA_LAUNCH_ARGS: '--disable-gpu   /Remote-Debugging-Pipe' } })).toBe('refuse');
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env: { ELECTRON_EXTRA_LAUNCH_ARGS: '--disable-gpu' } })).toBe('allow');
  });

  it('reads ELECTRON_EXTRA_LAUNCH_ARGS split by a tab or a newline as well as a space', () => {
    for (const sep of ['\t', '\n', '\r\n', ' \t ']) {
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env: { ELECTRON_EXTRA_LAUNCH_ARGS: `--disable-gpu${sep}--inspect=9229` } }), JSON.stringify(sep)).toBe('refuse');
    }
  });

  it('reads a quoted token, with a double or a single quote', () => {
    for (const arg of ['"--inspect=9229"', "'--inspect'", '"/remote-debugging-port=9"', '"-debug"']) {
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', arg], env }), arg).toBe('refuse');
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env: { ELECTRON_EXTRA_LAUNCH_ARGS: `--disable-gpu ${arg}` } }), arg).toBe('refuse');
    }
  });

  it('reads a name written in capitals, with a slash, and with spaces around it, from argv', () => {
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', '  --INSPECT  '], env })).toBe('refuse');
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', '/INSPECT'], env })).toBe('refuse');
  });

  it("also asks Chromium's own parse of the command line", () => {
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env, hasSwitch: (n) => n === 'remote-debugging-port' })).toBe('refuse');
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env, hasSwitch: () => false })).toBe('allow');
  });

  it('does not treat other values of the override as consent', () => {
    for (const v of ['0', 'true', '', 'yes']) {
      expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', '--remote-debugging-port=1'], env: { IMPROVEDBROCCOLI_ALLOW_DEBUG: v } })).toBe('refuse');
    }
  });

  it('allows an ordinary start, and is not fooled by similar words', () => {
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe'], env })).toBe('allow');
    expect(debugPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', '--lang=en-US', '--disable-gpu', 'C:\\inspect-notes.txt', '/some/debug/file.txt', '-remote.txt'], env })).toBe('allow');
  });
});

describe('tlsPolicy', () => {
  const env = {} as Record<string, string | undefined>;
  const packaged = (argv: string[], e: Record<string, string | undefined> = env, hasSwitch?: (n: string) => boolean) =>
    tlsPolicy({ isPackaged: true, argv: ['improvedbroccoli.exe', ...argv], env: e, hasSwitch });

  it('lists the switches that weaken the connection to Kalshi', () => {
    for (const name of [
      'ignore-certificate-errors', 'ignore-certificate-errors-spki-list', 'ignore-urlfetcher-cert-requests', 'allow-insecure-localhost',
      'host-resolver-rules', 'host-rules', 'proxy-server', 'proxy-pac-url', 'proxy-auto-detect',
      'ssl-key-log-file', 'ssl-version-min', 'cipher-suite-blacklist',
      'disable-web-security', 'unsafely-treat-insecure-origin-as-secure', 'no-sandbox',
    ]) {
      expect(TLS_SWITCH_NAMES, name).toContain(name);
    }
  });

  it('refuses every listed switch in every spelling Chromium accepts, with and without a value', () => {
    for (const name of TLS_SWITCH_NAMES) {
      for (const arg of [`--${name}`, `--${name}=x`, `-${name}`, `/${name}=x`, `--${name.toUpperCase()}`, `/${name.toUpperCase()}=x`]) {
        expect(packaged([arg]), arg).toBe('refuse');
      }
    }
  });

  it('refuses a listed switch handed over through ELECTRON_EXTRA_LAUNCH_ARGS', () => {
    for (const name of TLS_SWITCH_NAMES) {
      expect(packaged([], { ELECTRON_EXTRA_LAUNCH_ARGS: `--disable-gpu  --${name}=x` }), name).toBe('refuse');
      expect(packaged([], { electron_extra_launch_args: `/${name.toUpperCase()}` }), name).toBe('refuse');
    }
    expect(packaged([], { ELECTRON_EXTRA_LAUNCH_ARGS: '--disable-gpu' })).toBe('allow');
  });

  it('reads ELECTRON_EXTRA_LAUNCH_ARGS split by a tab or a newline as well as a space', () => {
    for (const sep of ['\t', '\n', '\r\n', ' \t ']) {
      expect(packaged([], { ELECTRON_EXTRA_LAUNCH_ARGS: `--disable-gpu${sep}--no-sandbox` }), JSON.stringify(sep)).toBe('refuse');
    }
  });

  it('reads a quoted token, with a double or a single quote', () => {
    for (const arg of ['"--no-sandbox"', "'--no-sandbox'", '"--proxy-server=http://p"', '"/HOST-RULES=x"', "'-ignore-certificate-errors'"]) {
      expect(packaged([arg]), arg).toBe('refuse');
      expect(packaged([], { ELECTRON_EXTRA_LAUNCH_ARGS: `--disable-gpu ${arg}` }), arg).toBe('refuse');
    }
    expect(packaged(['"--disable-gpu"', "'--lang=en-US'"])).toBe('allow');
  });

  it('reads a name written in capitals, with a slash, and with spaces around it, from argv', () => {
    expect(packaged(['  --NO-SANDBOX  '])).toBe('refuse');
    expect(packaged(['/NO-SANDBOX'])).toBe('refuse');
  });

  it('refuses the net log, protocol ceiling, and sandbox and isolation siblings', () => {
    for (const name of [
      'ssl-version-max', 'ssl-version-fallback-min', 'log-net-log', 'net-log-capture-mode',
      'disable-gpu-sandbox', 'allow-no-sandbox-job', 'disable-site-isolation-trials', 'disable-site-isolation-for-policy',
      'allow-running-insecure-content', 'test-type',
    ]) {
      expect(TLS_SWITCH_NAMES, name).toContain(name);
      expect(packaged([`--${name}=x`]), name).toBe('refuse');
    }
  });

  it('refuses the switches that set features, field trials or script flags by name', () => {
    for (const name of ['disable-features', 'enable-features', 'js-flags', 'force-fieldtrials']) {
      expect(TLS_SWITCH_NAMES, name).toContain(name);
      expect(packaged([`--${name}=X`]), name).toBe('refuse');
      expect(packaged([], { ...env, IMPROVEDBROCCOLI_ALLOW_DEBUG: '1' }, (n) => n === name), name).toBe('refuse');
    }
  });

  it('does not list the file-access switch Electron puts on its own command line, so a plain packaged start is allowed', () => {
    expect(TLS_SWITCH_NAMES).not.toContain('allow-file-access-from-files');
    // What Chromium's parse reports on a plain start of Electron 45.2.3 (probed 2026-11-17).
    expect(packaged([], {}, (n) => n === 'allow-file-access-from-files')).toBe('allow');
  });

  it("refuses a listed switch Chromium's own parse reports", () => {
    for (const name of TLS_SWITCH_NAMES) {
      expect(packaged([], env, (n) => n === name), name).toBe('refuse');
    }
    expect(packaged([], env, () => false)).toBe('allow');
  });

  it('refuses a packaged build with SSLKEYLOGFILE set, in any case, and allows an empty value', () => {
    expect(packaged([], { SSLKEYLOGFILE: 'C:\\keys.log' })).toBe('refuse');
    expect(packaged([], { sslkeylogfile: 'C:\\keys.log' })).toBe('refuse');
    expect(packaged([], { SslKeyLogFile: 'x' })).toBe('refuse');
    expect(packaged([], { SSLKEYLOGFILE: '' })).toBe('allow');
    expect(packaged([], { SSLKEYLOGFILE: undefined })).toBe('allow');
  });

  it('is not lifted by IMPROVEDBROCCOLI_ALLOW_DEBUG: no debugging need justifies weakening TLS', () => {
    const e = { IMPROVEDBROCCOLI_ALLOW_DEBUG: '1' };
    expect(packaged(['--ignore-certificate-errors'], e)).toBe('refuse');
    expect(packaged(['--proxy-server=http://p'], e)).toBe('refuse');
    expect(packaged([], { ...e, SSLKEYLOGFILE: 'x' })).toBe('refuse');
    expect(packaged([], { ...e, ELECTRON_EXTRA_LAUNCH_ARGS: '--no-sandbox' })).toBe('refuse');
    expect(packaged([], e, (n) => n === 'host-rules')).toBe('refuse');
  });

  it('allows every development run, whatever it is given', () => {
    expect(tlsPolicy({ isPackaged: false, argv: ['electron', '--ignore-certificate-errors', '--proxy-server=x'], env: { SSLKEYLOGFILE: 'x', ELECTRON_EXTRA_LAUNCH_ARGS: '--no-sandbox' }, hasSwitch: () => true })).toBe('allow');
  });

  it('allows a clean packaged start, an unrelated switch, and a value that only contains a listed name', () => {
    expect(packaged([])).toBe('allow');
    expect(packaged(['--disable-gpu', '--lang=en-US'])).toBe('allow');
    expect(packaged(['--lang=proxy-server', '--user-data-dir=C:\\no-sandbox\\host-rules', 'C:\\proxy-server.txt', '--other=--no-sandbox'])).toBe('allow');
    expect(packaged([], { PATH: 'C:\\bin', IMPROVEDBROCCOLI_SYNTHETIC: '1' })).toBe('allow');
    // only a whole listed name is refused, not the start of one
    expect(packaged(['--proxy', '--ignore', '--ssl', '--no', '--host'])).toBe('allow');
  });
});

describe('startDecision', () => {
  const env = {} as Record<string, string | undefined>;
  const decide = (isPackaged: boolean, argv: string[], e: Record<string, string | undefined> = env, hasSwitch?: (n: string) => boolean) =>
    startDecision({ isPackaged, argv: ['improvedbroccoli.exe', ...argv], env: e, hasSwitch });

  it('allows a clean packaged start', () => {
    expect(decide(true, [])).toBe('allow');
    expect(decide(true, ['--disable-gpu'], env, () => false)).toBe('allow');
  });

  it('answers debug for a debugging switch, from argv, the environment and Chromium own parse', () => {
    expect(decide(true, ['--inspect=9229'])).toBe('debug');
    expect(decide(true, [], { ELECTRON_EXTRA_LAUNCH_ARGS: '--remote-debugging-port=9' })).toBe('debug');
    expect(decide(true, [], env, (n) => n === 'inspect')).toBe('debug');
  });

  it('answers tls for a setting that weakens the connection, from argv, the environment and Chromium own parse', () => {
    expect(decide(true, ['--ignore-certificate-errors'])).toBe('tls');
    expect(decide(true, [], { SSLKEYLOGFILE: 'C:\\keys.log' })).toBe('tls');
    expect(decide(true, [], { ELECTRON_EXTRA_LAUNCH_ARGS: '--no-sandbox' })).toBe('tls');
    expect(decide(true, [], env, (n) => n === 'host-rules')).toBe('tls');
  });

  it('checks the debugging switch first: a start with both answers debug', () => {
    expect(decide(true, ['--no-sandbox', '--inspect'])).toBe('debug');
    expect(decide(true, ['--inspect'], { SSLKEYLOGFILE: 'x' })).toBe('debug');
  });

  it('lets IMPROVEDBROCCOLI_ALLOW_DEBUG lift only the debugging refusal', () => {
    const e = { IMPROVEDBROCCOLI_ALLOW_DEBUG: '1' };
    expect(decide(true, ['--inspect'], e)).toBe('allow');
    expect(decide(true, ['--inspect', '--no-sandbox'], e)).toBe('tls');
  });

  it('allows every development run', () => {
    expect(decide(false, ['--inspect', '--no-sandbox'], { SSLKEYLOGFILE: 'x' }, () => true)).toBe('allow');
  });

  it('has fixed refusal texts that say what stopped improvedbroccoli and what to do, and name no value', () => {
    expect(REFUSED_DEBUG_TEXT).toMatch(/debugging switch/);
    expect(REFUSED_DEBUG_TEXT).toMatch(/without it/);
    expect(REFUSED_TLS_TEXT).toMatch(/weakens the connection to Kalshi/);
    expect(REFUSED_TLS_TEXT).toMatch(/without it/);
    expect(REFUSED_DEBUG_TEXT).not.toBe(REFUSED_TLS_TEXT);
    for (const text of [REFUSED_DEBUG_TEXT, REFUSED_TLS_TEXT]) expect(text).not.toMatch(/--|=|sandbox|inspect-|SSLKEYLOGFILE/i);
  });
});
