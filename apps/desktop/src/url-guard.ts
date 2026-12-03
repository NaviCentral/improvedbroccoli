/**
 * Which URLs the app trusts, and how a request to its own protocol maps to a file. Pure, so it is tested
 * without Electron (docs/desktop.md, "Windows and pages").
 */
import path from 'node:path';

export interface Origins {
  /** The custom scheme the packaged UI is served from (`improvedbroccoli`). */
  scheme: string;
  /** Its host (`app`). */
  host: string;
  /** Vite's dev server URL, in development only. */
  devServerUrl?: string;
}

/**
 * Whether `url` is a page of the app itself: EXACTLY the app's origin (scheme, host and no port, user or password),
 * or exactly the dev server's origin. A look-alike such as `improvedbroccoli://appX` or `improvedbroccoli://app@evil` is not.
 */
export function isAppUrl(url: string, o: Origins): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username !== '' || u.password !== '') return false;
  if (u.protocol === `${o.scheme}:`) return u.host === o.host && u.port === '';
  if (o.devServerUrl !== undefined) {
    try {
      const dev = new URL(o.devServerUrl);
      return u.origin === dev.origin && (u.protocol === 'http:' || u.protocol === 'https:');
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Where a window may navigate itself: only to the app's one page, `/` or `/index.html` (a query or a hash allowed: a hot reload adds
 * one). The side panel's pop-out loads the same page (decision 54's 167a); which window it is comes from main's command line, never from
 * the address, so a page can't make itself the other window by navigating.
 */
export function isAllowedNavigation(url: string, o: Origins): boolean {
  if (!isAppUrl(url, o)) return false;
  try {
    const p = new URL(url).pathname;
    return p === '/' || p === '/index.html';
  } catch {
    return false;
  }
}

/** Only https links leave the app, through the system browser (a chart's attribution link, for one). */
export function isExternalLink(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export type FileResolution = { ok: true; file: string } | { ok: false; status: 400 | 403 };

/**
 * Maps the path of a request to the app protocol onto a file under `root`. Anything that could leave `root` is
 * refused, and a path that cannot be decoded is a bad request rather than an exception.
 */
export function resolveAppFile(root: string, pathname: string): FileResolution {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname === '/' || pathname === '' ? '/index.html' : pathname);
  } catch {
    return { ok: false, status: 400 }; // a bad % sequence
  }
  if (rel.includes('\0')) return { ok: false, status: 400 };
  // Backslashes, drive letters and a doubled slash are Windows ways of naming a place outside the root.
  if (rel.includes('\\') || /^\/[A-Za-z]:/.test(rel) || rel.startsWith('//')) return { ok: false, status: 403 };
  const file = path.normalize(path.join(root, rel));
  if (file !== root && !file.startsWith(root + path.sep)) return { ok: false, status: 403 };
  return { ok: true, file };
}

/**
 * Whether an IPC message came from the app's own main frame in the window that is allowed to send it. Handlers that act on keys
 * check it for the main window: the pop-out, an iframe or a navigated page must not be able to call them.
 */
export function isTrustedSender(
  frame: { url: string; isMainFrame: boolean },
  senderIsMainWindow: boolean,
  o: Origins,
): boolean {
  return senderIsMainWindow && frame.isMainFrame && isAppUrl(frame.url, o);
}

/** The parts of an IPC event the trust check reads. Electron's `IpcMainEvent` and `IpcMainInvokeEvent` fit. */
export interface SenderEvent {
  sender: unknown;
  senderFrame: { url: string; parent: unknown } | null;
}
/** The parts of a window the trust check reads. */
export interface MainWindowLike {
  isDestroyed(): boolean;
  webContents: unknown;
}

/**
 * Whether an IPC event came from the main frame of `main` (the main window, or for the pop-out's own few messages the pop-out), at the
 * app's origin: the check every handler that acts for a page (keys, quitting, the pop-out) makes first. The main frame is the one with no
 * parent (wrapper objects are not compared by identity), a missing or destroyed window is never trusted (its `webContents` is not
 * touched), and anything that throws is untrusted.
 */
export function isTrustedMainEvent(e: SenderEvent, main: MainWindowLike | undefined, origins: Origins): boolean {
  try {
    if (!main || main.isDestroyed()) return false;
    const frame = e.senderFrame;
    if (!frame) return false;
    return isTrustedSender({ url: frame.url, isMainFrame: frame.parent === null }, e.sender === main.webContents, origins);
  } catch {
    return false; // a frame or window that went away between the message and the check
  }
}
