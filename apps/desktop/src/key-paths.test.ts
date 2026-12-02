import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KeyStore, type FetchLike, type KeyMeta, type StoredKey } from '@improvedbroccoli/kalshi-keys';
import { FakeBox } from '@improvedbroccoli/kalshi-keys/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeyFiles } from './key-files';
import { addressVerdict, KALSHI_BASE_URLS, REST_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import type { Environment } from '@improvedbroccoli/protocol';
import {
  checkSyntheticKeysFolder,
  confirmationText,
  delayPosts,
  emptySyntheticKeys,
  guardedFetch,
  keyHttp,
  keysFolder,
  keyWiring,
  MAX_SYNTHETIC_KEYS_DELAY_MS,
  mayMakeTradingKey,
  syntheticKeysDelayMs,
  syntheticKeysFolder,
  type GuardableFetch,
  type KeyWiring,
} from './key-paths';

const USER = path.join('C:\\', 'Users', 'someone', 'AppData', 'Roaming', 'improvedbroccoli');

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

describe('keysFolder', () => {
  it('puts the real keys under <userData>/keys/<environment>', () => {
    expect(keysFolder(USER, 'production', false)).toBe(path.join(USER, 'keys', 'production'));
  });

  it('keeps the synthetic folders apart from the real ones and from each other', () => {
    const real = keysFolder(USER, 'production', false);
    const synthetic = keysFolder(USER, 'production', true);
    expect(real).not.toBe(synthetic);
    expect(synthetic).toBe(path.join(USER, 'data-synthetic', 'keys', 'production'));
    expect(inside(synthetic, real)).toBe(false);
    expect(inside(real, synthetic)).toBe(false);
  });
});

describe('mayMakeTradingKey (KaDesk\'s decision 20)', () => {
  it('lets production make the trading key', () => {
    expect(mayMakeTradingKey('production')).toBe(true);
  });

  it('says no to anything that is not exactly production (demo and an unexpected value included)', () => {
    for (const value of ['demo', 'staging', 'Demo', 'DEMO', ' demo', 'demo ', 'Production', 'PRODUCTION', ' production', 'prod', '', undefined, null, 0, true, {}]) {
      expect(mayMakeTradingKey(value as never), String(value)).toBe(false);
    }
  });
});

describe('confirmationText', () => {
  it('names PRODUCTION when removing the keys here', () => {
    const prod = confirmationText({ kind: 'remove', environment: 'production' });
    expect(prod.message).toBe("Remove improvedbroccoli's PRODUCTION keys from this computer?");
    expect(prod.buttons).toEqual(['Cancel', 'Remove']);
    expect(prod.detail).toContain('does not delete them on Kalshi');
  });

  it('names the environment and counts the old keys on Kalshi, singular for one', () => {
    expect(confirmationText({ kind: 'delete-old', count: 1, environment: 'production' }).message).toBe('Delete the 1 old improvedbroccoli PRODUCTION key on Kalshi?');
    expect(confirmationText({ kind: 'delete-old', count: 2, environment: 'production' }).message).toBe('Delete the 2 old improvedbroccoli PRODUCTION keys on Kalshi?');
    expect(confirmationText({ kind: 'delete-old', count: 0, environment: 'production' }).message).toBe('Delete the 0 old improvedbroccoli PRODUCTION keys on Kalshi?');
    const text = confirmationText({ kind: 'delete-old', count: 3, environment: 'production' });
    expect(text.buttons).toEqual(['Cancel', 'Delete old keys']);
    expect(text.detail).toContain('cannot be restored');
  });

  it("says what making the perps subaccount does (decision 50): one, its number never reused, the one-off key's fate, Cancel sends nothing", () => {
    const text = confirmationText({ kind: 'perps-subaccount', deletesSetupKey: true, environment: 'production' });
    expect(text.message).toBe("Make improvedbroccoli's PRODUCTION perps subaccount on Kalshi?");
    expect(text.detail).toBe(
      "Kalshi makes one perps subaccount for improvedbroccoli's perps trades. Its number can't be reused, even if it is never used. " +
        'The one-off full-access key is deleted on Kalshi afterwards. Cancel stops here, with nothing sent to Kalshi.',
    );
    expect(text.buttons).toEqual(['Cancel', 'Make the subaccount']);
    const kept = confirmationText({ kind: 'perps-subaccount', deletesSetupKey: false, environment: 'production' }).detail;
    expect(kept).toContain("The one-off full-access key is kept: delete it on Kalshi's API keys page afterwards.");
    expect(kept).not.toContain('is deleted');
  });

  it('puts Cancel first, so the default (button 0) is never the destructive one', () => {
    for (const what of [
      { kind: 'remove' as const, environment: 'production' as const },
      { kind: 'delete-old' as const, count: 2, environment: 'production' as const },
      { kind: 'perps-subaccount' as const, deletesSetupKey: true, environment: 'production' as const },
    ]) {
      expect(confirmationText(what).buttons[0]).toBe('Cancel');
    }
  });
});

describe('the folders on real files', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-key-paths-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const key: StoredKey = { keyId: '11111111-2222-3333-4444-555555555551', pem: '-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY-----\n' };
  const meta: KeyMeta = { scopes: ['read'], keyType: 'ed25519', createdAt: 1000, fingerprint: '5551' };
  const open = (userData: string, environment: 'production', synthetic: boolean) =>
    new KeyStore({ box: new FakeBox(), files: createKeyFiles(keysFolder(userData, environment, synthetic)), sleep: async () => undefined });

  it('keys saved in synthetic mode are not seen by the real store', async () => {
    await open(root, 'production', true).saveKeys({ read: { key, meta } });
    expect(await open(root, 'production', true).loadKey('read')).toEqual(key);
    expect(await open(root, 'production', false).loadKey('read')).toBeNull();
    expect(await open(root, 'production', false).has('read')).toBe(false);
  });
});

