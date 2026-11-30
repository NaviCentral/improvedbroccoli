import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAllowedNavigation, isAllowedPopout, isAppUrl, isExternalLink, isTrustedMainEvent, isTrustedSender, resolveAppFile, type MainWindowLike, type Origins, type SenderEvent } from './url-guard';

const packaged: Origins = { scheme: 'improvedbroccoli', host: 'app' };
const dev: Origins = { scheme: 'improvedbroccoli', host: 'app', devServerUrl: 'http://localhost:5173' };

describe('isAppUrl', () => {
  it('accepts the app origin exactly', () => {
    expect(isAppUrl('improvedbroccoli://app/index.html', packaged)).toBe(true);
    expect(isAppUrl('improvedbroccoli://app/', packaged)).toBe(true);
    expect(isAppUrl('improvedbroccoli://app', packaged)).toBe(true);
  });

  it('refuses look-alikes: another host, a longer host, a port, user info, another scheme', () => {
    for (const url of ['improvedbroccoli://appX/index.html', 'improvedbroccoli://app.evil.com/', 'improvedbroccoli://evil/app', 'improvedbroccoli://app@evil.com/', 'improvedbroccoli://user:pw@app/', 'improvedbroccoli://app:8080/', 'http://app/', 'https://app/', 'file:///C:/app/index.html', 'javascript:alert(1)', 'data:text/html,hi', 'about:blank', 'not a url', '']) {
      expect(isAppUrl(url, packaged), url).toBe(false);
    }
  });

  it('accepts the dev server origin only in development, exactly', () => {
    expect(isAppUrl('http://localhost:5173/index.html', dev)).toBe(true);
    expect(isAppUrl('http://localhost:5173/', packaged)).toBe(false);
    for (const url of ['http://localhost:5174/', 'http://localhost:51730/', 'http://localhost/', 'http://localhost:5173.evil.com/', 'https://localhost:5173/', 'http://user@localhost:5173/']) {
      expect(isAppUrl(url, dev), url).toBe(false);
    }
  });

  it('copes with a malformed dev server URL', () => {
    expect(isAppUrl('http://localhost:5173/', { ...packaged, devServerUrl: '::::' })).toBe(false);
  });
});

describe('isAllowedPopout', () => {
  it('allows only the pop-out page of the app itself', () => {
    expect(isAllowedPopout('improvedbroccoli://app/popout.html', packaged)).toBe(true);
    expect(isAllowedPopout('http://localhost:5173/popout.html', dev)).toBe(true);
    for (const url of ['improvedbroccoli://app/index.html', 'improvedbroccoli://app/popout.html/x', 'improvedbroccoli://app/other/popout.html', 'improvedbroccoli://evil/popout.html', 'https://evil.com/popout.html', 'improvedbroccoli://appX/popout.html', 'about:blank']) {
      expect(isAllowedPopout(url, packaged), url).toBe(false);
    }
  });

  it('allows a query string or fragment on the pop-out page', () => {
    expect(isAllowedPopout('improvedbroccoli://app/popout.html?x=1#y', packaged)).toBe(true);
  });
});

describe('isAllowedNavigation', () => {
  it('lets the main window go only to its own page, and a pop-out only to its own', () => {
    expect(isAllowedNavigation('improvedbroccoli://app/index.html', 'main', packaged)).toBe(true);
    expect(isAllowedNavigation('improvedbroccoli://app/', 'main', packaged)).toBe(true);
    expect(isAllowedNavigation('improvedbroccoli://app/popout.html', 'popout', packaged)).toBe(true);
    expect(isAllowedNavigation('http://localhost:5173/?t=123', 'main', dev)).toBe(true); // a hot reload
  });

  it('refuses a pop-out turning into a main window, the main window turning into a pop-out, and other pages', () => {
    expect(isAllowedNavigation('improvedbroccoli://app/index.html', 'popout', packaged)).toBe(false);
    expect(isAllowedNavigation('improvedbroccoli://app/popout.html', 'main', packaged)).toBe(false);
    expect(isAllowedNavigation('improvedbroccoli://app/assets/x.js', 'main', packaged)).toBe(false);
    expect(isAllowedNavigation('improvedbroccoli://app/index.html/../popout.html', 'main', packaged)).toBe(false);
  });

  it('refuses everything that is not the app, for either kind', () => {
    for (const url of ['https://evil.com/', 'improvedbroccoli://appX/index.html', 'data:text/html,hi', 'javascript:1', 'file:///C:/x.html', 'about:blank', '']) {
      expect(isAllowedNavigation(url, 'main', packaged), url).toBe(false);
      expect(isAllowedNavigation(url, 'popout', packaged), url).toBe(false);
    }
  });
});

