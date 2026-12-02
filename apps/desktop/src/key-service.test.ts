import { generateKeyPairSync } from 'node:crypto';
import { KEYS_NOT_SAVED, KeyStore, KeyStoreError, SyntheticKeysApi } from '@improvedbroccoli/kalshi-keys';
import { FakeBox, MemFiles, newFullAccessKey, NOW, NOW_MS } from '@improvedbroccoli/kalshi-keys/testing';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import type { Environment, KeyStatus, MainToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { KeyInputError, KeyService, type KeyServiceDeps } from './key-service';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';

/** A service on the simulated Kalshi, in production (the only environment). The setup makes the read key alone (decision 53). */
function setup(opts: { pick?: 'file' | 'cancel' | 'bad-file' | 'broken'; fullScopes?: string[]; environment?: 'production'; extra?: Partial<KeyServiceDeps> } = {}) {
  const environment = opts.environment ?? 'production';
  const api = new SyntheticKeysApi({ now: () => NOW_MS, attestationExpiresAt: NOW + 7 * 86_400 });
  const full = newFullAccessKey(api, opts.fullScopes);
  const box = new FakeBox();
  const files = new MemFiles();
  const store = new KeyStore({ box, files, sleep: async () => undefined });
  const sent: MainToCore[] = [];
  const logs: string[] = [];
  const broadcasts: KeyStatus[] = [];
  const progress: string[] = [];
  const inProgress: boolean[] = []; // `setupInProgress` as each progress phrase arrived
  const notes: { title: string; body: string }[] = [];
  const confirms: unknown[] = [];
  let answer = true;
  let clock = NOW;
  let confirmGate: Promise<void> | null = null;
  let confirmThrows = false;
  let confirmHook: (() => void) | null = null;
  let progressHook: ((phrase: string) => void) | null = null;
  let pickHook: (() => Promise<void>) | null = null;
  const picks = { count: 0 }; // how many times the file dialog was asked for
  let notifyMode: 'shown' | 'not-shown' | 'throws' | 'void' = 'shown';
  let pickMode = opts.pick;
  const service = new KeyService({
    store,
    environment,
    http: { fetch: api.fetch, environment, baseUrl: KALSHI_BASE_URLS[environment], now: () => NOW_MS },
    sendToCore: (m) => void sent.push(m),
    log: (line) => void logs.push(line),
    broadcast: (s) => void broadcasts.push(s),
    progress: (p) => (progress.push(p), void inProgress.push(service.setupInProgress), progressHook?.(p)),
    notify: (title, body) => {
      notes.push({ title, body }); // every attempt, shown or not
      if (notifyMode === 'throws') throw new Error('no notifications here');
      if (notifyMode === 'void') return;
      return notifyMode === 'shown';
    },
    confirm: async (what) => (confirms.push(what), confirmHook?.(), confirmGate ? (await confirmGate, answer) : confirmThrows ? Promise.reject(new Error('dialog failed')) : answer),
    pickKeyFile: async () => {
      picks.count += 1;
      await pickHook?.();
      if (pickMode === 'cancel') return null;
      if (pickMode === 'bad-file') throw new KeyInputError('that is not a private-key file');
      if (pickMode === 'broken') throw new Error('EACCES: permission denied, open C:\\Users\\secret-name\\key.pem');
      return full.pem;
    },
    now: () => clock,
    sleep: async () => undefined,
    ...opts.extra,
  });
  const start = async () => {
    await service.init();
    await service.onCoreReady(); // a core is up and waiting for its key
  };
  return {
    start, picks, api, full, box, files, store, service, sent, logs, broadcasts, progress, inProgress, notes, confirms,
    setAnswer: (a: boolean) => (answer = a),
    setClock: (t: number) => (clock = t),
    /** Changes what the file dialog does from now on. */
    setPick: (mode: typeof opts.pick) => (pickMode = mode),
    /** Makes the next confirmations wait until the returned function is called. */
    holdConfirmations: () => {
      let release!: () => void;
      confirmGate = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    makeConfirmationsFail: (fails = true) => (confirmThrows = fails),
    onConfirm: (f: () => void) => (confirmHook = f),
    /** Runs as each progress phrase arrives (after the service has set `setupInProgress` for that step). */
    onProgress: (f: (phrase: string) => void) => (progressHook = f),
    /** Runs while the file dialog is open, before it answers. */
    onPick: (f: () => Promise<void>) => (pickHook = f),
    setNotify: (mode: typeof notifyMode) => (notifyMode = mode),
  };
}

describe('the full-access key (decision 29)', () => {
  const DELETING = 'Deleting the full-access key on Kalshi…';
  const LEFT_LINE = 'key setup: the full-access key may still be on Kalshi; the owner deletes it there';

  it('a setup the rule tells to delete it deletes it on Kalshi, and the outcome says nothing more', async () => {
    const t = setup({ extra: { deleteSetupKey: () => true } });
    await t.start();
    const out = await t.service.bootstrap(t.full.keyId);
    expect(out.ok).toBe(true);
    expect('setupKeyLeft' in out).toBe(false);
    expect(t.api.keyIds).not.toContain(t.full.keyId);
    expect(t.progress).toContain(DELETING);
    expect(t.logs).not.toContain(LEFT_LINE);
  });

  it('holds the quit gate while the key is deleted, and lets it go when the setup is done', async () => {
    const t = setup({ extra: { deleteSetupKey: () => true } });
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Checking the new key with Kalshi…', 'Storing the key…', DELETING, 'Done.']);
    expect(t.inProgress).toEqual([false, true, true, true, true, false]);
    expect(t.service.setupInProgress).toBe(false);
  });

  it('keeps it when the rule is left out, says anything but true, or throws', async () => {
    for (const extra of [{}, { deleteSetupKey: () => false }, { deleteSetupKey: () => 'yes' as unknown as boolean }, { deleteSetupKey: (): boolean => { throw new Error('boom'); } }]) {
      const t = setup({ extra });
      await t.start();
      expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
      expect(t.api.keyIds).toContain(t.full.keyId);
      expect(t.progress).not.toContain(DELETING);
    }
  });

  it('says the key is left, and logs one fixed line, when Kalshi does not delete it', async () => {
    const t = setup({ extra: { deleteSetupKey: () => true } });
    await t.start();
    t.onProgress((p) => p === DELETING && t.api.failNext(403, 'insufficient_scope', 2)); // the delete and the listing after it
    const out = await t.service.bootstrap(t.full.keyId);
    expect(out).toMatchObject({ ok: true, setupKeyLeft: true });
    expect(t.api.keyIds).toContain(t.full.keyId);
    expect(t.logs.filter((l) => l === LEFT_LINE)).toHaveLength(1);
    for (const l of t.logs) expect(l).not.toContain(t.full.keyId);
  });
});

/** A service with a core up and keys set up: what the attestation reports need (a report with no read key held is ignored). */
async function keyed() {
  const t = setup();
  await t.start();
  await t.service.bootstrap(t.full.keyId);
  return t;
}

const keysMessages = (sent: MainToCore[]) => sent.filter((m): m is Extract<MainToCore, { type: 'keys' }> => m.type === 'keys');

describe('before any keys exist', () => {
  it('is public data only, tells the core there is no key, and shows nothing about keys', async () => {
    const t = setup();
    await t.start();
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null, attestation: { level: 'unknown' } });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
  });
});