describe('syntheticKeysFolder', () => {
  it('is the synthetic folder of the environment, and never the real keys folder', () => {
    const folder = syntheticKeysFolder(USER, 'production');
    const real = keysFolder(USER, 'production', false);
    expect(folder).toBe(path.join(USER, 'data-synthetic', 'keys', 'production'));
    expect(folder).toBe(keysFolder(USER, 'production', true));
    expect(folder).not.toBe(real);
    expect(inside(folder, real)).toBe(false);
    expect(inside(real, folder)).toBe(false);
    expect(inside(folder, path.join(USER, 'data-synthetic'))).toBe(true);
  });
});

describe('checkSyntheticKeysFolder', () => {
  it('accepts exactly the synthetic keys folder of the environment, and returns it', () => {
    const folder = path.join(USER, 'data-synthetic', 'keys', 'production');
    expect(checkSyntheticKeysFolder(folder, USER, 'production')).toBe(folder);
  });

  it('refuses the real keys folder', () => {
    expect(() => checkSyntheticKeysFolder(keysFolder(USER, 'production', false), USER, 'production')).toThrow('not inside the synthetic data folder');
  });

  it('refuses a folder of another environment name (a value from outside the type system)', () => {
    expect(() => checkSyntheticKeysFolder(path.join(USER, 'data-synthetic', 'keys', 'demo'), USER, 'production')).toThrow('not inside');
    expect(() => checkSyntheticKeysFolder(keysFolder(USER, 'production', true), USER, 'demo' as unknown as Environment)).toThrow('not inside');
  });

  it('refuses folders outside data-synthetic, parents or children of the folder, and look-alikes', () => {
    const bad = [
      USER,
      path.join(USER, 'keys'),
      path.join(USER, 'data'),
      path.join(USER, 'data', 'keys', 'production'),
      path.join(USER, 'data-synthetic'),
      path.join(USER, 'data-synthetic', 'keys'),
      path.join(USER, 'data-synthetic', 'keys', 'production', 'sub'),
      path.join(USER, 'data-synthetic-x', 'keys', 'production'),
      path.join(USER, 'data-synthetic', 'other', 'production'),
      path.join(USER, '..', 'data-synthetic', 'keys', 'production'),
      path.join('C:\\', 'elsewhere', 'data-synthetic', 'keys', 'production'),
      '',
    ];
    for (const folder of bad) expect(() => checkSyntheticKeysFolder(folder, USER, 'production')).toThrow('not inside');
  });
});

