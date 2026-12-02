import type { KeysOutcome, KeyStatus, PerpsSubaccountOutcome } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  ATTESTATION_PAGE,
  chooseKeyFile,
  MAX_KEY_FILE_BYTES,
  NOT_A_KEY_ID,
  NOT_ALLOWED,
  REMOVE_FAILED,
  registerKeyHandlers,
  SETUP_FAILED,
  showSafetyNotice,
  SUBACCOUNT_FAILED,
} from './key-ipc';
import { KeyInputError } from './key-service';
import { isTrustedMainEvent, type MainWindowLike, type Origins, type SenderEvent } from './url-guard';

const origins: Origins = { scheme: 'improvedbroccoli', host: 'app' };
const KEY_ID = '11111111-2222-3333-4444-555555555551';
const STATUS = { capability: 'public' } as unknown as KeyStatus;
const OK: KeysOutcome = { ok: true, status: STATUS };
const MADE: PerpsSubaccountOutcome = { ok: true, status: STATUS };
const MAKE = 'improvedbroccoli:keys:make-perps-subaccount';

// ---- Fakes: a main window and events ----------------------------------------------------------------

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

// ---- The handlers -----------------------------------------------------------------------------------

type Listener = (e: SenderEvent, ...args: unknown[]) => unknown;

function setup(over: { trusted?: (e: SenderEvent) => boolean; openExternal?: (url: string) => Promise<void>; service?: Partial<Record<'status' | 'bootstrap' | 'remove' | 'makePerpsSubaccount', () => unknown>>; loaded?: boolean } = {}) {
  const handlers = new Map<string, Listener>();
  const service = {
    status: vi.fn(() => STATUS),
    bootstrap: vi.fn(async (_keyId: string) => OK),
    remove: vi.fn(async () => OK),
    makePerpsSubaccount: vi.fn(async (_keyId: string) => MADE),
    loaded: over.loaded ?? true, // the first read of the saved keys has finished
  };
  if (over.service) Object.assign(service, over.service);
  const openExternal = vi.fn(over.openExternal ?? (async () => undefined));
  const log = vi.fn();
  const main = makeMain();
  registerKeyHandlers<SenderEvent>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    service,
    isTrusted: over.trusted ?? ((e) => isTrustedMainEvent(e, main, origins)),
    openExternal,
    log,
  });
  const call = (channel: string, e: SenderEvent, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, service, openExternal, log, call };
}

const untrusted: [string, SenderEvent][] = [
  ['a pop-out window', popout],
  ['a sub-frame', subFrame],
  ['a foreign URL', foreign],
  ['a null senderFrame', noFrame],
];