describe('the first read of the saved keys', () => {
  it('is not loaded before the first init() has finished, and is after it', async () => {
    const t = setup();
    expect(t.service.loaded).toBe(false);
    const reading = t.service.init();
    expect(t.service.loaded).toBe(false); // still reading: status() is only the empty default
    await reading;
    expect(t.service.loaded).toBe(true);
  });

  it('is already loaded when the first broadcast is made, and a status asked from inside it is the real one', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const seen: { loaded: boolean; capability: string }[] = [];
    const fresh: KeyService = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },       sendToCore: () => undefined, progress: () => undefined, notify: () => true, confirm: async () => true,
      broadcast: () => void seen.push({ loaded: fresh.loaded, capability: fresh.status().capability }),
      pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    expect(fresh.loaded).toBe(false);
    await fresh.init();
    expect(seen).toEqual([{ loaded: true, capability: 'read-only' }]);
  });

  it('is loaded after a first read that found a trouble, not left unknown', async () => {
    const t = setup();
    t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
    await t.service.init();
    expect(t.service.loaded).toBe(true);
    expect(t.service.status()).toMatchObject({ capability: 'unavailable' });
  });

  it('is loaded after a removal that overtook the first read (the removal settled what is stored)', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const fresh = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },       sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => true, confirm: async () => true,
      pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    expect(fresh.loaded).toBe(false);
    const reading = fresh.init();
    const removal = fresh.remove();
    await Promise.all([reading, removal]);
    expect(fresh.loaded).toBe(true);
    expect(fresh.status().capability).toBe('public');
  });
});

describe('a quit that has begun', () => {
  it('refuses a new setup in a fixed phrase, without asking for a file or calling Kalshi', async () => {
    const t = setup();
    await t.start();
    t.service.beginClosing();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    expect(t.picks.count).toBe(0); // the file dialog was never asked for
    expect(t.api.calls).toEqual([]);
    expect(t.progress).toEqual([]);
    expect(t.files.files.size).toBe(0);
    expect(t.service.setupInProgress).toBe(false);
  });

  it('does not interrupt a setup that is already creating keys', async () => {
    const t = setup();
    await t.start();
    let inProgressAtQuit: boolean | undefined;
    t.onProgress((phrase) => {
      if (phrase !== 'Creating the read key…') return;
      inProgressAtQuit = t.service.setupInProgress; // the service has marked the setup as creating keys before this runs
      t.service.beginClosing();
    });
    const running = t.service.bootstrap(t.full.keyId);
    expect((await running).ok).toBe(true);
    expect(inProgressAtQuit).toBe(true);
    expect(t.service.status().capability).toBe('read-only');
    expect(t.api.keyIds).toHaveLength(2); // the full-access key and the new read key
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' }); // a second one is refused
  });

  it('stops a setup whose quit began while the file dialog was open, before it asks Kalshi anything', async () => {
    const t = setup();
    await t.start();
    t.onPick(async () => t.service.beginClosing());
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    expect(t.api.calls).toEqual([]);
    expect(t.progress).toEqual([]);
    expect(t.files.files.size).toBe(0);
    expect(t.service.setupInProgress).toBe(false);
    expect(await t.service.remove()).toMatchObject({ ok: true }); // and the service is not left busy
  });

  it('stops a setup whose quit began during its first check with Kalshi, before any key is created', async () => {
    const t = setup();
    await t.start();
    t.onProgress((phrase) => {
      if (phrase === 'Checking the key…') t.service.beginClosing(); // the quit gate sees no setup in progress here
    });
    expect(t.service.setupInProgress).toBe(false);
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    expect(t.api.keyIds).toEqual([t.full.keyId]); // nothing was created on Kalshi
    expect(t.api.calls.some((c) => c.method === 'POST')).toBe(false);
    expect(t.api.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(t.inProgress.every((v) => !v)).toBe(true); // never counted as a setup in progress
    expect(t.service.setupInProgress).toBe(false);
    expect(t.files.files.size).toBe(0);
    expect(t.service.status().capability).toBe('public');
  });

  it('answers that it is closing, not that it is busy, when both are true', async () => {
    const t = setup();
    await t.start();
    const first = t.service.bootstrap(t.full.keyId); // now busy
    t.service.beginClosing();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    await first;
  });

  it('leaves the status and a removal as they were', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.service.beginClosing();
    expect(t.service.status().capability).toBe('read-only');
    expect((await t.service.remove()).ok).toBe(true);
  });
});