describe('emptySyntheticKeys', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-empty-keys-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const fill = async (folder: string) => {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'read.enc'), 'x');
    await writeFile(path.join(folder, 'keys.json'), '{}');
  };

  it("empties this environment's synthetic keys and nothing else", async () => {
    const mine = keysFolder(root, 'production', true);
    const others = [keysFolder(root, 'production', false)];
    await fill(mine);
    for (const folder of others) await fill(folder);
    const lines: string[] = [];
    expect(emptySyntheticKeys(keyWiring(root, 'production', true), root, rmSync, (l) => lines.push(l))).toBe(true);
    await expect(readdir(mine)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const folder of others) expect((await readdir(folder)).sort()).toEqual(['keys.json', 'read.enc']);
    expect(lines).toEqual([]);
  });

  it('is fine when the folder is not there', () => {
    expect(emptySyntheticKeys(keyWiring(root, 'production', true), root, rmSync, () => undefined)).toBe(true);
  });

  it('removes nothing in a real run (the wiring has no synthetic folder)', async () => {
    const folders = [keysFolder(root, 'production', true), keysFolder(root, 'production', false)];
    for (const folder of folders) await fill(folder);
    const asked: string[] = [];
    expect(emptySyntheticKeys(keyWiring(root, 'production', false), root, (f) => void asked.push(f), () => undefined)).toBe(true);
    expect(asked).toEqual([]);
    for (const folder of folders) expect(await readdir(folder)).toHaveLength(2);
  });

  it('removes recursively and forcibly, with 3 retries 100 ms apart for a held folder', () => {
    const received: { folder: string; options: unknown }[] = [];
    emptySyntheticKeys(keyWiring(USER, 'production', true), USER, (folder, options) => void received.push({ folder, options }), () => undefined);
    expect(received).toEqual([
      { folder: path.join(USER, 'data-synthetic', 'keys', 'production'), options: { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } },
    ]);
  });

  it('asks to remove only the synthetic folder, and logs one fixed line (no path, no error text) when it is held', () => {
    const asked: string[] = [];
    const lines: string[] = [];
    const held = (folder: string): void => {
      asked.push(folder);
      throw Object.assign(new Error(`EBUSY: resource busy, rmdir '${folder}'`), { code: 'EBUSY' });
    };
    expect(emptySyntheticKeys(keyWiring(USER, 'production', true), USER, held, (l) => lines.push(l))).toBe(false);
    expect(asked).toEqual([path.join(USER, 'data-synthetic', 'keys', 'production')]);
    expect(lines).toEqual(['could not empty the synthetic keys folder; going on with what is there']);
    expect(lines[0]).not.toContain(USER);
    expect(lines[0]).not.toContain('EBUSY');
  });

  it('re-checks the folder at the deletion: a hand-built wiring with any other folder deletes nothing and logs the fixed line', async () => {
    const real = keysFolder(root, 'production', false);
    const others = [
      real,
      path.join(root, 'data-synthetic', 'keys', 'demo'),
      root,
      path.join(root, 'data-synthetic'),
      path.join(root, 'data-synthetic', 'keys'),
      path.join(root, 'data-synthetic', 'keys', 'production', 'sub'),
      '',
    ];
    await fill(real);
    for (const folder of others) {
      const asked: string[] = [];
      const lines: string[] = [];
      const wiring: KeyWiring = { ...keyWiring(root, 'production', true), emptyFolder: folder };
      expect(emptySyntheticKeys(wiring, root, (f) => void asked.push(f), (l) => lines.push(l))).toBe(false);
      expect(asked).toEqual([]);
      expect(lines).toEqual(['could not empty the synthetic keys folder; going on with what is there']);
    }
    expect(await readdir(real)).toHaveLength(2);
  });

  it('re-checks against the userData it is given: a wiring built for another userData deletes nothing', () => {
    const asked: string[] = [];
    const lines: string[] = [];
    const elsewhere = path.join('C:\\', 'elsewhere', 'improvedbroccoli');
    expect(emptySyntheticKeys(keyWiring(elsewhere, 'production', true), USER, (f) => void asked.push(f), (l) => lines.push(l))).toBe(false);
    expect(asked).toEqual([]);
    expect(lines).toHaveLength(1);
  });
});