describe('registerKeyHandlers', () => {
  it('registers exactly the five channels', () => {
    expect([...setup().handlers.keys()].sort()).toEqual([
      'improvedbroccoli:keys:bootstrap',
      'improvedbroccoli:keys:make-perps-subaccount',
      'improvedbroccoli:keys:open-attestation',
      'improvedbroccoli:keys:remove',
      'improvedbroccoli:keys:status',
    ]);
  });

  it('answers a trusted sender', async () => {
    const t = setup();
    expect(await t.call('improvedbroccoli:keys:status', mainFrame())).toBe(STATUS);
    expect(await t.call('improvedbroccoli:keys:bootstrap', mainFrame(), KEY_ID)).toBe(OK);
    expect(t.service.bootstrap).toHaveBeenCalledWith(KEY_ID);
    expect(await t.call('improvedbroccoli:keys:remove', mainFrame())).toBe(OK);
    expect(await t.call(MAKE, mainFrame(), KEY_ID)).toBe(MADE);
    expect(t.service.makePerpsSubaccount).toHaveBeenCalledExactlyOnceWith(KEY_ID);
    await t.call('improvedbroccoli:keys:open-attestation', mainFrame());
    expect(t.openExternal).toHaveBeenCalledExactlyOnceWith(ATTESTATION_PAGE);
  });

  it.each(untrusted)('answers %s with the refusal, and leaves the service and the browser alone', async (_name, e) => {
    const t = setup();
    expect(await t.call('improvedbroccoli:keys:status', e)).toBeNull();
    expect(await t.call('improvedbroccoli:keys:bootstrap', e, KEY_ID)).toEqual(NOT_ALLOWED);
    expect(await t.call('improvedbroccoli:keys:remove', e)).toEqual(NOT_ALLOWED);
    expect(await t.call(MAKE, e, KEY_ID)).toEqual(NOT_ALLOWED);
    expect(await t.call('improvedbroccoli:keys:open-attestation', e)).toBeUndefined();
    expect(t.service.status).not.toHaveBeenCalled();
    expect(t.service.bootstrap).not.toHaveBeenCalled();
    expect(t.service.remove).not.toHaveBeenCalled();
    expect(t.service.makePerpsSubaccount).not.toHaveBeenCalled();
    expect(t.openExternal).not.toHaveBeenCalled();
  });

  it('answers every channel with the refusal when the main window is destroyed', async () => {
    const handlers = new Map<string, Listener>();
    const service = { status: vi.fn(() => STATUS), bootstrap: vi.fn(async () => OK), remove: vi.fn(async () => OK), makePerpsSubaccount: vi.fn(async () => MADE), loaded: true };
    const openExternal = vi.fn(async () => undefined);
    const main = makeMain(true);
    registerKeyHandlers<SenderEvent>({ handle: (c, l) => void handlers.set(c, l), service, isTrusted: (e) => isTrustedMainEvent(e, main, origins), openExternal });
    expect(await handlers.get('improvedbroccoli:keys:status')!(mainFrame())).toBeNull();
    expect(await handlers.get('improvedbroccoli:keys:bootstrap')!(mainFrame(), KEY_ID)).toEqual(NOT_ALLOWED);
    expect(await handlers.get('improvedbroccoli:keys:remove')!(mainFrame())).toEqual(NOT_ALLOWED);
    expect(await handlers.get(MAKE)!(mainFrame(), KEY_ID)).toEqual(NOT_ALLOWED);
    expect(await handlers.get('improvedbroccoli:keys:open-attestation')!(mainFrame())).toBeUndefined();
    expect(service.makePerpsSubaccount).not.toHaveBeenCalled();
    expect(service.status).not.toHaveBeenCalled();
    expect(service.bootstrap).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(main.touched).toBe(0);
  });

  it('answers "unknown" (null) to a status asked before the first read of the saved keys has finished, without asking the service for one', async () => {
    const t = setup({ loaded: false });
    expect(await t.call('improvedbroccoli:keys:status', mainFrame())).toBeNull();
    expect(t.service.status).not.toHaveBeenCalled();
    t.service.loaded = true; // the first read finished
    expect(await t.call('improvedbroccoli:keys:status', mainFrame())).toBe(STATUS);
  });

  it('checks the sender before the argument: an untrusted sender with a bad key ID gets the refusal, not the hint', async () => {
    const t = setup();
    expect(await t.call('improvedbroccoli:keys:bootstrap', popout, 42)).toEqual(NOT_ALLOWED);
    expect(await t.call(MAKE, popout, 42)).toEqual(NOT_ALLOWED);
  });

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { keyId: KEY_ID }],
    ['an array', [KEY_ID]],
    ['an empty string', ''],
    ['blanks', '   '],
    ['a short string', 'abc'],
    ['a string with a path in it', '..\\..\\key.pem'],
    ['a string with a newline', `${KEY_ID}\nextra`],
    ['an over-long string', 'a'.repeat(65)],
  ])('refuses %s as a key ID before anything else happens', async (_name, keyId) => {
    const t = setup();
    expect(await t.call('improvedbroccoli:keys:bootstrap', mainFrame(), keyId)).toEqual(NOT_A_KEY_ID);
    expect(t.service.bootstrap).not.toHaveBeenCalled();
    expect(await t.call(MAKE, mainFrame(), keyId)).toEqual(NOT_A_KEY_ID); // the perps subaccount's action too, before its file dialog
    expect(t.service.makePerpsSubaccount).not.toHaveBeenCalled();
  });

  it('passes a plausible key ID on as given (the service trims it)', async () => {
    const t = setup();
    await t.call('improvedbroccoli:keys:bootstrap', mainFrame(), `  ${KEY_ID} `);
    expect(t.service.bootstrap).toHaveBeenCalledExactlyOnceWith(`  ${KEY_ID} `);
    await t.call(MAKE, mainFrame(), `  ${KEY_ID} `);
    expect(t.service.makePerpsSubaccount).toHaveBeenCalledExactlyOnceWith(`  ${KEY_ID} `);
  });

  it('passes the perps subaccount action only the key ID, ignoring any further argument the page sends', async () => {
    const t = setup();
    await t.call(MAKE, mainFrame(), KEY_ID, 7, { pem: 'x' });
    expect(t.service.makePerpsSubaccount.mock.calls).toEqual([[KEY_ID]]);
  });

  it('passes bootstrap only the key ID, ignoring any further argument the page sends', async () => {
    const t = setup();
    await t.call('improvedbroccoli:keys:bootstrap', mainFrame(), KEY_ID, '/some/other/file.pem', { pem: 'x' });
    expect(t.service.bootstrap.mock.calls).toEqual([[KEY_ID]]);
  });

  it('ignores any argument to open-attestation: the address is fixed', async () => {
    const t = setup();
    await t.call('improvedbroccoli:keys:open-attestation', mainFrame(), 'https://evil.example/');
    expect(t.openExternal).toHaveBeenCalledExactlyOnceWith('https://kalshi.com/account/profile');
  });
});