describe('bootstrap', () => {
  it('creates and stores the read key, hands it to the core, and ends READ-ONLY', async () => {
    const t = setup();
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(true);
    const status = t.service.status();
    expect(status.capability).toBe('read-only');
    expect(status.readFingerprint).toHaveLength(4);
    const last = keysMessages(t.sent).at(-1)!;
    expect(last).toEqual({ type: 'keys', read: await t.store.loadKey('read') }); // the stored read key, and nothing else in the message
    expect(last.read!.pem).toContain('BEGIN PRIVATE KEY');
    expect(last.read!.keyId.endsWith(status.readFingerprint!)).toBe(true);
  });

  it('asks Kalshi for the read key alone (decision 53): no key with any write scope is made, and none is stored', async () => {
    const t = setup();
    await t.start();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/api_keys/generate'))).toHaveLength(1);
    expect(t.api.keyIds).toHaveLength(2); // the full-access key and the read key
    expect(t.api.keyIds.filter((id) => id !== t.full.keyId).map((id) => t.api.scopesOf(id))).toEqual([['read']]);
    expect(t.api.keyIds.map((id) => t.api.scopesOf(id)).some((scopes) => scopes?.some((s) => s.startsWith('write')) && !scopes.includes('write'))).toBe(false);
    expect(await t.store.has('read')).toBe(true);
    expect(await t.store.has('trading')).toBe(false);
    expect(t.files.files.has('trading.enc')).toBe(false);
    expect(t.progress).not.toContain('Creating the trading key…');
  });

  it('shows progress phrases, and never a secret, in anything the page receives', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Checking the new key with Kalshi…', 'Storing the key…', 'Done.']);
    const read = (await t.store.loadKey('read'))!;
    const toPage = JSON.stringify({ broadcasts: t.broadcasts, status: t.service.status(), progress: t.progress });
    for (const secret of [read.keyId, t.full.keyId, read.pem.slice(30, 60), t.full.pem.slice(30, 60), 'BEGIN']) expect(toPage, secret).not.toContain(secret);
  });

  it('fails in a fixed phrase and changes nothing when the key cannot create keys', async () => {
    const t = setup({ fullScopes: ['read'] });
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'that key cannot create keys: it needs the full read and write access' });
    expect(t.service.status().capability).toBe('public');
    expect(keysMessages(t.sent).every((m) => m.read === null)).toBe(true); // the core still has no key
    expect(t.files.files.size).toBe(0);
  });

  it('says so when the owner cancels the file dialog, without calling Kalshi', async () => {
    const t = setup({ pick: 'cancel' });
    await t.start();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'No key file was chosen.' });
    expect(t.api.calls).toEqual([]);
  });

  it('refuses to run two setups at once', async () => {
    const t = setup();
    await t.start();
    const first = t.service.bootstrap(t.full.keyId);
    const second = await t.service.bootstrap(t.full.keyId);
    expect(second).toEqual({ ok: false, message: 'a key change is already running' });
    expect((await first).ok).toBe(true);
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true); // and afterwards a new one is fine
  });

  it('rotation asks for a native confirmation, and deletes the old keys on Kalshi when confirmed', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const old = (await t.store.loadKey('read'))!.keyId;
    t.confirms.length = 0;
    await t.service.bootstrap(t.full.keyId);
    expect(t.confirms).toEqual([{ kind: 'delete-old', count: 1, environment: 'production' }]);
    expect(t.api.keyIds).not.toContain(old);
    expect(t.api.keyIds).toHaveLength(2);
  });

  it('rotation hands the core the new key before the owner is asked about deleting the old one, and the old key still exists then', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const old = (await t.store.loadKey('read'))!.keyId;
    t.sent.length = 0;
    let atAsk: { read: string | undefined; oldOnKalshi: boolean } | null = null;
    t.onConfirm(() => {
      const last = keysMessages(t.sent).at(-1);
      atAsk = { read: last?.read?.keyId, oldOnKalshi: t.api.keyIds.includes(old) };
    });
    await t.service.bootstrap(t.full.keyId);
    const fresh = (await t.store.loadKey('read'))!.keyId;
    expect(fresh).not.toBe(old);
    expect(atAsk).toEqual({ read: fresh, oldOnKalshi: true });
    expect(t.api.keyIds).not.toContain(old); // deleted after the hand-over, once the owner agreed
  });

  it('keeps the old key on Kalshi when the owner declines the deletion', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.setAnswer(false);
    await t.service.bootstrap(t.full.keyId);
    expect(t.api.keyIds).toHaveLength(3);
  });
});

describe('the core and its restarts', () => {
  it('hands the keys to a core that has restarted, decrypting each afresh every time rather than keeping it', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const decrypts = t.box.decryptCalls;
    t.sent.length = 0;
    await t.service.onCoreReady();
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toHaveLength(2);
    expect(keysMessages(t.sent).every((m) => m.read !== null)).toBe(true);
    expect(t.box.decryptCalls).toBe(decrypts + 2); // the read key, at each of the two hand-overs
  });

  it('survives a restart of the whole app: the keys are found again from disk', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const again = new KeyService({
      store: t.store,
      environment: 'production' as const,
      http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE },
            sendToCore: () => undefined,
      broadcast: () => undefined,
      progress: () => undefined,
      notify: () => undefined,
      confirm: async () => true,
      pickKeyFile: async () => null,
      now: () => NOW,
    });
    await again.init();
    await again.onCoreReady();
    expect(again.status()).toMatchObject({ capability: 'read-only', readFingerprint: t.service.status().readFingerprint });
  });
});

describe('when the keys cannot be read', () => {
  it('shows KEYS UNAVAILABLE with a fixed phrase, tells the core there is no key, and recovers when storage comes back', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.box.isAvailable = false;
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'secure storage is not available' });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
    t.box.isAvailable = true;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'read-only', problem: null });
  });

  it('treats a damaged information file as an error, not as "no keys"', async () => {
    const t = setup();
    t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
    await t.start();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'the saved keys could not be read' });
  });

  it('shows an undecryptable key file as unavailable too', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.box.decryptFailures = 99;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'the saved keys could not be read' });
  });
});

describe('removing the keys', () => {
  it('does nothing unless the owner confirms natively', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.setAnswer(false);
    expect(await t.service.remove()).toEqual({ ok: false, message: 'Nothing was removed.' });
    expect(t.service.status().capability).toBe('read-only');
    expect(t.confirms.at(-1)).toEqual({ kind: 'remove', environment: 'production' });
  });

  it('deletes the local files, tells the core to forget the key, and goes back to public data only', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.sent.length = 0;
    const outcome = await t.service.remove();
    expect(outcome.ok).toBe(true);
    expect(t.files.files.size).toBe(0);
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, attestation: { level: 'unknown', expiresAt: null } });
    expect(t.api.keyIds).toHaveLength(2); // removing locally does not touch Kalshi
  });
});

