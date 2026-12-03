/**
 * The window lifecycle (docs/desktop.md, "Windows and pages"), as pure decisions so they are tested without Electron.
 *
 * Closing the main window quits improvedbroccoli, and the side panel's pop-out (decision 54) closes with it, when it is open: the main
 * window is never just hidden. Closing the pop-out alone docks the panel back (main.ts). A session end (log off, restart, shutdown) and a quit already under way are never held up by any
 * of this.
 *
 * A quit is held only for one kind of unfinished work: a key setup in progress, which asks first (quit-gate.ts, reached through
 * `requestUserQuit` in main.ts, which every `quit` from `mainWindowClose` comes to). Any further check belongs in that gate.
 */
export type CloseAction = 'allow' | 'quit';

export function mainWindowClose(s: { sessionEnding: boolean; quitting: boolean }): CloseAction {
  // The window really closes: the quit, or the session end, is already in hand.
  if (s.sessionEnding || s.quitting) return 'allow';
  return 'quit';
}

/**
 * Chromium's debugging switches let any local process run code in the window. A packaged build, which will hold keys,
 * refuses to start with them unless IMPROVEDBROCCOLI_ALLOW_DEBUG=1 is set (docs/desktop.md, "Windows and pages"). Development runs are unaffected.
 *
 * Chromium's Windows command-line parser accepts `--name`, `-name` and `/name`, and lowercases the name, so every one of
 * those spellings must be caught (the first version matched only the lower-case `--` form: tested, and it let the others
 * through). The switches Electron adds from `ELECTRON_EXTRA_LAUNCH_ARGS` are in the environment, not in argv, so that
 * variable is read too, and main also asks Chromium's own parse (`hasSwitch`).
 */
/** A switch whose name starts with one of these is refused too: Chromium has siblings of the listed names. */
export const DEBUG_SWITCH_PREFIXES = ['remote-debugging-', 'inspect', 'debug'] as const;

export const DEBUG_SWITCH_NAMES = [
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-allow-origins',
  'inspect',
  'inspect-brk',
  'inspect-port',
  'inspect-publish-uid',
  'debug',
  'debug-brk',
] as const;

/**
 * `--Remote-Debugging-Port=9` or `/remote-debugging-port` -> `remote-debugging-port`; anything that isn't a switch -> ''. A quote in front
 * of the token (`"--no-sandbox"`) is stripped, and a name stops at a quote, so a quoted token is read as the switch it holds.
 */
