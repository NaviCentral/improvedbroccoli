/**
 * The environment the core starts with in a packaged build (docs/desktop.md, "Windows and pages"). The core is a child of the main
 * process and would otherwise inherit every variable the app was started with, including those that weaken or reroute its TLS
 * connections to Kalshi.
 */

/**
 * The variables the core never inherits in a packaged build. A probe of Electron 45.2.3 (2026-11-17) showed that a given `env` replaces
 * the child's environment, so a name left out never reaches the core. A dropped name that is present is still passed on as an empty
 * string, so the rule would hold if a later Electron merged instead: the empty value would override the parent's. An empty value is
 * harmless for every name here (an empty NODE_TLS_REJECT_UNAUTHORIZED is not '0', and empty proxy and certificate variables are unset);
 * on Windows it arrives as unset, since Windows has no empty variables.
 */
export const CORE_ENV_DROPPED: readonly string[] = [
  // Turn off or extend the certificate checks, or log the session keys.
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'SSLKEYLOGFILE',
  // Route the core's connections through a proxy (Node 24 honours the proxy variables when NODE_USE_ENV_PROXY is set).
  'NODE_USE_ENV_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  // Already ignored by the packaged build's fuse; dropped here as well.
  'NODE_OPTIONS',
  // Point Node or OpenSSL at another certificate store. They may be inert in Electron's Node (unverified); dropped to be safe.
  'NODE_USE_SYSTEM_CA',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENSSL_CONF',
];

const DROPPED = new Set<string>(CORE_ENV_DROPPED.map((name) => name.toLowerCase()));

/**
 * The environment the core starts with in a packaged build: the parent's, with each variable that would weaken TLS or route the core's
 * connections set to an empty string under its own spelling (see CORE_ENV_DROPPED for why it is emptied and not only left out). A dropped
 * name the input does not hold stays absent.
 */
export function coreEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    // Windows environment names are case-insensitive, so `https_proxy` goes too.
    if (DROPPED.has(key.toLowerCase())) {
      out[key] = '';
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * The options for forking the core. A packaged build gives it the cleaned environment; a development run leaves `env` out, so the core
 * keeps the parent's (`process.env`, the default).
 */
export function coreForkOptions(
  isPackaged: boolean,
  env: Record<string, string | undefined>,
): { serviceName: 'improvedbroccoli core'; env?: Record<string, string> } {
  return isPackaged ? { serviceName: 'improvedbroccoli core', env: coreEnvironment(env) } : { serviceName: 'improvedbroccoli core' };
}