describe('the attestation date and its notices', () => {
  const day = 86_400;
  const ok = (expiresAt: number | null, at = NOW) => ({ ok: true, expiresAt, checkedAt: at });

  it('reports the date and a level that moves on as time passes', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 5 * day));
    expect(t.service.status().attestation).toEqual({ level: 'ok', expiresAt: NOW + 5 * day, checkedAt: NOW });
    t.setClock(NOW + 3 * day);
    expect(t.service.status().attestation.level).toBe('warn');
    t.setClock(NOW + 6 * day);
    expect(t.service.status().attestation.level).toBe('expired');
  });

  it('pops one notice at the first warning, then at most every 12 hours', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 2 * day));
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.title).toBe('Location verification expires soon');
    t.setClock(NOW + 3600);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 3600));
    expect(t.notes).toHaveLength(1);
    t.setClock(NOW + 12 * 3600);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 12 * 3600));
    expect(t.notes).toHaveLength(2);
  });

  it('does not count a notice that could not be shown (it returned false): the next report tries again', async () => {
    const t = await keyed();
    t.setNotify('not-shown');
    t.service.onAttestation(ok(NOW + 2 * day));
    expect(t.notes).toHaveLength(1);
    t.setNotify('shown');
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 60)); // a minute later: it would be held back for 12 hours had the first one popped
    expect(t.notes).toHaveLength(2);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 120)); // now it did pop, so this one waits
    expect(t.notes).toHaveLength(2);
  });

  it('does not count a notice whose call threw: the next report tries again, and the page still gets the status', async () => {
    const t = await keyed();
    t.setNotify('throws');
    const before = t.broadcasts.length;
    t.service.onAttestation(ok(NOW + 2 * day));
    expect(t.notes).toHaveLength(1);
    expect(t.broadcasts).toHaveLength(before + 1);
    t.setNotify('shown');
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 60));
    expect(t.notes).toHaveLength(2);
  });

  it('counts a notice whose call returned nothing as shown (a notify that returns no value)', async () => {
    const t = await keyed();
    t.setNotify('void');
    t.service.onAttestation(ok(NOW + 2 * day));
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 60));
    expect(t.notes).toHaveLength(1);
  });

  it('pops a notice at once when the date has passed, even soon after a warning', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 2 * day));
    t.setClock(NOW + 2 * day + 60);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 2 * day + 60));
    expect(t.notes.map((n) => n.title)).toEqual(['Location verification expires soon', 'Location verification expired']);
  });

  it('pops nothing while the date is far off or unknown', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 30 * day));
    t.service.onAttestation(ok(null));
    expect(t.notes).toEqual([]);
  });

  it('shows the core\'s fixed phrase when the key check fails, and nothing else', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: false, expiresAt: null, checkedAt: NOW, problem: 'Kalshi did not accept the read key' });
    expect(t.service.status().problem).toBe('Kalshi did not accept the read key');
  });

  it('broadcasts every change to the page', async () => {
    const t = await keyed();
    const before = t.broadcasts.length;
    t.service.onAttestation(ok(NOW + 5 * day));
    expect(t.broadcasts).toHaveLength(before + 1);
  });
});

describe('synthetic mode', () => {
  it('tells the page which throwaway key ID to type', async () => {
    const t = setup();
    const synthetic = new KeyService({ ...{
      store: t.store, environment: 'production' as const, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE }, sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined,
      notify: () => undefined, confirm: async () => true, pickKeyFile: async () => null, now: () => NOW,
    }, syntheticKeyId: 'synthetic-full-access' });
    expect(synthetic.status()).toMatchObject({ synthetic: true, syntheticKeyId: 'synthetic-full-access' });
    expect(t.service.status()).toMatchObject({ synthetic: false, syntheticKeyId: null });
  });
});

describe('the order of things around the core', () => {
  it('sends nothing to a core that is not ready yet, and the key as soon as it is', async () => {
    const t = setup();
    await t.service.init(); // the app is up, no core yet
    await t.service.bootstrap(t.full.keyId);
    expect(t.sent).toEqual([]); // the keys are stored, but there is nobody to tell
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toHaveLength(1);
    expect(keysMessages(t.sent)[0]!.read).not.toBeNull();
  });

  it('stops sending when the core is gone, and resumes when the next one is ready', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.service.onCoreGone();
    t.sent.length = 0;
    t.setAnswer(true);
    await t.service.remove();
    expect(t.sent).toEqual([]);
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
  });
});

describe('what a replace reports', () => {
  it('says how many old keys remain on Kalshi when the owner declines, and none when they were deleted', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.setAnswer(false);
    const declined = await t.service.bootstrap(t.full.keyId);
    expect(declined).toMatchObject({ ok: true, oldKeysLeft: 1 });
    t.setAnswer(true);
    const accepted = await t.service.bootstrap(t.full.keyId);
    // The one kept last time is found again by name, with the one stored: both are deleted.
    expect(accepted).toMatchObject({ ok: true, oldKeysLeft: 0 });
    expect(t.confirms.at(-1)).toEqual({ kind: 'delete-old', count: 2, environment: 'production' });
    expect(t.api.keyIds).toHaveLength(2);
  });

  it('still reads the keys afresh and tells the core when only the clean-up question failed', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.makeConfirmationsFail();
    t.sent.length = 0;
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toMatchObject({ ok: true, oldKeysLeft: 1 });
    expect(t.service.status().capability).toBe('read-only');
    expect(keysMessages(t.sent).at(-1)!.read).not.toBeNull(); // the core got the NEW read key
  });

  it('never decrypts a private key just to learn the old IDs', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const oldRead = (await t.store.loadKey('read'))!.pem.slice(30, 60);
    t.box.decryptCalls = 0;
    t.sent.length = 0;
    await t.service.bootstrap(t.full.keyId);
    // ids.enc twice (the old IDs for the offer, and the store's own read of them as it saves the one key), and the new read key handed to the
    // core twice (right after it is stored, before the old key is offered for deletion, and again when the setup ends): the old key stays encrypted.
    expect(t.box.decryptCalls).toBe(4);
    expect(JSON.stringify(t.sent)).not.toContain(oldRead);
  });
});