function switchName(arg: string): string {
  const m = /^(?:--|-|\/)([^=\s"']+)/.exec(arg.trim().replace(/^["']+/, ''));
  return m ? m[1]!.toLowerCase() : '';
}

export function debugPolicy(a: {
  isPackaged: boolean;
  argv: readonly string[];
  env: Record<string, string | undefined>;
  /** Chromium's own parse of the command line (`app.commandLine.hasSwitch`). */
  hasSwitch?: (name: string) => boolean;
}): 'allow' | 'refuse' {
  if (!a.isPackaged || a.env.IMPROVEDBROCCOLI_ALLOW_DEBUG === '1') return 'allow';
  const extra = (a.env.ELECTRON_EXTRA_LAUNCH_ARGS ?? '').split(/\s+/).filter(Boolean);
  const names = [...a.argv, ...extra].map(switchName).filter(Boolean);
  const found =
    names.some((n) => DEBUG_SWITCH_NAMES.includes(n as never) || DEBUG_SWITCH_PREFIXES.some((p) => n.startsWith(p))) ||
    (a.hasSwitch ? DEBUG_SWITCH_NAMES.some((name) => a.hasSwitch!(name)) : false);
  return found ? 'refuse' : 'allow';
}

/**
 * Chromium switches that weaken the connection to Kalshi or send it somewhere else. A packaged build refuses to start with any of them
 * and nothing lifts the refusal, IMPROVEDBROCCOLI_ALLOW_DEBUG included: no debugging need justifies weakening TLS. The list was written from
 * memory and is a denylist, not checked against Chromium's source; add a switch here when one is found, never to make a start succeed.
 * Before a switch is added, check that Electron does not put it on its own command line (Chromium's parse would then refuse every start).
 */
export const TLS_SWITCH_NAMES = [
  // Turn off or loosen the checks on a server's certificate.
  'ignore-certificate-errors', 'ignore-certificate-errors-spki-list', 'ignore-urlfetcher-cert-requests', 'allow-insecure-localhost',
  // Send names to other addresses, so a connection can end at a server that is not Kalshi's.
  'host-resolver-rules', 'host-rules',
  // Route the traffic through a proxy, which sees what a TLS connection is meant to hide.
  'proxy-server', 'proxy-pac-url', 'proxy-auto-detect',
  // Write the session keys to a file, which lets anyone holding the file read the traffic.
  'ssl-key-log-file',
  // Allow older protocol versions or weaker ciphers.
  'ssl-version-min', 'cipher-suite-blacklist',
  // Set the highest protocol version, or allow a fall back to an older one.
  'ssl-version-max', 'ssl-version-fallback-min',
  // Write a net log, which can hold the requests and responses, including the key setup's responses.
  'log-net-log', 'net-log-capture-mode',
  // Switch off the browser's same-origin and secure-origin rules.
  'disable-web-security', 'unsafely-treat-insecure-origin-as-secure',
  // Remove the sandbox that contains a compromised page.
  'no-sandbox',
  // Siblings of the sandbox and the isolation between sites and files: each lets a compromised page reach more than its own.
  'disable-gpu-sandbox', 'allow-no-sandbox-job', 'disable-site-isolation-trials', 'disable-site-isolation-for-policy',
  'allow-running-insecure-content', 'test-type',
  // Switch Chromium's features, field trials or script engine flags by name, which can turn protections off; a packaged improvedbroccoli has no
  // use for them (the owner's choice, 2026-11-17). Electron 45.2.3 puts none of them on its own command line (a probe, 2026-11-17).
  'disable-features', 'enable-features', 'js-flags', 'force-fieldtrials',
  // Not `allow-file-access-from-files`: Electron 45.2.3 puts it on its own command line at every start (a probe, 2026-11-17), so
  // Chromium's parse always reports it and listing it refused every packaged start. The page is served from the app's own scheme, not
  // file://, and the file-protocol fuse grants file pages nothing extra.
] as const;

/** The values of the environment variables with this name, matched without regard to case (Windows names are case-insensitive). */
function envValues(env: Record<string, string | undefined>, name: string): string[] {
  const want = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) if (key.toLowerCase() === want && value !== undefined) values.push(value);
  return values;
}

/**
 * Whether a packaged build may start with the switches and environment it was given. A development run is always allowed. A packaged
 * build refuses any switch in TLS_SWITCH_NAMES (found the same way debugPolicy finds its switches: argv, ELECTRON_EXTRA_LAUNCH_ARGS
 * and Chromium's own parse) and a non-empty SSLKEYLOGFILE, which makes Node and Chromium log TLS session keys.
 */
export function tlsPolicy(a: {
  isPackaged: boolean;
  argv: readonly string[];
  env: Record<string, string | undefined>;
  /** Chromium's own parse of the command line (`app.commandLine.hasSwitch`). */
  hasSwitch?: (name: string) => boolean;
}): 'allow' | 'refuse' {
  if (!a.isPackaged) return 'allow';
  if (envValues(a.env, 'SSLKEYLOGFILE').some((v) => v !== '')) return 'refuse';
  const extra = envValues(a.env, 'ELECTRON_EXTRA_LAUNCH_ARGS').flatMap((v) => v.split(/\s+/)).filter(Boolean);
  const names = [...a.argv, ...extra].map(switchName).filter(Boolean);
  const found = names.some((n) => TLS_SWITCH_NAMES.includes(n as never)) || (a.hasSwitch ? TLS_SWITCH_NAMES.some((name) => a.hasSwitch!(name)) : false);
  return found ? 'refuse' : 'allow';
}

/** What the start-up gate shows when a debugging switch stopped improvedbroccoli. It never names the value. */
export const REFUSED_DEBUG_TEXT =
  'improvedbroccoli did not start because a debugging switch was set. A debugging switch lets other programs on this computer run code inside improvedbroccoli. Start improvedbroccoli without it.';

/** What the start-up gate shows when a setting that weakens the connection to Kalshi stopped improvedbroccoli. It never names the value. */
export const REFUSED_TLS_TEXT =
  'improvedbroccoli did not start because a setting that weakens the connection to Kalshi was set. Start improvedbroccoli without it.';

/**
 * The start-up gate's decision: a debugging switch stops a packaged build first, then a setting that weakens the connection to Kalshi,
 * and otherwise the start goes on. The debug check comes first, so a start with both shows the debugging text.
 */
export function startDecision(a: {
  isPackaged: boolean;
  argv: readonly string[];
  env: Record<string, string | undefined>;
  hasSwitch?: (name: string) => boolean;
}): 'debug' | 'tls' | 'allow' {
  if (debugPolicy(a) === 'refuse') return 'debug';
  if (tlsPolicy(a) === 'refuse') return 'tls';
  return 'allow';
}