describe('keyWiring', () => {
  const fetch = async () => ({ status: 200, ok: true, text: async () => '' });

  it('takes the environment, folder and address from the one environment (production, real)', () => {
    expect(keyWiring(USER, 'production', false)).toEqual({
      environment: 'production',
      keysFolder: path.join(USER, 'keys', 'production'),
      emptyFolder: null,
      baseUrl: KALSHI_BASE_URLS.production,
      makesTradingKey: true,
      deletesSetupKey: true,
    });
  });

  it('takes the environment, folder and address from the one environment (production, synthetic)', () => {
    const folder = path.join(USER, 'data-synthetic', 'keys', 'production');
    expect(keyWiring(USER, 'production', true)).toEqual({
      environment: 'production',
      keysFolder: folder,
      emptyFolder: folder,
      baseUrl: KALSHI_BASE_URLS.production,
      makesTradingKey: true,
      deletesSetupKey: false,
    });
  });

  it('says a setup deletes the full-access key against Kalshi, and keeps the simulated Kalshi\'s throwaway key (decision 29)', () => {
    expect(keyWiring(USER, 'production', false).deletesSetupKey).toBe(true);
    expect(keyWiring(USER, 'production', true).deletesSetupKey).toBe(false);
  });

  it('says a setup makes the trading key in production (KaDesk\'s decision 20), synthetic or not', () => {
    for (const synthetic of [false, true]) {
      expect(keyWiring(USER, 'production', synthetic).makesTradingKey).toBe(true);
    }
  });

  it('has the value of the rule itself, and refuses an unexpected environment instead of answering for it', () => {
    expect(keyWiring(USER, 'production', false).makesTradingKey).toBe(mayMakeTradingKey('production'));
    expect(() => keyWiring(USER, 'demo' as unknown as Environment, false)).toThrow('the Kalshi calls need');
    expect(() => keyWiring(USER, 'staging' as never, false)).toThrow('the Kalshi calls need');
  });

  it('names a folder to empty only in synthetic mode, and then it is the keys folder in use and never a real one', () => {
    expect(keyWiring(USER, 'production', false).emptyFolder).toBeNull();
    const w = keyWiring(USER, 'production', true);
    const real = keysFolder(USER, 'production', false);
    expect(w.emptyFolder).toBe(w.keysFolder);
    expect(w.emptyFolder).toBe(syntheticKeysFolder(USER, 'production'));
    expect(w.emptyFolder).not.toBe(real);
    expect(inside(w.emptyFolder!, real)).toBe(false);
  });

  it('gives the keys folder and the address of production, and a Kalshi demo address is refused', () => {
    for (const synthetic of [false, true]) {
      const prod = keyWiring(USER, 'production', synthetic);
      expect(prod.keysFolder).toBe(keysFolder(USER, 'production', synthetic));
      expect(new URL(prod.baseUrl).hostname.endsWith('.kalshi.com')).toBe(true);
      expect(addressVerdict(prod.baseUrl, 'production', REST_SCHEMES)).toBe('taken');
      expect(addressVerdict('https://external-api.demo.kalshi.co/trade-api/v2', 'production', REST_SCHEMES)).toBe('other-environment');
    }
  });

  it('refuses an environment that is neither', () => {
    expect(() => keyWiring(USER, 'staging' as never, false)).toThrow('the Kalshi calls need');
    expect(() => keyWiring(USER, undefined as never, true)).toThrow('the Kalshi calls need');
  });

  it("gives the Kalshi calls the wiring's environment and address, and the fetch it is given", () => {
    const w: KeyWiring = keyWiring(USER, 'production', false);
    const http = keyHttp(w, fetch);
    expect(http.environment).toBe('production');
    expect(http.baseUrl).toBe(KALSHI_BASE_URLS.production);
    expect(http.fetch).toBe(fetch);
  });

  it('signs with the clock it is given: `now` is that function, and follows it', () => {
    const w: KeyWiring = keyWiring(USER, 'production', false);
    let t = 1_700_000_000_000;
    const signNow = (): number => t;
    const http = keyHttp(w, fetch, signNow);
    expect(http.now).toBe(signNow);
    expect(http.now!()).toBe(1_700_000_000_000);
    t += 5_000;
    expect(http.now!()).toBe(1_700_000_005_000);
    expect(http.fetch).toBe(fetch);
    expect(http.environment).toBe('production');
    expect(http.baseUrl).toBe(KALSHI_BASE_URLS.production);
  });

  it('has no `now` key at all without a clock, so the default applies', () => {
    const http = keyHttp(keyWiring(USER, 'production', false), fetch);
    expect('now' in http).toBe(false);
    expect(Object.keys(http).sort()).toEqual(['baseUrl', 'environment', 'fetch']);
    const explicit = keyHttp(keyWiring(USER, 'production', false), fetch, undefined);
    expect('now' in explicit).toBe(false);
  });
});