describe('a setup in progress', () => {
  it('is known to be in progress from the first key made until the keys are stored', async () => {
    const t = setup();
    await t.start();
    expect(t.service.setupInProgress).toBe(false);
    await t.service.bootstrap(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Checking the new key with Kalshi…', 'Storing the key…', 'Done.']);
    expect(t.inProgress).toEqual([false, true, true, true, false]);
    expect(t.service.setupInProgress).toBe(false);
  });

  it('is not in progress any more after a failure that comes after the keys were made', async () => {
    const t = setup();
    await t.start();
    t.files.failNextWrite = true; // saving fails, after Kalshi made both keys
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(false);
    expect(t.inProgress).toContain(true); // it really was in progress
    expect(t.service.setupInProgress).toBe(false);
    expect(t.api.keyIds).toHaveLength(1); // and the keys were cleaned up
  });

  it('cannot start while a removal is waiting for its confirmation, and the other way round', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const release = t.holdConfirmations();
    const removing = t.service.remove();
    await Promise.resolve();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'a key change is already running' });
    expect(await t.service.remove()).toEqual({ ok: false, message: 'a key change is already running' });
    release();
    expect((await removing).ok).toBe(true);
    expect(t.service.status().capability).toBe('public');
  });
});

describe('what the owner chose', () => {
  it('shows a specific message for a file that is not a private-key file', async () => {
    const t = setup({ pick: 'bad-file' });
    await t.start();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'that is not a private-key file' });
    expect(t.api.calls).toEqual([]);
  });

  it('shows a fixed message, not the system\'s text, when reading the file fails for another reason', async () => {
    const t = setup({ pick: 'broken' });
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'that file could not be read' });
    expect(JSON.stringify(outcome)).not.toContain('secret-name');
  });

  it('can start another setup right after one that failed on the file', async () => {
    const t = setup({ pick: 'bad-file' });
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(false);
  });
});

describe('a key whose file is missing', () => {
  it('fails closed at init(): KEYS UNAVAILABLE and no key for the core, instead of claiming a capability it does not have', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.files.files.delete('read.enc');
    t.sent.length = 0;
    await t.service.init();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'a saved key file is missing' });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
  });

  it('also at a hand-over to the core, which is told there is no key', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.files.files.delete('read.enc');
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'a saved key file is missing' });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
  });
});

describe('a core that goes away while its key is being read', () => {
  it('is sent nothing, and an older read cannot overtake a newer one', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.sent.length = 0;
    const slow = t.service.onCoreReady();
    t.service.onCoreGone(); // the core exits while the key is being decrypted
    await slow;
    expect(t.sent).toEqual([]);
    t.sent.length = 0;
    const first = t.service.onCoreReady();
    const second = t.service.onCoreReady(); // a newer hand-over starts before the first finished
    await Promise.all([first, second]);
    expect(keysMessages(t.sent)).toHaveLength(1); // only the newest one delivered
  });
});

describe('notices and problems', () => {
  const day = 86_400;

  it('pops again after a restart of the app while the date is still within 3 days (the timer is kept in memory only)', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: NOW + 2 * day, checkedAt: NOW });
    expect(t.notes).toHaveLength(1);
    const again = await keyed();
    again.service.onAttestation({ ok: true, expiresAt: NOW + 2 * day, checkedAt: NOW });
    expect(again.notes).toHaveLength(1);
  });

  it('keeps showing the warning and the date when a later check fails but carries the last known date', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: NOW + 2 * day, checkedAt: NOW });
    t.service.onAttestation({ ok: false, expiresAt: NOW + 2 * day, checkedAt: NOW + 300, problem: 'could not reach Kalshi' });
    expect(t.service.status()).toMatchObject({ problem: 'could not reach Kalshi', attestation: { level: 'warn', expiresAt: NOW + 2 * day } });
  });

  it('shows a problem phrase even when the check itself succeeded (a date that could not be read)', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: null, checkedAt: NOW, problem: 'Kalshi sent a location-verification date improvedbroccoli could not read' });
    expect(t.service.status().problem).toBe('Kalshi sent a location-verification date improvedbroccoli could not read');
  });
});

describe('the question about the old keys', () => {
  it('is not a setup in progress: the new keys are already saved, so a quit loses nothing', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    let during: boolean | null = null;
    t.onConfirm(() => (during = t.service.setupInProgress));
    await t.service.bootstrap(t.full.keyId);
    expect(during).toBe(false);
  });
});