describe('an unexpected failure answers a fixed phrase, never the error text', () => {
  const SECRET_PATH = 'C:\\Users\\someone\\AppData\\Roaming\\improvedbroccoli\\keys\\production\\trading.enc';
  const boom = () => {
    throw new Error(`EBUSY: resource busy or locked, open '${SECRET_PATH}'`);
  };
  const reject = () => Promise.reject(new Error(`Object has been destroyed ${SECRET_PATH}`));

  it('status', async () => {
    const t = setup({ service: { status: boom } });
    expect(await t.call('improvedbroccoli:keys:status', mainFrame())).toBeNull();
    expect(t.log).toHaveBeenCalledExactlyOnceWith('improvedbroccoli:keys:status failed unexpectedly');
  });

  it('bootstrap (a dialog on a destroyed window, say)', async () => {
    const t = setup({ service: { bootstrap: reject } });
    const answer = await t.call('improvedbroccoli:keys:bootstrap', mainFrame(), KEY_ID);
    expect(answer).toEqual(SETUP_FAILED);
    expect(JSON.stringify(answer)).not.toContain('destroyed');
    expect(t.log).toHaveBeenCalledExactlyOnceWith('improvedbroccoli:keys:bootstrap failed unexpectedly');
    expect(JSON.stringify(t.log.mock.calls)).not.toContain(SECRET_PATH);
  });

  it('remove', async () => {
    const t = setup({ service: { remove: boom } });
    const answer = await t.call('improvedbroccoli:keys:remove', mainFrame());
    expect(answer).toEqual(REMOVE_FAILED);
    expect(JSON.stringify(answer)).not.toContain('EBUSY');
  });

  it('the perps subaccount action: a fixed phrase that says one may have been made, holding no cash, and names no check the owner cannot do', async () => {
    const t = setup({ service: { makePerpsSubaccount: reject } });
    const answer = await t.call(MAKE, mainFrame(), KEY_ID);
    expect(answer).toEqual(SUBACCOUNT_FAILED);
    expect(SUBACCOUNT_FAILED.message).toBe(
      'making the perps subaccount failed unexpectedly; one may have been made on Kalshi, holding no cash: trying again is safe',
    );
    expect(SUBACCOUNT_FAILED.message).not.toMatch(/list|check/); // Kalshi lists no perps subaccounts
    expect(SUBACCOUNT_FAILED.message).not.toMatch(/\d/);
    expect(JSON.stringify(answer)).not.toContain('destroyed');
    expect(t.log).toHaveBeenCalledExactlyOnceWith(`${MAKE} failed unexpectedly`);
    expect(JSON.stringify(t.log.mock.calls)).not.toContain(SECRET_PATH);
  });

  it('open-attestation (shell.openExternal rejecting): nothing', async () => {
    const t = setup({ openExternal: reject });
    expect(await t.call('improvedbroccoli:keys:open-attestation', mainFrame())).toBeUndefined();
    expect(JSON.stringify(t.log.mock.calls)).not.toContain(SECRET_PATH);
  });

  it('a sender check that throws answers the fixed fallback of each request, and a logger that throws changes nothing', async () => {
    const handlers = new Map<string, Listener>();
    registerKeyHandlers<SenderEvent>({
      handle: (c, l) => void handlers.set(c, l),
      service: { status: boom, bootstrap: reject, remove: reject, makePerpsSubaccount: reject, loaded: true },
      isTrusted: boom,
      openExternal: reject,
      log: boom,
    });
    expect(await handlers.get('improvedbroccoli:keys:status')!(mainFrame())).toBeNull();
    expect(await handlers.get('improvedbroccoli:keys:bootstrap')!(mainFrame(), KEY_ID)).toEqual(SETUP_FAILED);
    expect(await handlers.get('improvedbroccoli:keys:remove')!(mainFrame())).toEqual(REMOVE_FAILED);
    expect(await handlers.get(MAKE)!(mainFrame(), KEY_ID)).toEqual(SUBACCOUNT_FAILED);
    expect(await handlers.get('improvedbroccoli:keys:open-attestation')!(mainFrame())).toBeUndefined();
  });
});