describe('guardedFetch', () => {
  const ASKED = 'https://external-api.kalshi.com/trade-api/v2/api_keys';
  const init = (signal?: AbortSignal): Parameters<FetchLike>[1] => ({ method: 'GET', headers: {}, redirect: 'error', ...(signal ? { signal } : {}) });
  const ok = { status: 200, ok: true, text: async () => '{}' };
  const hang: GuardableFetch = () => new Promise(() => undefined);

  it('passes a normal response through, with the same address and init', async () => {
    const seen: unknown[] = [];
    const inner: GuardableFetch = async (url, i) => {
      seen.push([url, i]);
      return { ...ok, redirected: false, url: ASKED };
    };
    const signal = AbortSignal.timeout(60_000);
    const res = await guardedFetch(inner)(ASKED, init(signal));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{}');
    expect(seen).toEqual([[ASKED, init(signal)]]);
  });

  it("always hands the underlying fetch `redirect: 'error'`, whatever the caller passed or forgot, and keeps the rest of init", async () => {
    const seen: unknown[] = [];
    const inner: GuardableFetch = async (_url, i) => {
      seen.push(i);
      return ok;
    };
    const guarded = guardedFetch(inner);
    const signal = AbortSignal.timeout(60_000);
    const base = { method: 'POST', headers: { a: 'b' }, body: '{}', signal };
    await guarded(ASKED, base);
    await guarded(ASKED, { ...base, redirect: 'follow' });
    await guarded(ASKED, { ...base, redirect: 'manual' });
    await guarded(ASKED, { ...base, redirect: 'error' });
    expect(seen).toEqual(Array(4).fill({ ...base, redirect: 'error' }));
  });

  it('does not change the init the caller holds', async () => {
    const mine = { method: 'GET', headers: {}, redirect: 'follow' as const };
    await guardedFetch(async () => ok)(ASKED, mine);
    expect(mine.redirect).toBe('follow');
  });

  it('accepts a response that does not say its address, or says the same one', async () => {
    expect((await guardedFetch(async () => ok)(ASKED, init())).status).toBe(200);
    expect((await guardedFetch(async () => ({ ...ok, url: '' }))(ASKED, init())).status).toBe(200);
    expect((await guardedFetch(async () => ({ ...ok, url: ASKED }))(ASKED, init())).status).toBe(200);
  });

  it('refuses a response that reports a redirect, saying "redirect" and never the address', async () => {
    const error = await guardedFetch(async () => ({ ...ok, redirected: true, url: ASKED }))(ASKED, init()).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('redirect');
    expect((error as Error).message).not.toContain('kalshi');
    expect((error as Error).message).not.toContain('http');
  });

  it('refuses a response reporting a redirect even when it names no address', async () => {
    await expect(guardedFetch(async () => ({ ...ok, redirected: true }))(ASKED, init())).rejects.toThrow('redirect');
  });

  it('refuses a response whose final address differs from the one asked, naming neither', async () => {
    const final = ['https://elsewhere.example/trade-api/v2/api_keys', 'https://external-api.kalshi.com/other', `${ASKED}?x=1`, 'not a url'];
    for (const url of final) {
      const error = await guardedFetch(async () => ({ ...ok, redirected: false, url }))(ASKED, init()).catch((e: unknown) => e as Error);
      expect((error as Error).message).toContain('redirect');
      expect((error as Error).message).not.toContain('elsewhere');
      expect((error as Error).message).not.toContain('kalshi');
    }
  });

  it('rejects as soon as the signal aborts, though the fetch hangs', async () => {
    const controller = new AbortController();
    const outcome = guardedFetch(hang)(ASKED, init(controller.signal)).then(
      () => 'resolved',
      (e: unknown) => (e as Error).message,
    );
    controller.abort();
    expect(await outcome).toBe('the request was aborted');
  });

  it('rejects at once, sending nothing, when the signal is already aborted', async () => {
    const inner = vi.fn<GuardableFetch>(async () => ok);
    await expect(guardedFetch(inner)(ASKED, init(AbortSignal.abort()))).rejects.toThrow('aborted');
    expect(inner).not.toHaveBeenCalled();
  });

  it('does not call the underlying fetch when the signal aborts in the gap before the call', async () => {
    const controller = new AbortController();
    const inner = vi.fn<GuardableFetch>(async () => ok);
    const pending = guardedFetch(inner)(ASKED, init(controller.signal));
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
    await new Promise((r) => setTimeout(r, 0));
    expect(inner).not.toHaveBeenCalled();
  });

  it('rejects when a timeout signal fires (as the signed call passes)', async () => {
    await expect(guardedFetch(hang)(ASKED, init(AbortSignal.timeout(20)))).rejects.toThrow('aborted');
  });

  it("passes the fetch's own failure through, and a later abort changes nothing", async () => {
    const controller = new AbortController();
    await expect(guardedFetch(async () => { throw new Error('boom'); })(ASKED, init(controller.signal))).rejects.toThrow('boom');
    const res = await guardedFetch(async () => ok)(ASKED, init(controller.signal));
    controller.abort();
    expect(res.status).toBe(200);
  });

  it('turns a fetch that throws at once into a rejection', async () => {
    await expect(guardedFetch(() => { throw new Error('sync'); })(ASKED, init())).rejects.toThrow('sync');
  });

  it('stops listening to the signal once the fetch has answered', async () => {
    const signal = AbortSignal.timeout(60_000);
    const added = vi.spyOn(signal, 'addEventListener');
    const removed = vi.spyOn(signal, 'removeEventListener');
    await guardedFetch(async () => ok)(ASKED, init(signal));
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed.mock.calls[0]![1]).toBe(added.mock.calls[0]![1]);
  });

  it('is quiet when the fetch fails only after the abort', async () => {
    const controller = new AbortController();
    let fail: (e: Error) => void = () => undefined;
    const late: GuardableFetch = () => new Promise((_, reject) => { fail = reject; });
    const pending = guardedFetch(late)(ASKED, init(controller.signal));
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
    fail(new Error('late'));
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('the slow fake (IMPROVEDBROCCOLI_SYNTHETIC_KEYS_DELAY_MS)', () => {
  it('is zero outside synthetic mode, whatever the text', () => {
    expect(syntheticKeysDelayMs('3000', false)).toBe(0);
    expect(syntheticKeysDelayMs('1', false)).toBe(0);
  });

  it('is the number of milliseconds when synthetic and the text is a positive number', () => {
    expect(syntheticKeysDelayMs('3000', true)).toBe(3000);
    expect(syntheticKeysDelayMs(' 250 ', true)).toBe(250);
    expect(syntheticKeysDelayMs('1.5', true)).toBe(1.5);
  });

  it('is zero for no text, zero, negative or not a plain number', () => {
    for (const raw of [undefined, '', ' ', '0', '0.0', '-5', 'abc', '12ms', '1e3', 'Infinity', 'NaN', '5 5']) {
      expect(syntheticKeysDelayMs(raw, true)).toBe(0);
    }
  });

  it('is capped at ten minutes', () => {
    expect(syntheticKeysDelayMs('600000', true)).toBe(600_000);
    expect(syntheticKeysDelayMs('600001', true)).toBe(MAX_SYNTHETIC_KEYS_DELAY_MS);
    expect(syntheticKeysDelayMs('99999999999999999999', true)).toBe(MAX_SYNTHETIC_KEYS_DELAY_MS);
  });

  it('delays each POST, and only POSTs, before they are sent', async () => {
    const events: string[] = [];
    const inner: FetchLike = async (_url, i) => {
      events.push(`fetch ${i.method}`);
      return { status: 200, ok: true, text: async () => '' };
    };
    const slow = delayPosts(inner, 750, async (ms) => void events.push(`sleep ${ms}`));
    await slow('http://127.0.0.1/x', { method: 'POST', headers: {} });
    await slow('http://127.0.0.1/x', { method: 'GET', headers: {} });
    await slow('http://127.0.0.1/x', { method: 'DELETE', headers: {} });
    await slow('http://127.0.0.1/x', { method: 'POST', headers: {} });
    expect(events).toEqual(['sleep 750', 'fetch POST', 'fetch GET', 'fetch DELETE', 'sleep 750', 'fetch POST']);
  });

  it('does not send a POST whose signal aborted during the sleep, and sends one that did not', async () => {
    const inner = vi.fn<FetchLike>(async () => ({ status: 200, ok: true, text: async () => '' }));
    const controller = new AbortController();
    const slow = delayPosts(inner, 5000, async () => controller.abort());
    await expect(slow('http://127.0.0.1/x', { method: 'POST', headers: {}, signal: controller.signal })).rejects.toThrow('aborted');
    expect(inner).not.toHaveBeenCalled();
    const live = delayPosts(inner, 5000, async () => undefined);
    await live('http://127.0.0.1/x', { method: 'POST', headers: {}, signal: new AbortController().signal });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('returns the fetch itself when there is no delay', () => {
    const inner: FetchLike = async () => ({ status: 200, ok: true, text: async () => '' });
    expect(delayPosts(inner, 0)).toBe(inner);
    expect(delayPosts(inner, -1)).toBe(inner);
    expect(delayPosts(inner, Number.NaN)).toBe(inner);
  });
});