describe('a page that is gone', () => {
  it('does not make a setup or a removal fail after the work was done', async () => {
    const t = setup();
    const gone = () => {
      throw new Error('Object has been destroyed');
    };
    const service = new KeyService({
      store: t.store, environment: 'production' as const, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, sendToCore: () => undefined,
      broadcast: gone, progress: gone, notify: () => undefined, confirm: async () => true, pickKeyFile: async () => t.full.pem,
      now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(service.status().capability).toBe('read-only');
    expect((await service.remove()).ok).toBe(true);
    expect(service.status().capability).toBe('public');
  });
});

describe('a core or a notification that throws', () => {
  it('does not make a removal or a safety notice fail', async () => {
    const t = setup();
    const service = new KeyService({
      store: t.store, environment: 'production' as const, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },       sendToCore: () => { throw new Error('channel closed'); },
      broadcast: () => undefined, progress: () => undefined,
      notify: () => { throw new Error('no notifications here'); },
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    await service.onCoreReady();
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    service.onAttestation({ ok: true, expiresAt: NOW + 2 * 86_400, checkedAt: NOW });
    expect((await service.remove()).ok).toBe(true);
    expect(service.status().capability).toBe('public');
  });
});

describe('a read trouble that goes away by itself', () => {
  it('reads the keys again after 10 seconds, up to three times, and recovers when the trouble ends', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.readError = new Error('EBUSY: held by a scan');
      await t.service.init();
      expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'the saved keys could not be read' });
      t.files.readError = null; // the lock lets go
      await vi.advanceTimersByTimeAsync(9_000);
      expect(t.service.status().capability).toBe('unavailable'); // not yet
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.service.status()).toMatchObject({ capability: 'read-only', problem: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after three tries; the next restart or change reads again', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.readError = new Error('EBUSY');
      const before = t.broadcasts.length;
      await t.service.init();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(t.broadcasts.length - before).toBe(4); // the first read and three retries, then no more
      t.files.readError = null;
      await t.service.init(); // a change (or a restart) reads again, and the count starts afresh
      expect(t.service.status().capability).toBe('read-only');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not read again by itself for a missing file: waiting does not bring it back', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.files.delete('read.enc');
      await t.service.init();
      const after = t.broadcasts.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(t.broadcasts.length).toBe(after);
      expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'a saved key file is missing' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops trying once the keys are removed', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.readError = new Error('EBUSY');
      await t.service.init();
      t.files.readError = null;
      await t.service.remove();
      const after = t.broadcasts.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.broadcasts.length).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the clean-up of an unlisted trading key', () => {
  it('is done at each init(), after the information file was read', async () => {
    const t = setup();
    const order: string[] = [];
    const metadata = t.store.metadata.bind(t.store);
    vi.spyOn(t.store, 'metadata').mockImplementation(async () => (order.push('metadata'), metadata()));
    const cleanup = vi.spyOn(t.store, 'removeUnlistedTradingKey').mockImplementation(async () => void order.push('cleanup'));
    await t.service.init();
    expect(order).toEqual(['metadata', 'cleanup']);
    await t.service.init();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('is not done when the information file could not be read', async () => {
    const t = setup();
    t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
    const cleanup = vi.spyOn(t.store, 'removeUnlistedTradingKey');
    await t.service.init();
    expect(cleanup).not.toHaveBeenCalled();
    expect(t.service.status().capability).toBe('unavailable');
  });

  it('does not make the read fail when it throws (it should not, but the service guards anyway)', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    vi.spyOn(t.store, 'removeUnlistedTradingKey').mockRejectedValue(new Error('EPERM: C:\\Users\\secret-name\\trading.enc'));
    await t.service.init();
    expect(t.service.status()).toMatchObject({ capability: 'read-only', problem: null });
  });
});

describe('the environment (KaDesk\'s decision 19)', () => {
  const base = (t: ReturnType<typeof setup>) => ({
    store: t.store, sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
    confirm: async () => true, pickKeyFile: async () => null, now: () => NOW,
  });
  const MISMATCH = 'the key service and its Kalshi calls must be for the same environment';

  it('refuses to be built for one environment with Kalshi calls for another (values from outside the type system)', () => {
    const t = setup();
    const demo = 'demo' as unknown as Environment;
    expect(() => new KeyService({ ...base(t), environment: demo, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE } })).toThrow(MISMATCH);
    expect(() => new KeyService({ ...base(t), environment: 'production', http: { fetch: t.api.fetch, environment: demo as 'production', baseUrl: BASE } })).toThrow(MISMATCH);
  });

  it('refuses an environment that is not production, even when both sides agree', () => {
    const t = setup();
    const demo = 'demo' as unknown as Environment;
    expect(() => new KeyService({ ...base(t), environment: demo, http: { fetch: t.api.fetch, environment: demo as 'production', baseUrl: BASE } })).toThrow(MISMATCH);
    expect(() => new KeyService({ ...base(t), environment: 'staging' as never, http: { fetch: t.api.fetch, environment: 'staging' as never, baseUrl: BASE } })).toThrow(MISMATCH);
  });

  it('is built when both sides name the same environment, and its confirmations carry it', async () => {
    const t = setup();
    const asked: unknown[] = [];
    const service = new KeyService({
      ...base(t), environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE },
      confirm: async (what) => (asked.push(what), true),
    });
    expect((await service.remove()).ok).toBe(true);
    expect(asked).toEqual([{ kind: 'remove', environment: 'production' }]);
  });
});

describe('the environment in the status', () => {
  it('carries the environment the service was built for, in the status and in a broadcast', async () => {
    const t = setup();
    expect(t.service.status().environment).toBe('production');
    await t.service.init();
    expect(t.service.status().environment).toBe('production');
    await t.service.remove();
    expect(t.broadcasts.length).toBeGreaterThan(0);
    expect(t.broadcasts.every((b) => b.environment === 'production')).toBe(true);
  });
});

describe('a confirmation that throws', () => {
  it('answers a fixed phrase for a removal, removes nothing, and leaves the service free', async () => {
    const t = await keyed();
    t.makeConfirmationsFail(); // the dialog's window was destroyed
    const outcome = await t.service.remove();
    expect(outcome).toEqual({ ok: false, message: 'Nothing was removed: the confirmation could not be shown.' });
    expect(JSON.stringify(outcome)).not.toContain('dialog failed');
    expect(t.service.status().capability).toBe('read-only');
    t.makeConfirmationsFail(false);
    expect((await t.service.remove()).ok).toBe(true); // not stuck busy
  });

  it('does not fail a setup whose delete-old question throws at once (not only one that rejects), and leaves the service free', async () => {
    const t = await keyed();
    const service = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },       sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: () => { throw new Error('Object has been destroyed'); }, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    expect(await service.bootstrap(t.full.keyId)).toMatchObject({ ok: true, oldKeysLeft: 1 });
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true); // not stuck busy
  });
});

describe('a removal whose deletion fails', () => {
  it('says so in a fixed phrase, is never reported as done, reads the state again, and leaves the service free', async () => {
    const t = await keyed();
    const spy = vi.spyOn(t.store, 'remove').mockRejectedValue(new Error('EPERM: C:\\Users\\secret-name\\read.enc'));
    t.sent.length = 0;
    const before = t.broadcasts.length;
    const outcome = await t.service.remove();
    expect(outcome).toEqual({ ok: false, message: 'the keys could not be removed' });
    expect(JSON.stringify(outcome)).not.toContain('secret-name');
    expect(t.broadcasts.length).toBeGreaterThan(before); // the state was read again and the page told
    expect(t.service.status().capability).toBe('read-only'); // nothing was deleted: the keys are still there
    expect(keysMessages(t.sent).at(-1)).toMatchObject({ type: 'keys', read: expect.anything() }); // and the core still has its key
    spy.mockRestore();
    expect((await t.service.remove()).ok).toBe(true); // not stuck busy
    expect(t.service.status().capability).toBe('public');
  });

  it('shows what is really left when some files are already gone, and drops an attestation date with no read key', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: NOW + 5 * 86_400, checkedAt: NOW });
    expect(t.service.status().attestation.expiresAt).toBe(NOW + 5 * 86_400);
    vi.spyOn(t.store, 'remove').mockImplementation(async () => {
      t.files.files.clear(); // the files went, then the call failed
      throw new Error('EBUSY');
    });
    t.sent.length = 0;
    expect(await t.service.remove()).toEqual({ ok: false, message: 'the keys could not be removed' });
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null, attestation: { level: 'unknown', expiresAt: null, checkedAt: null } });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null }]);
  });
});