// ---- The file picker --------------------------------------------------------------------------------

describe('chooseKeyFile', () => {
  const PICKED = 'C:\\Users\\someone\\Downloads\\kalshi-key.pem';
  const file = (size: number, isFile = true) => ({ isFile: () => isFile, size });
  const picker = (over: Partial<Parameters<typeof chooseKeyFile>[0]> = {}) => {
    const readFile = vi.fn(async (_f: string) => 'PEM TEXT');
    const stat = vi.fn(async (_f: string) => file(100));
    const deps = { showDialog: async () => ({ canceled: false, filePaths: [PICKED] }), stat, readFile, ...over };
    return { deps, stat, readFile };
  };
  const failure = async (p: Promise<unknown>): Promise<Error> => {
    try {
      await p;
    } catch (e) {
      return e as Error;
    }
    throw new Error('expected a failure');
  };

  it('returns the text of the chosen file', async () => {
    const { deps, readFile } = picker();
    expect(await chooseKeyFile(deps)).toBe('PEM TEXT');
    expect(readFile).toHaveBeenCalledWith(PICKED);
  });

  it('returns null when cancelled, or when no file came back, and reads nothing', async () => {
    for (const result of [{ canceled: true, filePaths: [PICKED] }, { canceled: false, filePaths: [] }, { canceled: true, filePaths: [] }]) {
      const { deps, stat, readFile } = picker({ showDialog: async () => result });
      expect(await chooseKeyFile(deps)).toBeNull();
      expect(stat).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
    }
  });

  it('accepts a file of exactly 16 KB and refuses one byte more, without reading it', async () => {
    expect(await chooseKeyFile(picker({ stat: async () => file(MAX_KEY_FILE_BYTES) }).deps)).toBe('PEM TEXT');
    const { deps, readFile } = picker({ stat: async () => file(MAX_KEY_FILE_BYTES + 1) });
    const err = await failure(chooseKeyFile(deps));
    expect(err).toBeInstanceOf(KeyInputError);
    expect(err.message).toBe('that is not a private-key file');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses something that is not a file (a folder), without reading it', async () => {
    const { deps, readFile } = picker({ stat: async () => file(0, false) });
    const err = await failure(chooseKeyFile(deps));
    expect(err).toBeInstanceOf(KeyInputError);
    expect(err.message).toBe('that is not a private-key file');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses a file that grew past the limit between the size check and the read', async () => {
    const err = await failure(chooseKeyFile(picker({ readFile: async () => 'x'.repeat(MAX_KEY_FILE_BYTES + 1) }).deps));
    expect(err).toBeInstanceOf(KeyInputError);
    expect(err.message).toBe('that is not a private-key file');
  });

  it('counts the size after the read in bytes, not characters', async () => {
    // 6000 characters of 3 bytes each: under the limit by characters (16384), over it by bytes (18000).
    const text = '\u20ac'.repeat(6000);
    expect(text.length).toBeLessThan(MAX_KEY_FILE_BYTES);
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(MAX_KEY_FILE_BYTES);
    const err = await failure(chooseKeyFile(picker({ readFile: async () => text }).deps));
    expect(err).toBeInstanceOf(KeyInputError);
    expect(err.message).toBe('that is not a private-key file');
  });

  it('accepts text of exactly 16 KB in bytes after the read and refuses one byte more', async () => {
    const exact = '\u20ac'.repeat(5461) + 'x'; // 5461 * 3 + 1 = 16384 bytes
    expect(Buffer.byteLength(exact, 'utf8')).toBe(MAX_KEY_FILE_BYTES);
    expect(await chooseKeyFile(picker({ readFile: async () => exact }).deps)).toBe(exact);
    const over = `${exact}x`;
    expect(Buffer.byteLength(over, 'utf8')).toBe(MAX_KEY_FILE_BYTES + 1);
    const err = await failure(chooseKeyFile(picker({ readFile: async () => over }).deps));
    expect(err).toBeInstanceOf(KeyInputError);
    expect(err.message).toBe('that is not a private-key file');
  });

  it('answers a read error with a fixed phrase that does not name the path', async () => {
    const sys = Object.assign(new Error(`EACCES: permission denied, open '${PICKED}'`), { code: 'EACCES' });
    for (const over of [{ readFile: () => Promise.reject(sys) }, { stat: () => Promise.reject(sys) }]) {
      const err = await failure(chooseKeyFile(picker(over).deps));
      expect(err).toBeInstanceOf(KeyInputError);
      expect(err.message).toBe('that file could not be read');
      expect(err.message).not.toContain('Downloads');
      expect(err.message).not.toContain('EACCES');
    }
  });
});

// ---- The safety notice ------------------------------------------------------------------------------

describe('showSafetyNotice', () => {
  it('shows the notification and says so', () => {
    const show = vi.fn();
    const create = vi.fn(() => ({ show }));
    const log = vi.fn();
    expect(showSafetyNotice({ isSupported: () => true, create }, log, 'improvedbroccoli', 'The attestation expires soon.')).toBe(true);
    expect(create).toHaveBeenCalledExactlyOnceWith({ title: 'improvedbroccoli', body: 'The attestation expires soon.' });
    expect(show).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it('says false and logs one fixed line (no title or body) when notifications are not supported', () => {
    const create = vi.fn(() => ({ show: vi.fn() }));
    const log = vi.fn();
    expect(showSafetyNotice({ isSupported: () => false, create }, log, 'SECRET TITLE', 'SECRET BODY')).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    const line = String((log.mock.calls[0] as unknown[])[0]);
    expect(line).not.toContain('SECRET');
  });
});