describe('isExternalLink', () => {
  it('lets only https links out to the system browser', () => {
    expect(isExternalLink('https://www.tradingview.com/')).toBe(true);
    for (const url of ['http://example.com/', 'file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'ms-msdt:/id', 'improvedbroccoli://app/', 'nonsense', '']) {
      expect(isExternalLink(url), url).toBe(false);
    }
  });
});

describe('resolveAppFile', () => {
  const root = path.resolve('C:/app/renderer/main_window');
  const ok = (p: string) => {
    const r = resolveAppFile(root, p);
    if (!r.ok) throw new Error(`expected ok for ${p}, got ${r.status}`);
    return r.file;
  };
  const refused = (p: string) => {
    const r = resolveAppFile(root, p);
    if (r.ok) throw new Error(`expected a refusal for ${p}, got ${r.file}`);
    return r.status;
  };

  it('maps the root and ordinary paths to files under the root', () => {
    expect(ok('/')).toBe(path.join(root, 'index.html'));
    expect(ok('')).toBe(path.join(root, 'index.html'));
    expect(ok('/popout.html')).toBe(path.join(root, 'popout.html'));
    expect(ok('/assets/chart-1a2b.js')).toBe(path.join(root, 'assets', 'chart-1a2b.js'));
    expect(ok('/a%20b.html')).toBe(path.join(root, 'a b.html'));
  });

  it('refuses a path that climbs out of the root, however it is written', () => {
    for (const p of ['/../secret', '/../../etc/passwd', '/a/../../b', '/%2e%2e/secret', '/%2E%2E/%2E%2E/x', '/a/%2e%2e/%2e%2e/b', '/..%2fsecret', '/..%2Fsecret']) {
      expect(refused(p), p).toBe(403);
    }
  });

  it('refuses Windows ways of naming a place outside the root: backslashes, drive letters, doubled slashes', () => {
    for (const p of ['/..\\secret', '/a\\b', '/%5c%5chost%5cshare', '/C:/Windows/win.ini', '/c:/x', '//host/share/x', '///x']) {
      expect(refused(p), p).toBe(403);
    }
  });

  it('answers a bad % sequence with 400 instead of throwing', () => {
    for (const p of ['/%', '/%zz', '/a%2', '/%E0%A4%A']) {
      expect(refused(p), p).toBe(400);
    }
  });

  it('refuses a NUL byte', () => {
    expect(refused('/index.html%00.png')).toBe(400);
  });

  it('keeps a file whose name merely starts like the root from being mistaken for it', () => {
    // 'main_window-evil' shares the root as a string prefix; only the separator-terminated prefix counts.
    expect(refused('/../main_window-evil/x')).toBe(403);
  });
});

describe('isTrustedSender', () => {
  const frame = (url: string, isMainFrame = true) => ({ url, isMainFrame });
  it('trusts only the main frame of the main window, at the app origin', () => {
    expect(isTrustedSender(frame('improvedbroccoli://app/index.html'), true, packaged)).toBe(true);
    expect(isTrustedSender(frame('improvedbroccoli://app/popout.html'), false, packaged)).toBe(false); // a pop-out window
    expect(isTrustedSender(frame('improvedbroccoli://app/index.html', false), true, packaged)).toBe(false); // a sub-frame
    expect(isTrustedSender(frame('https://evil.com/'), true, packaged)).toBe(false); // navigated away
    expect(isTrustedSender(frame('improvedbroccoli://appX/'), true, packaged)).toBe(false);
  });
});

describe('isTrustedMainEvent', () => {
  const mainContents = { id: 'main' };
  const makeMain = (destroyed = false): MainWindowLike & { touched: number } => {
    const w = {
      touched: 0,
      isDestroyed: () => destroyed,
      get webContents() {
        w.touched += 1;
        return mainContents;
      },
    };
    return w;
  };
  const mainFrame = (url = 'improvedbroccoli://app/index.html'): SenderEvent => ({ sender: mainContents, senderFrame: { url, parent: null } });
  const subFrame: SenderEvent = { sender: mainContents, senderFrame: { url: 'improvedbroccoli://app/index.html', parent: {} } };
  const popout: SenderEvent = { sender: { id: 'popout' }, senderFrame: { url: 'improvedbroccoli://app/popout.html', parent: null } };
  const foreign: SenderEvent = mainFrame('https://evil.example/');
  const noFrame: SenderEvent = { sender: mainContents, senderFrame: null };

  it('trusts the main frame of the main window at the app origin', () => {
    expect(isTrustedMainEvent(mainFrame(), makeMain(), packaged)).toBe(true);
  });

  it('decides the main frame by having no parent, not by comparing wrapper objects', () => {
    // A different wrapper object for the same main frame is still the main frame; a frame with a parent never is.
    expect(isTrustedMainEvent({ sender: mainContents, senderFrame: { url: 'improvedbroccoli://app/', parent: null } }, makeMain(), packaged)).toBe(true);
    expect(isTrustedMainEvent(subFrame, makeMain(), packaged)).toBe(false);
  });

  it('refuses a pop-out window, a foreign URL, a missing frame and a missing window', () => {
    expect(isTrustedMainEvent(popout, makeMain(), packaged)).toBe(false);
    expect(isTrustedMainEvent(foreign, makeMain(), packaged)).toBe(false);
    expect(isTrustedMainEvent(noFrame, makeMain(), packaged)).toBe(false);
    expect(isTrustedMainEvent(mainFrame(), undefined, packaged)).toBe(false);
  });

  it('refuses when the main window is destroyed, without touching its webContents', () => {
    const main = makeMain(true);
    expect(isTrustedMainEvent(mainFrame(), main, packaged)).toBe(false);
    expect(main.touched).toBe(0);
  });

  it('refuses when reading the frame throws (a frame that went away)', () => {
    const gone: SenderEvent = {
      sender: mainContents,
      senderFrame: {
        get url(): string {
          throw new Error('frame was disposed');
        },
        parent: null,
      },
    };
    expect(isTrustedMainEvent(gone, makeMain(), packaged)).toBe(false);
  });

  it('refuses when the window check itself throws', () => {
    const broken: MainWindowLike = {
      isDestroyed: () => {
        throw new Error('Object has been destroyed');
      },
      webContents: mainContents,
    };
    expect(isTrustedMainEvent(mainFrame(), broken, packaged)).toBe(false);
  });
});