describe('the key ID the owner types', () => {
  it('is taken without the spaces around it', async () => {
    const t = setup();
    await t.start();
    const outcome = await t.service.bootstrap(`  ${t.full.keyId}	 `);
    expect(outcome).toMatchObject({ ok: true });
    expect(t.service.status()).toMatchObject({ capability: 'read-only' });
  });
});

describe('a read that is still going when the keys are removed (init)', () => {
  it('does not put back what it read: no late "a saved key file is missing", and no retry', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      let release!: () => void;
      vi.spyOn(t.store, 'has').mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(false)))); // the read waits at the file check
      const slow = t.service.init(); // as the retry timer would, after a lock at start-up
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.service.remove()).toMatchObject({ ok: true });
      t.sent.length = 0;
      const broadcasts = t.broadcasts.length;
      release();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null });
      expect(t.broadcasts).toHaveLength(broadcasts);
      expect(t.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not put back what it read when the removal fails part-way either: the re-read after the failure counts', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      const before = await t.store.metadata(); // both keys listed
      let release!: () => void;
      vi.spyOn(t.store, 'metadata').mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(before))));
      const slow = t.service.init(); // a read that started before the removal
      await vi.advanceTimersByTimeAsync(0);
      const realRemove = t.store.remove.bind(t.store);
      vi.spyOn(t.store, 'remove').mockImplementationOnce(async () => {
        await realRemove(); // the files go
        throw new Error('EBUSY'); // but the removal reports a failure
      });
      expect(await t.service.remove()).toEqual({ ok: false, message: 'the keys could not be removed' });
      expect(t.service.status()).toMatchObject({ capability: 'public', problem: null }); // the re-read: nothing is left
      release();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not put back a read trouble either', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      let fail!: () => void;
      vi.spyOn(t.store, 'metadata').mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('EBUSY')))));
      const slow = t.service.init();
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.service.remove()).toMatchObject({ ok: true });
      fail();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', problem: null });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a setup whose key files cannot be saved', () => {
  const NOT_SAVED = KEYS_NOT_SAVED;

  it('says so in a fixed phrase, not "failed unexpectedly", and never shows the file layer\'s own text', async () => {
    const t = setup();
    await t.start();
    t.files.failNextWrite = true; // the file layer throws "disk full"
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: NOT_SAVED });
    expect(JSON.stringify(outcome)).not.toContain('disk full');
    expect(t.api.keyIds).toHaveLength(1); // the keys made on Kalshi were cleaned up
  });

  it('keeps the warning about unused keys on Kalshi when the clean-up could not finish', async () => {
    const t = setup();
    const service = new KeyService({
      store: t.store, environment: 'production',       http: {
        fetch: ((url: string, init: Parameters<typeof t.api.fetch>[1]) =>
          init.method === 'DELETE' ? Promise.resolve({ status: 500, ok: false, text: async () => '' }) : t.api.fetch(url, init)) as typeof t.api.fetch,
        environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS,
      },
      sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    t.files.failNextWrite = true;
    expect(await service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: `${NOT_SAVED}; unused improvedbroccoli keys may remain on Kalshi: check its API keys page` });
  });

  it('leaves the phrase for files that could not be restored as the setup gave it', async () => {
    const t = setup();
    await t.start();
    t.files.failNextWrite = 'inconsistent';
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.message).toMatch(/^the new keys could not be saved, and the state of the saved key files could not be confirmed/);
  });
});

describe('a setup that fails in a way nobody expected', () => {
  it('shows only the fixed phrase, never the error\'s own text, and leaves the service free', async () => {
    const t = setup();
    await t.start();
    const spy = vi.spyOn(t.store, 'preflight').mockRejectedValue(new Error('EPERM: C:\\Users\\secret-name\\keys.json'));
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'the key setup failed unexpectedly' });
    expect(JSON.stringify(outcome)).not.toContain('secret-name');
    spy.mockRestore();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true); // not stuck busy
  });
});

describe('an attestation report when no read key is held', () => {
  const report = { ok: true, expiresAt: NOW + 2 * 86_400, checkedAt: NOW };

  it('is ignored before any setup: no date, no notice, nothing sent to the page', async () => {
    const t = setup();
    await t.start();
    const before = t.broadcasts.length;
    t.service.onAttestation(report);
    expect(t.notes).toEqual([]);
    expect(t.broadcasts).toHaveLength(before);
    expect(t.service.status().attestation).toEqual({ level: 'unknown', expiresAt: null, checkedAt: null });
  });

  it('is ignored after a removal, so a report about the old key cannot refill the status or pop a notice', async () => {
    const t = await keyed();
    await t.service.remove();
    const before = t.broadcasts.length;
    t.service.onAttestation(report);
    expect(t.notes).toEqual([]);
    expect(t.broadcasts).toHaveLength(before);
    expect(t.service.status()).toMatchObject({ problem: null, attestation: { level: 'unknown', expiresAt: null, checkedAt: null } });
  });
});

describe('a key read that is still going when the keys are removed', () => {
  async function inFlight() {
    const t = await keyed();
    const key = (await t.store.loadKey('read'))!;
    let finish!: { ok: () => void; fail: () => void };
    vi.spyOn(t.store, 'loadKey').mockImplementation(
      () => new Promise((resolve, reject) => (finish = { ok: () => resolve(key), fail: () => reject(new KeyStoreError('unavailable', 'encryption is not available')) })),
    );
    const slow = t.service.onCoreReady(); // the read starts, and waits
    expect(await t.service.remove()).toMatchObject({ ok: true });
    t.sent.length = 0;
    const broadcasts = t.broadcasts.length;
    return { t, slow, finish, broadcasts };
  }

  it('delivers no key to the core when it finishes afterwards', async () => {
    const { t, slow, finish, broadcasts } = await inFlight();
    finish.ok();
    await slow;
    expect(keysMessages(t.sent)).toEqual([]); // the removal called the read off: the core keeps "no key"
    expect(t.broadcasts).toHaveLength(broadcasts);
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null });
  });

  it('changes nothing when it fails afterwards: no late KEYS UNAVAILABLE, no retry', async () => {
    vi.useFakeTimers();
    try {
      const { t, slow, finish, broadcasts } = await inFlight();
      finish.fail();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', problem: null });
      expect(t.sent).toEqual([]);
      expect(t.broadcasts).toHaveLength(broadcasts);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the key sent to the core', () => {
  it('sends no key before init has read the metadata, then the read key once it has', async () => {
    const t = await keyed();
    const sent: MainToCore[] = [];
    const fresh = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },
      sendToCore: (m) => void sent.push(m), broadcast: () => undefined, progress: () => undefined, notify: () => true, confirm: async () => true,
      pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await fresh.onCoreReady(); // before init: nothing is known of the stored key yet
    await fresh.init();
    expect(keysMessages(sent).map((m) => m.read !== null)).toEqual([false, true]);
  });

  it('carries the read key and nothing else: no other key, no account, no flag', async () => {
    const t = await keyed();
    for (const m of keysMessages(t.sent)) expect(Object.keys(m).sort()).toEqual(['read', 'type']);
  });

  it('never asks the store for the trading kind: not at init, not at a hand-over, not at a setup', async () => {
    const t = setup();
    const loads: string[] = [];
    const real = t.store.loadKey.bind(t.store);
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => (loads.push(kind), real(kind)));
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    await t.service.onCoreReady();
    expect(loads.length).toBeGreaterThan(0);
    expect(loads.every((kind) => kind === 'read')).toBe(true);
  });
});

describe('two hand-overs, the first slow', () => {
  it('sends exactly one message, from the second (the first is overtaken by the sequence number alone, the core never went)', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      const key = await real(kind);
      loads += 1;
      if (loads === 1) await gate; // only the first hand-over waits here
      return key;
    });
    t.sent.length = 0;
    const first = t.service.onCoreReady();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await t.service.onCoreReady(); // the second, newer hand-over finishes first
    release();
    await first;
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: await real('read') }]);
    expect(t.sent).toHaveLength(1);
  });
});

describe('the files of a computer set up before decision 53 (a read key and a trading key recorded)', () => {
  /** A store holding both kinds, as a setup from before decision 53 left it: saved through the library's own store, so the files are the real layout. */
  async function before() {
    const t = setup();
    const readKey = { keyId: '11111111-2222-3333-4444-555555555551', pem: '-----BEGIN PRIVATE KEY-----\nREAD\n-----END PRIVATE KEY-----\n' };
    const tradingKey = { keyId: '11111111-2222-3333-4444-555555555552', pem: '-----BEGIN PRIVATE KEY-----\nTRADE\n-----END PRIVATE KEY-----\n' };
    await t.store.saveKeys({
      read: { key: readKey, meta: { scopes: ['read'], keyType: 'ed25519', createdAt: NOW, fingerprint: '5551' } },
      trading: { key: tradingKey, meta: { scopes: ['write::trade', 'write::transfer'], keyType: 'ed25519', createdAt: NOW, fingerprint: '5552' } },
    });
    expect(await t.store.has('trading')).toBe(true);
    return { ...t, readKey, tradingKey };
  }

  it('init() reads them as READ-ONLY, hands the core the read key alone, shows no trading key, and logs one fixed line about it', async () => {
    const t = await before();
    await t.start();
    expect(t.service.status()).toMatchObject({ capability: 'read-only', readFingerprint: '5551', problem: null });
    expect('tradingFingerprint' in t.service.status()).toBe(false);
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: t.readKey }]);
    expect(t.logs).toContain('the saved keys list a trading key from before decision 53; it is not used, and a setup or a removal deletes it');
    expect(JSON.stringify({ logs: t.logs, broadcasts: t.broadcasts })).not.toContain('5552');
  });

  it('a missing trading key file is not a problem: the read key still goes', async () => {
    const t = await before();
    t.files.files.delete('trading.enc');
    await t.start();
    expect(t.service.status()).toMatchObject({ capability: 'read-only', problem: null });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: t.readKey }]);
  });

  it('remove() deletes the trading key with the rest', async () => {
    const t = await before();
    await t.start();
    expect((await t.service.remove()).ok).toBe(true);
    expect(t.files.files.size).toBe(0);
    expect(await t.store.has('trading')).toBe(false);
    expect(t.service.status().capability).toBe('public');
  });

  it('a new setup drops the stored trading key and offers both old IDs for deletion on Kalshi', async () => {
    const t = await before();
    // The old keys exist on the simulated Kalshi too, so the setup's deletion of them can be seen.
    const publicKeyPem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    for (const key of [t.readKey, t.tradingKey]) t.api.addKey({ keyId: key.keyId, publicKeyPem, scopes: ['read'], name: 'improvedbroccoli production read' });
    await t.start();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.confirms.at(-1)).toEqual({ kind: 'delete-old', count: 2, environment: 'production' });
    expect(await t.store.has('trading')).toBe(false);
    expect(t.files.files.has('trading.enc')).toBe(false);
    expect(t.api.keyIds).not.toContain(t.readKey.keyId);
    expect(t.api.keyIds).not.toContain(t.tradingKey.keyId);
    expect(t.service.status()).toMatchObject({ capability: 'read-only' });
    expect(t.service.status().readFingerprint).not.toBe('5551');
  });

  it('an unlisted trading key file is cleaned up at init()', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.files.files.set('trading.enc', new TextEncoder().encode('left behind'));
    await t.service.init();
    expect(t.files.files.has('trading.enc')).toBe(false);
    expect(t.service.status()).toMatchObject({ capability: 'read-only', problem: null });
  });
});
